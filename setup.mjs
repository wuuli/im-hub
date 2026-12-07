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

export function setWebhook({ root, lockConfig, clipboard = systemClipboard(), route, types, chats, automationId, clearClipboard }) {
  const original = clipboard.read()
  const address = parseWebhook(original)
  if (!address) return { message: '剪贴板里不是 Orca webhook 地址', exitCode: 1 }
  const webhookUrl = address.href
  editConfig(root, lockConfig(), (config) => {
    const entries = config.routes ?? []
    if (!Array.isArray(entries)) throw new InputError('routes 必须是路由数组。')
    if (route === undefined && automationId === undefined) {
      if (entries.some((entry) => entry?.name === 'default')) {
        throw new InputError('已有名为 default 的路由，请加 --route default 更新。')
      }
      if (parseWebhook(config.webhookUrl)?.href !== webhookUrl) delete config.defaultAutomationId
      config.webhookUrl = webhookUrl
      return
    }
    const name = route ?? 'default'
    const index = entries.findIndex((entry) => entry?.name === name)
    const entry = {
      ...entries[index], name, webhookUrl, ...(automationId !== undefined && { automationId }),
      ...(types !== undefined && { types }), ...(chats !== undefined && { chats })
    }
    delete entry.orcaBot
    delete entry.orcaChat
    delete entry.includeOwnWatchedMessages
    if (automationId === undefined && parseWebhook(entries[index]?.webhookUrl)?.href !== webhookUrl) delete entry.automationId
    if (index < 0) entries.push(entry)
    else entries[index] = entry
    config.routes = entries
    if (name === 'default') {
      delete config.webhookUrl
      delete config.defaultAutomationId
    }
    const invalid = configureRoutes(config).find((item) => item.name === name && item.error)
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
    const entry = { name: route, webhookUrl: config.webhookUrl, automationId: config.defaultAutomationId }
    config.routes = [...(config.routes ?? []), entry]
    delete config.webhookUrl
    delete config.defaultAutomationId
    return entry
  }
  if (entries.length !== 1) throw new InputError('请先配置目标路由，并确保路由名称唯一。')
  return entries[0]
}

export function setAutomation({ root, route, automationId, lockConfig }) {
  editConfig(root, lockConfig(), (config) => {
    if (route === 'default' && config.webhookUrl?.trim() && !config.routes?.some((entry) => entry?.name === route)) {
      config.defaultAutomationId = automationId
    } else {
      routeEntry(config, route).automationId = automationId
    }
    const invalid = configureRoutes(config).find((entry) => entry.name === route && entry.error)
    if (invalid) throw new InputError(invalid.error)
  })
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
