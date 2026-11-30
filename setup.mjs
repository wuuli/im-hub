import { spawnSync } from 'node:child_process'
import { InputError, configure, editConfig } from './config.mjs'
import { isChatId } from './lark.mjs'
import { configureRoutes, parseWebhook } from './routes.mjs'

export function systemClipboard(platform = process.platform, spawn = spawnSync) {
  const powershell = (script) => ['powershell', '-NoProfile', '-Command', script]
  const backends = {
    win32: [[powershell('Get-Clipboard -Raw'), powershell('Set-Clipboard -Value ([string]::Empty)')]],
    darwin: [[['pbpaste'], ['pbcopy']]],
    linux: [[['wl-paste'], ['wl-copy', '--clear']],
      [['xclip', '-o', '-selection', 'clipboard'], ['xclip', '-i', '-selection', 'clipboard']]]
  }
  function run([command, ...args], reading) {
    const env = { ...process.env }
    delete env.ORCA_WEBHOOK_URL
    return spawn(command, args, {
      env, encoding: 'utf8', windowsHide: true, timeout: 5_000, maxBuffer: 65_536,
      ...(reading ? { stdio: ['ignore', 'pipe', 'ignore'] } : { stdio: ['pipe', 'ignore', 'ignore'], input: '' })
    })
  }
  let selected
  return {
    read() {
      for (const backend of backends[platform] ?? []) {
        const result = run(backend[0], true)
        if (result.status === 0) {
          selected = backend
          return result.stdout
        }
      }
    },
    clear(original) {
      if (!selected) return false
      const current = run(selected[0], true)
      return current.status === 0 && (current.stdout !== original || run(selected[1], false).status === 0)
    }
  }
}

export function setWebhook({ root, lockConfig, clipboard = systemClipboard(), route, types, chats, clearClipboard }) {
  const original = clipboard.read()
  const address = parseWebhook(original)
  if (!address) return { message: '剪贴板里不是 Orca webhook 地址', exitCode: 1 }
  const webhookUrl = address.href
  editConfig(root, lockConfig(), (config) => {
    const entries = config.routes ?? []
    if (!Array.isArray(entries)) throw new InputError('routes 必须是路由数组。')
    if (route === undefined) {
      if (entries.some((entry) => entry?.name === 'default')) {
        throw new InputError('已有名为 default 的路由，请加 --route default 更新。')
      }
      config.webhookUrl = webhookUrl
      return
    }
    const index = entries.findIndex((entry) => entry?.name === route)
    const entry = {
      ...entries[index], name: route, webhookUrl,
      ...(types !== undefined && { types }), ...(chats !== undefined && { chats })
    }
    if (index < 0) entries.push(entry)
    else entries[index] = entry
    config.routes = entries
    if (route === 'default') delete config.webhookUrl
    const invalid = configureRoutes(config).find((item) => item.name === route && item.error)
    if (invalid) throw new InputError(invalid.error)
  })
  const cleared = !clearClipboard || clipboard.clear(original)
  return { message: `路由 ${route ?? 'default'} 已配置`, exitCode: cleared ? 0 : 2 }
}

export function parseChat(input) {
  input = input.trim()
  if (isChatId(input)) return input
  const link = URL.parse(input)
  if (link?.protocol === 'https:' &&
      /^(?:[a-z0-9-]+\.)*(?:feishu\.cn|larksuite\.com)$/i.test(link.hostname) &&
      link.pathname === '/client/chat/open') {
    const id = link.searchParams.get('openChatId')
    if (isChatId(id)) return id
  }
  throw new InputError('请输入飞书群聊编号或含 openChatId 的群定位链接。邀请链接请改用 find-chat 搜群。')
}

function routeEntry(config, route) {
  const entries = config.routes?.filter((entry) => entry?.name === route) ?? []
  if (route === 'default' && !entries.length && config.webhookUrl?.trim()) {
    const entry = { name: route, webhookUrl: config.webhookUrl }
    config.routes = [...(config.routes ?? []), entry]
    delete config.webhookUrl
    return entry
  }
  if (entries.length !== 1) throw new InputError('请先配置目标路由，并确保路由名称唯一。')
  return entries[0]
}

export async function addChat({ root, chatId, route, lark, lockConfig }) {
  await lark.checkChat(chatId)
  editConfig(root, lockConfig(), (config) => {
    const current = configure(config)
    config.watchChats = [...new Set([...current.watchChats, chatId])]
    if (route !== undefined) {
      const entry = routeEntry(config, route)
      if (entry.chats !== undefined && !Array.isArray(entry.chats)) {
        throw new InputError('请修正目标路由的 chats。')
      }
      entry.chats = [...new Set([...(entry.chats ?? []), chatId])]
    }
  })
}

export function removeChat({ root, chatId, lockConfig }) {
  editConfig(root, lockConfig(), (config) => {
    const current = configure(config)
    config.watchChats = current.watchChats.filter((id) => id !== chatId)
    for (const route of config.routes ?? []) {
      if (Array.isArray(route?.chats)) route.chats = route.chats.filter((id) => id !== chatId)
    }
  }, { create: false })
}
