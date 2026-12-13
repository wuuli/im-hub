import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { configure, InputError } from './config.mjs'
import { createLark, LarkError } from './lark.mjs'
import { executeOperation } from './operations.mjs'
import { readArgs } from './runtime.mjs'
import { markStatus, parseMarkArgs } from './status-reactions.mjs'

const APP = 'cli_fakeSelf'
const OTHER_APP = 'cli_fakeOther'
const source = { id: 'feishu', type: 'lark-bot', profile: 'fixture' }
const signal = new AbortController().signal
const reactions = { doing: 'OnIt', done: 'DONE' }

// An in-memory Feishu: reactions per message, thread membership, and every write the bot made.
function fakeFeishu({ threads = {}, topics = {}, failures = {} } = {}) {
  const store = new Map()
  const writes = []
  let next = 0
  const fail = (name, id) => {
    const failure = failures[name]
    if (failure && (failure.id === undefined || failure.id === id)) throw failure.error
  }
  const lark = {
    async appId() { fail('appId'); return APP },
    async listReactions(id, emojiType) {
      fail('list', id)
      return (store.get(id) ?? []).filter((item) => item.emojiType === emojiType).map((item) => ({ ...item }))
    },
    async queryReactions(ids, emojiType) {
      fail('batch', ids[0])
      return {
        items: ids.filter((id) => !failures.refused?.includes(id)).map((id) => ({ id, hasMore: false,
          reactions: (store.get(id) ?? []).filter((item) => item.emojiType === emojiType).map(({ id: _, ...item }) => item) })),
        failed: ids.filter((id) => failures.refused?.includes(id)).map((id) => ({ id, reason: 'no_permission' }))
      }
    },
    async addReaction(id, emojiType) {
      fail('add', id)
      writes.push(['add', id, emojiType])
      react(id, emojiType)
    },
    async deleteReaction(id, reactionId) {
      fail('delete', id)
      const items = store.get(id) ?? []
      const item = items.find((entry) => entry.id === reactionId)
      assert.ok(item && item.operatorType === 'app' && item.operatorId === APP, 'deleted a reaction the bot did not add')
      writes.push(['delete', id, item.emojiType])
      store.set(id, items.filter((entry) => entry !== item))
    },
    async messageTopic(id) {
      fail('topic', id)
      return topics[id] ?? { threadId: Object.keys(threads).find((thread) => threads[thread].includes(id)) ?? null, rootId: null }
    },
    async threadMessageIds(threadId, limit) {
      fail('thread', threadId)
      const ids = threads[threadId] ?? []
      return { ids: ids.slice(0, limit), complete: ids.length <= limit }
    }
  }
  function react(id, emojiType, operatorId = APP, operatorType = 'app') {
    store.set(id, [...(store.get(id) ?? []), { id: `r${next += 1}`, emojiType, operatorType, operatorId }])
  }
  const on = (id) => (store.get(id) ?? []).map(({ emojiType, operatorType, operatorId }) =>
    `${emojiType}:${operatorType === 'app' && operatorId === APP ? 'self' : operatorId}`).sort()
  return { lark, react, on, writes }
}

const mark = (feishu, options) => markStatus({ lark: feishu.lark, signal, ...reactions, ...options })

test('mark arguments accept doing and done on messages and done on a thread', () => {
  assert.deepEqual(parseMarkArgs(['mark', 'doing', '--message', 'om_a']),
    { command: 'mark', action: 'doing', dryRun: false, messages: ['om_a'] })
  assert.deepEqual(parseMarkArgs(['mark', 'done', '--message', 'om_a,om_b,om_a', '--dry-run']),
    { command: 'mark', action: 'done', dryRun: true, messages: ['om_a', 'om_b'] })
  assert.deepEqual(parseMarkArgs(['mark', 'done', '--thread', 'omt_a']),
    { command: 'mark', action: 'done', dryRun: false, thread: 'omt_a' })
  assert.deepEqual(readArgs(['mark', 'done', '--thread', 'om_a']),
    { command: 'mark', action: 'done', dryRun: false, thread: 'om_a' })
  assert.equal(parseMarkArgs(['status']), undefined)
  const tooMany = Array.from({ length: 21 }, (_, i) => `om_${i}`).join(',')
  for (const args of [['mark', 'doing'], ['mark', 'doing', '--thread', 'omt_a'], ['mark', 'done', '--message', 'oc_a'],
    ['mark', 'done', '--message', 'om_a', '--thread', 'omt_a'], ['mark', 'done', '--thread', 'oc_a'],
    ['mark', 'done', '--message', tooMany], ['mark', 'done', '--message', 'om_a', '--dry-run', '--dry-run'],
    ['mark', 'done', '--message', 'om_a', '--route', 'X'], ['mark', 'undo', '--message', 'om_a']]) {
    assert.equal(parseMarkArgs(args) ?? null, null, args.join(' '))
    assert.throws(() => readArgs(args), InputError, args.join(' '))
  }
})

