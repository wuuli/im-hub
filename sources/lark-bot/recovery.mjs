import { isChatId, LarkError } from '../lark-cli/lark.mjs'
import { messageTime } from '../lark-cli/events.mjs'

const outageMs = 60_000
const pollMs = 30_000
const overlapMs = 60_000

async function pages(read, visit, signal) {
  let token
  const used = new Set()
  do {
    signal.throwIfAborted()
    const page = await read(token)
    signal.throwIfAborted()
    visit(page)
    token = page.nextPage
    if (used.has(token)) throw new LarkError('机器人历史分页重复。', 'invalid')
    used.add(token)
  } while (token)
}

// Record the gap before starting any I/O. Only close it after a complete pass begun
// after reconnection. A crash replays the saved window through the same admission ledger.
export function createRecovery({ state, config, lark, signal, now, log }) {
  const { profile, allowedChats, includeDirect = true } = config
  const previous = state.get('botConnection')
  const saved = previous?.profile === profile ? previous : {}
  const started = now()
  const record = {
    profile,
    status: 'connecting',
    lastStreamAt: saved.lastStreamAt,
    lastPollAt: saved.lastPollAt,
    since: saved.since ?? saved.at ?? started,
    pollError: saved.pollError
  }
  const direct = new Set((state.get('botDirectChats') ?? state.botDirectChats?.() ?? []).filter(isChatId))
  const groups = new Set(allowedChats)
  let pending = saved.since != null || saved.at != null
  let polling = saved.mode === 'polling'
  let nextPoll = 0
  let generation = 0
  let failures = 0
  // One inaccessible chat must not force repeated full scans of all the healthy chats.
  const completed = new Map()

  function heartbeat() {
    const at = now()
    const ready = record.status === 'ready' && failures === 0
    if (record.since != null && (at - record.since >= outageMs || failures >= 2)) polling = true
    if (record.status === 'stopped') record.mode = 'stopped'
    else if (ready) record.mode = pending ? 'recovering' : 'stream'
    else record.mode = polling ? 'polling' : 'connecting'
    state.set('botConnection', { ...record, at, identityFailures: failures })
  }

  function gap(at = now()) {
    record.since = Math.min(record.since ?? at, at)
    pending = true
    generation++
  }

  function mark(status) {
    if (status === 'ready') {
      record.lastStreamAt = now()
      if (!pending && !polling) record.since = null
      if (record.since != null) pending = true
      if (record.status !== 'ready') nextPoll = 0
    } else if (status !== 'stopped' && (record.status === 'ready' || (status === 'retrying' && !pending))) gap()
    record.status = status
    heartbeat()
  }

  function identity(ok) {
    if (!ok) {
      failures++
      if (failures === 1) gap()
    } else {
      if (failures) nextPoll = 0
      failures = 0
    }
    heartbeat()
  }

  function remember(chatId) {
    if (direct.has(chatId)) return
    direct.add(chatId)
    state.set('botDirectChats', [...direct])
    if (pending) generation++
  }

  async function tick(receive) {
    heartbeat()
    const end = now()
    if (!['polling', 'recovering'].includes(record.mode) || end < nextPoll) return
    const closing = record.mode === 'recovering'
    const pass = generation
    const since = record.since
    nextPoll = end + pollMs
    let error
    async function attempt(read, visit) {
      try {
        await pages(read, visit, signal)
        return true
      } catch (failure) {
        signal.throwIfAborted()
        if (!(failure instanceof LarkError)) throw failure
        error = failure.kind === 'permissions' ? 'permissions' : (error ?? 'incomplete')
        return false
      }
    }
    const discovered = new Set()
    if (!allowedChats) {
      await attempt(
        (token) => lark.botGroups(token),
        ({ items }) => {
          for (const id of items) discovered.add(id)
        }
      )
      if (!error) groups.clear()
      for (const id of discovered) groups.add(id)
    }
    // Group enumeration does not include DMs, even with full IM permissions.
    const chats = new Set([...(includeDirect ? direct : []), ...groups])
    for (const chatId of chats) {
      const start = Math.max(0, (completed.get(chatId) ?? since) - overlapMs)
      const success = await attempt(
        (pageToken) => lark.list({ chatId, start, end, pageToken }),
        ({ messages }) => {
          for (const row of messages) {
            const time = messageTime(row?.create_time)
            if (row?.chat_id !== chatId || !(time >= start && time < end) || row.deleted) continue
            receive({
              ...row,
              type: 'im.message.receive_v1',
              chat_type: direct.has(chatId) ? 'p2p' : 'group',
              sender_id: row.sender?.id,
              sender_type: row.sender?.sender_type
            })
          }
        }
      )
      if (success && pass === generation) completed.set(chatId, end)
    }
    record.pollError = error
    if (error) {
      log('机器人历史读取不完整，保留窗口重试。')
    } else {
      completed.clear()
      record.lastPollAt = now()
      if (closing && pass === generation && record.status === 'ready' && !failures) {
        pending = false
        polling = false
        record.since = null
        log('机器人消息已补收，恢复长连接接收。')
      } else if (pass === generation) record.since = end
    }
    heartbeat()
  }

  return {
    mark,
    heartbeat,
    tick,
    identity,
    remember,
    direct,
    groups,
    dropped() {
      completed.clear()
      gap(now() - overlapMs)
      nextPoll = 0
      heartbeat()
    },
    received() {
      record.lastStreamAt = now()
    }
  }
}
