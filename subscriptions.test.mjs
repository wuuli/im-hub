import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { promisify } from 'node:util'
import { createChecker } from './bridge.mjs'
import { doctor } from './doctor.mjs'
import { createSubscriptionOrca, wakeSubscriptions } from './subscription-orca.mjs'
import { MAX_WAKES, RECEIPT_WAIT_MS } from './subscriptions.mjs'
import { openState } from './state.mjs'

const runFile = promisify(execFile)
const botA = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa'
const botB = 'bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb'
const automationId = 'cccccccc-cccc-4ccc-cccc-cccccccccccc'
const sessionId = 'dddddddd-dddd-4ddd-dddd-dddddddddddd'
const runId = 'eeeeeeee-eeee-4eee-eeee-eeeeeeeeeeee'
const epoch = 1796322000000
const chat = { kind: 'chat', target: 'oc_fake', chatId: 'oc_fake' }
const thread = { kind: 'thread', target: 'omt_fake', threadId: 'omt_fake' }
const toSubscription = (scope, types = ['chat_update', 'thread_update', 'mentioned']) => ({
  ...scope, types, expiresAt: epoch + 86_400_000, note: 'test'
})
const event = (id, extra) => ({
  type: 'chat_update', message_id: `om_${id}`, sender_open_id: 'ou_fake',
  chat_id: chat.chatId, time: new Date(epoch + 2000).toISOString(), ...extra
})

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'bridge-subscriptions-'))
  const state = openState(directory, true)
  t.after(() => {
    state.close()
    rmSync(directory, { recursive: true, force: true })
  })
  const store = state.subscriptions
  store.register(botA, 'bot-a', automationId, sessionId, epoch)
  store.register(botB, 'bot-b', automationId, sessionId, epoch)
  return { directory, state, store }
}

test('two bot processes write under the runner lock, renew, remove and expire subscriptions', async (t) => {
  const { directory, store } = fixture(t)
  const entry = new URL('./state.mjs', import.meta.url).href
  const script = `
    import { openState } from ${JSON.stringify(entry)};
    const state = openState(process.argv[1], true, false);
    const store = state.subscriptions;
    const bot = process.argv[2];
    for (let i = 0; i < 12; i++) {
      const target = 'oc_fake' + i;
      store.add(bot, { kind: 'chat', chatId: target, target, types: ['chat_update'],
        expiresAt: ${epoch + 120_000}, note: 'test' }, ${epoch});
    }
    state.close();
  `
  await Promise.all([botA, botB].map((bot) => runFile(process.execPath,
    ['--input-type=module', '-e', script, directory, bot])))
  assert.equal(store.list(epoch).length, 24)
  const [{ id }] = store.list(epoch, botA)
  assert.equal(store.remove(botB, id, epoch), 0)
  assert.equal(store.remove(botA, id, epoch), 1)
  const first = store.add(botA, toSubscription(chat), epoch)
  assert.equal(store.add(botA, { ...toSubscription(chat), note: 'renewed' }, epoch + 200), first)
  assert.equal(store.list(epoch, botA).at(-1).started_at, epoch)
  assert.equal(store.prune(epoch + 120_000).changes, 23)
  assert.equal(store.list(epoch + 120_000).length, 1)
})

test('explicit topic wins over group, older matching subscription wins ties, and unmatched events use legacy routes', (t) => {
  const { state, store } = fixture(t)
  const legacy = () => ['default', 'other']
  state.admit([event('legacy')], undefined, [], legacy, epoch + 2000)
  assert.equal(state.pending('default').length, 1)
  assert.equal(state.pending('other').length, 1)
  store.add(botA, toSubscription(chat, ['chat_update']), epoch)
  store.add(botB, toSubscription(chat), epoch)
  store.add(botB, toSubscription(thread, ['thread_update']), epoch)
  state.admit([
    event('topic', { thread_id: thread.threadId }),
    event('topic', { thread_id: thread.threadId }),
    event('group'),
    event('mention', { type: 'mentioned', chat_id: 'oc_other' }),
    event('scannedOnly', { type: 'mentioned', chat_id: 'oc_other', subscriptionOnly: true })
  ], undefined, [], legacy, epoch + 2000)
  const [item] = store.take(botB, epoch + 4000)
  assert.equal(item.message_id, 'om_topic')
  assert.equal(item.type, 'thread_update')
  assert.equal(item.sender_open_id, 'ou_fake')
  assert.deepEqual(store.take(botB, epoch + 4000), [])
  assert.deepEqual(store.take(botA, epoch + 4000).map(({ message_id }) => message_id), ['om_group'])
  assert.deepEqual(state.pending('default').map(({ event }) => event.message_id), ['om_legacy', 'om_mention'])
  assert.equal(state.has('om_scannedOnly'), false)
})

