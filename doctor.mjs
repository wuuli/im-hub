import { configure, readLocalConfig } from './config.mjs'
import { createLark, findLarkEntry, REQUIRED_SCOPES } from './lark.mjs'

export function supportedNode(version) {
  const match = /^v22\.(\d+)\.\d+$/.exec(version)
  return Boolean(match && Number(match[1]) >= 13)
}

export async function doctor({ root, signal, backgroundStatus, readLastRound, platform = process.platform,
  version = process.version, now = Date.now, resolveEntry = findLarkEntry, makeLark = createLark }) {
  const checks = []
  function add(id, item, ok, next, details = {}) {
    checks.push({ id, item, ok, next, ...details })
  }

  const nodeOk = supportedNode(version)
  add('node', 'Node.js', nodeOk, nodeOk ? `${version} 可用。` : '请启用 Node.js 22.13 或更高的 22.x 版本。')

  let config
  let configPresent = false
  try {
    const local = readLocalConfig(root)
    configPresent = local !== undefined
    config = configure(local ?? {})
  } catch {
    configPresent = true
  }
  let lark
  try {
    lark = makeLark({ entry: resolveEntry(config?.entry), profile: config?.profile, signal })
  } catch {
    // Use fixed instructions, even if the error contains a path or command output.
  }
  add('lark_entry', 'lark-cli 入口', Boolean(lark), lark ? 'JS 入口可用。' :
    '请运行 npm i -g @larksuite/cli，或在本地配置 larkCliEntry。')

  let auth
  let authProblem
  if (lark && config) {
    try { auth = await lark.auth() } catch (error) { authProblem = error.kind }
    signal.throwIfAborted()
  }
  const authNext = auth ? (auth.canRefresh ? '本地登录可续期。' : '本地登录有效。') :
    !lark || !config ? '请先修复 CLI 入口和本地配置，再检查用户登录。' :
      authProblem === 'auth' ? '请发起飞书用户授权，并请用户在浏览器完成。' :
        '请在本地检查 lark-cli auth status --json；首次使用需初始化应用配置。'
  add('lark_auth', '飞书用户登录', Boolean(auth), authNext)

  const missingScopes = auth ? REQUIRED_SCOPES.filter((scope) => !auth.scopes?.includes(scope)) : null
  add('lark_scopes', '飞书只读权限', missingScopes?.length === 0,
    missingScopes === null ? '请先完成用户登录，再核对四项权限。' :
      missingScopes.length ? `缺少 ${missingScopes.join('、')}。请带上已有全部 scope 一起补授权。` : '四项权限齐全。',
    { missingScopes })

  add('config', 'config.local.json', Boolean(configPresent && config), !config ? '请修正本地 JSON 配置。' :
    !configPresent ? '复制自动化卡片地址后运行 set-webhook --from-clipboard 创建。' : '配置存在且可读。')

  if (!config?.routes.length) {
    add('webhook', 'Webhook 路由', false, config ? '请配置至少一条路由。' : '请先修正本地 JSON 配置。')
  }
  for (const route of config?.routes ?? []) {
    add('webhook', `Webhook 路由 ${route.name}`, !route.error, route.error ?? '地址格式有效。')
  }

  if (!config?.watchChats.length) {
    add('watch_chat', '监听群', Boolean(config), config ? '未配置监听群。' : '请先修正本地 JSON 配置。')
  }
  for (const [index, id] of (config?.watchChats ?? []).entries()) {
    let ok = false
    const canCheck = auth && !auth.canRefresh
    if (canCheck) {
      try { await lark.checkChat(id); ok = true } catch { signal.throwIfAborted() }
    }
    const next = ok ? '用户身份可读。' : !auth ? '请先完成飞书用户登录。' : auth.canRefresh ?
      '请等小桥轮询续期后复查。' : '请检查该群的成员身份、读取权限及网络，再复查。'
    add('watch_chat', `监听群 #${index + 1}`, ok, next)
  }

  if (platform === 'win32') {
    const background = backgroundStatus()
    add('background', 'Windows 后台任务', background === '运行中', background === '运行中' ? '正在运行。' :
      background === '未运行' ? '请运行 scripts/install-autostart.ps1。' : '请检查 Windows 任务计划程序。')
  } else {
    add('background', '后台任务', true, '此平台使用 node cli.mjs run 前台轮询。')
  }

  let lastRoundAt = null
  let roundNext = '请启动轮询或执行 node cli.mjs --once 建立首轮记录。'
  let recent = false
  if (!nodeOk) roundNext = '请先启用受支持的 Node.js，再读取轮询记录。'
  else {
    try {
      const time = await readLastRound()
      if (typeof time === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(time) &&
          Number.isFinite(Date.parse(time))) {
        lastRoundAt = time
        const age = now() - Date.parse(time)
        recent = age >= 0 && age <= (config?.intervalSeconds ?? 60) * 3000
        roundNext = recent ? `${time}。` : `${time}。请检查小桥是否仍在轮询。`
      }
    } catch {
      roundNext = '无法读取轮询记录，请检查本地状态。'
    }
  }
  add('last_round', '最近一轮', recent, roundNext, { lastRoundAt })
  return { ok: checks.every((check) => check.ok), checks }
}
