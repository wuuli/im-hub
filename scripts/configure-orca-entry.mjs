import { existsSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { editConfig, InputError, readLocalConfig } from '../config.mjs'
import { findOrcaEntry } from '../orca-history.mjs'
import { lockConfiguration } from '../state.mjs'

const [root, discovered] = process.argv.slice(2)
let config
try { config = readLocalConfig(root) } catch (error) {
  if (!(error instanceof InputError)) throw error
}

if (Array.isArray(config?.routes) && config.routes.some((route) => route?.orcaBot !== undefined)) {
  const entry = config.orcaCliEntry || discovered || findOrcaEntry()
  if (!isAbsolute(entry) || !existsSync(entry)) {
    throw new InputError('Orca bot 路由需要可用的 orcaCliEntry 绝对路径。')
  }
  if (config.orcaCliEntry !== entry) {
    editConfig(root, lockConfiguration(join(root, '.bridge')), (current) => {
      current.orcaCliEntry ||= entry
    })
  }
}
