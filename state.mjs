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

function prepareSchema(db) {
  const columns = db.prepare('PRAGMA table_info(messages)').all().map(({ name }) => name)
  const legacy = columns.length > 0 && !columns.includes('route')
  transaction(db, () => {
    if (legacy) db.exec('ALTER TABLE messages RENAME TO legacy_messages; ALTER TABLE attempts RENAME TO legacy_attempts;')
    db.exec(`
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS seen_messages (message_id TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS messages (
        message_id TEXT NOT NULL,
        route TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('queued', 'deferred', 'processing', 'delivered', 'unconfirmed')),
        payload TEXT NOT NULL,
        update_key TEXT,
        PRIMARY KEY (message_id, route)
      );
      CREATE INDEX IF NOT EXISTS messages_route_status ON messages (route, status);
      CREATE INDEX IF NOT EXISTS messages_route_update_status ON messages (route, update_key, status);
      CREATE TABLE IF NOT EXISTS attempts (route TEXT NOT NULL, at_ms INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS attempts_route_at_ms ON attempts (route, at_ms);
    `)
    if (legacy) db.exec(`
      INSERT INTO seen_messages SELECT message_id FROM legacy_messages;
      INSERT INTO messages (message_id, route, status, payload, update_key)
        SELECT message_id, 'default', status, payload, ${columns.includes('update_key') ? 'update_key' : 'NULL'}
        FROM legacy_messages ORDER BY rowid;
      INSERT INTO attempts (route, at_ms) SELECT 'default', at_ms FROM legacy_attempts;
      DROP TABLE legacy_messages;
      DROP TABLE legacy_attempts;
    `)
  })
}

function lockDatabase(directory, name, busyMessage, timeout = 0) {
  mkdirSync(directory, { recursive: true })
  const lock = new DatabaseSync(join(directory, name))
  try {
    if (timeout) lock.exec(`PRAGMA busy_timeout = ${timeout}`)
    lock.exec('BEGIN IMMEDIATE')
    return lock
  } catch (error) {
    lock.close()
    if (error.errcode === 5) throw new StateError(busyMessage)
    throw error
  }
}

export function lockRunner(directory) {
  return lockDatabase(directory, 'runner.sqlite', '小桥已在运行。')
}

export function lockConfiguration(directory) {
  return lockDatabase(directory, 'config.sqlite', '配置正在更新，请稍后重试。', 5000)
}

