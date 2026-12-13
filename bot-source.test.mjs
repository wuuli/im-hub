import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { createChecker } from './bridge.mjs'
import { configure } from './config.mjs'
import { doctor } from './doctor.mjs'
import { createLark, LarkError } from './lark.mjs'
import { botMessage, createBotSource } from './sources/lark-bot/index.mjs'
import { openState } from './state.mjs'
import { orcaSendWaker } from './wakers/orca-send/index.mjs'

const config = { id: 'feishu', type: 'lark-bot', profile: 'fixture' }
const auth = { ownerId: 'ou_fakeBot', profile: config.profile, type: config.type }
const route = { name: 'fixture', orcaBot: 'bot:fixture', types: ['bot_mentioned', 'bot_direct_message'] }
const mention = {
  type: 'im.message.receive_v1', message_id: 'om_fakeMention', event_id: 'first',
  chat_type: 'group', chat_id: 'oc_fakeGroup', sender_id: 'ou_fakeSender', sender_type: 'user',
  create_time: '1700000000123', mentions: [{ id: 'ou_other' }, { id: auth.ownerId }],
  content: 'private fixture body', thread_id: 'omt_fakeThread', root_id: 'om_fakeRoot'
}
const direct = { ...mention, chat_type: 'p2p', chat_id: 'oc_fakeDm', message_id: 'om_fakeDirect', mentions: [] }

function fixture(context) {
  const root = mkdtempSync(join(tmpdir(), 'message-hub-bot-'))
  context.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

test('bot source requires an explicit profile and isolates routing from inherited defaults', () => {
  const options = configure({ sources: [config], routes: [route] }, 'invalid inherited address')
  assert.equal(options.routes.length, 1)
  assert.equal(options.routes[0].error, undefined)
  assert.equal(options.profile, config.profile)
  for (const fields of [{ profile: undefined }, { profile: ' ' }, { allowedChats: ['bad'] },
    { includeDirect: 1 }, { allowedChat: [] }]) {
    assert.throws(() => configure({ sources: [{ ...config, ...fields }] }))
  }
  assert.throws(() => configure({ sources: [config], watchChats: [mention.chat_id] }))
})

test('group messages require an exact mention, DMs use their chat, and test mode can exclude DMs', () => {
  const options = { allowedChats: [mention.chat_id] }
  const message = botMessage(mention, auth, options)
  assert.equal(message.kind, 'bot_mentioned')
  assert.deepEqual(message.conversation, { kind: 'thread', id: mention.thread_id, parent: mention.chat_id })
  assert.doesNotMatch(JSON.stringify(message), /private fixture|content|mentions/)
  for (const fields of [{ mentions: undefined }, { mentions: [] }, { mentions: [{ id: 'ou_other', name: auth.ownerId }] },
    { sender_id: auth.ownerId }, { sender_type: 'bot' }, { chat_id: 'oc_outside' }, { chat_type: 'unknown' },
    { message_id: 'bad' }, { type: 'other' }, { create_time: '' }]) {
    assert.equal(botMessage({ ...mention, ...fields }, auth, options), undefined)
  }
  assert.equal(botMessage(mention, auth, { allowedChats: [] }), undefined)
  assert.equal(botMessage(direct, auth, options).kind, 'bot_direct_message')
  assert.deepEqual(botMessage(direct, auth, options).conversation, { kind: 'dm', id: direct.chat_id, parent: null })
  assert.equal(botMessage(direct, auth, { ...options, includeDirect: false }), undefined)
  assert.equal(botMessage({ ...direct, sender_id: auth.ownerId }, auth, options), undefined)
})

test('stream reconnects, deduplicates across restarts and delivers through Orca as the same bot', async (context) => {
  const root = fixture(context)
  const entry = join(root, 'fixture.mjs')
  const controller = new AbortController()
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)])
  const logs = []
  const log = (line) => logs.push(line)
  const reads = []
  const lark = createLark({ entry, profile: config.profile, signal, bot: true, invoke: async (file, args) => {
    assert.deepEqual(args.slice(0, 2), ['--profile', config.profile])
    assert.equal(args[args.indexOf('--as') + 1], 'bot')
    const reply = { ok: true, identity: 'bot' }
    if (args[2] === 'api') {
      assert.deepEqual(args.slice(3, 5), ['GET', '/open-apis/bot/v3/info'])
      reply.open_id = auth.ownerId
    } else {
      assert.equal(args[3], '+messages-mget')
      const id = args[args.indexOf('--message-ids') + 1]
      reads.push(id)
      reply.data = { items: [{ message_id: id, content: 'fixture quote' }] }
    }
    return { code: 0, stdout: JSON.stringify(reply) }
  } })
  writeFileSync(entry, `
    import assert from 'node:assert/strict'
    import { existsSync, writeFileSync } from 'node:fs'
    assert.deepEqual(process.argv.slice(2, 9), ['--profile', 'fixture', 'event', 'consume', 'im.message.receive_v1', '--as', 'bot'])
    assert.equal(process.argv[9], '--jq')
    assert.doesNotMatch(process.argv[10], /content/)
    const first = !existsSync(import.meta.filename + '.seen')
    writeFileSync(import.meta.filename + '.seen', '1')
    console.error('private diagnostic')
    console.error('[event] ready event_key=im.message.receive_v1')
    console.log('invalid private line')
    const mention = ${JSON.stringify(mention)}
    console.log(JSON.stringify({ ...mention, event_id: first ? 'first' : 'retry' }))
    if (first) process.exitCode = 4
    else {
      console.log(JSON.stringify(${JSON.stringify(direct)}))
      process.stdin.resume()
    }
  `)
  const options = configure({ sources: [config], routes: [route], batchQuietSeconds: 0 })
  const delays = []
  const session = '11111111-2222-3333-4444-555555555555'
  const requestId = '11111111-2222-4333-8444-888888888888'
  const deliverySignal = new AbortController().signal
  const waker = orcaSendWaker({ signal: deliverySignal, timeout: 4000, target: options.routes[0].orca,
    readMessages: lark.readDeliveryMessages, invoke: async (file, args) => {
      if (args[0] === 'bot') return { stdout: JSON.stringify({ ok: true, result: { chats: [{ id: session, home: true }] } }) }
      assert.ok(args.some((arg) => arg.includes('> fixture quote')))
      const receipt = { orcaSessionId: session, requestId, delivery: 'admitted_queued' }
      return { stdout: JSON.stringify({ ok: true, result: { status: 'accepted', receipt } }) }
    } })
  const state = openState(root, true)
  try {
    const source = createBotSource({ entry, config, lark, state, signal, log, pause: async (delay) => {
      assert.equal(state.get('botConnection').status, 'retrying')
      assert.equal(state.counts(route.name).queued, 1)
      delays.push(delay)
      assert.equal(delays.length, 1)
    } })
    await source.init()
    const checker = createChecker({ state, source, routes: [{ ...options.routes[0], waker }], batch: options.batch, signal, log })
    checker.start()
    const monitor = setInterval(() => {
      if (state.has(direct.message_id)) controller.abort()
    }, 10)
    try { await checker.listen() } finally { clearInterval(monitor) }
    assert.deepEqual(delays, [1000])
    assert.equal(state.get('botConnection').status, 'stopped')
    assert.equal(state.counts(route.name).queued, 2)
    assert.doesNotMatch(JSON.stringify([...logs, ...state.pending(route.name)]), /private/)
  } finally { state.close() }
  const reopened = openState(root, true)
  try {
    reopened.admit([botMessage(mention, auth, config)], undefined, [], () => [route.name])
    const checker = createChecker({ state: reopened, source: {}, routes: [{ ...options.routes[0], waker }],
      batch: options.batch, signal: deliverySignal, log })
    assert.equal(await checker.flush(), 0)
    assert.deepEqual(reads.sort(), [direct.message_id, mention.message_id])
    assert.equal(reopened.counts(route.name).delivered, 2)
    assert.equal(reopened.orcaReceipt(route.name, direct.message_id).requestId, requestId)
  } finally { reopened.close() }
})

