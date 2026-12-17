import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { createChecker, createWebhook, legacyReplayInfo, toEvent } from './bridge.mjs'
import { DEFAULT_BATCH } from './config.mjs'
import { createLark, interpretAuth, LarkError } from './lark.mjs'
import { HOUR_MS, openState, StateError } from './state.mjs'
import { TOPIC_LIFETIME_MS } from './watch.mjs'

const initial = Date.parse('2026-11-29T08:00:00Z')
const owner = { ownerId: 'ou_owner', appId: 'cli_bridge', brand: 'feishu' }
const signal = new AbortController().signal

function message(id, time, fields = {}) {
  return {
    message_id: `om_${id}`,
    chat_id: 'oc_chat',
    sender: { id: 'ou_sender', sender_type: 'user', name: 'Private sender name' },
    create_time: String(time),
    mentions: [{ id: owner.ownerId }],
    content: 'Private message text',
    ...fields
  }
}

function harness(context, seed) {
  let time = initial
  const directory = mkdtempSync(join(tmpdir(), 'feishu-at-me-'))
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
    pause: async (delay) => { delays.push(delay) },
    batch: { quietMs: 0, maxWaitMs: 0, maxMessages: 1 }, ...options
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
    name, posts,
    async post(payload) {
      posts.push(payload)
      return { ok: true }
    },
    ...filters
  }
}

test('confirms an ambiguous POST after restart through the normal delivery checkpoint', async (context) => {
  const fake = harness(context)
  const route = captureRoute('default', {
    automationId: 'fake-automation',
    async post(payload) {
      this.posts.push(payload)
      return { ok: false, ambiguous: true }
    }
  })
  const options = { routes: [route], async readHistory() {
    return { received: new Set(['om_verified']), oldestAt: initial }
  } }
  const checker = fake.makeChecker(options)
  await checker.poll()
  fake.advance()
  fake.input.mentioned = [message('verified', initial + 1)]
  await checker.poll()
  const restarted = fake.restart(options)
  fake.advance()
  await restarted.verify(route)
  assert.equal(fake.state.counts().delivered, 1)
  assert.equal(route.posts.length, 1)
  assert.equal(fake.state.get('trackedTopics').length, 1)
  assert.equal(fake.state.get('lastDelivery:default'), new Date(initial + 120_000).toISOString())
})

test('requires covering history, retries verification failures, and replays an ambiguous batch at most once', async (context) => {
  const fake = harness(context)
  const route = captureRoute('default', {
    automationId: 'fake-automation',
    async post(payload) {
      this.posts.push(payload)
      return { ok: false, ambiguous: true }
    }
  })
  let historyCalls = 0
  const options = { routes: [route], batch: { quietMs: 0, maxWaitMs: 0, maxMessages: 10 }, async readHistory() {
    historyCalls += 1
    if (historyCalls === 1) return null
    return { received: new Set(), oldestAt: historyCalls === 2 ? initial + 60_001 : initial }
  } }
  let checker = fake.makeChecker(options)
  await checker.poll()
  fake.advance()
  fake.input.mentioned = [message('batchA', initial + 1), message('batchB', initial + 2)]
  await checker.poll()
  await checker.verify(route)
  assert.equal(historyCalls, 0)
  assert.equal(fake.state.verificationCounts('default', initial + 60_000).pending, 2)
  for (let attempt = 0; attempt < 2; attempt += 1) {
    fake.advance()
    await checker.verify(route)
    assert.equal(route.posts.length, 1)
    assert.equal(fake.state.counts().unconfirmed, 2)
  }
  fake.advance()
  await checker.verify(route)
  assert.equal(route.posts.length, 2)
  assert.deepEqual(route.posts[0], route.posts[1])
  assert.equal(fake.state.verificationCounts('default', initial + 240_000).resentUnconfirmed, 2)
  checker = fake.restart(options)
  fake.advance()
  await checker.verify(route)
  assert.equal(historyCalls, 4)
  assert.equal(route.posts.length, 2)
  assert.equal(fake.state.verificationCounts('default', initial + 300_000).resendFailed, 2)
  fake.advance()
  await checker.verify(route)
  assert.equal(historyCalls, 5)
  assert.equal(route.posts.length, 2)
  fake.advance(HOUR_MS)
  await checker.verify(route)
  assert.equal(historyCalls, 5)
})

test('late history recovers only matching failed messages after restart without re-posting or reopening closed items', async (t) => {
  const fake = harness(t)
  const route = captureRoute('default', { automationId: 'fixture', async post(payload) {
    this.posts.push(payload)
    return { ok: false, ambiguous: this.posts.length === 1 }
  } })
  const received = new Set()
  const options = { routes: [route], batch: { quietMs: 0, maxWaitMs: 0, maxMessages: 10 },
    readHistory: async () => ({ received, oldestAt: initial, runTimes: new Map([['om_late', initial + 40 * 60_000]]) }) }
  let checker = fake.makeChecker(options)
  await checker.poll()
  fake.advance()
  fake.input.mentioned = ['late', 'closed', 'missing'].map((id, index) => message(id, initial + index + 1))
  await checker.poll()
  fake.advance()
  await checker.verify(route)
  fake.advance(46 * 60_000)
  checker = fake.restart(options)
  assert.equal(fake.state.verificationCounts('default', initial + HOUR_MS).resendFailed, 3)
  fake.state.resolveFailure('default', 'om_closed', 'closed', 'fixture', '人工确认', initial + 46 * 60_000)
  received.add('om_late').add('om_closed')
  await checker.verify(route)
  assert.equal(fake.state.counts().delivered, 1)
  assert.equal(fake.state.counts().unconfirmed, 1)
  assert.equal(fake.state.verificationCounts('default', initial + HOUR_MS).resendFailed, 1)
  assert.equal(fake.state.resolution('default', 'om_closed').outcome, 'closed')
  assert.match(fake.state.resolution('default', 'om_late').note, /运行建档于/)
  assert.equal(fake.state.resolution('default', 'om_late').actor, 'message-hub')
  assert.equal(route.posts.length, 2)
})

