import { randomUUID } from 'node:crypto'

export const RECEIPT_WAIT_MS = 10 * 60_000
export const MAX_WAKES = 3
const HISTORY_CHECK_MS = 15_000
const CLAIM_MS = 60_000

export const subscriptionSchema = `
  CREATE TABLE IF NOT EXISTS subscriptions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    bot_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('chat', 'thread')),
    target TEXT NOT NULL,
    chat_id TEXT,
    thread_id TEXT,
    root_id TEXT,
    types TEXT NOT NULL,
    started_at INTEGER NOT NULL,
    cursor INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    note TEXT NOT NULL,
    UNIQUE (bot_id, kind, target)
  );
  CREATE TABLE IF NOT EXISTS subscription_automations (
    bot_id TEXT PRIMARY KEY,
    bot TEXT NOT NULL,
    automation_id TEXT NOT NULL,
    chat_session_id TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS subscription_inbox (
    message_id TEXT PRIMARY KEY,
    bot_id TEXT NOT NULL,
    payload TEXT NOT NULL,
    delivered_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS subscription_inbox_pending ON subscription_inbox (bot_id, delivered_at);
  CREATE TABLE IF NOT EXISTS subscription_wakes (
    bot_id TEXT PRIMARY KEY,
    due_at INTEGER NOT NULL,
    claim TEXT,
    wakes INTEGER NOT NULL DEFAULT 0,
    failures INTEGER NOT NULL DEFAULT 0,
    run_id TEXT,
    receipt_due INTEGER,
    problem TEXT
  );
`

export function matchingSubscription(event, subscriptions) {
  const time = Date.parse(event.time)
  const topic = ({ kind, chat_id, thread_id, root_id }) => kind === 'thread' &&
    (!chat_id || chat_id === event.chat_id) && root_id !== event.message_id &&
    ((thread_id && thread_id === event.thread_id) ||
      (root_id && root_id === event.root_id))
  const update = event.type === 'thread_update' || event.type === 'chat_update'
  const inThread = event.type === 'thread_update' || Boolean(event.thread_id || event.root_id)
  return subscriptions.find((row) => time >= row.started_at && topic(row) &&
    row.types.includes(update ? 'thread_update' : event.type)) ??
    subscriptions.find((row) => time >= row.started_at && row.kind === 'chat' && row.target === event.chat_id &&
      (update ? row.types.includes('chat_update') || (inThread && row.types.includes('thread_update')) :
        row.types.includes(event.type)))
}

