import { readFileSync } from 'node:fs'
import { WebError } from './auth.mjs'

// Only these request families may be selected from a bundle. In particular,
// creating chats, syncing read positions and reactions have no gateway entry.
export const requests = Object.freeze({
  bySid: 'PullPacketsBySidsRequest',
  byId: 'PullMessagesByIdsRequest',
  byPosition: 'PullMessagesByPositionsRequest',
  chats: 'PullChatsByIdsRequest',
  members: 'PullChattersByIdsRequest',
  search: 'UniversalSearchRequest',
  send: 'PutMessageRequest',
  recall: 'DeleteMessageRequest'
})
export const writes = ['send', 'recall']
const known = { send: 5, search: 11021 }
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
  if (!schema.types[schema.names.PushMessagesRequest] || !schema.types[schema.names.BatchCopy]) fail()
  const used = new Set([1, 4, 6, 13, 134, 6000])
  for (const [operation, request] of Object.entries(requests)) {
    const spec = schema.commands[operation]
    if (!spec || !Number.isSafeInteger(spec.id) || spec.id <= 0 || used.has(spec.id) ||
        (known[operation] && known[operation] !== spec.id) || !schema.types[spec.request] ||
        spec.request.split('.').at(-1) !== request || !schema.types[spec.response]) fail()
    used.add(spec.id)
  }
  return schema
}

export function readSchema() {
  try {
    return validateSchema(JSON.parse(readFileSync(new URL('schema.json', import.meta.url), 'utf8')))
  } catch {
    return null
  }
}
