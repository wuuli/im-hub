#!/usr/bin/env node
import { launch } from './launcher.mjs'
const argv = process.argv.slice(2)
if (argv[1] === '--task-name' && argv.length === 3 && /^[A-Za-z0-9_-]+$/.test(argv[2])) {
  process.env.FEISHU_BRIDGE_TASK = argv[2]
  argv.splice(1)
}
await launch('daemon', argv)
