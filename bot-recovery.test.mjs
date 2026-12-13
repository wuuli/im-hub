import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { test } from 'node:test'
import { setImmediate as settle } from 'node:timers/promises'
import { createChecker } from './bridge.mjs'
import { configure } from './config.mjs'
import { doctor } from './doctor.mjs'
import { createLark, LarkError } from './lark.mjs'
import { cardMessage, CARD_EVENT_KEY } from './sources/lark-bot/cards.mjs'
import { connectionCheck, createBotSource } from './sources/lark-bot/index.mjs'
import { createRecovery } from './sources/lark-bot/recovery.mjs'
import { createWatchdog } from './sources/lark-bot/watchdog.mjs'
import { openState } from './state.mjs'

const config = { id: 'feishu', type: 'lark-bot', profile: 'fixture' }
const auth = { ownerId: 'ou_testBot', type: config.type, profile: config.profile }
const route = {
  name: 'test',
  orcaBot: 'bot:fixture',
  types: ['bot_mentioned', 'bot_direct_message', 'bot_card_action']
}
const start = 1700000000000
const group = 'oc_testGroup'
const dm = 'oc_testPrivate'
const eventKey = 'im.message.receive_v1'
const mention = {
  type: eventKey,
  chat_type: 'group',
  chat_id: group,
  sender_type: 'user',
  sender_id: 'ou_testSender',
  message_id: 'om_testMention',
  create_time: String(start + 1000),
  mentions: [{ id: auth.ownerId }]
}
const card = {
  type: CARD_EVENT_KEY,
  chat_id: group,
  operator_id: mention.sender_id,
  message_id: 'om_testCard',
  event_id: 'test-click',
  action_tag: 'button',
  action_value: '{"choice":"accept"}',
  timestamp: String(start),
  token: 'private-token',
  card_content: 'private-body'
}

function fixture(t) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: start })
  const root = mkdtempSync(join(tmpdir(), 'bot-recovery-'))
  const state = openState(join(root, '.bridge'), true)
  const controller = new AbortController()
  const { signal } = controller
  const consumers = new Map()
  let nextPid = 100
  const logs = []
  const log = (line) => logs.push(line)
  function spawn(entry, args) {
    const key = args[4]
    assert.deepEqual(args.slice(0, 8), ['--profile', config.profile, 'event', 'consume', key, '--as', 'bot', '--jq'])
    assert.doesNotMatch(args[8], /token|content/)
    const child = Object.assign(new EventEmitter(), {
      pid: nextPid++,
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough()
    })
    child.stdin.on('finish', () => {
      child.stdout.end()
      child.stderr.end()
      child.emit('close', 0)
    })
    consumers.set(key, child)
    return child
  }
  const send = (input) => consumers.get(input.type).stdout.write(`${JSON.stringify(input)}\n`)
  const status = (line, key = eventKey) => consumers.get(key).stderr.write(`${line}\n`)
  const advance = async (ms) => {
    t.mock.timers.tick(ms)
    await settle()
  }
  async function run(lark, fields = {}, routes = [route]) {
    const options = configure({ sources: [{ ...config, ...fields }], routes, batchQuietSeconds: 0 })
    const source = createBotSource({ entry: 'fixture', config: options.botSource, lark, state, signal, spawn, log })
    await source.init()
    const checker = createChecker({ source, state, signal, routes: options.routes, log })
    const listening = checker.listen()
    t.after(async () => {
      controller.abort()
      await listening
      state.close()
      rmSync(root, { recursive: true, force: true })
    })
    assert.deepEqual([...consumers.keys()], [eventKey])
    status(`[event] ready event_key=${eventKey}`)
    await settle()
  }
  return { state, run, send, status, logs, advance, root, signal, consumers }
}

