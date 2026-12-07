import { setTimeout as sleep } from 'node:timers/promises'
import { DEFAULT_BATCH, DEFAULT_POST_TIMEOUT_MS } from './config.mjs'
import { isChatId, isMessageId, isOpenId, isThreadId, LarkError, SEARCH_TYPES } from './lark.mjs'
import { deliveryEvidence } from './orca-history.mjs'
import { ORCA_BATCH_LIMIT } from './orca-delivery.mjs'
import { matchesRoute } from './routes.mjs'
import { StateError, VERIFY_DELAY_MS } from './state.mjs'
import { createSubscriptionPoller, createWatch, DEFAULT_TOPIC_LIMIT, updatePayload } from './watch.mjs'

const LOOKBACK_MS = 60_000
const HOUR_LIMIT = 150
const MAX_RETRIES = 2
const MAX_BATCH = 50
const MAX_LARK_REQUESTS = 20
const DELIVERY_WINDOW_MS = 60_000
const CONCURRENT_CONVERSATIONS = 3
const DEFINITE_CONNECT_FAILURES = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT'])

const isPosition = (value) => /^\d{1,16}$/.test(String(value))
const appLinkHost = (brand) => brand === 'lark' ? 'applink.larksuite.com' : 'applink.feishu.cn'
export const isoTime = (time) => new Date(time).toISOString()

function messageTime(value) {
  if (typeof value !== 'number' && typeof value !== 'string') return NaN
  if (/^\d{10}$/.test(value)) return Number(value) * 1000
  if (/^\d{13}$/.test(value)) return Number(value)
  return Date.parse(value)
}

function messageLink(message, brand) {
  if (brand !== 'feishu' && brand !== 'lark') return undefined
  const host = appLinkHost(brand)
  if (isThreadId(message.thread_id) && isPosition(message.thread_message_position)) {
    const params = new URLSearchParams({
      openthreadid: message.thread_id,
      openchatid: message.chat_id,
      open_thread_id: message.thread_id,
      open_chat_id: message.chat_id,
      thread_position: message.thread_message_position
    })
    return `https://${host}/client/thread/open?${params}`
  }
  if (isPosition(message.message_position)) {
    return `https://${host}/client/chat/open?openChatId=${message.chat_id}&position=${message.message_position}`
  }
  return `https://${host}/client/chat/open?openChatId=${message.chat_id}`
}

export function toEvent(message, type, auth, { start, end, baseline, includeOwnWatchedMessages }) {
  const sender = message?.sender
  if (sender?.sender_type !== 'user' || !isOpenId(sender.id) || message.deleted) return
  if (type === 'mentioned' && (message.chat_type === 'p2p' ||
      !message.mentions?.some((mention) => mention?.id === auth.ownerId))) return
  if (type === 'direct_message' && (sender.id === auth.ownerId ||
      (message.chat_type && message.chat_type !== 'p2p'))) return
  if (type === 'watched' && sender.id === auth.ownerId && !includeOwnWatchedMessages) return
  const time = messageTime(message.create_time)
  if (!isMessageId(message.message_id) || !isChatId(message.chat_id) || !Number.isFinite(time) ||
      time < Math.max(start, baseline) || time >= end) return

  return {
    type,
    chat_id: message.chat_id,
    message_id: message.message_id,
    ...(isThreadId(message.thread_id) && { thread_id: message.thread_id }),
    ...(isMessageId(message.root_id) ? { root_id: message.root_id } :
      type !== 'direct_message' && isMessageId(message.parent_id) && { root_id: message.parent_id }),
    sender_open_id: sender.id,
    time: isoTime(time),
    message_link: messageLink(message, auth.brand),
    ...(type === 'watched' && { chatLink: `https://${appLinkHost(auth.brand)}/client/chat/open?openChatId=${message.chat_id}` })
  }
}

