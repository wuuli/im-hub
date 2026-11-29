import { setTimeout as sleep } from 'node:timers/promises'
import { isChatId, isMessageId, isOpenId, LarkError, SEARCH_TYPES } from './lark.mjs'
import { matchesRoute } from './routes.mjs'
import { StateError } from './state.mjs'
import { createWatch, DEFAULT_TOPIC_LIMIT, updatePayload } from './watch.mjs'

const LOOKBACK_MS = 60_000
const HOUR_LIMIT = 150
const MAX_RETRIES = 2
const MAX_BATCH = 50
const MAX_LARK_REQUESTS = 20
const POST_TIMEOUT_MS = 8_000
const DELIVERY_WINDOW_MS = 45_000
const DEFINITE_CONNECT_FAILURES = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT'])

const isThreadId = (value) => typeof value === 'string' && /^omt_[a-zA-Z0-9]{1,96}$/.test(value)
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
}

export function toEvent(message, type, auth, { start, end, baseline }) {
  const sender = message?.sender
  if (sender?.sender_type !== 'user' || !isOpenId(sender.id) || message.deleted) return
  if (type === 'mentioned' && (message.chat_type === 'p2p' ||
      !message.mentions?.some((mention) => mention?.id === auth.ownerId))) return
  if (type === 'direct_message' && (sender.id === auth.ownerId ||
      (message.chat_type && message.chat_type !== 'p2p'))) return
  if (type === 'watched' && sender.id === auth.ownerId) return
  const time = messageTime(message.create_time)
  if (!isMessageId(message.message_id) || !isChatId(message.chat_id) || !Number.isFinite(time) ||
      time < Math.max(start, baseline) || time >= end) return

  return {
    type,
    chat_id: message.chat_id,
    message_id: message.message_id,
    ...(isThreadId(message.thread_id) && { thread_id: message.thread_id }),
    ...(isMessageId(message.root_id) ? { root_id: message.root_id } :
      type === 'mentioned' && isMessageId(message.parent_id) && { root_id: message.parent_id }),
    sender_open_id: sender.id,
    time: isoTime(time),
    message_link: messageLink(message, auth.brand),
    ...(type === 'watched' && { chatLink: `https://${appLinkHost(auth.brand)}/client/chat/open?openChatId=${message.chat_id}` })
  }
}

function retryDelay(header, now) {
  if (!header) return 0
  const seconds = /^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header) - now
  return Math.max(0, seconds || 0)
}

export function createWebhook(url, signal, fetcher = fetch, now = Date.now) {
  return async (payload) => {
    signal.throwIfAborted()
    try {
      const result = await fetcher(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        redirect: 'error',
        signal: AbortSignal.any([signal, AbortSignal.timeout(POST_TIMEOUT_MS)])
      })
      result.body?.cancel().catch(() => {})
      return {
        ok: result.ok,
        reason: `HTTP ${result.status}`,
        retry: result.status === 429 || (result.status >= 500 && result.status <= 599),
        retryDelay: retryDelay(result.headers.get('retry-after'), now())
      }
    } catch (error) {
      signal.throwIfAborted()
      const rejected = DEFINITE_CONNECT_FAILURES.has(error?.cause?.code)
      return { ok: false, retry: rejected, reason: rejected ? '连接未建立' : '连接中断或超时，结果待确认' }
    }
  }
}

