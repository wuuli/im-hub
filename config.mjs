import { readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { isChatId } from './lark.mjs'
import { configureRoutes } from './routes.mjs'
import { DEFAULT_TOPIC_LIMIT } from './watch.mjs'

export class InputError extends Error {}

export function readLocalConfig(root) {
  return readConfigFile(join(root, 'config.local.json'), 'config.local.json', true)
}

function readConfigFile(path, label, optional = false) {
  let config
  try {
    config = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''))
  } catch (error) {
    if (optional && error.code === 'ENOENT') return undefined
    throw new InputError(`无法读取 ${label}，请检查文件和 JSON 格式。`)
  }
  if (config === null || Array.isArray(config) || typeof config !== 'object') {
    throw new InputError(`${label} 必须是一个 JSON 对象。`)
  }
  return config
}

export function configure(config, override = process.env.ORCA_WEBHOOK_URL) {
  const intervalSeconds = config.intervalSeconds ?? 60
  if (!Number.isInteger(intervalSeconds) || intervalSeconds < 5 || intervalSeconds > 3600) {
    throw new InputError('intervalSeconds 必须是 5 至 3600 之间的整数。')
  }
  for (const key of ['webhookUrl', 'larkCliEntry', 'larkProfile']) {
    if (config[key] != null && typeof config[key] !== 'string') {
      throw new InputError(`config.local.json 的 ${key} 必须是字符串。`)
    }
  }
  const watchChats = config.watchChats === undefined ? [] : config.watchChats
  if (!Array.isArray(watchChats) || !watchChats.every(isChatId)) {
    throw new InputError('watchChats 必须是由飞书群聊编号组成的数组。')
  }
  const topicLimit = config.maxTrackedTopics ?? DEFAULT_TOPIC_LIMIT
  if (!Number.isSafeInteger(topicLimit) || topicLimit < 1) {
    throw new InputError('maxTrackedTopics 必须是正整数。')
  }
  if (config.routes !== undefined && !Array.isArray(config.routes)) {
    throw new InputError('routes 必须是路由数组。')
  }
  return {
    routes: configureRoutes(config, override),
    intervalSeconds, watchChats: [...new Set(watchChats)], topicLimit,
    entry: config.larkCliEntry, profile: config.larkProfile
  }
}

export function editConfig(root, lock, edit, { create = true } = {}) {
  try {
    const current = readLocalConfig(root)
    if (!current && !create) return
    const config = current ?? readConfigFile(join(root, 'config.example.json'), 'config.example.json')
    // Keep the raw keys, including fields that this version does not interpret.
    edit(config)
    configure(config)
    const path = join(root, 'config.local.json')
    const temp = `${path}.${randomUUID()}.tmp`
    try {
      writeFileSync(temp, `${JSON.stringify(config, null, 2)}\n`, { flag: 'wx', mode: 0o600, flush: true })
      renameSync(temp, path)
    } finally {
      try { unlinkSync(temp) } catch (error) { if (error.code !== 'ENOENT') throw error }
    }
  } finally {
    lock.close()
  }
}