test('the status reactions default to OnIt and DONE and follow ackReaction and doneReaction', () => {
  const bot = (fields) => configure({ sources: [{ ...source, ...fields }] }).botSource
  assert.deepEqual([bot({}).doingReaction, bot({}).doneReaction], ['OnIt', 'DONE'])
  assert.deepEqual([bot({ ackReaction: true }).doingReaction, bot({ ackReaction: false }).doingReaction], ['OnIt', 'OnIt'])
  assert.equal(bot({ ackReaction: 'Typing' }).doingReaction, 'Typing')
  assert.equal(bot({ doneReaction: 'CheckMark' }).doneReaction, 'CheckMark')
  for (const doneReaction of ['', 'Two words', 1, true, 'x'.repeat(65), 'OnIt']) {
    assert.throws(() => configure({ sources: [{ ...source, doneReaction }] }), /doneReaction/)
  }
  assert.throws(() => configure({ sources: [{ ...source, ackReaction: 'DONE' }] }), /doneReaction/)
})

test('doing adds the in-progress reaction once and ignores the same emoji from others', async () => {
  const feishu = fakeFeishu()
  feishu.react('om_a', 'OnIt', 'ou_someone', 'user')
  feishu.react('om_a', 'OnIt', OTHER_APP)
  const first = await mark(feishu, { action: 'doing', messages: ['om_a'] })
  assert.deepEqual(first.messages, [{ message_id: 'om_a', ok: true, result: 'changed', added: ['OnIt'], removed: [] }])
  assert.equal(first.ok, true)
  const again = await mark(feishu, { action: 'doing', messages: ['om_a'] })
  assert.deepEqual(again.messages, [{ message_id: 'om_a', ok: true, result: 'unchanged' }])
  assert.deepEqual(feishu.writes, [['add', 'om_a', 'OnIt']])
})

test('done swaps only this app\'s in-progress reaction for the finished one and is idempotent', async () => {
  const feishu = fakeFeishu()
  feishu.react('om_a', 'OnIt')
  feishu.react('om_a', 'OnIt', 'ou_someone', 'user')
  feishu.react('om_a', 'DONE', OTHER_APP)
  const first = await mark(feishu, { action: 'done', messages: ['om_a', 'om_fresh'] })
  assert.deepEqual(first.messages, [
    { message_id: 'om_a', ok: true, result: 'changed', added: ['DONE'], removed: ['OnIt'] },
    { message_id: 'om_fresh', ok: true, result: 'changed', added: ['DONE'], removed: [] }
  ])
  assert.deepEqual(feishu.on('om_a'), ['DONE:cli_fakeOther', 'DONE:self', 'OnIt:ou_someone'])
  // The finished reaction goes on first, so a failed removal never leaves the message bare.
  assert.deepEqual(feishu.writes.slice(0, 2), [['add', 'om_a', 'DONE'], ['delete', 'om_a', 'OnIt']])
  const again = await mark(feishu, { action: 'done', messages: ['om_a'] })
  assert.deepEqual(again.messages, [{ message_id: 'om_a', ok: true, result: 'unchanged' }])
  assert.equal(feishu.writes.length, 3)
})

test('done on a thread converts every message carrying this app\'s reaction, from a thread or message ID', async () => {
  for (const target of ['omt_topic', 'om_reply']) {
    const feishu = fakeFeishu({ threads: { omt_topic: ['om_root', 'om_first', 'om_reply', 'om_second', 'om_other'] } })
    feishu.react('om_first', 'OnIt')
    feishu.react('om_second', 'OnIt')
    feishu.react('om_other', 'OnIt', 'ou_someone', 'user')
    const result = await mark(feishu, { action: 'done', thread: target })
    assert.equal(result.ok, true)
    assert.equal(result.thread, 'omt_topic')
    assert.equal(result.scanned, 5)
    assert.deepEqual(result.messages.map(({ message_id: id, result: outcome }) => [id, outcome]),
      [['om_first', 'changed'], ['om_second', 'changed']])
    assert.deepEqual(feishu.on('om_first'), ['DONE:self'])
    assert.deepEqual(feishu.on('om_second'), ['DONE:self'])
    assert.deepEqual(feishu.on('om_other'), ['OnIt:ou_someone'])
    const again = await mark(feishu, { action: 'done', thread: target })
    assert.deepEqual([again.ok, again.messages], [true, []])
  }
})