function pendingBatches(rows, { quietMs, maxWaitMs, maxMessages }) {
  const groups = new Map()
  for (const row of rows) {
    const { type, chat_id, thread_id, root_id } = row.event
    const update = type === 'chat_update' || type === 'thread_update'
    const topic = type === 'direct_message' ? null : thread_id ?? root_id ?? null
    const key = JSON.stringify([type, chat_id, topic])
    if (!groups.has(key)) groups.set(key, { key, rows: [], update })
    groups.get(key).rows.push(row)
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

function retryDelay(header, now) {
  if (!header) return 0
  const seconds = /^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header) - now
  return Math.max(0, seconds || 0)
}

export function createWebhook(url, signal, fetcher = fetch, now = Date.now, timeout = DEFAULT_POST_TIMEOUT_MS) {
  return async (payload) => {
    signal.throwIfAborted()
    try {
      const result = await fetcher(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        redirect: 'error',
        signal: AbortSignal.any([signal, AbortSignal.timeout(timeout)])
      })
      result.body?.cancel().catch(() => {})
      return {
        ok: result.ok,
        reason: `HTTP ${result.status}`,
        retry: result.status === 429,
        ...(result.status === 408 || result.status >= 500 ? { ambiguous: true } : {}),
        retryDelay: retryDelay(result.headers.get('retry-after'), now())
      }
    } catch (error) {
      signal.throwIfAborted()
      const rejected = DEFINITE_CONNECT_FAILURES.has(error?.cause?.code)
      return {
        ok: false, retry: rejected, ambiguous: !rejected,
        reason: rejected ? '连接未建立' : '连接中断或超时，结果待确认'
      }
    }
  }
}