test('a live consumer reports socket loss, polls as bot and closes the gap only after a final pass', async (t) => {
  const { state, run, send, status, advance, signal, logs } = fixture(t)
  const requests = []
  const lark = createLark({
    entry: 'fixture',
    profile: config.profile,
    bot: true,
    signal,
    invoke: async (entry, args) => {
      if (args[2] === 'event') {
        assert.deepEqual(args, ['--profile', config.profile, 'event', 'status', '--current', '--json'])
        const consumers = [{ pid: 100, event_key: eventKey, received: 2, dropped: 0 }]
        return { code: 0, stdout: JSON.stringify({ apps: [{ status: 'running', consumers }] }) }
      }
      const path = args[4]
      assert.deepEqual(args.slice(0, 7), ['--profile', config.profile, 'api', 'GET', path, '--as', 'bot'])
      const params = JSON.parse(args[8])
      assert.doesNotMatch(args[10], /content|body/)
      const reply = { ok: true, identity: 'bot' }
      if (path === '/open-apis/bot/v3/info') reply.open_id = auth.ownerId
      else if (path === '/open-apis/im/v1/chats') {
        reply.data = params.page_token
          ? { items: [group], has_more: false }
          : { items: [], has_more: true, page_token: 'groups' }
      } else {
        assert.equal(path, '/open-apis/im/v1/messages')
        assert.equal(params.only_thread_root_messages, 'false')
        const id = params.container_id
        requests.push([id, params.page_token])
        const row = { ...mention, chat_id: id, sender: { id: mention.sender_id, sender_type: 'user' } }
        if (id === dm)
          reply.data = { items: [{ ...row, mentions: [], message_id: 'om_missedPrivate' }], has_more: false }
        else if (!params.page_token)
          reply.data = {
            items: [
              row,
              { ...row, mentions: [], message_id: 'om_other' },
              { ...row, message_id: 'om_deleted', deleted: true }
            ],
            has_more: true,
            page_token: 'messages'
          }
        else reply.data = { items: [{ ...row, message_id: 'om_missedGroup' }], has_more: false }
      }
      return { code: 0, stdout: JSON.stringify(reply) }
    }
  })
  await run(lark)
  send({ ...mention, chat_id: dm, chat_type: 'p2p', message_id: 'om_knownPrivate', mentions: [] })
  send(mention)
  status('[source] feishu-websocket: disconnected (private details)')
  await advance(45_000)
  assert.equal(requests.length, 0)
  status('[source] feishu-websocket: reconnecting (attempt 2)')
  await advance(15_000)
  assert.deepEqual(requests, [
    [dm, undefined],
    [group, undefined],
    [group, 'messages']
  ])
  assert.equal(state.get('botConnection').mode, 'polling')
  assert.equal(state.counts(route.name).queued, 4)
  await advance(30_000)
  assert.equal(requests.length, 6)
  status('[source] feishu-websocket: connected')
  send({ ...mention, message_id: 'om_missedGroup' })
  await advance(15_000)
  assert.equal(requests.length, 9)
  assert.equal(state.counts(route.name).queued, 4)
  const result = connectionCheck(state.get('botConnection'), config.profile, Date.now())
  assert.equal(result.mode, 'stream')
  assert.equal(result.lastStreamAt, new Date(start + 90_000).toISOString())
  assert.equal(result.lastPollAt, new Date(start + 105_000).toISOString())
  await advance(90_000)
  assert.equal(requests.length, 9)
  assert.doesNotMatch(logs.join(' '), /private details/)
})

test('cached identity allows immediate intake and repeated failures start restricted polling', async (t) => {
  const { state, run, send, advance, logs } = fixture(t)
  state.set('identity', auth)
  let attempts = 0
  const calls = []
  await run(
    {
      async botIdentity() {
        if (++attempts < 3) throw new LarkError('private diagnostic')
        return auth
      },
      async list({ chatId }) {
        calls.push(chatId)
        return { messages: [] }
      }
    },
    { allowedChats: [group], includeDirect: false }
  )
  send(mention)
  assert.ok(state.has(mention.message_id))
  await advance(15_000)
  assert.equal(state.get('botConnection').mode, 'polling')
  await advance(15_000)
  assert.equal(state.get('botConnection').mode, 'stream')
  assert.deepEqual(calls, [group, group])
  assert.doesNotMatch(logs.join(' '), /private diagnostic/)
})

test('a failed history page and another disconnect during catch-up preserve the window across restart', async () => {
  let time = start
  const state = new Map()
  const signal = new AbortController().signal
  let attempt = 0
  const lark = {
    async list({ pageToken, start: from }) {
      assert.ok(from <= start)
      if (!pageToken) return { messages: [], nextPage: 'next' }
      if (++attempt === 1) throw new LarkError('denied', 'permissions')
      if (attempt === 2) recovery.mark('retrying')
      return { messages: [] }
    }
  }
  const create = () =>
    createRecovery({ state, config: { ...config, allowedChats: [group] }, signal, lark, now: () => time, log() {} })
  let recovery = create()
  recovery.mark('ready')
  recovery.mark('retrying')
  time += 60_000
  await recovery.tick()
  assert.equal(state.get('botConnection').pollError, 'permissions')
  assert.equal(state.get('botConnection').since, start)
  recovery = create()
  recovery.mark('ready')
  await recovery.tick()
  assert.equal(state.get('botConnection').since, start)
  recovery.mark('ready')
  time += 15_000
  await recovery.tick()
  assert.equal(state.get('botConnection').since, null)
  assert.equal(state.get('botConnection').mode, 'stream')
})

