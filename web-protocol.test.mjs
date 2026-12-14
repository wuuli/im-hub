import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { deflateSync, gzipSync } from 'node:zlib'
import { channelStore } from './channels.mjs'
import { openState } from './state.mjs'
import { connectOnce, createFrames, listen } from './channels/web/connection.mjs'
import { createGateway, trafficGuard, unpack } from './channels/web/gateway.mjs'
import { createCodec } from './channels/web/protobuf.mjs'
import { readSchema, requests, validateSchema } from './channels/web/schema.mjs'

const schema = readSchema()
const codec = createCodec(schema)
const { Packet, Frame, BatchCopy, PushMessagesRequest } = schema.names
const credentials = { savedAt: 1, deviceId: 'fixture', appKey: 'fixture', appId: '1', cookies: {}, csrf: 'fixture' }
function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'hub-protocol-'))
  const state = openState(directory, true)
  t.after(() => { state.close(); rmSync(directory, { recursive: true, force: true }) })
  const store = channelStore(state, 'web', 'account')
  store.set('generation', credentials.savedAt)
  const controller = new AbortController()
  const { signal } = controller
  const guard = trafficGuard(store, credentials, signal)
  return { store, credentials, controller, signal, guard, schema }
}

test('the pinned snapshot selects only the eight approved IM commands, including ambiguous command numbers', () => {
  assert.equal(schema.date, '2026-11-03')
  assert.deepEqual(Object.keys(schema.commands), Object.keys(requests))
  assert.deepEqual(Object.values(schema.commands).map(({ id }) => id), [12001, 8, 43, 64, 46, 11021, 5, 9])
  assert.equal(schema.commands.recall.request, 'messages.DeleteMessageRequest')
  assert.equal(schema.enums['entities.RichTextElement.Tag'].AT, 5)
  assert.equal(schema.types[requests.send].atUserIdList.id, 14)
  const changed = structuredClone(schema)
  changed.commands.bySid.id = 13
  assert.throws(() => validateSchema(changed), /protocol/)
  assert.throws(() => validateSchema({ ...schema, commands: {} }), /protocol/)
  assert.equal(codec.encode(requests.byPosition, { chatId: '1', positions: [42] }).toString('hex'), '0a0131102a')
  assert.deepEqual(codec.decode(BatchCopy, Buffer.from('0a03019601', 'hex')), { messageIds: ['1', '150'] })
})

test('wire encoding preserves large IDs, packed numbers, signed fields, maps and unknown extensions', () => {
  const wire = createCodec({ types: { Example: { count: { type: 'uint32', id: 1 }, label: { type: 'string', id: 2 },
    ids: { type: 'uint64', id: 3, rule: 'repeated' }, offset: { type: 'sint32', id: 4 },
    ratio: { type: 'double', id: 5 }, fixed: { type: 'sfixed64', id: 6 }, kind: { type: 'Kind', id: 7 } } },
    enums: { Kind: { FIRST: 1 } } })
  assert.equal(wire.encode('Example', { count: 150, label: 'ok' }).toString('hex'), '08960112026f6b')
  assert.deepEqual(wire.decode('Example', Buffer.from('1a030196014001', 'hex')), { ids: ['1', '150'] })
  const input = { ids: ['18446744073709551615'], fixed: '-9223372036854775808', offset: -42, ratio: 0.25, kind: 'FIRST' }
  assert.deepEqual(wire.decode('Example', wire.encode('Example', input)), { ...input, kind: 1 })
  for (const hex of ['00', '08ff', '1207', '1201ff', '0f', '08ffffffffffffffffffff01']) {
    assert.throws(() => wire.decode('Example', Buffer.from(hex, 'hex')), /protocol/)
  }
  assert.throws(() => wire.encode('Example', { ids: [2 ** 53] }), /protocol/)
  assert.throws(() => wire.encode('Example', { unexpected: true }), /protocol/)
  const response = schema.commands.bySid.response
  const encoded = codec.encode(response, { packets: { fixture: { cmd: 6 } } })
  assert.equal(codec.decode(response, encoded).packets.fixture.cmd, 6)
  assert.deepEqual(unpack(deflateSync(encoded), 'zlib'), encoded)
  assert.throws(() => unpack(gzipSync(Buffer.alloc(4_194_305))), /protocol/)
})