export function createSubscriptionStore(db, transaction, supported) {
  const write = (work) => transaction(db, work)
  const prune = (now) => db.prepare('DELETE FROM subscriptions WHERE expires_at <= ?').run(now)
  const registered = (botId) => db.prepare('SELECT * FROM subscription_automations WHERE bot_id = ?').get(botId)
  const pending = (botId) => db.prepare(`
    SELECT payload FROM subscription_inbox WHERE bot_id = ? AND delivered_at IS NULL ORDER BY rowid
  `).all(botId)
  const list = (now, botId = null) => supported ? db.prepare(`
    SELECT s.*, a.bot FROM subscriptions s JOIN subscription_automations a USING (bot_id)
      WHERE s.expires_at > ? AND (? IS NULL OR s.bot_id = ?) ORDER BY s.id
  `).all(now, botId, botId).map((row) => ({ ...row, types: JSON.parse(row.types) })) : []

  const retry = (failures) => Math.min(15 * 60_000, 15_000 * 2 ** Math.min(failures, 6))
  return {
    list,
    prune,
    registered,
    register(botId, bot, automationId, sessionId, now) {
      write(() => {
        const previous = registered(botId)
        db.prepare(`
          INSERT INTO subscription_automations VALUES (?, ?, ?, ?)
          ON CONFLICT (bot_id) DO UPDATE SET bot = excluded.bot, automation_id = excluded.automation_id,
            chat_session_id = excluded.chat_session_id
        `).run(botId, bot, automationId, sessionId)
        const changed = previous?.automation_id !== automationId || previous?.chat_session_id !== sessionId
        db.prepare(`
          UPDATE subscription_wakes SET due_at = ?, claim = NULL, wakes = 0, failures = 0,
            run_id = NULL, receipt_due = NULL, problem = NULL WHERE bot_id = ? AND (? OR problem IS NOT NULL)
        `).run(now, botId, Number(changed))
      })
    },
    add(botId, { kind, target, chatId, threadId, rootId, types, expiresAt, note }, now) {
      return write(() => {
        prune(now)
        return db.prepare(`
          INSERT INTO subscriptions (bot_id, kind, target, chat_id, thread_id, root_id, types, started_at, cursor, expires_at, note)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT (bot_id, kind, target) DO UPDATE SET
            types = excluded.types, expires_at = excluded.expires_at, note = excluded.note
          RETURNING id
        `).get(botId, kind, target, chatId ?? null, threadId ?? null, rootId ?? null,
          JSON.stringify(types), now, now, expiresAt, note).id
      })
    },
    remove(botId, id, now) {
      return write(() => {
        prune(now)
        return db.prepare('DELETE FROM subscriptions WHERE bot_id = ? AND id = ?').run(botId, id).changes
      })
    },
    // These two methods share the message admission transaction and its deduplication.
    enqueue(botId, { message_id, type, time, sender_open_id, message_link }, dueAt) {
      db.prepare('INSERT INTO subscription_inbox VALUES (?, ?, ?, NULL)').run(
        message_id, botId, JSON.stringify({ message_id, type, time, sender_open_id, link: message_link ?? null }))
      db.prepare('INSERT OR IGNORE INTO subscription_wakes (bot_id, due_at) VALUES (?, ?)').run(botId, dueAt)
    },
    advance(checkpoints) {
      const update = db.prepare('UPDATE subscriptions SET cursor = max(cursor, ?) WHERE id = ?')
      for (const [id, cursor] of checkpoints) update.run(cursor, id)
    },
    take(botId, now) {
      return write(() => {
        const items = pending(botId).map(({ payload }) => JSON.parse(payload))
        db.prepare('UPDATE subscription_inbox SET delivered_at = ? WHERE bot_id = ? AND delivered_at IS NULL').run(now, botId)
        db.prepare('DELETE FROM subscription_wakes WHERE bot_id = ?').run(botId)
        return items
      })
    },
    problems() {
      return supported ? db.prepare(`
        SELECT a.bot, w.bot_id, w.problem FROM subscription_wakes w
          JOIN subscription_automations a USING (bot_id) WHERE problem IS NOT NULL ORDER BY a.bot
      `).all() : []
    },
    due(now) {
      return db.prepare('SELECT bot_id FROM subscription_wakes WHERE due_at <= ? ORDER BY due_at').all(now)
    },
    nextInitialWake() {
      return db.prepare(`
        SELECT min(due_at) AS due_at FROM subscription_wakes WHERE wakes = 0 AND failures = 0 AND claim IS NULL
      `).get().due_at
    },
    claim(botId, now) {
      const claim = randomUUID()
      return db.prepare(`
        UPDATE subscription_wakes SET claim = ?, due_at = ? WHERE bot_id = ? AND due_at <= ?
        RETURNING *, (SELECT automation_id FROM subscription_automations WHERE bot_id = ?) AS automation_id
      `).get(claim, now + CLAIM_MS, botId, now, botId)
    },
    finish(job, now, { accepted, runId, problem, waiting = false, observe = false } = {}) {
      const { bot_id: botId, claim } = job
      const exhausted = !problem && !accepted && !waiting && job.wakes >= MAX_WAKES
      const failures = problem ? job.failures + 1 : 0
      const checking = (accepted && runId) || observe
      const receiptDue = accepted ? now + RECEIPT_WAIT_MS : job.receipt_due
      const dueAt = exhausted ? Number.MAX_SAFE_INTEGER : problem ? now + retry(job.failures) :
        checking ? Math.min(now + HISTORY_CHECK_MS, receiptDue) : receiptDue
      db.prepare(`
        UPDATE subscription_wakes SET claim = NULL, due_at = ?, wakes = ?, failures = ?, run_id = ?,
          receipt_due = ?, problem = ? WHERE bot_id = ? AND claim = ?
      `).run(dueAt, job.wakes + Number(Boolean(accepted)) - Number(Boolean(problem && job.run_id)),
        failures, checking ? runId ?? job.run_id : null, problem ? null : receiptDue,
        exhausted ? 'unclaimed' : problem ?? null, botId, claim)
    }
  }
}
