import { readFileSync } from 'node:fs'
import { WebError } from './auth.mjs'

// Some command numbers have several meanings. Resolve by qualified request
// name, then verify the command against the pinned IM command enumeration.
export const requests = Object.freeze({
  bySid: 'improto.PullPacketsBySidsRequest',
  byId: 'messages.PullMessagesByIdsRequest',
  byPosition: 'messages.PullMessagesByPositionsRequest',
  chats: 'chats.PullChatsByIdsRequest',
  members: 'chatters.PullChattersByIdsRequest',
  search: 'usearch.UniversalSearchRequest',
  send: 'messages.PutMessageRequest',
  recall: 'messages.DeleteMessageRequest'
})
export const writes = Object.freeze(['send', 'recall'])
const known = { bySid: 12001, byId: 8, byPosition: 43, chats: 64, members: 46, search: 11021, send: 5, recall: 9 }
const envelope = {
  Frame: ['seqid', 'logid', 'service', 'method', 'headers', 'payloadEncoding', 'payloadType', 'payload'],
  Packet: ['sid', 'payloadType', 'cmd', 'status', 'payload', 'cid']
}

export function validateSchema(schema) {
  const fail = () => { throw new WebError('protocol') }
  if (!schema?.types || !schema.commands || !schema.names || !Number.isFinite(Date.parse(schema.date))) fail()
  for (const [name, keys] of Object.entries(envelope)) {
    const fields = schema.types[schema.names[name]]
    if (!fields || keys.some((key, index) => fields[key]?.id !== index + 1)) fail()
  }
  for (const key of ['PushMessagesRequest', 'BatchCopy', 'TextProperty', 'AtProperty']) {
    if (!schema.types[schema.names[key]]) fail()
  }
  for (const [operation, request] of Object.entries(requests)) {
    const spec = schema.commands[operation]
    if (spec?.id !== known[operation] || spec.request !== request || !schema.types[request] ||
        spec.response !== request.replace(/Request$/, 'Response') || !schema.types[spec.response]) fail()
  }
  return schema
}

function table(file) {
  const text = readFileSync(new URL(`protocol/${file}.jsonc`, import.meta.url), 'utf8')
  return JSON.parse(text.replace(/^(?:\/\/[^\n]*\n)+/, ''))
}

export function readSchema() {
  try {
    const { by_req: byRequest } = table('cmd_map')
    const schema = table('schema')
    const names = {
      Frame: 'frame.Frame', Packet: 'improto.Packet', PushMessagesRequest: 'messages.PushMessagesRequest',
      BatchCopy: 'messages.PushBatchCopyMessages', TextProperty: 'entities.RichTextElement.TextProperty',
      AtProperty: 'entities.RichTextElement.AtProperty'
    }
    if (byRequest[names.PushMessagesRequest]?.cmd !== 6 || byRequest[names.BatchCopy]?.cmd !== 134 ||
        byRequest[names.Packet]?.cmd !== 6000) return null
    const commands = {}
    for (const [operation, request] of Object.entries(requests)) {
      const { cmd, resp } = byRequest[request]
      commands[operation] = { id: cmd, request, response: resp }
    }
    return validateSchema({ ...schema, names, commands })
  } catch {
    return null
  }
}
