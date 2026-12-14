import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { configure } from './config.mjs'
import { doctor } from './doctor.mjs'
import { createLark, LarkError, REQUIRED_SCOPES } from './lark.mjs'
import { addChat, parseChat, removeChat, setAutomation, setWebhook, systemClipboard } from './setup.mjs'

const address = `https://${'hooks.orca.dev'}/hooks/wh_fixture/fixture_key`
const replacement = address.replace('fixture_key', 'replacement_key')
const automationId = '00000000-0000-4000-8000-000000000001'
const lastRound = '2026-11-30T00:00:00.000Z'
const signal = new AbortController().signal

function fixture(context) {
  const root = mkdtempSync(join(tmpdir(), 'bridge-setup-test-'))
  context.after(() => rmSync(root, { recursive: true, force: true }))
  const local = join(root, 'config.local.json')
  writeFileSync(join(root, 'config.example.json'), JSON.stringify({ intervalSeconds: 45, note: 'example' }))
  return {
    root, local, lockConfig: () => ({ close() {} }),
    read: () => JSON.parse(readFileSync(local, 'utf8')),
    save: (config) => writeFileSync(local, JSON.stringify(config))
  }
}

function diagnostic(root, options) {
  return doctor({ root, signal, platform: 'win32', version: 'v22.13.0',
    now: () => Date.parse(lastRound) + 30_000,
    backgroundStatus: () => ({ state: '运行中', watchdog: true, priority: 5 }), readLastRound: () => lastRound,
    readUnexpectedErrors: () => 0,
    resolveEntry: () => 'fixture.mjs',
    makeLark: () => ({ auth: async () => ({ scopes: REQUIRED_SCOPES }), checkChat: async () => {} }),
    ...options })
}

function byId(result) {
  return Object.fromEntries(result.checks.map((check) => [check.id, check]))
}

test('Windows installer requests priority 5 and doctor warns about a low or unknown priority', async (t) => {
  assert.match(readFileSync(new URL('./scripts/install-autostart.ps1', import.meta.url), 'utf8'), /\$settings\.Priority = 5\b/)
  const { root, save } = fixture(t)
  save({ webhookUrl: address })
  for (const priority of [5, 7, null]) {
    const result = await diagnostic(root, { backgroundStatus: () => ({ state: '运行中', watchdog: true, priority }) })
    const check = byId(result).task_priority
    assert.equal(check.ok, priority === 5)
    assert.equal(check.priority, priority)
    assert.equal(check.severity, 'warning')
  }
})

test('doctor checks each route and watched chat without echoing secrets or writing files', async (t) => {
  const { root, save, local } = fixture(t)
  save({ webhookUrl: address, watchChats: ['oc_testOne', 'oc_testTwo'], larkProfile: 'fixture-person',
    routes: [{ name: 'other', webhookUrl: replacement }] })
  const original = readFileSync(local)
  const calls = []
  const result = await diagnostic(root, {
    makeLark: () => ({ auth: async () => ({ scopes: [...REQUIRED_SCOPES, 'fixture_scope'] }),
      async checkChat(id) { calls.push(id) } })
  })
  assert.equal(result.ok, true)
  assert.deepEqual(calls, ['oc_testOne', 'oc_testTwo'])
  assert.equal(result.checks.filter(({ id }) => id === 'webhook').length, 2)
  assert.equal(byId(result).last_round.lastRoundAt, lastRound)
  assert.equal(byId(result).watchdog.ok, true)
  assert.doesNotMatch(JSON.stringify(result), /https?:|fixture_key|replacement_key|fixture-person|fixture_scope/)
  assert.deepEqual(readFileSync(local), original)
  assert.deepEqual(readdirSync(root).sort(), ['config.example.json', 'config.local.json'])
})

test('doctor lists missing scopes, invalid routes, denied groups and stale rounds', async (t) => {
  const { root, save } = fixture(t)
  save({ routes: [{ name: address, webhookUrl: address }], watchChats: ['oc_testDenied'] })
  const result = await diagnostic(root, {
    backgroundStatus: () => ({ state: '未运行', watchdog: false }), now: () => Date.parse(lastRound) + 300_000,
    makeLark: () => ({ auth: async () => ({ scopes: REQUIRED_SCOPES.slice(1, 2) }),
      async checkChat() { throw new LarkError(address, 'permissions') } })
  })
  assert.equal(result.ok, false)
  const checks = byId(result)
  assert.deepEqual(checks.lark_scopes.missingScopes, REQUIRED_SCOPES.filter((_, index) => index !== 1))
  for (const id of ['webhook', 'watch_chat', 'background', 'watchdog', 'last_round']) assert.equal(checks[id].ok, false, id)
  assert.equal(checks.last_round.lastRoundAt, lastRound)
  assert.doesNotMatch(JSON.stringify(result), /https?:|fixture_key/)
})