export function openState(directory, writable = false, acquireLock = writable) {
  const path = join(directory, 'state.sqlite')
  if (!writable && !existsSync(path)) return null
  const lock = acquireLock ? lockRunner(directory) : null
  let db
  try {
    db = new DatabaseSync(path, { readOnly: !writable })
    if (writable) {
      db.exec('PRAGMA synchronous = FULL')
      prepareSchema(db)
    }
  } catch (error) {
    db?.close()
    lock?.close()
    throw error
  }

  const legacy = !writable && !db.prepare('PRAGMA table_info(messages)').all().some(({ name }) => name === 'route')
  const selectMeta = db.prepare('SELECT value FROM meta WHERE key = ?')
  const selectMessage = db.prepare(`SELECT 1 FROM ${legacy ? 'messages' : 'seen_messages'} WHERE message_id = ?`)
  const countStatuses = db.prepare(`
    SELECT status, count(*) AS count FROM messages
    WHERE ${legacy ? "? = 'default'" : 'route = ?'} GROUP BY status
  `)
  const countAttempts = db.prepare(`
    SELECT count(*) AS count FROM attempts WHERE ${legacy ? "? = 'default'" : 'route = ?'} AND at_ms > ?
  `)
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
    configureWatchGroups(groups, added, matchRoutes) {
      transaction(db, () => {
        set('watchGroups', groups)
        const move = db.prepare(`
          UPDATE messages SET update_key = ?, payload = json_set(payload, '$.type', 'chat_update')
          WHERE route = ? AND update_key IS NOT NULL AND status IN ('queued', 'deferred')
            AND json_extract(payload, '$.type') = 'thread_update' AND json_extract(payload, '$.chat_id') = ?
        `)
        for (const chatId of added) {
          for (const route of matchRoutes({ type: 'chat_update', chat_id: chatId })) move.run(chatId, route, chatId)
        }
      })
    },
    admit(events, time, checkpoints, matchRoutes) {
      const see = db.prepare('INSERT OR IGNORE INTO seen_messages (message_id) VALUES (?)')
      const insert = db.prepare(`
        INSERT INTO messages (message_id, route, status, payload, update_key) VALUES (?, ?, 'queued', ?, ?)
      `)
      return transaction(db, () => {
        const unmatched = []
        for (const { updateKey, ...event } of events) {
          if (!see.run(event.message_id).changes) continue
          const routes = matchRoutes(event)
          if (routes.length === 0) unmatched.push(event)
          for (const route of routes) insert.run(event.message_id, route, JSON.stringify(event), updateKey ?? null)
        }
        if (time !== undefined) set('cursor', time)
        for (const [key, value] of checkpoints) set(key, value)
        return unmatched
      })
    },
    settleInterrupted() {
      return db.prepare("UPDATE messages SET status = 'unconfirmed' WHERE status = 'processing'").run().changes
    },
    counts(route = 'default') {
      const counts = { queued: 0, deferred: 0, processing: 0, delivered: 0, unconfirmed: 0 }
      for (const row of countStatuses.all(route)) counts[row.status] = row.count
      return counts
    },
    pendingStats(route) {
      const { count, deferred } = db.prepare(`
        SELECT count(*) AS count, coalesce(sum(status = 'deferred'), 0) AS deferred
        FROM messages WHERE route = ? AND update_key IS NULL AND status IN ('queued', 'deferred')
      `).get(route)
      return { count, deferred }
    },
    pending(route, limit) {
      return db.prepare(`
        SELECT payload FROM messages WHERE route = ? AND update_key IS NULL AND status IN ('queued', 'deferred')
        ORDER BY CASE status WHEN 'deferred' THEN 0 ELSE 1 END, rowid LIMIT ?
      `).all(route, limit).map((row) => JSON.parse(row.payload))
    },
    pendingUpdateKeys(route) {
      return db.prepare(`
        SELECT update_key FROM messages WHERE route = ? AND update_key IS NOT NULL AND status IN ('queued', 'deferred')
        GROUP BY update_key ORDER BY min(rowid)
      `).all(route).map(({ update_key }) => update_key)
    },
    pendingUpdate(route, key) {
      return db.prepare(`
        SELECT payload FROM messages WHERE route = ? AND update_key = ? AND status IN ('queued', 'deferred')
      `).all(route, key).map(({ payload }) => JSON.parse(payload))
    },
    defer(route) {
      return db.prepare("UPDATE messages SET status = 'deferred' WHERE route = ? AND status = 'queued'").run(route).changes
    },
    attempts(now, route = 'default') {
      return countAttempts.get(route, now - HOUR_MS).count
    },
    beginAttempt(now, events, limit, first, route = 'default') {
      return transaction(db, () => {
        if (countAttempts.get(route, now - HOUR_MS).count >= limit) return false
        if (first) {
          const begin = db.prepare(`
            UPDATE messages SET status = 'processing' WHERE message_id = ? AND route = ?
              AND status IN ('queued', 'deferred')
          `)
          for (const event of events) {
            if (!begin.run(event.message_id, route).changes) throw new StateError('消息已经进入投递流程。')
          }
        }
        db.prepare('INSERT INTO attempts (route, at_ms) VALUES (?, ?)').run(route, now)
        return true
      })
    },
    beginLoginExpiryNotice(now, limit, route, expiry, id, payload) {
      return transaction(db, () => {
        if ((route === 'default' && expiry.attempted) || countAttempts.get(route, now - HOUR_MS).count >= limit) return false
        const result = db.prepare(`
          INSERT OR IGNORE INTO messages (message_id, route, status, payload) VALUES (?, ?, 'processing', ?)
        `).run(id, route, JSON.stringify(payload))
        if (!result.changes) return false
        db.prepare('INSERT INTO attempts (route, at_ms) VALUES (?, ?)').run(route, now)
        return true
      })
    },
    clearOldAttempts(now) {
      db.prepare('DELETE FROM attempts WHERE at_ms <= ?').run(now - HOUR_MS)
    },
    deliver(route, deliveredAt, events, deliveryCheckpoints) {
      const alreadyDelivered = db.prepare("SELECT 1 FROM messages WHERE message_id = ? AND status = 'delivered' LIMIT 1")
      const finish = db.prepare(`
        UPDATE messages SET status = 'delivered' WHERE message_id = ? AND route = ? AND status = 'processing'
      `)
      transaction(db, () => {
        const firstDeliveries = deliveryCheckpoints && events.filter(({ message_id, type }) =>
          type !== 'mentioned' || !alreadyDelivered.get(message_id))
        for (const event of events) finish.run(event.message_id, route)
        const checkpoints = firstDeliveries?.length ? deliveryCheckpoints(firstDeliveries, deliveredAt) : []
        for (const [key, value] of checkpoints) set(key, value)
        set(`lastDelivery:${route}`, new Date(deliveredAt).toISOString())
      })
    }
  }
}
