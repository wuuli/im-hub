import { isMessageId, isThreadId, LarkError } from './lark.mjs'
import { isRouteName } from './routes.mjs'

// Status reactions the receiving bot sets on the original Feishu messages: `doing` adds the bot's
// in-progress reaction, `done` swaps it for the finished one. Only reactions this app added are touched.

export const MARK_ACTIONS = ['doing', 'done']
export const MAX_MARK_MESSAGES = 20
export const MAX_THREAD_MESSAGES = 500
const BATCH_SIZE = 20

const API_REASONS = {
  230002: '机器人不在这条消息所在的会话里',
  230110: '消息已被撤回或删除',
  231001: '飞书不认这个表情类型，请检查 ackReaction 或 doneReaction',
  231002: '机器人没有给这条消息加表情的权限',
  231003: '找不到这条消息，可能已被删除'
}
const BATCH_REASONS = { invalid: '消息编号无效', no_permission: '机器人对这条消息没有读取权限' }

export const markUsage = `
  node cli.mjs mark doing --message <消息编号>[,<消息编号>...] [--route <路由名>] [--dry-run]
  node cli.mjs mark done (--message <消息编号>[,<消息编号>...] | --thread <话题编号或其中任一消息编号>) [--route <路由名>] [--dry-run]`

export function parseMarkArgs(args) {
  if (args[0] !== 'mark' || !MARK_ACTIONS.includes(args[1])) return
  const parsed = { command: 'mark', action: args[1], dryRun: false }
  for (let i = 2; i < args.length; i += 1) {
    const flag = args[i]
    if (flag === '--dry-run' && !parsed.dryRun) parsed.dryRun = true
    else if (flag === '--route' && !parsed.route && isRouteName(args[i + 1])) parsed.route = args[++i]
    else if (flag === '--message' && !parsed.messages && !parsed.thread && args[i + 1]) {
      const ids = args[++i].split(',').map((id) => id.trim())
      if (!ids.length || ids.length > MAX_MARK_MESSAGES || !ids.every(isMessageId)) return null
      parsed.messages = [...new Set(ids)]
    } else if (flag === '--thread' && parsed.action === 'done' && !parsed.messages && !parsed.thread &&
        (isThreadId(args[i + 1]) || isMessageId(args[i + 1]))) {
      parsed.thread = args[++i]
    } else return null
  }
  return parsed.messages || parsed.thread ? parsed : null
}

export function failureOf(error) {
  if (!(error instanceof LarkError)) throw error
  const code = error.upstreamCode
  const reason = API_REASONS[code] ?? (
    error.outcome === 'permissions' ? '机器人缺少所需的飞书权限' :
      error.kind === 'auth' ? '机器人身份认证失败，请检查 lark-cli bot profile' :
        error.outcome === 'timeout' ? 'lark-cli 调用超时' :
          error.outcome === 'setup' ? '本机 lark-cli 不可用' : error.message.replace(/。$/, ''))
  return { reason, ...(Number.isSafeInteger(code) && { code }) }
}

