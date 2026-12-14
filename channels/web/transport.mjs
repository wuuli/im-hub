import { createHash } from 'node:crypto'
import { isMessageId, isThreadId } from '../../lark.mjs'
import { internalId, matchingPosition, mismatch, reference, removed } from './receive.mjs'

const senderKind = (type) => type === 'user' ? 'user' : ['app', 'bot'].includes(type) ? 'bot' : undefined

export function richContent(gateway, text, mentions) {
  const { codec, schema } = gateway
  const dictionary = Object.create(null)
  const elementIds = []
  const atIds = mentions.map(({ id }) => id)
  const inner = []
  function append(tag, name, fields) {
    const key = String(elementIds.length + 1)
    elementIds.push(key)
    dictionary[key] = { tag, property: codec.encode(schema.names[name], fields) }
    inner.push(fields.content)
  }
  for (const { id, name } of mentions) append('AT', 'AtProperty', { userId: id, content: `@${name}` })
  if (text) append('TEXT', 'TextProperty', { content: text })
  const richText = { elementIds, elements: { dictionary }, innerText: inner.join(''), atIds }
  return { type: 4, version: 1, isNotified: true, content: { richText }, atUserIdList: atIds }
}

async function chatDetail(gateway, id) {
  const { chats } = await gateway.call('chats', { chatIds: [id] })
  const chat = chats?.[id]
  if (chat?.id !== id || ![2, 3].includes(chat.type)) mismatch()
  return chat
}

async function recent(reader, chat, count) {
  const end = Number(chat.lastMessagePosition)
  if (!Number.isSafeInteger(end) || end < 0 || chat.lastMessagePosition == null) mismatch()
  const messages = []
  for (let offset = 0; offset < count && offset <= end; offset += 50) {
    const positions = Array.from({ length: Math.min(count - offset, 50, end - offset + 1) }, (_, i) => end - offset - i)
    const page = await reader.positions(chat.id, positions)
    for (const message of page) {
      if (message.chatId !== chat.id || !positions.includes(Number(message.position))) mismatch()
      if (!removed(message)) messages.push(message)
    }
  }
  return messages
}

function memberKind(member, schema) {
  if (typeof member?.type === 'string') return senderKind(member.type.toLowerCase())
  const type = schema?.types[schema.commands.members.response]?.chatters?.type
  const enumeration = schema?.types[type]?.type?.type
  const labels = schema?.enums?.[enumeration]
  const name = Object.keys(labels ?? {}).find((key) => labels[key] === member?.type)
  return name && senderKind(name.toLowerCase())
}

async function memberDetails(gateway, ids) {
  const result = new Map()
  const unique = [...new Set(ids)]
  if (unique.length > 400 || !unique.every(internalId)) mismatch()
  for (let offset = 0; offset < unique.length; offset += 100) {
    const chatterIds = unique.slice(offset, offset + 100)
    const { chatters } = await gateway.call('members', { chatterIds })
    for (const id of chatterIds) {
      if (chatters?.[id]?.id !== id) mismatch()
      result.set(id, chatters[id])
    }
  }
  return result
}

// The web Chatter record has no open ID. Require independent evidence for
// confirmed human mentions from the same message on both sides.
function verifyMember(official, messages, chatId, internalChatId, openId, memberId) {
  const senders = new Set()
  for (const item of official) {
    if (item.chat_id !== chatId || item.deleted || item.sender?.sender_type !== 'user' || item.sender.id !== openId) continue
    const message = matchingPosition(messages, internalChatId, reference(item, chatId))
    if (message && message.fromType === 1) senders.add(message.fromId)
  }
  if (senders.size !== 1 || !senders.has(memberId)) mismatch()
}

async function resolveMentions(row, lark, gateway, reader, chat) {
  if (!row.bots.length && !row.users.length) return []
  if (row.users.length && (row.trigger !== 'owner' || !row.confirmed_at)) mismatch()
  const candidates = new Set()
  const messages = await recent(reader, chat, 200)
  const evidence = row.users.length ? await lark.readContext(row.chat_id, 50) : []
  for (const message of messages) {
    if (message.fromId) candidates.add(message.fromId)
    for (const id of message.atUserIdList ?? []) candidates.add(id)
  }
  const members = await memberDetails(gateway, candidates)
  const mentions = []
  for (const [kind, selectors] of [['bot', row.bots], ['user', row.users]]) {
    if (!selectors.length) continue
    const roster = await (kind === 'bot' ? lark.chatBots(row.chat_id) : lark.chatUsers(row.chat_id))
    for (const { id, name } of selectors) {
      const official = roster.filter((item) => item.name === name)
      if (official.length !== 1 || official[0].id !== id) mismatch()
      const matches = [...members.values()].filter((member) => member.name === name && memberKind(member, gateway.schema) === kind)
      const [match] = matches
      if (matches.length !== 1 || mentions.some((item) => item.id === match.id)) mismatch()
      if (kind === 'user') verifyMember(evidence, messages, row.chat_id, chat.id, id, match.id)
      mentions.push({ id: match.id, name })
    }
  }
  return mentions
}

