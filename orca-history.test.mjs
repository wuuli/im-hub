import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createOrcaHistory, deliveryEvidence } from './orca-history.mjs'

const automationId = '00000000-0000-4000-8000-000000000001'
const signal = new AbortController().signal
const run = (createdAt, data) => ({
  automationId, createdAt, event: { source: 'webhook', event: 'call', text: JSON.stringify(data) }
})
const reply = (runs, nextCursor = null) => ({ stdout: JSON.stringify({ ok: true, result: { runs, nextCursor } }) })
const batch = (message_id, from) => ({ events: [{ message_id }], from })

test('Orca history follows bounded pages and checks exact payload IDs without logging command data', async () => {
  const logs = []
  let call = 0
  const read = createOrcaHistory({ entry: 'orca.exe', signal, log: (line) => logs.push(line),
    async invoke(entry, args, options) {
      assert.equal(entry, 'orca.exe')
      assert.equal(options.windowsHide, true)
      assert.ok(options.timeout <= 35_000 && options.timeout > 0)
      assert.equal(options.env.ORCA_WEBHOOK_URL, undefined)
      assert.ok(args.includes('local'))
      if (++call === 1) {
        assert.ok(!args.includes('--cursor'))
        return reply([run(30, { message_ids: ['om_exactA', 'om_exactB'], count: 2 })], 'cursor')
      }
      assert.deepEqual(args.slice(-2), ['--cursor', 'cursor'])
      return reply([run(10, { type: 'mentioned', message_id: 'om_old' })])
    }
  })
  const history = await read(automationId, 20)
  assert.equal(deliveryEvidence(history, batch('om_exactA', 20)), 'received')
  assert.equal(deliveryEvidence(history, batch('om_exact', 20)), 'absent')
  assert.equal(deliveryEvidence(history, batch('om_missing', 5)), 'uncovered')
  assert.equal(call, 2)
  assert.ok(logs.every((line) => /orca automations runs 耗时 \d+ 毫秒，退出码 0，结果 ok/.test(line)))
  assert.ok(logs.every((line) => !line.includes(automationId) && !line.includes('om_')))
})

test('Orca history fails closed on CLI timeout and broken replies', async () => {
  for (const [invoke, kind] of [
    [async () => { throw Object.assign(new Error('private command output'), { killed: true }) }, 'timeout'],
    [async () => ({ stdout: 'private invalid JSON' }), 'invalid_reply'],
    [async () => reply([{ ...run(10, {}), automationId: 'another' }]), 'invalid_reply']
  ]) {
    const logs = []
    const read = createOrcaHistory({ entry: 'orca.exe', signal, invoke, log: (line) => logs.push(line) })
    assert.equal(await read(automationId, 20), null)
    assert.match(logs.join('\n'), new RegExp(`结果 ${kind}`))
    assert.doesNotMatch(logs.join('\n'), /private/)
  }
})

test('incomplete webhook event data never proves absence even with an older run', async () => {
  const read = createOrcaHistory({ entry: 'orca.exe', signal, log() {},
    invoke: async () => reply([
      run(30, { message_ids: ['om_visible'], count: 2 }),
      run(10, { message_id: 'om_older' })
    ])
  })
  const history = await read(automationId, 20)
  assert.equal(deliveryEvidence(history, batch('om_visible', 20)), 'received')
  assert.equal(deliveryEvidence(history, batch('om_missing', 20)), 'uncovered')
})
