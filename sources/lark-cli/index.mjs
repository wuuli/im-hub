import { parseChat } from './targets.mjs'
import { createWatch, createSubscriptionPoller, DEFAULT_TOPIC_LIMIT } from './watch.mjs'
import { messageTime, toEvent, isoTime } from './events.mjs'
import { SEARCH_TYPES, LarkError } from './lark.mjs'
import { hubMessage } from '../../message.mjs'
export { isMessageId, SEARCH_TYPES, LarkError } from './lark.mjs'

const LOOKBACK_MS = 60_000
const capabilities = Object.freeze({ mentions: true, direct: true, watch_chat: true, watch_thread: true,
  read: true, context: true, realtime: false, resolve: true, doc_comments: false })

export function createLarkSource({ lark, state, log = () => {}, enabled = false, watchChats = [],
  topicLimit = DEFAULT_TOPIC_LIMIT, includeOwnWatchedMessages = false }) {
  const options = { lark, state, watchChats, topicLimit, toEvent, messageTime, log, includeOwnWatchedMessages }
  const watch = enabled && createWatch(options)
  const pollSubscriptions = enabled && createSubscriptionPoller(options)
  let scan
  let iterator

  async function* collectSearch({ auth, checked, onRequest, pageLimit, cursor, baseline }) {
    if (!scan && checked <= cursor) return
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
      throw new LarkError('轮询期间飞书身份发生变化。', 'invalid', 'identity')
    }
    for (const [type, pageToken] of scan.pages) {
      if (pageToken === null) continue
      const { messages, nextPage } = await lark.search(type, { ...scan, pageToken, pageLimit, onRequest })
      for (const message of messages) {
        const event = toEvent(message, type, auth, scan)
        if (event && !state?.has(event.message_id)) {
          scan.events.set(event.message_id, event)
        }
      }
      scan.pages.set(type, nextPage)
    }
    if ([...scan.pages.values()].some(Boolean)) {
      log('本轮搜索到达分页上限，保留游标。')
      yield { events: [], complete: false }
      return
    }
    const events = [...scan.events.values()].sort((left, right) => left.time.localeCompare(right.time))
    log(`搜索窗口 ${isoTime(scan.start)} 至 ${isoTime(scan.end)}，命中 ${events.length} 条。`)
    const time = scan.end
    scan = null
    yield { events, time }
  }

  async function* batches(round) {
    const { auth, checked, subscriptions, onRequest, canRequest, canPollSubscription } = round
    if (enabled) yield* pollSubscriptions(subscriptions, checked, auth, onRequest, canPollSubscription)
    yield* collectSearch(round)
    if (enabled) yield* watch.poll(checked, auth, onRequest, canRequest, subscriptions.length > 0)
  }

  async function health() {
    const auth = await lark.auth()
    const identity = state?.get?.('identity')
    if (identity && (identity.ownerId !== auth.ownerId || identity.appId !== auth.appId)) {
      throw new LarkError('当前飞书身份与此状态目录不匹配。', 'invalid', 'identity')
    }
    return auth
  }
  return {
    id: 'feishu', type: 'lark-cli', capabilities, init: health, health,
    get scanning() { return Boolean(scan) },
    watchGroups: (at) => watch && watch.initialize(at),
    deliveryCheckpoints: watch?.deliveryCheckpoints,
    // Each returned page is an atomic checkpoint. Resume only after the core commits it.
    async poll(round) {
      iterator ??= batches(round)
      try {
        const { value, done } = await iterator.next()
        if (done) { iterator = null; return { events: [], cursors: { done: true } } }
        const { events, ...cursors } = value
        return { events: events.map((event) => hubMessage(event, round.auth.ownerId)), cursors: { ...cursors, more: true } }
      } catch (error) { iterator = null; throw error }
    },
    read: (ids) => lark.readMessages(ids),
    context: (conversation, n = 10) => lark.readContext(conversation.id ?? conversation, n),
    resolve(target) {
      if (typeof target === 'string') return lark.findChats(target)
      return { id: parseChat(target.link ?? target.id) }
    },
    reset() { scan = null; iterator = null },
    close() { scan = null; iterator = null }
  }
}
