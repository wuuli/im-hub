import { hubMessage, deliveryResult, notificationEvent, updatePayload } from './message.mjs'
import { setTimeout as sleep } from 'node:timers/promises'
import { DEFAULT_BATCH, DEFAULT_POST_TIMEOUT_MS } from './config.mjs'
import { createLarkSource, isMessageId, LarkError, SEARCH_TYPES } from './sources/lark-cli/index.mjs'
import { deliveryEvidence } from './orca-history.mjs'
import { ORCA_BATCH_LIMIT } from './orca-delivery.mjs'
import { channelNoticeId, matchesRoute } from './routes.mjs'
import { StateError, VERIFY_DELAY_MS } from './state.mjs'
import { DEFAULT_TOPIC_LIMIT } from './watch.mjs'

const LOOKBACK_MS = 60_000
const HOUR_LIMIT = 150
const MAX_RETRIES = 2
const MAX_BATCH = 50
const MAX_SOURCE_REQUESTS = 20
const DELIVERY_WINDOW_MS = 60_000
const CONCURRENT_CONVERSATIONS = 3
// An Orca batch is checked again, or resent when nothing reached Orca, 1 minute after it failed and then
// after another 2, 4, 8 and 16 minutes; after the fifth try it is left for review.
const ORCA_MAX_CHECKS = 5


export { toEvent } from './sources/lark-cli/events.mjs'
export const isoTime = (time) => new Date(time).toISOString()

function pendingBatches(rows, { quietMs, maxWaitMs, maxMessages }, account) {
  const groups = new Map()
  for (const row of rows) {
    const message = hubMessage(row.event, account)
    const { kind, conversation, source } = message
    const update = kind === 'watched' || kind === 'thread_update'
    const key = JSON.stringify([source, kind, conversation.parent, conversation.id, message.card?.card_message_id])
    if (!groups.has(key)) groups.set(key, { key, rows: [], update })
    groups.get(key).rows.push({ ...row, message })
  }
  for (const group of groups.values()) {
    const { rows } = group
    group.deferred = rows.some(({ deferred }) => deferred)
    const first = rows[0].queuedAt
    group.dueAt = rows.length >= maxMessages || group.deferred || first === null ? 0 :
      Math.min(first + maxWaitMs, rows.at(-1).queuedAt + quietMs)
  }
  return [...groups.values()].sort((left, right) => left.dueAt - right.dueAt ||
    Number(left.update) - Number(right.update))
}

// Callback values belong to the local Orca delivery, including when a webhook retries.
function publicEvent(event) {
  if (event.type !== 'bot_card_action') return event
  const metadata = { ...event }
  delete metadata.action
  return metadata
}

function notificationPayload(events, overflow) {
  if (events.length === 1 && !overflow) return events[0]
  const ordered = [...events].sort((left, right) => left.time.localeCompare(right.time))
  const first = ordered[0]
  return {
    ...first,
    ...(overflow && { type: 'overflow', event_type: first.type }),
    count: ordered.length, messages: ordered,
    message_ids: ordered.map(({ message_id }) => message_id),
    first_time: first.time, last_time: ordered.at(-1).time,
    link: ordered.findLast(({ message_link }) => message_link)?.message_link
  }
}

export { createWebhook } from './wakers/webhook/index.mjs'