test('dry-run reports the plan for messages and threads without writing to Feishu', async () => {
  const feishu = fakeFeishu({ threads: { omt_topic: ['om_first', 'om_second'] } })
  feishu.react('om_first', 'OnIt')
  const thread = await mark(feishu, { action: 'done', thread: 'omt_topic', dryRun: true })
  assert.deepEqual(thread.messages, [{ message_id: 'om_first', ok: true, result: 'would_change', added: ['DONE'], removed: ['OnIt'] }])
  const doing = await mark(feishu, { action: 'doing', messages: ['om_first', 'om_second'], dryRun: true })
  assert.deepEqual(doing.messages.map(({ result }) => result), ['unchanged', 'would_change'])
  assert.deepEqual(feishu.writes, [])
})

test('a message outside any thread is handled with the root it replies to', async () => {
  const feishu = fakeFeishu({ topics: { om_reply: { threadId: null, rootId: 'om_root' } } })
  feishu.react('om_root', 'OnIt')
  const result = await mark(feishu, { action: 'done', thread: 'om_reply' })
  assert.equal(result.thread, null)
  assert.match(result.note, /不在话题里/)
  assert.deepEqual(result.messages.map(({ message_id: id }) => id), ['om_root'])
})

test('an unreadable thread explains why and writes nothing', async () => {
  const outside = Object.assign(new LarkError('lark-cli 查询失败或返回无法识别的结果。', 'transient', 'api'), { upstreamCode: 230002 })
  const feishu = fakeFeishu({ failures: { thread: { error: outside } } })
  const result = await mark(feishu, { action: 'done', thread: 'omt_hidden' })
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 230002)
  assert.match(result.error.reason, /机器人不在这条消息所在的会话里/)
  assert.match(result.error.reason, /不会为了读取而拉机器人进群/)
  assert.deepEqual(feishu.writes, [])
  const noApp = await mark(fakeFeishu({ failures: { appId: { error: new LarkError('x', 'auth') } } }), { action: 'doing', messages: ['om_a'] })
  assert.deepEqual([noApp.ok, noApp.messages], [false, []])
  assert.match(noApp.error.reason, /认证失败/)
})

test('a failed batch query falls back to single checks and refused messages are reported', async () => {
  const ids = Array.from({ length: 25 }, (_, i) => `om_m${i}`)
  const feishu = fakeFeishu({ threads: { omt_topic: ids }, failures: {
    batch: { id: 'om_m0', error: new LarkError('lark-cli 查询失败或返回无法识别的结果。', 'transient', 'api') },
    refused: ['om_m22']
  } })
  feishu.react('om_m3', 'OnIt')
  feishu.react('om_m21', 'OnIt')
  const result = await mark(feishu, { action: 'done', thread: 'omt_topic' })
  assert.equal(result.ok, false)
  assert.deepEqual(result.messages.map(({ message_id: id, result: outcome }) => [id, outcome]),
    [['om_m3', 'changed'], ['om_m21', 'changed'], ['om_m22', 'failed']])
  assert.match(result.messages[2].reason, /没有读取权限/)
})

test('a partial failure keeps what was done and the reason per message', async () => {
  const refused = Object.assign(new LarkError('lark-cli 查询失败或返回无法识别的结果。', 'transient', 'api'), { upstreamCode: 231002 })
  const feishu = fakeFeishu({ failures: { delete: { id: 'om_b', error: refused } } })
  feishu.react('om_a', 'OnIt')
  feishu.react('om_b', 'OnIt')
  const result = await mark(feishu, { action: 'done', messages: ['om_a', 'om_b'] })
  assert.equal(result.ok, false)
  assert.deepEqual(result.messages[1], { message_id: 'om_b', ok: false, result: 'failed',
    reason: '机器人没有给这条消息加表情的权限', code: 231002, added: ['DONE'], removed: [] })
  assert.equal(result.messages[0].result, 'changed')
})

test('the mark command prints JSON with the instance reactions and requires a bot source', async (context) => {
  const root = mkdtempSync(join(tmpdir(), 'message-hub-mark-'))
  context.after(() => rmSync(root, { recursive: true, force: true }))
  writeFileSync(join(root, 'config.local.json'), JSON.stringify({ sources: [{ ...source, ackReaction: 'Typing', doneReaction: 'CheckMark' }] }))
  const feishu = fakeFeishu()
  feishu.react('om_a', 'Typing')
  const lines = []
  let profile
  const code = await executeOperation({ command: 'mark', action: 'done', messages: ['om_a'], dryRun: false }, {
    root, signal, print: (line) => lines.push(line), larkClient: (config) => { profile = config.profile; return feishu.lark }
  })
  assert.equal(code, 0)
  assert.equal(profile, 'fixture')
  const output = JSON.parse(lines.join('\n'))
  assert.deepEqual(output.reactions, { doing: 'Typing', done: 'CheckMark' })
  assert.deepEqual(output.messages[0], { message_id: 'om_a', ok: true, result: 'changed', added: ['CheckMark'], removed: ['Typing'] })
  writeFileSync(join(root, 'config.local.json'), JSON.stringify({}))
  await assert.rejects(executeOperation({ command: 'mark', action: 'doing', messages: ['om_a'] }, {
    root, signal, print: () => {}, larkClient: () => assert.fail('no client without a bot source')
  }), /lark-bot/)
})