test('a user store or a changed bot identity prevents the consumer from starting', async () => {
  for (const saved of [{ ownerId: 'ou_user' }, { ...auth, profile: 'other' }, { ...auth, ownerId: 'ou_changed' }]) {
    const source = createBotSource({ config, signal: new AbortController().signal,
      state: new Map([['identity', saved]]), lark: { botIdentity: async () => auth } })
    await assert.rejects(source.init(), { outcome: 'identity' })
  }
})

test('an exit before readiness drops stdout and backs off without exposing diagnostics', async (context) => {
  const entry = join(fixture(context), 'fake-bus.mjs')
  writeFileSync(entry, `
    console.error('private diagnostic')
    console.log(JSON.stringify(${JSON.stringify(mention)}))
    process.exitCode = 2
  `)
  const state = new Map()
  const logs = []
  const delays = []
  const controller = new AbortController()
  const source = createBotSource({ entry, config, state, signal: controller.signal,
    lark: { botIdentity: async () => auth }, log: (line) => logs.push(line),
    pause: async (delay) => {
      delays.push(delay)
      if (delays.length === 3) controller.abort()
    } })
  await source.init()
  await assert.rejects(source.listen(() => assert.fail('not ready')), { name: 'AbortError' })
  assert.deepEqual(delays, [1000, 2000, 4000])
  assert.equal(state.get('botConnection').status, 'stopped')
  assert.doesNotMatch(logs.join(' '), /private/)
})

