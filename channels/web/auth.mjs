import { setTimeout as sleep } from 'node:timers/promises'
import { showQr } from './qr.mjs'
import { validCredentials } from './secrets.mjs'

const accounts = 'https://accounts.feishu.cn'
const messenger = 'https://open-dev.feishu.cn'
const internal = 'https://internal-api-lark-api.feishu.cn'
const login = 'https://login.feishu.cn'
const sdk = { 'x-api-version': '1.0.8', 'x-device-info': 'platform=websdk' }
const qrHeaders = { ...sdk, 'x-app-id': '1', 'x-terminal-type': '2', 'content-type': 'application/json',
  origin: accounts, referer: `${accounts}/accounts/page/login?app_id=1` }

export class WebError extends Error {
  constructor(kind) {
    super(kind)
    this.kind = kind
  }
}

export function cookieHeader(cookies) {
  return Object.entries(cookies).map(([name, value]) => `${name}=${value}`).join('; ')
}

function updateCookies(cookies, headers) {
  for (const line of headers.getSetCookie()) {
    const pair = line.split(';', 1)[0]
    const separator = pair.indexOf('=')
    const key = pair.slice(0, separator)
    const value = pair.slice(separator + 1)
    if (separator < 1 || !/^[\w.-]+$/.test(key) || /[\s\p{Cc}]/u.test(value)) throw new WebError('protocol')
    if (value && !/;\s*max-age=0\b/i.test(line)) cookies[key] = value
    else delete cookies[key]
  }
}

export async function responseBytes(response, limit = 1_048_576) {
  if (!response.body) throw new WebError('protocol')
  const chunks = []
  let size = 0
  for await (const chunk of response.body) {
    size += chunk.byteLength
    if (size > limit) throw new WebError('protocol')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

function parseResponse(text) {
  try {
    // A numeric user ID can exceed the safe integer range.
    return JSON.parse(text, (key, value, context) =>
      key === 'id' && typeof value === 'number' ? context.source : value)
  } catch {
    throw new WebError('protocol')
  }
}

export function createAccountClient({ signal, fetcher = fetch, now = Date.now, pause = sleep, display = showQr,
  check = () => {}, trip = () => {}, verifyUser = () => {} }) {
  function stop(reason) {
    trip(reason)
    throw new WebError(reason)
  }

  async function request(url, cookies, { headers = {}, method = 'GET', body, format = 'json', scope = signal } = {}) {
    check()
    const requestSignal = AbortSignal.any([scope, AbortSignal.timeout(15_000)])
    requestSignal.throwIfAborted()
    try {
      const response = await fetcher(url, { method, body, redirect: 'error', signal: requestSignal,
        headers: { ...headers, ...(Object.keys(cookies).length && { cookie: cookieHeader(cookies) }) } })
      if (!response.ok) {
        await response.body?.cancel().catch(() => {})
        if (response.status === 401 || response.status === 403) stop('auth')
        if (response.status === 429) stop('rate')
        throw new WebError('network')
      }
      updateCookies(cookies, response.headers)
      if (format === 'cookies') {
        await response.body?.cancel().catch(() => {})
        return
      }
      const text = (await responseBytes(response, format === 'html' ? 4_194_304 : 1_048_576)).toString('utf8')
      return { headers: response.headers, data: format === 'html' ? text : parseResponse(text) }
    } catch (error) {
      if (error instanceof WebError) throw error
      throw new WebError('network')
    }
  }

  async function ticket(credentials) {
    const url = new URL('/suite/passport/frontier_ticket/', login)
    url.searchParams.set('local_device_id', credentials.deviceId)
    let result
    try {
      result = await request(url, { ...credentials.cookies })
    } catch (error) {
      if (error.kind === 'protocol') stop('auth')
      throw error
    }
    if (typeof result.data?.ticket !== 'string' || !result.data.ticket.trim()) stop('auth')
    return result.data.ticket
  }

  async function refreshCsrf(credentials) {
    const cookies = { ...credentials.cookies }
    delete cookies.swp_csrf_token
    await request(`${internal}/accounts/csrf?_t=${now()}`, cookies, { method: 'POST', format: 'cookies' })
    if (!cookies.swp_csrf_token) throw new WebError('auth')
    return { ...credentials, cookies, csrf: cookies.swp_csrf_token }
  }

  async function userId(credentials) {
    const { data } = await request(`${internal}/accounts/web/user?app_id=12&_t=${now()}`, { ...credentials.cookies }, {
      headers: { ...sdk, 'x-app-id': '12', 'x-csrf-token': credentials.csrf, 'x-lgw-os-type': '1',
        'x-lgw-terminal-type': '2', origin: messenger, referer: `${messenger}/` }
    })
    const id = data?.data?.user?.id
    if (typeof id !== 'string' || !/^[1-9]\d*$/.test(id)) throw new WebError('auth')
    if (credentials.userId && credentials.userId !== id) stop('identity')
    verifyUser(id)
    return id
  }

  async function scan() {
    const scope = AbortSignal.any([signal, AbortSignal.timeout(180_000)])
    const deadline = now() + 180_000
    const cookies = Object.create(null)
    const init = await request(`${accounts}/accounts/qrlogin/init`, cookies, {
      method: 'POST', headers: qrHeaders, scope, body: JSON.stringify({ redirect_uri: `${messenger}/next/messenger` })
    })
    const flow = init.headers.get('x-flow-key')
    const token = init.data?.data?.step_info?.token
    if (init.data?.code !== 0 || !flow || !token || typeof token !== 'string') throw new WebError('protocol')
    const clear = display(JSON.stringify({ qrlogin: { token } }))
    try {
      for (let attempt = 0; attempt < 90 && now() < deadline; attempt++) {
        const { data: response } = await request(`${accounts}/accounts/qrlogin/polling`, cookies, {
          method: 'POST', headers: { ...qrHeaders, 'x-flow-key': flow }, body: '{}', scope
        })
        const { next_step: next, step_info: step } = response?.data ?? {}
        const status = step?.status
        if (response?.code !== 0) throw new WebError('auth')
        if (status === 3) throw new WebError('cancelled')
        if (status === 4) throw new WebError('auth')
        if (status === 5) throw new WebError('expired')
        if (status === 0 || (status == null && next && next !== 'qr_login_polling')) {
          if (!cookies.session || !cookies.passport_web_did) throw new WebError('auth')
          return cookies
        }
        if (status !== 1 && status !== 2) throw new WebError('protocol')
        await pause(2000, undefined, { signal: scope })
      }
      throw new WebError('expired')
    } catch (error) {
      if (scope.aborted && !signal.aborted) throw new WebError('expired')
      throw error
    } finally {
      clear()
    }
  }

  async function signIn() {
    const cookies = await scan()
    let credentials = { region: 'feishu', cookies, deviceId: cookies.passport_web_did, csrf: cookies.swp_csrf_token }
    if (!credentials.csrf) credentials = await refreshCsrf(credentials)
    credentials.userId = await userId(credentials)
    const { data: page } = await request(`${messenger}/messenger/`, { ...credentials.cookies }, { format: 'html' })
    credentials.appId = /\bteaAppId["']?\s*:\s*["']?(\d+)/.exec(page)?.[1]
    credentials.appKey = /\bappKey["']?\s*:\s*["']([^"'\s]+)["']/.exec(page)?.[1]
    credentials.savedAt = now()
    if (!validCredentials(credentials)) throw new WebError('protocol')
    await ticket(credentials)
    return credentials
  }
  return { signIn, ticket, userId, refreshCsrf }
}
