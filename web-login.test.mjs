import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { channelStore } from './channels.mjs'
import { createAccountClient } from './channels/web/auth.mjs'
import { accountAccess, credentialStore, doctor, manageAccount, start } from './channels/web/index.mjs'
import { qrMatrix, showQr } from './channels/web/qr.mjs'
import { readArgs } from './runtime.mjs'
import { availableTools } from './server.mjs'
import { openState } from './state.mjs'

const marker = 'fixture-private-value'
const signal = new AbortController().signal
const platform = 'win32'
const credentials = {
  region: 'feishu', deviceId: 'fixture-device', userId: '9007199254740993',
  appId: '12', appKey: marker, savedAt: 1000, csrf: marker,
  cookies: { session: marker, passport_web_did: 'fixture-device', swp_csrf_token: marker }
}

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'hub-web-auth-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

function fakeDpapi(executable, args, options) {
  assert.match(executable, /powershell\.exe$/i)
  assert.match(args.at(-1), /CurrentUser/)
  assert.doesNotMatch(JSON.stringify([args, options.env]), new RegExp(marker))
  const input = Buffer.from(options.input, 'base64')
  return { status: 0, stdout: Buffer.from(input.reverse().toString('base64')) }
}

test('DPAPI uses stdin and an atomic encrypted file, handles corruption and preserves prior credentials on failure', (t) => {
  const root = fixture(t)
  const secrets = credentialStore(root, { platform, invoke: fakeDpapi })
  assert.equal(secrets.read(), null)
  secrets.write(credentials)
  const path = join(root, 'web', 'session.dpapi')
  assert.doesNotMatch(readFileSync(path, 'utf8'), new RegExp(marker))
  assert.deepEqual(secrets.read(), credentials)
  const broken = credentialStore(root, { platform, invoke: () => { throw new Error(marker) } })
  assert.throws(() => broken.write(credentials), /^Error: storage$/)
  assert.throws(() => broken.read(), /^Error: storage$/)
  assert.deepEqual(readdirSync(join(root, 'web')), ['session.dpapi'])
  assert.deepEqual(secrets.read(), credentials)
  writeFileSync(path, marker)
  assert.throws(() => secrets.read(), /^Error: storage$/)
  secrets.remove()
  secrets.remove()
  assert.equal(secrets.read(), null)
  assert.throws(() => credentialStore(root, { platform: 'darwin' }).write(credentials), /unsupported/)
})

