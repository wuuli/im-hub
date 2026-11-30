import { isChatId, SEARCH_TYPES } from './lark.mjs'

export const EVENT_TYPES = [...SEARCH_TYPES, 'overflow', 'chat_update', 'thread_update', 'login_expired']
const connectorHosts = new Set(['connector.orca.dev', 'connector.onorca.dev', 'hooks.orca.dev'])
export const isRouteName = (value) => typeof value === 'string' && /^[a-z0-9-]+$/.test(value)

export function parseWebhook(address) {
  if (typeof address !== 'string') return
  let url
  try { url = new URL(address.trim()) } catch { return }
  if (url && url.protocol === 'https:' && connectorHosts.has(url.hostname) &&
      !url.port && !url.username && !url.password && !url.search && !url.hash &&
      /^\/hooks\/wh_[a-zA-Z0-9_-]+\/[a-zA-Z0-9_-]+$/.test(url.pathname)) return url
}

export function configureRoutes(config, override) {
  const entries = config.routes === undefined ? [] : [...config.routes]
  const legacy = Boolean(config.webhookUrl?.trim())
  const explicitDefault = entries.some((entry) => entry?.name === 'default')
  if (legacy || (!explicitDefault && override?.trim())) {
    entries.push({ name: 'default', webhookUrl: config.webhookUrl })
  }

  const names = new Map()
  for (const entry of entries) {
    const name = entry?.name
    names.set(name, (names.get(name) ?? 0) + 1)
  }
  return entries.map((entry, index) => {
    const { name, types, chats } = entry ?? {}
    const validName = isRouteName(name)
    const validTypes = types === undefined || (Array.isArray(types) && types.every((type) => EVENT_TYPES.includes(type)))
    const validChats = chats === undefined || (Array.isArray(chats) && chats.every(isChatId))
    const address = name === 'default' && override !== undefined ? override : entry?.webhookUrl
    const webhookUrl = parseWebhook(address)
    let error
    if (!validName) error = 'name 必须由小写字母、数字和连字符组成。'
    else if (names.get(name) > 1) error = 'name 重复。'
    else if (!validTypes) error = 'types 必须是由已知事件类型组成的数组。'
    else if (!validChats) error = 'chats 必须是由飞书群聊编号组成的数组。'
    else if (!webhookUrl && !(name === 'default' && override?.trim() === '')) {
      error = '请填入 Orca 复制的 HTTPS 地址。'
    }
    return {
      name: validName ? name : `（第 ${index + 1} 条）`, webhookUrl, error,
      types: validTypes ? types && [...new Set(types)] : null,
      chats: validChats ? chats && [...new Set(chats)] : null
    }
  }).filter((route) => route.webhookUrl || route.error)
}

export function matchesRoute(route, { type, chat_id: chatId }) {
  return (!route.types || route.types.includes(type)) &&
    (chatId === undefined || !route.chats || route.chats.includes(chatId))
}
