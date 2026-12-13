// One Feishu conversation maps to one Orca chat of the target bot.
//   Topic group: one chat per thread_id.
//   Ordinary group: one chat per chat_id plus the replied-to root message, or per chat_id without a root.
//   Direct message: one chat per counterpart.
// `chat` is the group's metadata when known: { topic: boolean, known: boolean }.

const isDirect = (event) => event.type === 'bot_direct_message' || event.type === 'direct_message'

export function conversationKey(event, chat) {
  if (isDirect(event)) return `dm:${event.sender_open_id ?? event.chat_id}`
  const topic = chat?.known ? chat.topic : Boolean(event.thread_id)
  if (topic) {
    // A topic post that arrives without a thread ID is the root of its own topic.
    return event.thread_id ? `thread:${event.thread_id}` : `topic:${event.chat_id}:${event.root_id ?? event.message_id}`
  }
  return event.root_id ? `group:${event.chat_id}:${event.root_id}` : `group:${event.chat_id}`
}

// Keys that later replies to these top-level messages will use, so a reply chain continues in the
// chat its first message went to.
export function replyKeys(events, chat) {
  return [...new Set(events.filter((event) => !isDirect(event) && !event.root_id && !event.thread_id)
    .map((event) => conversationKey({ ...event, root_id: event.message_id }, chat)))]
}

// The message whose text names the conversation, if any: the root of a reply or topic.
export function titleMessageId(event, chat) {
  if (isDirect(event)) return undefined
  const key = conversationKey(event, chat)
  if (key.startsWith('thread:') || key.startsWith('topic:')) return event.root_id ?? event.message_id
  return event.root_id
}

const clean = (text, limit) => {
  const flat = String(text).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, ' ').replace(/\s+/g, ' ').trim()
  return [...flat].length > limit ? `${[...flat].slice(0, limit - 1).join('')}…` : flat
}

function plainText(message) {
  const content = message?.content
  if (message?.deleted || typeof content !== 'string' || !content) return ''
  let parsed
  try { parsed = JSON.parse(content) } catch { return content }
  if (typeof parsed === 'string') return parsed
  if (typeof parsed?.text === 'string') return parsed.text
  if (typeof parsed?.title === 'string' && parsed.title.trim()) return parsed.title
  const rows = Array.isArray(parsed?.content) ? parsed.content : []
  return rows.flat().map((node) => typeof node?.text === 'string' ? node.text : '').join('')
}

const mergeRequestPatterns = [
  [/\/merge_requests\/(\d+)/, 'MR !'],
  [/\/pull\/(\d+)/, 'PR #'],
  [/\bMR\s*[!#]?\s*(\d+)/i, 'MR !'],
  [/(?:^|\s)!(\d{2,})\b/, 'MR !']
]

// An MR number if the text names one, else the first line as the topic title.
export function topicLabel(message) {
  const text = plainText(message)
  for (const [pattern, prefix] of mergeRequestPatterns) {
    const match = text.match(pattern)
    if (match) return `${prefix}${match[1]}`
  }
  const line = text.split(/\r?\n/).map((row) => row.replace(/@\S+/g, ' ').trim()).find(Boolean)
  return line ? clean(line, 40) : undefined
}

export function chatSubject({ direct, senderName, chatName, label }) {
  if (direct) return `私聊 · ${clean(senderName || '飞书用户', 40)}`
  const name = clean(chatName || '飞书群聊', 60)
  return label ? `${name} · ${clean(label, 60)}` : name
}

export const continuationNote = (link) =>
  `接续之前的会话：原 Orca 会话已关闭，此处继续跟进。\n话题链接 ${link ?? '飞书未提供'}\n\n`
