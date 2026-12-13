import { createInterface } from 'node:readline'
import { setTimeout as sleep } from 'node:timers/promises'
import { isMessageId, isThreadId, LarkError, spawnLark, terminate } from '../lark-cli/lark.mjs'
import { toEvent } from '../lark-cli/events.mjs'
import { hubMessage } from '../../message.mjs'
import { createCommentListener } from './comments.mjs'

const eventKey = 'im.message.receive_v1'
const fields = '{type,message_id,chat_id,chat_type,create_time,sender_id,sender_type,thread_id,root_id,mentions:[(.mentions // [])[] | {id}]}'
export const heartbeatMs = 15_000
export const REPLY_CHECK_MS = 2 * 60_000
// Topic follow-ups that do not mention the bot get no reaction.
const ACK_KINDS = new Set(['bot_mentioned', 'bot_direct_message'])

function groupMessage(input, auth, allowedChats) {
  return input?.type === eventKey && input.sender_id !== auth.ownerId && input.sender_type === 'user' &&
    input.chat_type === 'group' && Array.isArray(input.mentions) &&
    (!allowedChats || allowedChats.includes(input.chat_id))
}

const hubEvent = (input, type, auth) => {
  const event = toEvent({ ...input, sender: { id: input.sender_id, sender_type: input.sender_type } },
    type, auth, { start: 0, baseline: 0, end: Infinity })
  if (event) return hubMessage({ ...event, type: `bot_${event.type}` }, auth.ownerId)
}

export function botMessage(input, auth, { allowedChats, includeDirect = true }) {
  if (input?.type === eventKey && input.chat_type === 'p2p') {
    if (input.sender_id === auth.ownerId || input.sender_type !== 'user' || !includeDirect) return
    return hubEvent(input, 'direct_message', auth)
  }
  if (groupMessage(input, auth, allowedChats)) return hubEvent(input, 'mentioned', auth)
}

// Topic IDs a group message belongs to: its thread and the message its reply chain starts from.
export const replyTopics = (input) => [input.thread_id, input.root_id].filter((id) => isThreadId(id) || isMessageId(id))

// A group message that does not mention the bot, posted in a topic. Whether the bot took part is checked by the caller.
export function topicReply(input, auth, { allowedChats }) {
  if (!groupMessage(input, auth, allowedChats) || input.mentions.some(({ id } = {}) => id === auth.ownerId) ||
      !replyTopics(input).length) return
  return hubEvent(input, 'topic_reply', auth)
}

export function connectionCheck(record, profile, now) {
  const labels = { connecting: '连接中', ready: '消费进程就绪', retrying: '等待重连', stopped: '已停止' }
  const age = now - record?.at
  const status = record?.profile !== profile || !Object.hasOwn(labels, record?.status) ? 'missing' :
    record.status !== 'stopped' && !(age >= 0 && age <= heartbeatMs * 3) ? 'stale' : record.status
  const next = status === 'missing' ? '尚无当前 profile 的连接记录。' : status === 'stale' ?
    '消费进程心跳已过期。' : `${labels[status]}。`
  return { status, ok: status === 'ready', next }
}

// One lark-cli consumer per event key; all of them share the profile's single event bus connection.
export function consume({ entry, profile, eventKey, fields, signal, spawn, ready, receive, log }) {
  const child = spawn(entry, ['--profile', profile, 'event', 'consume', eventKey, '--as', 'bot', '--jq', fields], 'pipe')
  return new Promise((resolve, reject) => {
    let output
    let failure
    let timer
    let stopping = false
    function stop(error) {
      if (stopping) return
      stopping = true
      failure = error
      clearTimeout(timer)
      child.stdin.end()
      timer = setTimeout(() => terminate(child), 5000)
    }
    const abort = () => stop()
    signal.addEventListener('abort', abort, { once: true })
    timer = setTimeout(abort, 30_000)
    for (const stream of [child, child.stdin, child.stdout, child.stderr]) stream.on('error', abort)
    const diagnostics = createInterface({ input: child.stderr, crlfDelay: Infinity })
    diagnostics.on('line', (line) => {
      if (stopping) return
      try {
        if (/\bWARN\b/.test(line)) log('机器人消费进程报告警告，请检查是否漏收事件。')
        if (output || line !== `[event] ready event_key=${eventKey}`) return
        clearTimeout(timer)
        ready()
        output = createInterface({ input: child.stdout, crlfDelay: Infinity })
        output.on('error', abort)
        output.on('close', abort)
        output.on('line', (text) => {
          if (stopping) return
          try {
            let input
            try { input = JSON.parse(text) } catch { return log('已跳过无法解析的机器人事件。') }
            receive(input)
          } catch (error) { stop(error) }
        })
      } catch (error) { stop(error) }
    })
    diagnostics.on('error', abort)
    child.once('close', (code) => {
      stopping = true
      clearTimeout(timer)
      signal.removeEventListener('abort', abort)
      diagnostics.close()
      output?.close()
      if (failure) reject(failure)
      else resolve(code)
    })
  })
}

