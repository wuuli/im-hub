#!/usr/bin/env node
import { launch } from './launcher.mjs'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { dataRoot, manifest } from './installation.mjs'

// Production uses a stable, private npm prefix below the external data root.
// Only repository callers need to forward to that prefix after cutover.
const installed = join(dataRoot(), 'installation', 'node_modules', ...manifest.name.split('/'), 'cli.mjs')
if (existsSync(join(import.meta.dirname, '.git')) && existsSync(installed)) {
  await import(pathToFileURL(installed))
} else {
  await launch('cli', process.argv.slice(2))
}
