import { randomUUID } from 'node:crypto'
import { isChatId, isOpenId } from '../../lark.mjs'
import { WebError } from './auth.mjs'

const day = 86_400_000
export const internalId = (id) => typeof id === 'string' && /^[1-9]\d{0,19}$/.test(id)
export const validBinding = (row, time) => row && internalId(row.id) && time >= row.at && time - row.at < day
export const mismatch = () => { throw new WebError('mapping') }
const sentTime = (message) => Number(message.createTimeMs ?? message.createTime)
export const removed = (message) => message.isRemoved || message.status === 2 || message.deleted

export function reference(message, chatId) {
  const position = Number(message?.message_position)
  if (message?.chat_id !== chatId || message.deleted || !/^\d{1,16}$/.test(String(message.message_position)) ||
      !Number.isSafeInteger(position) || !/^\d{13}$/.test(String(message.create_time))) mismatch()
  return { position, time: Number(message.create_time) }
}

export function matchingPosition(messages, id, { position, time }) {
  const matches = messages.filter((message) => message.chatId === id && Number(message.position) === position)
  if (matches.length !== 1 || sentTime(matches[0]) !== time || removed(matches[0])) return
  return matches[0]
}

// Keep the registry-dependent shapes at the gateway boundary. Missing fields or
// incomplete search results cannot establish a unique conversation.
export function webReader(gateway) {
  return {
    async search(name) {
      const result = await gateway.call('search', { header: { query: name, locale: 'zh_CN', sessionSeqId: 1,
        searchSession: randomUUID(), searchContext: { sourceKey: 'messenger', tagName: 'SMART_SEARCH',
          entityItems: [{ type: 3 }], commonFilter: { includeOuterTenant: true } } } })
      const { header, results, failedEntityInfos, partialFailureEntities } = result
      if (!header || header.hasMore || header.errorCode || header.invokeAbnormalNotice ||
          failedEntityInfos?.length || partialFailureEntities?.length || !Array.isArray(results)) mismatch()
      const chatIds = [...new Set(results.filter((item) => item.type === 3).map((item) => item.id))]
      if (!chatIds.length || chatIds.length > 10 || !chatIds.every(internalId)) mismatch()
      const { chats } = await gateway.call('chats', { chatIds })
      if (chatIds.some((id) => chats?.[id]?.id !== id)) mismatch()
      return chatIds.filter((id) => chats[id].name === name)
    },
    async positions(chatId, positions) {
      const result = await gateway.call('byPosition', { chatId, positions })
      return Object.values(result.messages ?? {})
    }
  }
}

export function createBindings({ store, lark, reader, guard, now = Date.now }) {
  const rows = () => store.get('bindings') ?? {}
  async function bind(chatId, previous) {
    if (!isChatId(chatId)) mismatch()
    const { ownerId, appId = null } = await lark.auth()
    if (!isOpenId(ownerId) || (previous && (previous.ownerId !== ownerId || previous.appId !== appId))) mismatch()
    const { name } = await lark.chatInfo(chatId)
    if (typeof name !== 'string' || !name.trim()) mismatch()
    const latest = reference(await lark.latestMetadata(chatId), chatId)
    const candidates = [...new Set(await reader.search(name))]
    if (!candidates.length || candidates.length > 10 || !candidates.every(internalId)) mismatch()
    const matches = []
    for (const id of candidates) {
      const messages = await reader.positions(id, [latest.position])
      if (matchingPosition(messages, id, latest)) matches.push(id)
    }
    const [id] = matches
    if (matches.length !== 1 || (previous && previous.id !== id)) mismatch()
    guard.check()
    const row = { id, ownerId, appId, at: now() }
    store.update('bindings', (all) => {
      if (previous && all?.[chatId]?.at !== previous.at) mismatch()
      if (Object.entries(all ?? {}).some(([other, entry]) => other !== chatId && entry.id === id)) mismatch()
      return { ...all, [chatId]: row }
    })
    return row
  }
  async function verify(chatId, row) {
    try { return await bind(chatId, row) } catch (error) {
      guard.check()
      store.update('bindings', (all) => all?.[chatId]?.at === row.at ? { ...all, [chatId]: { failedAt: now() } } : all)
      throw error
    }
  }
  async function requireBinding(chatId, ownerId, appId) {
    const row = rows()[chatId]
    if (!row?.id || row.ownerId !== ownerId || row.appId !== appId) mismatch()
    return validBinding(row, now()) ? row : verify(chatId, row)
  }
  async function verifyNext() {
    const stale = Object.entries(rows()).find(([, row]) => row.id && !validBinding(row, now()))
    if (stale) await verify(...stale)
  }
  return { bind, requireBinding, verifyNext }
}

export function createReceiver({ store, userId, watched, hint, now = Date.now }) {
  const pending = []
  function receive(push) {
    const time = now()
    const byId = new Map(Object.entries(store.get('bindings') ?? {}).filter(([, row]) => validBinding(row, time))
      .map(([chatId, row]) => [row.id, chatId]))
    let ignored = 0
    for (const message of Object.values(push.messages ?? {})) {
      const id = message.chatId
      if (!internalId(id) || removed(message)) continue
      const chatId = byId.get(id)
      const type = message.chatType ?? push.chats?.[id]?.type
      let matched = false
      if (push.messagesAtMe?.[message.id] === true) {
        hint('mentioned')
        pending.push({ time, chatId, sentAt: sentTime(message) })
        if (pending.length > 256) pending.shift()
        matched = true
      }
      if (type === 1 && internalId(message.fromId) && message.fromId !== userId) {
        hint('direct_message')
        matched = true
      }
      if (chatId && watched(chatId, time)) {
        hint('chat', chatId)
        matched = true
      }
      if (!matched) ignored++
    }
    if (ignored) store.update('ignored', (count) => (count ?? 0) + ignored)
  }
  function mention(chatId, sentAt) {
    const time = now()
    while (pending.length && pending[0].time < time - 120_000) pending.shift()
    const index = pending.findIndex((item) => (!item.chatId || item.chatId === chatId) && item.sentAt === Date.parse(sentAt))
    if (index !== -1) pending.splice(index, 1)
    else store.update('misses', (prior) => [...(prior ?? []).filter((at) => at > time - day), time].slice(-1000))
  }
  return { receive, mention }
}

export function channelHealth(store, time, receive) {
  const connection = store.get('connection')
  const breaker = store.get('breaker')
  const last = store.get('lastPush')
  const misses = (store.get('misses') ?? []).filter((at) => at > time - day).length
  const stale = Object.values(store.get('bindings') ?? {}).filter((row) => !validBinding(row, time)).length
  const connected = connection?.status === 'connected' && time - connection.at < 90_000
  const reason = ['auth', 'identity', 'rate', 'protocol', 'remote', 'decode', 'reconnect', 'rejected'].includes(breaker?.reason)
    ? breaker.reason : 'breaker'
  const status = breaker ? `已熔断（${reason}），请核实后由本人执行 web reset` :
    !receive ? '接收关闭' : connected ? '已连接' : '未连接'
  return { id: 'web_channel', item: '网页通道', severity: 'warning', ok: !breaker && !stale && (!receive || (connected && misses <= 3)),
    next: `${status}。最近推送 ${last ? new Date(last).toISOString() : '暂无'}，24 小时漏推 ${misses} 条，待重新绑定 ${stale} 个群。` }
}