export function createBotSource({ entry, config, lark, state, signal: outer, log, spawn = spawnLark, pause = sleep, now = Date.now }) {
  const { profile } = config
  // Lets a failed consumer stop the other one.
  const halt = new AbortController()
  const signal = AbortSignal.any([outer, halt.signal])
  let auth
  let status
  let retryMs = 1000
  function mark(value) {
    status = value
    state.set('botConnection', { status, profile, at: now() })
  }
  async function retry(code) {
    mark('retrying')
    log(`机器人事件流不可用（${code ?? '连接中断'}），${retryMs / 1000} 秒后重试。`)
    await pause(retryMs, undefined, { signal })
    retryMs = Math.min(30_000, retryMs * 2)
  }
  async function init() {
    const saved = state.get('identity')
    if (saved && (saved.type !== 'lark-bot' || saved.profile !== profile)) {
      throw new LarkError('请为机器人 profile 使用独立的数据目录。', 'invalid', 'identity')
    }
    for (;;) {
      signal.throwIfAborted()
      mark('connecting')
      try {
        auth = await lark.botIdentity()
        if (saved && saved.ownerId !== auth.ownerId) {
          throw new LarkError('机器人身份与状态目录不匹配。', 'invalid', 'identity')
        }
        if (!saved) state.set('identity', auth)
        return
      } catch (error) {
        if (!(error instanceof LarkError) || error.outcome === 'identity') throw error
        await retry('身份查询失败')
      }
    }
  }
  // Bot events never include the bot's own messages, so a reply it posted is found in the thread history.
  let appId
  const appIdOnce = () => appId ??= lark.appId().catch((error) => {
    appId = undefined
    throw error
  })
  const replyChecks = new Map()
  function repliedIn(thread) {
    const at = now()
    const cached = replyChecks.get(thread)
    if (cached && cached.until > at) return cached.result
    for (const [key, { until }] of replyChecks) if (until <= at) replyChecks.delete(key)
    const result = (async () => {
      const [app, senders] = await Promise.all([appIdOnce(), lark.threadSenders(thread, signal)])
      return senders.some(({ id, sender_type: type }) => type === 'app' && id === app)
    })()
    replyChecks.set(thread, { result, until: at + REPLY_CHECK_MS })
    return result
  }
  async function follow(input, message, admit) {
    const topics = replyTopics(input)
    if (!state.followsTopic(topics, now())) {
      // A message that starts its own topic has no replies of the bot yet.
      if (!isThreadId(input.thread_id) || !isMessageId(input.root_id) || input.root_id === input.message_id) return
      if (!await repliedIn(input.thread_id) || signal.aborted) return
    }
    state.followTopics(topics, now())
    admit([message])
  }
  // Tells the sender the bot has the message. Admission records it as seen first, so a restart or a
  // redelivered event never adds a second reaction. A failure is logged once and does not affect delivery.
  function acknowledge(message) {
    if (!ACK_KINDS.has(message.kind)) return
    lark.addReaction(message.id, config.ackReaction, signal).catch((error) => {
      if (signal.aborted) return
      const reason = !(error instanceof LarkError) ? '内部错误' : error.outcome === 'permissions' ? '机器人缺少表情权限' :
        error.outcome === 'auth' ? '机器人身份认证失败' : error.message.replace(/。$/, '')
      log(`未能给 ${message.kind} ${message.id} 添加收到表情（${reason}），不影响投递。`)
    })
  }
  function receive(input, admit) {
    const message = botMessage(input, auth, config)
    if (message) {
      if (config.followTopics && message.kind === 'bot_mentioned') {
        state.followTopics([...replyTopics(input), input.message_id], now())
      }
      // admit returns only the messages it queued for the first time.
      const admitted = admit([message])
      if (config.ackReaction) for (const fresh of admitted) acknowledge(fresh)
      return
    }
    const reply = config.followTopics && topicReply(input, auth, config)
    if (reply) {
      follow(input, reply, admit).catch((error) => {
        if (!signal.aborted) log(`话题跟帖未能核对机器人是否参与（${error instanceof LarkError ? error.message : '内部错误'}），已跳过。`)
      })
    }
  }
  async function listenMessages(admit, opened) {
    try {
      while (!signal.aborted) {
        let readyAt
        const code = await consume({ entry, profile, eventKey, fields, signal, spawn, log,
          ready() {
            readyAt = now()
            mark('ready')
            log('机器人消息消费进程就绪。')
            opened?.()
          },
          receive: (input) => receive(input, admit)
        })
        if (signal.aborted) break
        if (readyAt && now() - readyAt >= 30_000) retryMs = 1000
        await retry(code)
        await init()
      }
    } finally {
      mark('stopped')
    }
  }
  const comments = config.docComments && createCommentListener({ consume, entry, profile, state, auth: () => auth,
    signal, spawn, log, pause, now })
  async function listen(admit) {
    if (!comments) return listenMessages(admit)
    let opened
    const ready = new Promise((resolve) => { opened = resolve })
    const tasks = [listenMessages(admit, opened), comments.listen(admit, ready)]
    try {
      // Either consumer failing ends both, like a failure of the message consumer alone.
      await Promise.race(tasks)
      await Promise.all(tasks)
    } catch (error) {
      halt.abort()
      throw error
    } finally {
      opened()
      await Promise.allSettled(tasks)
    }
  }
  return { id: 'feishu', type: 'lark-bot', init, listen, heartbeat: () => {
    mark(status)
    comments?.heartbeat()
  } }
}
