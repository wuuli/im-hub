// Byte-mode QR, version 10-L. Four Reed-Solomon blocks with 18 check bytes
// each leave 271 bytes for the account centre's UTF-8 login payload.
const size = 57

function multiply(a, b) {
  let product = 0
  while (b) {
    if (b & 1) product ^= a
    b >>= 1
    a = (a << 1) ^ (a & 128 ? 0x11d : 0)
  }
  return product
}

function parity(block) {
  let generator = [1]
  let root = 1
  for (let power = 0; power < 18; power++) {
    const next = [...generator, 0]
    generator.forEach((value, index) => { next[index + 1] ^= multiply(value, root) })
    generator = next
    root = multiply(root, 2)
  }
  const remainder = [...block, ...Array(18).fill(0)]
  for (let i = 0; i < block.length; i++) {
    const factor = remainder[i]
    generator.forEach((value, offset) => { remainder[i + offset] ^= multiply(value, factor) })
  }
  return remainder.slice(-18)
}

function codewords(payload) {
  const bytes = Buffer.from(payload)
  if (bytes.length > 271) throw new Error('protocol')
  // 4 mode bits, 16 length bits, data, 4 terminator bits.
  const data = [0x40, bytes.length >> 4]
  let half = bytes.length & 15
  for (const byte of bytes) {
    data.push((half << 4) | (byte >> 4))
    half = byte & 15
  }
  data.push(half << 4)
  for (let pad = 0; data.length < 274; pad++) data.push(pad % 2 ? 0x11 : 0xec)
  const blocks = [68, 68, 69, 69].map((count) => data.splice(0, count))
  const result = []
  for (const group of [blocks, blocks.map(parity)]) {
    for (let column = 0; column < group.at(-1).length; column++) {
      for (const block of group) if (column < block.length) result.push(block[column])
    }
  }
  return result
}

export function qrMatrix(payload) {
  const words = codewords(payload)
  const cells = Array.from({ length: size }, () => Array(size).fill(null))
  function square(x, y, radius, dark) {
    for (let row = Math.max(y - radius, 0); row <= Math.min(y + radius, size - 1); row++) {
      for (let col = Math.max(x - radius, 0); col <= Math.min(x + radius, size - 1); col++) {
        cells[row][col] = dark(Math.max(Math.abs(col - x), Math.abs(row - y)))
      }
    }
  }
  for (const [x, y] of [[3, 3], [size - 4, 3], [3, size - 4]]) {
    square(x, y, 4, (distance) => distance <= 1 || distance === 3)
  }
  for (const y of [6, 28, 50]) {
    for (const x of [6, 28, 50]) {
      if (cells[y][x] === null) square(x, y, 2, (distance) => distance !== 1)
    }
  }
  for (let i = 8; i < size - 8; i++) {
    cells[i][6] ??= i % 2 === 0
    cells[6][i] ??= i % 2 === 0
  }
  // BCH-encoded version 10 and format L with mask 0.
  for (let i = 0; i < 18; i++) {
    const a = size - 11 + i % 3
    const b = Math.floor(i / 3)
    cells[a][b] = cells[b][a] = Boolean((0x0a4d3 >> i) & 1)
  }
  for (let i = 0; i < 15; i++) {
    const bit = Boolean((0x77c4 >> i) & 1)
    const vertical = i < 6 ? i : i < 8 ? i + 1 : size - 15 + i
    const horizontal = i < 8 ? size - 1 - i : i === 8 ? 7 : 14 - i
    cells[vertical][8] = cells[8][horizontal] = bit
  }
  cells[size - 8][8] = true
  let index = 0
  let ascending = true
  for (let right = size - 1; right > 0; right -= 2) {
    if (right === 6) right--
    for (let step = 0; step < size; step++) {
      const y = ascending ? size - 1 - step : step
      for (const x of [right, right - 1]) {
        if (cells[y][x] !== null) continue
        const bit = (words[index >> 3] >> (7 - index % 8)) & 1
        cells[y][x] = Boolean(bit ^ ((x + y) % 2 === 0))
        index++
      }
    }
    ascending = !ascending
  }
  return cells
}

export function showQr(payload, output = process.stdout) {
  if (!output.isTTY || output.columns < size + 9 || output.rows < 35) throw new Error('terminal')
  const cells = qrMatrix(payload)
  const lines = []
  for (let y = -4; y < size + 4; y += 2) {
    let line = ''
    for (let x = -4; x < size + 4; x++) {
      const upper = cells[y]?.[x] ? 1 : 0
      const lower = cells[y + 1]?.[x] ? 2 : 0
      line += ' ▀▄█'[upper + lower]
    }
    lines.push(`\x1b[30;107m${line}\x1b[0m`)
  }
  output.write(`\x1b[?1049h\x1b[H请用飞书扫码并在手机上确认登录。\n${lines.join('\n')}`)
  return () => output.write('\x1b[2J\x1b[?1049l')
}
