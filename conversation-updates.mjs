import { hubMessage } from './message.mjs'

const urgent = new Set(['mentioned', 'direct', 'bot_mentioned', 'bot_direct_message'])
const updates = new Set(['watched', 'thread_update'])
const urgentWaitMs = 2000

// The ledger already partitions rows by recipient route. Keep other event families
// (in particular document comments) on their own debounce policy.
export function conversationId({ source, kind, conversation }) {
  if (!urgent.has(kind) && !updates.has(kind) && kind !== 'bot_topic_reply') return
  return JSON.stringify([source, conversation.kind, conversation.parent, conversation.id])
}

export function pendingBatches(rows, { quietMs, maxWaitMs, maxMessages, conversationMs }, account) {
  const groups = new Map()
  for (const row of rows) {
    const message = hubMessage(row.event, account)
    const { kind, conversation, source } = message
    const conversationKey = conversationMs > 0 && conversationId(message)
    const key = conversationKey || JSON.stringify([source, kind, conversation.parent, conversation.id, message.card?.card_message_id])
    if (!groups.has(key)) groups.set(key, { key, rows: [], conversationKey })
    groups.get(key).rows.push({ ...row, message })
  }
  for (const group of groups.values()) {
    const { rows } = group
    const batch = rows.slice(0, maxMessages)
    group.update = batch.every(({ message }) => updates.has(message.kind))
    group.deferred = rows.some(({ deferred }) => deferred)
    const first = rows[0].queuedAt
    group.dueAt = rows.length >= maxMessages || group.deferred || first === null ? 0 :
      Math.min(first + maxWaitMs, rows.at(-1).queuedAt + quietMs)
    if (group.conversationKey) {
      const priority = batch.find(({ message }) => urgent.has(message.kind))
      group.dueAt = Math.min(group.dueAt, first + conversationMs,
        priority ? priority.queuedAt + urgentWaitMs : Infinity)
    }
  }
  return [...groups.values()].sort((left, right) => left.dueAt - right.dueAt ||
    Number(left.update) - Number(right.update))
}
