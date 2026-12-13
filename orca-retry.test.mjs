import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createChecker } from './bridge.mjs'
import { LarkError } from './lark.mjs'
import { hubMessage } from './message.mjs'
import { orcaSendWaker } from './orca-delivery.mjs'
import { configureRoutes } from './routes.mjs'
import { openState } from './state.mjs'

const signal = new AbortController().signal
const botId = '11111111-2222-3333-4444-555555555555'
const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const home = uuid(1)
const inbox = uuid(2)
const owner = 'ou_bot'
const MINUTE = 60_000

// An Orca that records each send under its request ID and answers `request-show` from that record.
function fakeOrca() {
  const sends = []
  const recorded = new Map()
  const plan = { send: [], show: [] }
  const value = (args, flag) => {
    const inline = args.find((arg) => arg.startsWith(`--${flag}=`))
    return inline ? inline.slice(flag.length + 3) : args[args.indexOf(`--${flag}`) + 1]
  }
  const timeout = () => Object.assign(new Error('timeout'), { killed: true, signal: 'SIGTERM', code: null, stdout: '' })
  async function invoke(entry, args) {
    if (args[0] === 'bot') {
      return { stdout: JSON.stringify({ ok: true, result: { chats: [{ id: home, home: true }, { id: inbox }] } }) }
    }
    if (args[1] === 'request-show') {
      const id = value(args, 'request')
      const step = plan.show.shift()
      if (step === 'timeout') throw timeout()
      const result = step === 'pending' ? { requestId: id, state: 'pending' } :
        recorded.has(id) ? { requestId: id, state: 'completed', receipt: recorded.get(id) } : { requestId: id, state: 'absent' }
      return { stdout: JSON.stringify({ ok: true, result }) }
    }
    assert.deepEqual(args.slice(0, 2), ['orchestration', 'send'])
    const requestId = value(args, 'retry-request')
    sends.push({ chat: value(args, 'chat'), requestId })
    if (!recorded.has(requestId)) {
      recorded.set(requestId, { message: { id: `msg_${recorded.size + 1}`, run_id: 'run_unbound',
        to_handle: `orca_session_id:${value(args, 'chat')}` } })
    }
    // Orca records the send at once, but the reply can arrive after the caller stopped waiting.
    if (plan.send.shift() === 'timeout') throw timeout()
    return { stdout: JSON.stringify({ ok: true, result: recorded.get(requestId) }) }
  }
  return { invoke, sends, recorded, plan }
}

function harness(t) {
  const directory = mkdtempSync(join(tmpdir(), 'message-hub-orca-retry-'))
  const orca = fakeOrca()
  let failReads = 0
  let reads = 0
  const feishu = {
    async readMessages(ids) {
      reads += 1
      if (failReads > 0) {
        failReads -= 1
        throw new LarkError('read timed out')
      }
      return ids.map((id) => ({ message_id: id, msg_type: 'text', content: JSON.stringify({ text: `body ${id}` }),
        sender: { id: 'ou_alice', name: 'Alice' } }))
    },
    readChat: async () => ({ name: 'Review Group', topic: true, known: true })
  }
  const clock = { time: Date.parse('2026-12-14T09:00:00.000Z') }
  let state = openState(directory, true)
  t.after(() => {
    state.close()
    rmSync(directory, { recursive: true, force: true })
  })
  const logs = []
  let pending = []
  function run() {
    const [config] = configureRoutes({ routes: [{ name: 'bot-inbox', orcaBot: `bot:${botId}`, orcaInboxChat: inbox,
      types: ['bot_mentioned'] }] })
    const waker = orcaSendWaker({ entry: 'orca', target: config.orca, signal, timeout: 4000, invoke: orca.invoke,
      readMessages: feishu.readMessages, readChat: feishu.readChat })
    const route = { ...config, waker }
    const source = {
      init: async () => ({ ownerId: owner }), health: async () => ({ ownerId: owner }),
      async poll() {
        const events = pending
        pending = []
        return { events, cursors: { time: clock.time, more: false } }
      }
    }
    const checker = createChecker({ state, source, signal, now: () => clock.time, log: (line) => logs.push(line), routes: [route],
      postTimeoutMs: 4000, batch: { quietMs: 0, maxWaitMs: 0, maxMessages: 10 } })
    checker.start()
    return { checker, route }
  }
  return {
    orca, logs, clock, run,
    get reads() { return reads },
    failReads: (count) => { failReads = count },
    receive: (id) => { pending = [hubMessage({ type: 'bot_mentioned', chat_id: 'oc_topic', message_id: id, thread_id: 'omt_a',
      sender_open_id: 'ou_alice', time: new Date(clock.time).toISOString() }, owner)] },
    state: () => state,
    restart() {
      state.close()
      state = openState(directory, true)
      return run()
    }
  }
}