test('verification and normal delivery can progress while another route reads its history', async (context) => {
  const fake = harness(context)
  const slow = captureRoute('slow', {
    automationId: 'fake-slow',
    async post() { return { ok: false, ambiguous: true } }
  })
  const other = captureRoute('other', {
    automationId: 'fake-other',
    async post(payload) {
      this.posts.push(payload)
      return this.posts.length > 1 ? { ok: true } : { ok: false, ambiguous: true }
    }
  })
  const history = Promise.withResolvers()
  const checker = fake.makeChecker({
    routes: [slow, other], readHistory: async (id) => id === 'fake-slow' ? history.promise :
      { received: new Set(), oldestAt: initial }
  })
  await checker.poll()
  fake.advance()
  fake.input.mentioned = [message('independent', initial + 1)]
  await checker.poll()
  fake.advance()
  const checkingSlow = checker.verify(slow)
  try {
    await checker.verify(other)
    assert.equal(fake.state.counts('other').delivered, 1)
    assert.equal(fake.state.counts('slow').unconfirmed, 1)
    assert.equal(fake.state.verificationCounts('other', initial + 120_000).resent, 1)
  } finally {
    history.resolve(null)
    await checkingSlow
  }
})

test('a slow conversation leaves other ready conversations free to deliver', async (context) => {
  const fake = harness(context)
  const heldPost = Promise.withResolvers()
  const posted = []
  const route = captureRoute('default', {
    async post(payload) {
      posted.push(payload.message_id)
      if (payload.message_id === 'om_slow') return heldPost.promise
      return { ok: true }
    }
  })
  const checker = fake.makeChecker({ routes: [route] })
  await checker.poll()
  fake.advance()
  fake.input.mentioned = [message('slow', initial + 1), message('other', initial + 2, { chat_id: 'oc_other' })]
  const polling = checker.poll()
  try {
    await new Promise((resolve) => setImmediate(resolve))
    assert.deepEqual(posted, ['om_slow', 'om_other'])
  } finally {
    heldPost.resolve({ ok: true })
    await polling
  }
})

test('reserved legacy rows stay together and never replay without covering history', async (context) => {
  const fake = harness(context)
  const events = [
    { type: 'mentioned', message_id: 'om_oldA', chat_id: 'oc_exampleA', time: new Date(initial).toISOString() },
    { type: 'direct_message', message_id: 'om_oldB', chat_id: 'oc_exampleB', time: new Date(initial + 1).toISOString() }
  ]
  fake.state.admit(events, undefined, [], () => ['default'], initial + 10)
  fake.state.beginAttempt(initial + 10, events, 150, true)
  const rows = fake.state.selectLegacyReplay('default', [1, 2])
  const info = legacyReplayInfo(rows)
  const route = captureRoute('default', { automationId: 'fake-automation', async post(payload) {
    this.posts.push(payload)
    return { ok: false, ambiguous: true }
  } })
  const id = fake.state.holdReplay('default', { ...info, automationId: route.automationId }, rows)
  fake.advance(120_000)
  let oldestAt = initial + 30
  const seen = new Set()
  const checker = fake.restart({ routes: [route], async readHistory() { return { received: seen, oldestAt } } })
  await checker.verify(route)
  assert.equal(route.posts.length, 0)
  assert.equal(await checker.replayHeld(route, fake.state.heldBatch(id)), 'uncovered')
  oldestAt = initial
  seen.add('om_oldA')
  assert.equal(await checker.replayHeld(route, fake.state.heldBatch(id)), 'partial')
  seen.clear()
  assert.equal(await checker.replayHeld(route, fake.state.heldBatch(id)), 'pending')
  assert.equal(route.posts.length, 1)
  assert.deepEqual(info.payload.event_types, ['mentioned', 'direct_message'])
  assert.deepEqual(route.posts[0].message_ids, ['om_oldA', 'om_oldB'])
  assert.equal(route.posts[0].resent, true)
  assert.equal(route.posts[0].count, 2)
  fake.advance()
  for (const { message_id } of events) seen.add(message_id)
  await checker.verify(route)
  assert.equal(fake.state.counts().delivered, 2)
  assert.equal(route.posts.length, 1)
})

