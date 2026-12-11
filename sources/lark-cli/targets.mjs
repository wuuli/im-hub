import { InputError } from '../../config.mjs'
import { isChatId, isMessageId, isThreadId } from './lark.mjs'

export function parseChat(input) {
  input = input.trim()
  if (isChatId(input)) return input
  const link = URL.parse(input)
  if (link?.protocol === 'https:' &&
      /^(?:[a-z0-9-]+\.)*(?:feishu\.cn|larksuite\.com)$/i.test(link.hostname) &&
      link.pathname === '/client/chat/open') {
    const id = link.searchParams.get('openChatId')
    if (isChatId(id)) return id
  }
  throw new InputError('请输入飞书群聊编号或含 openChatId 的群定位链接。邀请链接请改用 find-chat 搜群。')
}

export async function resolveSubscription(input, lark, now) {
  const target = input.trim()
  if (isThreadId(target)) {
    // Topic history is read without start/end filters. Probe once to check visibility.
    await lark.list({ threadId: target, start: now, end: now })
    return { kind: 'thread', target, threadId: target }
  }
  if (isMessageId(target)) {
    const root = await lark.messageMetadata(target)
    if (!root || !isChatId(root.chat_id) || root.deleted) throw new InputError('该话题消息无法读取。')
    const rootId = [root.root_id, root.parent_id, target].find(isMessageId)
    const threadId = isThreadId(root.thread_id) ? root.thread_id : undefined
    return { kind: 'thread', target: threadId ?? rootId, chatId: root.chat_id, threadId, rootId }
  }
  const link = URL.parse(target)
  if (link?.protocol === 'https:' && /^(?:[a-z0-9-]+\.)*(?:feishu\.cn|larksuite\.com)$/i.test(link.hostname) &&
    link.pathname === '/client/thread/open') {
    const threadId = ['openthreadid', 'open_thread_id', 'openThreadId'].map((key) => link.searchParams.get(key)).find(isThreadId)
    if (!threadId) throw new InputError('话题链接需包含有效的 thread_id。')
    return resolveSubscription(threadId, lark, now)
  }
  const chatId = parseChat(target)
  await lark.checkChat(chatId)
  return { kind: 'chat', target: chatId, chatId }
}
