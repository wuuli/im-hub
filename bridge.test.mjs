import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { createChecker, createWebhook, toEvent } from './bridge.mjs'
import { createLark, interpretAuth, LarkError } from './lark.mjs'
import { HOUR_MS, openState, StateError } from './state.mjs'
import { TOPIC_LIFETIME_MS } from './watch.mjs'

const initial = Date.parse('2025-01-01T08:00:00Z')
const owner = { ownerId: 'ou_testOwner', appId: 'cli_TestBridge', brand: 'feishu' }
const signal = new AbortController().signal

function message(id, time, fields = {}) {
  return {
    message_id: `om_test${id}`,
    chat_id: 'oc_testChat',
    sender: { id: 'ou_testSender', sender_type: 'user', name: 'Example Sender' },
    create_time: String(time),
    mentions: [{ id: owner.ownerId }],
    content: 'Private message text',
    ...fields
  }
}

function harness(context, seed) {
  let time = initial
  const directory = mkdtempSync(join(tmpdir(), 'lark-orca-bridge-test-'))
  seed?.(directory)
  let state = openState(directory, true)
  context.after(() => {
    state?.close()
    rmSync(directory, { recursive: true, force: true })
  })
  const searched = []
  const listed = []
  const posts = []
  const logs = []
  const delays = []
  const input = { mentioned: [], direct_message: [] }
  const lists = new Map()
  const lark = {
    auth: async () => owner,
    search: async (type, window) => {
      window.onRequest()
      searched.push({ type, start: window.start, end: window.end })
      return { messages: input[type], nextPage: null }
    },
    list: async ({ chatId, threadId, start, end, pageToken, onRequest }) => {
      onRequest()
      listed.push({ chatId, threadId, start, end, pageToken })
      return { messages: lists.get(threadId ?? chatId) ?? [], nextPage: null }
    }
  }
  const post = async (payload) => {
    posts.push(payload)
    return { ok: true }
  }
  const makeChecker = (options = {}) => createChecker({
    state, lark, post, signal, now: () => time, log: (line) => logs.push(line),
    pause: async (delay) => { delays.push(delay) }, ...options
  })
  return {
    get state() { return state },
    directory, searched, listed, lists, posts, logs, input, lark, post, makeChecker, delays,
    advance: (ms = 60_000) => { time += ms },
    restart(options = {}) {
      state.close()
      state = openState(directory, true)
      const checker = makeChecker(options)
      checker.start()
      return checker
    }
  }
}

function captureRoute(name, filters) {
  const posts = []
  return {
    name, ...filters, posts,
    async post(payload) {
      posts.push(payload)
      return { ok: true }
    }
  }
}

test('fans out one search and its watched updates to every matching route', async (context) => {
  const fake = harness(context)
  const routes = [captureRoute('one'), captureRoute('two')]
  const checker = fake.makeChecker({ routes, watchChats: ['oc_testChat'] })
  await checker.poll()
  fake.advance()
  fake.input.mentioned = [message('mention', initial + 1000)]
  fake.lists.set('oc_testChat', [message('update', initial + 2000, { mentions: [] })])
  await checker.poll()
  assert.deepEqual(routes[0].posts, routes[1].posts)
  assert.deepEqual(routes[0].posts.map(({ type }) => type), ['mentioned', 'chat_update'])
  assert.equal(fake.searched.length, 2)
  assert.equal(fake.listed.length, 1)
  assert.equal(fake.state.get('trackedTopics').length, 1)
  for (const { name } of routes) {
    assert.equal(fake.state.counts(name).delivered, 2)
    assert.equal(fake.state.get(`lastDelivery:${name}`), new Date(initial + 60_000).toISOString())
  }
})

test('filters by both event type and chat and logs unmatched events once across overlap', async (context) => {
  const fake = harness(context)
  const mentions = captureRoute('mentions', { types: ['mentioned'], chats: ['oc_testChat'] })
  const privateMessages = captureRoute('private', { types: ['direct_message'] })
  const checker = fake.makeChecker({ routes: [mentions, privateMessages], watchChats: ['oc_testChat'] })
  await checker.poll()
  fake.advance()
  const time = initial + 1000
  fake.input.mentioned = [message('wanted', time), message('wrongChat', time, { chat_id: 'oc_testOther' })]
  fake.input.direct_message = [message('direct', time, { chat_id: 'oc_testOther', mentions: [] })]
  fake.lists.set('oc_testChat', [message('wrongType', time, { mentions: [] })])
  await checker.poll()
  fake.advance()
  await checker.poll()
  assert.deepEqual(mentions.posts.map(({ message_id }) => message_id), ['om_testwanted'])
  assert.deepEqual(privateMessages.posts.map(({ message_id }) => message_id), ['om_testdirect'])
  assert.deepEqual(fake.logs.filter((line) => line.includes('没有匹配的路由')), [
    'mentioned om_testwrongChat 没有匹配的路由。',
    'chat_update om_testwrongType 没有匹配的路由。'
  ])
})