test('doctor reads consumer state without user login, polling or opening a stream', async (context) => {
  const root = fixture(context)
  writeFileSync(join(root, 'config.local.json'), JSON.stringify({ sources: [config], routes: [route] }))
  const ready = { status: 'ready', profile: config.profile, at: 100_000 }
  for (const [record, expected] of [[ready, 'ready'], [{ ...ready, status: 'retrying' }, 'retrying'],
    [{ ...ready, at: 0 }, 'stale'], [{ ...ready, profile: 'other' }, 'missing'], [null, 'missing']]) {
    const result = await doctor({ root, signal: new AbortController().signal, platform: 'linux',
      now: () => 100_000, resolveEntry: () => 'fixture', makeLark: () => ({}),
      readBotConnection: () => record, readUnexpectedErrors: () => 0, makeOrcaWaker: () => ({ check: () => undefined }) })
    assert.equal(result.checks.find(({ id }) => id === 'bot_connection').status, expected)
    assert.equal(result.ok, expected === 'ready')
    assert.ok(!result.checks.some(({ id }) => ['lark_auth', 'lark_scopes', 'last_round'].includes(id)))
  }
})

test('only the daemon starts the fixture listener and stores allowed metadata in its own home', async (context) => {
  const root = fixture(context)
  const entry = join(root, 'fixture.mjs')
  const directory = join(root, '.bridge')
  const env = { ...process.env, MESSAGE_HUB_HOME: root }
  writeFileSync(join(root, 'config.local.json'), JSON.stringify({
    sources: [{ ...config, allowedChats: [mention.chat_id], includeDirect: false }],
    routes: [route], larkCliEntry: entry, orcaCliEntry: join(root, 'unused')
  }))
  writeFileSync(entry, `
    import assert from 'node:assert/strict'
    import { writeFileSync } from 'node:fs'
    const args = process.argv.slice(2)
    assert.deepEqual(args.slice(0, 2), ['--profile', 'fixture'])
    assert.equal(args[args.indexOf('--as') + 1], 'bot')
    if (args[2] === 'api') console.log(JSON.stringify({ ok: true, identity: 'bot', open_id: 'ou_fakeBot' }))
    else {
      assert.equal(args[2], 'event')
      console.error('[event] ready event_key=im.message.receive_v1')
      console.log(JSON.stringify(${JSON.stringify(direct)}))
      console.log(JSON.stringify(${JSON.stringify(mention)}))
      writeFileSync(import.meta.filename + '.sent', '1')
      process.stdin.resume()
    }
  `)
  const preview = spawnSync(process.execPath, ['cli.mjs', '--once', '--dry-run'], { env, timeout: 5000, encoding: 'utf8' })
  assert.equal(preview.status, 1)
  assert.match(preview.stderr, /无法单次轮询/)
  assert.equal(openState(directory), null)
  const child = spawn(process.execPath, ['daemon.mjs', '--scheduled', '--task-name', 'FixtureListener'],
    { env, stdio: 'ignore', windowsHide: true })
  const closed = once(child, 'close')
  try {
    const deadline = Date.now() + 10_000
    while (Date.now() < deadline && child.exitCode === null) {
      await sleep(100)
      if (!existsSync(entry + '.sent')) continue
      const state = openState(directory)
      try {
        if (state?.has(mention.message_id)) {
          assert.equal(state.get('botConnection').status, 'ready')
          assert.equal(state.has(direct.message_id), false)
          assert.equal(state.counts(route.name).queued, 1)
          return
        }
      } finally { state?.close() }
    }
    assert.fail('fixture stream did not queue the allowed mention')
  } finally {
    child.kill()
    await closed
  }
})

test('the receipt reaction is off by default, defaults to OnIt and accepts an emoji type', () => {
  const source = (fields) => configure({ sources: [{ ...config, ...fields }], routes: [route] }).botSource.ackReaction
  assert.equal(source({}), undefined)
  assert.equal(source({ ackReaction: false }), undefined)
  assert.equal(source({ ackReaction: true }), 'OnIt')
  assert.equal(source({ ackReaction: 'Typing' }), 'Typing')
  for (const ackReaction of [1, '', 'On It', 'x'.repeat(65), {}]) {
    assert.throws(() => configure({ sources: [{ ...config, ackReaction }] }), /ackReaction/)
  }
})

