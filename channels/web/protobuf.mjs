import { WebError } from './auth.mjs'

const maxBytes = 4 * 1024 * 1024
const integer = /^(u?int|sint|s?fixed)(32|64)$/
const utf8 = new TextDecoder('utf-8', { fatal: true })
const invalid = () => { throw new WebError('protocol') }

function wireType(type) {
  if (type === 'bool' || /^(?:u?int|sint)(?:32|64)$/.test(type)) return 0
  if (['fixed64', 'sfixed64', 'double'].includes(type)) return 1
  if (['fixed32', 'sfixed32', 'float'].includes(type)) return 5
  return 2
}

function varint(value) {
  let rest = BigInt.asUintN(64, BigInt(value))
  const bytes = []
  while (rest > 127n) {
    bytes.push(Number(rest & 127n) | 128)
    rest >>= 7n
  }
  bytes.push(Number(rest))
  return Buffer.from(bytes)
}

function encodeScalar(type, value) {
  if (type === 'string' && typeof value === 'string') return Buffer.from(value)
  if (type === 'bytes' && value instanceof Uint8Array) return Buffer.from(value)
  if (type === 'bool' && typeof value === 'boolean') return varint(value ? 1 : 0)
  if (type === 'double' || type === 'float') {
    if (!Number.isFinite(value)) invalid()
    const buffer = Buffer.alloc(type === 'double' ? 8 : 4)
    if (type === 'double') buffer.writeDoubleLE(value)
    else buffer.writeFloatLE(value)
    return buffer
  }
  const match = integer.exec(type)
  if (!match || (!Number.isSafeInteger(value) && !(typeof value === 'string' && /^-?\d{1,20}$/.test(value)))) invalid()
  const bits = Number(match[2])
  const number = BigInt(value)
  const unsigned = match[1] === 'uint' || match[1] === 'fixed'
  if ((unsigned ? BigInt.asUintN(bits, number) : BigInt.asIntN(bits, number)) !== number) invalid()
  if (match[1] === 'sint') return varint((number << 1n) ^ (number >> 63n))
  if (!type.includes('fixed')) return varint(number)
  const buffer = Buffer.alloc(bits / 8)
  if (bits === 64) buffer.writeBigUInt64LE(BigInt.asUintN(bits, number))
  else buffer.writeUInt32LE(Number(BigInt.asUintN(bits, number)))
  return buffer
}

function reader(buffer) {
  let cursor = 0
  function take(count) {
    if (count > buffer.length - cursor) invalid()
    cursor += count
    return buffer.subarray(cursor - count, cursor)
  }
  function number() {
    let result = 0n
    for (let shift = 0n; shift <= 63n; shift += 7n) {
      const byte = buffer[cursor++]
      if (byte === undefined || (shift === 63n && byte > 1)) invalid()
      result |= BigInt(byte & 127) << shift
      if (byte < 128) return result
    }
    invalid()
  }
  function read(wire) {
    if (wire === 0) return number()
    if (wire === 1) return take(8)
    if (wire === 2) return take(Number(number()))
    if (wire === 5) return take(4)
    invalid()
  }
  return { more: () => cursor < buffer.length, number, read }
}

function decodeScalar(type, value) {
  if (type === 'bool') return value !== 0n
  if (type === 'string') return utf8.decode(value)
  if (type === 'bytes') return value
  if (type === 'float') return value.readFloatLE()
  if (type === 'double') return value.readDoubleLE()
  const match = integer.exec(type)
  if (!match) invalid()
  const bits = Number(match[2])
  let number = value
  if (type.includes('fixed')) number = bits === 64 ? value.readBigUInt64LE() : BigInt(value.readUInt32LE())
  if (match[1] === 'sint') number = (number >> 1n) ^ -(number & 1n)
  const unsigned = match[1] === 'uint' || match[1] === 'fixed'
  number = unsigned ? BigInt.asUintN(bits, number) : BigInt.asIntN(bits, number)
  return bits === 64 ? String(number) : Number(number)
}

export function createCodec({ types, enums = {} }) {
  const messages = new Map()
  function define(name, fields) {
    const byName = new Map()
    const byId = new Map()
    for (const [key, spec] of Object.entries(fields)) {
      const { id, keyType } = spec
      if (!Number.isInteger(id) || id <= 0 || id > 536870911 || byId.has(id) ||
          ['__proto__', 'constructor', 'prototype'].includes(key)) invalid()
      let type = spec.type
      if (keyType) {
        type = `${name}#${key}`
        define(type, { key: { type: keyType, id: 1 }, value: { type: spec.type, id: 2 } })
      }
      const values = Object.hasOwn(enums, type) && enums[type]
      if (values) type = 'int32'
      const field = { key, id, type, wire: wireType(type), values, keyType, repeated: spec.rule === 'repeated' }
      byName.set(key, field)
      byId.set(id, field)
    }
    messages.set(name, { byName, byId })
  }
  for (const [name, fields] of Object.entries(types)) define(name, fields)

  function encode(name, message, depth = 0) {
    const schema = messages.get(name)
    if (!schema || depth > 32 || !message || typeof message !== 'object') invalid()
    const chunks = []
    let length = 0
    for (const [key, input] of Object.entries(message)) {
      const field = schema.byName.get(key)
      if (!field) invalid()
      const { type, repeated, values, keyType, id, wire } = field
      let items = repeated ? input : [input]
      if (keyType) items = Object.entries(input).map(([key, value]) => ({ key, value }))
      if (!Array.isArray(items)) invalid()
      for (let value of items) {
        if (values && typeof value === 'string') value = values[value]
        const data = messages.has(type) ? encode(type, value, depth + 1) : encodeScalar(type, value)
        const tag = varint(id * 8 + wire)
        const prefix = wire === 2 ? varint(data.length) : Buffer.alloc(0)
        length += tag.length + prefix.length + data.length
        if (length > maxBytes || chunks.length >= 300_000) invalid()
        chunks.push(tag, prefix, data)
      }
    }
    return Buffer.concat(chunks, length)
  }

  function parse(name, bytes, depth, budget) {
    const schema = messages.get(name)
    if (!schema || depth > 32 || bytes.length > maxBytes) invalid()
    const result = {}
    const stream = reader(bytes)
    while (stream.more()) {
      const tag = Number(stream.number())
      if (tag < 8 || tag > 0xffffffff || --budget.remaining < 0) invalid()
      const field = schema.byId.get(tag >>> 3)
      const wire = tag & 7
      const raw = stream.read(wire)
      if (!field) continue
      const { key, type, repeated, keyType } = field
      if (wire === 2 && repeated && field.wire !== 2) {
        const packed = reader(raw)
        while (packed.more()) {
          if (--budget.remaining < 0) invalid()
          const list = result[key] ??= []
          list.push(decodeScalar(type, packed.read(field.wire)))
        }
        continue
      }
      if (field.wire !== wire) invalid()
      const value = messages.has(type) ? parse(type, raw, depth + 1, budget) : decodeScalar(type, raw)
      if (keyType) {
        if (value.key == null || value.value == null) invalid()
        const entries = result[key] ??= Object.create(null)
        entries[value.key] = value.value
      } else if (repeated) {
        const list = result[key] ??= []
        list.push(value)
      } else result[key] = value
    }
    return result
  }

  return {
    encode,
    decode(name, input) {
      if (!(input instanceof Uint8Array)) invalid()
      try { return parse(name, Buffer.from(input.buffer, input.byteOffset, input.byteLength), 0, { remaining: 100_000 }) }
      catch { invalid() }
    }
  }
}
