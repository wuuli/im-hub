import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { configureRoutes } from './routes.mjs'

const webhookAddress = (hostname = 'hooks.orca.dev') => `https://${hostname}/hooks/wh_fixture/fixture_key`

function statusFixture(context) {
  const directory = mkdtempSync(join(tmpdir(), 'lark-orca-webhook-test-'))
  context.after(() => rmSync(directory, { recursive: true, force: true }))
  for (const file of ['cli.mjs', 'bridge.mjs', 'config.mjs', 'doctor.mjs', 'routes.mjs', 'setup.mjs', 'state.mjs', 'watch.mjs']) {
    copyFileSync(new URL(file, import.meta.url), join(directory, file))
  }
  writeFileSync(join(directory, 'lark.mjs'), `
export class LarkError extends Error {}
export const isOpenId = () => false
export const isChatId = (id) => /^oc_[a-zA-Z]+$/.test(id)
export const isMessageId = () => false
export const SEARCH_TYPES = ['mentioned', 'direct_message']
export const REQUIRED_SCOPES = []
export const findLarkEntry = () => undefined
export const createLark = () => ({ auth: async () => ({ canRefresh: false }) })
`)
  return (config, override, command = ['status']) => {
    writeFileSync(join(directory, 'config.local.json'), JSON.stringify(config))
    const env = { ...process.env }
    delete env.ORCA_WEBHOOK_URL
    if (override !== undefined) env.ORCA_WEBHOOK_URL = override
    return spawnSync(process.execPath, ['cli.mjs', ...command], { cwd: directory, encoding: 'utf8', env })
  }
}

test('legacy config resolves to default and accepts the same webhook hosts', (context) => {
  const status = statusFixture(context)
  for (const hostname of ['hooks.orca.dev', 'connector.orca.dev', 'connector.onorca.dev']) {
    const result = status({ webhookUrl: webhookAddress(hostname) })
    assert.equal(result.status, 0, hostname)
    assert.match(result.stdout, /^路由 default 已配置，类型 mentioned, direct_message, overflow, chat_update, thread_update, login_expired，群 不限/m)
    assert.match(result.stdout, /监听群聊 0 个\r?\n跟踪话题 0 个\r?\n最近 chat_update 尚无记录\r?\n最近 thread_update 尚无记录/)
    assert.doesNotMatch(result.stdout + result.stderr, /https?:|fixture_key/)
  }
  for (const hostname of ['example.invalid', 'hooks.orca.dev.example.invalid']) {
    const result = status({}, webhookAddress(hostname))
    assert.equal(result.status, 1, hostname)
    assert.match(result.stdout, /^路由 default 无效/m)
    assert.match(result.stderr, /^Webhook 配置无效/m)
    assert.doesNotMatch(result.stdout + result.stderr, /https?:|fixture_key/)
  }
})

test('appends the legacy route and overrides only default through the environment', () => {
  const webhookUrl = webhookAddress()
  const override = webhookAddress('connector.orca.dev')
  const alerts = { name: 'alerts', webhookUrl, types: ['mentioned'], chats: ['oc_testChat'] }
  const summarize = (routes) => routes.map(({ name, webhookUrl }) => [name, String(webhookUrl)])
  assert.deepEqual(summarize(configureRoutes({ routes: [alerts], webhookUrl }, override)), [
    ['alerts', webhookUrl], ['default', override]
  ])
  assert.deepEqual(summarize(configureRoutes({ routes: [{ ...alerts, name: 'default' }, alerts] }, override)), [
    ['default', override], ['alerts', webhookUrl]
  ])
  assert.deepEqual(summarize(configureRoutes({ routes: [alerts], webhookUrl }, '')), [['alerts', webhookUrl]])
  assert.deepEqual(summarize(configureRoutes({ routes: [alerts] }, override)), [
    ['alerts', webhookUrl], ['default', override]
  ])
})

test('status prints one sanitized line per configured or invalid route', (context) => {
  const status = statusFixture(context)
  const webhookUrl = webhookAddress()
  const result = status({ routes: [
    { name: 'alerts', webhookUrl, types: ['mentioned', 'overflow'], chats: ['oc_testChat', 'oc_testChat'] },
    { name: 'broken', webhookUrl, types: ['secret-value'] },
    { name: 'https://private.invalid', webhookUrl }
  ], webhookUrl, watchChats: ['oc_testOther'] })
  assert.equal(result.status, 1)
  const lines = result.stdout.split(/\r?\n/).filter((line) => line.startsWith('路由 '))
  assert.equal(lines.length, 4)
  assert.match(lines[0], /^路由 alerts 已配置，类型 mentioned, overflow，群 1 个，最近送达 尚无记录，待投递 0 条，限速待合并 0 条，处理中 0 条，已送达 0 条，待确认 0 条$/)
  assert.match(lines[1], /^路由 broken 无效，类型 无效/)
  assert.match(lines[2], /^路由 （第 3 条） 无效/)
  assert.match(lines[3], /^路由 default 已配置/)
  assert.match(result.stdout, /^监听群聊 1 个/m)
  assert.doesNotMatch(result.stdout + result.stderr, /https?:|fixture_key|secret-value/)
})

test('rejects duplicate and invalid route names, addresses, types and chats', () => {
  const valid = { name: 'alerts-2', webhookUrl: webhookAddress() }
  for (const [fields, detail] of [
    [{ name: 'Invalid_name' }, /name/],
    [{ name: '' }, /name/],
    [{ webhookUrl: 'http://hooks.orca.dev/hooks/wh_fixture/fixture_key' }, /HTTPS/],
    [{ webhookUrl: '' }, /HTTPS/],
    [{ webhookUrl: undefined }, /HTTPS/],
    [{ types: ['unrecognized'] }, /types/],
    [{ types: 'mentioned' }, /types/],
    [{ chats: ['invalid-chat'] }, /chats/]
  ]) {
    assert.match(configureRoutes({ routes: [{ ...valid, ...fields }] })[0].error, detail)
  }
  const duplicates = configureRoutes({ routes: [valid, valid] })
  assert.ok(duplicates.every(({ error }) => /重名|重复/.test(error)))
  assert.ok(configureRoutes({ routes: [{ ...valid, name: 'default' }], webhookUrl: valid.webhookUrl })
    .every(({ error }) => /重复/.test(error)))
})

test('doctor --json emits the same checks as the line-oriented report', (context) => {
  const run = statusFixture(context)
  const config = { webhookUrl: webhookAddress() }
  const json = run(config, undefined, ['doctor', '--json'])
  const text = run(config, undefined, ['doctor'])
  const result = JSON.parse(json.stdout)
  assert.equal(json.status, 1)
  assert.equal(text.status, 1)
  assert.equal(result.ok, false)
  assert.equal(result.checks.find(({ id }) => id === 'webhook').ok, true)
  assert.equal(result.checks.find(({ id }) => id === 'last_round').ok, false)
  const lines = text.stdout.trim().split(/\r?\n/)
  assert.equal(lines.length, result.checks.length + 1)
  assert.match(lines.at(-1), /^总评：/)
  assert.doesNotMatch(json.stdout + text.stdout, /https?:|fixture_key/)
})