test('the lark wrapper lists, queries and deletes reactions and pages through a thread as the bot', async () => {
  const calls = []
  const replies = []
  const lark = createLark({ entry: 'fixture', profile: 'fixture', signal, bot: true, invoke: async (file, args) => {
    calls.push(args)
    return { code: 0, stdout: JSON.stringify(replies.shift()) }
  } })
  const flag = (args, name) => args[args.indexOf(name) + 1]
  const reaction = { reaction_id: 'rid-1', emoji_type: 'OnIt', operator_type: 'app', operator_id: APP }
  replies.push({ ok: true, identity: 'bot', data: { has_more: true, page_token: 'p2', items: [reaction] } },
    { ok: true, identity: 'bot', data: { has_more: false, items: [] } })
  assert.deepEqual(await lark.listReactions('om_a', 'OnIt', signal),
    [{ id: 'rid-1', emojiType: 'OnIt', operatorType: 'app', operatorId: APP }])
  assert.deepEqual(calls[0].slice(2, 5), ['im', 'reactions', 'list'])
  assert.equal(flag(calls[0], '--as'), 'bot')
  assert.deepEqual(JSON.parse(flag(calls[1], '--params')), { message_id: 'om_a', reaction_type: 'OnIt', page_size: 50, page_token: 'p2' })

  replies.push({ ok: true, identity: 'bot', data: { items: [{ message_id: 'om_a', has_more: false, reactions: [reaction] }, { message_id: 'om_x', has_more: false, reactions: [] }],
    failed: [{ message_id: 'om_b', fail_reason: 'no_permission' }] } })
  const batch = await lark.queryReactions(['om_a', 'om_b'], 'OnIt', signal)
  assert.deepEqual(batch.failed, [{ id: 'om_b', reason: 'no_permission' }])
  assert.deepEqual(batch.items.map(({ id }) => id), ['om_a'])
  assert.deepEqual(JSON.parse(flag(calls[2], '--data')), { queries: [{ message_id: 'om_a' }, { message_id: 'om_b' }], reaction_type: 'OnIt', page_size_per_message: 10 })
  await assert.rejects(lark.queryReactions(['om_a', 'om_a'], 'OnIt', signal), { kind: 'invalid' })

  replies.push({ ok: true, identity: 'bot' })
  await lark.deleteReaction('om_a', 'rid-1', signal)
  assert.deepEqual(calls[3].slice(2, 5), ['im', 'reactions', 'delete'])
  assert.deepEqual(JSON.parse(flag(calls[3], '--params')), { message_id: 'om_a', reaction_id: 'rid-1' })
  await assert.rejects(lark.deleteReaction('om_a', 'bad id', signal), { kind: 'invalid' })

  replies.push({ ok: true, identity: 'bot', data: { has_more: true, page_token: 't2', items: ['om_1', 'om_2'] } },
    { ok: true, identity: 'bot', data: { has_more: false, items: ['om_3'] } })
  assert.deepEqual(await lark.threadMessageIds('omt_a', 10, signal), { ids: ['om_1', 'om_2', 'om_3'], complete: true })
  assert.deepEqual(JSON.parse(flag(calls[5], '--params')), { container_id_type: 'thread', container_id: 'omt_a',
    sort_type: 'ByCreateTimeAsc', page_size: '50', page_token: 't2' })
  replies.push({ ok: true, identity: 'bot', data: { has_more: true, page_token: 't2', items: ['om_1', 'om_2'] } })
  assert.deepEqual(await lark.threadMessageIds('omt_a', 1, signal), { ids: ['om_1'], complete: false })

  replies.push({ ok: true, identity: 'bot', data: { items: [{ message_id: 'om_a', thread_id: 'omt_a', root_id: 'om_r' }] } })
  assert.deepEqual(await lark.messageTopic('om_a', signal), { threadId: 'omt_a', rootId: 'om_r' })
  replies.push({ ok: true, identity: 'user', data: { items: [] } })
  await assert.rejects(lark.messageTopic('om_a', signal), { kind: 'invalid' })
})