test('existing default routes can enable verification and doctor distinguishes stale and replayed messages', async (t) => {
  const files = fixture(t)
  files.save({ webhookUrl: address, postTimeoutSeconds: 30 })
  setAutomation({ ...files, route: 'default', automationId })
  const saved = files.read()
  assert.equal(saved.webhookUrl === address, true)
  assert.equal(configure(saved).routes[0].automationId, automationId)
  assert.equal(configure(saved).postTimeoutMs, 30_000)
  assert.equal(configure(saved, replacement).routes[0].automationId, undefined)
  assert.throws(() => configure({ postTimeoutSeconds: 50 }), /postTimeoutSeconds/)
  const result = await diagnostic(files.root, {
    readVerification: () => ({ pending: 1, resent: 2, resentUnconfirmed: 3, stale: 4 })
  })
  const check = byId(result).delivery_verification
  assert.equal(check.ok, false)
  assert.equal(check.severity, 'warning')
  assert.match(check.next, /待核实 1 条.*已补投 2 条.*补投后仍不明 3 条.*4 条已超过 10 分钟/)
  assert.doesNotMatch(JSON.stringify(result), /https?:|fixture_key/)
})

test('doctor gives setup guidance for missing files, unsupported Node, and expired authentication', async (t) => {
  const { root, local } = fixture(t)
  const missing = byId(await diagnostic(root, { platform: 'linux', version: 'v22.12.0',
    resolveEntry() { throw new Error(address) }, readLastRound: t.mock.fn() }))
  for (const id of ['node', 'lark_entry', 'lark_auth', 'lark_scopes', 'config', 'webhook', 'last_round']) {
    assert.equal(missing[id].ok, false, id)
  }
  assert.equal(missing.background.ok, true)
  assert.equal(existsSync(local), false)
  const expired = byId(await diagnostic(root, {
    makeLark: () => ({ async auth() { throw new LarkError(address, 'auth') } }),
    readLastRound: () => address
  }))
  assert.match(expired.lark_auth.next, /浏览器/)
  assert.equal(expired.last_round.lastRoundAt, null)
  assert.doesNotMatch(JSON.stringify(expired), /https?:|fixture_key/)
})

test('set-webhook accepts only Orca addresses, creates from example, and clears after committing', (t) => {
  const files = fixture(t)
  const clear = t.mock.fn(() => {
    assert.equal(files.read().webhookUrl === address, true)
    return true
  })
  const invalid = setWebhook({ ...files, clipboard: { read: () => address.replace('orca.dev', 'example.invalid'), clear },
    clearClipboard: true })
  assert.deepEqual(invalid, { message: '剪贴板里不是 Orca webhook 地址', exitCode: 1 })
  assert.equal(existsSync(files.local), false)
  assert.equal(clear.mock.callCount(), 0)
  const success = setWebhook({ ...files, clipboard: { read: () => ` ${address}\r\n`, clear }, clearClipboard: true })
  assert.deepEqual(success, { message: '路由 default 已配置', exitCode: 0 })
  assert.equal(clear.mock.callCount(), 1)
  assert.equal(files.read().note, 'example')
  const didNotClear = setWebhook({ ...files, clipboard: { read: () => replacement, clear: () => false }, clearClipboard: true })
  assert.deepEqual(didNotClear, { message: success.message, exitCode: 2 })
  assert.equal(files.read().webhookUrl === replacement, true)
  assert.deepEqual(readdirSync(files.root).sort(), ['config.example.json', 'config.local.json'])
})

test('set-webhook adds and updates named routes while preserving existing filters', (t) => {
  const files = fixture(t)
  files.save({ webhookUrl: address, watchChats: ['oc_testOne'] })
  const route = 'project'
  const chats = ['oc_testOne']
  const result = setWebhook({ ...files, route, types: ['chat_update'], chats, clipboard: { read: () => address } })
  assert.deepEqual(result, { message: '路由 project 已配置', exitCode: 0 })
  setWebhook({ ...files, route, clipboard: { read: () => replacement } })
  const config = files.read()
  assert.equal(config.webhookUrl === address, true)
  assert.equal(config.routes.length, 1)
  assert.equal(config.routes[0].webhookUrl === replacement, true)
  assert.deepEqual(config.routes[0].types, ['chat_update'])
  assert.deepEqual(config.routes[0].chats, chats)
  assert.deepEqual(config.watchChats, chats)
})

