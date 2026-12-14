import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { channelStore } from './channels.mjs'
import { transports } from './channels/web/index.mjs'
import { createCodec } from './channels/web/protobuf.mjs'
import { requests } from './channels/web/schema.mjs'
import { readArgs } from './runtime.mjs'
import { executeSend } from './send.mjs'
import { openState } from './state.mjs'

// Synthetic field numbers and responses exercise the gate and wire codec together.
function fixtureSchema() {
  const fields = (properties) => Object.fromEntries(Object.entries(properties).map(([key, type], index) =>
    [key, { id: index + 1, ...(typeof type === 'string' ? { type } : type) }]))
  const list = (type) => ({ type, rule: 'repeated' })
  const map = (type) => ({ type, keyType: 'string' })
  const types = {
    Frame: fields({ seqid: 'uint64', logid: 'uint64', service: 'int32', method: 'int32', headers: 'bytes',
      payloadEncoding: 'string', payloadType: 'string', payload: 'bytes' }),
    Packet: fields({ sid: 'string', payloadType: 'int32', cmd: 'int32', status: 'int32', payload: 'bytes', cid: 'string' }),
    PushMessagesRequest: {}, BatchCopy: {}, TextProperty: fields({ content: 'string' }),
    AtProperty: fields({ userId: 'string', content: 'string' }),
    Element: fields({ tag: 'Tag', property: 'bytes' }), Elements: fields({ dictionary: map('Element') }),
    Rich: fields({ innerText: 'string', atIds: list('string'), elements: 'Elements', elementIds: list('string') }),
    Content: fields({ richText: 'Rich' }),
    Chat: fields({ id: 'string', type: 'int32', chatMode: 'int32', lastMessagePosition: 'int32' }),
    Member: fields({ id: 'string', name: 'string', type: 'Kind', openId: 'string' }),
    Message: fields({ chatId: 'string', position: 'int32', createTime: 'int64', fromId: 'string', id: 'string',
      cid: 'string', rootId: 'string', parentId: 'string', threadMessageType: 'int32', atUserIdList: list('string') }),
    Result: fields({ chats: map('Chat'), chatters: map('Member'), messages: map('Message'), message: 'Message' })
  }
  const commands = {}
  for (const [index, [operation, request]] of Object.entries(requests).entries()) {
    commands[operation] = { request, response: 'Result', id: { send: 5, search: 11021 }[operation] ?? 900 + index }
    types[request] = fields({ id: 'string', chatId: 'string', cid: 'string', parentId: 'string', rootId: 'string',
      isReplyInThread: 'bool', type: 'int32', version: 'int32', isNotified: 'bool', atUserIdList: list('string'),
      content: 'Content', chatIds: list('string'), chatterIds: list('string'), positions: list('int32'), messageIds: list('string') })
  }
  return { commands, types, names: Object.fromEntries(Object.keys(types).map((name) => [name, name])),
    date: '2026-01-01', enums: { Tag: { TEXT: 1, AT: 2 }, Kind: { BOT: 1, USER: 2 } } }
}
const schema = fixtureSchema()
const codec = createCodec(schema)
const reply = (key, parent = 'om_one') => ['send', '--reply-to', parent, '--in-thread', '--mention-bot', 'helper', '--request-key', key]

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'hub-send-web-'))
  const directory = join(root, '.bridge')
  const state = openState(directory, true)
  t.after(() => { state.close(); rmSync(root, { recursive: true, force: true }) })
  const store = channelStore(state, 'web', 'account')
  const config = { plugins: [{ name: 'web', enabled: true, options: { send: true } }],
    routes: [{ name: 'owner', orcaBot: 'bot:owner' }], send: { enabled: true, trigger: 'bots', notifyRoute: 'owner',
      bots: [{ bot: 'bot:fixture', chats: ['oc_target'], actions: ['reply', 'mention-bot'], threadReplyOnly: true,
        onlyMentionBot: 'ou_helper' }] } }
  const save = () => writeFileSync(join(root, 'config.local.json'), JSON.stringify(config))
  save()
  let clock = 1_700_000_000_123
  const now = () => clock
  const credentials = { savedAt: clock, userId: '9', cookies: {}, csrf: 'test', appId: '1' }
  store.set('generation', clock)
  store.set('identity', createHash('sha256').update(credentials.userId).digest('hex'))
  store.set('bindings', { oc_target: { id: '11', ownerId: 'ou_owner', appId: null, at: clock } })
  const chat = { id: '11', type: 2, chatMode: 2, lastMessagePosition: 210 }
  const members = { 7: { id: '7', name: 'helper', type: 'BOT' }, 8: { id: '8', name: 'author', type: 'USER' },
    9: { id: '9', name: 'self', type: 'USER' }, 10: { id: '10', name: 'guest', type: 'USER', openId: 'ou_guest' } }
  const history = [31, 32].map((position) => ({ chatId: '11', id: String(position), position, createTime: clock - position,
    fromId: '8', threadMessageType: 1, atUserIdList: ['7', '10'] }))
  const writes = []
  const recalls = []
  const confirmations = []
  const behavior = { topic: true, mode: 'ok' }
  const lark = {
    auth: () => ({ ownerId: 'ou_owner' }), chatInfo: () => ({ topic: behavior.topic, known: true }),
    chatBots: () => [{ id: 'ou_helper', name: 'helper' }], chatUsers: () => [{ id: 'ou_guest', name: 'guest' }],
    messageMetadata: (id) => {
      const index = id === 'om_one' ? 0 : 1
      return { message_id: id, chat_id: 'oc_target', thread_id: `omt_${index}`, message_position: 31 + index,
        create_time: String(1_700_000_000_123 - 31 - index), sender: { sender_type: 'user' } }
    },
    readDeliveryMessages: ([id]) => [{ message_id: id, content: 'fixture' }],
    readContext: (thread) => [{ message_id: 'om_receipt', sender: { id: 'ou_owner' }, chat_id: 'oc_target',
      thread_id: thread, parent_id: thread === 'omt_0' ? 'om_one' : 'om_two', create_time: String(clock),
      body: { content: JSON.stringify({ text: 'mention' }) }, mentions: [{ id: 'ou_helper', key: 'mention' }] }]
  }
  function service(op, input, cid) {
    if (op === 'chats') return { chats: { 11: chat } }
    if (op === 'byPosition' || op === 'byId') {
      const page = history.filter((item) => input.positions?.includes(item.position) || input.messageIds?.includes(item.id))
      return { messages: Object.fromEntries(page.map((item) => [item.id, item])) }
    }
    if (op === 'members') return { chatters: Object.fromEntries(input.chatterIds.map((id) => [id, members[id]])) }
    if (op === 'recall') { recalls.push(input.id); return {} }
    const prior = state.sends.list(1)[0]
    writes.push({ input, cid, saved: state.sends.get(prior.send_id) })
    if (behavior.mode === 'reject') return { message: { id: '-1' } }
    const message = { id: String(80 + writes.length), chatId: '11', cid, fromId: '9', position: ++chat.lastMessagePosition,
      parentId: input.parentId }
    if (behavior.mode !== 'missing') history.push(message)
    if (['timeout', 'missing'].includes(behavior.mode)) throw new Error('simulated timeout')
    return { message }
  }
  function fetcher(url, request) {
    if (new URL(url).pathname === '/accounts/web/user') return Response.json({ data: { user: { id: '9' } } })
    const { cmd, payload, cid } = codec.decode('Packet', request.body)
    const [op, spec] = Object.entries(schema.commands).find(([, value]) => value.id === cmd)
    const response = service(op, codec.decode(spec.request, payload), cid)
    const body = codec.encode('Packet', { cmd, cid, payload: codec.encode('Result', response) })
    return new Response(body, { headers: { 'content-type': 'application/x-protobuf' } })
  }
  const run = (args) => executeSend(readArgs(args), { root, now, signal: new AbortController().signal,
    orcaClient: () => ({ identify: () => ({ id: '00000000-0000-4000-8000-000000000001', name: 'fixture' }) }),
    larkClient: () => lark, copy: () => true, confirm: (text) => { confirmations.push(text); return true },
    transport: (settings, context) => transports.web({ ...context, options: settings.plugins[0].options,
      enabled: settings.send.enabled, platform: 'win32', secrets: { read: () => credentials }, schema, fetcher }) })
  return { run, config, save, store, members, chat, lark, history, writes, recalls, confirmations, behavior, advance() { clock += 5000 } }
}

