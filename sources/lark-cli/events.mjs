import { isChatId, isMessageId, isOpenId, isThreadId } from './lark.mjs'

const isPosition = (value) => /^\d{1,16}$/.test(String(value))
const appLinkHost = (brand) => brand === 'lark' ? 'applink.larksuite.com' : 'applink.feishu.cn'
export const isoTime = (time) => new Date(time).toISOString()

export function messageTime(value) {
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
