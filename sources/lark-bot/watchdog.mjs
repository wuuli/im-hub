import { execFile } from 'node:child_process'
import timers from 'node:timers/promises'
import { promisify } from 'node:util'

const execute = promisify(execFile)
const intervalMs = 60_000
const failureLimit = 3
const reasons = {
  unavailable: '本地总线探测超时或失败',
  offline: '本地事件总线未响应',
  missing: '总线缺少本实例消费者',
  stalled: '总线已有事件，消费进程持续没有输出'
}

// run.js spawns the native consumer. The bus reports the native PID, not the JS launcher's.
// Resolve only immediate children of our launcher. Never signal a PID obtained from the bus.
async function nativePid(child, signal) {
  const options = { windowsHide: true, timeout: 5000, signal }
  if (process.platform === 'win32') {
    const command = `Get-CimInstance Win32_Process -Filter "ParentProcessId=$env:HUB_CONSUMER_PARENT AND Name='lark-cli.exe'" |
      Select-Object -ExpandProperty ProcessId`
    const result = await execute('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], {
      ...options,
      env: { ...process.env, HUB_CONSUMER_PARENT: String(child.pid) }
    })
    return Number(result.stdout.trim())
  }
  const { stdout } = await execute('ps', ['-A', '-o', 'pid=,ppid='], options)
  for (const line of stdout.split('\n')) {
    const [pid, parent] = line.trim().split(/\s+/).map(Number)
    if (parent === child.pid) return pid
  }
}

export function createWatchdog({ lark, signal, log, now, report, previous, resolvePid = nativePid }) {
  const active = new Map()
  let lastRestart = previous?.lastRestart
  function register(key, child, restart) {
    const entry = { key, child, restart, lines: 0, failures: 0, lastLines: 0 }
    active.set(key, entry)
    return {
      line() {
        entry.lines++
      },
      close() {
        if (active.get(key) === entry) active.delete(key)
      }
    }
  }

  async function check(entry, bus) {
    if (!bus) return 'unavailable'
    if (!bus.running) return 'offline'
    const rows = bus.consumers.filter((row) => row?.event_key === entry.key)
    if (!rows.length) return 'missing'
    if (!entry.pid) {
      entry.pid = rows.some((row) => row.pid === entry.child.pid)
        ? entry.child.pid
        : await resolvePid(entry.child, signal)
    }
    const row = rows.find(({ pid }) => pid === entry.pid)
    if (!row || !Number.isSafeInteger(entry.pid) || entry.pid <= 0) return 'missing'
    // Silence alone is normal. Only count a stall if the bus has queued work and stdout is idle.
    if (![row.received, row.dropped].every((count) => Number.isSafeInteger(count) && count >= 0)) return 'unavailable'
    const stalled = row.received - row.dropped > entry.lines && entry.lines === entry.lastLines
    entry.lastLines = entry.lines
    return stalled ? 'stalled' : null
  }

  async function probe() {
    const snapshot = [...active.values()]
    if (!snapshot.length) return
    const bus = await lark.eventStatus(signal).catch(() => null)
    const problems = []
    for (const entry of snapshot) {
      if (signal.aborted || active.get(entry.key) !== entry) continue
      const reason = await check(entry, bus).catch(() => 'unavailable')
      if (signal.aborted || active.get(entry.key) !== entry) continue
      entry.failures = reason ? entry.failures + 1 : 0
      if (!reason) continue
      const problem = { key: entry.key, reason: reasons[reason], failures: entry.failures }
      problems.push(problem)
      if (entry.failures >= failureLimit) {
        lastRestart = { ...problem, at: now() }
        log(`机器人消费者 ${entry.key} 连续 ${entry.failures} 次探测异常（${problem.reason}），正在重拉。`)
        entry.restart()
      }
    }
    if (!signal.aborted) report({ at: now(), problems, lastRestart })
  }

  async function run() {
    while (!signal.aborted) {
      try {
        await timers.setTimeout(intervalMs, undefined, { signal })
      } catch (error) {
        if (signal.aborted) return
        throw error
      }
      if (!signal.aborted) await probe()
    }
  }
  return { register, run, probe }
}
