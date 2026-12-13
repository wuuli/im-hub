import { appendFileSync, mkdirSync, readFileSync, renameSync, statSync } from 'node:fs'
import { dirname } from 'node:path'

const maxLogBytes = 5 * 1024 * 1024
const unexpectedMarker = ' unexpected_error '
const dayMs = 24 * 60 * 60 * 1000
const logPrefix = '[message-hub] '
// Logs written before the rename keep their prefix until rotation.
const legacyLogPrefix = '[im-hub] '
const redacted = '[已隐藏]'
const sourceDirectory = new URL('.', import.meta.url).href

export function logLine(time, message) {
  return `${logPrefix}${new Date(time).toISOString()} ${message}`
}

export function appendLog(path, line) {
  const size = statSync(path, { throwIfNoEntry: false })?.size ?? 0
  if (size && size + Buffer.byteLength(`${line}\n`) > maxLogBytes) renameSync(path, `${path}.1`)
  appendFileSync(path, `${line}\n`, { mode: 0o600 })
}

export function appendUnexpectedError(path, error, webhookUrls, consecutive) {
  const secrets = webhookUrls.flatMap((url) => url.pathname.split('/').slice(2))
  function sanitize(value) {
    if (typeof value === 'number') return value
    if (typeof value !== 'string') return null
    let text = value
      .replace(/\b[a-z][a-z0-9+.-]*(?::(?:\\?\/){2}|%3a%2f%2f)[^\s"'<>]+/gi, redacted)
      .replace(/(?:\/|%2f)hooks(?:\/|%2f)wh_[\w-]+(?:\/|%2f)[\w-]+/gi, redacted)
      .replace(/\bBearer\s+[\w.~+\/=-]+/gi, `Bearer ${redacted}`)
      .replace(/\b(?:set-)?cookie[s]?["']?\s*[:=][^\r\n]*/gi, redacted)
      .replace(/\b(?:session(?:_?id)?|ticket|access_key|passport_web_did|swp_csrf_token|appKey|x-flow-key)["']?\s*[:=]\s*["']?[^\s"',;}\]]+/gi, redacted)
      .replace(/(\b[\w-]*token["']?\s*[:=]\s*["']?)[^\s"',;}\]]+/gi, `$1${redacted}`)
    for (const secret of secrets) text = text.replaceAll(secret, redacted)
    return text
  }
  // Keep local stack frame locations useful while redacting URLs in error text.
  const stack = typeof error?.stack === 'string'
    ? error.stack.split('\n').map((line) => /^\s+at /.test(line) ? line.replace(sourceDirectory, './') : line).join('\n')
    : null
  const details = {
    class: sanitize(error?.constructor?.name ?? error?.name),
    message: sanitize(error?.message ?? (typeof error === 'string' ? error : null))?.slice(0, 4096) ?? null,
    code: sanitize(error?.code),
    errcode: sanitize(error?.errcode),
    stack: sanitize(stack)?.slice(0, 12_000) ?? null,
    ...(consecutive !== undefined && { consecutive })
  }
  mkdirSync(dirname(path), { recursive: true })
  appendLog(path, logLine(Date.now(), `unexpected_error ${JSON.stringify(details)}`))
}

export function recentUnexpectedErrors(path, now) {
  let count = 0
  const seen = new Set()
  for (const file of [path, `${path}.1`]) {
    let log
    try { log = readFileSync(file, 'utf8') } catch (error) {
      if (error.code === 'ENOENT') continue
      throw error
    }
    for (const line of log.split('\n')) {
      const prefix = [logPrefix, legacyLogPrefix].find((value) => line.startsWith(value))
      const start = prefix?.length ?? 0
      if (!line.startsWith(unexpectedMarker, start + 24)) continue
      const time = Date.parse(line.slice(start, start + 24))
      // A rotation between the two reads can expose one entry in both files.
      if (time >= now - dayMs && time <= now && !seen.has(line)) {
        seen.add(line)
        count += 1
      }
    }
  }
  return count
}
