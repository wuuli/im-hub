import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { channelStore } from '../../channels.mjs'
import { InputError } from '../../config.mjs'
import { confirmOwner } from '../../send-cli.mjs'
import { lockWebAccount, openState } from '../../state.mjs'
import { createAccountClient, WebError } from './auth.mjs'
import { credentialStore } from './secrets.mjs'
import { readSchema } from './schema.mjs'
import { createGateway, trafficGuard } from './gateway.mjs'
import { listen } from './connection.mjs'
import { channelHealth, createBindings, createReceiver, webReader } from './receive.mjs'
import { createTransport } from './transport.mjs'

export { credentialStore }
export const apiVersion = 1
export const transports = {
  web(context) {
    if (!context.enabled || !context.options?.send) return
    try {
      const client = webClient(context, true)
      const account = createAccountClient({ signal: context.signal, fetcher: context.fetcher,
        check: client.guard.check, trip: client.guard.stop })
      return createTransport({ ...client, lark: context.lark, now: context.now,
        verifyUser: () => account.userId(client.credentials) })
    } catch (error) {
      throw new InputError(messages[error.kind] ?? messages.storage)
    }
  }
}

const messages = {
  auth: '网页登录失效或未完成，请检查后重新扫码。',
  network: '网页服务暂时不可用，请检查网络。',
  protocol: '网页协议快照缺失或响应无法识别。',
  mapping: '群绑定失败，请检查群名、最新消息位置及发送时间，确保只有一个匹配。',
  identity: '网页账号发生变化，通道已熔断。请核实账号。',
  rate: '网页服务触发限速，通道已熔断。',
  breaker: '网页通道已熔断，请本人核查后执行 message-hub web reset。',
  expired: '登录二维码已过期。',
  cancelled: '已取消登录。',
  storage: '请检查当前 Windows 用户和 DPAPI 凭据存储。',
  terminal: '请将终端调整到至少 66 列、35 行。'
}

const identityHash = (userId) => createHash('sha256').update(userId).digest('hex')

export function accountAccess(store, options) {
  const { now = Date.now } = options
  function check() {
    if (store.get('breaker')) throw new WebError('breaker')
  }
  function trip(reason) {
    if (!store.get('breaker')) store.set('breaker', { reason, at: now() })
  }
  function verifyUser(id) {
    const prior = store.get('identity')
    if (prior && prior !== identityHash(id)) {
      trip('identity')
      throw new WebError('identity')
    }
  }
  const client = createAccountClient({ ...options, check, trip, verifyUser })
  return { client, check, trip }
}

export async function manageAccount(action, options) {
  const { root, signal, platform = process.platform, interactive = process.stdin.isTTY && process.stdout.isTTY,
    secrets = credentialStore(root), confirm = confirmOwner } = options
  if (platform !== 'win32' || !interactive) throw new InputError('请本人在 Windows 交互终端管理网页账号。')
  const directory = join(root, '.bridge')
  const lock = lockWebAccount(directory)
  let state
  try {
    state = openState(directory, true, false)
    const store = channelStore(state, 'web', 'account')
    if (action === 'logout') {
      secrets.remove()
      store.set('generation', null)
      return '本地凭据已删除。请在飞书设备管理中移除这台网页设备。'
    }
    if (action === 'reset') {
      if (!store.get('breaker')) return '网页通道当前未熔断。'
      if (!await confirm('恢复网页通道流量。请先核查账号、设备和熔断原因。')) return '已取消恢复。'
      signal.throwIfAborted()
      for (const key of ['decode', 'reconnect', 'rejected']) store.set(key, null)
      store.set('resetAt', Date.now())
      store.set('breaker', null)
      return '网页通道熔断已解除。'
    }
    if (action !== 'login') throw new WebError('protocol')
    const { client, check } = accountAccess(store, options)
    const credentials = await client.signIn()
    signal.throwIfAborted()
    check()
    secrets.write(credentials)
    store.set('identity', identityHash(credentials.userId))
    store.set('generation', credentials.savedAt)
    return '已登录。'
  } catch (error) {
    const reason = error instanceof WebError ? error.kind : error?.message === 'terminal' ? 'terminal' : 'storage'
    throw new InputError(messages[reason] ?? messages.protocol)
  } finally {
    try { state?.close() } finally { lock.close() }
  }
}

