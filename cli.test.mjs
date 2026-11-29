import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

test('status accepts Orca webhook hosts and rejects unrelated hosts', (context) => {
  const directory = mkdtempSync(join(tmpdir(), 'feishu-webhook-test-'))
  context.after(() => rmSync(directory, { recursive: true, force: true }))
  for (const file of ['cli.mjs', 'bridge.mjs', 'state.mjs', 'watch.mjs']) {
    copyFileSync(new URL(file, import.meta.url), join(directory, file))
  }
  writeFileSync(join(directory, 'lark.mjs'), `
export class LarkError extends Error {}
export const isOpenId = () => false
export const isChatId = (id) => /^oc_[a-z]+$/.test(id)
export const isMessageId = () => false
export const SEARCH_TYPES = []
export const findLarkEntry = () => undefined
export const createLark = () => ({ auth: async () => ({ canRefresh: false }) })
`)

  const checkHost = (hostname) => spawnSync(process.execPath, ['cli.mjs', 'status'], {
    cwd: directory,
    encoding: 'utf8',
    env: { ...process.env, ORCA_WEBHOOK_URL: `https://${hostname}/hooks/wh_fixture/fixture_key` }
  })
  for (const hostname of ['hooks.orca.dev', 'connector.orca.dev', 'connector.onorca.dev']) {
    const result = checkHost(hostname)
    assert.equal(result.status, 0, hostname)
    assert.match(result.stdout, /^Webhook 已配置\r?\n/)
    assert.match(result.stdout, /监听群聊 0 个\r?\n跟踪话题 0 个\r?\n最近 chat_update 尚无记录\r?\n最近 thread_update 尚无记录/)
  }
  for (const hostname of ['example.invalid', 'hooks.orca.dev.example.invalid']) {
    const result = checkHost(hostname)
    assert.equal(result.status, 1, hostname)
    assert.match(result.stderr, /^Webhook 配置无效/m)
  }
})
