// Cloud document comment notices for the bot: comments or replies that mention it and, optionally,
// later replies in a comment thread it was mentioned in. The event carries IDs only; the delivery
// reads the comment text, quote, title and author name when it posts.
import { setTimeout as sleep } from 'node:timers/promises'
import { hubMessage } from '../../message.mjs'
import { isoTime, messageTime } from '../lark-cli/events.mjs'
import { isOpenId } from '../lark-cli/lark.mjs'

export const COMMENT_EVENT_KEY = 'drive.notice.comment_add_v1'
export const COMMENT_FIELDS = '{type,event_id,timestamp,file_token,file_type,comment_id,reply_id,notice_type,' +
  'is_mentioned,from_open_id,from_user_type}'
export const COMMENT_FILE_TYPES = ['doc', 'docx', 'sheet', 'file', 'slides', 'wiki']
const isToken = (value) => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value)

// The comment thread a notice belongs to, shared by the comment and all of its replies.
export const commentThread = ({ file_token, comment_id }) => `doc:${file_token}:${comment_id}`

export function commentMessage(input, auth) {
  if (input?.type !== COMMENT_EVENT_KEY || !isOpenId(input.from_open_id) || input.from_open_id === auth.ownerId ||
      (input.from_user_type != null && input.from_user_type !== 'user') || !COMMENT_FILE_TYPES.includes(input.file_type) ||
      ![input.file_token, input.comment_id, input.reply_id].every(isToken) ||
      !['add_comment', 'add_reply'].includes(input.notice_type) || typeof input.is_mentioned !== 'boolean') return
  // Feishu sends unmentioned notices only for replies in threads the bot takes part in.
  if (!input.is_mentioned && input.notice_type !== 'add_reply') return
  const time = messageTime(input.timestamp)
  if (!Number.isFinite(time)) return
  return hubMessage({
    type: input.is_mentioned ? 'bot_doc_comment' : 'bot_doc_comment_reply',
    // The reply ID names the notice: an added comment carries its first reply, which holds the comment body.
    message_id: `doc_${input.reply_id}`,
    file_token: input.file_token, file_type: input.file_type, comment_id: input.comment_id, reply_id: input.reply_id,
    notice_type: input.notice_type, sender_open_id: input.from_open_id, time: isoTime(time)
  }, auth.ownerId)
}

export function createCommentListener({ consume, entry, profile, state, auth, replies = false, signal, spawn, log,
  pause = sleep, now = Date.now }) {
  let status
  let retryMs = 1000
  function mark(value) {
    status = value
    state.set('botCommentConnection', { status, profile, at: now() })
  }
  function receive(input, admit) {
    const message = commentMessage(input, auth())
    if (!message) return
    const thread = commentThread(input)
    if (message.kind === 'bot_doc_comment') {
      if (replies) state.followTopics([thread], now())
      return admit([message])
    }
    if (!replies || !state.followsTopic([thread], now())) return
    state.followTopics([thread], now())
    admit([message])
  }
  async function listen(admit, opened) {
    try {
      // Wait for the message consumer, so only one consumer starts the profile's event bus.
      await opened
      while (!signal.aborted) {
        mark('connecting')
        let readyAt
        // Each start lets lark-cli register the bot's comment notice subscription once; the call is idempotent.
        const code = await consume({ entry, profile, eventKey: COMMENT_EVENT_KEY, fields: COMMENT_FIELDS, signal, spawn, log,
          ready() {
            readyAt = now()
            mark('ready')
            log('文档评论消费进程就绪。')
          },
          receive: (input) => receive(input, admit)
        })
        if (signal.aborted) break
        if (readyAt && now() - readyAt >= 30_000) retryMs = 1000
        mark('retrying')
        log(`文档评论事件流不可用（${code ?? '连接中断'}），${retryMs / 1000} 秒后重试。`)
        await pause(retryMs, undefined, { signal })
        retryMs = Math.min(30_000, retryMs * 2)
      }
    } finally {
      mark('stopped')
    }
  }
  return { listen, heartbeat: () => status && mark(status) }
}
