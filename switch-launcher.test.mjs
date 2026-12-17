import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { parseAction, rollbackLauncher, switchLauncher, windowsShell } from './scripts/switch-launcher.mjs'

const slot = '00000000-0000-4000-8000-0000000000bb'
const node = join('fixture', 'node.exe')
const action = (scripts, root, name) =>
  `//B //Nologo "${join(scripts, 'run-autostart.vbs')}" "${node}" "${join(scripts, '..', 'daemon.mjs')}" "${root}" "${name}"`

function fixture(t, { failInstall = false } = {}) {
  const base = mkdtempSync(join(tmpdir(), 'message-hub-switch-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const root = join(base, 'data')
  const from = join(base, 'old', 'scripts')
  const target = join(base, 'new', 'scripts')
  const legacy = join(root, 'releases', slot, 'node_modules', '@wuuli', 'im-hub')
  mkdirSync(legacy, { recursive: true })
  mkdirSync(join(root, '.bridge'), { recursive: true })
  const record = JSON.stringify({ active: slot, previous: null, channel: 'next', checkedAt: 1 })
  writeFileSync(join(root, 'installation.json'), record)
  writeFileSync(join(root, 'config.local.json'), '{"update":{"enabled":true,"channel":"next"}}')
  writeFileSync(join(root, '.bridge', 'state.sqlite'), 'fixture-database')
  writeFileSync(join(root, '.bridge', 'state.sqlite-wal'), 'fixture-wal')
  const original = action(from, root, 'FixtureTask')
  const calls = []
  let task = original
  const shell = {
    async query() { return task },
    async exportTask(name, path) { calls.push(['export', name]); writeFileSync(path, task) },
    async register(name, path) { calls.push(['register', name]); task = readFileSync(path, 'utf8') },
    async uninstall(directory, name) { calls.push(['uninstall', directory, name]); task = null },
    async install(directory, name, data, nodePath) {
      calls.push(['install', directory, name, data, nodePath])
      if (failInstall) throw new Error('fixture install failure')
      task = action(directory, data, name)
    }
  }
  const options = { taskName: 'FixtureTask', root, shell, target, now: new Date(2026, 11, 14, 3, 4, 5), log: () => {} }
  return { root, from, target, record, original, calls, shell, options, get task() { return task }, set task(value) { task = value } }
}

test('parses the action written by the autostart installer', () => {
  const parsed = parseAction('//B //Nologo "C:\\a b\\scripts\\run-autostart.vbs" "C:\\node\\node.exe" "C:\\a b\\daemon.mjs" "C:\\data dir" "Task_1"')
  assert.deepEqual(parsed, { launcher: 'C:\\a b\\scripts\\run-autostart.vbs', node: 'C:\\node\\node.exe',
    daemon: 'C:\\a b\\daemon.mjs', data: 'C:\\data dir', task: 'Task_1' })
  assert.throws(() => parseAction('"C:\\x.vbs"'), /无法识别/)
})

test('switch keeps the task name, data directory and database, and backs up the old task', async (t) => {
  const f = fixture(t)
  const result = await switchLauncher(f.options)
  assert.equal(result.changed, true)
  assert.deepEqual(f.calls, [['export', 'FixtureTask'], ['uninstall', f.from, 'FixtureTask'],
    ['install', f.target, 'FixtureTask', f.root, node]])
  assert.equal(f.task, action(f.target, f.root, 'FixtureTask'))
  assert.deepEqual(JSON.parse(readFileSync(join(f.root, 'installation.json'), 'utf8')),
    { active: null, previous: slot, channel: 'next', checkedAt: 1 })
  assert.equal(readFileSync(join(f.root, '.bridge', 'state.sqlite'), 'utf8'), 'fixture-database')
  assert.equal(result.backup, join(f.root, 'backups', 'launcher-20261214-030405'))
  assert.deepEqual(readdirSync(result.backup).sort(), ['config.local.json', 'installation.json', 'state', 'switch.json', 'task.xml'])
  assert.deepEqual(readdirSync(join(result.backup, 'state')).sort(), ['state.sqlite', 'state.sqlite-wal'])
  assert.equal(readFileSync(join(result.backup, 'installation.json'), 'utf8'), f.record)
  assert.equal(readFileSync(join(result.backup, 'task.xml'), 'utf8'), f.original)

  f.calls.length = 0
  assert.deepEqual(await switchLauncher({ ...f.options, now: new Date() }), { changed: false })
  assert.deepEqual(f.calls, [], 'a second run is a no-op')
})

test('rollback restores the original task and update record', async (t) => {
  const f = fixture(t)
  await switchLauncher(f.options)
  f.calls.length = 0
  await rollbackLauncher({ taskName: 'FixtureTask', root: f.root, shell: f.shell, log: () => {} })
  assert.deepEqual(f.calls, [['uninstall', f.target, 'FixtureTask'], ['register', 'FixtureTask']])
  assert.equal(f.task, f.original)
  assert.equal(readFileSync(join(f.root, 'installation.json'), 'utf8'), f.record)
  assert.equal(readFileSync(join(f.root, '.bridge', 'state.sqlite'), 'utf8'), 'fixture-database')
})

test('a failed install rolls back automatically', async (t) => {
  const f = fixture(t, { failInstall: true })
  await assert.rejects(switchLauncher(f.options), /切换失败，已恢复原计划任务：fixture install failure/)
  assert.equal(f.task, f.original)
  assert.equal(readFileSync(join(f.root, 'installation.json'), 'utf8'), f.record)
  assert.deepEqual(f.calls.map(([name]) => name), ['export', 'uninstall', 'install', 'register'])
})

test('switch refuses a task for another data directory and rollback refuses a foreign task', async (t) => {
  const f = fixture(t)
  await assert.rejects(switchLauncher({ ...f.options, root: join(f.root, 'other') }), /数据目录/)
  assert.deepEqual(f.calls, [])
  assert.equal(existsSync(join(f.root, 'backups')), false)

  await switchLauncher(f.options)
  f.task = action(join(f.root, 'elsewhere', 'scripts'), f.root, 'FixtureTask')
  f.calls.length = 0
  await assert.rejects(rollbackLauncher({ taskName: 'FixtureTask', root: f.root, shell: f.shell, log: () => {} }), /不是本次切换/)
  assert.deepEqual(f.calls, [])
  await assert.rejects(rollbackLauncher({ taskName: 'Fixture task', root: f.root, shell: f.shell }), /任务名/)
})

test('rollback without a backup reports it', async (t) => {
  const f = fixture(t)
  await assert.rejects(rollbackLauncher({ taskName: 'FixtureTask', root: f.root, shell: f.shell }), /没有找到/)
})

test('the Windows task helper reports a missing task', { skip: process.platform !== 'win32' }, async () => {
  assert.equal(await windowsShell().query('MessageHubFixtureMissingTask'), null)
})