test('restarts a queued conversation batch and combines adjacent polls within the maximum wait', async (context) => {
  const fake = harness(context)
  const native = captureRoute('native', { types: ['direct_message'] })
  const legacy = captureRoute('legacy')
  const options = { routes: [native, legacy], batch: DEFAULT_BATCH }
  const checker = fake.makeChecker(options)
  await checker.poll()
  fake.advance()
  const direct = (id, time) => message(id, time, { chat_type: 'p2p' })
  fake.input.direct_message = [direct('first', initial + 55_000)]
  await checker.poll()
  assert.equal(fake.state.counts('legacy').queued, 1)
  assert.equal(legacy.posts.length, 0)

  const restarted = fake.restart(options)
  fake.advance()
  fake.input.direct_message.push(direct('second', initial + 65_000), direct('third', initial + 66_000))
  await restarted.poll()
  assert.equal(restarted.nextDeliveryAt(), initial + 150_000)
  fake.advance(30_000)
  await restarted.flush()

  const ids = ['om_first', 'om_second', 'om_third']
  for (const route of [native, legacy]) {
    assert.equal(route.posts.length, 1)
    const payload = route.posts[0]
    assert.equal(payload.type, route === legacy ? 'overflow' : 'direct_message')
    assert.equal(payload.event_type ?? payload.type, 'direct_message')
    assert.equal(payload.message_id, ids[0])
    assert.deepEqual(payload.message_ids, ids)
    assert.deepEqual(payload.messages.map(({ message_id }) => message_id), ids)
    assert.equal(payload.count, 3)
    assert.equal(payload.first_time, new Date(initial + 55_000).toISOString())
    assert.equal(payload.last_time, new Date(initial + 66_000).toISOString())
    assert.match(payload.link, /^https:\/\/applink\.feishu\.cn\//)
    assert.doesNotMatch(JSON.stringify(payload), /Private message text|Private sender name/)
  }
  fake.advance()
  await fake.restart(options).poll()
  assert.equal(legacy.posts.length, 1)
  assert.equal(native.posts.length, 1)
})

test('keeps chat, topic and type debounce independent and flushes immediately at batch capacity', async (context) => {
  const fake = harness(context)
  const checker = fake.makeChecker({ batch: { quietMs: 20_000, maxWaitMs: 90_000, maxMessages: 2 } })
  const mention = (id, chat_id, thread_id) => message(id, initial + 1000, { chat_id, thread_id })
  await checker.poll()
  fake.advance(5000)
  fake.input.mentioned = [
    mention('topicOne', 'oc_chat', 'omt_one'), mention('topicTwo', 'oc_chat', 'omt_two'),
    mention('sameTopicOtherChat', 'oc_other', 'omt_one'),
    mention('ordinary', 'oc_chat')
  ]
  fake.input.direct_message = [message('direct', initial + 1000, { chat_type: 'p2p' })]
  await checker.poll()
  fake.advance(5000)
  fake.input.mentioned.push(message('topicOneMore', initial + 6000, { thread_id: 'omt_one' }))
  await checker.poll()
  assert.equal(fake.posts.length, 1)
  assert.deepEqual(fake.posts[0].message_ids, ['om_topicOne', 'om_topicOneMore'])
  fake.advance(15_000)
  await checker.flush()
  assert.deepEqual(fake.posts.slice(1).map(({ message_id }) => message_id),
    ['om_topicTwo', 'om_sameTopicOtherChat', 'om_ordinary', 'om_direct'])
})

test('keeps failed read cursors and catches up after timeout without replaying overlap', async (context) => {
  const fake = harness(context)
  const watchChats = ['oc_chat']
  const checker = fake.makeChecker({ watchChats })
  await checker.poll()
  const timeout = new LarkError('lark-cli 查询超时。', 'transient', 'timeout')
  fake.advance()
  fake.lark.auth = async () => { throw timeout }
  await assert.rejects(checker.poll(), timeout)
  assert.equal(fake.state.get('cursor'), initial)
  assert.equal(fake.state.get('watchGroups').oc_chat.cursor, initial)

  fake.advance()
  fake.input.mentioned = [message('duringOutage', initial + 1000)]
  fake.lists.set('oc_chat', [message('watchedDuringOutage', initial + 2000, { mentions: [] })])
  fake.lark.auth = async () => owner
  const search = fake.lark.search
  fake.lark.search = async (type, window) => {
    if (type === 'direct_message') throw timeout
    return search(type, window)
  }
  await assert.rejects(checker.poll(), timeout)
  assert.equal(fake.state.get('cursor'), initial)
  assert.equal(fake.state.has('om_duringOutage'), false)

  fake.advance()
  fake.lark.search = search
  const list = fake.lark.list
  fake.lark.list = async () => { throw timeout }
  const restarted = fake.restart({ watchChats })
  await restarted.poll()
  assert.equal(fake.searched.at(-1).end, initial + 180_000)
  assert.equal(fake.state.get('watchGroups').oc_chat.cursor, initial)
  assert.deepEqual(fake.posts.map(({ message_id }) => message_id), ['om_duringOutage'])

  fake.advance()
  fake.lark.list = list
  await restarted.poll()
  await restarted.poll()
  assert.deepEqual(fake.posts.map((payload) => payload.message_ids ?? [payload.message_id]),
    [['om_duringOutage'], ['om_watchedDuringOutage']])
  assert.equal(fake.state.get('watchGroups').oc_chat.cursor, initial + 240_000)
})

test('delivery during a pending watch read preserves newly tracked topics', async (context) => {
  const fake = harness(context)
  const checker = fake.makeChecker({
    watchChats: ['oc_chat'], batch: DEFAULT_BATCH, backgroundDelivery: true
  })
  await checker.poll()
  const earlier = {
    chatId: 'oc_chat', rootId: 'om_earlier', baseline: initial, cursor: initial,
    expiresAt: initial + TOPIC_LIFETIME_MS
  }
  fake.state.set('trackedTopics', [earlier])
  const entered = Promise.withResolvers()
  const pending = Promise.withResolvers()
  fake.lark.list = () => {
    entered.resolve()
    return pending.promise
  }
  fake.input.mentioned = [message('later', initial + 1000, { chat_id: 'oc_other' })]
  fake.advance()
  const round = checker.poll()
  await entered.promise
  fake.advance(75_000)
  try {
    await checker.flush()
    assert.deepEqual(fake.posts.map(({ message_id }) => message_id), ['om_later'])
  } finally {
    pending.resolve({ messages: [], nextPage: null })
    await round
  }
  assert.deepEqual(fake.state.get('trackedTopics').map(({ rootId }) => rootId), ['om_earlier', 'om_later'])
  assert.equal(fake.state.get('trackedTopics')[0].cursor, initial + 60_000)
})

test('fans out one search and its watched updates to every matching route', async (context) => {
  const fake = harness(context)
  const routes = [captureRoute('one'), captureRoute('two')]
  const checker = fake.makeChecker({ routes, watchChats: ['oc_chat'] })
  await checker.poll()
  fake.advance()
  fake.input.mentioned = [message('mention', initial + 1000)]
  fake.lists.set('oc_chat', [message('update', initial + 2000, { mentions: [] })])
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
  const mentions = captureRoute('mentions', { types: ['mentioned'], chats: ['oc_chat'] })
  const privateMessages = captureRoute('private', { types: ['direct_message'] })
  const checker = fake.makeChecker({ routes: [mentions, privateMessages], watchChats: ['oc_chat'] })
  await checker.poll()
  fake.advance()
  const time = initial + 1000
  fake.input.mentioned = [message('wanted', time), message('wrongChat', time, { chat_id: 'oc_other' })]
  fake.input.direct_message = [message('direct', time, { chat_id: 'oc_other', mentions: [] })]
  fake.lists.set('oc_chat', [message('wrongType', time, { mentions: [] })])
  await checker.poll()
  fake.advance()
  await checker.poll()
  assert.deepEqual(mentions.posts.map(({ message_id }) => message_id), ['om_wanted'])
  assert.deepEqual(privateMessages.posts.map(({ message_id }) => message_id), ['om_direct'])
  assert.deepEqual(fake.logs.filter((line) => line.includes('没有匹配的路由')), [
    'mentioned om_wrongChat 没有匹配的路由。',
    'chat_update om_wrongType 没有匹配的路由。'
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
  assert.deepEqual(busy.posts[1].messages.map(({ message_id }) => message_id), ['om_burst1', 'om_burst2'])
  assert.deepEqual(quiet.posts.map(({ type }) => type), ['mentioned', 'mentioned', 'mentioned'])
  assert.equal(fake.state.attempts(initial + 60_000, busy.name), 150)
  assert.equal(fake.state.attempts(initial + 60_000, quiet.name), 3)

  fake.advance()
  fake.input.mentioned = [message('later', initial + 70_000)]
  await checker.poll()
  assert.equal(fake.state.counts(busy.name).deferred, 1)
  assert.equal(fake.state.counts(quiet.name).deferred, 0)
  assert.equal(quiet.posts.at(-1).message_id, 'om_later')
  fake.advance(HOUR_MS)
  await checker.poll()
  assert.equal(busy.posts.at(-1).messages[0].message_id, 'om_later')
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
    ['mentioned', 'om_first'], ['mentioned', 'om_second']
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
  const expiry = captureRoute('expiry', { types: ['login_expired'], chats: ['oc_other'] })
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
  assert.deepEqual(defaultRoute.posts.map(({ message_id }) => message_id), ['om_pending'])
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
  assert.deepEqual(fake.posts.map(({ message_id }) => message_id), ['om_first'])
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
  assert.deepEqual(fake.posts.map(({ message_id }) => message_id), ['om_first', 'om_late'])
  assert.equal(fake.state.counts().delivered, 2)
})

test('initializes watched groups without backfill and sends only eligible new messages once', async (context) => {
  const fake = harness(context)
  const options = { watchChats: ['oc_chat'] }
  const checker = fake.makeChecker(options)
  const time = initial + 1000
  const plain = (id, fields) => message(id, time, { mentions: [], ...fields })
  const eligible = plain('eligible', { message_position: '4' })
  const mentioned = message('mentioned', time, { thread_id: 'omt_thread' })
  fake.input.mentioned = [mentioned]
  fake.lists.set('oc_chat', [
    plain('old', { create_time: String(initial - 1) }), eligible, eligible, mentioned,
    plain('self', { sender: { sender_type: 'user', id: owner.ownerId } }),
    plain('bot', { sender: { sender_type: 'app', id: 'ou_bot' } }),
    plain('deleted', { deleted: true })
  ])
  await checker.poll()
  assert.deepEqual(fake.listed, [])
  assert.deepEqual(fake.state.get('watchGroups').oc_chat, { baseline: initial, cursor: initial })
  assert.deepEqual(fake.posts, [])

  fake.advance()
  await checker.poll()
  assert.deepEqual(fake.posts.map(({ type }) => type), ['mentioned', 'chat_update'])
  assert.deepEqual(fake.posts[1], {
    type: 'chat_update', chat_id: 'oc_chat', message_ids: ['om_eligible'], count: 1,
    first_time: '2026-11-29T08:00:01.000Z', last_time: '2026-11-29T08:00:01.000Z',
    link: 'https://applink.feishu.cn/client/chat/open?openChatId=oc_chat&position=4'
  })
  assert.equal(fake.state.get('lastChatUpdate'), '2026-11-29T08:01:00.000Z')
  assert.equal(fake.state.get('trackedTopics').length, 1)

  fake.lists.get('oc_chat').push(plain('reply', { thread_id: 'omt_thread' }))
  fake.advance()
  const restarted = fake.restart(options)
  await restarted.poll()
  assert.deepEqual(fake.posts.map(({ type }) => type), ['mentioned', 'chat_update', 'chat_update'])
  assert.deepEqual(fake.posts.at(-1).message_ids, ['om_reply'])
  assert.equal(fake.listed.at(-1).start, initial)
  assert.ok(fake.listed.every(({ threadId }) => threadId === undefined))
  assert.ok(fake.logs.every((line) => !/https?:|Private (message|sender)/.test(line)))
})

test('seeds newly configured groups even when the original search already has a cursor', async (context) => {
  const fake = harness(context)
  await fake.makeChecker().poll()
  fake.advance()
  const checker = fake.restart({ watchChats: ['oc_chat'] })
  await checker.poll()
  assert.deepEqual(fake.listed, [])
  assert.deepEqual(fake.state.get('watchGroups').oc_chat, {
    baseline: initial + 60_000, cursor: initial + 60_000
  })
})

test('gives an explicit mention discovered by group history priority over a delayed search result', async (context) => {
  const fake = harness(context)
  const checker = fake.makeChecker({ watchChats: ['oc_chat'] })
  await checker.poll()
  const pendingMention = message('lateIndex', initial + 1000)
  fake.lists.set('oc_chat', [pendingMention])
  fake.advance()
  await checker.poll()
  fake.input.mentioned = [pendingMention]
  fake.advance()
  await checker.poll()
  assert.deepEqual(fake.posts.map(({ type }) => type), ['mentioned'])
  assert.equal(fake.state.get('trackedTopics')[0].rootId, 'om_lateIndex')
})

test('follows native threads and root replies, renews them on another mention, then expires them', async (context) => {
  const fake = harness(context)
  const checker = fake.makeChecker()
  await checker.poll()
  fake.advance()
  const first = initial + 1000
  fake.input.mentioned = [
    message('threadmention', first, { thread_id: 'omt_topic' }),
    message('rootmention', first, { root_id: 'om_root' })
  ]
  await checker.poll()
  const expiresAt = initial + 60_000 + TOPIC_LIFETIME_MS
  assert.equal(fake.state.get('trackedTopics')[0].expiresAt, expiresAt)

  fake.advance(TOPIC_LIFETIME_MS - 60_000)
  const time = expiresAt - 90_000
  const reply = (id, fields) => message(id, time, { mentions: [], ...fields })
  const renewal = message('renewal', time, { thread_id: 'omt_topic' })
  fake.lists.set('oc_chat', [
    reply('oldreply', { root_id: 'om_root', create_time: String(first - 1000) }),
    reply('rootreply', { root_id: 'om_root' }),
    reply('stranger', { root_id: 'om_unrelated' })
  ])
  fake.lists.set('omt_topic', [
    reply('threadreply', { thread_id: 'omt_topic' }), renewal,
    reply('selfreply', { sender: { sender_type: 'user', id: owner.ownerId } }),
    reply('deletedreply', { deleted: true })
  ])
  fake.input.mentioned = [renewal]
  await checker.poll()

  assert.deepEqual(fake.posts.filter(({ type }) => type === 'thread_update').map(
    ({ thread_id, root_id, message_ids }) => [thread_id ?? root_id, message_ids]
  ), [['om_root', ['om_rootreply']], ['omt_topic', ['om_threadreply']]])
  assert.equal(fake.state.get('lastThreadUpdate'), new Date(expiresAt - 60_000).toISOString())
  assert.deepEqual(fake.state.get('trackedTopics').map(({ expiresAt }) => expiresAt), [
    expiresAt, expiresAt - 60_000 + TOPIC_LIFETIME_MS
  ])

  fake.advance(60_000)
  fake.lists.set('oc_chat', [message('afterexpiry', expiresAt - 1000, { mentions: [], root_id: 'om_root' })])
  const prior = fake.posts.length
  await checker.poll()
  assert.equal(fake.posts.length, prior)
  assert.deepEqual(fake.state.get('trackedTopics').map(({ threadId }) => threadId), ['omt_topic'])
  assert.equal(fake.listed.at(-1).threadId, 'omt_topic')
})

test('keeps the most recently followed topics and upgrades matching roots to thread IDs', async (context) => {
  const fake = harness(context)
  const checker = fake.makeChecker()
  await checker.poll()
  fake.advance()
  fake.input.mentioned = Array.from({ length: 31 }, (_, index) =>
    message(`follow${index}`, initial + 1000 + index, { root_id: `om_root${index}` }))
  await checker.poll()
  let topics = fake.state.get('trackedTopics')
  assert.equal(topics.length, 30)
  assert.equal(topics[0].rootId, 'om_root1')
  assert.ok(fake.logs.some((line) => line.includes('移除最早登记或续期的 1 个话题')))

  fake.advance()
  fake.input.mentioned = [message('upgrade', initial + 70_000, { root_id: 'om_root1', thread_id: 'omt_new' })]
  await checker.poll()
  topics = fake.state.get('trackedTopics')
  assert.equal(topics.length, 30)
  assert.equal(topics[0].rootId, 'om_root2')
  assert.equal(topics.at(-1).threadId, 'omt_new')
  assert.equal(topics.at(-1).rootId, 'om_root1')
  assert.equal(topics.at(-1).baseline, initial + 1002)
})

test('splits paginated updates without losing IDs and settles interrupted batch members on restart', async (context) => {
  const fake = harness(context)
  const options = { watchChats: ['oc_chat'], batch: { quietMs: 0, maxWaitMs: 0, maxMessages: 10 } }
  fake.lark.list = async ({ pageToken, onRequest }) => {
    onRequest()
    const indices = pageToken ? [49, 50, 51] : Array.from({ length: 50 }, (_, index) => index)
    return {
      messages: indices.map((index) => message(`bulk${index}`, initial + 1000 + index, { mentions: [] })),
      nextPage: pageToken ? null : 'next'
    }
  }
  const checker = fake.makeChecker({ ...options, post: async (payload) => {
    const first = fake.posts.length === 0
    if (first) assert.equal(fake.state.counts().processing, 10)
    const result = await fake.post(payload)
    return first ? { ok: false, retry: true, reason: 'HTTP 503' } : result
  } })
  await checker.poll()
  fake.advance()
  assert.equal((await checker.poll()).failures, 1)
  assert.deepEqual(fake.posts.map(({ count }) => count), [10, 10, 10, 10, 10, 2])
  assert.deepEqual(fake.posts.flatMap(({ message_ids }) => message_ids),
    Array.from({ length: 52 }, (_, index) => `om_bulk${index}`))
  assert.equal(fake.posts.at(-1).last_time, '2026-11-29T08:00:01.051Z')

  fake.advance()
  await fake.restart(options).poll()
  assert.equal(fake.state.counts().unconfirmed, 10)
  assert.equal(fake.state.counts().delivered, 42)
  assert.equal(fake.posts.length, 6)
})

test('rotates watched groups within the shared 20 request budget', async (context) => {
  const fake = harness(context)
  const watchChats = Array.from({ length: 22 }, (_, index) => `oc_chat${String(index).padStart(2, '0')}`)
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
  fake.input.mentioned = [message('startFollow', initial + 1000, { thread_id: 'omt_topic' })]
  await checker.poll()
  for (let i = 1; i < 150; i += 1) fake.state.beginAttempt(initial + 60_000, [], 150, false)
  fake.advance()
  fake.lists.set('omt_topic', [message('replyInQueue', initial + 61_000, { mentions: [] })])
  await checker.poll()
  assert.deepEqual(fake.posts.map(({ type }) => type), ['mentioned'])
  assert.equal(fake.state.counts().deferred, 1)
  assert.equal(fake.state.attempts(initial + 120_000), 150)

  const restarted = fake.restart({ watchChats: ['oc_chat'] })
  await restarted.poll()
  fake.advance(HOUR_MS)
  await restarted.poll()
  assert.deepEqual(fake.posts.map(({ type }) => type), ['mentioned', 'chat_update'])
  assert.deepEqual(fake.posts.at(-1).message_ids, ['om_replyInQueue'])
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
  assert.equal(fake.posts[0].message_id, 'om_selfmention')
  assert.equal(fake.posts[0].sender_open_id, owner.ownerId)
})

test('filters @all-only mentions, bot, deleted and unrecognized senders', () => {
  const window = { start: initial, end: initial + 60_000, baseline: initial }
  const time = initial + 1000
  const matches = (fields, type = 'mentioned') => toEvent(message('candidate', time, fields), type, owner, window)
  assert.equal(matches({ mentions: [{ id: 'all', name: 'ou_owner' }] }), undefined)
  assert.equal(matches({ mentions: [{ id: 'ou_someone', name: 'ou_owner' }] }), undefined)
  assert.equal(matches({ sender: { sender_type: 'app', id: 'ou_robot' } }), undefined)
  assert.equal(matches({ sender: { sender_type: 'bot', id: 'ou_robot' } }, 'direct_message'), undefined)
  assert.equal(matches({ sender: { id: 'ou_unknown' } }), undefined)
  assert.equal(matches({ deleted: true }), undefined)
  assert.equal(matches({ chat_type: 'group', mentions: [] }, 'direct_message'), undefined)
  assert.equal(matches({ mentions: [] }, 'direct_message').type, 'direct_message')
  assert.equal(matches({ mentions: [{ id: 'all' }, { id: owner.ownerId }] }).type, 'mentioned')
})

test('includes only typed identifiers, time and a locally constructed message link', () => {
  const time = initial + 1000
  const input = message('safe', time, {
    create_time: '2026-11-29T08:00:01Z',
    root_id: 'om_root',
    thread_id: 'omt_thread',
    thread_message_position: '4',
    message_app_link: 'https://invalid.example/private'
  })
  const event = toEvent(input, 'mentioned', owner, { start: initial, end: initial + 2000, baseline: initial })
  assert.deepEqual(event, {
    type: 'mentioned',
    chat_id: 'oc_chat',
    message_id: 'om_safe',
    root_id: 'om_root',
    thread_id: 'omt_thread',
    sender_open_id: 'ou_sender',
    time: '2026-11-29T08:00:01.000Z',
    message_link: 'https://applink.feishu.cn/client/thread/open?openthreadid=omt_thread&openchatid=oc_chat&open_thread_id=omt_thread&open_chat_id=oc_chat&thread_position=4'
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
  assert.ok(fake.logs.includes('om_preview ou_sender 2026-11-29T08:00:01.000Z'))
  assert.equal(fake.state.get('cursor'), null)
  assert.equal(fake.state.has('om_preview'), false)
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
  assert.deepEqual(fake.posts.at(-1).messages.map(({ message_id }) => message_id), ['om_later'])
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
  assert.deepEqual(fake.posts, [{ type: 'login_expired', time: '2026-11-29T08:01:00.000Z' }])

  fake.lark.auth = async () => owner
  fake.input.mentioned = [message('afterlogin', initial + 1000)]
  fake.advance(10 * 60_000)
  assert.equal((await checker.poll()).complete, true)
  assert.deepEqual(fake.searched.map(({ type }) => type), ['mentioned', 'direct_message'])
  assert.equal(fake.posts[1].message_id, 'om_afterlogin')
  assert.equal(fake.state.get('loginExpiry'), null)
  assert.ok(fake.logs.some((line) => line.includes('登录已恢复')))
})

test('distinguishes an expired user login from a refreshable login', () => {
  const reply = {
    identities: { user: {
      status: 'ready', available: true, openId: owner.ownerId,
      tokenStatus: 'needs_refresh', refreshExpiresAt: '2026-12-06T08:00:00Z'
    } }
  }
  assert.equal(interpretAuth(reply, initial).canRefresh, true)
  reply.identities.user.status = 'needs_refresh'
  assert.equal(interpretAuth(reply, initial).canRefresh, true)
  assert.throws(() => interpretAuth(reply, Date.parse('2026-12-06T08:00:00Z')), { kind: 'auth' })
  reply.identities.user.tokenStatus = 'valid'
  assert.throws(() => interpretAuth(reply, initial), { kind: 'transient' })
})

test('lark adapter uses budgeted user reads and classifies sanitized errors', async () => {
  const calls = []
  let requests = 0
  const sample = message('safe', initial + 1000)
  const lark = createLark({
    entry: 'run.js', signal, profile: 'owner',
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
  await lark.list({ ...window, chatId: 'oc_chat' })
  await lark.list({ ...window, threadId: 'omt_topic' })
  const argument = (index, flag) => calls[index][calls[index].indexOf(flag) + 1]
  assert.equal(requests, 6)
  assert.ok(calls.every((args) => args[0] === '--profile' && args[1] === 'owner' &&
    args[5] === '--as' && args[6] === 'user' && args.includes('--jq')))
  assert.equal(JSON.parse(argument(0, '--data')).filter.is_at_me, true)
  assert.equal(mentioned.messages[0].chat_type, 'group')
  assert.deepEqual(JSON.parse(argument(1, '--params')).message_ids, ['om_safe'])
  assert.equal(JSON.parse(argument(2, '--data')).filter.chat_type, 'p2p')
  assert.equal(JSON.parse(argument(2, '--params')).page_token, 'continuation')
  assert.deepEqual(JSON.parse(argument(4, '--params')), {
    container_id_type: 'chat', container_id: 'oc_chat', sort_type: 'ByCreateTimeAsc', page_size: '50',
    start_time: String(initial / 1000), end_time: String(initial / 1000 + 60), only_thread_root_messages: 'false'
  })
  assert.deepEqual(JSON.parse(argument(5, '--params')), {
    container_id_type: 'thread', container_id: 'omt_topic', sort_type: 'ByCreateTimeDesc', page_size: '50'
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

test('lark diagnostics record timeout, exit code and failure streak without command data', async () => {
  const logs = []
  let attempts = 0
  const lark = createLark({
    entry: 'private-entry.js', profile: 'private-profile', signal, log: (line) => logs.push(line),
    invoke: async () => {
      attempts++
      if (attempts === 1) {
        throw Object.assign(new LarkError('private error', 'transient', 'timeout'),
          { exitCode: null, exitSignal: 'SIGKILL' })
      }
      if (attempts === 2) return {
        code: 1, stdout: Buffer.alloc(0),
        stderr: Buffer.from('{"error":{"type":"rate_limit","code":429,"message":"private upstream data"}}')
      }
      return {
        code: 0, stdout: Buffer.from(JSON.stringify({
          appId: owner.appId, brand: owner.brand, identities: {
            user: { status: 'ready', available: true, openId: owner.ownerId, tokenStatus: 'valid' }
          }
        }))
      }
    }
  })
  await assert.rejects(lark.auth(), { outcome: 'timeout' })
  await assert.rejects(lark.auth(), { outcome: 'rate_limit' })
  await lark.auth()
  assert.match(logs[0], /^lark-cli auth\.status elapsed_ms=\d+ exit_code=- signal=SIGKILL outcome=timeout consecutive_failures=1$/)
  assert.match(logs[1], /exit_code=1 signal=- outcome=rate_limit consecutive_failures=2 api_code=429$/)
  assert.match(logs[2], /exit_code=0 signal=- outcome=ok consecutive_failures=0$/)
  assert.ok(logs.every((line) => !line.includes('private')))
})

test('webhook adapter posts JSON without following redirects and masks ambiguous errors', async () => {
  const address = new URL('https://example.invalid/')
  const post = createWebhook(address, signal, async (input, options) => {
    assert.equal(input, address)
    assert.equal(options.method, 'POST')
    assert.equal(options.redirect, 'error')
    assert.deepEqual(JSON.parse(options.body), { message_id: 'om_safe' })
    return new Response(null, { status: 429, headers: { 'retry-after': '2' } })
  })
  assert.deepEqual(await post({ message_id: 'om_safe' }), {
    ok: false, reason: 'HTTP 429', retry: true, retryDelay: 2000
  })
  const disconnected = createWebhook(address, signal, async () => { throw new Error(String(address)) })
  const result = await disconnected({ message_id: 'om_safe' })
  assert.equal(result.retry, false)
  assert.ok(!result.reason.includes('example.invalid'))
  const gatewayFailure = createWebhook(address, signal, async () => new Response(null, { status: 502 }))
  assert.equal((await gatewayFailure({ message_id: 'om_safe' })).retry, false)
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

test('delivery snapshot across subscriptions, searches, watched chats and followed threads', async (t) => {
  const fake = harness(t)
  const all = captureRoute('all')
  const direct = captureRoute('direct', { types: ['direct_message'] })
  const checker = fake.makeChecker({ routes: [all, direct], watchChats: ['oc_fakeGroup'],
    batch: { quietMs: 0, maxWaitMs: 0, maxMessages: 10 } })
  await checker.poll()
  const sub = 'oc_fakeSubscription'
  fake.state.subscriptions.register('fake-bot', 'fake', 'fake-automation', 'fake-session', initial)
  fake.state.subscriptions.add('fake-bot', { kind: 'chat', target: sub, chatId: sub,
    types: ['chat_update'], expiresAt: initial + HOUR_MS, note: '' }, initial)
  fake.input.mentioned = ['fakeFirst', 'fakeSecond'].map((id, i) => message(id, initial + 1 + i,
    { thread_id: 'omt_fakeTopic', chat_id: 'oc_fakeMentions' }))
  fake.input.direct_message = [message('fakeDirect', initial + 3, { chat_type: 'p2p' })]
  fake.lists.set('oc_fakeGroup', [message('fakeWatched', initial + 4, { mentions: [], chat_id: 'oc_fakeGroup' })])
  fake.lists.set(sub, [message('fakeInbox', initial + 5, { mentions: [], chat_id: sub })])
  fake.advance()
  await checker.poll()
  fake.lists.set('omt_fakeTopic', [message('fakeReply', initial + 60_001,
    { mentions: [], chat_id: 'oc_fakeMentions', thread_id: 'omt_fakeTopic' })])
  fake.advance()
  await checker.poll()
  const batches = (route) => route.posts.map((p) => [p.type, p.message_ids ?? [p.message_id]])
  assert.deepEqual(batches(all), [ ['overflow', ['om_fakeFirst', 'om_fakeSecond']],
    ['direct_message', ['om_fakeDirect']], ['chat_update', ['om_fakeWatched']], ['thread_update', ['om_fakeReply']] ])
  assert.deepEqual(batches(direct), [['direct_message', ['om_fakeDirect']]])
  assert.deepEqual(fake.state.subscriptions.take('fake-bot', initial + 120_000).map((p) => p.message_id), ['om_fakeInbox'])
})

test('delivery snapshot for retry, receipt verification and independent hourly quota', async (t) => {
  const fake = harness(t)
  const uncertain = captureRoute('uncertain', { automationId: 'fake-automation', async post(p) {
    this.posts.push(p.message_id)
    return this.posts.length < 3 ? { ok: false, retry: true } : { ok: false, ambiguous: true }
  } })
  const full = captureRoute('full')
  const checker = fake.makeChecker({ routes: [uncertain, full], readHistory: async () => ({
    received: new Set(['om_fakeRetry']), oldestAt: initial }) })
  await checker.poll()
  for (let i = 0; i < 150; i++) fake.state.beginAttempt(initial, [], 150, false, 'full')
  fake.input.mentioned = [message('fakeRetry', initial + 1)]
  fake.advance()
  await checker.poll()
  assert.deepEqual(uncertain.posts, Array(3).fill('om_fakeRetry'))
  assert.deepEqual(fake.delays, [500, 1000])
  assert.deepEqual(full.posts, [])
  assert.equal(fake.state.counts('full').deferred, 1)
  assert.equal(fake.state.verificationCounts('uncertain', initial + 60_000).pending, 1)
  fake.advance()
  await checker.verify(uncertain)
  assert.equal(fake.state.counts('uncertain').delivered, 1)
  assert.equal(fake.state.attempts(initial + 120_000, 'uncertain'), 3)
})