test('queries arbitrary subscribed topics first, bounds rounds and slows cold automatic topics', async (t) => {
  const { state, store } = fixture(t)
  state.initialize(epoch, { ownerId: 'ou_owner', appId: 'app_fake' })
  state.set('trackedTopics', [{
    chatId: 'oc_cold', threadId: 'omt_cold', rootId: 'om_coldroot', baseline: epoch - 100_000,
    cursor: epoch, lastActivity: epoch - 25 * 3600_000, expiresAt: epoch + 600_000
  }])
  store.add(botB, toSubscription(thread), epoch)
  for (let i = 0; i < 22; i += 1) {
    store.add(botA, toSubscription({ kind: 'chat', target: `oc_fake${i}`, chatId: `oc_fake${i}` }), epoch)
  }
  const queries = []
  const roundRequests = []
  let time = epoch + 4000
  const lark = {
    auth: async () => ({ ownerId: 'ou_owner', appId: 'app_fake', brand: 'feishu' }),
    search: async (type, { onRequest }) => {
      for (let i = 0; i < 6; i += 1) onRequest()
      queries.push(type)
      return { messages: [], nextPage: null }
    },
    list: async ({ threadId, chatId, onRequest }) => {
      onRequest()
      queries.push(threadId ?? chatId)
      return { messages: threadId === thread.threadId ? [{
        chat_id: 'oc_new', message_id: 'om_reply', sender: { sender_type: 'user', id: 'ou_fake' },
        create_time: String(epoch + 1000)
      }] : [], nextPage: null }
    }
  }
  const checker = createChecker({ lark, state, signal: new AbortController().signal, post: () => assert.fail(),
    log: (line) => {
      const match = /本轮飞书请求 (\d+) 次/.exec(line)
      if (match) roundRequests.push(Number(match[1]))
    }, now: () => time, pageLimit: 3, backgroundDelivery: true })
  await checker.poll()
  await checker.poll()
  time += 1000
  await checker.poll()
  assert.match(queries[0], /^oc_fake/)
  assert.ok(queries.includes(thread.threadId))
  assert.equal(queries.includes('omt_cold'), false)
  assert.deepEqual(roundRequests, [20, 8, 20])
  assert.equal(store.take(botB, time)[0].message_id, 'om_reply')
})

function fakeOrca(directory) {
  const entry = join(directory, 'fake-orca.cjs')
  const modePath = join(directory, 'mode')
  const callsPath = join(directory, 'calls')
  writeFileSync(entry, `
    const fs = require('node:fs');
    const args = process.argv.slice(2);
    if (Object.keys(process.env).some(key => /^ORCA_/i.test(key))) process.exit(12);
    const mode = fs.readFileSync(${JSON.stringify(modePath)}, 'utf8');
    if (args[1] === 'runs') {
      const runs = [{ id: '${runId}', status: 'failed',
        error: 'bot-a has no chat chat:${sessionId} that takes mail' }];
      console.log(JSON.stringify({ ok: true, result: { runs: mode === 'closed' ? runs : [] } }));
    } else {
      fs.appendFileSync(${JSON.stringify(callsPath)}, args.slice(0, 3).join(' ') + '\\n');
      if (mode === 'failure') process.exit(2);
      console.log(JSON.stringify({ ok: true, result: { run: { id: '${runId}' } } }));
    }
  `)
  const signal = new AbortController().signal
  return {
    orca: createSubscriptionOrca({ entry, signal, invoke: (file, args, options) =>
      runFile(process.execPath, [file, ...args], options) }),
    mode(value) { writeFileSync(modePath, value) },
    calls: () => existsSync(callsPath) ? readFileSync(callsPath, 'utf8').trim().split('\n') : []
  }
}