test('gateway uses protobuf HTTP with correlated packets, generation checks and explicit write permission', async (t) => {
  const context = fixture(t)
  let calls = 0
  const server = createServer(async (request, response) => {
    calls++
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const { cmd, cid } = codec.decode(Packet, Buffer.concat(chunks))
    assert.equal(request.headers['x-command'], String(cmd))
    assert.equal(request.method, 'POST')
    const payload = cmd === 5 ? codec.encode(schema.commands.send.response, { message: { id: '2' } }) :
      codec.encode(schema.commands.byId.response, { messages: { 1: { id: '1' } } })
    response.writeHead(200, { 'Content-Type': 'application/x-protobuf' })
    response.end(gzipSync(codec.encode(Packet, { cmd, cid, payload })))
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const fetcher = (_, options) => fetch(`http://127.0.0.1:${server.address().port}`, options)
  const gateway = createGateway({ ...context, fetcher })
  for (const op of ['send', 'recall', 'unknown', 'constructor']) await assert.rejects(gateway.call(op, {}), /forbidden/)
  assert.equal((await gateway.call('byId', { messageIds: ['1'] })).messages['1'].id, '1')
  await createGateway({ ...context, fetcher, writable: true }).call('send', {}, 'test')
  context.store.set('generation', null)
  await assert.rejects(gateway.call('byId', {}), /auth/)
  assert.equal(calls, 2)
})

test('unexpected gateway pages, authorization and rate failures open a shared breaker immediately', async (t) => {
  for (const status of [200, 401, 403, 429]) {
    const context = fixture(t)
    const fetcher = () => new Response('<html>', { status })
    const gateway = createGateway({ ...context, fetcher })
    const reason = status === 200 ? 'protocol' : status === 429 ? 'rate' : 'auth'
    await assert.rejects(gateway.call('byId', {}), { kind: reason })
    assert.equal(context.store.get('breaker').reason, reason)
    await assert.rejects(createGateway({ ...context, fetcher }).call('byId', {}), /breaker/)
  }
})

test('bad packets count once per request and ordinary network errors stay retryable', async (t) => {
  const context = fixture(t)
  const bad = createGateway({ ...context, fetcher: () => new Response('garbage', { headers: { 'content-type': 'application/octet-stream' } }) })
  const offline = createGateway({ ...context, fetcher: () => { throw new Error('fixture') } })
  await assert.rejects(offline.call('byId', {}), /network/)
  for (let i = 1; i <= 3; i++) {
    await assert.rejects(bad.call('byId', {}), /decode/)
    assert.equal(context.store.get('decode').length, i)
  }
  assert.equal(context.store.get('breaker').reason, 'decode')
})

test('rolling read and reconnect limits are shared, with explicit rejection threshold', (t) => {
  const { store, signal } = fixture(t)
  let time = 0
  const guard = trafficGuard(store, credentials, signal, () => time)
  for (let i = 0; i < 20; i++) guard.read()
  for (let i = 0; i < 6; i++) guard.reconnect()
  assert.throws(() => guard.read(), /rate/)
  assert.throws(() => guard.reconnect(), /rate/)
  time = 60_000
  guard.read()
  assert.throws(() => guard.reconnect(), /rate/)
  time = 3_600_000
  guard.reconnect()
  guard.failure('rejected')
  assert.throws(() => guard.failure('rejected'), /rejected/)
  assert.throws(() => guard.check(), /breaker/)
})

function socketFixture() {
  const socket = new EventTarget()
  const sent = []
  socket.send = (bytes) => sent.push(codec.decode(Packet, codec.decode(Frame, bytes).payload))
  socket.close = () => { socket.closed = true }
  socket.receive = (packet) => socket.dispatchEvent(new MessageEvent('message', { data: codec.encode(Frame,
    { payloadType: 'pb', payloadEncoding: 'gzip', payload: gzipSync(codec.encode(Packet, packet)) }) }))
  return { socket, sent }
}

test('heartbeat, immediate ACK, gzip, direct, sid-only and batch pushes use a bounded socket lifetime', async (t) => {
  const context = fixture(t)
  const { socket, sent } = socketFixture()
  const push = { cmd: 6, payload: codec.encode(PushMessagesRequest, { messagesAtMe: { 1: true } }) }
  const results = []
  const frames = createFrames({ schema, gateway: { codec, call(op, input) {
    if (op === 'bySid') {
      assert.deepEqual(input, { sids: ['second'] })
      return { packets: { second: push } }
    }
    assert.equal(op, 'byId')
    assert.deepEqual(input, { messageIds: ['123'] })
    return { messages: { 123: { id: '123' } } }
  } } })
  let tick
  const timers = { setTimeout() {}, clearTimeout() {}, setInterval(fn, interval) {
    assert.equal(interval, 30_000)
    tick = fn
  }, clearInterval() { tick = undefined } }
  const task = connectOnce({ ...context, frames, openSocket: () => socket, timers, onOpen() {}, onMessages: (data) => results.push(data) })
  socket.dispatchEvent(new Event('open'))
  tick()
  socket.receive({ ...push, sid: 'first' })
  socket.receive({ cmd: 6000, sid: 'second' })
  socket.receive({ cmd: 134, sid: 'third', payload: codec.encode(BatchCopy, { messageIds: ['123'] }) })
  assert.deepEqual(sent.map(({ cmd, sid }) => [cmd, sid]), [[4, undefined], [1, 'first'], [1, 'second'], [1, 'third']])
  assert.equal(results.length, 0)
  await setImmediate()
  assert.deepEqual(results.map((item) => item.messagesAtMe?.[1] ?? item.messages[123].id), [true, true, '123'])
  context.controller.abort()
  assert.equal(await task, 'aborted')
  assert.equal(socket.closed, true)
  assert.equal(tick, undefined)
})

test('three malformed frames close the active connection', async (t) => {
  const context = fixture(t)
  const { socket } = socketFixture()
  const frames = createFrames({ schema, gateway: { codec } })
  const task = connectOnce({ ...context, frames, openSocket: () => socket })
  for (let i = 0; i < 3; i++) socket.dispatchEvent(new MessageEvent('message', { data: new Uint8Array([0]) }))
  assert.equal(await task, 'breaker')
  assert.equal(context.store.get('breaker').reason, 'decode')
})

test('remote closes trip immediately, network failures back off with freshly acquired tickets', async (t) => {
  for (const code of [1000, 1006]) {
    const context = fixture(t)
    const delays = []
    let tickets = 0
    await assert.rejects(listen({ ...context, account: { ticket: () => String(++tickets) }, gateway: { codec }, status() {},
      pause: (delay) => delays.push(delay), openSocket(url) {
        assert.equal(url.searchParams.get('ticket'), String(tickets))
        const { socket } = socketFixture()
        queueMicrotask(() => socket.dispatchEvent(Object.assign(new Event('close'), { code })))
        return socket
      } }), { kind: code === 1000 ? 'remote' : 'reconnect' })
    assert.deepEqual(delays, code === 1000 ? [] : [10_000, 20_000, 40_000])
    assert.equal(tickets, delays.length + 1)
  }
})