test('two topic replies each commit one cid and send exactly one AT element to the designated bot', async (t) => {
  const f = fixture(t)
  for (const [key, parent, id] of [['first', 'om_one', '31'], ['second', 'om_two', '32']]) {
    const result = await f.run(reply(key, parent))
    assert.equal(result.status, 'sent')
    assert.equal(result.message_id, 'om_receipt')
    assert.equal(result.copy_status, 'sent')
    const { input, cid, saved } = f.writes.at(-1)
    assert.equal(saved.status, 'unknown')
    assert.equal(saved.cid, cid)
    assert.equal(input.cid, cid)
    assert.equal(input.chatId, '11')
    assert.equal(input.rootId, id)
    assert.equal(input.parentId, id)
    assert.equal(Object.hasOwn(input, 'isReplyInThread'), false)
    assert.deepEqual(input.atUserIdList, ['7'])
    const rich = input.content.richText
    assert.deepEqual(rich.atIds, ['7'])
    assert.deepEqual(rich.elementIds, ['1'])
    assert.equal(rich.elements.dictionary[1].tag, schema.enums.Tag.AT)
    assert.deepEqual(codec.decode('AtProperty', rich.elements.dictionary[1].property), { userId: '7', content: '@helper' })
    assert.deepEqual(await f.run(reply(key, parent)), result)
    f.advance()
  }
  assert.equal(f.confirmations.length, 0)
  assert.equal(f.writes.length, 2)
  assert.notEqual(f.writes[0].cid, f.writes[1].cid)
})

