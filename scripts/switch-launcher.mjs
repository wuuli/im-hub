import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs, promisify } from 'node:util'
import { packageRoot, saveRecord, slotPackage, updateRecord } from '../installation.mjs'
import { lockConfiguration } from '../state.mjs'

// Move an existing scheduled task onto this installation's launcher, keeping its name and data directory.
// The previous task definition, update record and database copy stay under backups/ for rollback.
const execute = promisify(execFile)
const taskPattern = /^[A-Za-z0-9_-]+$/
const backupPattern = /^launcher-\d{8}-\d{6}$/
const stateFile = /^state\.sqlite(?:-wal|-shm|-journal)?$/

export class SwitchError extends Error {}

export function parseAction(text) {
  const values = Array.from(String(text).matchAll(/"([^"]*)"/g), (match) => match[1])
  if (!String(text).startsWith('//B //Nologo ') || values.length !== 5) throw new SwitchError('计划任务的启动参数无法识别。')
  const [launcher, node, daemon, data, task] = values
  return { launcher, node, daemon, data, task }
}

const parentOf = (path) => path.replace(/[\\/][^\\/]*$/, '')
const comparable = (path) => process.platform === 'win32' ? resolve(path).toLowerCase() : resolve(path)
const samePath = (a, b) => comparable(a) === comparable(b)

function stamp(date) {
  const pad = (value) => String(value).padStart(2, '0')
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-` +
    `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
}

export function windowsShell(scripts = join(packageRoot, 'scripts')) {
  const powershell = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const run = async (file, args) => (await execute(powershell,
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file, ...args],
    { windowsHide: true, timeout: 120_000, maxBuffer: 1024 * 1024, encoding: 'utf8' })).stdout
  const helper = join(scripts, 'scheduled-task.ps1')
  return {
    async query(taskName) { return (await run(helper, ['-Action', 'Query', '-TaskName', taskName])).trim() || null },
    async exportTask(taskName, path) { await run(helper, ['-Action', 'Export', '-TaskName', taskName, '-Path', path]) },
    async register(taskName, path) { await run(helper, ['-Action', 'Register', '-TaskName', taskName, '-Path', path]) },
    async uninstall(directory, taskName) { await run(join(directory, 'uninstall-autostart.ps1'), ['-TaskName', taskName]) },
    async install(directory, taskName, root, node) {
      await run(join(directory, 'install-autostart.ps1'), ['-TaskName', taskName, '-DataDirectory', root, '-NodePath', node])
    }
  }
}

function validate(taskName, root) {
  if (!taskPattern.test(taskName ?? '')) throw new SwitchError('任务名只能包含字母、数字、下划线和连字符。')
  if (!root || !isAbsolute(root)) throw new SwitchError('数据目录需要绝对路径。')
}

function withLock(root, work) {
  const lock = lockConfiguration(join(root, '.bridge'))
  try { return work() } finally { lock.close() }
}

// A slot from the old package name cannot hold this launcher's code. Run the launcher's own release and
// keep the old slot as the previous one.
function adoptRecord(root) {
  withLock(root, () => {
    const record = updateRecord(root)
    if (record.active && !existsSync(slotPackage(root, record.active))) {
      saveRecord(root, { ...record, active: null, previous: record.active })
    }
  })
}

function restoreRecord(root, backup, existed) {
  withLock(root, () => {
    const path = join(root, 'installation.json')
    if (!existed) {
      rmSync(path, { force: true })
      return
    }
    const temp = join(root, `.installation-${randomUUID()}.tmp`)
    copyFileSync(join(backup, 'installation.json'), temp)
    renameSync(temp, path)
  })
}

function copyState(root, backup) {
  const source = join(root, '.bridge')
  if (!existsSync(source)) return
  const target = join(backup, 'state')
  mkdirSync(target, { recursive: true, mode: 0o700 })
  for (const name of readdirSync(source).filter((file) => stateFile.test(file))) {
    copyFileSync(join(source, name), join(target, name))
  }
}

function readPlan(backup, taskName) {
  let plan
  try { plan = JSON.parse(readFileSync(join(backup, 'switch.json'), 'utf8')) } catch {
    throw new SwitchError('备份目录缺少可用的 switch.json。')
  }
  if (plan.taskName !== taskName || !existsSync(join(backup, 'task.xml'))) throw new SwitchError('备份与任务名不一致或缺少 task.xml。')
  return plan
}

