import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { test } from 'node:test'
import { configure } from './config.mjs'
import { createLark, LarkError } from './lark.mjs'
import { configureRoutes } from './routes.mjs'
import { createBotSource, topicReply } from './sources/lark-bot/index.mjs'
import { FOLLOW_TOPIC_MS, openState } from './state.mjs'
import { createOrcaDelivery, NO_REPLY_NOTE } from './wakers/orca-send/index.mjs'

const source = { id: 'feishu', type: 'lark-bot', profile: 'fixture' }
const auth = { ownerId: 'ou_bot', profile: 'fixture', type: 'lark-bot' }
const appId = 'cli_fixtureApp'
let sequence = 0

// A receive_v1 line as the consumer prints it. `at` marks a mention of the bot.
function line({ id, thread, root, at = false, sender = 'ou_alice', senderType = 'user', chat = 'oc_group', chatType = 'group' }) {
  return { type: 'im.message.receive_v1', message_id: id, chat_id: chat, chat_type: chatType,
    create_time: String(1_800_000_000_000 + ++sequence), sender_id: sender, sender_type: senderType,
    ...(thread && { thread_id: thread }), ...(root && { root_id: root }),
    mentions: at ? [{ id: auth.ownerId }] : [{ id: 'ou_someone' }] }
}

function tempState(t) {
  const root = mkdtempSync(join(tmpdir(), 'message-hub-follow-'))
  const state = openState(root, true)
  t.after(() => {
    state.close()
    rmSync(root, { recursive: true, force: true })
  })
  return { root, state }
}

test('following topics is an opt-in boolean on the bot source and routes accept the new type', () => {
  assert.equal(configure({ sources: [source] }).botSource.followTopics, undefined)
  assert.equal(configure({ sources: [{ ...source, followTopics: true }] }).botSource.followTopics, true)
  for (const followTopics of [1, 'yes', null]) {
    assert.throws(() => configure({ sources: [{ ...source, followTopics }] }), /followTopics/)
  }
  const [route] = configureRoutes({ routes: [{ name: 'inbox', orcaBot: 'bot:fixture',
    types: ['bot_mentioned', 'bot_topic_reply'] }] })
  assert.equal(route.error, undefined)
  assert.deepEqual(route.types, ['bot_mentioned', 'bot_topic_reply'])
})

test('a topic reply is a non-mention group message from a person, inside a thread or reply chain', () => {
  const options = { allowedChats: undefined }
  const reply = topicReply(line({ id: 'om_1', thread: 'omt_a', root: 'om_r' }), auth, options)
  assert.equal(reply.kind, 'bot_topic_reply')
  assert.equal(reply.thread, 'omt_a')
  assert.equal(reply.root, 'om_r')
  assert.equal(topicReply(line({ id: 'om_2', root: 'om_r' }), auth, options).root, 'om_r')
  for (const input of [
    line({ id: 'om_3', thread: 'omt_a', root: 'om_r', at: true }), // a mention is delivered as such
    line({ id: 'om_4' }), // top level, no topic
    line({ id: 'om_5', thread: 'omt_a', root: 'om_r', sender: auth.ownerId }),
    line({ id: 'om_6', thread: 'omt_a', root: 'om_r', senderType: 'app', sender: appId }),
    line({ id: 'om_7', thread: 'omt_a', root: 'om_r', chatType: 'p2p' })
  ]) assert.equal(topicReply(input, auth, options), undefined)
  assert.equal(topicReply(line({ id: 'om_8', root: 'om_r' }), auth, { allowedChats: ['oc_other'] }), undefined)
})

test('followed topics survive a restart and lapse after a month without activity', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'message-hub-follow-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const state = openState(root, true)
  state.followTopics(['omt_a', 'om_root', 'om_root'], 1000)
  assert.equal(state.followsTopic(['omt_other', 'om_root'], 2000), true)
  assert.equal(state.followsTopic(['omt_other'], 2000), false)
  state.close()
  const reopened = openState(root, true)
  try {
    assert.equal(reopened.followsTopic(['omt_a'], 1000 + FOLLOW_TOPIC_MS), true)
    assert.equal(reopened.followsTopic(['omt_a'], 1001 + FOLLOW_TOPIC_MS), false)
    // Activity renews a topic; an older timestamp never moves it back.
    reopened.followTopics(['omt_a'], 5000)
    reopened.followTopics(['omt_a'], 10)
    assert.equal(reopened.followsTopic(['omt_a'], 5000 + FOLLOW_TOPIC_MS), true)
  } finally { reopened.close() }
})

