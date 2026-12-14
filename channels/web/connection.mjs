import { createHash, randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { WebError } from './auth.mjs'
import { unpack } from './gateway.mjs'

function address({ appKey, deviceId }, ticket) {
  const url = new URL('wss://msg-frontier.feishu.cn/ws/v2')
  const access = createHash('md5').update(`2${appKey}${deviceId}f8a69f1719916z`).digest('hex')
  url.search = new URLSearchParams({
    type: 'sdk_main', platform: '', terminal_type: '2', device_model: '', aid: '1', fpid: '2',
    accept_encoding: 'gzip', sdk_version: '7.72.8', version_code: '7.72.8', lark_version: '7.72.0',
    net_status: '5', lark_env: 'online', request_id: randomUUID(), device_id: deviceId, access_key: access, ticket
  })
  return url
}

export function createFrames({ schema, gateway, now = Date.now }) {
  const { codec } = gateway
  const { Frame, Packet, PushMessagesRequest, BatchCopy } = schema.names
  function control(cmd, sid) {
    const time = now()
    const seconds = Math.floor(time / 1000)
    const payload = codec.encode(Packet, { cmd, payloadType: 1, ...(sid != null && { sid, payload: Buffer.alloc(0) }) })
    return codec.encode(Frame, { seqid: seconds, logid: seconds, service: 1, method: 1,
      headers: [{ key: 'x-request-time', value: String(time) }], payloadType: 'pb', payload })
  }

  function receive(bytes, send) {
    const frame = codec.decode(Frame, bytes)
    if (frame.payloadType === 'json') return
    if (frame.payloadType !== 'pb') throw new WebError('protocol')
    const packet = codec.decode(Packet, unpack(frame.payload, frame.payloadEncoding))
    if (!Number.isInteger(packet.cmd)) throw new WebError('protocol')
    if (packet.sid) send(control(1, packet.sid))
    if ([6, 134, 6000].includes(packet.cmd)) return packet
  }

  async function dispatch(packet, onMessages) {
    if (packet.cmd === 6000) {
      if (!packet.sid) throw new WebError('protocol')
      const { packets } = await gateway.call('bySid', { sids: [packet.sid] })
      for (const entry of Object.values(packets ?? {})) {
        const item = Buffer.isBuffer(entry) ? codec.decode(Packet, entry) : entry
        if (item.cmd === 6 || item.cmd === 134) await dispatch(item, onMessages)
      }
      return
    }
    if (packet.cmd === 134) {
      const { messageIds } = codec.decode(BatchCopy, packet.payload)
      if (!Array.isArray(messageIds) || !messageIds.length || messageIds.length > 200) throw new WebError('protocol')
      await onMessages(await gateway.call('byId', { messageIds }))
      return
    }
    if (packet.cmd === 6) await onMessages(codec.decode(PushMessagesRequest, packet.payload))
  }
  return { heartbeat: () => control(4), receive, dispatch }
}

// Acknowledgements stay synchronous. Reads for sid-only and forwarded pushes run
// on a bounded queue, since the official poller already supplies recovery.
export async function connectOnce({ url, signal, guard, frames, onMessages, onOpen, openSocket = (url) => new WebSocket(url),
  timers = globalThis }) {
  guard.check()
  const socket = openSocket(url)
  socket.binaryType = 'arraybuffer'
  const finished = Promise.withResolvers()
  let active = true
  let queue = Promise.resolve()
  let queued = 0
  let heartbeat
  const finish = (reason) => {
    if (!active) return
    active = false
    finished.resolve(reason)
  }
  const abort = () => finish('aborted')
  const timeout = timers.setTimeout(() => finish('network'), 15_000)
  function send(frame) {
    guard.check()
    if (active) socket.send(frame)
  }
  function failure(error) {
    if (!active) return
    if (['network', 'rate', 'decode', 'rejected'].includes(error?.kind)) return
    if (error?.kind === 'auth' || error?.kind === 'breaker') return finish(error.kind)
    try { guard.failure('decode') } catch { finish('breaker') }
  }
  function opened() {
    timers.clearTimeout(timeout)
    if (!active) return
    try {
      guard.check()
      onOpen()
      heartbeat = timers.setInterval(() => {
        try {
          send(frames.heartbeat())
          onOpen()
        } catch { finish('network') }
      }, 30_000)
    } catch { finish('network') }
  }
  function message({ data }) {
    if (!active || typeof data === 'string') return
    try {
      guard.check()
      const packet = frames.receive(new Uint8Array(data), send)
      if (!packet || queued >= 32) return
      queued++
      queue = queue.then(() => {
        if (active) return frames.dispatch(packet, onMessages)
      }).catch(failure).finally(() => { queued-- })
    } catch (error) { failure(error) }
  }
  const error = () => finish('network')
  const close = (event) => finish(event.code === 1006 ? 'network' : 'remote')
  const events = { open: opened, message, error, close }
  for (const [name, callback] of Object.entries(events)) socket.addEventListener(name, callback)
  signal.addEventListener('abort', abort, { once: true })
  if (signal.aborted) abort()
  try {
    return await finished.promise
  } finally {
    timers.clearTimeout(timeout)
    timers.clearInterval(heartbeat)
    for (const [name, callback] of Object.entries(events)) socket.removeEventListener(name, callback)
    signal.removeEventListener('abort', abort)
    try { socket.close() } catch { /* It may already be closed. */ }
    await queue
  }
}

export async function listen(context) {
  const { guard, credentials, account, signal, pause = sleep, status, now = Date.now } = context
  const frames = createFrames(context)
  let attempt = 0
  while (!signal.aborted) {
    guard.check()
    if (attempt) {
      try { guard.reconnect() } catch (error) {
        if (error.kind !== 'rate') throw error
        await pause(60_000, undefined, { signal })
        continue
      }
    }
    let openedAt
    let reason
    try {
      const ticket = await account.ticket(credentials)
      const url = address(credentials, ticket)
      reason = await connectOnce({ ...context, frames, url, onOpen() {
        openedAt ??= now()
        status('connected')
      } })
    } catch (error) {
      if (signal.aborted) return
      if (error.kind && error.kind !== 'network') throw error
      reason = 'network'
    }
    if (signal.aborted) return
    guard.check()
    if (reason === 'remote') guard.stop('remote')
    status('disconnected')
    if (openedAt !== undefined && now() - openedAt >= 60_000) attempt = 0
    if (attempt && openedAt === undefined) guard.failure('reconnect')
    const delay = Math.min(1_800_000, 10_000 * 2 ** attempt)
    attempt++
    await pause(delay, undefined, { signal })
  }
}
