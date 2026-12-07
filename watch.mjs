import { isMessageId, LarkError } from './lark.mjs'

export const TOPIC_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000
export const DEFAULT_TOPIC_LIMIT = 30
const LOOKBACK_MS = 60_000
const COLD_TOPIC_MS = 24 * 60 * 60_000
const COLD_TOPIC_INTERVAL_MS = 5 * 60_000

function roundRobin(keys, previous) {
  const pivot = keys.findIndex((key) => key > previous)
  return pivot < 0 ? keys : [...keys.slice(pivot), ...keys.slice(0, pivot)]
}

const topicId = ({ threadId, rootId }) => threadId ?? rootId
const compareTime = (left, right) => left.time.localeCompare(right.time)

export function updatePayload(events) {
  const ordered = [...events].sort(compareTime)
  const first = ordered[0]
  const last = ordered.at(-1)
  const { type, chat_id, thread_id, root_id } = first
  return {
    type, chat_id,
    ...(thread_id ? { thread_id } : root_id && { root_id }),
    message_ids: ordered.map(({ message_id }) => message_id),
    count: ordered.length, first_time: first.time, last_time: last.time,
    link: ordered.findLast(({ message_link }) => message_link)?.message_link ?? first.chatLink
  }
}

export function createWatch({ lark, state, watchChats, topicLimit, toEvent, messageTime, log, admit, matchNames,
  includeOwnWatchedMessages }) {
  const groups = new Set(watchChats)
  const scans = new Map()
  let lastScanned = ''

  function initialize(checked) {
    const previous = state.get('watchGroups') ?? {}
    const added = watchChats.filter((id) => !previous[id])
    const next = Object.fromEntries(watchChats.map((id) => [
      id, previous[id] ?? { baseline: checked, cursor: checked }
    ]))
    if (Object.keys(previous).length !== groups.size || added.length) {
      state.configureWatchGroups(next, added, matchNames)
    }
  }

  function deliveryCheckpoints(events, deliveredAt) {
    const { type } = events[0]
    if (type === 'chat_update' || type === 'thread_update') {
      return [[type === 'chat_update' ? 'lastChatUpdate' : 'lastThreadUpdate', new Date(deliveredAt).toISOString()]]
    }
    const mentions = events.filter((event) => event.type === 'mentioned')
    if (!mentions.length) return []
    let topics = (state.get('trackedTopics') ?? []).filter((topic) => topic.expiresAt > deliveredAt)
    for (const event of mentions) {
      const threadId = event.thread_id
      const rootId = event.root_id ?? event.message_id
      const matches = (topic) => topic.chatId === event.chat_id &&
        ((threadId && threadId === topic.threadId) || rootId === topic.rootId)
      const previous = topics.find(matches)
      const baseline = Date.parse(event.time) + 1
      const expiresAt = deliveredAt + TOPIC_LIFETIME_MS
      topics = topics.filter((topic) => !matches(topic))
      topics.push({
        chatId: event.chat_id, threadId: threadId ?? previous?.threadId,
        rootId: event.root_id ?? previous?.rootId ?? rootId,
        baseline: previous?.baseline ?? baseline, cursor: previous?.cursor ?? baseline,
        expiresAt
      })
    }
    const excess = topics.length - topicLimit
    if (excess > 0) {
      topics.splice(0, excess)
      log(`话题跟踪达到上限，移除最早登记或续期的 ${excess} 个话题。`)
    }
    return [['trackedTopics', topics]]
  }

  function scopesAt(checked, groupState, topics) {
    const scopes = new Map()
    for (const [chatId, checkpoint] of Object.entries(groupState)) {
      scopes.set(chatId, { chatId, checkpoint, topics: [] })
    }
    for (const topic of topics) {
      if (groups.has(topic.chatId)) continue
      const key = topic.threadId ?? topic.chatId
      if (!scopes.has(key)) scopes.set(key, { chatId: topic.chatId, threadId: topic.threadId, topics: [] })
      scopes.get(key).topics.push(topic)
    }
    for (const scope of scopes.values()) {
      const checkpoints = scope.checkpoint ? [scope.checkpoint] : scope.topics
      scope.start = Math.max(0, Math.min(...checkpoints.map(({ baseline, cursor }) =>
        Math.max(baseline, cursor - LOOKBACK_MS))))
      scope.end = checked
      scope.due = checkpoints.some(({ cursor }) => cursor < checked)
    }
    return scopes
  }

  function collect(scan, message, auth, baseline) {
    if (message?.chat_id !== scan.chatId || !isMessageId(message.message_id) || state.has(message.message_id)) return
    const time = messageTime(message.create_time)
    if (!Number.isFinite(time) || time < scan.start || time >= scan.end) return
    const matchesWindow = ({ baseline, cursor }) => time >= Math.max(baseline, cursor - LOOKBACK_MS)
    const topic = scan.topics.find((candidate) =>
      message.message_id !== candidate.rootId && matchesWindow(candidate) &&
      (scan.threadId || (message.root_id || message.parent_id) === candidate.rootId))
    if (!(topic || (scan.checkpoint && matchesWindow(scan.checkpoint)))) return

    const window = { start: scan.start, end: scan.end, baseline }
    const mentioned = toEvent(message, 'mentioned', auth, window)
    if (mentioned) {
      scan.events.set(mentioned.message_id, mentioned)
      return
    }
    const event = toEvent(message, 'watched', auth, { ...window,
      includeOwnWatchedMessages: includeOwnWatchedMessages && Boolean(scan.checkpoint) })
    if (!event) return
    const { chat_id, message_id, message_link, thread_id, root_id, sender_open_id } = event
    scan.events.set(message_id, {
      type: topic ? 'thread_update' : 'chat_update', chat_id, message_id, message_link,
      time: event.time, chatLink: event.chatLink, senderOpenId: sender_open_id,
      ...(sender_open_id === auth.ownerId && { ownWatched: true }),
      ...(topic ? (topic.threadId ? { thread_id: topic.threadId } : { root_id: topic.rootId }) :
        (thread_id ? { thread_id } : root_id && { root_id })),
      updateKey: topic ? topicId(topic) : chat_id
    })
  }

  async function poll(checked, auth, onRequest, canRequest, prioritizeSubscriptions = false) {
    const baseline = state.get('baseline')
    const groupState = state.get('watchGroups') ?? {}
    const saved = state.get('trackedTopics') ?? []
    const active = saved.filter((topic) => topic.expiresAt > checked)
    if (active.length !== saved.length) state.set('trackedTopics', active)
    const topics = prioritizeSubscriptions ? active.filter((topic) =>
      checked - (topic.lastActivity ?? topic.expiresAt - TOPIC_LIFETIME_MS) < COLD_TOPIC_MS ||
      checked - topic.cursor >= COLD_TOPIC_INTERVAL_MS) : active
    const scopes = scopesAt(checked, groupState, topics)
    for (const key of scans.keys()) {
      if (!scopes.has(key)) scans.delete(key)
    }
    const keys = [...scopes.keys()].sort()
    const queue = roundRobin(keys, lastScanned)

    while (queue.length && canRequest()) {
      const key = queue.shift()
      const scope = scopes.get(key)
      if (!scope.due) continue
      lastScanned = key
      const scan = scans.get(key) ?? { ...scope, events: new Map() }
      // Expiration can remove just one of several topics sharing a chat scan.
      scan.topics = scan.topics.filter((topic) => scope.topics.some((active) =>
        topicId(active) === topicId(topic) && active.baseline === topic.baseline))
      if (!scan.checkpoint && !scan.topics.length) {
        scans.delete(key)
        queue.push(key)
        continue
      }
      try {
        const { messages, nextPage } = await lark.list({ ...scan, onRequest })
        for (const message of messages) collect(scan, message, auth, baseline)
        const reachedHistory = scan.threadId &&
          messages.some((message) => messageTime(message.create_time) < scan.start)
        if (nextPage && !reachedHistory) {
          scans.set(key, { ...scan, pageToken: nextPage })
          queue.push(key)
          continue
        }
        const checkpoints = []
        const activeIds = new Set(scan.topics.map(topicId))
        if (scan.checkpoint) {
          groupState[scan.chatId] = { ...scan.checkpoint, cursor: scan.end }
          checkpoints.push(['watchGroups', groupState])
        }
        const advance = (topic) => topic.cursor < scan.end &&
          scan.start <= Math.max(topic.baseline, topic.cursor - LOOKBACK_MS) &&
          (activeIds.has(topicId(topic)) || (scan.checkpoint && topic.chatId === scan.chatId))
        // A mention delivery can register or renew topics while the CLI read is in flight.
        const latestTopics = state.get('trackedTopics') ?? []
        if (latestTopics.some(advance)) {
          checkpoints.push(['trackedTopics', latestTopics.map((topic) => {
            if (!advance(topic)) return topic
            const last = prioritizeSubscriptions && [...scan.events.values()].findLast((event) =>
              (topic.threadId && topic.threadId === event.thread_id) ||
              (topic.rootId === event.root_id && topic.rootId !== event.message_id))
            return { ...topic, cursor: scan.end, ...(last && { lastActivity: Date.parse(last.time) }) }
          })])
        }
        const events = [...scan.events.values()].filter((event) =>
          scan.checkpoint || event.updateKey === undefined || activeIds.has(event.updateKey))
        admit(events, undefined, checkpoints)
        scans.delete(key)
      } catch (error) {
        if (!(error instanceof LarkError) || !['permissions', 'transient'].includes(error.kind)) throw error
        scans.delete(key)
        log(`${scope.checkpoint ? '监听群' : '跟踪话题'}查询失败，保留游标。${error.message}`)
      }
    }
  }

  return { initialize, poll, deliveryCheckpoints }
}