test('opt-in card callbacks are filtered and deduplicated by click, independent of the original message', async (t) => {
  const { run, state, status, send, logs, root, signal } = fixture(t)
  assert.throws(() => configure({ sources: [{ ...config, cardActions: 1 }] }), /cardActions/)
  assert.equal(cardMessage(card, auth, { allowedChats: [] }), undefined)
  assert.equal(cardMessage({ ...card, operator_id: auth.ownerId }, auth, {}), undefined)
  assert.equal(cardMessage(card, auth, { includeDirect: false }, true), undefined)
  await run({ botIdentity: async () => auth }, { cardActions: true, allowedChats: [group] })
  status(`[event] ready event_key=${CARD_EVENT_KEY}`, CARD_EVENT_KEY)
  send(card)
  send(card)
  send({ ...card, event_id: 'second' })
  send({ ...card, chat_id: dm, event_id: 'other' })
  send({ ...mention, message_id: card.message_id })
  const rows = state.pending(route.name)
  assert.equal(rows.length, 3)
  assert.equal(rows[0].event.card_message_id, card.message_id)
  assert.equal(rows[0].event.action.action_value, card.action_value)
  assert.doesNotMatch(JSON.stringify([logs, rows]), /private-token|private-body/)
  writeFileSync(
    join(root, 'config.local.json'),
    JSON.stringify({ sources: [{ ...config, cardActions: true }], routes: [route] })
  )
  const report = await doctor({
    root,
    signal,
    platform: 'linux',
    resolveEntry: () => 'fixture',
    makeLark: () => ({}),
    readBotConnection: (key = 'botConnection') => state.get(key),
    readUnexpectedErrors: () => 0,
    makeOrcaWaker: () => ({ check: () => undefined })
  })
  assert.equal(report.checks.find(({ id }) => id === 'bot_card_connection').status, 'ready')
  assert.equal(report.checks.find(({ id }) => id === 'bot_connection').mode, 'stream')
})

test('webhook batches expose the source card ID but keep callback values local', async (t) => {
  const { run, state, status, send, signal } = fixture(t)
  const name = 'metadata'
  await run({ botIdentity: async () => auth }, { cardActions: true }, [
    { name, webhookUrl: 'https://hooks.orca.dev/hooks/wh_fixture/fixture_key' }
  ])
  status(`[event] ready event_key=${CARD_EVENT_KEY}`, CARD_EVENT_KEY)
  send(card)
  send({ ...card, event_id: 'second' })
  const payloads = []
  const checker = createChecker({
    signal,
    state,
    source: {},
    batch: configure({ batchQuietSeconds: 0 }).batch,
    log() {},
    routes: [
      {
        name,
        post: async (payload) => {
          payloads.push(payload)
          return { ok: true }
        }
      }
    ]
  })
  await checker.flush()
  assert.equal(payloads[0].count, 2)
  assert.equal(payloads[0].card_message_id, card.message_id)
  assert.doesNotMatch(JSON.stringify(payloads), /accept|private-token|private-body/)
})

const historyRow = (id, time, chat = group) => ({
  message_id: id,
  chat_id: chat,
  create_time: String(time),
  sender: { id: mention.sender_id, sender_type: 'user' },
  mentions: chat === group ? [{ id: auth.ownerId }] : []
})

test('healthy streams recheck recent mentions and known DMs without duplicating or reacting to old messages', async (t) => {
  const { run, send, state, advance } = fixture(t)
  for (const value of [null, 0, 59, 3601, '60', 120.5]) {
    assert.throws(() => configure({ sources: [{ ...config, recheckSeconds: value }] }), /recheckSeconds/)
  }
  const requests = []
  const reactions = []
  const lark = {
    botIdentity: async () => auth,
    addReaction: async (id) => reactions.push(id),
    async list({ chatId, start: from, end }) {
      requests.push({ chatId, from, end })
      const messages =
        chatId === group
          ? [
              historyRow(mention.message_id, start + 1000),
              historyRow('om_silent', start + 5000),
              { ...historyRow('om_unrelated', start + 2000), mentions: [] }
            ]
          : [historyRow('om_silentPrivate', start + 3000, dm)]
      return { messages }
    }
  }
  await run(lark, { recheckSeconds: 60, allowedChats: [group], ackReaction: true })
  send(mention)
  send({ ...mention, chat_id: dm, chat_type: 'p2p', message_id: 'om_firstPrivate' })
  await advance(45_000)
  assert.equal(requests.length, 0)
  await advance(15_000)
  assert.deepEqual(
    requests.map(({ chatId }) => chatId),
    [dm, group]
  )
  assert.equal(state.get('botConnection').mode, 'stream')
  assert.equal(state.get('botConnection').lastRecheckAt, start + 60_000)
  assert.equal(state.has('om_silent'), true)
  assert.equal(state.has('om_silentPrivate'), true)
  assert.equal(state.has('om_unrelated'), false)
  send({ ...mention, message_id: 'om_silent' })
  await advance(60_000)
  assert.equal(requests.length, 4)
  assert.equal(requests[2].from, start)
  assert.equal(state.counts(route.name).queued, 4)
  assert.deepEqual(reactions, [mention.message_id, 'om_firstPrivate'])
})