test('charges and aggregates hourly overflow separately for each route', async (context) => {
  const fake = harness(context)
  const busy = captureRoute('busy')
  const quiet = captureRoute('quiet')
  const checker = fake.makeChecker({ routes: [busy, quiet] })
  await checker.poll()
  fake.advance()
  for (let attempt = 0; attempt < 148; attempt += 1) {
    fake.state.beginAttempt(initial + 60_000, [], 150, false, busy.name)
  }
  fake.input.mentioned = Array.from({ length: 3 }, (_, index) => message(`burst${index}`, initial + 1000))
  await checker.poll()
  assert.deepEqual(busy.posts.map(({ type }) => type), ['mentioned', 'overflow'])
  assert.deepEqual(busy.posts[1].messages.map(({ message_id }) => message_id), ['om_testburst1', 'om_testburst2'])
  assert.deepEqual(quiet.posts.map(({ type }) => type), ['mentioned', 'mentioned', 'mentioned'])
  assert.equal(fake.state.attempts(initial + 60_000, busy.name), 150)
  assert.equal(fake.state.attempts(initial + 60_000, quiet.name), 3)

  fake.advance()
  fake.input.mentioned = [message('later', initial + 70_000)]
  await checker.poll()
  assert.equal(fake.state.counts(busy.name).deferred, 1)
  assert.equal(fake.state.counts(quiet.name).deferred, 0)
  assert.equal(quiet.posts.at(-1).message_id, 'om_testlater')
  fake.advance(HOUR_MS)
  await checker.poll()
  assert.equal(busy.posts.at(-1).messages[0].message_id, 'om_testlater')
  assert.equal(fake.state.counts(busy.name).deferred, 0)
  assert.equal(quiet.posts.length, 4)
})

test('routes that exclude overflow defer excess messages and send them individually later', async (context) => {
  const fake = harness(context)
  const route = captureRoute('mentions', { types: ['mentioned'] })
  const checker = fake.makeChecker({ routes: [route] })
  await checker.poll()
  fake.advance()
  for (let attempt = 0; attempt < 149; attempt += 1) {
    fake.state.beginAttempt(initial + 60_000, [], 150, false, route.name)
  }
  fake.input.mentioned = ['first', 'second'].map((id) => message(id, initial + 1000))
  await checker.poll()
  assert.equal(fake.state.counts(route.name).deferred, 1)
  assert.equal(route.posts.length, 1)
  fake.advance(HOUR_MS)
  await checker.poll()
  assert.deepEqual(route.posts.map(({ type, message_id }) => [type, message_id]), [
    ['mentioned', 'om_testfirst'], ['mentioned', 'om_testsecond']
  ])
})

test('an unsuccessful route leaves only its own delivery uncertain across restart', async (context) => {
  const fake = harness(context)
  const working = captureRoute('working')
  const attempts = []
  const broken = { name: 'broken', async post(payload) {
    assert.equal(fake.state.counts('broken').processing, 1)
    attempts.push(payload)
    return { ok: false, retry: true, reason: 'HTTP 503' }
  } }
  const options = { routes: [broken, working] }
  const checker = fake.makeChecker(options)
  await checker.poll()
  fake.advance()
  fake.input.mentioned = [message('once', initial + 1000)]
  assert.equal((await checker.poll()).failures, 1)
  assert.equal(attempts.length, 3)
  assert.equal(working.posts.length, 1)
  assert.equal(fake.state.counts(working.name).delivered, 1)
  assert.equal(fake.state.get('lastDelivery:broken'), null)

  fake.advance()
  await fake.restart(options).poll()
  assert.equal(attempts.length, 3)
  assert.equal(working.posts.length, 1)
  assert.equal(fake.state.counts('broken').unconfirmed, 1)
  assert.equal(fake.state.counts(working.name).delivered, 1)
})

test('sends each matching route one login expiry notice, regardless of its chat filter', async (context) => {
  const fake = harness(context)
  const all = captureRoute('all')
  const expiry = captureRoute('expiry', { types: ['login_expired'], chats: ['oc_testOther'] })
  const mentions = captureRoute('mentions', { types: ['mentioned'] })
  const options = { routes: [all, expiry, mentions], watchLogin: true }
  const checker = fake.makeChecker(options)
  await checker.poll()
  fake.advance()
  fake.lark.auth = async () => { throw new LarkError('飞书用户登录失效', 'auth') }
  await checker.poll()
  fake.advance()
  await fake.restart(options).poll()
  assert.deepEqual(all.posts, [{ type: 'login_expired', time: new Date(initial + 60_000).toISOString() }])
  assert.deepEqual(expiry.posts, all.posts)
  assert.deepEqual(mentions.posts, [])
  assert.equal(fake.searched.length, 0)
  assert.equal(fake.state.counts(all.name).delivered, 1)
  assert.equal(fake.state.attempts(initial + 120_000, expiry.name), 1)
})

