import { spawnSync } from 'node:child_process'
import { appendFileSync, renameSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as sleep } from 'node:timers/promises'
import { configure, InputError, readLocalConfig } from './config.mjs'
import { doctor } from './doctor.mjs'
import { createLark, findLarkEntry, isChatId, LarkError } from './lark.mjs'
import { EVENT_TYPES, isRouteName } from './routes.mjs'
import { addChat, parseChat, removeChat, setWebhook } from './setup.mjs'

const isoTime = (time) => new Date(time).toISOString()
let StateError

const root = dirname(fileURLToPath(import.meta.url))
const stateDirectory = join(root, '.bridge')
const logPath = join(stateDirectory, 'bridge.log')
const maxLogBytes = 1024 * 1024
const expiredLoginInterval = 10 * 60 * 1000
const usage = `用法：
  node cli.mjs --once [--dry-run [--since 时间]] | run | status | doctor [--json]
  node cli.mjs set-webhook --from-clipboard [--clear-clipboard] [--route 名称 [--types 类型,...] [--chats 群编号,...]]
  node cli.mjs add-chat <群编号或定位链接> [--route 名称]
  node cli.mjs remove-chat <群编号或定位链接>
  node cli.mjs find-chat --query <关键词>`
const loginLabels = {
  local_ready: '本地登录可用', verified: '搜索已验证', invalid: '登录失效',
  permissions: '只读权限不足', transient: '查询失败', setup: '本机 CLI 不可用', identity: '身份不匹配'
}
const countLabels = {
  queued: '待投递', deferred: '限速待合并', processing: '处理中', delivered: '已送达', unconfirmed: '待确认'
}

function validateRoutes(routes) {
  const invalid = routes.find(({ error }) => error)
  if (invalid) throw new InputError(`Webhook 配置无效（路由 ${invalid.name}）。${invalid.error}`)
}

function readArgs(args) {
  if (args.length === 1 && ['run', 'status', 'doctor', '--once', '--help', '-h'].includes(args[0])) {
    return { command: args[0] }
  }
  if (args.length === 2 && args[0] === 'doctor' && args[1] === '--json') {
    return { command: 'doctor', json: true }
  }
  if (args[0] === 'set-webhook') {
    const flags = new Map()
    for (let i = 1; i < args.length; i += 1) {
      const flag = args[i]
      if (flags.has(flag)) throw new InputError(usage)
      if (['--from-clipboard', '--clear-clipboard'].includes(flag)) flags.set(flag, true)
      else if (['--route', '--types', '--chats'].includes(flag) && args[i + 1] && !args[i + 1].startsWith('--')) {
        flags.set(flag, args[++i])
      } else throw new InputError(usage)
    }
    const route = flags.get('--route')
    const types = flags.get('--types')?.split(',').map((type) => type.trim())
    const chats = flags.get('--chats')?.split(',').map((chat) => chat.trim())
    if (!flags.has('--from-clipboard') || (route !== undefined && !isRouteName(route)) ||
        ((types || chats) && !route) || types?.some((type) => !EVENT_TYPES.includes(type)) ||
        chats?.some((chat) => !isChatId(chat))) throw new InputError(usage)
    return { command: args[0], route, types, chats, clearClipboard: flags.has('--clear-clipboard') }
  }
  if (args[0] === 'add-chat' || args[0] === 'remove-chat') {
    const route = args[3]
    if (args.length === 2 || (args[0] === 'add-chat' && args.length === 4 && args[2] === '--route' && isRouteName(route))) {
      return { command: args[0], chatId: parseChat(args[1]), route }
    }
  }
  if (args.length === 3 && args[0] === 'find-chat' && args[1] === '--query') {
    const query = args[2].trim()
    if (query && [...query].length <= 64) return { command: args[0], query }
    throw new InputError('请输入 1 至 64 字的群名关键词。')
  }
  if (args.length === 2 && args[0] === 'run' && args[1] === '--scheduled') {
    return { command: 'run', scheduled: true }
  }
  if (args[0] === '--once' && args[1] === '--dry-run') {
    if (args.length === 2) return { command: '--once', dryRun: true }
    if (args.length === 4 && args[2] === '--since') {
      const since = Date.parse(args[3])
      if (/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?(?:Z|[+-]\d\d:\d\d)$/.test(args[3]) &&
          Number.isFinite(since) && since >= 0 && since <= Date.now()) {
        return { command: '--once', dryRun: true, since: Math.floor(since / 1000) * 1000 }
      }
      throw new InputError('--since 需要一个带时区的 ISO 8601 时间，且不能晚于当前时间。')
    }
  }
  throw new InputError(usage)
}

