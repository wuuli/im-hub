// Cloud document comment notices for the bot: comments and replies that mention it. The event carries
// IDs only; the delivery reads the comment text, quote, title and author name when it posts.
import { hubMessage } from '../../message.mjs'
import { isoTime, messageTime } from '../lark-cli/events.mjs'
import { isOpenId } from '../lark-cli/lark.mjs'

export const COMMENT_EVENT_KEY = 'drive.notice.comment_add_v1'
export const COMMENT_FIELDS = '{type,event_id,timestamp,file_token,file_type,comment_id,reply_id,notice_type,' +
  'is_mentioned,from_open_id,from_user_type}'
export const COMMENT_FILE_TYPES = ['doc', 'docx', 'sheet', 'file', 'slides', 'wiki']
const isToken = (value) => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value)

export function commentMessage(input, auth) {
  if (input?.type !== COMMENT_EVENT_KEY || !isOpenId(input.from_open_id) || input.from_open_id === auth.ownerId ||
      (input.from_user_type != null && input.from_user_type !== 'user') || !COMMENT_FILE_TYPES.includes(input.file_type) ||
      ![input.file_token, input.comment_id, input.reply_id].every(isToken) ||
      !['add_comment', 'add_reply'].includes(input.notice_type) || input.is_mentioned !== true) return
  const time = messageTime(input.timestamp)
  if (!Number.isFinite(time)) return
  return hubMessage({
    type: 'bot_doc_comment',
    // The reply ID names the notice: an added comment carries its first reply, which holds the comment body.
    message_id: `doc_${input.reply_id}`,
    file_token: input.file_token, file_type: input.file_type, comment_id: input.comment_id, reply_id: input.reply_id,
    notice_type: input.notice_type, sender_open_id: input.from_open_id, time: isoTime(time)
  }, auth.ownerId)
}