export function createChecker({
  lark, state, post, signal, log, since = null, pageLimit = 1,
  watchLogin = false, now = Date.now, pause = sleep, watchChats = [], topicLimit = DEFAULT_TOPIC_LIMIT,
  routes = post ? [{ name: 'default', post }] : []
}) {
  const enabled = routes.length > 0
  if (enabled && !state) throw new StateError('投递需要可写状态。')
  const matchingRoutes = (event) => routes.filter((route) => matchesRoute(route, event))
  const matchNames = (event) => matchingRoutes(event).map(({ name }) => name)
  function admit(events, time, checkpoints = []) {
    const unmatched = state.admit(events, time, checkpoints, matchNames)
    for (const { type, message_id } of unmatched) log(`${type} ${message_id} 没有匹配的路由。`)
  }
  const watch = enabled ? createWatch({ lark, state, watchChats, topicLimit, toEvent, messageTime, log, admit, matchNames }) : null
  let baseline = since ?? state?.get('baseline') ?? null
  let cursor = since ?? state?.get('cursor') ?? null
  let loginExpiry = watchLogin ? state?.get('loginExpiry') : null
  let scan
  const previewSeen = new Map()

  async function tryDelivery({ name, post }, events, aggregate, limit, update) {
    const payload = update ?? (aggregate ? { type: 'overflow', count: events.length, messages: events } : events[0])
    let reason = '小时投递配额已用完'
    for (let attempt = 0; attempt <= MAX_RETRIES; attempt += 1) {
      signal.throwIfAborted()
      if (!state.beginAttempt(now(), events, limit, attempt === 0, name)) break
      if (aggregate && attempt === 0) log(`路由 ${name} 接近小时限额，合并提醒「还有 ${events.length} 条」。`)
      const result = await post(payload)
      if (result.ok) {
        state.deliver(name, now(), events, watch.deliveryCheckpoints)
        return true
      }
      reason = result.reason
      if (update || !result.retry || attempt === MAX_RETRIES ||
          state.attempts(now(), name) >= limit || result.retryDelay > 4_000) break
      const delay = Math.max(500 * 2 ** attempt, result.retryDelay ?? 0)
      log(`路由 ${name} 投递失败（${reason}），${delay} 毫秒后重试。`)
      await pause(delay, undefined, { signal })
    }
    const subject = aggregate || update ? `${events.length} 条合并消息` : events[0].message_id
    log(`路由 ${name} 投递失败（${reason}），${subject} 留在处理中。`)
    return false
  }

  async function drainRoute(route) {
    const { name } = route
    const canAggregate = matchesRoute(route, { type: 'overflow' })
    const deadline = now() + DELIVERY_WINDOW_MS
    let failures = 0
    while (now() < deadline) {
      const { count, deferred } = state.pendingStats(name)
      if (!count) break
      const remaining = HOUR_LIMIT - state.attempts(now(), name)
      if (remaining <= 0) {
        const newlyDeferred = state.defer(name)
        if (newlyDeferred) log(`路由 ${name} 已达小时限额，新暂缓 ${newlyDeferred} 条。`)
        break
      }
      const aggregate = canAggregate && (remaining === 1 || deferred > 0)
      const events = state.pending(name, aggregate ? MAX_BATCH : 1)
      const limit = canAggregate && !aggregate ? HOUR_LIMIT - 1 : HOUR_LIMIT
      if (!await tryDelivery(route, events, aggregate, limit)) failures += 1
    }
    for (const key of state.pendingUpdateKeys(name)) {
      if (now() >= deadline) break
      if (state.attempts(now(), name) >= HOUR_LIMIT) {
        const newlyDeferred = state.defer(name)
        if (newlyDeferred) log(`路由 ${name} 已达小时限额，群与话题更新待合并。`)
        break
      }
      const events = state.pendingUpdate(name, key)
      if (!await tryDelivery(route, events, false, HOUR_LIMIT, updatePayload(events))) failures += 1
    }
    return failures
  }

  async function deliverToRoutes(targets, deliver) {
    // Wait for every delivery before propagating an interruption or a state error.
    const results = await Promise.allSettled(targets.map(deliver))
    const failure = results.find(({ status }) => status === 'rejected')
    if (failure) throw failure.reason
    return results.reduce((total, { value }) => total + value, 0)
  }

  function start() {
    if (enabled) {
      const interrupted = state.settleInterrupted()
      if (interrupted) log(`发现 ${interrupted} 条处理中消息，已标待确认。`)
    }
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
    await deliverToRoutes(targets, async ({ name, post }) => {
      signal.throwIfAborted()
      if (!state.beginLoginExpiryNotice(now(), HOUR_LIMIT, name, loginExpiry, id, payload)) return 0
      const result = await post(payload)
      if (result.ok) state.deliver(name, now(), [{ message_id: id }])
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

  async function pollRound(onRequest, canRequest) {
    signal.throwIfAborted()
    const checked = Math.floor(now() / 1000) * 1000
    let complete
    try {
      const auth = await lark.auth()
      const identity = state?.get('identity')
      if (identity && (identity.ownerId !== auth.ownerId || identity.appId !== auth.appId)) {
        throw new LarkError('当前飞书身份与此状态目录不匹配。', 'identity')
      }
      watch?.initialize(checked)
      if (cursor === null) {
        recoverLogin()
        baseline = cursor = checked
        if (enabled) {
          state.initialize(checked, { ownerId: auth.ownerId, appId: auth.appId })
          state.set('login', { status: 'local_ready', at: isoTime(checked) })
        }
        log(`首次游标 ${isoTime(cursor)}${enabled ? '' : '（预览）'}。`)
        return { complete: true, failures: 0 }
      }
      if (!scan && checked <= cursor) {
        if (loginExpiry) return { complete: false, failures: 0, loginExpired: true }
      }
      const searched = Boolean(scan) || checked > cursor
      complete = await collectSearch(auth, checked, onRequest)
      await watch?.poll(checked, auth, onRequest, canRequest)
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
    if (!enabled) return { complete, failures: 0 }
    state.clearOldAttempts(now())
    return { complete, failures: await deliverToRoutes(routes, drainRoute) }
  }

  async function poll() {
    let requests = 0
    try {
      return await pollRound(() => { requests += 1 }, () => requests < MAX_LARK_REQUESTS)
    } finally {
      log(`本轮飞书请求 ${requests} 次。`)
    }
  }

  return { start, poll }
}