function makeLogger(writable) {
  return (message) => {
    const line = `${isoTime(Date.now())} ${message}`
    if (writable) {
      const size = statSync(logPath, { throwIfNoEntry: false })?.size ?? 0
      if (size + Buffer.byteLength(`${line}\n`) > maxLogBytes) renameSync(logPath, `${logPath}.1`)
      appendFileSync(logPath, `${line}\n`, { mode: 0o600 })
    }
    console.log(line)
  }
}

function backgroundStatus() {
  if (process.platform !== 'win32') return '不可用'
  const powershell = process.env.SystemRoot
    ? join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    : 'powershell.exe'
  const query = String.raw`
    try { $task = Get-ScheduledTask -TaskName LarkOrcaBridge -TaskPath '\' -ErrorAction Stop }
    catch { if ($_.CategoryInfo.Category -eq 'ObjectNotFound') { exit 1 }; exit 2 }
    if ($task.State -eq 'Running') { exit 0 }
    exit 1
  `
  const { status } = spawnSync(powershell, ['-NoProfile', '-NonInteractive', '-Command', query], {
    windowsHide: true, stdio: 'ignore', timeout: 10_000
  })
  return status === 0 ? '运行中' : status === 1 ? '未运行' : '不可用'
}

async function status(state, config, signal) {
  const lastRoundAt = state?.get('lastRoundAt')
  console.log(`后台任务 ${backgroundStatus()}，最后一轮 ${lastRoundAt ?? '尚无记录'}`)
  const cursor = state?.get('cursor')
  console.log(`游标 ${cursor == null ? '未设置' : isoTime(cursor)}`)
  const now = Date.now()
  const topics = (state?.get('trackedTopics') ?? []).filter(({ expiresAt }) => expiresAt > now)
  console.log(`监听群聊 ${config.watchChats.length} 个`)
  console.log(`跟踪话题 ${topics.length} 个`)
  console.log(`最近 chat_update ${state?.get('lastChatUpdate') ?? '尚无记录'}`)
  console.log(`最近 thread_update ${state?.get('lastThreadUpdate') ?? '尚无记录'}`)
  if (!config.routes.length) console.log('Webhook 未配置')
  for (const { name, types, chats, error } of config.routes) {
    const counts = state?.counts(name) ?? {}
    const summary = Object.entries(countLabels).map(([key, label]) => `${label} ${counts[key] ?? 0} 条`)
    const typeLabel = types === null ? '无效' : (types ?? EVENT_TYPES).join(', ') || '无'
    const chatLabel = chats === null ? '无效' : chats === undefined ? '不限（0 个筛选群）' : `${chats.length} 个`
    const lastDelivery = state?.get(`lastDelivery:${name}`) ?? '尚无记录'
    console.log(`路由 ${name} ${error ? '无效' : '已配置'}，类型 ${typeLabel}，群 ${chatLabel}，最近送达 ${lastDelivery}，${summary.join('，')}`)
  }
  validateRoutes(config.routes)
  const last = state?.get('login')
  if (last) console.log(`上次检查 ${last.at} ${loginLabels[last.status]}${last.reason ? `。${last.reason}` : ''}`)
  try {
    const lark = createLark({ entry: findLarkEntry(config.entry), profile: config.profile, signal })
    const auth = await lark.auth()
    console.log(`本地飞书登录${auth.canRefresh ? '可续期' : '有效'}`)
  } catch (error) {
    signal.throwIfAborted()
    if (error instanceof LarkError) {
      console.log(error.message)
      process.exitCode = 1
      return
    }
    throw error
  }
}

function reportFailure(error, signal, report = console.error) {
  if (signal.aborted) {
    report('检查器已停止。')
    process.exitCode = 130
    return
  }
  const expected = error instanceof InputError || error instanceof LarkError || (StateError && error instanceof StateError)
  report(expected ? error.message : '检查器无法读取或更新本地状态。')
  process.exitCode = 1
}