test('QR byte-mode matrix matches independent version 10-L vectors and only draws on a terminal', () => {
  const vectors = [
    ['test', '8a63d8a2844b6c28ba975b0c9b700b777ed5b5f818272aa52d7410d8cd472487'],
    ['x'.repeat(271), 'bdc73cf2798dde47b703c10736ecd7b57a150da0bdab5f473e2430b15b27f03c']
  ]
  for (const [payload, expected] of vectors) {
    assert.equal(createHash('sha256').update(JSON.stringify(qrMatrix(payload))).digest('hex'), expected)
  }
  let output = ''
  const terminal = { columns: 80, rows: 40, write: (value) => { output += value } }
  assert.throws(() => showQr(marker, terminal), /terminal/)
  assert.throws(() => qrMatrix('x'.repeat(272)), /protocol/)
  const clear = showQr(marker, { ...terminal, isTTY: true })
  clear()
  assert.doesNotMatch(output, new RegExp(marker))
  assert.match(output, /\x1b\[\?1049l$/)
})

async function fakeAccounts(t) {
  const requests = []
  const statuses = [1, 2, 0]
  const service = createServer(async (request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1')
    let body = ''
    for await (const chunk of request) body += chunk
    requests.push({ path: url.pathname, headers: request.headers, method: request.method, body })
    const json = (data) => response.end(JSON.stringify({ code: 0, data }))
    switch (url.pathname) {
      case '/accounts/qrlogin/init':
        response.setHeader('x-flow-key', marker)
        response.setHeader('set-cookie', 'passport_web_did=fixture-device; Path=/')
        return json({ step_info: { token: marker } })
      case '/accounts/qrlogin/polling': {
        const status = statuses.shift()
        if (status === 0) response.setHeader('set-cookie', `session=${marker}; Secure; HttpOnly`)
        return json({ step_info: { status }, next_step: 'qr_login_polling' })
      }
      case '/accounts/csrf':
        response.setHeader('set-cookie', `swp_csrf_token=${marker}; Secure`)
        return response.writeHead(204).end()
      case '/accounts/web/user':
        return response.end('{"data":{"user":{"id":9007199254740993}}}')
      case '/messenger/':
        return response.end(`<script>window.settings={appKey:"${marker}",teaAppId:12}</script>`)
      case '/suite/passport/frontier_ticket/':
        return response.end(JSON.stringify({ ticket: marker }))
      default:
        return response.writeHead(404).end()
    }
  })
  service.listen(0, '127.0.0.1')
  await once(service, 'listening')
  t.after(() => service.close())
  return {
    requests, statuses,
    fetcher(url, init) {
      const { pathname, search } = new URL(url)
      return fetch(`http://127.0.0.1:${service.address().port}${pathname}${search}`, init)
    }
  }
}

test('terminal login polls a loopback account service, refreshes CSRF and probes before saving', async (t) => {
  const root = fixture(t)
  const service = await fakeAccounts(t)
  const secrets = credentialStore(root, { platform, invoke: fakeDpapi })
  const pauses = []
  let cleared = false
  const options = { root, signal, platform, interactive: true, secrets, fetcher: service.fetcher, now: () => 1000,
    pause: async (delay) => pauses.push(delay),
    display(payload) {
      assert.deepEqual(JSON.parse(payload), { qrlogin: { token: marker } })
      return () => { cleared = true }
    }
  }
  assert.equal(await manageAccount('login', options), '已登录。')
  assert.equal(cleared, true)
  assert.deepEqual(pauses, [2000, 2000])
  assert.deepEqual(secrets.read(), credentials)
  const [init, poll] = service.requests
  assert.equal(init.method, 'POST')
  assert.equal(JSON.parse(init.body).redirect_uri, 'https://open-dev.feishu.cn/next/messenger')
  assert.equal(poll.headers['x-flow-key'], marker)
  assert.equal(poll.body, '{}')
  assert.equal(service.requests.find(({ path }) => path === '/accounts/web/user').headers['x-csrf-token'], marker)
  assert.equal(service.requests.at(-1).path, '/suite/passport/frontier_ticket/')
  const checks = await doctor(options)
  assert.ok(checks.every(({ ok }) => ok))
  assert.doesNotMatch(JSON.stringify(checks), new RegExp(marker))
  assert.match(await manageAccount('logout', options), /设备管理/)
  assert.equal(secrets.read(), null)
})

test('cancelled, failed, expired and malformed QR responses always close the display and preserve credentials', async (t) => {
  const root = fixture(t)
  const service = await fakeAccounts(t)
  const secrets = credentialStore(root, { platform, invoke: fakeDpapi })
  secrets.write(credentials)
  const statuses = [3, 4, 5, -1]
  const messages = [/取消/, /失效/, /过期/, /识别/]
  let cleared = 0
  for (const [index, status] of statuses.entries()) {
    service.statuses.splice(0, service.statuses.length, status)
    await assert.rejects(manageAccount('login', { root, signal, platform, interactive: true, secrets,
      fetcher: service.fetcher, display: () => () => { cleared++ } }), messages[index])
    assert.deepEqual(secrets.read(), credentials)
  }
  assert.equal(cleared, statuses.length)
})

test('polling is bounded and never exposes server details', async () => {
  let count = 0
  let now = 1000
  const client = createAccountClient({ signal, now: () => now, display: () => () => {},
    pause: async (delay) => { now += delay }, fetcher: async () => {
      count++
      return Response.json({ code: 0, data: { step_info: { token: marker, status: 1 } } }, { headers: { 'x-flow-key': marker } })
    } })
  await assert.rejects(client.signIn(), /expired/)
  assert.equal(count, 91)
  assert.equal(now, 181_000)
  const failing = createAccountClient({ signal, fetcher: async () => { throw new Error(marker) } })
  await assert.rejects(failing.ticket(credentials), /^Error: network$/)
})

test('ticket rejection persists the breaker through logout and only an interactive confirmed reset can clear it', async (t) => {
  const root = fixture(t)
  const secrets = credentialStore(root, { platform, invoke: fakeDpapi })
  secrets.write(credentials)
  let requests = 0
  const options = { root, signal, platform, secrets, interactive: true,
    fetcher: async () => { requests++; return new Response(marker, { status: 401 }) } }
  const first = await doctor(options)
  assert.equal(first.at(-1).ok, false)
  assert.doesNotMatch(JSON.stringify(first), new RegExp(marker))
  assert.match((await doctor(options)).at(-1).next, /熔断/)
  await manageAccount('logout', options)
  await assert.rejects(manageAccount('login', options), /熔断/)
  await assert.rejects(manageAccount('reset', { ...options, interactive: false }), /交互终端/)
  await manageAccount('reset', { ...options, confirm: async () => false })
  await assert.rejects(manageAccount('login', options), /熔断/)
  assert.equal(requests, 1)
  assert.match(await manageAccount('reset', { ...options, confirm: async () => true }), /已解除/)
  const state = openState(join(root, '.bridge'))
  try { assert.equal(channelStore(state, 'web', 'account').get('breaker'), null) } finally { state.close() }
})

test('web account commands are local-only and require an interactive Windows session', async (t) => {
  const root = fixture(t)
  for (const action of ['login', 'logout', 'reset']) {
    assert.deepEqual(readArgs(['web', action]), { command: 'web', action })
    await assert.rejects(manageAccount(action, { root, signal, platform, interactive: false }), /交互终端/)
    await assert.rejects(manageAccount(action, { root, signal, platform: 'darwin', interactive: true }), /Windows/)
  }
  assert.throws(() => readArgs(['web', 'login', '--cookie', marker]))
  assert.ok(!availableTools(root).some(({ name }) => name.startsWith('web')))
  assert.deepEqual(readdirSync(root), [])
})

test('changed identity stops login before loading the messenger page and preserves previous credentials', async (t) => {
  const root = fixture(t)
  const service = await fakeAccounts(t)
  service.statuses.splice(0, 3, 0)
  const secrets = credentialStore(root, { platform, invoke: fakeDpapi })
  const previous = { ...credentials, userId: '1' }
  secrets.write(previous)
  const state = openState(join(root, '.bridge'), true)
  try {
    const store = channelStore(state, 'web', 'account')
    store.set('identity', createHash('sha256').update(previous.userId).digest('hex'))
    await assert.rejects(manageAccount('login', { root, signal, platform, secrets, interactive: true,
      display: () => () => {}, fetcher: service.fetcher }), /账号发生变化/)
    assert.equal(store.get('breaker').reason, 'identity')
    assert.deepEqual(secrets.read(), previous)
    assert.equal(service.requests.at(-1).path, '/accounts/web/user')
  } finally { state.close() }
})

test('daemon reports expired login with only a reason code and skips a disabled receiver', async () => {
  const metadata = new Map()
  const notices = []
  let requests = 0
  const context = { platform, signal, options: { receive: false }, secrets: { read: () => credentials },
    kv: () => metadata, notify: (...args) => notices.push(args), fetcher: async () => {
      requests++
      return Response.json({ message: marker })
    } }
  await start(context)
  assert.equal(requests, 0)
  await assert.rejects(accountAccess(metadata, context).client.ticket(credentials), /auth/)
  context.options.receive = true
  await start(context)
  assert.deepEqual(notices, [['channel_login_expired', 'auth']])
  assert.equal(metadata.get('breaker').reason, 'auth')
  assert.equal(requests, 1)
})
