import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { PassThrough, Readable } from 'node:stream'
import { dataRoot, manifest, packageRoot } from './installation.mjs'
import { configure, readLocalConfig } from './config.mjs'
import { supportedNode } from './doctor.mjs'
import { openState } from './state.mjs'
import { validateRoutes } from './operations.mjs'
import { serve, tools } from './server.mjs'
import { operationNames, readArgs } from './runtime.mjs'
import './bridge.mjs'
import { loadChannels } from './channels.mjs'

try {
  if (!supportedNode(process.version) || !Object.values(manifest.bin).every((file) => existsSync(join(packageRoot, file))) ||
      !operationNames.every((name) => tools.some((tool) => tool.name === name)) || readArgs(['status']).command !== 'status') {
    throw new Error()
  }
  const root = dataRoot()
  const config = configure(readLocalConfig(root) ?? {})
  validateRoutes(config.routes)
  const { checks } = await loadChannels(config.plugins)
  if (checks.some(({ ok }) => !ok)) throw new Error()
  const state = openState(join(root, '.bridge'))
  try {
    state?.get('cursor')
    state?.subscriptions.list(Date.now())
  } finally { state?.close() }
  const output = new PassThrough()
  const request = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } }
  await serve(AbortSignal.timeout(2000), Readable.from([Buffer.from(JSON.stringify(request) + '\n')]), output)
  if (JSON.parse(output.read()).result.serverInfo.version !== manifest.version) throw new Error()
  console.log(JSON.stringify({ version: manifest.version }))
} catch {
  process.exitCode = 1
}