test('group enumeration and paginated history share a rolling request limit', async (t) => {
  const { run, state, advance } = fixture(t)
  const requests = []
  const lark = {
    botIdentity: async () => auth,
    async botGroups() {
      requests.push(Date.now())
      return { items: [group] }
    },
    async list({ pageToken }) {
      requests.push(Date.now())
      const page = Number(pageToken ?? 1)
      return { messages: [], nextPage: page < 10 ? String(page + 1) : null }
    }
  }
  await run(lark, { recheckSeconds: 60 })
  await advance(60_000)
  assert.equal(requests.length, 5)
  await advance(4999)
  assert.equal(requests.length, 5)
  await advance(1)
  assert.equal(requests.length, 10)
  await advance(5000)
  assert.equal(requests.length, 11)
  assert.equal(state.get('botConnection').lastRecheckAt, start + 70_000)
  for (let index = 5; index < requests.length; index++) assert.ok(requests[index] - requests[index - 5] >= 5000)
})

test('a disconnect interrupts a long backfill and the daemon resumes it after closing the gap', async (t) => {
  const { state, run, status, advance } = fixture(t)
  const from = start - 3_600_000
  const calls = []
  const lark = {
    botIdentity: async () => auth,
    async list({ start: left, pageToken }) {
      calls.push([left, pageToken])
      if (left !== from || pageToken) return { messages: [] }
      if (calls.length === 1) status('[source] feishu-websocket: disconnected')
      return { messages: [historyRow('om_beforeDisconnect', from)], nextPage: 'more' }
    }
  }
  await run(lark, { allowedChats: [group] })
  state.queueBotBackfill(config.profile, from, start)
  await advance(15_000)
  assert.equal(state.get('botBackfill').status, 'pending')
  assert.equal(calls.length, 1)
  status('[source] feishu-websocket: connected')
  await advance(15_000)
  assert.equal(state.get('botConnection').mode, 'stream')
  assert.notEqual(calls[1][0], from)
  await advance(15_000)
  assert.deepEqual(calls.slice(2), [
    [from, undefined],
    [from, 'more']
  ])
  assert.equal(state.get('botBackfill').status, 'complete')
  assert.equal(state.counts(route.name).queued, 1)
})

test('CLI queues an exact time range alongside a running daemon and retries partial reads without duplicates', async (t) => {
  const { root, run, state, advance } = fixture(t)
  const from = start - 3_600_000
  const to = start - 1_800_000
  const iso = (time) => new Date(time).toISOString()
  const command = (left, right) =>
    spawnSync(process.execPath, ['cli.mjs', 'backfill', '--from', left, '--to', right], {
      encoding: 'utf8',
      timeout: 10000,
      windowsHide: true,
      env: { ...process.env, MESSAGE_HUB_HOME: root }
    })
  const fields = { allowedChats: [group] }
  writeFileSync(
    join(root, 'config.local.json'),
    JSON.stringify({ sources: [{ ...config, ...fields }], routes: [route] })
  )
  let failed = false
  const lark = {
    botIdentity: async () => auth,
    async list({ start: left, end: right, pageToken }) {
      assert.deepEqual([left, right], [from, to])
      if (pageToken && !failed) {
        failed = true
        throw new LarkError('fixture error')
      }
      if (pageToken) return { messages: [historyRow('om_last', to - 1)] }
      return {
        messages: [historyRow('om_old', from - 1), historyRow('om_first', from), historyRow('om_after', to)],
        nextPage: 'next'
      }
    }
  }
  await run(lark, fields)
  assert.equal(command('bad', iso(to)).status, 1)
  assert.equal(command(iso(to), iso(from)).status, 1)
  const result = command(iso(from), iso(to))
  assert.equal(result.status, 0, result.stderr)
  assert.equal(command(iso(from), iso(to)).status, 0)
  assert.equal(command(iso(from + 1), iso(to)).status, 1)
  const request = state.get('botBackfill')
  assert.deepEqual(request, { profile: config.profile, start: from, end: to, status: 'pending' })
  await advance(15_000)
  assert.equal(state.get('botBackfill').status, 'failed')
  assert.equal(state.counts(route.name).queued, 1)
  state.queueBotBackfill(config.profile, from, to)
  await advance(15_000)
  assert.equal(state.get('botBackfill').status, 'complete')
  assert.deepEqual(
    state.pending(route.name).map(({ event }) => event.message_id),
    ['om_first', 'om_last']
  )
  assert.equal(state.get('botConnection').since, null)
})

