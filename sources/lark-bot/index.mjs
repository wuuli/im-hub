import { createInterface } from 'node:readline'
import { setTimeout as sleep } from 'node:timers/promises'
import { LarkError, spawnLark, terminate } from '../lark-cli/lark.mjs'
import { toEvent } from '../lark-cli/events.mjs'
import { hubMessage } from '../../message.mjs'

const eventKey = 'im.message.receive_v1'
const fields = '{type,message_id,chat_id,chat_type,create_time,sender_id,sender_type,thread_id,root_id,mentions:[(.mentions // [])[] | {id}]}'
export const heartbeatMs = 15_000

export function botMessage(input, auth, { allowedChats, includeDirect = true }) {
  if (input?.type !== eventKey || input.sender_id === auth.ownerId || input.sender_type !== 'user') return
  const direct = input.chat_type === 'p2p'
  if (direct && !includeDirect) return
  if (!direct && (input.chat_type !== 'group' || !Array.isArray(input.mentions) ||
      (allowedChats && !allowedChats.includes(input.chat_id)))) return
  const event = toEvent({ ...input, sender: { id: input.sender_id, sender_type: input.sender_type } },
    direct ? 'direct_message' : 'mentioned', auth, { start: 0, baseline: 0, end: Infinity })
  if (event) return hubMessage({ ...event, type: `bot_${event.type}` }, auth.ownerId)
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

function consume({ entry, profile, signal, spawn, ready, receive, log }) {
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

export function createBotSource({ entry, config, lark, state, signal, log, spawn = spawnLark, pause = sleep, now = Date.now }) {
  const { profile } = config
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
  async function listen(admit) {
    try {
      while (!signal.aborted) {
        let readyAt
        const code = await consume({ entry, profile, signal, spawn, log,
          ready() {
            readyAt = now()
            mark('ready')
            log('机器人消息消费进程就绪。')
          },
          receive(input) {
            const message = botMessage(input, auth, config)
            if (message) admit([message])
          }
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
  return { id: 'feishu', type: 'lark-bot', init, listen, heartbeat: () => mark(status) }
}
