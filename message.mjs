// Keep the existing wire and SQLite payload formats at the boundaries. The extra
// thread/root distinction matters for old queued rows and link-less notifications.
const kinds = { direct_message: 'direct', chat_update: 'watched' }
const types = { direct: 'direct_message', watched: 'chat_update' }
// Document comment notices name a comment thread on a document instead of a chat.
export const COMMENT_TYPES = ['bot_doc_comment']
const commentFields = ['file_token', 'file_type', 'comment_id', 'reply_id', 'notice_type']

export function hubMessage(event, account = null) {
  if (event.key && event.conversation) return event
  const source = event.source ?? 'feishu'
  const id = event.message_id
  if (COMMENT_TYPES.includes(event.type)) {
    const senderId = event.sender_open_id ?? event.senderOpenId ?? null
    return { source, account, id, key: `${source}:${id}`, kind: event.type,
      conversation: { kind: 'doc_comment', id: event.comment_id, parent: event.file_token },
      sender: { id: senderId, is_self: Boolean(account && senderId === account), is_bot: false },
      time: event.time, comment: Object.fromEntries(commentFields.map((key) => [key, event[key]])), includeSender: true }
  }
  const topic = event.thread_id ?? event.root_id
  const dm = event.type === 'direct_message' || event.type === 'bot_direct_message'
  const senderId = event.sender_open_id ?? event.senderOpenId ?? null
  return { source, account, id, key: `${source}:${id}`, kind: kinds[event.type] ?? event.type,
    ...(event.type === 'bot_card_action' && { card: { card_message_id: event.card_message_id, action: event.action } }),
    conversation: topic && !dm ? { kind: 'thread', id: topic, parent: event.chat_id } :
      { kind: dm ? 'dm' : 'group', id: event.chat_id, parent: null },
    sender: { id: senderId, is_self: Boolean(event.ownWatched || (account && senderId === account)), is_bot: false },
    time: event.time, link: event.message_link,
    thread: event.thread_id, root: event.root_id, chatLink: event.chatLink,
    updateKey: event.updateKey, subscriptionOnly: event.subscriptionOnly,
    // Watch updates historically omit the sender from the notification payload.
    includeSender: event.sender_open_id !== undefined, ownWatched: event.ownWatched }
}

export function notificationEvent(message) {
  const { conversation, sender, includeSender, thread, root, chatLink, ownWatched } = message
  if (message.comment) {
    return { type: message.kind, message_id: message.id, ...message.comment, sender_open_id: sender.id, time: message.time }
  }
  return { type: types[message.kind] ?? message.kind, chat_id: conversation.parent ?? conversation.id,
    ...message.card,
    message_id: message.id, ...(thread && { thread_id: thread }), ...(root && { root_id: root }),
    ...(includeSender && { sender_open_id: sender.id }), time: message.time, message_link: message.link,
    ...(chatLink && { chatLink }), ...(ownWatched && { ownWatched }) }
}

export function deliveryResult(result) {
  if (result.ok) return { ok: true, receipt: result.receipt ?? null }
  return { ok: false, retryable: Boolean(result.retry), ambiguous: Boolean(result.ambiguous || result.requestId),
    reason: result.reason, retryDelay: result.retryDelay, ...(result.requestId && { request_id: result.requestId }),
    ...(result.unsent && !result.requestId && { unsent: true }) }
}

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