test('the reaction is added as the bot and only confirmed when Feishu echoes the emoji', async () => {
  const signal = new AbortController().signal
  const calls = []
  let reply = { ok: true, identity: 'bot', data: { emoji_type: 'OnIt' } }
  const lark = createLark({ entry: 'fixture', profile: config.profile, signal, bot: true, invoke: async (file, args) => {
    calls.push(args)
    return { code: 0, stdout: JSON.stringify(reply) }
  } })
  await lark.addReaction(mention.message_id, 'OnIt', signal)
  const args = calls[0]
  assert.deepEqual(args.slice(0, 5), ['--profile', config.profile, 'im', 'reactions', 'create'])
  assert.equal(args[args.indexOf('--as') + 1], 'bot')
  assert.deepEqual(JSON.parse(args[args.indexOf('--params') + 1]), { message_id: mention.message_id })
  assert.deepEqual(JSON.parse(args[args.indexOf('--data') + 1]), { reaction_type: { emoji_type: 'OnIt' } })
  for (const bad of [{ ...reply, identity: 'user' }, { ...reply, data: { emoji_type: 'SMILE' } }, { ok: true, identity: 'bot' }]) {
    reply = bad
    await assert.rejects(lark.addReaction(mention.message_id, 'OnIt', signal), { kind: 'invalid' })
  }
  await assert.rejects(lark.addReaction('bad', 'OnIt', signal), { kind: 'invalid' })
  assert.equal(calls.length, 4)
})

const topicReply = { ...mention, message_id: 'om_fakeTopicReply', mentions: [] }
const ackRoute = { ...route, types: ['bot_mentioned', 'bot_direct_message', 'bot_topic_reply'] }

// Streams fixture events through a source and a real store until `last` is queued and reactions settle.
async function streamOnce(root, name, events, last, { fields, state, react }) {
  const entry = join(root, `${name}.mjs`)
  writeFileSync(entry, `
    console.error('[event] ready event_key=im.message.receive_v1')
    for (const event of ${JSON.stringify(events)}) console.log(JSON.stringify(event))
    process.stdin.resume()
  `)
  const options = configure({ sources: [{ ...config, followTopics: true, ...fields }], routes: [ackRoute] })
  const controller = new AbortController()
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)])
  const logs = []
  const pending = []
  const lark = { botIdentity: async () => auth, addReaction: (...args) => {
    const call = react(...args)
    pending.push(call)
    return call
  } }
  const source = createBotSource({ entry, config: options.botSource, lark, state, signal, log: (line) => logs.push(line),
    pause: async () => assert.fail('the fixture stream should stay open') })
  await source.init()
  const checker = createChecker({ state, source, routes: options.routes, signal, log: (line) => logs.push(line) })
  checker.start()
  const monitor = setInterval(async () => {
    if (!state.has(last)) return
    clearInterval(monitor)
    await Promise.allSettled(pending)
    await sleep(0)
    controller.abort()
  }, 10)
  try { await checker.listen() } finally { clearInterval(monitor) }
  assert.ok(state.has(last), 'fixture stream did not queue the last message')
  return logs
}

test('mentions and DMs get one reaction after admission, topic replies and duplicates get none', async (context) => {
  const root = fixture(context)
  const state = openState(root, true)
  try {
    const reactions = []
    const react = async (id, emoji) => { reactions.push([id, emoji]) }
    await streamOnce(root, 'first', [mention, { ...mention, event_id: 'redelivered' }, direct, topicReply], topicReply.message_id,
      { fields: { ackReaction: true }, state, react })
    assert.deepEqual(reactions, [[mention.message_id, 'OnIt'], [direct.message_id, 'OnIt']])
    assert.equal(state.counts(route.name).queued, 3)

    const later = { ...direct, message_id: 'om_fakeLater' }
    await streamOnce(root, 'restart', [mention, direct, later], later.message_id,
      { fields: { ackReaction: 'Typing' }, state, react })
    assert.deepEqual(reactions.slice(2), [[later.message_id, 'Typing']])
  } finally { state.close() }
})

test('a failed reaction logs one line without content and still queues the message', async (context) => {
  const root = fixture(context)
  const state = openState(root, true)
  try {
    let attempts = 0
    const react = async () => {
      attempts += 1
      throw new LarkError('private upstream detail', 'permissions')
    }
    const logs = await streamOnce(root, 'failure', [mention], mention.message_id, { fields: { ackReaction: true }, state, react })
    assert.equal(attempts, 1)
    assert.equal(state.counts(route.name).queued, 1)
    const failures = logs.filter((line) => line.includes('收到表情'))
    assert.deepEqual(failures, [`未能给 bot_mentioned ${mention.message_id} 添加收到表情（机器人缺少表情权限），不影响投递。`])
    assert.doesNotMatch(logs.join('\n'), /private/)
  } finally { state.close() }
})

test('without ackReaction the source never writes to Feishu', async (context) => {
  const root = fixture(context)
  const state = openState(root, true)
  try {
    await streamOnce(root, 'disabled', [mention, direct], direct.message_id,
      { fields: {}, state, react: async () => assert.fail('reaction added while disabled') })
    assert.equal(state.counts(route.name).queued, 2)
  } finally { state.close() }
})
