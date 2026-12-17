import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'

export const packageRoot = import.meta.dirname
export const manifest = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8'))
export const versionPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:[a-zA-Z0-9-]+\.)*[a-zA-Z0-9-]+))?$/
// Releases installed before the rename keep their package directory inside each slot.
export const legacyPackageName = '@wuuli/im-hub'
export const homeVariables = ['MESSAGE_HUB_HOME', 'IM_HUB_HOME', 'FEISHU_BRIDGE_HOME']

export function dataRoot() {
  const override = homeVariables.map((key) => process.env[key]).find(Boolean)
  if (override) {
    if (!isAbsolute(override)) throw new Error('数据目录需要绝对路径。')
    return resolve(override)
  }
  const base = process.platform === 'win32' ? process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local') :
    process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share')
  const current = join(base, 'message-hub')
  const legacy = join(base, 'im-hub')
  return !existsSync(current) && existsSync(legacy) ? legacy : current
}

export function updateRecord(root) {
  const path = join(root, 'installation.json')
  if (!existsSync(path)) return {}
  const record = JSON.parse(readFileSync(path, 'utf8'))
  if (!record || typeof record !== 'object' || (record.active && !validSlot(record.active))) throw new Error('更新记录无效。')
  return record
}

function validSlot(slot) {
  return typeof slot === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(slot)
}

export function slotPackage(root, slot, name = manifest.name) {
  if (!validSlot(slot)) throw new Error('无效的安装目录。')
  return join(root, 'releases', slot, 'node_modules', ...name.split('/'))
}

export function releaseRoot(root, slot) {
  const current = slotPackage(root, slot)
  const legacy = slotPackage(root, slot, legacyPackageName)
  return !existsSync(current) && existsSync(legacy) ? legacy : current
}

export function saveRecord(root, record) {
  const temp = join(root, `.installation-${randomUUID()}.tmp`)
  writeFileSync(temp, JSON.stringify(record), { mode: 0o600, flag: 'wx', flush: true })
  renameSync(temp, join(root, 'installation.json'))
}