export async function markStatus({ lark, action, messages, thread, dryRun = false, doing, done, signal }) {
  const result = { ok: true, action, dryRun, reactions: { doing, done }, messages: [] }
  let appId
  try { appId = await lark.appId() } catch (error) {
    signal.throwIfAborted()
    const failure = failureOf(error)
    return { ...result, ok: false, error: { ...failure, reason: `无法确认机器人所属应用（${failure.reason}）。` } }
  }
  const ours = (reactions) => reactions.filter(({ operatorType, operatorId }) => operatorType === 'app' && operatorId === appId)

  function record(entry) {
    result.messages.push(entry)
    if (!entry.ok) result.ok = false
  }

  // Applies a planned change to one message, adding before removing so a failure never leaves it bare.
  async function apply(id, add, remove) {
    if (!add.length && !remove.length) return { message_id: id, ok: true, result: 'unchanged' }
    const planned = { added: add, removed: remove.map(() => doing) }
    if (dryRun) return { message_id: id, ok: true, result: 'would_change', ...planned }
    const added = []
    const removed = []
    try {
      for (const emoji of add) {
        await lark.addReaction(id, emoji, signal)
        added.push(emoji)
      }
      for (const { id: reactionId } of remove) {
        await lark.deleteReaction(id, reactionId, signal)
        removed.push(doing)
      }
    } catch (error) {
      signal.throwIfAborted()
      return { message_id: id, ok: false, result: 'failed', ...failureOf(error), added, removed }
    }
    return { message_id: id, ok: true, result: 'changed', added, removed }
  }

  async function markDoing(id) {
    let present
    try { present = ours(await lark.listReactions(id, doing, signal)) } catch (error) {
      signal.throwIfAborted()
      return { message_id: id, ok: false, result: 'failed', ...failureOf(error) }
    }
    return apply(id, present.length ? [] : [doing], [])
  }

  // With `onlyMarked`, a message without this app's in-progress reaction is skipped and returns null.
  async function markDone(id, onlyMarked) {
    let marked
    let finished
    try {
      marked = ours(await lark.listReactions(id, doing, signal))
      if (onlyMarked && !marked.length) return null
      finished = ours(await lark.listReactions(id, done, signal))
    } catch (error) {
      signal.throwIfAborted()
      return { message_id: id, ok: false, result: 'failed', ...failureOf(error) }
    }
    if (marked.some(({ id: reactionId }) => !reactionId)) {
      return { message_id: id, ok: false, result: 'failed', reason: '飞书未返回表情编号，无法撤下' }
    }
    return apply(id, finished.length ? [] : [done], marked)
  }

  if (messages) {
    for (const id of messages) record(action === 'doing' ? await markDoing(id) : await markDone(id, false))
    return result
  }

  // A whole topic: every message in it that carries this app's in-progress reaction.
  let candidates
  let scanned = []
  try {
    let threadId = isThreadId(thread) ? thread : null
    if (!threadId) {
      const topic = await lark.messageTopic(thread, signal)
      threadId = topic.threadId
      if (!threadId) {
        // A plain reply chain has no thread to list; cover the message and the one it replies to.
        result.thread = null
        result.note = '这条消息不在话题里，只处理它和它回复的根消息。'
        candidates = scanned = [...new Set([topic.rootId, thread].filter(Boolean))]
      }
    }
    if (threadId) {
      result.thread = threadId
      const { ids, complete } = await lark.threadMessageIds(threadId, MAX_THREAD_MESSAGES, signal)
      scanned = ids
      result.scanned = ids.length
      if (!complete) {
        result.ok = false
        result.note = `话题超过 ${MAX_THREAD_MESSAGES} 条消息，只处理了前 ${MAX_THREAD_MESSAGES} 条。`
      }
      candidates = await findMarked(ids)
    }
  } catch (error) {
    signal.throwIfAborted()
    const failure = failureOf(error)
    return { ...result, ok: false, error: { ...failure,
      reason: `机器人未能读取这个话题的消息或表情（${failure.reason}）。小桥不会为了读取而拉机器人进群。` } }
  }
  for (const id of candidates) {
    const entry = await markDone(id, true)
    if (entry) record(entry)
  }
  const order = new Map(scanned.map((id, index) => [id, index]))
  result.messages.sort((left, right) => order.get(left.message_id) - order.get(right.message_id))
  return result

  // Narrows a topic to the messages that may carry this app's in-progress reaction. The batch query
  // fails for some conversations; its chunk then falls back to checking each message on its own.
  async function findMarked(ids) {
    const found = []
    for (let start = 0; start < ids.length; start += BATCH_SIZE) {
      const chunk = ids.slice(start, start + BATCH_SIZE)
      let reply
      try { reply = await lark.queryReactions(chunk, doing, signal) } catch (error) {
        signal.throwIfAborted()
        if (!(error instanceof LarkError) || error.kind === 'auth' || error.outcome === 'permissions') throw error
        found.push(...chunk)
        continue
      }
      const answered = new Set()
      for (const { id, reason } of reply.failed) {
        answered.add(id)
        record({ message_id: id, ok: false, result: 'failed', reason: BATCH_REASONS[reason] ?? '飞书未能读取这条消息的表情' })
      }
      for (const { id, hasMore, reactions } of reply.items) {
        answered.add(id)
        if (hasMore || ours(reactions).length) found.push(id)
      }
      // Messages the batch neither answered nor refused are checked one by one.
      found.push(...chunk.filter((id) => !answered.has(id)))
    }
    return found
  }
}