test('registration checks ownership and a valid fixed chat from the Orca CLI result', async (t) => {
  const { directory } = fixture(t)
  const entry = join(directory, 'fake-register.cjs')
  writeFileSync(entry, `
    const [group, command, argument] = process.argv.slice(2);
    const bot = { botId: '${botA}', runsIn: 'chat', chat: { sessionId: '${sessionId}' } };
    if (argument !== '${automationId}') bot.chat = undefined;
    const result = group !== 'bot' ? { automation: { id: argument, bot } } : command === 'chats' ?
      { bot: 'bot-a', chats: [{ id: '${sessionId}', closed: false }] } : { bots: [{ id: '${botA}', name: 'bot-a' }] };
    console.log(JSON.stringify({ ok: true, result }));
  `)
  const orca = createSubscriptionOrca({ entry, signal: new AbortController().signal,
    invoke: (file, args, options) => runFile(process.execPath, [file, ...args], options) })
  const bot = await orca.identify()
  assert.equal(bot.id, botA)
  assert.equal(await orca.checkRegistration(bot, automationId), sessionId)
  await assert.rejects(orca.checkRegistration({ ...bot, id: botB }, automationId), /必须存在且属于/)
  await assert.rejects(orca.checkRegistration(bot, runId), /指定该 bot 的一个可用固定会话/)
})

test('failed command backs off, one accepted wake covers new events until atomic pickup', async (t) => {
  const { directory, state, store } = fixture(t)
  const fake = fakeOrca(directory)
  store.add(botA, toSubscription(chat), epoch)
  let time = epoch + 4000
  const run = () => wakeSubscriptions(store, fake.orca, () => time)
  state.admit([event('first')], undefined, [], () => [], time - 1500)
  fake.mode('failure')
  await run()
  assert.equal(store.problems()[0].problem, 'failed')
  assert.deepEqual(fake.calls(), [`automations run ${automationId}`])
  fake.mode('ok')
  await run()
  assert.equal(fake.calls().length, 1)
  time += 15_000
  await run()
  assert.equal(fake.calls().length, 2)
  assert.deepEqual(store.problems(), [])
  state.admit([event('second')], undefined, [], () => [], time)
  time += 20_000
  await run()
  assert.equal(fake.calls().length, 2)
  assert.deepEqual(store.take(botA, time).map(({ message_id }) => message_id), ['om_first', 'om_second'])
  state.admit([event('first')], undefined, [], () => [], time)
  assert.deepEqual(store.take(botA, time), [])
})

test('accepted runs report closed sessions and unclaimed events stop waking after three runs', async (t) => {
  const { directory, state, store } = fixture(t)
  const fake = fakeOrca(directory)
  store.add(botA, toSubscription(chat), epoch)
  let time = epoch + 4000
  const run = () => wakeSubscriptions(store, fake.orca, () => time)
  state.admit([event('closed')], undefined, [], () => [], time - 1500)
  fake.mode('closed')
  await run()
  time += 15_000
  await run()
  assert.equal(store.problems()[0].problem, 'closed_chat')
  const diagnostics = await doctor({ root: directory, signal: new AbortController().signal,
    platform: 'linux', resolveEntry: () => undefined, makeLark: () => { throw new Error('fixture') },
    readLastRound: () => null, readUnexpectedErrors: () => 0,
    readSubscriptions: () => ({ subscriptions: store.list(time), problems: store.problems() }) })
  assert.match(diagnostics.checks.find(({ id }) => id === 'subscription_wake').next, /固定会话已关闭/)
  assert.equal(store.take(botA, time)[0].message_id, 'om_closed')
  state.admit([event('unclaimed')], undefined, [], () => [], time - 1500)
  fake.mode('ok')
  for (let i = 0; i <= MAX_WAKES; i += 1) {
    await run()
    time += RECEIPT_WAIT_MS
  }
  assert.equal(store.problems()[0].problem, 'unclaimed')
  time += RECEIPT_WAIT_MS
  await run()
  assert.equal(fake.calls().length, 1 + MAX_WAKES)
  assert.equal(store.take(botA, time)[0].message_id, 'om_unclaimed')
})

test('inbox registration reports an upstream lookup error separately from an ownership mismatch', async () => {
  const orca = createSubscriptionOrca({ signal: new AbortController().signal, invoke: async () => {
    throw Object.assign(new Error('private arguments'), { code: 1, stdout: JSON.stringify({
      ok: false, error: { code: 'runtime_access_denied', message: 'private message' } }) })
  } })
  await assert.rejects(orca.checkRegistration({ id: botA }, automationId), (error) =>
    /runtime_access_denied/.test(error.message) && !/private|属于/.test(error.message))
})
