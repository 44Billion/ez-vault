import test from 'node:test'
import assert from 'node:assert/strict'
import { ask, reply } from '../src/helpers/window-message.js'

test('ask rejects with WINDOW_MESSAGE_TIMEOUT Error on normal timeout', async () => {
  const { port1, port2 } = new MessageChannel()
  try {
    const res = await ask(port1, { code: 'NOSTRDB', payload: {} }, { timeout: 25 })
    assert.equal(res.payload, null)
    assert.ok(res.error instanceof Error)
    assert.equal(res.error.code, 'WINDOW_MESSAGE_TIMEOUT')
    assert.equal(res.error.requestCode, 'NOSTRDB')
    assert.match(res.error.message, /^Timeout for NOSTRDB reqId: /)
  } finally {
    port1.close()
    port2.close()
  }
})

test('ask grants one wake-up grace window when timer fires with wall-clock drift', async t => {
  const { port1, port2 } = new MessageChannel()
  const originalNow = Date.now
  const originalSetTimeout = globalThis.setTimeout
  let fakeNow = 1_000_000
  const scheduled = []
  Date.now = () => fakeNow
  globalThis.setTimeout = (fn, delay) => {
    const entry = { fn, delay, cleared: false }
    scheduled.push(entry)
    return entry
  }
  const originalClearTimeout = globalThis.clearTimeout
  globalThis.clearTimeout = entry => { if (entry) entry.cleared = true }
  t.after(() => {
    Date.now = originalNow
    globalThis.setTimeout = originalSetTimeout
    globalThis.clearTimeout = originalClearTimeout
    port1.close()
    port2.close()
  })

  let receivedEvent
  port2.onmessage = e => { receivedEvent = e }

  const pending = ask(port1, { code: 'NOSTRDB', payload: { method: 'add' } }, {
    timeout: 1000,
    wakeDriftThresholdMs: 5000,
    wakeGraceMs: 30_000
  })

  // Wait for port2 to receive the request.
  await new Promise(resolve => originalSetTimeout(resolve, 10))
  assert.equal(scheduled.length, 1)
  assert.equal(scheduled[0].delay, 1000)

  // Simulate OS suspending the tab for 10 minutes before the timer fires.
  fakeNow += 600_000
  scheduled[0].fn()

  // Must NOT have rejected yet — it should schedule one 30s wake-up grace timer.
  assert.equal(scheduled.length, 2)
  assert.equal(scheduled[1].delay, 30_000)

  // Launcher wakes up and replies within the grace window.
  reply(receivedEvent, { payload: { ok: true } }, { to: port2 })
  const res = await pending
  assert.equal(res.error, undefined)
  assert.deepEqual(res.payload, { ok: true })
  assert.equal(scheduled[1].cleared, true)
})

test('ask rejects after the single wake-up grace window expires with no reply', async t => {
  const { port1, port2 } = new MessageChannel()
  const originalNow = Date.now
  const originalSetTimeout = globalThis.setTimeout
  const originalClearTimeout = globalThis.clearTimeout
  let fakeNow = 2_000_000
  const scheduled = []
  Date.now = () => fakeNow
  globalThis.setTimeout = (fn, delay) => {
    const entry = { fn, delay, cleared: false }
    scheduled.push(entry)
    return entry
  }
  globalThis.clearTimeout = entry => { if (entry) entry.cleared = true }
  t.after(() => {
    Date.now = originalNow
    globalThis.setTimeout = originalSetTimeout
    globalThis.clearTimeout = originalClearTimeout
    port1.close()
    port2.close()
  })

  const pending = ask(port1, { code: 'NOSTRDB', payload: {} }, {
    timeout: 1000,
    wakeDriftThresholdMs: 5000,
    wakeGraceMs: 30_000
  })

  assert.equal(scheduled.length, 1)
  // First wake-up with large drift grants grace.
  fakeNow += 600_000
  scheduled[0].fn()
  assert.equal(scheduled.length, 2)

  // Second drift must NOT grant another grace extension.
  fakeNow += 600_000
  scheduled[1].fn()

  const res = await pending
  assert.ok(res.error instanceof Error)
  assert.equal(res.error.code, 'WINDOW_MESSAGE_TIMEOUT')
  assert.equal(scheduled.length, 2)
})