test('a stalled consumer is restarted after three probes, preserving other consumers and the recovery warning', async (t) => {
  const { run, state, advance, status, consumers, logs, root, signal } = fixture(t)
  let received = 0
  const lark = {
    botIdentity: async () => auth,
    list: async () => ({ messages: [] }),
    async eventStatus() {
      return {
        running: true,
        consumers: [
          { event_key: eventKey, pid: 777, received: 500, dropped: 0 },
          { event_key: eventKey, pid: consumers.get(eventKey).pid, received, dropped: 0 },
          { event_key: CARD_EVENT_KEY, pid: consumers.get(CARD_EVENT_KEY).pid, received: 0, dropped: 0 }
        ]
      }
    }
  }
  const fields = { allowedChats: [group], cardActions: true }
  await run(lark, fields)
  status(`[event] ready event_key=${CARD_EVENT_KEY}`, CARD_EVENT_KEY)
  const original = consumers.get(eventKey)
  const other = consumers.get(CARD_EVENT_KEY)
  for (let i = 0; i < 3; i++) await advance(60_000)
  assert.equal(original.stdin.writableEnded, false)
  received = 1
  await advance(60_000)
  await advance(60_000)
  assert.equal(original.stdin.writableEnded, false)
  await advance(60_000)
  assert.equal(original.stdin.writableEnded, true)
  assert.equal(other.stdin.writableEnded, false)
  assert.equal(logs.filter((line) => line.includes('正在重拉')).length, 1)
  writeFileSync(
    join(root, 'config.local.json'),
    JSON.stringify({ sources: [{ ...config, ...fields }], routes: [route] })
  )
  const report = await doctor({
    root,
    signal,
    platform: 'linux',
    resolveEntry: () => 'fixture',
    makeLark: () => ({}),
    readBotConnection: (key = 'botConnection') => state.get(key),
    readUnexpectedErrors: () => 0,
    makeOrcaWaker: () => ({ check: () => undefined })
  })
  const check = report.checks.find(({ id }) => id === 'bot_connection')
  assert.equal(check.ok, false)
  assert.equal(check.probe.lastRestart.key, eventKey)
  assert.match(check.next, /持续没有输出/)
  await advance(1000)
  assert.notEqual(consumers.get(eventKey), original)
  assert.equal(consumers.get(CARD_EVENT_KEY), other)
  status(`[event] ready event_key=${eventKey}`)
  received = 0
  await advance(60_000)
  const recovered = state.get('botConnection')
  assert.equal(recovered.mode, 'stream')
  assert.deepEqual(recovered.probe.problems, [])
  assert.equal(recovered.probe.lastRestart.at, start + 360_000)
})

test('timed out probes and missing registrations affect only owned handles, stale samples are discarded', async () => {
  let status
  const reports = []
  const restarted = []
  const watchdog = createWatchdog({
    lark: { eventStatus: async () => status() },
    now: () => start,
    log() {},
    signal: new AbortController().signal,
    report: (report) => reports.push(report),
    resolvePid: async (child) => child.pid + 1
  })
  const registration = watchdog.register(eventKey, { pid: 100 }, () => restarted.push('original'))
  status = () => {
    throw new LarkError('private timeout detail')
  }
  await watchdog.probe()
  await watchdog.probe()
  status = () => ({ running: true, consumers: [{ event_key: eventKey, pid: 101, received: 0, dropped: 0 }] })
  await watchdog.probe()
  assert.deepEqual(reports.at(-1).problems, [])
  status = () => ({ running: true, consumers: [{ event_key: eventKey, pid: 999, received: 0, dropped: 0 }] })
  await watchdog.probe()
  await watchdog.probe()
  const probe = watchdog.probe()
  registration.close()
  watchdog.register(eventKey, { pid: 200 }, () => restarted.push('replacement'))
  await probe
  assert.deepEqual(restarted, [])
  for (let i = 0; i < 3; i++) await watchdog.probe()
  assert.deepEqual(restarted, ['replacement'])
  assert.doesNotMatch(JSON.stringify(reports), /private|999/)
})