test('a reply to an existing child preserves the root and sets the flag only for an ordinary group', async (t) => {
  const f = fixture(t)
  f.chat.chatMode = 1
  f.behavior.topic = false
  Object.assign(f.history[0], { threadMessageType: 2, rootId: '22' })
  assert.equal((await f.run(reply('child'))).status, 'sent')
  const { input } = f.writes[0]
  assert.equal(input.isReplyInThread, true)
  assert.equal(input.rootId, '22')
  assert.equal(input.parentId, '31')
})

test('incorrect parent, sender, chat or ambiguous or missing bot mapping prevents a write', async (t) => {
  for (const change of [
    (f) => { f.history[0].createTime++ }, (f) => { f.history[0].chatId = '12' },
    (f) => { f.members[8].type = 'BOT' }, (f) => { f.members[7].type = 'USER' },
    (f) => { f.members[10] = { id: '10', type: 'BOT', name: 'helper' } }, (f) => { f.chat.chatMode = 1 }
  ]) {
    const f = fixture(t)
    change(f)
    assert.equal((await f.run(reply('fail'))).reason, 'mapping')
    assert.equal(f.writes.length, 0)
  }
})

test('a timeout checks recent positions by cid exactly once and never replays the write', async (t) => {
  for (const mode of ['timeout', 'missing']) {
    const f = fixture(t)
    f.behavior.mode = mode
    const result = await f.run(reply(mode))
    assert.equal(result.status, mode === 'timeout' ? 'sent' : 'unknown')
    assert.deepEqual(await f.run(reply(mode)), result)
    assert.equal(f.writes.length, 1)
  }
})

test('a second negative receipt opens the breaker, and recall checks original sender and group', async (t) => {
  const f = fixture(t)
  f.behavior.mode = 'reject'
  assert.equal((await f.run(reply('reject'))).reason, 'rejected')
  f.advance()
  assert.equal((await f.run(reply('again', 'om_two'))).reason, 'rejected')
  assert.equal(f.store.get('breaker').reason, 'rejected')
  for (const valid of [true, false]) {
    const example = fixture(t)
    const row = await example.run(reply('recall'))
    if (!valid) example.history.at(-1).fromId = '8'
    const result = await example.run(['send', 'recall', row.send_id])
    assert.equal(result.recall_status, valid ? 'recalled' : 'failed')
    assert.deepEqual(example.recalls, valid ? ['81'] : [])
  }
})

test('a human AT requires confirmation and a unique matching open ID', async (t) => {
  for (const valid of [true, false]) {
    const f = fixture(t)
    delete f.config.send.bots[0].onlyMentionBot
    f.save()
    if (!valid) delete f.members[10].openId
    const pending = await f.run([...reply('person'), '--mention-user', 'guest', '--text', 'fixture'])
    assert.equal(pending.status, 'pending_confirm')
    assert.equal(f.writes.length, 0)
    const result = await f.run(['send', 'confirm', pending.send_id])
    assert.equal(result.status, valid ? 'sent' : 'failed')
    assert.equal(f.confirmations.length, 1)
    if (valid) {
      assert.deepEqual(f.writes[0].input.atUserIdList, ['7', '10'])
      assert.equal(result.message_id, null)
    } else assert.equal(f.writes.length, 0)
  }
})