test('clipboard falls back to X11 and leaves a newer clipboard value alone', () => {
  const calls = []
  const spawn = (command, args) => {
    calls.push([command, ...args])
    if (command === 'wl-paste') return { status: null }
    return { status: 0, stdout: calls.length === 2 ? address : 'new clipboard content' }
  }
  const clipboard = systemClipboard('linux', spawn)
  assert.equal(clipboard.read() === address, true)
  assert.equal(clipboard.clear(address), true)
  assert.deepEqual(calls, [['wl-paste'], ['xclip', '-o', '-selection', 'clipboard'], ['xclip', '-o', '-selection', 'clipboard']])
})

test('add-chat verifies access before editing and removal keeps restrictive route filters', async (t) => {
  const files = fixture(t)
  const chatId = parseChat('https://applink.feishu.cn/client/chat/open?openChatId=oc_testOne')
  assert.equal(chatId, 'oc_testOne')
  assert.throws(() => parseChat('https://example.invalid/client/chat/open?openChatId=oc_testOne'), /定位链接/)
  const lark = { checkChat: t.mock.fn(async () => { throw new LarkError('禁止访问', 'permissions') }) }
  await assert.rejects(addChat({ ...files, chatId, lark }), { kind: 'permissions' })
  assert.equal(existsSync(files.local), false)
  const verify = t.mock.fn(async () => {})
  const opts = { ...files, chatId, lark: { checkChat: verify } }
  await addChat(opts)
  assert.equal(files.read().note, 'example')
  files.save({ watchChats: [chatId], routes: [{ name: 'project', webhookUrl: address }] })
  await addChat({ ...opts, route: 'project' })
  await addChat({ ...opts, route: 'project' })
  assert.deepEqual(verify.mock.calls.map(({ arguments: args }) => args), [[chatId], [chatId], [chatId]])
  assert.deepEqual(files.read().watchChats, [chatId])
  assert.deepEqual(files.read().routes[0].chats, [chatId])
  removeChat({ ...files, chatId })
  assert.deepEqual(files.read().watchChats, [])
  assert.deepEqual(files.read().routes[0].chats, [])
})

test('Lark adapter checks message access and searches groups as the user', async () => {
  const calls = []
  const replies = [
    { items: [] },
    { chats: [{ chat_id: 'oc_testOne', name: '测试群', user_count: '4' },
      { chat_id: 'oc_testTwo', name: '讨论群' }], has_more: true },
    { user_count: '12' },
    { chats: null, total: 0, has_more: false }
  ]
  const lark = createLark({ entry: 'fixture.mjs', signal,
    async invoke(_entry, args) {
      const data = replies[calls.push(args) - 1]
      return { code: 0, stdout: Buffer.from(JSON.stringify({ ok: true, identity: 'user', data })) }
    } })
  await lark.checkChat('oc_testOne')
  const result = await lark.findChats('测试')
  assert.deepEqual(result, { candidates: [{ id: 'oc_testOne', name: '测试群', members: 4 },
    { id: 'oc_testTwo', name: '讨论群', members: 12 }], hasMore: true })
  assert.ok(calls.every((args) => args[args.indexOf('--as') + 1] === 'user'))
  assert.deepEqual(calls.map((args) => args.slice(0, 2)), [['api', 'GET'], ['im', '+chat-search'], ['api', 'GET']])
  assert.deepEqual(await lark.findChats('无匹配'), { candidates: [], hasMore: false })
})

test('doctor passes the configured endpoint and normalized send target to the read-only waker check', async (t) => {
  const { root, save } = fixture(t)
  const chat = '00000000-0000-4000-8000-000000000010'
  save({ orcaCliEntry: 'fixture-cli', routes: [{ name: 'fixture', orcaBot: 'bot:fixture', orcaChat: chat }] })
  const calls = []
  const report = await diagnostic(root, { makeOrcaWaker(options) { return { async check(target) {
    calls.push([options.entry, target]); assert.deepEqual(options.target, target)
    return '查询目标 Orca 会话失败（ENOENT）。'
  } } } })
  assert.deepEqual(calls, [['fixture-cli', { bot: 'bot:fixture', chat }]])
  assert.match(byId(report).orca_target.next, /ENOENT/)
})