async function restore({ taskName, root, backup, shell }) {
  const plan = readPlan(backup, taskName)
  const current = await shell.query(taskName)
  if (current && current !== plan.arguments) {
    // Only remove the task this switch installed; anything else needs a person to look first.
    if (!samePath(parentOf(parseAction(current).launcher), plan.to)) throw new SwitchError('当前计划任务不是本次切换安装的，已停止回退。')
    await shell.uninstall(plan.to, taskName)
  }
  restoreRecord(root, backup, plan.installation)
  if (current !== plan.arguments) await shell.register(taskName, join(backup, 'task.xml'))
  if (await shell.query(taskName) !== plan.arguments) throw new SwitchError('原计划任务未能恢复，请检查备份目录。')
}

export async function switchLauncher({ taskName, root, shell = windowsShell(), target = join(packageRoot, 'scripts'),
  now = new Date(), log = console.log }) {
  validate(taskName, root)
  const current = await shell.query(taskName)
  if (!current) throw new SwitchError('没有找到这个计划任务。')
  const action = parseAction(current)
  if (action.task !== taskName || !samePath(action.data, root)) throw new SwitchError('计划任务的任务名或数据目录与参数不一致。')
  const from = parentOf(action.launcher)
  if (samePath(from, target)) {
    log(`${taskName} 已在使用这个安装，无需切换。`)
    return { changed: false }
  }
  const backup = join(root, 'backups', `launcher-${stamp(now)}`)
  if (existsSync(backup)) throw new SwitchError('同名备份目录已存在，请稍后重试。')
  mkdirSync(backup, { recursive: true, mode: 0o700 })
  await shell.exportTask(taskName, join(backup, 'task.xml'))
  const installation = existsSync(join(root, 'installation.json'))
  for (const file of ['installation.json', 'config.local.json']) {
    if (existsSync(join(root, file))) copyFileSync(join(root, file), join(backup, file))
  }
  writeFileSync(join(backup, 'switch.json'), JSON.stringify({ taskName, arguments: current, from, to: target,
    installation, at: now.toISOString() }, null, 2), { mode: 0o600, flag: 'wx' })
  try {
    await shell.uninstall(from, taskName)
    copyState(root, backup)
    adoptRecord(root)
    await shell.install(target, taskName, root, action.node)
    const installed = await shell.query(taskName)
    if (!installed || !samePath(parentOf(parseAction(installed).launcher), target)) throw new SwitchError('新计划任务未按预期注册。')
  } catch (error) {
    try {
      await restore({ taskName, root, backup, shell })
    } catch (rollbackError) {
      throw new SwitchError(`切换失败，自动回退也未完成：${rollbackError.message}`, { cause: error })
    }
    throw new SwitchError(`切换失败，已恢复原计划任务：${error.message}`, { cause: error })
  }
  log(`${taskName} 已切换到新的启动器。备份：${backup}`)
  return { changed: true, backup }
}

export async function rollbackLauncher({ taskName, root, backup, shell = windowsShell(), log = console.log }) {
  validate(taskName, root)
  if (!backup) {
    const directory = join(root, 'backups')
    const names = existsSync(directory) ? readdirSync(directory).filter((name) => backupPattern.test(name) &&
      existsSync(join(directory, name, 'switch.json'))).sort() : []
    if (!names.length) throw new SwitchError('没有找到启动器切换的备份。')
    backup = join(directory, names.at(-1))
  }
  if (!isAbsolute(backup)) throw new SwitchError('备份目录需要绝对路径。')
  await restore({ taskName, root, backup, shell })
  log(`${taskName} 已恢复为切换前的计划任务。`)
  return { backup }
}

async function main() {
  const { values } = parseArgs({ options: {
    'task-name': { type: 'string' }, 'data-directory': { type: 'string' }, rollback: { type: 'boolean' }, backup: { type: 'string' }
  } })
  const options = { taskName: values['task-name'], root: values['data-directory'] }
  if (values.rollback) await rollbackLauncher({ ...options, backup: values.backup })
  else if (values.backup) throw new SwitchError('--backup 只用于 --rollback。')
  else await switchLauncher(options)
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    await main()
  } catch (error) {
    console.error(error instanceof SwitchError || error instanceof TypeError ? error.message : '启动器切换未完成。')
    const detail = error?.cause?.stderr?.trim?.()
    if (detail) console.error(detail)
    process.exitCode = 1
  }
}
