import { InputError } from './config.mjs'
import { isChatId, isMessageId, isThreadId } from './lark.mjs'
import { isAutomationId } from './routes.mjs'
import { parseChat } from './setup.mjs'

const types = ['mentioned', 'chat_update', 'thread_update']
const isTime = (value) => /^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d{1,3})?)?(?:Z|[+-]\d\d:\d\d)$/.test(value)
const redactNote = (value) => value.replace(/\S*:\/\/\S+/g, '[链接已隐藏]').replace(/[\p{Cc}\p{Cf}]/gu, ' ')

export const subscriptionUsage = `
  node cli.mjs wake <自动化 UUID> [--bot 名称或ID]
  node cli.mjs sub <群或话题编号/链接> --until <带时区的时间> [--types 类型,...] [--note 备注] [--bot 名称或ID]
  node cli.mjs unsub <订阅编号> [--bot 名称或ID]
  node cli.mjs subs [--bot 名称或ID]
  node cli.mjs inbox [--bot 名称或ID]`

export function parseSubscriptionArgs(args) {
  const [command, ...tail] = args
  if (!['wake', 'sub', 'unsub', 'subs', 'inbox'].includes(command)) return null
  const takesTarget = ['wake', 'sub', 'unsub'].includes(command)
  const target = takesTarget ? tail.shift() : null
  const allowed = command === 'sub' ? ['--until', '--types', '--note', '--bot'] : ['--bot']
  const flags = new Map()
  const invalid = () => { throw new InputError(`用法：${subscriptionUsage}`) }
  for (let i = 0; i < tail.length; i += 2) {
    const flag = tail[i]
    const value = tail[i + 1]
    if (!allowed.includes(flag) || flags.has(flag) || !value || value.startsWith('--')) invalid()
    flags.set(flag, value)
  }
  const expiresAt = Date.parse(flags.get('--until'))
  const selection = [...new Set(flags.get('--types')?.split(',').map((type) => type.trim()) ?? types)]
  if ((takesTarget && (!target || target.startsWith('--'))) || (command === 'wake' && !isAutomationId(target)) ||
    (command === 'unsub' && (!/^[1-9]\d*$/.test(target) || !Number.isSafeInteger(Number(target)))) ||
    (command === 'sub' && (!isTime(flags.get('--until')) || !(expiresAt > Date.now()) ||
      selection.some((type) => !types.includes(type))))) invalid()
  const note = redactNote(flags.get('--note') ?? '')
  if (note.length > 300) throw new InputError('备注最多 300 字。')
  return { command, target, bot: flags.get('--bot'), expiresAt, types: selection, note }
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

export function describeSubscription({ id, bot, kind, target, types, expires_at: expiresAt, note }) {
  return `#${id} ${bot} ${kind === 'thread' ? '话题' : '群'} ${target}，${types.join(', ')}，` +
    `${new Date(expiresAt).toISOString()} 到期${note ? `，${note}` : ''}。`
}
