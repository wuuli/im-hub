import { InputError } from './config.mjs'
export { resolveSubscription } from './sources/lark-cli/targets.mjs'
import { isAutomationId } from './routes.mjs'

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

export function describeSubscription({ id, bot, kind, target, types, expires_at: expiresAt, note }) {
  return `#${id} ${bot} ${kind === 'thread' ? '话题' : '群'} ${target}，${types.join(', ')}，` +
    `${new Date(expiresAt).toISOString()} 到期${note ? `，${note}` : ''}。`
}