export function createChecker({
  lark, source: suppliedSource, state, post, signal, log, since = null, pageLimit = 1,
  watchLogin = false, now = Date.now, pause = sleep, watchChats = [], topicLimit = DEFAULT_TOPIC_LIMIT,
  routes = post ? [{ name: 'default', post }] : [], batch = DEFAULT_BATCH, backgroundDelivery = false,
  postTimeoutMs = DEFAULT_POST_TIMEOUT_MS, readHistory, onMention
}) {
  const enabled = routes.length > 0
  const orcaEnabled = routes.some(({ orca }) => orca)
  if (enabled && !state) throw new StateError('投递需要可写状态。')
  const matchingRoutes = (event) => routes.filter((route) => matchesRoute(route, event))
  const matchNames = (event) => matchingRoutes(event).map(({ name }) => name)
  // Returns the messages this call queued for the first time.
  function admit(events, time, checkpoints = [], subscriptionCheckpoints = []) {
    const { unmatched, admitted, mentions } = state.admit(events, time, checkpoints, matchNames, now(), subscriptionCheckpoints)
    if (onMention) for (const event of mentions) onMention(event.chat_id, event.time)
    for (const { type, message_id } of unmatched) log(`${type} ${message_id} 没有匹配的路由。`)
    return admitted
  }
  const previewSeen = new Map()
  const source = suppliedSource ?? createLarkSource({ lark, state: enabled ? state : { get: state?.get,
    has: (id) => state?.has(id) || previewSeen.has(id) }, watchChats, topicLimit, log, enabled,
    includeOwnWatchedMessages: routes.some((route) => route.includeOwnWatchedMessages) })
  let baseline = since ?? state?.get('baseline') ?? null
  let cursor = since ?? state?.get('cursor') ?? null
  let loginExpiry = watchLogin ? state?.get('loginExpiry') : null
  let initialized = false
  const verificationTarget = ({ automationId, orca }) => orca ? `orca:${orca.bot}:${orca.chat ?? 'home'}` : automationId
  const routeBatch = (route) => ({ ...batch,
    maxMessages: Math.min(batch.maxMessages, route.waker?.capabilities.batch_max ?? (route.orca ? ORCA_BATCH_LIMIT : MAX_BATCH)) })

  async function postRoute(route, payload, events) {
    const persist = route.orca ? (input) => state.prepareOrcaAttempt(route.name, events[0], input) : undefined
    if (!route.waker) return deliveryResult(await route.post(payload, events.map((event) => event.key ? notificationEvent(event) : event), persist))
    const account = state.get('identity')?.ownerId
    return route.waker.deliver({ route: route.name, messages: events.map((event) => hubMessage(event, account)),
      context: null, payload, persist })
  }

  async function tryDelivery(route, events, payload, quotaBatch, limit, update, deadline) {
    const { name, orca } = route
    const target = verificationTarget(route)
    let reason = '小时投递配额已用完'
    let attempted = false
    let ambiguous = false
    for (let attempt = 0; attempt <= MAX_RETRIES; attempt += 1) {
      signal.throwIfAborted()
      if (now() + postTimeoutMs > deadline || !state.beginAttempt(now(), events, limit, attempt === 0, name,
        target && { automationId: target, payload })) break
      attempted = true
      if (quotaBatch && attempt === 0) log(`路由 ${name} 接近小时限额，合并提醒「还有 ${events.length} 条」。`)
      const result = await postRoute(route, payload, events)
      if (result.ok) {
        state.deliver(name, now(), events, source.deliveryCheckpoints, result.receipt)
        return true
      }
      reason = result.reason
      if (orca) {
        // A request ID is checked again under that ID; a batch that never reached Orca is sent again later.
        state.failVerification(name, events[0], Boolean(result.request_id || result.unsent), now() + VERIFY_DELAY_MS, result)
        log(`路由 ${name} 投递未获 Accepted 回执（${reason}），共 ${events.length} 条${result.unsent ? '，稍后重新投递' : ''}。`)
        return false
      }
      ambiguous = result.ambiguous === true
      if (update || !result.retryable || attempt === MAX_RETRIES ||
          state.attempts(now(), name) >= limit || result.retryDelay > 4_000) break
      const delay = Math.max(500 * 2 ** attempt, result.retryDelay ?? 0)
      if (now() + delay + postTimeoutMs > deadline) break
      log(`路由 ${name} 投递失败（${reason}），${delay} 毫秒后重试。`)
      await pause(delay, undefined, { signal })
    }
    if (!attempted) return true
    if (target) state.failVerification(name, events[0], ambiguous, now() + VERIFY_DELAY_MS)
    const next = target ? ambiguous ? '待核实' : '待确认' : '留在处理中'
    log(`路由 ${name} 投递失败（${reason}），${events.length} 条${next}。`)
    return false
  }

  async function drainRoute(route) {
    const { name } = route
    const limits = routeBatch(route)
    const canAggregate = matchesRoute(route, { type: 'overflow' })
    const deadline = now() + DELIVERY_WINDOW_MS
    const active = new Map()
    let failures = 0
    let rejected
    while (true) {
      while (!rejected && active.size < CONCURRENT_CONVERSATIONS && now() + postTimeoutMs <= deadline) {
        const group = pendingBatches(state.pending(name), limits, state.get('identity')?.ownerId).find(({ key }) => !active.has(key))
        if (!group) break
        const remaining = HOUR_LIMIT - state.attempts(now(), name)
        if (remaining <= 0) {
          const deferred = state.defer(name)
          if (deferred) log(`路由 ${name} 已达小时限额，新暂缓 ${deferred} 条。`)
          break
        }
        const { key, rows, update, deferred, dueAt } = group
        if (dueAt > now()) break
        const quotaBatch = !update && canAggregate && (remaining === 1 || deferred)
        const size = quotaBatch && !route.orca ? MAX_BATCH : limits.maxMessages
        const events = rows.slice(0, size).map(({ message }) => message)
        const wire = events.map((message) => publicEvent(notificationEvent(message)))
        const payload = update ? updatePayload(wire) : notificationPayload(wire, quotaBatch || (canAggregate && events.length > 1))
        const limit = !update && canAggregate && !quotaBatch ? HOUR_LIMIT - 1 : HOUR_LIMIT
        active.set(key, tryDelivery(route, events, payload, quotaBatch, limit, update, deadline)
          .then((delivered) => { if (!delivered) failures += 1 }, (error) => { rejected ??= error })
          .finally(() => active.delete(key)))
        if (state.attempts(now(), name) >= limit) break
      }
      if (!active.size) break
      await Promise.race(active.values())
    }
    if (rejected) throw rejected
    return failures
  }

  async function deliverToRoutes(targets, deliver) {
    // Wait for every delivery before propagating an interruption or a state error.
    const results = await Promise.allSettled(targets.map(deliver))
    const failure = results.find(({ status }) => status === 'rejected')
    if (failure) throw failure.reason
    return results.reduce((total, { value }) => total + value, 0)
  }

  async function flush(targets = routes) {
    if (!enabled) return 0
    state.clearOldAttempts(now())
    return deliverToRoutes(targets, drainRoute)
  }

  function nextDeliveryAt(targets = routes) {
    let next = Infinity
    for (const route of targets) {
      const { name } = route
      const pending = state.pending(name)
      if (state.attempts(now(), name) >= HOUR_LIMIT) {
        if (pending.some(({ deferred }) => !deferred)) return 0
        continue
      }
      next = Math.min(next, pendingBatches(pending, routeBatch(route))[0]?.dueAt ?? Infinity)
    }
    return next
  }

  function start() {
    if (enabled) {
      const interrupted = state.settleInterrupted()
      if (interrupted) log(`发现 ${interrupted} 条处理中消息，已标待确认。`)
      if (orcaEnabled) state.settleInterruptedOrca()
      for (const { name, automationId } of routes) {
        if (automationId) state.adoptInterrupted(name, automationId, now(), (event) =>
          event.type === 'chat_update' || event.type === 'thread_update' ? updatePayload([event]) : publicEvent(event))
      }
    }
  }

  async function replay(route, batch) {
    const { name } = route
    signal.throwIfAborted()
    if (!state.beginReplay(now(), name, batch, HOUR_LIMIT)) return 'deferred'
    const result = await postRoute(route, batch.payload, batch.events)
    if (result.ok) {
      state.deliver(name, now(), batch.events, source.deliveryCheckpoints)
      log(`路由 ${name} 补投已送达 ${batch.events.length} 条。`)
      return 'delivered'
    }
    state.failVerification(name, batch.events[0], result.ambiguous === true, now() + VERIFY_DELAY_MS)
    log(`路由 ${name} 补投${result.ambiguous ? '结果待核实' : '失败'}，共 ${batch.events.length} 条。`)
    return result.ambiguous ? 'pending' : 'failed'
  }

  function historyFor(route, since) {
    return route.waker ? route.waker.verify(route, since) : readHistory(route.automationId, since)
  }

  async function verify(route) {
    const { name, automationId, replayOrca } = route
    if (replayOrca || route.waker?.id === 'orca-send') {
      const due = state.dueBatches(name, verificationTarget(route), now())
      for (const batch of due.slice(0, CONCURRENT_CONVERSATIONS)) {
        const { orcaUnsent: resend, orcaChecks: checks } = batch
        if (!resend && (!batch.orcaRequestId || !batch.orcaInput)) continue
        if (!state.beginOrcaCheck(now(), name, batch, HOUR_LIMIT, ORCA_MAX_CHECKS)) continue
        // Nothing of an unsent batch reached Orca, so it is sent afresh; any other batch is only checked under its request ID.
        const result = resend ? await postRoute(route, batch.payload, batch.events) :
          route.waker ? await route.waker.verify(batch, batch.from) : await replayOrca(batch.orcaInput, batch.orcaRequestId)
        const action = resend ? '重新投递' : '重放核实'
        if (result.ok) {
          state.deliver(name, now(), batch.events, source.deliveryCheckpoints, result.receipt)
          log(`路由 ${name} ${action}已获 Accepted 回执，共 ${batch.events.length} 条。`)
          continue
        }
        // A timeout or a request Orca still holds is checked again later, with a growing delay and a bounded count.
        const again = Boolean(result.ambiguous || result.request_id || result.unsent) && checks + 1 < ORCA_MAX_CHECKS
        const delay = VERIFY_DELAY_MS * 2 ** (checks + 1)
        state.failVerification(name, batch.events[0], again, now() + (again ? delay : 0), result)
        log(`路由 ${name} ${action}未获 Accepted 回执（${result.reason ?? '原因不明'}），共 ${batch.events.length} 条，` +
          `${again ? `${delay / 60_000} 分钟后再试（第 ${checks + 1}/${ORCA_MAX_CHECKS} 次）` : '留待人工核实'}。`)
      }
      return
    }
    if (!automationId || !(route.waker?.verify || readHistory)) return
    const due = state.dueBatches(name, automationId, now())
    const late = state.lateBatches(name, automationId, now())
    if (!due.length && !late.length) return
    const history = await historyFor(route, Math.min(...[...due, ...late].map(({ from }) => from)))
    for (const { message_id } of late) {
      if (!history?.received.has(message_id)) continue
      const createdAt = history.runTimes?.get(message_id)
      const note = createdAt ? `Orca Webhook 运行建档于 ${isoTime(createdAt)}` : 'Orca Webhook 运行记录包含该消息。'
      state.resolveFailure(name, message_id, 'verified', 'im-hub', note, now(), true)
    }
    for (const id of new Set(late.map((row) => row.id))) state.deferLateCheck(id, now() + VERIFY_DELAY_MS)
    const replays = []
    for (const batch of due) {
      const evidence = deliveryEvidence(history, batch)
      if (evidence === 'received') {
        state.deliver(name, now(), batch.events, source.deliveryCheckpoints)
        log(`路由 ${name} 核实已送达 ${batch.events.length} 条。`)
      } else if (evidence === 'absent' && batch.resent) {
        state.failVerification(name, batch.events[0], false, now())
        log(`路由 ${name} 补投后核实未送达 ${batch.events.length} 条，留待人工检查。`)
      } else {
        state.deferVerification(batch.id, now() + VERIFY_DELAY_MS)
        if (evidence === 'absent') replays.push(batch)
      }
    }
    // Bound each sweep and give batches skipped by the delivery quota another chance later.
    await deliverToRoutes(replays.slice(0, CONCURRENT_CONVERSATIONS), async (batch) => {
      await replay(route, batch)
      return 0
    })
  }

  async function replayHeld(route, batch) {
    if (!(route.waker?.verify || readHistory) || batch.automationId !== route.automationId) return 'unavailable'
    if (now() < batch.nextCheck) return 'waiting'
    const evidence = deliveryEvidence(await historyFor(route, batch.from), batch)
    if (evidence === 'received') state.deliver(route.name, now(), batch.events, source.deliveryCheckpoints)
    if (evidence !== 'absent') return evidence
    return replay(route, batch)
  }

  async function handleLoginExpiry(checked) {
    source.reset?.()
    const isNew = !loginExpiry
    if (isNew) {
      loginExpiry = { time: isoTime(checked) }
      if (enabled) state.set('loginExpiry', loginExpiry)
      log('飞书用户登录失效，暂停搜索，每 10 分钟复查。')
    }
    const payload = { type: 'login_expired', time: loginExpiry.time }
    await deliverNotice(payload, `login_expired:${loginExpiry.time}`, loginExpiry, isNew)
    return { complete: false, failures: 0, loginExpired: true }
  }

  function notify({ type, channel, reason }) {
    const payload = { type, channel, reason, time: isoTime(now()) }
    return deliverNotice(payload, channelNoticeId(payload))
  }

  async function deliverNotice(payload, id, expiry = {}, isNew = true) {
    const targets = matchingRoutes(payload)
    if (enabled && isNew && !targets.length) log(`${payload.type} 没有匹配的路由。`)
    await deliverToRoutes(targets, async (route) => {
      const { name, orca } = route
      const target = verificationTarget(route)
      signal.throwIfAborted()
      if (!state.beginNotice(now(), HOUR_LIMIT, name, expiry, id, payload, target)) return 0
      const event = { message_id: id }
      const result = await postRoute(route, payload, [event])
      if (result.ok) state.deliver(name, now(), [event], undefined, result.receipt)
      else if (target) state.failVerification(name, event, orca ? Boolean(result.request_id || result.unsent) : result.ambiguous === true,
        now() + VERIFY_DELAY_MS, orca ? result : undefined)
      const label = payload.type === 'login_expired' ? '登录失效' : '网页通道'
      log(`路由 ${name} ${label}提醒${result.ok ? '已送达' : '未获成功响应'}。`)
      return 0
    })
  }

  function recoverLogin() {
    if (!loginExpiry) return
    if (enabled) state.set('loginExpiry', null)
    loginExpiry = null
    log('飞书用户登录已恢复，继续搜索。')
  }

  async function pollRound(onRequest, canRequest, canPollSubscription) {
    signal.throwIfAborted()
    const started = now()
    const checked = Math.floor(started / 1000) * 1000
    if (enabled) state.subscriptions.prune(checked)
    let complete
    try {
      const auth = initialized ? await source.health() : await source.init()
      initialized = true
      const changed = source.watchGroups?.(orcaEnabled ? started : checked)
      if (changed) state.configureWatchGroups(changed.groups, changed.added, matchNames)
      if (cursor === null) {
        recoverLogin()
        baseline = cursor = orcaEnabled ? started : checked
        if (enabled) {
          state.initialize(baseline, { ownerId: auth.ownerId, appId: auth.appId })
          state.set('login', { status: 'local_ready', at: isoTime(checked) })
        }
        log(`首次游标 ${isoTime(cursor)}${enabled ? '' : '（预览）'}。`)
        return { complete: true, failures: 0 }
      }
      if (!source.scanning && checked <= cursor) {
        if (loginExpiry) return { complete: false, failures: 0, loginExpired: true }
      }
      const searched = source.scanning || checked > cursor
      const subscriptions = enabled ? state.subscriptions.list(checked) : []
      const round = { auth, checked, baseline, cursor, pageLimit, onRequest, canRequest, canPollSubscription, subscriptions }
      complete = true
      for (;;) {
        const { events, cursors } = await source.poll(round)
        if (cursors.done) break
        if (cursors.complete === false) complete = false
        if (enabled) admit(events, cursors.time, cursors.checkpoints, cursors.subscriptions)
        else for (const event of events) {
          log(`${event.id} ${event.sender.id} ${event.time}`)
          previewSeen.set(event.id, Date.parse(event.time))
        }
        if (cursors.time !== undefined) {
          cursor = cursors.time
          for (const [id, time] of previewSeen) if (time < cursor - LOOKBACK_MS) previewSeen.delete(id)
        }
        if (!cursors.more) break
      }
      if (searched && enabled) {
        state.set('login', { status: 'verified', at: isoTime(checked) })
      }
    } catch (error) {
      if (error instanceof LarkError) {
        const status = error.kind === 'invalid' ? (['setup', 'identity'].includes(error.outcome) ? error.outcome : 'transient') : error.kind
        if (enabled) state.set('login', { status: status === 'auth' ? 'invalid' : status,
          at: isoTime(checked), reason: error.message })
        if (watchLogin && error.kind === 'auth') return handleLoginExpiry(checked)
        if (loginExpiry && status === 'transient') {
          log(error.message)
          return { complete: false, failures: 0, loginExpired: true }
        }
      }
      throw error
    }
    recoverLogin()
    return { complete, failures: backgroundDelivery ? 0 : await flush() }
  }

  async function poll() {
    let requests = 0
    try {
      return await pollRound(() => { requests += 1 }, () => requests < MAX_SOURCE_REQUESTS,
        () => requests < MAX_SOURCE_REQUESTS - 2 * SEARCH_TYPES.length * pageLimit)
    } finally {
      log(`本轮飞书请求 ${requests} 次。`)
    }
  }

  // Bot sources own no resources to close; the daemon still closes every checker before it reloads.
  return { start, poll, notify, flush, nextDeliveryAt, verify, replayHeld, close: () => source.close?.(),
    listen: source.listen && (() => source.listen(admit)) }
}

export function legacyReplayInfo(rows) {
  const events = rows.map(({ event }) => event)
  if (events.some(({ type, time, message_id }) =>
    !SEARCH_TYPES.includes(type) || !Number.isFinite(Date.parse(time)) || !isMessageId(message_id))) {
    throw new StateError('一次性合并补投只支持带有效编号和时间的点名与私聊。')
  }
  const payload = {
    ...notificationPayload(events, true),
    event_types: [...new Set(events.map(({ type }) => type))],
    resent: true,
    reason: '补发此前投递结果待确认的消息'
  }
  return {
    payload,
    from: Math.min(...rows.map(({ event, queuedAt }) => queuedAt ?? Date.parse(event.time))),
    nextCheck: Math.max(...rows.map(({ event, queuedAt }) => queuedAt ?? Date.parse(event.time))) + VERIFY_DELAY_MS
  }
}