test('a message whose Feishu text could not be read is sent later, once, and survives a restart', async (t) => {
  const h = harness(t)
  let { checker, route } = h.run()
  await checker.poll()
  h.failReads(2)
  h.receive('om_1')
  await checker.poll()
  assert.equal(h.orca.sends.length, 0)
  assert.equal(h.state().counts('bot-inbox').unconfirmed, 1)
  assert.equal(h.state().verificationCounts('bot-inbox', h.clock.time).pending, 1)
  assert.match(h.logs.join('\n'), /飞书原文读取失败。），共 1 条，稍后重新投递/)

  // Nothing reached Orca, so a restart keeps the batch for a resend instead of failing it.
  ;({ checker, route } = h.restart())
  h.clock.time += MINUTE
  await checker.verify(route)
  assert.equal(h.orca.sends.length, 0)
  assert.match(h.logs.at(-1), /重新投递未获 Accepted 回执.*2 分钟后再试（第 1\/5 次）/)

  // Not due yet: the second try waits for the backoff.
  h.clock.time += MINUTE
  await checker.verify(route)
  assert.equal(h.reads, 2)
  h.clock.time += MINUTE
  await checker.verify(route)
  assert.equal(h.orca.sends.length, 1)
  assert.equal(h.state().counts('bot-inbox').delivered, 1)
  assert.equal(h.state().orcaReceipt('bot-inbox', 'om_1').orcaSessionId, inbox)

  // Delivered batches are never sent again.
  h.clock.time += 60 * MINUTE
  await checker.verify(route)
  assert.equal(h.orca.sends.length, 1)
})

test('a resend that never succeeds stops after five tries and is left for review', async (t) => {
  const h = harness(t)
  const { checker, route } = h.run()
  await checker.poll()
  h.failReads(100)
  h.receive('om_1')
  await checker.poll()
  for (let i = 0; i < 10; i += 1) {
    h.clock.time += 16 * MINUTE
    await checker.verify(route)
  }
  assert.equal(h.reads, 6)
  assert.equal(h.orca.sends.length, 0)
  assert.match(h.logs.at(-1), /留待人工核实/)
  const counts = h.state().verificationCounts('bot-inbox', h.clock.time)
  assert.deepEqual([counts.pending, counts.resentUnconfirmed, counts.resendFailed], [0, 0, 1])
})

test('a send whose reply timed out is checked again under its request ID until Orca answers', async (t) => {
  const h = harness(t)
  const { checker, route } = h.run()
  await checker.poll()
  h.orca.plan.send.push('timeout')
  h.receive('om_1')
  await checker.poll()
  assert.equal(h.orca.sends.length, 1)
  assert.match(h.logs.join('\n'), /Orca 命令超时/)

  // The read-only lookup itself times out, then Orca still holds the request: neither sends anything.
  h.orca.plan.show.push('timeout', 'pending')
  h.clock.time += MINUTE
  await checker.verify(route)
  assert.match(h.logs.at(-1), /重放核实未获 Accepted 回执（查询原请求失败.*2 分钟后再试（第 1\/5 次）/)
  h.clock.time += 2 * MINUTE
  await checker.verify(route)
  assert.match(h.logs.at(-1), /Orca 仍在处理原请求.*4 分钟后再试（第 2\/5 次）/)
  assert.equal(h.state().counts('bot-inbox').unconfirmed, 1)

  h.clock.time += 4 * MINUTE
  await checker.verify(route)
  assert.equal(h.orca.sends.length, 1)
  assert.equal(h.state().counts('bot-inbox').delivered, 1)
  assert.equal(h.state().orcaReceipt('bot-inbox', 'om_1').messageId, 'msg_1')
  assert.match(h.logs.at(-1), /重放核实已获 Accepted 回执/)
})

test('a timed-out send that Orca never recorded is replayed under the same request ID', async (t) => {
  const h = harness(t)
  const { checker, route } = h.run()
  await checker.poll()
  h.orca.plan.send.push('timeout')
  h.receive('om_1')
  await checker.poll()
  const [{ requestId }] = h.orca.sends
  h.orca.recorded.delete(requestId)
  h.clock.time += MINUTE
  await checker.verify(route)
  assert.deepEqual(h.orca.sends.map((send) => send.requestId), [requestId, requestId])
  assert.equal(h.state().counts('bot-inbox').delivered, 1)
})
