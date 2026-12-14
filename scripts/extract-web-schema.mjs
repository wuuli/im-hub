import { createHash, randomUUID } from 'node:crypto'
import { readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { requests, validateSchema } from '../channels/web/schema.mjs'
import { createCodec } from '../channels/web/protobuf.mjs'

// Read data literals only. Never import, evaluate or execute a client bundle.
const literal = /\s*(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[A-Za-z_$][\w$]*|-?\d+(?:\.\d+)?|[{}[:,\]])/y
const identifier = /^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*$/
const primitive = /^(?:bool|bytes|string|float|double|(?:s?fixed|u?int|sint)(?:32|64))$/

function parseLiteral(source, start) {
  let cursor = start
  function take() {
    literal.lastIndex = cursor
    const match = literal.exec(source)
    if (!match || literal.lastIndex - start > 16_777_216) throw new Error('literal')
    cursor = literal.lastIndex
    return match[0].trim()
  }
  function unquote(text) {
    if (text.startsWith('"')) return JSON.parse(text)
    if (text.startsWith("'")) return JSON.parse('"' + text.slice(1, -1).replaceAll("\\'", "'").replace(/(?<!\\)"/g, '\\"') + '"')
    return text
  }
  function value(token, depth) {
    if (depth > 80) throw new Error('depth')
    if (token === '[' || token === '{') {
      const array = token === '['
      const result = array ? [] : Object.create(null)
      const end = array ? ']' : '}'
      let current = take()
      while (current !== end) {
        if (array) result.push(value(current, depth + 1))
        else {
          const key = unquote(current)
          if (take() !== ':' || Object.hasOwn(result, key)) throw new Error('key')
          result[key] = value(take(), depth + 1)
        }
        current = take()
        if (current === end) break
        if (current !== ',') throw new Error('separator')
        current = take()
      }
      return result
    }
    if (token.startsWith('"') || token.startsWith("'")) return unquote(token)
    return JSON.parse(token)
  }
  return { data: value(take(), 0), end: cursor }
}

function* registries(source) {
  const start = /JSON\.parse\(\s*(?=['"])|\{(?=\s*["']?(?:nested|types|commands|[a-zA-Z_]\w*Request|[a-zA-Z_]\w*Response|Frame|Packet)["']?\s*:)/g
  for (let match; (match = start.exec(source));) {
    try {
      const { data, end } = parseLiteral(source, match[0] === '{' ? match.index : start.lastIndex)
      start.lastIndex = end
      yield typeof data === 'string' ? JSON.parse(data) : data
    } catch {
      // An unrelated JS expression may contain the same property names.
    }
  }
}

function unique(map, key, value) {
  const old = map.get(key)
  if (old && JSON.stringify(old) !== JSON.stringify(value)) throw new Error('conflicting declaration')
  map.set(key, value)
}

export function extractSchema(sources, date = new Date().toISOString().slice(0, 10)) {
  const declarations = new Map()
  const pairs = new Map()
  const pushes = new Map()
  const digests = new Set()
  function collect(node, prefix = '') {
    if (!node || typeof node !== 'object') return
    if (node.nested) collect(node.nested, prefix)
    if (node.types) collect(node.types, prefix)
    if (node.commands) collect(node.commands)
    for (const [key, item] of Object.entries(node)) {
      if (!item || typeof item !== 'object' || ['nested', 'types', 'commands'].includes(key)) continue
      const name = prefix ? `${prefix}.${key}` : key
      if (identifier.test(name) && (item.fields || item.values)) unique(declarations, name, item)
      if (item.nested) collect(item.nested, name)
      const request = item.request ?? item.req
      const response = item.response ?? item.resp
      const id = Number(item.cmd ?? item.id ?? key)
      if (typeof item.push === 'string' && (id === 134 || id === 6)) unique(pushes, id, item.push)
      if (typeof request === 'string' && typeof response === 'string') {
        if (Number.isSafeInteger(id)) unique(pairs, request.replace(/^\./, ''), { id, response })
      }
    }
  }
  for (const source of sources) {
    const size = declarations.size + pairs.size + pushes.size
    for (const data of registries(source)) collect(data)
    if (declarations.size + pairs.size + pushes.size !== size) digests.add(createHash('sha256').update(source).digest('hex'))
  }
  const types = Object.create(null)
  const enums = Object.create(null)
  const commands = {}
  const names = {}
  function resolveName(input, scope = '') {
    const name = input.replace(/^\./, '')
    if (!identifier.test(name)) throw new Error('invalid type')
    const parts = scope.split('.')
    while (parts.length) {
      const candidate = [...parts, name].join('.')
      if (declarations.has(candidate)) return candidate
      parts.pop()
    }
    if (declarations.has(name)) return name
    const matches = [...declarations.keys()].filter((key) => key.endsWith(`.${name}`))
    if (matches.length !== 1) throw new Error('missing or ambiguous type')
    return matches[0]
  }
  function include(input, scope) {
    if (primitive.test(input)) return input
    const name = resolveName(input, scope)
    if (types[name] || enums[name]) return name
    const { fields, values } = declarations.get(name)
    if (values) {
      enums[name] = Object.fromEntries(Object.entries(values).filter(([key, value]) => identifier.test(key) && Number.isInteger(value)))
      return name
    }
    types[name] = Object.create(null)
    for (const [key, field] of Object.entries(fields)) {
      if (!identifier.test(key) || !Number.isInteger(field.id)) throw new Error('invalid field')
      const spec = { id: field.id, type: include(field.type, name) }
      if (field.rule === 'repeated') spec.rule = 'repeated'
      if (field.keyType) spec.keyType = include(field.keyType, name)
      types[name][key] = spec
    }
    return name
  }
  for (const name of ['Frame', 'Packet', 'PushMessagesRequest']) names[name] = include(name)
  for (const name of ['TextProperty', 'AtProperty']) {
    const nested = [...declarations.keys()].filter((key) => key.endsWith(`.RichTextElement.${name}`))
    names[name] = include(nested.length === 1 ? nested[0] : name)
  }
  if (pushes.has(6) && resolveName(pushes.get(6)) !== names.PushMessagesRequest) throw new Error('unexpected push type')
  if (!pushes.has(134)) throw new Error('missing batch notification')
  names.BatchCopy = include(pushes.get(134))
  for (const [operation, shortName] of Object.entries(requests)) {
    const request = include(shortName)
    const pair = pairs.get(request) ?? pairs.get(shortName)
    if (!pair) throw new Error(`missing command for ${shortName}`)
    commands[operation] = { id: pair.id, request, response: include(pair.response) }
  }
  const schema = validateSchema({ date, sources: [...digests].sort(), names, commands, types, enums })
  createCodec(schema)
  return schema
}

function* bundles(directory) {
  for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) yield* bundles(path)
    else if (entry.isFile() && /\.m?js$/i.test(entry.name)) yield readFileSync(path, 'utf8')
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const output = fileURLToPath(new URL('../channels/web/schema.json', import.meta.url))
  const temporary = `${output}.${randomUUID()}.tmp`
  try {
    if (process.argv.length !== 3) throw new Error('usage')
    const schema = extractSchema(bundles(process.argv[2]))
    writeFileSync(temporary, JSON.stringify(schema, null, 2) + '\n', { flag: 'wx', flush: true })
    renameSync(temporary, output)
    console.log(`已提取 ${Object.keys(schema.types).length} 个类型，${Object.keys(schema.commands).length} 个命令。`)
  } catch {
    console.error('请提供包含完整类型和命令映射的本地网页 JS 目录，检查快照是否有缺失或冲突。')
    process.exitCode = 1
  } finally { rmSync(temporary, { force: true }) }
}
