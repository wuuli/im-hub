import { existsSync, mkdirSync, readdirSync, renameSync, statSync } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { lockRunner, lockConfiguration } from '../state.mjs'
import { dataRoot } from '../installation.mjs'

// Move on one volume. Preserve SQLite sidecars and history, including on retry after interruption.
// Both runners, watchdogs and subscription clients must be stopped before invoking.
function migrate(source, destination) {
  if (![source, destination].every((path) => path && isAbsolute(path))) throw new Error()
  for (const [a, b] of [[source, destination], [destination, source]]) {
    const path = relative(resolve(a), resolve(b))
    if (!path || (!path.startsWith(`..${sep}`) && path !== '..' && !isAbsolute(path))) throw new Error()
  }
  if (!statSync(source).isDirectory()) throw new Error()
  mkdirSync(destination, { recursive: true, mode: 0o700 })
  if (statSync(source).dev !== statSync(destination).dev) throw new Error()
  const locks = []
  try {
    for (const root of [source, destination]) {
      const directory = join(root, '.bridge')
      locks.push(lockRunner(directory))
      locks.push(lockConfiguration(directory))
    }
    const files = ['config.local.json', ...readdirSync(join(source, '.bridge')).filter((name) =>
      /^(state\.sqlite(?:-wal|-shm|-journal)?|bridge\.log(?:\.\d+)?)$/.test(name)).map((name) => join('.bridge', name))]
    if (!files.slice(1).length && !existsSync(join(source, files[0])) && !existsSync(join(destination, files[0]))) throw new Error()
    const moves = files.filter((file) => existsSync(join(source, file)))
    if (moves.some((file) => existsSync(join(destination, file)))) throw new Error()
    for (const file of moves) renameSync(join(source, file), join(destination, file))
    console.log('配置、数据库及日志迁移完成。')
  } finally {
    for (const lock of locks.reverse()) lock.close()
  }
}
try {
  if (![3, 4].includes(process.argv.length)) throw new Error()
  migrate(process.argv[2], process.argv[3] ?? dataRoot())
} catch {
  console.error('迁移未完成。请检查已停服务、同卷绝对路径和目标冲突，然后用相同参数重试。')
  process.exitCode = 1
}
