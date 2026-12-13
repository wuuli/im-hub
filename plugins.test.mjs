import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { configure } from './config.mjs'
import { channelTarget } from './updates.mjs'
import { createLarkSource } from './sources/lark-cli/index.mjs'
import { webhookWaker } from './wakers/webhook/index.mjs'
import { orcaSendWaker } from './wakers/orca-send/index.mjs'
import { inboxWaker } from './wakers/orca-inbox/index.mjs'
import { openState } from './state.mjs'

const auth = { ownerId: 'ou_fakeAccount', brand: 'feishu' }
const signal = new AbortController().signal

test('source contract returns body-free identities and commits completed search windows', async () => {
  const client = { auth: async () => auth, search: async (type) => ({ nextPage: null,
    messages: type === 'direct_message' ? [{ message_id: 'om_fakeContract', chat_id: 'oc_fakeDM',
      sender: { sender_type: 'user', id: 'ou_fakeSender' }, content: 'private fixture body', create_time: '1700000000001' }] : [] }),
    readMessages: async (ids) => ids, readContext: async (id, n) => [id, n], findChats: async (query) => [query] }
  const source = createLarkSource({ lark: client })
  assert.equal(source.id, 'feishu')
  assert.equal(source.type, 'lark-cli')
  assert.deepEqual(source.capabilities, { mentions: true, direct: true, watch_chat: true, watch_thread: true,
    read: true, context: true, resolve: true, realtime: false, doc_comments: false })
  assert.deepEqual(await source.init(), auth)
  assert.deepEqual(await source.health(), auth)
  const round = { auth, cursor: 1700000000000, baseline: 1700000000000, checked: 1700000001000 }
  const { events: [message], cursors } = await source.poll(round)
  assert.equal(cursors.time, round.checked)
  assert.deepEqual([message.source, message.account, message.id, message.key, message.kind],
    ['feishu', auth.ownerId, 'om_fakeContract', 'feishu:om_fakeContract', 'direct'])
  assert.deepEqual(message.conversation, { kind: 'dm', id: 'oc_fakeDM', parent: null })
  assert.deepEqual(message.sender, { id: 'ou_fakeSender', is_self: false, is_bot: false })
  assert.doesNotMatch(JSON.stringify(message), /private fixture body|content/)
  assert.deepEqual(await source.poll(round), { events: [], cursors: { done: true } })
  assert.deepEqual(await source.read([message.id]), [message.id])
  assert.deepEqual(await source.context(message.conversation, 3), ['oc_fakeDM', 3])
  assert.deepEqual(await source.resolve('fixture'), ['fixture'])
  source.close()
})

test('built-in wakers accept the same batch and return an explicit delivery outcome', async () => {
  const wakers = [webhookWaker(async () => ({ ok: false, retry: true })),
    orcaSendWaker({ entry: 'fake', target: { bot: 'bot:fake' }, signal, timeout: 1000,
      invoke: async () => ({ stdout: '{}' }) }), inboxWaker({ run: async () => ({ accepted: true, runId: 'fake-run' }) })]
  assert.deepEqual(wakers.map((waker) => waker.id), ['webhook', 'orca-send', 'orca-inbox'])
  for (const waker of wakers) {
    for (const method of ['check', 'deliver', 'verify']) assert.equal(typeof waker[method], 'function')
    assert.deepEqual(Object.keys(waker.capabilities).sort(), ['batch_max', 'carries_body', 'receipt', 'verify'])
    const result = await waker.deliver({ route: 'fake', payload: {}, messages: [], context: null, automationId: 'fake' })
    assert.equal(result.ok, waker.id === 'orca-inbox')
    if (result.ok) assert.deepEqual(result.receipt, { runId: 'fake-run' })
    else { assert.equal(result.retryable, waker.id === 'webhook'); assert.equal(result.ambiguous, false) }
  }
})

test('single equivalent source config preserves the top-level profile', () => {
  const source = { id: 'feishu', type: 'lark-cli', profile: 'fake' }
  assert.deepEqual(configure({ sources: [source] }), configure({ larkProfile: 'fake' }))
  for (const sources of [[], [source, source], [{ ...source, id: 'other' }], [{ ...source, type: 'other' }]]) {
    assert.throws(() => configure({ sources }))
  }
  assert.throws(() => configure({ sources: [source], larkProfile: 'other' }))
})

test('next selects the highest eligible release while beta never reads next', () => {
  for (const [tags, expected] of [
    [{ next: '1.0.0-alpha.1', beta: '0.9.0-beta.1', latest: '0.9.0' }, '1.0.0-alpha.1'],
    [{ next: '1.0.0-alpha.1', beta: '1.0.0-beta.1', latest: '0.9.0' }, '1.0.0-beta.1'],
    [{ next: '1.0.0-alpha.9', beta: '1.0.0-beta.9', latest: '1.0.0' }, '1.0.0']]) {
    assert.equal(channelTarget(tags, 'next'), expected)
  }
  assert.equal(channelTarget({ get next() { throw new Error('unexpected next read') }, latest: '1.0.0' }, 'beta'), '1.0.0')
})

test('previous release can resume, deliver and advance an upgraded database before a second upgrade', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'message-hub-rollback-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  // Run the actual old store, including its schema initialization and all writes.
  for (const file of ['state.mjs', 'subscriptions.mjs']) {
    const revision = 'e8a46534b47320d4df907b8e29dfcdc593c67110'
    writeFileSync(join(dir, file), execFileSync('git', ['show', `${revision}:${file}`]))
  }
  const old = await import(pathToFileURL(join(dir, 'state.mjs')))
  const event = (id) => ({ type: 'mentioned', chat_id: 'oc_fakeRollback', message_id: id, time: new Date(1).toISOString() })
  const first = event('om_fakeOld'), next = event('om_fakeNew'), last = event('om_fakeRollback')
  function admit(state, events, at) { state.admit(events, at, [], () => ['default'], at) }
  let state = old.openState(dir, true)
  try { state.initialize(1, auth); admit(state, [first], 2) } finally { state.close() }
  state = openState(dir, true)
  try {
    assert.equal(state.get('feishu:cursor'), 2)
    admit(state, [first, next], 3)
    assert.equal(state.counts().queued, 2)
  } finally { state.close() }
  state = old.openState(dir, true)
  try {
    assert.equal(state.get('cursor'), 3)
    assert.ok(state.has(next.message_id))
    assert.ok(state.beginAttempt(4, [next], 150, true))
    state.deliver('default', 4, [next])
    admit(state, [first, next, last], 5)
    assert.equal(state.counts().queued, 2)
  } finally { state.close() }
  state = openState(dir, true)
  try {
    assert.equal(state.get('feishu:cursor'), 5)
    assert.ok(state.has(last.message_id))
    assert.equal(state.counts().delivered, 1)
  } finally { state.close() }
  const db = new DatabaseSync(join(dir, 'state.sqlite'), { readOnly: true })
  try {
    for (const table of ['messages', 'seen_messages']) {
      assert.deepEqual(db.prepare(`SELECT key FROM ${table} ORDER BY rowid`).all().map((row) => row.key),
        [first, next, last].map((row) => `feishu:${row.message_id}`))
    }
  } finally { db.close() }
})