test('the bot reads its app ID and a thread\'s senders, never message text', async () => {
  const calls = []
  const lark = createLark({ entry: 'lark', profile: 'fixture', signal: new AbortController().signal, bot: true,
    invoke: async (file, args) => {
      calls.push(args)
      if (args.includes('status')) return { code: 0, stdout: JSON.stringify({ appId, brand: 'feishu' }) }
      return { code: 0, stdout: JSON.stringify({ ok: true, identity: 'bot',
        data: { items: [{ id: appId, sender_type: 'app' }] } }) }
    } })
  assert.equal(await lark.appId(), appId)
  assert.deepEqual(calls[0], ['--profile', 'fixture', 'auth', 'status', '--json'])
  assert.deepEqual(await lark.threadSenders('omt_a', new AbortController().signal), [{ id: appId, sender_type: 'app' }])
  const args = calls[1]
  assert.deepEqual(args.slice(2, 7), ['api', 'GET', '/open-apis/im/v1/messages', '--as', 'bot'])
  assert.deepEqual(JSON.parse(args[args.indexOf('--params') + 1]),
    { container_id_type: 'thread', container_id: 'omt_a', page_size: '50', sort_type: 'ByCreateTimeDesc' })
  assert.doesNotMatch(args[args.indexOf('--jq') + 1], /content|body/)
  await assert.rejects(lark.threadSenders('oc_not_a_thread'), { kind: 'invalid' })
  const broken = createLark({ entry: 'lark', profile: 'fixture', signal: new AbortController().signal, bot: true,
    invoke: async () => ({ code: 0, stdout: JSON.stringify({ appId: 'not an app' }) }) })
  await assert.rejects(broken.appId(), { kind: 'invalid' })
})

// A consumer that prints the given lines once ready and exits when its stdin closes.
function fakeBus(lines) {
  return () => {
    const child = new EventEmitter()
    child.stdin = new PassThrough()
    child.stdout = new PassThrough()
    child.stderr = new PassThrough()
    child.kill = () => {}
    child.stdin.on('finish', () => {
      child.stdout.end()
      child.stderr.end()
      setImmediate(() => child.emit('close', 0))
    })
    child.stdin.resume()
    setImmediate(() => {
      child.stderr.write('[event] ready event_key=im.message.receive_v1\n')
      for (const input of lines) child.stdout.write(`${JSON.stringify(input)}\n`)
    })
    return child
  }
}

async function runSource(t, { followTopics, lines, threads = {} }) {
  const { state } = tempState(t)
  const controller = new AbortController()
  const checks = []
  const lark = {
    botIdentity: async () => auth,
    appId: async () => { checks.push('app'); return appId },
    threadSenders: async (thread) => { checks.push(thread); return threads[thread] ?? [] }
  }
  const admitted = []
  const logs = []
  const bot = createBotSource({ entry: 'bus', config: { ...source, followTopics }, lark, state, signal: controller.signal,
    log: (text) => logs.push(text), spawn: fakeBus(lines), pause: async () => controller.abort() })
  await bot.init()
  const listening = bot.listen((messages) => admitted.push(...messages))
  // Let the stream and the history checks settle, then stop.
  for (let i = 0; i < 50; i++) await new Promise((resolve) => setImmediate(resolve))
  controller.abort()
  await listening.catch((error) => { if (error.name !== 'AbortError') throw error })
  return { admitted, checks, logs, state }
}