async function replyFields(row, chat, lark, gateway, reader) {
  if (!row.parent_id) return {}
  const official = await lark.messageMetadata(row.parent_id)
  if (official?.message_id !== row.parent_id || (isThreadId(official.thread_id) ? official.thread_id : null) !== row.thread_id) mismatch()
  const ref = reference(official, row.chat_id)
  const parent = matchingPosition(await reader.positions(chat.id, [ref.position]), chat.id, ref)
  if (!internalId(parent?.id) || !internalId(parent.fromId)) mismatch()
  const sender = (await memberDetails(gateway, [parent.fromId])).get(parent.fromId)
  const kind = senderKind(official.sender?.sender_type)
  if (!kind || kind !== memberKind(sender, gateway.schema)) mismatch()
  const topic = chat.type === 3 || [2, 3].includes(chat.chatMode)
  const detail = await lark.chatInfo(row.chat_id)
  if (!detail.known || detail.topic !== topic) mismatch()
  const root = parent.rootId && parent.rootId !== '0' ? parent.rootId : parent.id
  if (!internalId(root) || (parent.threadMessageType === 2 && root === parent.id) ||
      (parent.threadMessageType === 1 && root !== parent.id)) mismatch()
  if (isMessageId(official.root_id) && official.root_id !== row.parent_id) {
    const rootMessage = await lark.messageMetadata(official.root_id)
    if (rootMessage?.message_id !== official.root_id) mismatch()
    const target = reference(rootMessage, row.chat_id)
    const verified = matchingPosition(await reader.positions(chat.id, [target.position]), chat.id, target)
    if (verified?.id !== root) mismatch()
  }
  return { parentId: parent.id, rootId: root, ...(!topic && row.in_thread && { isReplyInThread: true }) }
}

function bodyMatches(message, row) {
  const expected = [...row.bots, ...row.users].map(({ id }) => id)
  const mentions = message.mentions ?? []
  if (expected.length !== mentions.length || expected.some((id, i) => mentions[i].id !== id)) return false
  let content = message.body?.content
  if (typeof content === 'string') {
    try { content = JSON.parse(content) } catch { return false }
  }
  let text = content?.text
  if (typeof text !== 'string') return false
  for (const mention of mentions) {
    if (!mention.key || !text.startsWith(mention.key)) return false
    text = text.slice(mention.key.length)
  }
  return createHash('sha256').update(text).digest('hex') === row.text_hash
}

async function backfill(lark, row, sentAt) {
  const items = await lark.readContext(row.thread_id ?? row.chat_id, 50)
  const matching = items.filter((message) => isMessageId(message.message_id) && !message.deleted &&
    message.chat_id === row.chat_id && message.sender?.id === row.owner_id &&
    (!row.parent_id || message.parent_id === row.parent_id) && (!row.thread_id || message.thread_id === row.thread_id) &&
    Number(message.create_time) >= sentAt && Number(message.create_time) <= sentAt + 120_000 && bodyMatches(message, row))
  if (matching.length === 1) return matching[0].message_id
}

export function createTransport({ lark, gateway, bindings, reader, credentials, guard, verifyUser, now = Date.now }) {
  async function destination(row) {
    guard.check()
    if (!row.cid || row.transport !== 'web' || await verifyUser() !== credentials.userId) mismatch()
    const { id } = await bindings.requireBinding(row.chat_id, row.owner_id, row.app_id)
    return id
  }
  async function send(row) {
    let dispatched = false
    let chatId
    let reply
    let internal
    let sentAt
    try {
      chatId = await destination(row)
      const chat = await chatDetail(gateway, chatId)
      reply = await replyFields(row, chat, lark, gateway, reader)
      const mentions = await resolveMentions(row, lark, gateway, reader, chat)
      const request = { chatId, cid: row.cid, ...reply, ...richContent(gateway, row.text, mentions) }
      guard.check()
      sentAt = now()
      const { message } = await gateway.call('send', request, row.cid, () => { dispatched = true })
      if (/^-\d+$/.test(message?.id)) {
        try { guard.failure('rejected') } catch { /* The rejection is definitive even when it trips the breaker. */ }
        return { status: 'failed', reason: 'rejected' }
      }
      if (!internalId(message?.id) || (message.chatId && message.chatId !== chatId) ||
          (message.parentId && message.parentId !== reply.parentId) ||
          (message.cid && message.cid !== row.cid) || (message.fromId && message.fromId !== credentials.userId)) mismatch()
      internal = message.id
    } catch (error) {
      if (!dispatched || error.kind === 'rejected') return { status: 'failed', reason: error.kind ?? 'mapping' }
      try {
        guard.check()
        const messages = await recent(reader, await chatDetail(gateway, chatId), 50)
        const matches = messages.filter((message) => internalId(message.id) && message.cid === row.cid &&
          message.fromId === credentials.userId && (!reply.parentId || message.parentId === reply.parentId))
        if (matches.length === 1) internal = matches[0].id
      } catch { /* No replay when a read cannot confirm the write. */ }
      if (!internal) return { status: 'unknown' }
    }
    let messageId
    try { messageId = await backfill(lark, row, sentAt) } catch { /* The internal ID already confirms delivery. */ }
    return { status: 'sent', internalId: internal, messageId }
  }
  async function recall(row) {
    let dispatched = false
    try {
      const chatId = await destination(row)
      const id = row.internal_id
      if (!internalId(id) || row.status !== 'sent') mismatch()
      const { messages } = await gateway.call('byId', { messageIds: [id] })
      const matches = Object.values(messages ?? {}).filter((entry) => entry.id === id)
      const [message] = matches
      if (matches.length !== 1 || message.chatId !== chatId || message.fromId !== credentials.userId || removed(message) ||
          (message.cid && message.cid !== row.cid)) mismatch()
      await gateway.call('recall', { id }, undefined, () => { dispatched = true })
      return { status: 'recalled' }
    } catch (error) {
      return { status: dispatched && error.kind !== 'rejected' ? 'unknown' : 'failed' }
    }
  }
  return { send, recall }
}
