#!/usr/bin/env node
import { launch } from './launcher.mjs'
await launch('mcp', process.argv.slice(2))