test('follow-ups reach the bot in topics it was mentioned in or replied to, and nowhere else', async (t) => {
  const lines = [
    line({ id: 'om_m1', at: true }), // top-level mention in an ordinary group
    line({ id: 'om_f1', root: 'om_m1' }), // reply to it, no mention
    line({ id: 'om_f2', thread: 'omt_replied', root: 'om_r1' }), // the bot replied in this thread
    line({ id: 'om_f3', thread: 'omt_replied', root: 'om_r1' }),
    line({ id: 'om_n1', thread: 'omt_quiet', root: 'om_r2' }), // the bot never took part
    line({ id: 'om_n2', thread: 'omt_quiet', root: 'om_r2' }),
    line({ id: 'om_n3' }), // top level, no topic
    line({ id: 'om_n4', thread: 'omt_new' }), // starts its own topic: no history check
    line({ id: 'om_n5', root: 'om_m1', senderType: 'app', sender: 'cli_other' }), // another bot
    line({ id: 'om_m2', thread: 'omt_t', root: 'om_r3', at: true }),
    line({ id: 'om_f4', thread: 'omt_t', root: 'om_r3' })
  ]
  const threads = { omt_replied: [{ id: 'ou_alice', sender_type: 'user' }, { id: appId, sender_type: 'app' }],
    omt_quiet: [{ id: 'ou_alice', sender_type: 'user' }, { id: 'cli_other', sender_type: 'app' }] }
  const { admitted, checks, state } = await runSource(t, { followTopics: true, lines, threads })
  assert.deepEqual(admitted.map(({ id }) => id).sort(), ['om_f1', 'om_f2', 'om_f3', 'om_f4', 'om_m1', 'om_m2'])
  assert.deepEqual(admitted.filter(({ kind }) => kind === 'bot_topic_reply').map(({ id }) => id).sort(),
    ['om_f1', 'om_f2', 'om_f3', 'om_f4'])
  // One history read per unknown thread, shared by messages that arrive while it runs; the app ID is read once.
  assert.deepEqual(checks.sort(), ['app', 'omt_quiet', 'omt_replied'])
  assert.equal(state.followsTopic(['omt_replied'], Date.now()), true)
  assert.equal(state.followsTopic(['omt_quiet'], Date.now()), false)
})

test('without the option the source keeps delivering only mentions and direct messages', async (t) => {
  const lines = [line({ id: 'om_m1', at: true }), line({ id: 'om_f1', root: 'om_m1' }),
    line({ id: 'om_f2', thread: 'omt_replied', root: 'om_r1' })]
  const { admitted, checks, state } = await runSource(t, { followTopics: undefined, lines,
    threads: { omt_replied: [{ id: appId, sender_type: 'app' }] } })
  assert.deepEqual(admitted.map(({ id }) => id), ['om_m1'])
  assert.deepEqual(checks, [])
  assert.equal(state.followsTopic(['om_m1'], Date.now()), false)
})

test('a failed history read skips the follow-up and is logged without message data', async (t) => {
  const { state } = tempState(t)
  const controller = new AbortController()
  const logs = []
  const admitted = []
  const bot = createBotSource({ entry: 'bus', config: { ...source, followTopics: true }, state, signal: controller.signal,
    lark: { botIdentity: async () => auth, appId: async () => appId,
      threadSenders: async () => { throw new LarkError('飞书未返回完整的消息列表。', 'invalid') } },
    log: (text) => logs.push(text), spawn: fakeBus([line({ id: 'om_f', thread: 'omt_x', root: 'om_r' })]),
    pause: async () => controller.abort() })
  await bot.init()
  const listening = bot.listen((messages) => admitted.push(...messages))
  for (let i = 0; i < 30; i++) await new Promise((resolve) => setImmediate(resolve))
  controller.abort()
  await listening.catch(() => {})
  assert.deepEqual(admitted, [])
  assert.ok(logs.some((text) => text.includes('话题跟帖未能核对')))
  assert.ok(logs.some((text) => text.includes('飞书未返回完整的消息列表')))
  assert.doesNotMatch(logs.join(' '), /omt_x|om_f/)
})

