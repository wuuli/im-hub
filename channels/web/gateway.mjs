import { randomUUID } from 'node:crypto'
import { gunzipSync, inflateSync } from 'node:zlib'
import { cookieHeader, responseBytes, WebError } from './auth.mjs'
import { createCodec } from './protobuf.mjs'
import { requests, validateSchema, writes } from './schema.mjs'

const limit = 4 * 1024 * 1024
const endpoint = 'https://internal-api-lark-api.feishu.cn/im/gateway/'

export function trafficGuard(store, credentials, signal, now = Date.now) {
  function check() {
    signal.throwIfAborted()
    if (store.get('breaker')) throw new WebError('breaker')
    if (store.get('generation') !== credentials.savedAt) throw new WebError('auth')
  }

  function stop(reason) {
    check()
    store.update('breaker', (current) => current ?? { at: now(), reason })
    throw new WebError(reason)
  }

  function record(key, window, maximum) {
    check()
    const time = now()
    const history = store.update(key, (all) => {
      const recent = (all ?? []).filter((at) => at > time - window)
      if (recent.length >= maximum) throw new WebError('rate')
      return [...recent, time]
    })
    return history.length
  }

  function failure(kind) {
    check()
    if (kind === 'rejected') {
      if (store.update('rejected', (count) => (count ?? 0) + 1) >= 2) stop('rejected')
    } else if (record(kind, 600_000, 3) >= 3) stop(kind)
  }

  return { check, stop, failure,
    read: () => record('reads', 60_000, 20),
    reconnect: () => record('reconnects', 3_600_000, 6) }
}

export function unpack(payload, encoding) {
  if (!Buffer.isBuffer(payload) || payload.length > limit) throw new WebError('protocol')
  try {
    if (encoding === 'gzip' || (payload[0] === 31 && payload[1] === 139)) return gunzipSync(payload, { maxOutputLength: limit })
    if (encoding === 'deflate' || encoding === 'zlib') return inflateSync(payload, { maxOutputLength: limit })
    if (encoding && encoding !== 'identity') throw new WebError('protocol')
    return payload
  } catch { throw new WebError('protocol') }
}

export function createGateway({ schema, credentials, guard, signal, fetcher = fetch, writable = false }) {
  const codec = createCodec(validateSchema(schema))
  const packet = schema.names.Packet

  async function exchange(cmd, body) {
    const requestId = randomUUID()
    const headers = {
      'content-type': 'application/x-protobuf', 'x-command': String(cmd), 'x-appid': credentials.appId,
      'x-command-version': '5.7.0', 'x-lgw-os-type': '1', 'x-lgw-terminal-type': '2',
      'x-source': 'web', 'x-web-version': '3.9.32', 'x-request-id': requestId,
      origin: 'https://open-dev.feishu.cn', referer: 'https://open-dev.feishu.cn/',
      'x-csrf-token': credentials.csrf, cookie: cookieHeader(credentials.cookies)
    }
    try {
      const response = await fetcher(endpoint, { method: 'POST', headers, body, redirect: 'manual',
        signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]) })
      if (!response.ok || !/^application\/(?:x-)?(?:protobuf|octet-stream)(?:;|$)/i.test(response.headers.get('content-type') ?? '')) {
        await response.body?.cancel().catch(() => {})
        if (response.status === 401 || response.status === 403) guard.stop('auth')
        if (response.status === 429) guard.stop('rate')
        if (response.status >= 500) throw new WebError('network')
        throw new WebError('protocol')
      }
      const bytes = await responseBytes(response, limit)
      if (!bytes.length || /^\s*</.test(bytes.subarray(0, 64).toString('ascii'))) throw new WebError('protocol')
      return bytes
    } catch (error) {
      if (error.kind === 'protocol' && !signal.aborted) guard.stop('protocol')
      if (error instanceof WebError) throw error
      throw new WebError('network')
    }
  }

  async function call(operation, input, cid = randomUUID(), onDispatch) {
    if (!Object.hasOwn(requests, operation) || (writes.includes(operation) && !writable)) throw new WebError('forbidden')
    const { id, request, response } = schema.commands[operation]
    const payload = codec.encode(request, input)
    const body = codec.encode(packet, { cmd: id, payloadType: 1, payload, cid })
    if (writes.includes(operation)) guard.check()
    else guard.read()
    onDispatch?.()
    const bytes = await exchange(id, body)
    guard.check()
    try {
      const reply = codec.decode(packet, unpack(bytes))
      if (reply.cmd !== id || (reply.cid && reply.cid !== cid)) throw new WebError('protocol')
      if (reply.status && reply.status !== 200) throw new WebError('rejected')
      return codec.decode(response, reply.payload)
    } catch (error) {
      if (error.kind === 'rejected') throw error
      guard.failure('decode')
      throw new WebError('decode')
    }
  }
  return { call, codec, schema }
}
