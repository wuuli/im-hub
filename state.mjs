import { DatabaseSync } from 'node:sqlite'
import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'

export const HOUR_MS = 3_600_000

export class StateError extends Error {}

function transaction(db, work) {
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = work()
    db.exec('COMMIT')
    return result
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

export function lockRunner(directory) {
  mkdirSync(directory, { recursive: true })
  const lock = new DatabaseSync(join(directory, 'runner.sqlite'))
  try {
    lock.exec('BEGIN IMMEDIATE')
    return lock
  } catch (error) {
    lock.close()
    if (error.errcode === 5) throw new StateError('小桥已在运行。')
    throw error
  }
}

export function openState(directory, writable = false, acquireLock = writable) {
  const path = join(directory, 'state.sqlite')
  if (!writable && !existsSync(path)) return null
  const lock = acquireLock ? lockRunner(directory) : null
  let db
  try {
    db = new DatabaseSync(path, { readOnly: !writable })
    if (writable) db.exec(`
      PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS messages (
        message_id TEXT PRIMARY KEY,
        status TEXT NOT NULL CHECK (status IN ('queued', 'deferred', 'processing', 'delivered', 'unconfirmed')),
        payload TEXT NOT NULL,
        update_key TEXT
      );
      CREATE INDEX IF NOT EXISTS messages_status ON messages (status);
      CREATE TABLE IF NOT EXISTS attempts (at_ms INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS attempts_at_ms ON attempts (at_ms);
    `)
    if (writable) {
      if (!db.prepare('PRAGMA table_info(messages)').all().some(({ name }) => name === 'update_key')) {
        db.exec('ALTER TABLE messages ADD COLUMN update_key TEXT')
      }
      db.exec('CREATE INDEX IF NOT EXISTS messages_update_status ON messages (update_key, status)')
    }
  } catch (error) {
    db?.close()
    lock?.close()
    throw error
  }

  const selectMeta = db.prepare('SELECT value FROM meta WHERE key = ?')
  const selectMessage = db.prepare('SELECT 1 FROM messages WHERE message_id = ?')
  const countStatuses = db.prepare('SELECT status, count(*) AS count FROM messages GROUP BY status')
  const countAttempts = db.prepare('SELECT count(*) AS count FROM attempts WHERE at_ms > ?')
  const get = (key) => JSON.parse(selectMeta.get(key)?.value ?? 'null')
  const set = (key, value) => {
    db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(key, JSON.stringify(value))
  }

  return {
    get,
    set,
    has: (id) => Boolean(selectMessage.get(id)),
    close() {
      try {
        db.close()
      } finally {
        lock?.close()
      }
    },
    initialize(time, identity) {
      transaction(db, () => {
        set('baseline', time)
        set('cursor', time)
        set('identity', identity)
      })
    },
    configureWatchGroups(groups, added) {
      transaction(db, () => {
        set('watchGroups', groups)
        const move = db.prepare(`
          UPDATE messages SET update_key = ?, payload = json_set(payload, '$.type', 'chat_update')
          WHERE update_key IS NOT NULL AND status IN ('queued', 'deferred')
            AND json_extract(payload, '$.type') = 'thread_update' AND json_extract(payload, '$.chat_id') = ?
        `)
        for (const chatId of added) move.run(chatId, chatId)
      })
    },
    admit(events, time, checkpoints = []) {
      const insert = db.prepare(`
        INSERT OR IGNORE INTO messages (message_id, status, payload, update_key) VALUES (?, 'queued', ?, ?)
      `)
      transaction(db, () => {
        for (const { updateKey, ...event } of events) {
          insert.run(event.message_id, JSON.stringify(event), updateKey ?? null)
        }
        if (time !== undefined) set('cursor', time)
        for (const [key, value] of checkpoints) set(key, value)
      })
    },
    settleInterrupted() {
      return db.prepare("UPDATE messages SET status = 'unconfirmed' WHERE status = 'processing'").run().changes
    },
    counts() {
      const counts = { queued: 0, deferred: 0, processing: 0, delivered: 0, unconfirmed: 0 }
      for (const row of countStatuses.all()) counts[row.status] = row.count
      return counts
    },
    pendingStats() {
      const { count, deferred } = db.prepare(`
        SELECT count(*) AS count, coalesce(sum(status = 'deferred'), 0) AS deferred
        FROM messages WHERE update_key IS NULL AND status IN ('queued', 'deferred')
      `).get()
      return { count, deferred }
    },
    pending(limit) {
      return db.prepare(`
        SELECT payload FROM messages WHERE update_key IS NULL AND status IN ('queued', 'deferred')
        ORDER BY CASE status WHEN 'deferred' THEN 0 ELSE 1 END, rowid LIMIT ?
      `).all(limit).map((row) => JSON.parse(row.payload))
    },
    pendingUpdateKeys() {
      return db.prepare(`
        SELECT update_key FROM messages WHERE update_key IS NOT NULL AND status IN ('queued', 'deferred')
        GROUP BY update_key ORDER BY min(rowid)
      `).all().map(({ update_key }) => update_key)
    },
    pendingUpdate(key) {
      return db.prepare(`
        SELECT payload FROM messages WHERE update_key = ? AND status IN ('queued', 'deferred')
      `).all(key).map(({ payload }) => JSON.parse(payload))
    },
    defer() {
      return db.prepare("UPDATE messages SET status = 'deferred' WHERE status = 'queued'").run().changes
    },
    attempts(now) {
      return countAttempts.get(now - HOUR_MS).count
    },
    beginAttempt(now, events, limit, first) {
      return transaction(db, () => {
        if (countAttempts.get(now - HOUR_MS).count >= limit) return false
        if (first) {
          const begin = db.prepare(`
            UPDATE messages SET status = 'processing' WHERE message_id = ? AND status IN ('queued', 'deferred')
          `)
          for (const event of events) {
            if (!begin.run(event.message_id).changes) throw new StateError('消息已经进入投递流程。')
          }
        }
        db.prepare('INSERT INTO attempts (at_ms) VALUES (?)').run(now)
        return true
      })
    },
    beginLoginExpiryNotice(now, limit) {
      return transaction(db, () => {
        const expiry = get('loginExpiry')
        if (!expiry || expiry.attempted || countAttempts.get(now - HOUR_MS).count >= limit) return false
        set('loginExpiry', { ...expiry, attempted: true })
        db.prepare('INSERT INTO attempts (at_ms) VALUES (?)').run(now)
        return true
      })
    },
    clearOldAttempts(now) {
      db.prepare('DELETE FROM attempts WHERE at_ms <= ?').run(now - HOUR_MS)
    },
    deliver(events, checkpoints = []) {
      const finish = db.prepare("UPDATE messages SET status = 'delivered' WHERE message_id = ? AND status = 'processing'")
      transaction(db, () => {
        for (const event of events) finish.run(event.message_id)
        for (const [key, value] of checkpoints) set(key, value)
      })
    }
  }
}