const botId = '11111111-2222-3333-4444-555555555555'
const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`

function fakeOrca() {
  const sends = []
  let next = 100
  const value = (args, flag) => {
    const inline = args.find((arg) => arg.startsWith(`--${flag}=`))
    return inline ? inline.slice(flag.length + 3) : args[args.indexOf(`--${flag}`) + 1]
  }
  const open = new Set()
  return { sends, open, async invoke(entry, args) {
    if (args[0] === 'bot') return { stdout: JSON.stringify({ ok: true, result: { chats: [...open].map((id) => ({ id })) } }) }
    const send = { chat: value(args, 'chat'), subject: value(args, 'subject'), body: value(args, 'body') }
    sends.push(send)
    const chat = send.chat === 'new' ? uuid(next++) : send.chat
    open.add(chat)
    return { stdout: JSON.stringify({ ok: true, result: { message: { id: `msg_${sends.length}`, to_handle: `orca_session_id:${chat}` } } }) }
  } }
}

function conversationsMap() {
  const map = new Map()
  return { map, get: (key) => map.get(key), set(key, chatId, expected) {
    if ((map.get(key) ?? null) !== expected) return false
    map.set(key, chatId)
    return true
  } }
}

const plainGroup = { name: 'Plain Group', topic: false, known: true }
const topicGroup = { name: 'Topic Group', topic: true, known: true }
let requests = 0

function delivery(orca, conversations) {
  const texts = new Map()
  return { texts, ...createOrcaDelivery({ entry: 'orca', target: { bot: `bot:${botId}`, perConversation: true },
    signal: new AbortController().signal, timeout: 4000, invoke: orca.invoke, conversations,
    readChat: async (chat) => ({ oc_plain: plainGroup, oc_topic: topicGroup })[chat],
    readMessages: async (ids) => ids.map((id) => ({ message_id: id, msg_type: 'text', content: JSON.stringify({ text: `text ${id}` }),
      sender: { id: 'ou_alice', name: 'Alice' } })),
    newRequestId: () => `bbbbbbbb-cccc-4ddd-8eee-${String(++requests).padStart(12, '0')}` }) }
}

const event = (fields) => ({ chat_id: 'oc_plain', sender_open_id: 'ou_alice', time: '2026-12-13T08:00:00.000Z',
  message_link: 'https://applink.feishu.cn/client/chat/open?openChatId=oc_plain', ...fields })

test('a follow-up lands in the chat its topic already has and names the topic it belongs to', async () => {
  const orca = fakeOrca()
  const conversations = conversationsMap()
  const { post } = delivery(orca, conversations)

  // A top-level mention in an ordinary group goes to the group's chat; replies to it follow it there.
  const first = await post({ type: 'bot_mentioned' }, [event({ type: 'bot_mentioned', message_id: 'om_p1' })])
  const groupChat = first.receipt.orcaSessionId
  assert.equal(conversations.get('group:oc_plain'), groupChat)
  assert.equal(conversations.get('group:oc_plain:om_p1'), groupChat)

  const threaded = await post({ type: 'bot_topic_reply' }, [event({ type: 'bot_topic_reply', message_id: 'om_p2',
    thread_id: 'omt_q', root_id: 'om_p1' })])
  assert.equal(threaded.receipt.orcaSessionId, groupChat)
  assert.equal(orca.sends[1].chat, groupChat)
  assert.match(orca.sends[1].body, /发送人 Alice\n时间 2026-12-13T08:00:00.000Z\n话题跟帖 thread_id omt_q\n原消息链接 /)

  const quoted = await post({ type: 'bot_topic_reply' }, [event({ type: 'bot_topic_reply', message_id: 'om_p3', root_id: 'om_p1' })])
  assert.equal(quoted.receipt.orcaSessionId, groupChat)
  assert.match(orca.sends[2].body, /\n话题跟帖 root_id om_p1\n/)

  // Mentions keep their earlier format.
  assert.doesNotMatch(orca.sends[0].body, /话题跟帖/)
  // Every delivery tells the bot not to answer the sender.
  for (const { body } of orca.sends) assert.ok(body.endsWith(NO_REPLY_NOTE))

  // In a topic group the thread is the key, for mentions and follow-ups alike.
  const topic = await post({ type: 'bot_mentioned' }, [event({ type: 'bot_mentioned', chat_id: 'oc_topic', message_id: 'om_t1',
    thread_id: 'omt_t', root_id: 'om_t0' })])
  const followUp = await post({ type: 'bot_topic_reply' }, [event({ type: 'bot_topic_reply', chat_id: 'oc_topic',
    message_id: 'om_t2', thread_id: 'omt_t', root_id: 'om_t0' })])
  assert.notEqual(topic.receipt.orcaSessionId, groupChat)
  assert.equal(followUp.receipt.orcaSessionId, topic.receipt.orcaSessionId)
  assert.equal(orca.sends.length, 5)
})

test('a reply chain that already has its own chat keeps it', async () => {
  const orca = fakeOrca()
  const conversations = conversationsMap()
  orca.open.add(uuid(7))
  conversations.set('group:oc_plain:om_p1', uuid(7), null)
  const { post } = delivery(orca, conversations)
  const first = await post({ type: 'bot_mentioned' }, [event({ type: 'bot_mentioned', message_id: 'om_p1' })])
  assert.notEqual(first.receipt.orcaSessionId, uuid(7))
  assert.equal(conversations.get('group:oc_plain:om_p1'), uuid(7))
  const reply = await post({ type: 'bot_topic_reply' }, [event({ type: 'bot_topic_reply', message_id: 'om_p2', root_id: 'om_p1' })])
  assert.equal(reply.receipt.orcaSessionId, uuid(7))
})