export function createChecker({
  lark, state, post, signal, log, since = null, pageLimit = 1,
  watchLogin = false, now = Date.now, pause = sleep, watchChats = [], topicLimit = DEFAULT_TOPIC_LIMIT,
  routes = post ? [{ name: 'default', post }] : [], batch = DEFAULT_BATCH, backgroundDelivery = false,
  postTimeoutMs = DEFAULT_POST_TIMEOUT_MS, readHistory
}) {
  const enabled = routes.length > 0
  const orcaEnabled = routes.some(({ orca }) => orca)
  if (enabled && !state) throw new StateError('投递需要可写状态。')
  const matchingRoutes = (event) => routes.filter((route) => matchesRoute(route, event))
  const matchNames = (event) => matchingRoutes(event).map(({ name }) => name)
  function admit(events, time, checkpoints = [], subscriptionCheckpoints = []) {
    const unmatched = state.admit(events, time, checkpoints, matchNames, now(), subscriptionCheckpoints)
    for (const { type, message_id } of unmatched) log(`${type} ${message_id} 没有匹配的路由。`)
  }
  const watch = enabled ? createWatch({ lark, state, watchChats, topicLimit, toEvent, messageTime, log, admit, matchNames,
    includeOwnWatchedMessages: routes.some((route) => route.includeOwnWatchedMessages) }) : null
  const pollSubscriptions = enabled ? createSubscriptionPoller({ lark, state, toEvent, messageTime, admit, log }) : null
  let baseline = since ?? state?.get('baseline') ?? null
  let cursor = since ?? state?.get('cursor') ?? null
  let loginExpiry = watchLogin ? state?.get('loginExpiry') : null
  let scan
  const previewSeen = new Map()
  const verificationTarget = ({ automationId, orca }) => orca ? `orca:${orca.bot}:${orca.chat ?? 'home'}` : automationId
  const routeBatch = (route) => route.orca ? { ...batch, maxMessages: Math.min(ORCA_BATCH_LIMIT, batch.maxMessages) } : batch

  function postRoute(route, payload, events) {
    const persist = route.orca ? (input) => state.prepareOrcaAttempt(route.name, events[0], input) : undefined
    return route.post(payload, events, persist)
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
        state.deliver(name, now(), events, watch.deliveryCheckpoints, result.receipt)
        return true
      }
      reason = result.reason
      if (orca) {
        state.failVerification(name, events[0], Boolean(result.requestId), now() + VERIFY_DELAY_MS, result)
        log(`路由 ${name} 投递未获 Accepted 回执（${reason}），共 ${events.length} 条。`)
        return false
      }
      ambiguous = result.ambiguous === true
      if (update || !result.retry || attempt === MAX_RETRIES ||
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
        const group = pendingBatches(state.pending(name), limits).find(({ key }) => !active.has(key))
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
        const events = rows.slice(0, size).map(({ event }) => event)
        const payload = update ? updatePayload(events) : notificationPayload(events, quotaBatch || (canAggregate && events.length > 1))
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
          event.type === 'chat_update' || event.type === 'thread_update' ? updatePayload([event]) : event)
      }
    }
  }

  async function replay(route, batch) {
    const { name } = route
    signal.throwIfAborted()
    if (!state.beginReplay(now(), name, batch, HOUR_LIMIT)) return 'deferred'
    const result = await route.post(batch.payload)
    if (result.ok) {
      state.deliver(name, now(), batch.events, watch.deliveryCheckpoints)
      log(`路由 ${name} 补投已送达 ${batch.events.length} 条。`)
      return 'delivered'
    }
    state.failVerification(name, batch.events[0], result.ambiguous === true, now() + VERIFY_DELAY_MS)
    log(`路由 ${name} 补投${result.ambiguous ? '结果待核实' : '失败'}，共 ${batch.events.length} 条。`)
    return result.ambiguous ? 'pending' : 'failed'
  }

  async function verify(route) {
    const { name, automationId, replayOrca } = route
    if (replayOrca) {
      const due = state.dueBatches(name, verificationTarget(route), now())
      for (const batch of due.slice(0, CONCURRENT_CONVERSATIONS)) {
        if (!batch.orcaRequestId || !batch.orcaInput || !state.beginReplay(now(), name, batch, HOUR_LIMIT)) continue
        const result = await replayOrca(batch.orcaInput, batch.orcaRequestId)
        if (result.ok) state.deliver(name, now(), batch.events, watch.deliveryCheckpoints, result.receipt)
        else state.failVerification(name, batch.events[0], false, now(), result)
        log(`路由 ${name} 重放核实${result.ok ? '已获 Accepted 回执' : '未获 Accepted 回执'}，共 ${batch.events.length} 条。`)
      }
      return
    }
    if (!automationId || !readHistory) return
    const due = state.dueBatches(name, automationId, now())
    const late = state.lateBatches(name, automationId, now())
    if (!due.length && !late.length) return
    const history = await readHistory(automationId, Math.min(...[...due, ...late].map(({ from }) => from)))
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
        state.deliver(name, now(), batch.events, watch.deliveryCheckpoints)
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
    if (!readHistory || batch.automationId !== route.automationId) return 'unavailable'
    if (now() < batch.nextCheck) return 'waiting'
    const evidence = deliveryEvidence(await readHistory(route.automationId, batch.from), batch)
    if (evidence === 'received') state.deliver(route.name, now(), batch.events, watch.deliveryCheckpoints)
    if (evidence !== 'absent') return evidence
    return replay(route, batch)
  }

  async function handleLoginExpiry(checked) {
    scan = null
    const isNew = !loginExpiry
    if (isNew) {
      loginExpiry = { time: isoTime(checked) }
      if (enabled) state.set('loginExpiry', loginExpiry)
      log('飞书用户登录失效，暂停搜索，每 10 分钟复查。')
    }
    const payload = { type: 'login_expired', time: loginExpiry.time }
    const targets = matchingRoutes(payload)
    if (enabled && isNew && !targets.length) log('login_expired 没有匹配的路由。')
    const id = `login_expired:${loginExpiry.time}`
    await deliverToRoutes(targets, async (route) => {
      const { name, orca } = route
      const target = verificationTarget(route)
      signal.throwIfAborted()
      if (!state.beginLoginExpiryNotice(now(), HOUR_LIMIT, name, loginExpiry, id, payload, target)) return 0
      const event = { message_id: id }
      const result = await postRoute(route, payload, [event])
      if (result.ok) state.deliver(name, now(), [event], undefined, result.receipt)
      else if (target) state.failVerification(name, event, orca ? Boolean(result.requestId) : result.ambiguous === true,
        now() + VERIFY_DELAY_MS, orca ? result : undefined)
      log(`路由 ${name} 登录失效提醒${result.ok ? '已送达' : '未获成功响应'}。`)
      return 0
    })
    return { complete: false, failures: 0, loginExpired: true }
  }

  function recoverLogin() {
    if (!loginExpiry) return
    if (enabled) state.set('loginExpiry', null)
    loginExpiry = null
    log('飞书用户登录已恢复，继续搜索。')
  }

  async function collectSearch(auth, checked, onRequest) {
    if (!scan && checked <= cursor) return true
    scan ??= {
      start: Math.max(0, cursor - LOOKBACK_MS),
      end: checked,
      baseline,
      ownerId: auth.ownerId,
      appId: auth.appId,
      pages: new Map(SEARCH_TYPES.map((type) => [type, undefined])),
      events: new Map()
    }
    if (scan.ownerId !== auth.ownerId || scan.appId !== auth.appId) {
      throw new LarkError('轮询期间飞书身份发生变化。', 'identity')
    }
    for (const [type, pageToken] of scan.pages) {
      if (pageToken === null) continue
      const { messages, nextPage } = await lark.search(type, { ...scan, pageToken, pageLimit, onRequest })
      for (const message of messages) {
        const event = toEvent(message, type, auth, scan)
        if (event && !state?.has(event.message_id) && !previewSeen.has(event.message_id)) {
          scan.events.set(event.message_id, event)
        }
      }
      scan.pages.set(type, nextPage)
    }
    if ([...scan.pages.values()].some(Boolean)) {
      log('本轮搜索到达分页上限，保留游标。')
      return false
    }
    const events = [...scan.events.values()].sort((left, right) => left.time.localeCompare(right.time))
    if (enabled) {
      admit(events, scan.end)
    } else {
      for (const event of events) {
        log(`${event.message_id} ${event.sender_open_id} ${event.time}`)
        previewSeen.set(event.message_id, Date.parse(event.time))
      }
      for (const [id, time] of previewSeen) {
        if (time < scan.end - LOOKBACK_MS) previewSeen.delete(id)
      }
    }
    log(`搜索窗口 ${isoTime(scan.start)} 至 ${isoTime(scan.end)}，命中 ${events.length} 条。`)
    cursor = scan.end
    scan = null
    return true
  }

  async function pollRound(onRequest, canRequest, canPollSubscription) {
    signal.throwIfAborted()
    const started = now()
    const checked = Math.floor(started / 1000) * 1000
    if (enabled) state.subscriptions.prune(checked)
    let complete
    try {
      const auth = await lark.auth()
      const identity = state?.get('identity')
      if (identity && (identity.ownerId !== auth.ownerId || identity.appId !== auth.appId)) {
        throw new LarkError('当前飞书身份与此状态目录不匹配。', 'identity')
      }
      watch?.initialize(orcaEnabled ? started : checked)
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
      if (!scan && checked <= cursor) {
        if (loginExpiry) return { complete: false, failures: 0, loginExpired: true }
      }
      const searched = Boolean(scan) || checked > cursor
      const subscriptions = enabled ? state.subscriptions.list(checked) : []
      await pollSubscriptions?.(subscriptions, checked, auth, onRequest, canPollSubscription)
      complete = await collectSearch(auth, checked, onRequest)
      await watch?.poll(checked, auth, onRequest, canRequest, subscriptions.length > 0)
      if (searched && enabled) {
        state.set('login', { status: 'verified', at: isoTime(checked) })
      }
    } catch (error) {
      if (error instanceof LarkError) {
        if (enabled) state.set('login', { status: error.kind === 'auth' ? 'invalid' : error.kind,
          at: isoTime(checked), reason: error.message })
        if (watchLogin && error.kind === 'auth') return handleLoginExpiry(checked)
        if (loginExpiry && error.kind === 'transient') {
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
      return await pollRound(() => { requests += 1 }, () => requests < MAX_LARK_REQUESTS,
        () => requests < MAX_LARK_REQUESTS - 2 * SEARCH_TYPES.length * pageLimit)
    } finally {
      log(`本轮飞书请求 ${requests} 次。`)
    }
  }

  return { start, poll, flush, nextDeliveryAt, verify, replayHeld }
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