test('migrates legacy default deliveries and quota without replaying settled or interrupted events', async (context) => {
  const fixtureTime = initial + 1000
  const oldMessages = ['sent', 'uncertain', 'interrupted', 'pending'].map((id) => message(id, fixtureTime))
  const fake = harness(context, (directory) => {
    const db = new DatabaseSync(join(directory, 'state.sqlite'))
    db.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE messages (
        message_id TEXT PRIMARY KEY, status TEXT NOT NULL, payload TEXT NOT NULL, update_key TEXT
      );
      CREATE TABLE attempts (at_ms INTEGER NOT NULL);
    `)
    const set = db.prepare('INSERT INTO meta VALUES (?, ?)')
    set.run('baseline', JSON.stringify(initial))
    set.run('cursor', JSON.stringify(initial + 30_000))
    set.run('loginExpiry', JSON.stringify({ time: new Date(initial).toISOString(), attempted: true }))
    const statuses = ['delivered', 'unconfirmed', 'processing', 'queued']
    const insert = db.prepare('INSERT INTO messages VALUES (?, ?, ?, NULL)')
    for (const [index, input] of oldMessages.entries()) {
      const event = toEvent(input, 'mentioned', owner, { start: initial, end: initial + 60_000, baseline: initial })
      insert.run(event.message_id, statuses[index], JSON.stringify(event))
    }
    db.prepare('INSERT INTO attempts VALUES (?)').run(initial + 30_000)
    db.close()
    const reader = openState(directory)
    try {
      assert.equal(reader.counts().delivered, 1)
      assert.equal(reader.counts('other').delivered, 0)
    } finally {
      reader.close()
    }
  })
  const defaultRoute = captureRoute('default')
  const other = captureRoute('other')
  const checker = fake.restart({ routes: [defaultRoute, other], watchLogin: true })
  assert.deepEqual(fake.state.counts(), { queued: 1, deferred: 0, processing: 0, delivered: 1, unconfirmed: 2 })
  assert.equal(fake.state.attempts(initial + 60_000, 'default'), 1)
  assert.equal(fake.state.attempts(initial + 60_000, 'other'), 0)

  fake.advance()
  fake.lark.auth = async () => { throw new LarkError('飞书用户登录失效', 'auth') }
  await checker.poll()
  assert.deepEqual(defaultRoute.posts, [])
  assert.deepEqual(other.posts.map(({ type }) => type), ['login_expired'])

  fake.advance()
  fake.lark.auth = async () => owner
  fake.input.mentioned = oldMessages
  await checker.poll()
  assert.deepEqual(defaultRoute.posts.map(({ message_id }) => message_id), ['om_testpending'])
  assert.deepEqual(other.posts.map(({ type }) => type), ['login_expired'])
  assert.equal(fake.state.counts().delivered, 2)
  assert.equal(fake.state.counts().unconfirmed, 2)
})

test('first live run sets a cursor and later overlaps it without firing older history', async (context) => {
  const fake = harness(context)
  const checker = fake.makeChecker()
  fake.input.mentioned = [message('older', initial - 10_000), message('first', initial + 5_000)]
  await checker.poll()
  assert.equal(fake.state.get('cursor'), initial)
  assert.deepEqual(fake.searched, [])
  assert.deepEqual(fake.posts, [])

  fake.advance()
  await checker.poll()
  assert.deepEqual(fake.searched, [
    { type: 'mentioned', start: initial - 60_000, end: initial + 60_000 },
    { type: 'direct_message', start: initial - 60_000, end: initial + 60_000 }
  ])
  assert.deepEqual(fake.posts.map(({ message_id }) => message_id), ['om_testfirst'])
  assert.equal(fake.state.get('cursor'), initial + 60_000)
})

test('deduplicates across search overlap, result sources and process restarts', async (context) => {
  const fake = harness(context)
  const checker = fake.makeChecker()
  await checker.poll()
  fake.advance()
  const first = message('first', initial + 50_000)
  fake.input.mentioned = [first, first]
  fake.input.direct_message = [first]
  await checker.poll()

  fake.input.mentioned = [first, message('late', initial + 45_000)]
  fake.advance()
  const restarted = fake.restart()
  await restarted.poll()
  assert.equal(fake.searched.at(-1).start, initial)
  assert.deepEqual(fake.posts.map(({ message_id }) => message_id), ['om_testfirst', 'om_testlate'])
  assert.equal(fake.state.counts().delivered, 2)
})

test('initializes watched groups without backfill and sends only eligible new messages once', async (context) => {
  const fake = harness(context)
  const options = { watchChats: ['oc_testChat'] }
  const checker = fake.makeChecker(options)
  const time = initial + 1000
  const plain = (id, fields) => message(id, time, { mentions: [], ...fields })
  const eligible = plain('eligible', { message_position: '4' })
  const mentioned = message('mentioned', time, { thread_id: 'omt_testThread' })
  fake.input.mentioned = [mentioned]
  fake.lists.set('oc_testChat', [
    plain('old', { create_time: String(initial - 1) }), eligible, eligible, mentioned,
    plain('self', { sender: { sender_type: 'user', id: owner.ownerId } }),
    plain('bot', { sender: { sender_type: 'app', id: 'ou_testBot' } }),
    plain('deleted', { deleted: true })
  ])
  await checker.poll()
  assert.deepEqual(fake.listed, [])
  assert.deepEqual(fake.state.get('watchGroups').oc_testChat, { baseline: initial, cursor: initial })
  assert.deepEqual(fake.posts, [])

  fake.advance()
  await checker.poll()
  assert.deepEqual(fake.posts.map(({ type }) => type), ['mentioned', 'chat_update'])
  assert.deepEqual(fake.posts[1], {
    type: 'chat_update', chat_id: 'oc_testChat', message_ids: ['om_testeligible'], count: 1,
    first_time: '2025-01-01T08:00:01.000Z', last_time: '2025-01-01T08:00:01.000Z',
    link: 'https://applink.feishu.cn/client/chat/open?openChatId=oc_testChat&position=4'
  })
  assert.equal(fake.state.get('lastChatUpdate'), '2025-01-01T08:01:00.000Z')
  assert.equal(fake.state.get('trackedTopics').length, 1)

  fake.lists.get('oc_testChat').push(plain('reply', { thread_id: 'omt_testThread' }))
  fake.advance()
  const restarted = fake.restart(options)
  await restarted.poll()
  assert.deepEqual(fake.posts.map(({ type }) => type), ['mentioned', 'chat_update', 'chat_update'])
  assert.deepEqual(fake.posts.at(-1).message_ids, ['om_testreply'])
  assert.equal(fake.listed.at(-1).start, initial)
  assert.ok(fake.listed.every(({ threadId }) => threadId === undefined))
  assert.ok(fake.logs.every((line) => !/https?:|Private (message|sender)/.test(line)))
})

test('seeds newly configured groups even when the original search already has a cursor', async (context) => {
  const fake = harness(context)
  await fake.makeChecker().poll()
  fake.advance()
  const checker = fake.restart({ watchChats: ['oc_testChat'] })
  await checker.poll()
  assert.deepEqual(fake.listed, [])
  assert.deepEqual(fake.state.get('watchGroups').oc_testChat, {
    baseline: initial + 60_000, cursor: initial + 60_000
  })
})

test('gives an explicit mention discovered by group history priority over a delayed search result', async (context) => {
  const fake = harness(context)
  const checker = fake.makeChecker({ watchChats: ['oc_testChat'] })
  await checker.poll()
  const pendingMention = message('lateIndex', initial + 1000)
  fake.lists.set('oc_testChat', [pendingMention])
  fake.advance()
  await checker.poll()
  fake.input.mentioned = [pendingMention]
  fake.advance()
  await checker.poll()
  assert.deepEqual(fake.posts.map(({ type }) => type), ['mentioned'])
  assert.equal(fake.state.get('trackedTopics')[0].rootId, 'om_testlateIndex')
})

test('follows native threads and root replies, renews them on another mention, then expires them', async (context) => {
  const fake = harness(context)
  const checker = fake.makeChecker()
  await checker.poll()
  fake.advance()
  const first = initial + 1000
  fake.input.mentioned = [
    message('threadmention', first, { thread_id: 'omt_testTopic' }),
    message('rootmention', first, { root_id: 'om_testroot' })
  ]
  await checker.poll()
  const expiresAt = initial + 60_000 + TOPIC_LIFETIME_MS
  assert.equal(fake.state.get('trackedTopics')[0].expiresAt, expiresAt)

  fake.advance(TOPIC_LIFETIME_MS - 60_000)
  const time = expiresAt - 90_000
  const reply = (id, fields) => message(id, time, { mentions: [], ...fields })
  const renewal = message('renewal', time, { thread_id: 'omt_testTopic' })
  fake.lists.set('oc_testChat', [
    reply('oldreply', { root_id: 'om_testroot', create_time: String(first - 1000) }),
    reply('rootreply', { root_id: 'om_testroot' }),
    reply('stranger', { root_id: 'om_testunrelated' })
  ])
  fake.lists.set('omt_testTopic', [
    reply('threadreply', { thread_id: 'omt_testTopic' }), renewal,
    reply('selfreply', { sender: { sender_type: 'user', id: owner.ownerId } }),
    reply('deletedreply', { deleted: true })
  ])
  fake.input.mentioned = [renewal]
  await checker.poll()

  assert.deepEqual(fake.posts.filter(({ type }) => type === 'thread_update').map(
    ({ thread_id, root_id, message_ids }) => [thread_id ?? root_id, message_ids]
  ), [['om_testroot', ['om_testrootreply']], ['omt_testTopic', ['om_testthreadreply']]])
  assert.equal(fake.state.get('lastThreadUpdate'), new Date(expiresAt - 60_000).toISOString())
  assert.deepEqual(fake.state.get('trackedTopics').map(({ expiresAt }) => expiresAt), [
    expiresAt, expiresAt - 60_000 + TOPIC_LIFETIME_MS
  ])

  fake.advance(60_000)
  fake.lists.set('oc_testChat', [message('afterexpiry', expiresAt - 1000, { mentions: [], root_id: 'om_testroot' })])
  const prior = fake.posts.length
  await checker.poll()
  assert.equal(fake.posts.length, prior)
  assert.deepEqual(fake.state.get('trackedTopics').map(({ threadId }) => threadId), ['omt_testTopic'])
  assert.equal(fake.listed.at(-1).threadId, 'omt_testTopic')
})

test('keeps the most recently followed topics and upgrades matching roots to thread IDs', async (context) => {
  const fake = harness(context)
  const checker = fake.makeChecker()
  await checker.poll()
  fake.advance()
  fake.input.mentioned = Array.from({ length: 31 }, (_, index) =>
    message(`follow${index}`, initial + 1000 + index, { root_id: `om_testroot${index}` }))
  await checker.poll()
  let topics = fake.state.get('trackedTopics')
  assert.equal(topics.length, 30)
  assert.equal(topics[0].rootId, 'om_testroot1')
  assert.ok(fake.logs.some((line) => line.includes('移除最早登记或续期的 1 个话题')))

  fake.advance()
  fake.input.mentioned = [message('upgrade', initial + 70_000, { root_id: 'om_testroot1', thread_id: 'omt_testNew' })]
  await checker.poll()
  topics = fake.state.get('trackedTopics')
  assert.equal(topics.length, 30)
  assert.equal(topics[0].rootId, 'om_testroot2')
  assert.equal(topics.at(-1).threadId, 'omt_testNew')
  assert.equal(topics.at(-1).rootId, 'om_testroot1')
  assert.equal(topics.at(-1).baseline, initial + 1002)
})

test('merges paginated updates, caps the payload at 50 IDs and settles interrupted members on restart', async (context) => {
  const fake = harness(context)
  const options = { watchChats: ['oc_testChat'] }
  fake.lark.list = async ({ pageToken, onRequest }) => {
    onRequest()
    const indices = pageToken ? [49, 50, 51] : Array.from({ length: 50 }, (_, index) => index)
    return {
      messages: indices.map((index) => message(`bulk${index}`, initial + 1000 + index, { mentions: [] })),
      nextPage: pageToken ? null : 'next'
    }
  }
  const checker = fake.makeChecker({ ...options, post: async (payload) => {
    assert.equal(fake.state.counts().processing, 52)
    await fake.post(payload)
    return { ok: false, retry: true, reason: 'HTTP 503' }
  } })
  await checker.poll()
  fake.advance()
  assert.equal((await checker.poll()).failures, 1)
  assert.equal(fake.posts.length, 1)
  assert.equal(fake.posts[0].message_ids.length, 50)
  assert.equal(fake.posts[0].count, 52)
  assert.equal(fake.posts[0].last_time, '2025-01-01T08:00:01.051Z')
  assert.equal(fake.state.get('lastChatUpdate'), null)

  fake.advance()
  await fake.restart(options).poll()
  assert.equal(fake.state.counts().unconfirmed, 52)
  assert.equal(fake.posts.length, 1)
})

test('rotates watched groups within the shared 20 request budget', async (context) => {
  const fake = harness(context)
  const watchChats = Array.from({ length: 22 }, (_, index) => `oc_testChat${String(index).padStart(2, '0')}`)
  const checker = fake.makeChecker({ watchChats })
  await checker.poll()
  fake.advance()
  await checker.poll()
  assert.equal(fake.listed.length, 18)
  assert.equal(fake.logs.at(-1), '本轮飞书请求 20 次。')
  fake.advance()
  await checker.poll()
  assert.deepEqual(fake.listed.slice(18, 23).map(({ chatId }) => chatId),
    [...watchChats.slice(18), watchChats[0]])
  assert.equal(fake.logs.at(-1), '本轮飞书请求 20 次。')
})

test('shares hourly quotas and merges a deferred topic into its newly watched group', async (context) => {
  const fake = harness(context)
  const checker = fake.makeChecker()
  await checker.poll()
  fake.advance()
  fake.input.mentioned = [message('startFollow', initial + 1000, { thread_id: 'omt_testTopic' })]
  await checker.poll()
  for (let i = 1; i < 150; i += 1) fake.state.beginAttempt(initial + 60_000, [], 150, false)
  fake.advance()
  fake.lists.set('omt_testTopic', [message('replyInQueue', initial + 61_000, { mentions: [] })])
  await checker.poll()
  assert.deepEqual(fake.posts.map(({ type }) => type), ['mentioned'])
  assert.equal(fake.state.counts().deferred, 1)
  assert.equal(fake.state.attempts(initial + 120_000), 150)

  const restarted = fake.restart({ watchChats: ['oc_testChat'] })
  await restarted.poll()
  fake.advance(HOUR_MS)
  await restarted.poll()
  assert.deepEqual(fake.posts.map(({ type }) => type), ['mentioned', 'chat_update'])
  assert.deepEqual(fake.posts.at(-1).message_ids, ['om_testreplyInQueue'])
  assert.equal(fake.state.counts().deferred, 0)
})

test('delivers only explicit group self-mentions from the owner', async (context) => {
  const fake = harness(context)
  const checker = fake.makeChecker()
  await checker.poll()
  fake.advance()

  const time = initial + 1000
  const sender = { sender_type: 'user', id: owner.ownerId }
  const group = { chat_type: 'group', sender }
  fake.input.mentioned = [
    message('selfmention', time, group),
    message('plain', time, { ...group, mentions: [] }),
    message('allonly', time, { ...group, mentions: [{ id: 'all' }] }),
    message('privatemention', time, { chat_type: 'p2p', sender })
  ]
  fake.input.direct_message = [message('outgoing', time, { chat_type: 'p2p', sender, mentions: [] })]
  await checker.poll()

  assert.equal(fake.posts.length, 1)
  assert.equal(fake.posts[0].type, 'mentioned')
  assert.equal(fake.posts[0].message_id, 'om_testselfmention')
  assert.equal(fake.posts[0].sender_open_id, owner.ownerId)
})

test('filters @all-only mentions, bot, deleted and unrecognized senders', () => {
  const window = { start: initial, end: initial + 60_000, baseline: initial }
  const time = initial + 1000
  const matches = (fields, type = 'mentioned') => toEvent(message('candidate', time, fields), type, owner, window)
  assert.equal(matches({ mentions: [{ id: 'all', name: 'ou_testOwner' }] }), undefined)
  assert.equal(matches({ mentions: [{ id: 'ou_testSomeone', name: 'ou_testOwner' }] }), undefined)
  assert.equal(matches({ sender: { sender_type: 'app', id: 'ou_testRobot' } }), undefined)
  assert.equal(matches({ sender: { sender_type: 'bot', id: 'ou_testRobot' } }, 'direct_message'), undefined)
  assert.equal(matches({ sender: { id: 'ou_testUnknown' } }), undefined)
  assert.equal(matches({ deleted: true }), undefined)
  assert.equal(matches({ chat_type: 'group', mentions: [] }, 'direct_message'), undefined)
  assert.equal(matches({ mentions: [] }, 'direct_message').type, 'direct_message')
  assert.equal(matches({ mentions: [{ id: 'all' }, { id: owner.ownerId }] }).type, 'mentioned')
})

test('includes only typed identifiers, time and a locally constructed message link', () => {
  const time = initial + 1000
  const input = message('safe', time, {
    create_time: '2025-01-01T08:00:01Z',
    root_id: 'om_testroot',
    thread_id: 'omt_testThread',
    thread_message_position: '4',
    message_app_link: 'https://invalid.example/private'
  })
  const event = toEvent(input, 'mentioned', owner, { start: initial, end: initial + 2000, baseline: initial })
  assert.deepEqual(event, {
    type: 'mentioned',
    chat_id: 'oc_testChat',
    message_id: 'om_testsafe',
    root_id: 'om_testroot',
    thread_id: 'omt_testThread',
    sender_open_id: 'ou_testSender',
    time: '2025-01-01T08:00:01.000Z',
    message_link: 'https://applink.feishu.cn/client/thread/open?openthreadid=omt_testThread&openchatid=oc_testChat&open_thread_id=omt_testThread&open_chat_id=oc_testChat&thread_position=4'
  })
})

test('two previews use a supplied cursor without writing state or posting', async (context) => {
  const fake = harness(context)
  await fake.makeChecker({ post: undefined }).poll()
  assert.equal(fake.state.get('cursor'), null)
  assert.deepEqual(fake.searched, [])

  fake.advance()
  fake.input.direct_message = [message('preview', initial + 1000)]
  await fake.makeChecker({ post: undefined, since: initial }).poll()
  assert.ok(fake.logs.includes('om_testpreview ou_testSender 2025-01-01T08:00:01.000Z'))
  assert.equal(fake.state.get('cursor'), null)
  assert.equal(fake.state.has('om_testpreview'), false)
  assert.deepEqual(fake.posts, [])
})

test('leaves the cursor in place until both search result sets are complete', async (context) => {
  const fake = harness(context)
  const pages = []
  const checker = fake.makeChecker({
    lark: {
      auth: fake.lark.auth,
      search: async (type, { end, pageToken }) => {
        pages.push({ type, end, continuation: Boolean(pageToken) })
        return type === 'mentioned' && !pageToken
          ? { messages: [message('first', initial + 1000)], nextPage: 'next' }
          : { messages: [message('other', initial + 1000)], nextPage: null }
      }
    }
  })
  await checker.poll()
  fake.advance()
  assert.equal((await checker.poll()).complete, false)
  assert.equal(fake.state.get('cursor'), initial)
  assert.deepEqual(fake.posts, [])
  fake.advance()
  assert.equal((await checker.poll()).complete, true)
  assert.equal(fake.state.get('cursor'), initial + 60_000)
  assert.deepEqual(pages, [
    { type: 'mentioned', end: initial + 60_000, continuation: false },
    { type: 'direct_message', end: initial + 60_000, continuation: false },
    { type: 'mentioned', end: initial + 60_000, continuation: true }
  ])
  assert.equal(fake.state.counts().delivered, 2)
})

test('writes processing before posting, retries with exponential backoff and settles it on restart', async (context) => {
  const fake = harness(context)
  const failures = []
  const checker = fake.makeChecker({
    post: async (payload) => {
      assert.equal(fake.state.counts().processing, 1)
      failures.push(payload)
      return { ok: false, retry: true, reason: 'HTTP 503' }
    }
  })
  await checker.poll()
  fake.advance()
  fake.input.mentioned = [message('uncertain', initial + 40_000)]
  assert.equal((await checker.poll()).failures, 1)
  assert.equal(failures.length, 3)
  assert.deepEqual(failures[0], failures[2])
  assert.deepEqual(fake.delays, [500, 1000])
  assert.equal(fake.state.counts().processing, 1)

  const restarted = fake.restart()
  assert.ok(fake.logs.some((line) => line.includes('待确认')))
  assert.equal(fake.state.counts().unconfirmed, 1)
  fake.advance()
  await restarted.poll()
  assert.deepEqual(fake.posts, [])
  assert.equal(fake.state.counts().unconfirmed, 1)
})

test('uses the last hourly slot for one merged call and defers later messages across restart', async (context) => {
  const fake = harness(context)
  const checker = fake.makeChecker()
  await checker.poll()
  fake.advance()
  fake.input.mentioned = Array.from({ length: 152 }, (_, index) => message(`burst${index}`, initial + 10_000))
  await checker.poll()
  assert.equal(fake.posts.length, 150)
  assert.equal(fake.posts.at(-1).type, 'overflow')
  assert.equal(fake.posts.at(-1).count, 3)
  assert.equal(fake.posts.at(-1).messages.length, 3)
  assert.equal(fake.state.counts().delivered, 152)
  assert.ok(fake.logs.some((line) => line.includes('还有 3 条')))

  fake.advance()
  fake.input.mentioned = [message('later', initial + 70_000)]
  await checker.poll()
  assert.equal(fake.posts.length, 150)
  assert.equal(fake.state.counts().deferred, 1)
  const restarted = fake.restart()
  await restarted.poll()
  assert.equal(fake.posts.length, 150)
  fake.advance(HOUR_MS)
  await restarted.poll()
  assert.equal(fake.posts.length, 151)
  assert.deepEqual(fake.posts.at(-1).messages.map(({ message_id }) => message_id), ['om_testlater'])
  assert.equal(fake.state.counts().deferred, 0)
})

test('counts failed retries against the limit and reserves a slot to merge unsent work', async (context) => {
  const fake = harness(context)
  const checker = fake.makeChecker({
    post: async (payload) => {
      await fake.post(payload)
      return { ok: payload.type === 'overflow', retry: true, reason: 'HTTP 503' }
    }
  })
  await checker.poll()
  fake.advance()
  fake.input.mentioned = Array.from({ length: 51 }, (_, index) => message(`retry${index}`, initial + 10_000))
  await checker.poll()
  assert.equal(fake.posts.length, 150)
  assert.equal(fake.state.attempts(initial + 60_000), 150)
  assert.equal(fake.state.counts().processing, 50)
  assert.equal(fake.posts.at(-1).count, 1)
})

test('records expired login and leaves cursor in place without searching or posting', async (context) => {
  const fake = harness(context)
  const checker = fake.makeChecker()
  await checker.poll()
  fake.advance()
  fake.lark.auth = async () => { throw new LarkError('飞书用户登录失效', 'auth') }
  await assert.rejects(checker.poll(), { kind: 'auth' })
  assert.equal(fake.state.get('login').status, 'invalid')
  assert.equal(fake.state.get('cursor'), initial)
  assert.deepEqual(fake.searched, [])
  assert.deepEqual(fake.posts, [])
})

test('background polling sends one login expiry notice across restart and resumes after login', async (context) => {
  const fake = harness(context)
  const options = { watchLogin: true }
  let checker = fake.makeChecker(options)
  await checker.poll()

  fake.advance()
  fake.lark.auth = async () => { throw new LarkError('飞书用户登录失效', 'auth') }
  assert.equal((await checker.poll()).loginExpired, true)
  fake.advance(10 * 60_000)
  assert.equal((await checker.poll()).loginExpired, true)
  checker = fake.restart(options)
  fake.advance(10 * 60_000)
  assert.equal((await checker.poll()).loginExpired, true)
  assert.deepEqual(fake.searched, [])
  assert.equal(fake.state.get('cursor'), initial)
  assert.deepEqual(fake.posts, [{ type: 'login_expired', time: '2025-01-01T08:01:00.000Z' }])

  fake.lark.auth = async () => owner
  fake.input.mentioned = [message('afterlogin', initial + 1000)]
  fake.advance(10 * 60_000)
  assert.equal((await checker.poll()).complete, true)
  assert.deepEqual(fake.searched.map(({ type }) => type), ['mentioned', 'direct_message'])
  assert.equal(fake.posts[1].message_id, 'om_testafterlogin')
  assert.equal(fake.state.get('loginExpiry'), null)
  assert.ok(fake.logs.some((line) => line.includes('登录已恢复')))
})

test('distinguishes an expired user login from a refreshable login', () => {
  const reply = {
    identities: { user: {
      status: 'ready', available: true, openId: owner.ownerId,
      tokenStatus: 'needs_refresh', refreshExpiresAt: '2025-01-08T08:00:00Z'
    } }
  }
  assert.equal(interpretAuth(reply, initial).canRefresh, true)
  assert.throws(() => interpretAuth(reply, Date.parse('2025-01-08T08:00:00Z')), { kind: 'auth' })
})

test('lark adapter uses budgeted user reads and classifies sanitized errors', async () => {
  const calls = []
  let requests = 0
  const sample = message('safe', initial + 1000)
  const lark = createLark({
    entry: 'run.js', signal, profile: 'test-profile',
    invoke: async (_entry, command) => {
      calls.push(command)
      const items = command[4].endsWith('/search') ? [sample.message_id] : [sample]
      return {
        code: 0,
        stdout: Buffer.from(JSON.stringify({ ok: true, identity: 'user', data: { items, has_more: false } }))
      }
    }
  })
  const onRequest = () => { requests += 1 }
  const window = { start: initial, end: initial + 60_000, onRequest }
  const mentioned = await lark.search('mentioned', window)
  await lark.search('direct_message', { ...window, pageToken: 'continuation' })
  await lark.list({ ...window, chatId: 'oc_testChat' })
  await lark.list({ ...window, threadId: 'omt_testTopic' })
  const argument = (index, flag) => calls[index][calls[index].indexOf(flag) + 1]
  assert.equal(requests, 6)
  assert.ok(calls.every((args) => args[0] === '--profile' && args[1] === 'test-profile' &&
    args[5] === '--as' && args[6] === 'user' && args.includes('--jq')))
  assert.equal(JSON.parse(argument(0, '--data')).filter.is_at_me, true)
  assert.equal(mentioned.messages[0].chat_type, 'group')
  assert.deepEqual(JSON.parse(argument(1, '--params')).message_ids, ['om_testsafe'])
  assert.equal(JSON.parse(argument(2, '--data')).filter.chat_type, 'p2p')
  assert.equal(JSON.parse(argument(2, '--params')).page_token, 'continuation')
  assert.deepEqual(JSON.parse(argument(4, '--params')), {
    container_id_type: 'chat', container_id: 'oc_testChat', sort_type: 'ByCreateTimeAsc', page_size: '50',
    start_time: String(initial / 1000), end_time: String(initial / 1000 + 60), only_thread_root_messages: 'false'
  })
  assert.deepEqual(JSON.parse(argument(5, '--params')), {
    container_id_type: 'thread', container_id: 'omt_testTopic', sort_type: 'ByCreateTimeDesc', page_size: '50'
  })

  const refused = createLark({
    entry: 'run.js', signal,
    invoke: async () => ({
      code: 1, stdout: Buffer.alloc(0),
      stderr: Buffer.from('{"ok":false,"error":{"type":"authentication","message":"private details"}}')
    })
  })
  await assert.rejects(refused.auth(), (error) => error.kind === 'auth' && !error.message.includes('private'))
})

test('webhook adapter posts JSON without following redirects and masks ambiguous errors', async () => {
  const address = new URL('https://example.invalid/')
  const post = createWebhook(address, signal, async (input, options) => {
    assert.equal(input, address)
    assert.equal(options.method, 'POST')
    assert.equal(options.redirect, 'error')
    assert.deepEqual(JSON.parse(options.body), { message_id: 'om_testsafe' })
    return new Response(null, { status: 429, headers: { 'retry-after': '2' } })
  })
  assert.deepEqual(await post({ message_id: 'om_testsafe' }), {
    ok: false, reason: 'HTTP 429', retry: true, retryDelay: 2000
  })
  const disconnected = createWebhook(address, signal, async () => { throw new Error(String(address)) })
  const result = await disconnected({ message_id: 'om_testsafe' })
  assert.equal(result.retry, false)
  assert.ok(!result.reason.includes('example.invalid'))
})

test('permits a read-only status reader while excluding a second live writer', (context) => {
  const fake = harness(context)
  assert.throws(() => openState(fake.directory, true), StateError)
  const reader = openState(fake.directory)
  try {
    assert.equal(reader.get('cursor'), null)
  } finally {
    reader.close()
  }
})
