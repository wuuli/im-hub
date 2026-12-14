import { hubMessage } from '../../message.mjs'
import { isoTime, messageTime } from '../lark-cli/events.mjs'
import { isChatId, isMessageId, isOpenId } from '../lark-cli/lark.mjs'

export const CARD_EVENT_KEY = 'card.action.trigger'
// Exclude both the delayed-update credential and the card body at the subprocess boundary.
export const CARD_FIELDS =
  '{type,event_id,timestamp,operator_id,message_id,chat_id,action_tag,action_name,' +
  'action_value,form_value,input_value,option,options,checked,timezone}'

export function cardMessage(input, auth, { allowedChats, includeDirect = true }, direct, knownGroup) {
  if (
    input?.type !== CARD_EVENT_KEY ||
    !isChatId(input.chat_id) ||
    !isMessageId(input.message_id) ||
    !isOpenId(input.operator_id) ||
    input.operator_id === auth.ownerId ||
    typeof input.event_id !== 'string' ||
    !/^[\w-]{1,128}$/.test(input.event_id) ||
    typeof input.action_tag !== 'string' ||
    !/^[\w-]{1,64}$/.test(input.action_tag)
  ) {
    return
  }
  // CLI has no chat_type on a callback. For restricted sources admit only explicitly known chats.
  if (direct && !includeDirect) return
  if (!direct && allowedChats && !allowedChats.includes(input.chat_id)) return
  if (!includeDirect && !knownGroup && !allowedChats) return
  const time = messageTime(input.timestamp)
  if (!Number.isFinite(time)) return
  const action = { tag: input.action_tag }
  for (const key of ['action_name', 'action_value', 'form_value', 'input_value', 'option', 'options', 'timezone']) {
    if (typeof input[key] === 'string' && input[key]) action[key] = input[key]
  }
  if (action.tag === 'checker' && typeof input.checked === 'boolean') action.checked = input.checked
  return hubMessage(
    {
      type: 'bot_card_action',
      chat_id: input.chat_id,
      message_id: `card_${input.event_id}`,
      card_message_id: input.message_id,
      sender_open_id: input.operator_id,
      time: isoTime(time),
      action
    },
    auth.ownerId
  )
}