export async function doctor(options) {
  const { root, platform, now = Date.now, secrets = credentialStore(root) } = options
  const supported = platform === 'win32'
  const checks = [{ id: 'web_platform', item: '网页通道平台', ok: supported, severity: 'warning',
    next: supported ? 'Windows 可用。' : '网页通道需要 Windows。' }]
  if (!supported) return checks
  if (options.options?.receive || options.options?.send) {
    const schema = readSchema()
    const age = schema && now() - Date.parse(schema.date)
    checks.push({ id: 'web_schema', item: '网页协议快照', severity: 'warning',
      ok: Boolean(schema && age >= 0 && age <= 60 * 86_400_000),
      next: schema ? `快照日期 ${schema.date}。` : '协议表缺失或不兼容，请核对安装包。' })
  }
  let credentials
  try {
    credentials = secrets.read()
    const age = credentials && Math.max(0, Math.floor((now() - credentials.savedAt) / 86_400_000))
    checks.push({ id: 'web_credentials', item: '网页凭据', ok: Boolean(credentials),
      next: credentials ? `当前用户 DPAPI 可读取，已保存 ${age} 天。` : '请本人执行 message-hub web login。' })
  } catch {
    checks.push({ id: 'web_credentials', item: '网页凭据', ok: false, next: messages.storage })
  }
  const directory = join(root, '.bridge')
  const state = openState(directory)
  try {
    const metadata = {
      get: (key) => state && channelStore(state, 'web', 'account').get(key),
      set(key, value) {
        const writable = openState(directory, true, false)
        try { channelStore(writable, 'web', 'account').set(key, value) } finally { writable.close() }
      }
    }
    checks.push(channelHealth(metadata, now(), options.options?.receive))
    const access = accountAccess(metadata, options)
    access.check()
    if (!credentials) return checks
    await access.client.ticket(credentials)
    checks.push({ id: 'web_session', item: '网页登录', ok: true, next: '登录探测通过。' })
  } catch (error) {
    checks.push({ id: 'web_session', item: '网页登录', ok: false, next: messages[error.kind] ?? messages.protocol })
  } finally { state?.close() }
  return checks
}

export function webClient(context, writable = false) {
  const { root, state, signal, now = Date.now, platform = process.platform, secrets = credentialStore(root),
    schema = readSchema(), fetcher } = context
  if (platform !== 'win32') throw new WebError('storage')
  if (!schema) throw new WebError('protocol')
  const store = channelStore(state, 'web', 'account')
  const credentials = secrets.read()
  if (!credentials) throw new WebError('auth')
  const guard = trafficGuard(store, credentials, signal, now)
  guard.check()
  if (store.get('identity') !== identityHash(credentials.userId)) guard.stop('identity')
  const gateway = createGateway({ schema, credentials, guard, signal, fetcher, writable })
  const reader = webReader(gateway)
  const bindings = createBindings({ store, reader, guard, now, lark: context.lark })
  return { credentials, gateway, guard, bindings, reader }
}

export async function bindChat(chatId, context) {
  const state = openState(join(context.root, '.bridge'), true, false)
  try {
    const { bindings } = webClient({ ...context, state })
    await bindings.bind(chatId)
    return '已绑定网页会话。'
  } catch (error) {
    throw new InputError(messages[error.kind] ?? messages.mapping)
  } finally { state.close() }
}

async function receiveOnce(context) {
  const { notify, signal, secrets, kv, fetcher, now = Date.now } = context
  const store = kv('account')
  const controller = new AbortController()
  const scoped = AbortSignal.any([signal, controller.signal])
  const { client, check } = accountAccess(store, { signal: scoped, fetcher, now })
  const status = (value) => store.set('connection', { status: value, at: now() })
  let watch
  let review
  let reviewing
  try {
    check()
    const credentials = secrets.read()
    if (!credentials) return notify('channel_login_expired', 'auth')
    const schema = context.schema ?? readSchema()
    if (!schema) return notify('channel_degraded', 'protocol')
    const guard = trafficGuard(store, credentials, scoped, now)
    if (store.get('identity') !== identityHash(credentials.userId)) guard.stop('identity')
    const gateway = createGateway({ schema, credentials, guard, signal: scoped, fetcher })
    const receiver = createReceiver({ ...context, store, userId: credentials.userId })
    context.observeMentions?.(receiver.mention)
    const bindings = createBindings({ store, guard, reader: webReader(gateway), now, lark: context.lark })
    review = setInterval(() => {
      if (reviewing || scoped.aborted) return
      reviewing = bindings.verifyNext().catch(() => {
        if (!scoped.aborted) context.log?.('mapping')
      }).finally(() => { reviewing = undefined })
    }, 60_000)
    watch = setInterval(() => {
      try { guard.check() } catch { controller.abort() }
    }, 1000)
    const onMessages = async (messages) => {
      guard.check()
      store.set('lastPush', now())
      receiver.receive(messages)
    }
    await listen({ schema, credentials, guard, gateway, signal: scoped, now, account: client, status, onMessages,
      openSocket: context.openSocket })
    if (controller.signal.aborted) check()
  } catch (error) {
    if (signal.aborted) return
    const reason = store.get('breaker')?.reason ?? error.kind
    return notify(reason === 'auth' ? 'channel_login_expired' : 'channel_degraded', reason)
  } finally {
    clearInterval(watch)
    clearInterval(review)
    controller.abort()
    await reviewing
    status('disconnected')
  }
}

export async function start(context) {
  const { options, notify, signal, platform = process.platform, kv, pause = sleep } = context
  if (!options.receive && !options.send) return
  if (platform !== 'win32') return notify('channel_degraded', 'unsupported')
  const store = kv('account')
  const revision = () => JSON.stringify([store.get('generation'), store.get('breaker'), store.get('resetAt')])
  while (!signal.aborted) {
    const before = revision()
    if (options.receive) await receiveOnce(context)
    else if (store.get('breaker')) await notify('channel_degraded', store.get('breaker').reason)
    if (!context.observeMentions) return
    const waiting = store.get('breaker') ? revision() : before
    while (!signal.aborted && waiting === revision()) await pause(1000, undefined, { signal })
  }
}
