import { afterEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { generateSecretKey } from 'libp2r2p/key'
import { resetStorageForTests, initializeStorage, hasMessengerLogs } from '../src/services/storage/index.js'
import * as log from '../src/services/messenger-log/index.js'
import * as secrets from '../src/services/secrets.js'

const styles = new Map()
const createdElements = []

class FakeElement {
  constructor (tag = 'div') {
    this.tagName = tag.toUpperCase()
    this.attributes = new Map()
    this.dataset = {}
    this.innerHTML = ''
    this.children = []
    this.isConnected = true
    this.listeners = new Map()
    this._closestMap = new Map()
  }

  addEventListener (type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set())
    this.listeners.get(type).add(fn)
  }

  removeEventListener (type, fn) {
    this.listeners.get(type)?.delete(fn)
  }

  dispatch (type) {
    for (const fn of [...(this.listeners.get(type) || [])]) fn({ target: this })
  }

  hasAttribute (name) { return this.attributes.has(name) }
  setAttribute (name, value) { this.attributes.set(name, String(value)) }
  removeAttribute (name) { this.attributes.delete(name) }
  toggleAttribute (name, force) {
    const next = force === undefined ? !this.attributes.has(name) : Boolean(force)
    if (next) this.attributes.set(name, '')
    else this.attributes.delete(name)
    return next
  }

  replaceChildren (...nodes) {
    this.children = nodes
  }

  closest (selector) { return this._closestMap.get(selector) ?? null }
  querySelector () { return null }
  querySelectorAll () { return [] }
}

globalThis.window = { top: {} }
globalThis.HTMLElement = FakeElement
globalThis.customElements = { define: () => {}, get: () => null }
globalThis.document = {
  getElementById: id => styles.get(id) || null,
  createElement: tag => {
    const el = new FakeElement(tag)
    createdElements.push(el)
    return el
  },
  head: {
    appendChild: el => {
      if (el.id) styles.set(el.id, el)
    }
  }
}

const { ActivityLog } = await import('../src/components/activity-log.js')

async function flushAsync (ms = 25) {
  await new Promise(resolve => setTimeout(resolve, ms))
}

afterEach(async () => {
  createdElements.length = 0
  secrets.lock()
  await resetStorageForTests()
})

test('activity-log stays lazy while its accordion is closed and renders on open / clears on close', async () => {
  await resetStorageForTests()
  await initializeStorage()
  secrets.unlock(generateSecretKey(), null)

  assert.equal(await hasMessengerLogs(), false)

  const details = new FakeElement('details')
  details.open = false

  const el = new ActivityLog()
  el._closestMap.set('accordion-panel > details', details)
  el.connectedCallback()
  await flushAsync()

  // Closed & empty: sets data-empty without building any table-saw.
  assert.equal(el.hasAttribute('data-empty'), true)
  assert.equal(createdElements.filter(node => node.tagName === 'TABLE-SAW').length, 0)
  assert.equal(el.children.length, 0)

  // Appending logs while closed flips data-empty to false without building table-saw.
  await log.append({
    method: 'signEvent',
    eventKind: 1,
    status: 'success',
    app: { id: 'zillion', name: 'Zillion' },
    params: [{ kind: 1, content: 'hi' }]
  })
  await log.append({
    method: 'signEvent',
    eventKind: 1,
    status: 'success',
    app: { id: 'zillion', name: 'Zillion' },
    params: [{ kind: 1, content: 'hi2' }]
  })
  await flushAsync()

  assert.equal(await hasMessengerLogs(), true)
  assert.equal(el.hasAttribute('data-empty'), false)
  assert.equal(createdElements.filter(node => node.tagName === 'TABLE-SAW').length, 0)
  assert.equal(el.children.length, 0)

  // Opening the accordion renders table-saw on demand.
  details.open = true
  details.dispatch('toggle')
  await flushAsync()

  assert.equal(createdElements.filter(node => node.tagName === 'TABLE-SAW').length, 1)
  assert.equal(el.children.length, 1)
  assert.equal(el.children[0].tagName, 'TABLE-SAW')

  // Closing (or resetVaultView -> collapse) drops the DOM table and closes details.
  el.collapse()
  assert.equal(details.open, false)
  assert.equal(el.children.length, 0)

  // Clearing logs while closed restores data-empty without building table-saw.
  await log.clear()
  await flushAsync()
  assert.equal(await hasMessengerLogs(), false)
  assert.equal(el.hasAttribute('data-empty'), true)
  assert.equal(createdElements.filter(node => node.tagName === 'TABLE-SAW').length, 1)

  el.disconnectedCallback()
})