async function main(signal) {
  const args = readArgs(process.argv.slice(2))
  const { command, dryRun, since, scheduled } = args
  if (command === '--help' || command === '-h') {
    console.log(usage)
    return
  }
  if (command === 'doctor') {
    const result = await doctor({ root, signal, backgroundStatus, async readLastRound() {
      const { openState } = await import('./state.mjs')
      const state = openState(stateDirectory)
      try { return state?.get('lastRoundAt') } finally { state?.close() }
    } })
    if (args.json) console.log(JSON.stringify(result, null, 2))
    else {
      for (const { item, ok, next } of result.checks) console.log(`${ok ? '✓' : '✗'} ${item}：${next}`)
      console.log(result.ok ? '总评：检查通过。' : '总评：请处理标记为 ✗ 的项目后复查。')
    }
    if (!result.ok) process.exitCode = 1
    return
  }
  if (command === 'find-chat') {
    const config = configure(readLocalConfig(root) ?? {})
    const lark = createLark({ entry: findLarkEntry(config.entry), profile: config.profile, signal })
    const { candidates, hasMore } = await lark.findChats(args.query)
    for (const { id, name, members } of candidates) {
      const label = name.replace(/[\p{Cc}\p{Cf}]/gu, ' ').replace(/https?:\/\/\S+/gi, '（链接已隐藏）')
      console.log(`${id}\t${label}\t${members === null ? '人数不可见' : `${members} 人`}`)
    }
    if (!candidates.length) console.log('未找到可见的群，请换个群名关键词。')
    if (hasMore) console.log('还有其他候选，请缩小群名关键词。')
    return
  }
  const localState = await import('./state.mjs')
  StateError = localState.StateError
  const { lockRunner, lockConfiguration, openState } = localState
  const lockConfig = () => lockConfiguration(stateDirectory)
  if (command === 'set-webhook') {
    const { message, exitCode } = setWebhook({ root, lockConfig, ...args })
    console.log(message)
    process.exitCode = exitCode
    return
  }
  if (command === 'remove-chat') {
    removeChat({ root, lockConfig, ...args })
    console.log('监听群已移除。')
    return
  }
  if (command === 'add-chat') {
    const config = configure(readLocalConfig(root) ?? {})
    const lark = createLark({ entry: findLarkEntry(config.entry), profile: config.profile, signal })
    await addChat({ root, lockConfig, lark, ...args })
    console.log('监听群已添加。')
    return
  }
  const runnerLock = command === 'run' ? lockRunner(stateDirectory) : null
  let state
  let writable
  try {
    const config = configure(readLocalConfig(root) ?? {})
    if (command === 'status') {
      state = openState(stateDirectory)
      await status(state, config, signal)
      return
    }
    validateRoutes(config.routes)
    console.log(`Webhook ${config.routes.length ? '已配置' : '未配置'}`)
    if (scheduled && !config.routes.length) throw new InputError('后台任务需要配置 webhook。')
    writable = !dryRun && config.routes.length > 0
    if (!writable && command !== 'status' && !dryRun) console.log('本次仅预览。')
    state = openState(stateDirectory, writable, writable && !runnerLock)
    const log = makeLogger(writable)
    if (scheduled) log('后台任务已启动。')
    const lark = createLark({ entry: findLarkEntry(config.entry), profile: config.profile, signal })
    const { createChecker, createWebhook } = await import('./bridge.mjs')
    const routes = writable ? config.routes.map(({ webhookUrl, ...route }) => ({
      ...route, post: createWebhook(webhookUrl, signal)
    })) : []
    const checker = createChecker({
      lark, state, routes, signal, log, since, pageLimit: command === '--once' ? 3 : 1,
      watchLogin: command === 'run', watchChats: config.watchChats, topicLimit: config.topicLimit
    })
    checker.start()
    if (command === '--once') {
      const result = await checker.poll()
      if (writable) state.set('lastRoundAt', isoTime(Date.now()))
      if (!result.complete) log('可用 run 继续读取分页。')
      if (!result.complete || result.failures) process.exitCode = 1
      return
    }
    while (!signal.aborted) {
      const started = Date.now()
      let interval = config.intervalSeconds * 1000
      try {
        const result = await checker.poll()
        if (result.loginExpired) interval = expiredLoginInterval
      } catch (error) {
        if (!(error instanceof LarkError) || error.kind !== 'transient') throw error
        log(error.message)
      } finally {
        if (writable && !signal.aborted) state.set('lastRoundAt', isoTime(Date.now()))
      }
      await sleep(Math.max(0, started + interval - Date.now()), undefined, { signal })
    }
  } catch (error) {
    if (scheduled || (writable && state)) reportFailure(error, signal, makeLogger(true))
    else throw error
  } finally {
    try {
      state?.close()
    } finally {
      runnerLock?.close()
    }
  }
}

const controller = new AbortController()
const stop = () => controller.abort()
process.on('SIGINT', stop)
process.on('SIGTERM', stop)
try {
  await main(controller.signal)
} catch (error) {
  reportFailure(error, controller.signal)
} finally {
  process.removeListener('SIGINT', stop)
  process.removeListener('SIGTERM', stop)
}
