import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { dataRoot, packageRoot, releaseRoot, updateRecord } from './installation.mjs'

export async function launch(kind, argv) {
  const controller = new AbortController()
  const stop = () => controller.abort()
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
  try {
    while (!controller.signal.aborted) {
      const root = dataRoot()
      const { active } = updateRecord(root)
      const release = active ? releaseRoot(root, active) : packageRoot
      const load = (name) => import(pathToFileURL(join(release, name)))
      if (kind === 'mcp') {
        await (await load('server.mjs')).serve(controller.signal)
        break
      }
      const { runCli } = await load('runtime.mjs')
      if (await runCli(kind === 'daemon' ? ['run', ...argv] : argv, controller.signal) !== 'reload') break
    }
  } catch {
    console.error('无法加载小桥，请检查数据目录和安装文件。')
    process.exitCode = 1
  } finally {
    process.off('SIGINT', stop)
    process.off('SIGTERM', stop)
  }
}