export function createSubscriptionPoller({ lark, state, toEvent, messageTime, admit, log }) {
  const scans = new Map()
  let lastScanned = ''
  return async (subscriptions, checked, auth, onRequest, canRequest) => {
    const scopes = new Map()
    for (const row of subscriptions) {
      if (row.cursor >= checked) continue
      const key = row.thread_id ?? row.chat_id
      if (!scopes.has(key)) scopes.set(key, { chatId: row.chat_id, threadId: row.thread_id, rows: [] })
      scopes.get(key).rows.push(row)
    }
    for (const key of scans.keys()) {
      if (!scopes.has(key)) scans.delete(key)
    }
    const queue = roundRobin([...scopes.keys()].sort(), lastScanned)
    while (queue.length && canRequest()) {
      const key = queue.shift()
      lastScanned = key
      const scope = scopes.get(key)
      const signature = scope.rows.map(({ id, cursor }) => `${id}:${cursor}`).join(',')
      const previous = scans.get(key)
      const scan = previous?.signature === signature ? previous : {
        ...scope, signature, end: checked,
        start: Math.min(...scope.rows.map((row) => Math.max(row.started_at, row.cursor - LOOKBACK_MS)))
      }
      try {
        const { messages, nextPage } = await lark.list({ ...scan, onRequest })
        const events = []
        for (const raw of messages) {
          if ((scan.chatId && raw.chat_id !== scan.chatId) || state.has(raw.message_id)) continue
          const inThread = scan.rows.some((row) => row.kind === 'thread' && raw.message_id !== row.root_id &&
            ((row.thread_id && (raw.thread_id === row.thread_id || scan.threadId === row.thread_id)) ||
              (row.root_id && (raw.root_id || raw.parent_id) === row.root_id)))
          if (!inThread && !scan.rows.some(({ kind }) => kind === 'chat')) continue
          // The thread endpoint already scoped the result, including replies whose metadata omits thread_id.
          const message = scan.threadId && !raw.thread_id ? { ...raw, thread_id: scan.threadId } : raw
          const window = { start: scan.start, end: scan.end, baseline: scan.start }
          const mentioned = toEvent(message, 'mentioned', auth, window)
          const watched = mentioned ?? toEvent(message, 'watched', auth, window)
          if (!watched) continue
          events.push({ ...watched, subscriptionOnly: true,
            type: mentioned ? 'mentioned' : inThread || watched.root_id || watched.thread_id ?
              'thread_update' : 'chat_update' })
        }
        const older = scan.threadId && messages.some((message) => messageTime(message.create_time) < scan.start)
        if (nextPage && !older) {
          admit(events)
          scans.set(key, { ...scan, pageToken: nextPage })
          queue.push(key)
        } else {
          admit(events, undefined, [], scan.rows.map(({ id }) => [id, scan.end]))
          scans.delete(key)
        }
      } catch (error) {
        if (!(error instanceof LarkError) || !['permissions', 'transient'].includes(error.kind)) throw error
        scans.delete(key)
        log(`订阅查询失败，保留游标。${error.message}`)
      }
    }
  }
}
