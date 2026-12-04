import { afterEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { generateSecretKey, getPublicKey } from 'libp2r2p/key'
import NsecSigner from '../src/services/nsec-signer.js'
import { createSyncController } from '../src/services/sync/index.js'
import { DEFAULT_STALE_CHANNEL_SECONDS } from 'libp2r2p/private-messenger'
import {
  announceContentKeys,
  CONTENT_KEYS_ANNOUNCE_CODE,
  CONTENT_KEY_ASK_STATE_KEY,
  CONTENT_KEYS_REPLY_CODE,
  CONTENT_KEYS_ASK_CODE,
  generateAndPublishContentKey,
  getDebugSnapshot,
  handleMessage,
  nextContentKeyAskRetryAt,
  pruneContentKeyAskState,
  retryDueContentKeyAsks,
  resetDebugSources
} from '../src/services/sync/content-keys.js'
import { TRUSTED_SIGNERS_STATE_CODE } from '../src/services/sync/trusted-signers.js'
import { syncPayloadInvalid } from '../src/services/sync/payload-error.js'
import { NOSTRDB_SYNC_PUSH_CODE } from '../src/services/sync/nostrdb.js'
import * as store from '../src/services/accounts-store.js'
import * as secrets from '../src/services/secrets.js'
import { getState } from '../src/services/storage/index.js'
import { bytesToHex, hexToBytes } from 'libp2r2p/base16'
import { TEMPORARY_STORAGE_KEYS_KEY } from 'libp2r2p/temporary-storage'

const data = new Map()
const sessionData = new Map()
const SYNC_INFO = 'trusted-signer-sync-v1'
const SIGNER_LIST_SYNC_INFO = 'trusted-signer-list-sync-v1'
globalThis.localStorage = {
  clear: () => data.clear(),
  getItem: key => data.has(String(key)) ? data.get(String(key)) : null,
  removeItem: key => { data.delete(String(key)) },
  setItem: (key, value) => { data.set(String(key), String(value)) }
}
globalThis.sessionStorage = {
  clear: () => sessionData.clear(),
  getItem: key => sessionData.has(String(key)) ? sessionData.get(String(key)) : null,
  removeItem: key => { sessionData.delete(String(key)) },
  setItem: (key, value) => { sessionData.set(String(key), String(value)) }
}

if (!globalThis.crypto) globalThis.crypto = crypto
if (!globalThis.btoa) globalThis.btoa = s => Buffer.from(s, 'binary').toString('base64')
if (!globalThis.atob) globalThis.atob = s => Buffer.from(s, 'base64').toString('binary')

afterEach(() => {
  secrets.lock()
  resetDebugSources()
  NsecSigner.releaseAll()
  globalThis.localStorage.clear()
  globalThis.sessionStorage.clear()
})

function seckey () {
  return bytesToHex(generateSecretKey())
}

function pubkeyFromSecret (secret) {
  return getPublicKey(hexToBytes(secret))
}

function nowSeconds () {
  return Math.floor(Date.now() / 1000)
}

function freshCreatedAt (offset = 0) {
  return nowSeconds() - offset
}

function staleCreatedAt (offset = 0) {
  return nowSeconds() - DEFAULT_STALE_CHANNEL_SECONDS - offset
}

function signer (pubkey, options = {}) {
  const sharedCalls = options.sharedCalls || []
  const readRelays = options.readRelays || [`wss://${pubkey}.read-one.example`, `wss://${pubkey}.read-two.example`]
  const writeRelays = options.writeRelays || []
  return {
    sharedCalls,
    getPublicKey: () => pubkey,
    getRelays: async () => ({ read: readRelays, write: writeRelays }),
    withSharedKey: (peerPubkey, info = '') => {
      sharedCalls.push({ peerPubkey, info })
      return signer(`${pubkey}:shared:${peerPubkey}:${info}`, { sharedCalls, readRelays, writeRelays })
    }
  }
}

function createSubscribable (state) {
  const listeners = new Set()
  return {
    ...state,
    get subscriberCount () { return listeners.size },
    subscribe: fn => {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    async emit () {
      await Promise.all([...listeners].map(fn => fn()))
    }
  }
}

function createRelayListUpdates () {
  const subscriptions = []
  return {
    subscriptions,
    subscribe: (pubkeys, options) => {
      const subscription = {
        pubkeys,
        options,
        closed: false,
        emit: update => options.onChange?.(update)
      }
      subscriptions.push(subscription)
      return () => { subscription.closed = true }
    }
  }
}

async function addNsecAccount () {
  const secret = seckey()
  const pubkey = pubkeyFromSecret(secret)
  await store.add({ type: 'nsec', pubkey, name: '', picture: '' })
  await secrets.setNsecSecret(pubkey, secret)
  return { pubkey, secret }
}

async function addContentKey (ownerPubkey, createdAt = freshCreatedAt()) {
  const secret = seckey()
  const pubkey = pubkeyFromSecret(secret)
  await secrets.setContentKeySecret(ownerPubkey, secret, createdAt)
  return { pubkey, secret, createdAt }
}

function fakeMessenger () {
  const sent = []
  return {
    sent,
    ask: async options => sent.push({ method: 'ask', options }),
    reply: async options => sent.push({ method: 'reply', options }),
    yell: async options => sent.push({ method: 'yell', options })
  }
}

function syncMessage ({ channelPubkey, senderPubkey, code, payload, id = 'message-id' }) {
  return {
    type: code === CONTENT_KEYS_ASK_CODE ? 'ask' : code === CONTENT_KEYS_REPLY_CODE ? 'reply' : 'yell',
    channelPubkey,
    event: { id, pubkey: senderPubkey, created_at: 10 },
    payload: { code, payload }
  }
}

async function flushMicrotasks (turns = 14) {
  for (let i = 0; i < turns; i++) await Promise.resolve()
}

async function waitUntil (predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() >= deadline) assert.fail('condition was not met before timeout')
    await new Promise(resolve => setTimeout(resolve, 1))
  }
}

function createManualTimeouts () {
  const timeouts = []
  return {
    timeouts,
    setTimeout (fn, ms) {
      const timer = { fn, ms, cleared: false }
      timeouts.push(timer)
      return timer
    },
    clearTimeout (timer) {
      if (timer) timer.cleared = true
    },
    fire (ms) {
      const timer = timeouts.find(entry => !entry.cleared && entry.ms === ms)
      if (!timer) assert.fail(`no active ${ms}ms timeout`)
      timer.cleared = true
      timer.fn()
      return timer
    }
  }
}

test('sync initialization clears private messenger temporary storage before unlock', async () => {
  globalThis.sessionStorage.setItem('tmp.session', 'encrypted')
  globalThis.sessionStorage.setItem(TEMPORARY_STORAGE_KEYS_KEY, JSON.stringify(['tmp.session']))
  globalThis.localStorage.setItem('tmp.local', 'keep')

  const controller = createSyncController({
    _store: {
      list: () => [],
      subscribe: () => () => {}
    },
    _secrets: {
      isUnlocked: () => false,
      subscribe: () => () => {}
    },
    _trustedSigners: {
      list: () => [],
      subscribe: () => () => {}
    }
  })

  await controller.init()

  assert.equal(globalThis.sessionStorage.getItem('tmp.session'), null)
  assert.equal(globalThis.sessionStorage.getItem(TEMPORARY_STORAGE_KEYS_KEY), null)
  assert.equal(globalThis.localStorage.getItem('tmp.local'), 'keep')
  assert.equal(controller.messenger, null)

  controller.close()
})

test('sync exposes an external NostrDB lane policy and explicit refresh', async () => {
  let syncOptions
  const refreshContexts = []
  const external = createSyncController({
    _store: { list: () => [] },
    _secrets: { isUnlocked: () => false, subscribe: () => () => {} },
    _trustedSigners: { list: () => [], subscribe: () => () => {} },
    _createPeerGuard: () => ({}),
    getNostrDbLaneMode: input => input.channelPubkey === 'channel' ? 'history' : 'recent',
    _createNostrDbSyncController: options => {
      syncOptions = options
      return {
        ensureSubscriptions: () => {},
        refreshLaneModes: async context => {
          refreshContexts.push(context)
          return true
        },
        stop: () => {}
      }
    }
  })

  assert.equal(syncOptions.getLaneMode({
    ownerPubkey: 'owner',
    channelPubkey: 'channel'
  }), 'history')
  assert.equal(await external.refreshNostrDbLaneModes(), true)
  assert.equal(refreshContexts.length, 1)
  external.close()
})

test('sync rejects a non-callable NostrDB lane policy', () => {
  assert.throws(
    () => createSyncController({ getNostrDbLaneMode: true }),
    /INVALID_NOSTRDB_LANE_MODE_GETTER/
  )
})

test('sync orchestration watches nsec channels with identity-only sync options', async () => {
  const deviceSigner = signer('device')
  const accountSigners = {
    nsec1: signer('nsec1', {
      readRelays: ['wss://nsec-one.example', 'wss://nsec-two.example', 'wss://nsec-three.example'],
      writeRelays: ['wss://nsec-write-only.example']
    }),
    bunker1: signer('bunker1', { readRelays: ['wss://bunker-one.example', 'wss://bunker-two.example'] })
  }
  let accounts = [
    { type: 'npub', pubkey: 'npub1' },
    { type: 'nsec', pubkey: 'nsec1' },
    { type: 'bunker', pubkey: 'bunker1' }
  ]
  const storeStub = createSubscribable({
    list: () => accounts
  })
  let unlocked = true
  const secretsStub = createSubscribable({
    isUnlocked: () => unlocked,
    getDeviceSigner: async () => deviceSigner
  })
  const trustedStub = createSubscribable({
    list: () => [{ pubkey: 'trusted1', platform: 'Laptop' }]
  })
  let accountMutationPending = false
  const accountMutationsStub = createSubscribable({})
  const instances = []
  const debugEvents = []
  class FakeMessenger {
    constructor (options) {
      this.options = options
      this.updates = []
      instances.push(this)
    }

    async init (options) {
      this.initOptions = options
      this.options.onDebug?.({
        source: 'private-messenger',
        action: 'watch',
        mode: options.channels[0]?.mode || ''
      })
      return this
    }

    async update (options) {
      this.updates.push(options)
      return this
    }

    nextMessage () { return null }
    close () { this.closed = true }
  }
  const timers = []
  const controller = createSyncController({
    MessengerClass: FakeMessenger,
    _store: storeStub,
    _secrets: secretsStub,
    _trustedSigners: trustedStub,
    _hasPendingMutation: () => accountMutationPending,
    _subscribePendingMutations: accountMutationsStub.subscribe,
    _claimSigner: account => accountSigners[account.pubkey],
    _setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers[timers.length - 1] },
    _clearTimeout: () => {},
    _setInterval: (fn, ms) => ({ fn, ms }),
    _clearInterval: () => {},
    _debug: event => debugEvents.push(event)
  })

  await controller.init()

  assert.equal(instances.length, 1)
  assert.deepEqual(controller.getDebugSnapshot().askStats, {
    contentKeys: { emitted: {}, suppressed: {} },
    nostrDb: { emitted: {}, suppressed: {} }
  })
  assert.equal(controller.getDebugSnapshot().peerGuard.admitted, 0)
  assert.equal(instances[0].options.useContentKeys, false)
  assert.equal(typeof instances[0].options.resolveInboundCoalescing, 'function')
  const deliveryMessage = priority => ({
    payload: { code: NOSTRDB_SYNC_PUSH_CODE, payload: { priority } }
  })
  assert.equal(instances[0].options.resolveInboundPriority(deliveryMessage('lower')), 'lower')
  assert.equal(instances[0].options.resolveInboundPriority(deliveryMessage('lowest')), 'lowest')
  assert.equal(instances[0].options.resolveInboundPriority(deliveryMessage('normal')), null)
  assert.equal(instances[0].options.resolveInboundPriority(deliveryMessage('high')), null)
  assert.equal(typeof instances[0].options.admitInboundPeer, 'function')
  assert.equal(instances[0].initOptions.userSigner, deviceSigner)
  assert.equal(instances[0].initOptions.contentKeySigner, null)
  assert.equal(instances[0].initOptions.mode, 'seeder')
  assert.deepEqual(instances[0].initOptions.relays, [])
  assert.deepEqual(instances[0].initOptions.channels.map(channel => channel.pubkey), [
    `nsec1:shared:nsec1:${SYNC_INFO}`,
    `device:shared:trusted1:${SIGNER_LIST_SYNC_INFO}`
  ])
  assert.deepEqual(accountSigners.nsec1.sharedCalls, [{ peerPubkey: 'nsec1', info: SYNC_INFO }])
  assert.deepEqual(deviceSigner.sharedCalls, [{ peerPubkey: 'trusted1', info: SIGNER_LIST_SYNC_INFO }])
  assert.deepEqual(accountSigners.bunker1.sharedCalls, [])
  assert.deepEqual(instances[0].initOptions.channels.map(channel => channel.mode), ['seeder', 'seeder'])
  assert.deepEqual(instances[0].initOptions.channels[0].relays, ['wss://nsec-one.example', 'wss://nsec-two.example', 'wss://nsec-three.example'])
  assert.deepEqual(instances[0].initOptions.channels[0].sendRelays, ['wss://nsec-one.example', 'wss://nsec-two.example'])
  assert.equal(instances[0].initOptions.channels[0].relays.includes('wss://nsec-write-only.example'), false)
  assert.deepEqual(instances[0].initOptions.channels[0].seeders, ['trusted1'])
  assert.deepEqual(instances[0].initOptions.channels[1].relays, ['wss://relay.44billion.net', 'wss://nos.lol'])
  assert.deepEqual(instances[0].initOptions.channels[1].sendRelays, ['wss://relay.44billion.net', 'wss://nos.lol'])
  assert.deepEqual(instances[0].initOptions.channels[1].seeders, ['trusted1'])
  assert.ok(debugEvents.some(event => event.action === 'watch' && event.mode === 'seeder'))
  assert.ok(timers[0].ms >= 999 && timers[0].ms <= 1000)

  await storeStub.emit()
  assert.equal(instances[0].updates.length, 0)

  accounts = accounts.map(account => account.pubkey === 'nsec1'
    ? { ...account, name: 'Azure Ember', profileEvent: { kind: 0 } }
    : account)
  await storeStub.emit()
  assert.equal(instances[0].updates.length, 0)

  accountSigners.nsec2 = signer('nsec2')
  accounts = [...accounts, { type: 'nsec', pubkey: 'nsec2' }]
  await storeStub.emit()
  assert.equal(instances[0].updates.length, 1)
  assert.deepEqual(instances[0].updates[0].channels.map(channel => channel.pubkey), [
    `nsec1:shared:nsec1:${SYNC_INFO}`,
    `nsec2:shared:nsec2:${SYNC_INFO}`,
    `device:shared:trusted1:${SIGNER_LIST_SYNC_INFO}`
  ])

  await trustedStub.emit()
  assert.equal(instances[0].updates.length, 2)

  await secretsStub.emit()
  assert.equal(instances[0].updates.length, 3)

  accountMutationPending = true
  await accountMutationsStub.emit()
  accountSigners.nsec3 = signer('nsec3')
  accounts = [...accounts, { type: 'nsec', pubkey: 'nsec3' }]
  await secretsStub.emit()
  await storeStub.emit()
  await accountMutationsStub.emit()
  assert.equal(instances[0].updates.length, 3)

  accountMutationPending = false
  await accountMutationsStub.emit()
  assert.equal(instances[0].updates.length, 4)
  assert.ok(instances[0].updates[3].channels.some(channel => channel.pubkey === `nsec3:shared:nsec3:${SYNC_INFO}`))
  assert.equal(accountMutationsStub.subscriberCount, 1)

  unlocked = false
  await secretsStub.emit()
  assert.equal(instances[0].closed, true)
  assert.equal(controller.messenger, null)

  controller.close()
  assert.equal(accountMutationsStub.subscriberCount, 0)
})

test('sync wakes announcements, NostrDB work and the inbox once after unpause', async () => {
  const owner = 'a'.repeat(64)
  const trusted = 'b'.repeat(64)
  const deviceSigner = signer('device')
  const accountSigner = signer(owner)
  const storeStub = createSubscribable({ list: () => [{ type: 'nsec', pubkey: owner }] })
  let unlocked = true
  const secretsStub = createSubscribable({
    isUnlocked: () => unlocked,
    getDeviceSigner: async () => deviceSigner
  })
  const trustedStub = createSubscribable({
    list: () => [{ pubkey: trusted, platform: 'Phone' }],
    listRecords: () => [{ pubkey: trusted, platform: 'Phone', status: 'trusted', updatedAt: 1, actorPubkey: owner }],
    listRemovedForReminder: () => []
  })
  const timers = []
  let announcedContentKeys = 0
  let announcedRanges = 0
  let resumed = 0
  let nextMessages = 0
  class FakeMessenger {
    constructor (options) { this.options = options }
    async init () { return this }
    async update () { return this }
    async nextMessage () { nextMessages++; return null }
    close () {}
  }
  const controller = createSyncController({
    MessengerClass: FakeMessenger,
    _store: storeStub,
    _secrets: secretsStub,
    _trustedSigners: trustedStub,
    _claimSigner: () => accountSigner,
    _subscribePendingMutations: () => () => {},
    _contentKeys: {
      handleMessage: async () => false,
      announceContentKeys: async () => { announcedContentKeys++ },
      resetDebugSources: () => {}
    },
    _trustedSignerSync: {
      TRUSTED_SIGNER_SYNC_INFO: SIGNER_LIST_SYNC_INFO,
      handleMessage: async () => false,
      announceTrustedSignerState: async () => {}
    },
    _createNostrDbSyncController: () => ({
      announceRange: async () => { announcedRanges++ },
      ensureSubscriptions: () => {},
      handleMessage: async () => false,
      resumeAfterPause: async () => { resumed++ },
      stop: () => {}
    }),
    _subscribeRelayListUpdates: () => () => {},
    _isOnline: async () => true,
    _onOnline: () => () => {},
    _setTimeout: (fn, ms) => {
      const timer = { fn, ms }
      timers.push(timer)
      return timer
    },
    _clearTimeout: timer => {
      const index = timers.indexOf(timer)
      if (index >= 0) timers.splice(index, 1)
    },
    _setInterval: () => ({}),
    _clearInterval: () => {}
  })
  await controller.init()
  await flushMicrotasks()
  const initialNextMessages = nextMessages
  const stateChanged = controller.messenger.options.onStateChanged
  assert.equal(typeof stateChanged, 'function')

  stateChanged({ paused: false, pauseReasons: [] })
  stateChanged({ paused: true, pauseReasons: ['capacity', 'network'] })
  stateChanged({ paused: true, pauseReasons: ['capacity', 'network'] })
  stateChanged({ paused: false, pauseReasons: [] })
  await flushMicrotasks()
  assert.equal(resumed, 1)
  const resumeTimer = timers.find(timer => timer.ms === 0)
  assert.ok(resumeTimer)
  await resumeTimer.fn()
  assert.equal(announcedContentKeys, 1)
  assert.equal(announcedRanges, 1)
  assert.equal(nextMessages, initialNextMessages + 1)

  stateChanged({ paused: false, pauseReasons: [] })
  await flushMicrotasks()
  assert.equal(resumed, 1)

  stateChanged({ paused: true, pauseReasons: ['capacity'] })
  stateChanged({ paused: false, pauseReasons: [] })
  await flushMicrotasks()
  assert.equal(resumed, 2)

  const staleStateChanged = stateChanged
  unlocked = false
  await secretsStub.emit()
  unlocked = true
  await secretsStub.emit()
  const currentStateChanged = controller.messenger.options.onStateChanged
  const resumedBeforeStaleCallback = resumed
  staleStateChanged({ paused: true, pauseReasons: ['capacity'] })
  staleStateChanged({ paused: false, pauseReasons: [] })
  await flushMicrotasks()
  assert.equal(resumed, resumedBeforeStaleCallback)
  currentStateChanged({ paused: true, pauseReasons: ['capacity'] })
  currentStateChanged({ paused: false, pauseReasons: [] })
  await flushMicrotasks()
  assert.equal(resumed, resumedBeforeStaleCallback + 1)

  const refreshGate = Promise.withResolvers()
  let holdRefresh = true
  const getDeviceSigner = secretsStub.getDeviceSigner
  secretsStub.getDeviceSigner = async () => {
    if (holdRefresh) await refreshGate.promise
    return deviceSigner
  }
  const refreshing = secretsStub.emit()
  currentStateChanged({ paused: true, pauseReasons: ['network'] })
  currentStateChanged({ paused: false, pauseReasons: [] })
  await flushMicrotasks()
  assert.equal(resumed, resumedBeforeStaleCallback + 1)
  holdRefresh = false
  refreshGate.resolve()
  await refreshing
  await flushMicrotasks()
  assert.equal(resumed, resumedBeforeStaleCallback + 2)
  secretsStub.getDeviceSigner = getDeviceSigner
  controller.close()
})

test('sync refreshes messenger channels when watched account read relays change', async () => {
  const deviceSigner = signer('device')
  const accountSigners = {
    nsec1: signer('nsec1', { readRelays: ['wss://old-one.example', 'wss://old-two.example'] }),
    bunker1: signer('bunker1', { readRelays: ['wss://bunker-one.example', 'wss://bunker-two.example'] })
  }
  const relayUpdates = createRelayListUpdates()
  const storeStub = createSubscribable({
    list: () => [
      { type: 'nsec', pubkey: 'nsec1' },
      { type: 'bunker', pubkey: 'bunker1' }
    ]
  })
  const secretsStub = createSubscribable({
    isUnlocked: () => true,
    getDeviceSigner: async () => deviceSigner
  })
  const trustedStub = createSubscribable({
    list: () => [{ pubkey: 'trusted1', platform: 'Laptop' }]
  })
  const instances = []

  class FakeMessenger {
    constructor () {
      this.updates = []
      instances.push(this)
    }

    async init (options) {
      this.options = options
      return this
    }

    async update (options) {
      this.options = options
      this.updates.push(options)
      return this
    }

    nextMessage () { return null }
    close () { this.closed = true }
  }

  const controller = createSyncController({
    MessengerClass: FakeMessenger,
    _store: storeStub,
    _secrets: secretsStub,
    _trustedSigners: trustedStub,
    _claimSigner: account => accountSigners[account.pubkey],
    _subscribeRelayListUpdates: relayUpdates.subscribe,
    _setTimeout: () => ({}),
    _clearTimeout: () => {},
    _setInterval: () => ({}),
    _clearInterval: () => {}
  })

  await controller.init()

  assert.equal(relayUpdates.subscriptions.length, 1)
  assert.deepEqual(relayUpdates.subscriptions[0].pubkeys, ['nsec1'])
  assert.equal(relayUpdates.subscriptions[0].options.relayType, 'read')
  assert.deepEqual(instances[0].options.channels[0].relays, ['wss://old-one.example', 'wss://old-two.example'])

  await relayUpdates.subscriptions[0].emit({
    pubkey: 'nsec1',
    relays: {
      read: ['wss://old-two.example', 'wss://old-one.example'],
      write: ['wss://changed-write.example']
    }
  })
  await flushMicrotasks()
  assert.equal(instances[0].updates.length, 0)

  await relayUpdates.subscriptions[0].emit({
    pubkey: 'nsec1',
    relays: {
      read: ['wss://new-one.example', 'wss://new-two.example', 'wss://new-three.example'],
      write: []
    }
  })
  await flushMicrotasks()

  assert.equal(instances[0].updates.length, 1)
  assert.deepEqual(instances[0].updates[0].channels[0].relays, ['wss://new-one.example', 'wss://new-two.example', 'wss://new-three.example'])
  assert.deepEqual(instances[0].updates[0].channels[0].sendRelays, ['wss://new-one.example', 'wss://new-two.example'])

  controller.close()

  assert.equal(relayUpdates.subscriptions[0].closed, true)
})

test('sync ignores the first unchanged NIP-65 event for five unlocked accounts', async () => {
  const accounts = Array.from({ length: 5 }, (_value, index) => ({ type: 'nsec', pubkey: `owner-${index}` }))
  const accountSigners = Object.fromEntries(accounts.map(account => [
    account.pubkey,
    signer(account.pubkey, { readRelays: [`wss://${account.pubkey}.read.example`] })
  ]))
  const relayUpdates = createRelayListUpdates()
  const instances = []

  class FakeMessenger {
    constructor () {
      this.updates = []
      instances.push(this)
    }

    async init (options) { this.options = options; return this }
    async update (options) { this.updates.push(options); return this }
    nextMessage () { return null }
    close () {}
  }

  const controller = createSyncController({
    MessengerClass: FakeMessenger,
    _store: createSubscribable({ list: () => accounts }),
    _secrets: createSubscribable({ isUnlocked: () => true, getDeviceSigner: async () => signer('device') }),
    _trustedSigners: createSubscribable({ list: () => [] }),
    _claimSigner: account => accountSigners[account.pubkey],
    _subscribeRelayListUpdates: relayUpdates.subscribe,
    _setTimeout: () => ({}),
    _clearTimeout: () => {},
    _setInterval: () => ({}),
    _clearInterval: () => {}
  })

  await controller.init()
  for (const account of accounts) {
    await relayUpdates.subscriptions[0].emit({
      pubkey: account.pubkey,
      relays: { read: [`wss://${account.pubkey}.read.example`], write: [] }
    })
  }
  await flushMicrotasks()

  assert.equal(instances[0].updates.length, 0)
  await controller.close()
})

test('sync keeps failed owners known without using write relays or blocking ready announcements', async () => {
  const storeStub = createSubscribable({
    list: () => [
      { type: 'nsec', pubkey: 'ready-owner' },
      { type: 'nsec', pubkey: 'write-only-owner' }
    ]
  })
  const secretsStub = createSubscribable({
    isUnlocked: () => true,
    getDeviceSigner: async () => signer('device')
  })
  const trustedStub = createSubscribable({
    list: () => [{ pubkey: 'trusted1', platform: 'Laptop' }]
  })
  const accountSigners = {
    'ready-owner': signer('ready-owner', { readRelays: ['wss://ready.read.example'] }),
    'write-only-owner': signer('write-only-owner', {
      readRelays: [],
      writeRelays: ['wss://must-not-be-used.write.example']
    })
  }
  const errors = []
  const announced = []
  const timers = []
  const relayUpdates = createRelayListUpdates()

  class FakeMessenger {
    async init (options) {
      this.options = options
      return this
    }

    async tell () {}
    nextMessage () { return null }
    close () {}
  }

  const controller = createSyncController({
    MessengerClass: FakeMessenger,
    _store: storeStub,
    _secrets: secretsStub,
    _trustedSigners: trustedStub,
    _claimSigner: account => accountSigners[account.pubkey],
    _subscribeRelayListUpdates: relayUpdates.subscribe,
    _contentKeys: {
      resetDebugSources: () => {},
      handleMessage: async () => false,
      announceContentKeys: async options => announced.push(options)
    },
    _createNostrDbSyncController: () => ({
      announceRange: async () => {},
      handleMessage: async () => false,
      ensureSubscriptions: () => {},
      requestAppBackfill: () => true,
      stop: () => {}
    }),
    _setTimeout: (fn, ms) => {
      const timer = { fn, ms }
      timers.push(timer)
      return timer
    },
    _clearTimeout: () => {},
    _setInterval: () => ({}),
    _clearInterval: () => {},
    onError: err => errors.push(err)
  })

  await controller.init()

  assert.deepEqual(controller.messenger.options.channels.map(channel => channel.pubkey), [
    `ready-owner:shared:ready-owner:${SYNC_INFO}`,
    `device:shared:trusted1:${SIGNER_LIST_SYNC_INFO}`
  ])
  assert.deepEqual(relayUpdates.subscriptions[0].pubkeys.sort(), ['ready-owner', 'write-only-owner'])
  const buildError = errors.find(err => err.code === 'SYNC_CHANNEL_BUILD_FAILED')
  assert.equal(buildError.ownerPubkey, 'write-only-owner')
  assert.equal(buildError.stage, 'resolve-read-relays')
  assert.equal(errors.some(err => err.message === 'UNKNOWN_CHANNEL'), false)

  await timers.find(timer => timer.ms === 1000).fn()

  assert.deepEqual(announced.map(entry => entry.ownerPubkey), ['ready-owner'])
  assert.equal(announced.some(entry => entry.channelPubkey === 'write-only-owner'), false)
  await controller.close()
})

test('sync app backfill accepts valid unlocked requests even when no trusted peers exist', () => {
  const ownerPubkey = '1'.repeat(64)
  const calls = []
  const controller = createSyncController({
    _store: {
      list: () => [{ type: 'nsec', pubkey: ownerPubkey }]
    },
    _secrets: {
      isUnlocked: () => true
    },
    _trustedSigners: {
      list: () => []
    },
    _createNostrDbSyncController: () => ({
      requestAppBackfill: (payload, context) => {
        calls.push({ payload, context })
        return false
      },
      ensureSubscriptions: () => {},
      stop: () => {}
    }),
    _setTimeout: () => ({}),
    _clearTimeout: () => {},
    _setInterval: () => ({}),
    _clearInterval: () => {}
  })

  assert.equal(controller.requestNostrDbAppBackfill({ ownerPubkey, appId: 'app-1' }), true)
  assert.equal(controller.requestNostrDbAppBackfill({ ownerPubkey, appId: '' }), false)
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0].payload, { ownerPubkey, appId: 'app-1' })
  assert.equal(calls[0].context.deferAppBackfillPeerResolution, false)
  assert.equal(calls[0].context.trustedByPubkey.size, 0)

  controller.close()
})

test('sync app backfill accepts valid locked requests as deferred intents', () => {
  const ownerPubkey = '2'.repeat(64)
  const calls = []
  const controller = createSyncController({
    _store: {
      list: () => [{ type: 'nsec', pubkey: ownerPubkey }]
    },
    _secrets: {
      isUnlocked: () => false
    },
    _trustedSigners: {
      list: () => []
    },
    _createNostrDbSyncController: () => ({
      requestAppBackfill: (payload, context) => {
        calls.push({ payload, context })
        return true
      },
      ensureSubscriptions: () => {},
      stop: () => {}
    }),
    _setTimeout: () => ({}),
    _clearTimeout: () => {},
    _setInterval: () => ({}),
    _clearInterval: () => {}
  })

  assert.equal(controller.requestNostrDbAppBackfill({ ownerPubkey, appId: 'app-1' }), true)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].context.deferAppBackfillPeerResolution, true)

  controller.close()
})

test('sync announces trusted-signer state over one-to-one device channels', async () => {
  const trusted = '1'.repeat(64)
  const actor = '2'.repeat(64)
  const other = '3'.repeat(64)
  const deviceSigner = signer('device')
  const storeStub = createSubscribable({
    list: () => []
  })
  const secretsStub = createSubscribable({
    isUnlocked: () => true,
    getDeviceSigner: async () => deviceSigner
  })
  const trustedStub = createSubscribable({
    list: () => [
      { pubkey: trusted, platform: 'Phone' },
      { pubkey: other, platform: 'Tablet' }
    ],
    listRecords: () => [
      { pubkey: trusted, platform: 'Phone', status: 'trusted', updatedAt: 10, actorPubkey: actor },
      { pubkey: other, platform: 'Tablet', status: 'trusted', updatedAt: 11, actorPubkey: actor }
    ]
  })
  const timers = []
  const tells = []

  class FakeMessenger {
    async init (options) {
      this.options = options
      return this
    }

    async tell (options) {
      tells.push(options)
    }

    nextMessage () { return null }
    close () {}
  }

  const controller = createSyncController({
    MessengerClass: FakeMessenger,
    _store: storeStub,
    _secrets: secretsStub,
    _trustedSigners: trustedStub,
    _contentKeys: {
      resetDebugSources: () => {},
      handleMessage: async () => false,
      announceContentKeys: async () => {}
    },
    _createNostrDbSyncController: () => ({
      ensureSubscriptions: () => {},
      announceRange: async () => {},
      handleMessage: async () => false,
      stop: () => {}
    }),
    _setTimeout: (fn, ms) => {
      const timer = { fn, ms }
      timers.push(timer)
      return timer
    },
    _clearTimeout: () => {},
    _setInterval: () => ({}),
    _clearInterval: () => {}
  })

  await controller.init()
  await timers.find(timer => timer.ms === 1000).fn()

  assert.deepEqual(controller.messenger.options.channels.map(channel => channel.pubkey), [
    `device:shared:${trusted}:${SIGNER_LIST_SYNC_INFO}`,
    `device:shared:${other}:${SIGNER_LIST_SYNC_INFO}`
  ])
  assert.equal(tells.length, 2)
  const trustedTell = tells.find(call => call.receiverPubkey === trusted)
  const otherTell = tells.find(call => call.receiverPubkey === other)
  assert.equal(trustedTell.channelPubkey, `device:shared:${trusted}:${SIGNER_LIST_SYNC_INFO}`)
  assert.equal(trustedTell.code, TRUSTED_SIGNERS_STATE_CODE)
  assert.deepEqual(trustedTell.payload.entries, [
    { pubkey: other, platform: 'Tablet', status: 'trusted', updatedAt: 11, actorPubkey: actor }
  ])
  assert.equal(otherTell.channelPubkey, `device:shared:${other}:${SIGNER_LIST_SYNC_INFO}`)
  assert.equal(otherTell.code, TRUSTED_SIGNERS_STATE_CODE)
  assert.deepEqual(otherTell.payload.entries, [
    { pubkey: trusted, platform: 'Phone', status: 'trusted', updatedAt: 10, actorPubkey: actor }
  ])

  controller.close()
})

test('sync forgets the local device from trusted signer records on refresh', async () => {
  const deviceSigner = signer('device')
  let trustedRecords = [
    { pubkey: 'device', platform: 'This device', status: 'trusted', updatedAt: 10, actorPubkey: 'actor' },
    { pubkey: 'peer', platform: 'Peer device', status: 'trusted', updatedAt: 11, actorPubkey: 'actor' }
  ]
  let forgotten = ''
  const storeStub = createSubscribable({
    list: () => []
  })
  const secretsStub = createSubscribable({
    isUnlocked: () => true,
    getDeviceSigner: async () => deviceSigner
  })
  const trustedStub = createSubscribable({
    list: () => trustedRecords
      .filter(record => record.status === 'trusted')
      .map(record => ({ pubkey: record.pubkey, platform: record.platform })),
    listRecords: () => trustedRecords,
    listRemovedForReminder: () => [],
    forgetLocal: pubkey => {
      forgotten = pubkey
      trustedRecords = trustedRecords.filter(record => record.pubkey !== pubkey)
    }
  })
  const instances = []

  class FakeMessenger {
    async init (options) {
      this.options = options
      instances.push(this)
      return this
    }

    nextMessage () { return null }
    close () {}
  }

  const controller = createSyncController({
    MessengerClass: FakeMessenger,
    _store: storeStub,
    _secrets: secretsStub,
    _trustedSigners: trustedStub,
    _contentKeys: {
      resetDebugSources: () => {},
      handleMessage: async () => false,
      announceContentKeys: async () => {}
    },
    _createNostrDbSyncController: () => ({
      ensureSubscriptions: () => {},
      announceRange: async () => {},
      handleMessage: async () => false,
      stop: () => {}
    }),
    _setTimeout: () => ({}),
    _clearTimeout: () => {},
    _setInterval: () => ({}),
    _clearInterval: () => {}
  })

  await controller.init()

  assert.equal(forgotten, 'device')
  assert.deepEqual([...controller.trustedByPubkey.keys()], ['peer'])
  assert.deepEqual(instances[0].options.channels.map(channel => channel.pubkey), [
    `device:shared:peer:${SIGNER_LIST_SYNC_INFO}`
  ])

  controller.close()
})

test('sync drains messages enqueued while another message is being handled', async () => {
  const storeStub = createSubscribable({
    list: () => [{ type: 'nsec', pubkey: 'nsec1' }]
  })
  const secretsStub = createSubscribable({
    isUnlocked: () => true,
    getDeviceSigner: async () => signer('device')
  })
  const trustedStub = createSubscribable({
    list: () => [{ pubkey: 'trusted1', platform: 'Laptop' }]
  })
  const handled = []
  const debugEvents = []
  let messenger = null
  class FakeMessenger {
    constructor (options) {
      this.options = options
      this.queue = [{ id: 'a' }]
      messenger = this
    }

    async init (options) {
      this.initOptions = options
      return this
    }

    async nextMessage () {
      const message = this.queue.shift()
      return message ? { message, ack: async () => true, nack: async () => { this.queue.unshift(message); return true } } : null
    }

    close () {}
  }

  const controller = createSyncController({
    MessengerClass: FakeMessenger,
    _store: storeStub,
    _secrets: secretsStub,
    _trustedSigners: trustedStub,
    _contentKeys: {
      resetDebugSources: () => {},
      announceContentKeys: async () => {},
      handleMessage: async message => {
        handled.push(message.id)
        if (message.id === 'a') {
          messenger.queue.push({ id: 'b' })
          messenger.options.onMessageQueued()
          await Promise.resolve()
        }
      }
    },
    _claimSigner: () => signer('nsec1'),
    _setTimeout: () => ({}),
    _clearTimeout: () => {},
    _setInterval: () => ({}),
    _clearInterval: () => {},
    _debug: event => debugEvents.push(event)
  })

  await controller.init()
  await flushMicrotasks(32)

  assert.deepEqual(handled, ['a', 'b'])
  assert.equal(await messenger.nextMessage(), null)
  assert.deepEqual(
    debugEvents
      .filter(event => event.action === 'drain' && event.phase === 'end')
      .map(event => event.handled),
    [2]
  )

  controller.close()
})

test('sync propagates a false acknowledgement without retrying a lost delivery', async () => {
  const message = {
    type: 'reply',
    channelPubkey: 'channel',
    provenance: 'direct',
    event: { id: 'event-ack-false', pubkey: 'trusted1' },
    payload: { code: 'probe' }
  }
  const acknowledgements = []
  const deferrals = []
  const errors = []
  const handled = []
  const progress = { version: 1, messageEventId: 'event-ack-false', payloadIndex: 0, processedEvents: 3 }
  const checkpoint = async () => true
  const ownership = new AbortController()

  class FakeMessenger {
    constructor () {
      this.queue = [message]
    }

    async init () { return this }
    async nextMessage () {
      const next = this.queue.shift()
      return next
        ? {
            message: next,
            progress,
            checkpoint,
            ownershipSignal: ownership.signal,
            lastFailure: { code: 'QUEUE_RESERVATION_TAKEN_OVER' },
            ack: async () => {
              acknowledgements.push(next.event.id)
              ownership.abort(new Error('ownership lost'))
              return false
            },
            nack: async options => {
              deferrals.push({ id: next.event.id, options })
              return true
            }
          }
        : null
    }

    close () {}
  }

  const controller = createSyncController({
    MessengerClass: FakeMessenger,
    _store: createSubscribable({ list: () => [{ type: 'nsec', pubkey: 'nsec1' }] }),
    _secrets: createSubscribable({ isUnlocked: () => true, getDeviceSigner: async () => signer('device') }),
    _trustedSigners: createSubscribable({ list: () => [{ pubkey: 'trusted1', platform: 'Laptop' }] }),
    _contentKeys: {
      resetDebugSources: () => {},
      announceContentKeys: async () => {},
      handleMessage: async (_message, context) => {
        handled.push(context)
        return true
      }
    },
    _claimSigner: () => signer('nsec1'),
    _setInterval: () => ({}),
    _clearInterval: () => {},
    onError: error => errors.push(error)
  })

  try {
    await controller.init()
    await waitUntil(() => errors.length === 1)
    assert.equal(handled.length, 1)
    assert.deepEqual(handled[0].progress, progress)
    assert.equal(handled[0].checkpoint, checkpoint)
    assert.equal(handled[0].signal.aborted, true)
    assert.deepEqual(acknowledgements, ['event-ack-false'])
    assert.deepEqual(deferrals, [])
    assert.equal(errors[0].code, 'INBOX_ACK_FAILED')
    assert.equal(errors[0].cause.code, 'QUEUE_RESERVATION_TAKEN_OVER')
  } finally {
    controller.close()
  }
})

test('sync defers a message-scoped publication failure and continues with the next delivery', async () => {
  const owner = 'a'.repeat(64)
  const handled = []
  const acknowledgements = []
  const rejections = []
  const timers = []
  class FakeMessenger {
    constructor () {
      this.queue = [{ id: 'failed-reply' }, { id: 'next-message' }]
    }

    async init () { return this }
    async nextMessage () {
      const message = this.queue.shift()
      if (!message) return null
      return {
        message,
        ack: async () => { acknowledgements.push(message.id); return true },
        nack: async options => { rejections.push({ id: message.id, options }); return true }
      }
    }

    close () {}
  }
  const controller = createSyncController({
    MessengerClass: FakeMessenger,
    _store: createSubscribable({ list: () => [{ type: 'nsec', pubkey: owner }] }),
    _secrets: createSubscribable({ isUnlocked: () => true, getDeviceSigner: async () => signer('device') }),
    _trustedSigners: createSubscribable({ list: () => [] }),
    _claimSigner: () => signer(owner),
    _contentKeys: {
      resetDebugSources: () => {},
      announceContentKeys: async () => {},
      handleMessage: async message => {
        handled.push(message.id)
        if (message.id === 'failed-reply') {
          throw Object.assign(new Error('reply not published'), {
            code: 'CONTENT_KEY_REPLY_PUBLICATION_FAILED',
            inboxRetryScope: 'message'
          })
        }
      }
    },
    _trustedSignerSync: {
      handleMessage: async () => false,
      announceTrustedSignerState: async () => {}
    },
    _createNostrDbSyncController: () => ({
      ensureSubscriptions: () => {},
      announceRange: async () => {},
      handleMessage: async () => false,
      stop: () => {}
    }),
    _setTimeout: (fn, ms) => {
      const timer = { fn, ms }
      timers.push(timer)
      return timer
    },
    _clearTimeout: () => {},
    _setInterval: () => ({}),
    _clearInterval: () => {},
    onError: () => {}
  })

  await controller.init()
  await flushMicrotasks(32)

  assert.deepEqual(handled, ['failed-reply', 'next-message'])
  assert.deepEqual(acknowledgements, ['next-message'])
  assert.deepEqual(rejections, [{
    id: 'failed-reply',
    options: { retryAfterMs: 30000 }
  }])
  assert.ok(timers.some(timer => timer.ms === 30000))
  controller.close()
})

test('sync stops the drain for a publication failure that requires connectivity', async () => {
  const owner = 'a'.repeat(64)
  const handled = []
  const rejections = []
  class FakeMessenger {
    constructor () {
      this.queue = [{ id: 'offline-reply' }, { id: 'must-wait' }]
    }

    async init () { return this }
    async nextMessage () {
      const message = this.queue.shift()
      if (!message) return null
      return {
        message,
        ack: async () => true,
        nack: async options => { rejections.push({ id: message.id, options }); return true }
      }
    }

    close () {}
  }
  const controller = createSyncController({
    MessengerClass: FakeMessenger,
    _store: createSubscribable({ list: () => [{ type: 'nsec', pubkey: owner }] }),
    _secrets: createSubscribable({ isUnlocked: () => true, getDeviceSigner: async () => signer('device') }),
    _trustedSigners: createSubscribable({ list: () => [] }),
    _claimSigner: () => signer(owner),
    _contentKeys: {
      resetDebugSources: () => {},
      announceContentKeys: async () => {},
      handleMessage: async message => {
        handled.push(message.id)
        throw Object.assign(new Error('offline'), {
          code: 'CONTENT_KEY_REPLY_PUBLICATION_FAILED',
          inboxRetryScope: 'message',
          retryWhenOnline: true,
          retryAt: Date.now() + 5000
        })
      }
    },
    _trustedSignerSync: {
      handleMessage: async () => false,
      announceTrustedSignerState: async () => {}
    },
    _createNostrDbSyncController: () => ({
      ensureSubscriptions: () => {},
      announceRange: async () => {},
      handleMessage: async () => false,
      stop: () => {}
    }),
    _setTimeout: () => ({}),
    _clearTimeout: () => {},
    _setInterval: () => ({}),
    _clearInterval: () => {},
    onError: () => {}
  })

  await controller.init()
  await flushMicrotasks(32)

  assert.deepEqual(handled, ['offline-reply'])
  assert.equal(rejections[0].id, 'offline-reply')
  assert.ok(rejections[0].options.retryAfterMs > 0)
  assert.equal(controller.messenger.queue[0].id, 'must-wait')
  controller.close()
})

test('sync defers a timed-out handler, runs the next item and never overlaps the stalled one', async () => {
  const timers = createManualTimeouts()
  const firstHandler = Promise.withResolvers()
  const handled = []
  const acknowledgements = []
  const deferrals = []
  const signals = []
  const debugEvents = []
  const scopedMessenger = Object.freeze({
    ask: async () => {},
    reply: async () => {},
    tell: async () => {},
    yell: async () => {}
  })
  const firstMessage = { type: 'reply', channelPubkey: 'channel', provenance: 'direct', event: { id: 'event-first', pubkey: 'trusted1' }, payload: { code: 'probe' } }
  const secondMessage = { type: 'reply', channelPubkey: 'channel', provenance: 'direct', event: { id: 'event-second', pubkey: 'trusted1' }, payload: { code: 'probe' } }
  let messenger = null

  class FakeMessenger {
    constructor (options) {
      this.options = options
      this.queue = [firstMessage, secondMessage]
      messenger = this
    }

    async init () { return this }
    async nextMessage () {
      const message = this.queue.shift()
      return message
        ? {
            message,
            capacityEgress: scopedMessenger,
            ack: async () => { acknowledgements.push(message.event.id); return true },
            nack: async options => { deferrals.push({ id: message.event.id, options }); return true }
          }
        : null
    }

    close () {}
  }

  const controller = createSyncController({
    MessengerClass: FakeMessenger,
    _store: createSubscribable({ list: () => [{ type: 'nsec', pubkey: 'nsec1' }] }),
    _secrets: createSubscribable({ isUnlocked: () => true, getDeviceSigner: async () => signer('device') }),
    _trustedSigners: createSubscribable({ list: () => [{ pubkey: 'trusted1', platform: 'Laptop' }] }),
    _contentKeys: {
      resetDebugSources: () => {},
      announceContentKeys: async () => {},
      handleMessage: async (message, context) => {
        handled.push(message.event.id)
        signals.push(context.signal)
        assert.equal(context.messenger, scopedMessenger)
        if (message === firstMessage) await firstHandler.promise
        return true
      }
    },
    _claimSigner: () => signer('nsec1'),
    _setTimeout: timers.setTimeout,
    _clearTimeout: timers.clearTimeout,
    _setInterval: () => ({}),
    _clearInterval: () => {},
    _debug: event => debugEvents.push(event)
  })

  try {
    await controller.init()
    await waitUntil(() => handled.length === 1)
    timers.fire(5 * 60 * 1000)
    await waitUntil(() => handled.length === 2 && acknowledgements.includes('event-second'))

    assert.deepEqual(acknowledgements, ['event-second'])
    assert.deepEqual(deferrals, [{ id: 'event-first', options: { retryAfterMs: 30000 } }])
    assert.equal(signals[0].aborted, true)
    assert.equal(controller.getDebugSnapshot().inboxHandlers.stalled, 1)
    const timeoutDiagnostic = debugEvents.find(event => event.action === 'inbox-handler-timeout')
    assert.equal(timeoutDiagnostic?.operationCode, 'probe')
    assert.equal(timeoutDiagnostic?.stalledHandlerCount, 1)
    assert.equal(JSON.stringify(timeoutDiagnostic).includes('event-first'), false)

    messenger.queue.push(firstMessage)
    messenger.options.onMessageQueued()
    await waitUntil(() => deferrals.length === 2)
    assert.deepEqual(handled, ['event-first', 'event-second'])
    assert.deepEqual(deferrals[1], { id: 'event-first', options: { retryAfterMs: 30000 } })

    firstHandler.resolve()
    await waitUntil(() => controller.getDebugSnapshot().inboxHandlers.stalled === 0)
  } finally {
    firstHandler.resolve()
    controller.close()
  }
})

test('sync bounds timed-out handlers at four and resumes when one settles', async () => {
  const timers = createManualTimeouts()
  const handled = []
  const acknowledgements = []
  const deferrals = []
  const debugEvents = []
  const pending = Array.from({ length: 4 }, () => Promise.withResolvers())
  const messages = Array.from({ length: 6 }, (_, index) => ({
    type: 'reply',
    channelPubkey: 'channel',
    provenance: 'direct',
    event: { id: `event-${index}`, pubkey: 'trusted1' },
    payload: { code: 'bounded-probe' }
  }))
  let nextCalls = 0

  class FakeMessenger {
    constructor (options) {
      this.options = options
      this.queue = [...messages]
    }

    async init () { return this }
    async nextMessage () {
      nextCalls++
      const message = this.queue.shift()
      return message
        ? {
            message,
            ack: async () => { acknowledgements.push(message.event.id); return true },
            nack: async options => { deferrals.push({ id: message.event.id, options }); return true }
          }
        : null
    }

    close () {}
  }

  const controller = createSyncController({
    MessengerClass: FakeMessenger,
    _store: createSubscribable({ list: () => [{ type: 'nsec', pubkey: 'nsec1' }] }),
    _secrets: createSubscribable({ isUnlocked: () => true, getDeviceSigner: async () => signer('device') }),
    _trustedSigners: createSubscribable({ list: () => [{ pubkey: 'trusted1', platform: 'Laptop' }] }),
    _contentKeys: {
      resetDebugSources: () => {},
      announceContentKeys: async () => {},
      handleMessage: async message => {
        handled.push(message.event.id)
        const index = messages.indexOf(message)
        if (index < pending.length) await pending[index].promise
        return true
      }
    },
    _claimSigner: () => signer('nsec1'),
    _setTimeout: timers.setTimeout,
    _clearTimeout: timers.clearTimeout,
    _setInterval: () => ({}),
    _clearInterval: () => {},
    _debug: event => debugEvents.push(event)
  })

  try {
    await controller.init()
    await waitUntil(() => handled.length === 1)
    for (let count = 1; count <= 4; count++) {
      timers.fire(5 * 60 * 1000)
      await waitUntil(() => deferrals.length === count)
      if (count < 4) await waitUntil(() => handled.length === count + 1)
    }

    assert.equal(nextCalls, 4)
    assert.deepEqual(handled, ['event-0', 'event-1', 'event-2', 'event-3'])
    assert.deepEqual(deferrals.map(entry => entry.options), Array(4).fill({ retryAfterMs: 30000 }))
    assert.equal(debugEvents.filter(event => event.action === 'inbox-handler-timeout').length, 4)
    assert.equal(controller.getDebugSnapshot().inboxHandlers.stalled, 4)

    pending[0].resolve()
    await waitUntil(() => handled.includes('event-4') && acknowledgements.includes('event-4'))
    await waitUntil(() => acknowledgements.includes('event-5'))
    assert.equal(nextCalls >= 5, true)
    assert.equal(controller.getDebugSnapshot().inboxHandlers.stalled, 3)
  } finally {
    controller.close()
    for (const handler of pending) handler.resolve()
  }
})

test('capacity pressure wakes the drain for already-persisted inbox items', async () => {
  const storeStub = createSubscribable({
    list: () => [{ type: 'nsec', pubkey: 'nsec1' }]
  })
  const secretsStub = createSubscribable({
    isUnlocked: () => true,
    getDeviceSigner: async () => signer('device')
  })
  const trustedStub = createSubscribable({
    list: () => [{ pubkey: 'trusted1', platform: 'Laptop' }]
  })
  const handled = []
  let messenger = null
  class FakeMessenger {
    constructor (options) {
      this.options = options
      this.queue = []
      messenger = this
    }

    async init () { return this }
    readStatus () { return { closed: false, paused: true, pauseReasons: ['capacity'] } }
    async nextMessage () {
      const message = this.queue.shift()
      return message
        ? { message, ack: async () => true, nack: async () => false }
        : null
    }

    close () {}
  }

  const controller = createSyncController({
    MessengerClass: FakeMessenger,
    _store: storeStub,
    _secrets: secretsStub,
    _trustedSigners: trustedStub,
    _contentKeys: {
      resetDebugSources: () => {},
      announceContentKeys: async () => {},
      handleMessage: async message => { handled.push(message.id) }
    },
    _claimSigner: () => signer('nsec1'),
    _setTimeout: () => ({}),
    _clearTimeout: () => {},
    _setInterval: () => ({}),
    _clearInterval: () => {}
  })

  await controller.init()
  await flushMicrotasks()
  messenger.queue.push({ id: 'durable-capacity-item' })
  messenger.options.onMessageQueued()
  await flushMicrotasks()

  assert.deepEqual(handled, ['durable-capacity-item'])
  assert.equal(await messenger.nextMessage(), null)
  controller.close()
})

test('sync defers initial deliveries until their local channel snapshot is installed', async t => {
  const handled = []; const acknowledgments = []
  let account = 'nsec1'
  class LocalReadyMessenger {
    constructor (options) { this.options = options; this.queue = [] }
    async init (options) { return this.update(options) }
    async update (options) {
      const channel = options.channels[0]
      this.queue.push({ channelPubkey: channel.pubkey })
      this.options.onMessageQueued()
      await flushMicrotasks()
      assert.equal(handled.length, acknowledgments.length)
      assert.equal(this.queue.length, 1, 'initial callback must not consume a new channel before its routing snapshot')
      return this
    }
    async nextMessage () {
      const message = this.queue.shift()
      return message ? { message, ack: async () => acknowledgments.push(message), nack: async () => this.queue.unshift(message) } : null
    }
    close () {}
  }
  const controller = createSyncController({
    MessengerClass: LocalReadyMessenger,
    _store: createSubscribable({ list: () => [{ type: 'nsec', pubkey: account }] }),
    _secrets: createSubscribable({ isUnlocked: () => true, getDeviceSigner: async () => signer('device') }),
    _trustedSigners: createSubscribable({ list: () => [] }),
    _claimSigner: value => signer(value.pubkey),
    _contentKeys: {
      resetDebugSources () {}, announceContentKeys: async () => {},
      handleMessage: async (message, context) => { handled.push(context.ownerPubkeyForChannel(message.channelPubkey)); return true }
    },
    _setTimeout: () => ({}), _clearTimeout () {}, _setInterval: () => ({}), _clearInterval () {}
  })
  t.after(() => controller.close())
  await controller.init(); await flushMicrotasks()
  assert.deepEqual(handled, ['nsec1'])
  account = 'nsec2'
  await controller.refresh(); await flushMicrotasks()
  assert.deepEqual(handled, ['nsec1', 'nsec2'])
  assert.equal(acknowledgments.length, 2)
})

test('sync announces content-key changes immediately and restarts the four-hour cadence', async () => {
  const storeStub = createSubscribable({
    list: () => [{ type: 'nsec', pubkey: 'nsec1' }]
  })
  const contentKeyListeners = new Set()
  const secretsStub = createSubscribable({
    isUnlocked: () => true,
    getDeviceSigner: async () => signer('device'),
    subscribeContentKeys: fn => {
      contentKeyListeners.add(fn)
      return () => contentKeyListeners.delete(fn)
    }
  })
  const trustedStub = createSubscribable({
    list: () => [{ pubkey: 'trusted1', platform: 'Laptop' }]
  })
  const announced = []
  const intervals = []
  const clearedIntervals = []
  const timers = []

  class FakeMessenger {
    async init (options) {
      this.options = options
      return this
    }

    nextMessage () { return null }
    close () {}
  }

  const controller = createSyncController({
    MessengerClass: FakeMessenger,
    _store: storeStub,
    _secrets: secretsStub,
    _trustedSigners: trustedStub,
    _contentKeys: {
      resetDebugSources: () => {},
      handleMessage: async () => false,
      announceContentKeys: async options => announced.push(options)
    },
    _claimSigner: () => signer('nsec1'),
    _setTimeout: (fn, ms) => {
      const timer = { fn, ms }
      timers.push(timer)
      return timer
    },
    _clearTimeout: () => {},
    _setInterval: (fn, ms) => {
      const interval = { fn, ms }
      intervals.push(interval)
      return interval
    },
    _clearInterval: interval => clearedIntervals.push(interval)
  })

  await controller.init()
  for (const fn of contentKeyListeners) fn('nsec1')

  const immediateTimer = timers.find(timer => timer.ms === 0)
  assert.ok(immediateTimer)
  await immediateTimer.fn()

  assert.equal(announced.length, 1)
  assert.equal(announced[0].ownerPubkey, 'nsec1')
  assert.equal(announced[0].channelPubkey, `nsec1:shared:nsec1:${SYNC_INFO}`)
  assert.deepEqual(announced[0].receiverPubkeys, ['trusted1'])
  assert.equal(intervals[0].ms, 4 * 60 * 60 * 1000)
  assert.deepEqual(clearedIntervals, [intervals[0]])
  assert.equal(intervals[1].ms, 4 * 60 * 60 * 1000)

  controller.close()
})

test('sync announcement retries are independent per owner and honor circuit deadlines', async () => {
  let now = 1_000_000
  const retryAt = now + 5 * 60 * 1000
  const firstOwner = 'a'.repeat(64)
  const secondOwner = 'b'.repeat(64)
  const timers = new Set()
  const attempts = new Map()
  const announced = []

  class FakeMessenger {
    async init () { return this }
    async update () { return this }
    async tell () {}
    nextMessage () { return null }
    close () {}
  }

  const controller = createSyncController({
    MessengerClass: FakeMessenger,
    _store: createSubscribable({
      list: () => [
        { type: 'nsec', pubkey: firstOwner },
        { type: 'nsec', pubkey: secondOwner }
      ]
    }),
    _secrets: createSubscribable({
      isUnlocked: () => true,
      getDeviceSigner: async () => signer('device'),
      subscribeContentKeys: () => () => {}
    }),
    _trustedSigners: createSubscribable({
      list: () => [{ pubkey: 'trusted1', platform: 'Laptop' }]
    }),
    _claimSigner: account => signer(account.pubkey),
    _contentKeys: {
      resetDebugSources: () => {},
      handleMessage: async () => false,
      announceContentKeys: async options => {
        const count = (attempts.get(options.ownerPubkey) || 0) + 1
        attempts.set(options.ownerPubkey, count)
        if (options.ownerPubkey === firstOwner && count === 1) {
          return {
            delivery: {
              reports: [{
                success: false,
                promise: Promise.resolve({
                  errors: [{
                    relay: 'wss://limited.example',
                    reason: Object.assign(new Error('rate-limited: wait'), { retryAt })
                  }]
                })
              }]
            }
          }
        }
        announced.push(options.ownerPubkey)
      }
    },
    _trustedSignerSync: {
      announceTrustedSignerState: async () => {},
      handleMessage: async () => false
    },
    _createNostrDbSyncController: () => ({
      announceRange: async () => {},
      handleMessage: async () => false,
      ensureSubscriptions: () => {},
      requestAppBackfill: () => true,
      stop: () => {}
    }),
    _now: () => now,
    _setTimeout: (fn, ms) => {
      const timer = { fn, ms, at: now + ms }
      timers.add(timer)
      return timer
    },
    _clearTimeout: timer => timers.delete(timer),
    _setInterval: () => ({}),
    _clearInterval: () => {},
    onError: () => {}
  })

  await controller.init()
  const initial = [...timers].find(timer => timer.ms === 1000)
  timers.delete(initial)
  await initial.fn()

  assert.equal(attempts.get(firstOwner), 1)
  assert.equal(attempts.get(secondOwner), 1)
  assert.ok([...timers].some(timer => timer.at === retryAt))

  now = retryAt - 1
  controller.scheduleAnnounce(secondOwner, { immediate: true })
  const immediate = [...timers].find(timer => timer.ms === 0)
  timers.delete(immediate)
  await immediate.fn()

  assert.equal(attempts.get(firstOwner), 1)
  assert.equal(attempts.get(secondOwner), 2)

  now = retryAt
  const retry = [...timers].find(timer => timer.at === retryAt)
  timers.delete(retry)
  await retry.fn()
  assert.equal(attempts.get(firstOwner), 2)

  controller.close()
})

test('decouples range, content-key, and trusted-signer announcement triggers', async () => {
  let now = 1_000_000
  const owner = 'a'.repeat(64)
  const timers = new Set()
  const intervals = []
  const contentKeyListeners = []
  let nostrDbContext = null
  let contentKeyCalls = 0
  let rangeCalls = 0
  let trustedCalls = 0
  let failNextTrusted = false

  class FakeMessenger {
    async init () { return this }
    async update () { return this }
    nextMessage () { return null }
    close () {}
  }

  const trustedStub = createSubscribable({
    list: () => [{ pubkey: 'trusted1', platform: 'Laptop', status: 'trusted', updatedAt: 1 }]
  })

  const controller = createSyncController({
    MessengerClass: FakeMessenger,
    _store: createSubscribable({ list: () => [{ type: 'nsec', pubkey: owner }] }),
    _secrets: createSubscribable({
      isUnlocked: () => true,
      getDeviceSigner: async () => signer('device'),
      subscribeContentKeys: fn => {
        contentKeyListeners.push(fn)
        return () => {}
      }
    }),
    _trustedSigners: trustedStub,
    _claimSigner: () => signer(owner),
    _contentKeys: {
      resetDebugSources: () => {},
      handleMessage: async () => false,
      announceContentKeys: async () => { contentKeyCalls++ }
    },
    _trustedSignerSync: {
      announceTrustedSignerState: async () => {
        trustedCalls++
        if (failNextTrusted) {
          failNextTrusted = false
          throw Object.assign(new Error('rate-limited: wait'), { retryAt: now + 5000 })
        }
      },
      handleMessage: async () => false
    },
    _createNostrDbSyncController: () => ({
      announceRange: async () => { rangeCalls++ },
      handleMessage: async () => false,
      ensureSubscriptions: ctx => { nostrDbContext = ctx },
      requestAppBackfill: () => true,
      stop: () => {}
    }),
    _now: () => now,
    _setTimeout: (fn, ms) => {
      const timer = { fn, ms, at: now + ms }
      timers.add(timer)
      return timer
    },
    _clearTimeout: timer => timers.delete(timer),
    _setInterval: (fn, ms) => {
      const interval = { fn, ms }
      intervals.push(interval)
      return interval
    },
    _clearInterval: () => {},
    onError: () => {}
  })

  const flushNextTimer = async () => {
    const [timer] = [...timers].sort((a, b) => a.at - b.at)
    assert.ok(timer)
    timers.delete(timer)
    now = Math.max(now, timer.at)
    await timer.fn()
  }

  await controller.init()
  assert.ok(nostrDbContext?.onRangeChanged)

  // Initial ANNOUNCE_ALL publishes all three once.
  await flushNextTimer()
  assert.equal(contentKeyCalls, 1)
  assert.equal(rangeCalls, 1)
  assert.equal(trustedCalls, 1)

  // NostrDB range changes announce only range, never content keys or trusted signers.
  nostrDbContext.onRangeChanged(owner)
  await flushNextTimer()
  assert.equal(rangeCalls, 2)
  assert.equal(contentKeyCalls, 1)
  assert.equal(trustedCalls, 1)

  // Content key changes announce only content keys, never range or trusted signers.
  for (const fn of contentKeyListeners) fn(owner)
  await flushNextTimer()
  assert.equal(contentKeyCalls, 2)
  assert.equal(rangeCalls, 2)
  assert.equal(trustedCalls, 1)

  // Trusted signer changes trigger a full announce; a failed trusted announce retries only trusted.
  failNextTrusted = true
  await trustedStub.emit({ action: 'add' })
  await flushNextTimer()
  assert.equal(contentKeyCalls, 3)
  assert.equal(rangeCalls, 3)
  assert.equal(trustedCalls, 2)

  // Retry deadline re-runs only trusted signer state.
  await flushNextTimer()
  assert.equal(contentKeyCalls, 3)
  assert.equal(rangeCalls, 3)
  assert.equal(trustedCalls, 3)

  // Periodic interval still triggers a full announce.
  assert.ok(intervals.length > 0)
  intervals.at(-1).fn()
  await flushNextTimer()
  assert.equal(contentKeyCalls, 4)
  assert.equal(rangeCalls, 4)
  assert.equal(trustedCalls, 4)

  controller.close()
})

test('sync waits for connectivity before retrying announcements', async () => {
  let now = 1_000_000
  let onlineHandler = null
  let onlineStops = 0
  let attempts = 0
  const timers = []
  const owner = 'a'.repeat(64)

  class FakeMessenger {
    async init () { return this }
    async update () { return this }
    nextMessage () { return null }
    close () {}
  }

  const controller = createSyncController({
    MessengerClass: FakeMessenger,
    _store: createSubscribable({ list: () => [{ type: 'nsec', pubkey: owner }] }),
    _secrets: createSubscribable({
      isUnlocked: () => true,
      getDeviceSigner: async () => signer('device'),
      subscribeContentKeys: () => () => {}
    }),
    _trustedSigners: createSubscribable({ list: () => [{ pubkey: 'trusted1', platform: 'Laptop' }] }),
    _claimSigner: () => signer(owner),
    _contentKeys: {
      resetDebugSources: () => {},
      handleMessage: async () => false,
      announceContentKeys: async () => {
        attempts++
        if (attempts === 1) {
          return {
            delivery: {
              reports: [{
                success: false,
                retryWhenAvailable: true,
                retryWhenOnline: true,
                retryAt: now + 60_000
              }]
            }
          }
        }
      }
    },
    _trustedSignerSync: {
      announceTrustedSignerState: async () => {},
      handleMessage: async () => false
    },
    _createNostrDbSyncController: () => ({
      announceRange: async () => {},
      handleMessage: async () => false,
      ensureSubscriptions: () => {},
      stop: () => {}
    }),
    _now: () => now,
    _onOnline: handler => {
      onlineHandler = handler
      return () => { onlineStops++ }
    },
    _setTimeout: (fn, ms) => {
      const timer = { fn, ms }
      timers.push(timer)
      return timer
    },
    _clearTimeout: timer => {
      const index = timers.indexOf(timer)
      if (index >= 0) timers.splice(index, 1)
    },
    _setInterval: () => ({}),
    _clearInterval: () => {},
    onError: () => {}
  })

  await controller.init()
  const initial = timers.find(timer => timer.ms === 1000)
  await initial.fn()
  assert.equal(attempts, 1)
  assert.equal(typeof onlineHandler, 'function')
  assert.equal(timers.some(timer => timer.ms > 1000 && timer.ms <= 60_000), false)

  onlineHandler()
  now += 60_000
  const immediate = timers.find(timer => timer.ms === 0)
  await immediate.fn()
  assert.equal(attempts, 2)

  controller.close()
  assert.equal(onlineStops, 1)
})

test('sync schedules persisted content-key ask retries independently of announcements', async () => {
  let now = 1_000_000
  let retries = 0
  const timers = []
  const owner = 'a'.repeat(64)

  class FakeMessenger {
    async init () { return this }
    async update () { return this }
    nextMessage () { return null }
    close () {}
  }

  const controller = createSyncController({
    MessengerClass: FakeMessenger,
    _store: createSubscribable({ list: () => [{ type: 'nsec', pubkey: owner }] }),
    _secrets: createSubscribable({
      isUnlocked: () => true,
      getDeviceSigner: async () => signer('device')
    }),
    _trustedSigners: createSubscribable({ list: () => [{ pubkey: 'trusted1', platform: 'Laptop' }] }),
    _claimSigner: () => signer(owner),
    _contentKeys: {
      resetDebugSources: () => {},
      handleMessage: async () => false,
      announceContentKeys: async () => {},
      nextContentKeyAskRetryAt: () => now + 5000,
      retryDueContentKeyAsks: async () => {
        retries++
        return null
      }
    },
    _trustedSignerSync: {
      announceTrustedSignerState: async () => {},
      handleMessage: async () => false
    },
    _createNostrDbSyncController: () => ({
      announceRange: async () => {},
      handleMessage: async () => false,
      ensureSubscriptions: () => {},
      stop: () => {}
    }),
    _now: () => now,
    _setTimeout: (fn, ms) => {
      const timer = { fn, ms }
      timers.push(timer)
      return timer
    },
    _clearTimeout: () => {},
    _setInterval: () => ({}),
    _clearInterval: () => {},
    onError: () => {}
  })

  await controller.init()
  const retry = timers.find(timer => timer.ms === 5000)
  assert.ok(retry)
  now += 5000
  await retry.fn()
  assert.equal(retries, 1)
  controller.close()
})

test('sync close cancels init work that resolves later', async () => {
  let resolveInit
  const timers = []
  const intervals = []
  const closed = []

  class FakeMessenger {
    async init (options) {
      this.options = options
      return new Promise(resolve => {
        resolveInit = () => resolve(this)
      })
    }

    nextMessage () { return null }

    close () { closed.push(this) }
  }

  const controller = createSyncController({
    MessengerClass: FakeMessenger,
    _store: {
      list: () => [{ type: 'nsec', pubkey: 'nsec1' }],
      subscribe: () => () => {}
    },
    _secrets: {
      isUnlocked: () => true,
      getDeviceSigner: async () => signer('device'),
      subscribe: () => () => {},
      subscribeContentKeys: () => () => {}
    },
    _trustedSigners: {
      list: () => [{ pubkey: 'trusted1', platform: 'Laptop' }],
      subscribe: () => () => {}
    },
    _contentKeys: {
      resetDebugSources: () => {},
      handleMessage: async () => false,
      announceContentKeys: async () => {}
    },
    _claimSigner: () => signer('nsec1'),
    _setTimeout: (fn, ms) => {
      const timer = { fn, ms }
      timers.push(timer)
      return timer
    },
    _clearTimeout: () => {},
    _setInterval: (fn, ms) => {
      const interval = { fn, ms }
      intervals.push(interval)
      return interval
    },
    _clearInterval: () => {}
  })

  const initPromise = controller.init()
  await flushMicrotasks()
  assert.equal(typeof resolveInit, 'function')

  controller.close()
  resolveInit()
  await initPromise

  assert.equal(controller.messenger, null)
  assert.equal(closed.length, 1)
  assert.equal(timers.length, 0)
  assert.equal(intervals.length, 0)
})

test('setContentKeySecret causes one immediate announce through the sync subscription', async () => {
  secrets.unlock(generateSecretKey(), null)
  const owner = await addNsecAccount()
  const trusted = '8'.repeat(64)
  const yells = []
  const timers = []
  const instances = []

  class FakeMessenger {
    constructor () {
      this.updates = []
      instances.push(this)
    }

    async init (options) {
      this.options = options
      return this
    }

    async update (options) {
      this.options = options
      this.updates.push(options)
      return this
    }

    async yell (options) {
      yells.push(options)
      return { yell: { id: 'announce-id' } }
    }

    nextMessage () { return null }
    close () {}
  }

  const controller = createSyncController({
    MessengerClass: FakeMessenger,
    _store: {
      list: () => [{ type: 'nsec', pubkey: owner.pubkey }],
      subscribe: () => () => {}
    },
    _secrets: {
      isUnlocked: () => secrets.isUnlocked(),
      getDeviceSigner: async () => signer('device'),
      subscribe: fn => secrets.subscribe(fn),
      subscribeContentKeys: fn => secrets.subscribeContentKeys(fn)
    },
    _trustedSigners: {
      list: () => [{ pubkey: trusted, platform: 'Laptop' }],
      subscribe: () => () => {}
    },
    _claimSigner: () => signer(owner.pubkey),
    _subscribeRelayListUpdates: () => () => {},
    _setTimeout: (fn, ms) => {
      const timer = { fn, ms }
      timers.push(timer)
      return timer
    },
    _clearTimeout: () => {},
    _setInterval: () => ({}),
    _clearInterval: () => {}
  })

  await controller.init()
  assert.equal(instances[0].updates.length, 0)
  const contentSecret = seckey()
  const contentPubkey = pubkeyFromSecret(contentSecret)
  await secrets.setContentKeySecret(owner.pubkey, contentSecret, 60)
  await flushMicrotasks()
  assert.equal(instances[0].updates.length, 0)

  await waitUntil(() => timers.some(timer => timer.ms === 0))
  const immediateTimers = timers.filter(timer => timer.ms === 0)
  assert.equal(immediateTimers.length, 1)
  await immediateTimers[0].fn()

  assert.equal(yells.length, 1)
  assert.equal(yells[0].channelPubkey, `${owner.pubkey}:shared:${owner.pubkey}:${SYNC_INFO}`)
  assert.equal(yells[0].code, CONTENT_KEYS_ANNOUNCE_CODE)
  assert.deepEqual(yells[0].receiverPubkeys, [trusted])
  assert.deepEqual(yells[0].payload.keys, [{ pubkey: contentPubkey, createdAt: 60 }])

  controller.close()
})

test('content-key announce ignores untrusted and non-nsec channels, then requests only missing keys', async () => {
  secrets.unlock(generateSecretKey(), null)
  const owner = await addNsecAccount()
  const held = await addContentKey(owner.pubkey)
  const missing = await addContentKey(owner.pubkey)
  const absentSecret = seckey()
  const absentPubkey = pubkeyFromSecret(absentSecret)
  const trusted = '1'.repeat(64)
  const messenger = fakeMessenger()
  const context = {
    messenger,
    trustedByPubkey: new Map([[trusted, { pubkey: trusted, platform: 'Phone' }]])
  }

  await secrets.setContentKeySecret(owner.pubkey, held.secret, held.createdAt)
  await store.add({ type: 'bunker', pubkey: '2'.repeat(64), name: '' })

  await handleMessage(syncMessage({
    channelPubkey: owner.pubkey,
    senderPubkey: '3'.repeat(64),
    code: CONTENT_KEYS_ANNOUNCE_CODE,
    payload: { keys: [{ pubkey: absentPubkey, createdAt: 20 }] }
  }), context)
  assert.equal(messenger.sent.length, 0)

  await handleMessage(syncMessage({
    channelPubkey: '2'.repeat(64),
    senderPubkey: trusted,
    code: CONTENT_KEYS_ANNOUNCE_CODE,
    payload: { keys: [{ pubkey: absentPubkey, createdAt: 20 }] }
  }), context)
  assert.equal(messenger.sent.length, 0)

  await handleMessage(syncMessage({
    channelPubkey: owner.pubkey,
    senderPubkey: trusted,
    code: CONTENT_KEYS_ANNOUNCE_CODE,
    payload: {
      keys: [
        { pubkey: held.pubkey, createdAt: held.createdAt },
        { pubkey: missing.pubkey, createdAt: missing.createdAt },
        { pubkey: absentPubkey, createdAt: 20 }
      ]
    }
  }), context)

  assert.equal(messenger.sent.length, 1)
  assert.equal(messenger.sent[0].method, 'ask')
  assert.equal(messenger.sent[0].options.code, CONTENT_KEYS_ASK_CODE)
  assert.equal(messenger.sent[0].options.useBulkPacing, true)
  assert.deepEqual(messenger.sent[0].options.payload.pubkeys, [absentPubkey])
})

test('content-key announce shape errors are quarantineable while malformed requests are ignored', async () => {
  secrets.unlock(generateSecretKey(), null)
  const owner = await addNsecAccount()
  const trusted = 'd'.repeat(64)
  const context = {
    messenger: fakeMessenger(),
    trustedByPubkey: new Map([[trusted, { pubkey: trusted }]])
  }

  await assert.rejects(handleMessage(syncMessage({
    channelPubkey: owner.pubkey,
    senderPubkey: trusted,
    code: CONTENT_KEYS_ANNOUNCE_CODE,
    payload: {}
  }), context), error => {
    assert.equal(error.code, 'SYNC_PAYLOAD_INVALID')
    assert.equal(error.quarantineable, true)
    return true
  })
  await assert.rejects(handleMessage(syncMessage({
    channelPubkey: owner.pubkey,
    senderPubkey: trusted,
    code: CONTENT_KEYS_ANNOUNCE_CODE,
    payload: { v: 2, keys: [] }
  }), context), error => error.code === 'SYNC_SCHEMA_UNSUPPORTED')
  assert.equal(await handleMessage(syncMessage({
    channelPubkey: owner.pubkey,
    senderPubkey: trusted,
    code: CONTENT_KEYS_ASK_CODE,
    payload: { pubkeys: 'not-an-array' }
  }), context), true)
})

test('content-key announce does not request keys already restored from IndexedDB', async () => {
  const vaultKey = generateSecretKey()
  secrets.unlock(vaultKey, null)
  const owner = await addNsecAccount()
  const content = await addContentKey(owner.pubkey, 70)
  const accountBlob = secrets.sealCurrentEntries()

  secrets.lock()
  NsecSigner.releaseAll()
  secrets.unlock(vaultKey, accountBlob)

  const trusted = '9'.repeat(64)
  const messenger = fakeMessenger()
  const debugEvents = []

  await handleMessage(syncMessage({
    channelPubkey: owner.pubkey,
    senderPubkey: trusted,
    code: CONTENT_KEYS_ANNOUNCE_CODE,
    payload: {
      keys: [{ pubkey: content.pubkey, createdAt: content.createdAt }]
    }
  }), {
    messenger,
    trustedByPubkey: new Map([[trusted, { pubkey: trusted, platform: 'Phone' }]]),
    debug: event => debugEvents.push(event)
  })

  assert.ok(secrets.getContentKeySigner(owner.pubkey, content.pubkey))
  assert.equal(messenger.sent.length, 0)
  assert.equal(debugEvents.some(event => event.action === 'request'), false)
})

test('content-key announce routes asks over derived sync channels', async () => {
  secrets.unlock(generateSecretKey(), null)
  const owner = await addNsecAccount()
  const absentSecret = seckey()
  const absentPubkey = pubkeyFromSecret(absentSecret)
  const channelPubkey = 'derived-sync-channel'
  const trusted = '4'.repeat(64)
  const messenger = fakeMessenger()

  await handleMessage(syncMessage({
    channelPubkey,
    senderPubkey: trusted,
    code: CONTENT_KEYS_ANNOUNCE_CODE,
    payload: { keys: [{ pubkey: absentPubkey, createdAt: 20 }] }
  }), {
    messenger,
    trustedByPubkey: new Map([[trusted, { pubkey: trusted, platform: 'Phone' }]]),
    ownerPubkeyForChannel: pubkey => pubkey === channelPubkey ? owner.pubkey : ''
  })

  assert.equal(messenger.sent.length, 1)
  assert.equal(messenger.sent[0].method, 'ask')
  assert.equal(messenger.sent[0].options.channelPubkey, channelPubkey)
  assert.deepEqual(messenger.sent[0].options.payload, {
    pubkeys: [absentPubkey]
  })
})

test('content-key asks suppress exact sets and grow the cooldown', async t => {
  let now = 1800000000000
  t.mock.method(Date, 'now', () => now)
  secrets.unlock(generateSecretKey(), null)
  const owner = await addNsecAccount()
  const first = pubkeyFromSecret(seckey())
  const second = pubkeyFromSecret(seckey())
  const trusted = '4'.repeat(64)
  const messenger = fakeMessenger()
  const context = {
    messenger,
    trustedByPubkey: new Map([[trusted, { pubkey: trusted }]])
  }
  const announce = (pubkeys, id) => handleMessage(syncMessage({
    channelPubkey: owner.pubkey,
    senderPubkey: trusted,
    code: CONTENT_KEYS_ANNOUNCE_CODE,
    id,
    payload: {
      keys: pubkeys.map(pubkey => ({ pubkey, createdAt: Math.floor(now / 1000) }))
    }
  }), context)

  await announce([second, first], 'announce-1')
  let record = getState(CONTENT_KEY_ASK_STATE_KEY)[owner.pubkey][trusted]
  assert.deepEqual(record.pubkeys, [first, second].sort())
  assert.equal(record.attempts, 0)
  assert.equal(record.retryAt, now + 5 * 60 * 1000)
  assert.equal(record.publicationPending, false)
  assert.equal(nextContentKeyAskRetryAt(), null)

  now += 60 * 1000
  await announce([first, second], 'announce-2')
  assert.equal(messenger.sent.length, 1)

  now = record.retryAt
  await announce([first, second], 'announce-3')
  assert.equal(messenger.sent.length, 2)
  record = getState(CONTENT_KEY_ASK_STATE_KEY)[owner.pubkey][trusted]
  assert.equal(record.attempts, 1)
  assert.equal(record.retryAt, now + 10 * 60 * 1000)

  const stats = getDebugSnapshot().askStats
  assert.equal(stats.emitted[`${CONTENT_KEYS_ASK_CODE}:initial`], 1)
  assert.equal(stats.emitted[`${CONTENT_KEYS_ASK_CODE}:retry`], 1)
  assert.equal(stats.suppressed[`${CONTENT_KEYS_ASK_CODE}:same-set-cooldown`], 1)
})

test('content-key asks do not suppress changed or subset requests', async t => {
  let now = 1800000000000
  t.mock.method(Date, 'now', () => now)
  secrets.unlock(generateSecretKey(), null)
  const owner = await addNsecAccount()
  const first = pubkeyFromSecret(seckey())
  const second = pubkeyFromSecret(seckey())
  const trusted = '5'.repeat(64)
  const messenger = fakeMessenger()
  const context = {
    messenger,
    trustedByPubkey: new Map([[trusted, { pubkey: trusted }]])
  }
  const announce = (pubkeys, id) => handleMessage(syncMessage({
    channelPubkey: owner.pubkey,
    senderPubkey: trusted,
    code: CONTENT_KEYS_ANNOUNCE_CODE,
    id,
    payload: {
      keys: pubkeys.map(pubkey => ({ pubkey, createdAt: Math.floor(now / 1000) }))
    }
  }), context)

  await announce([first, second], 'announce-both')
  now += 1000
  await announce([first], 'announce-subset')
  assert.equal(messenger.sent.length, 2)
  assert.deepEqual(messenger.sent[1].options.payload.pubkeys, [first])
  assert.equal(getState(CONTENT_KEY_ASK_STATE_KEY)[owner.pubkey][trusted].attempts, 0)
})

test('content-key ask state clears imported keys and survives storage reads', async t => {
  const now = 1800000000000
  t.mock.method(Date, 'now', () => now)
  secrets.unlock(generateSecretKey(), null)
  const owner = await addNsecAccount()
  const firstSecret = seckey()
  const first = pubkeyFromSecret(firstSecret)
  const secondSecret = seckey()
  const second = pubkeyFromSecret(secondSecret)
  const trusted = '6'.repeat(64)
  const messenger = fakeMessenger()
  const context = {
    messenger,
    trustedByPubkey: new Map([[trusted, { pubkey: trusted }]])
  }

  await handleMessage(syncMessage({
    channelPubkey: owner.pubkey,
    senderPubkey: trusted,
    code: CONTENT_KEYS_ANNOUNCE_CODE,
    payload: {
      keys: [first, second].map(pubkey => ({ pubkey, createdAt: Math.floor(now / 1000) }))
    }
  }), context)
  assert.deepEqual(
    getState(CONTENT_KEY_ASK_STATE_KEY)[owner.pubkey][trusted].pubkeys,
    [first, second].sort()
  )

  await handleMessage(syncMessage({
    channelPubkey: owner.pubkey,
    senderPubkey: trusted,
    code: CONTENT_KEYS_REPLY_CODE,
    payload: {
      keys: [{ pubkey: first, seckey: firstSecret, createdAt: Math.floor(now / 1000) }]
    }
  }), context)
  assert.deepEqual(getState(CONTENT_KEY_ASK_STATE_KEY)[owner.pubkey][trusted].pubkeys, [second])

  await handleMessage(syncMessage({
    channelPubkey: owner.pubkey,
    senderPubkey: trusted,
    code: CONTENT_KEYS_REPLY_CODE,
    payload: {
      keys: [{ pubkey: second, seckey: secondSecret, createdAt: Math.floor(now / 1000) }]
    }
  }), context)
  assert.equal(getState(CONTENT_KEY_ASK_STATE_KEY, null), null)
})

test('content-key ask failures schedule retry and stale state is pruned', async t => {
  let now = 1800000000000
  t.mock.method(Date, 'now', () => now)
  secrets.unlock(generateSecretKey(), null)
  const owner = await addNsecAccount()
  const missing = pubkeyFromSecret(seckey())
  const trusted = '7'.repeat(64)
  const context = {
    messenger: {
      ask: async () => { throw new Error('ask unavailable') }
    },
    trustedByPubkey: new Map([[trusted, { pubkey: trusted }]])
  }
  const announce = id => handleMessage(syncMessage({
    channelPubkey: owner.pubkey,
    senderPubkey: trusted,
    code: CONTENT_KEYS_ANNOUNCE_CODE,
    id,
    payload: { keys: [{ pubkey: missing, createdAt: Math.floor(now / 1000) }] }
  }), context)

  const errors = []
  context.onError = error => errors.push(error)
  assert.equal(await announce('failed-ask'), true)
  let record = getState(CONTENT_KEY_ASK_STATE_KEY)[owner.pubkey][trusted]
  assert.equal(record.publicationPending, true)
  assert.equal(record.retryAt, now + 5 * 60 * 1000)
  assert.equal(nextContentKeyAskRetryAt(), record.retryAt)
  assert.match(errors[0].message, /ask unavailable/)

  context.messenger = fakeMessenger()
  now = record.retryAt
  await retryDueContentKeyAsks(context, { now })
  record = getState(CONTENT_KEY_ASK_STATE_KEY)[owner.pubkey][trusted]
  assert.equal(record.publicationPending, false)
  assert.equal(record.attempts, 1)
  assert.equal(context.messenger.sent.length, 1)
  await pruneContentKeyAskState({
    ownerPubkeys: new Set([owner.pubkey]),
    peerPubkeys: new Set()
  })
  assert.equal(getState(CONTENT_KEY_ASK_STATE_KEY, null), null)

  await announce('successful-ask-again')
  now += 8 * 24 * 60 * 60 * 1000
  await pruneContentKeyAskState({
    ownerPubkeys: new Set([owner.pubkey]),
    peerPubkeys: new Set([trusted])
  })
  assert.equal(getState(CONTENT_KEY_ASK_STATE_KEY, null), null)

  await announce('successful-ask-owner-removal')
  await pruneContentKeyAskState({
    ownerPubkeys: new Set(),
    peerPubkeys: new Set([trusted])
  })
  assert.equal(getState(CONTENT_KEY_ASK_STATE_KEY, null), null)
})

test('content-key ask publication reports and relay retry advice drive the pending retry', async t => {
  let now = 1800000000000
  t.mock.method(Date, 'now', () => now)
  secrets.unlock(generateSecretKey(), null)
  const owner = await addNsecAccount()
  const missing = pubkeyFromSecret(seckey())
  const trusted = '8'.repeat(64)
  const errors = []
  const messenger = {
    async ask () {
      return {
        delivery: {
          reports: [{
            success: false,
            retryAt: now + 30 * 60 * 1000
          }]
        }
      }
    }
  }
  const context = {
    messenger,
    trustedByPubkey: new Map([[trusted, { pubkey: trusted }]]),
    onError: error => errors.push(error)
  }

  assert.equal(await handleMessage(syncMessage({
    channelPubkey: owner.pubkey,
    senderPubkey: trusted,
    code: CONTENT_KEYS_ANNOUNCE_CODE,
    payload: { keys: [{ pubkey: missing, createdAt: Math.floor(now / 1000) }] }
  }), context), true)

  let record = getState(CONTENT_KEY_ASK_STATE_KEY)[owner.pubkey][trusted]
  assert.equal(record.publicationPending, true)
  assert.equal(record.retryAt, now + 30 * 60 * 1000)
  assert.equal(nextContentKeyAskRetryAt(), record.retryAt)
  assert.equal(errors[0].code, 'CONTENT_KEY_ASK_PUBLICATION_FAILED')

  messenger.ask = async () => ({ delivery: { reports: [{ success: true }] } })
  now = record.retryAt
  await retryDueContentKeyAsks(context, { now })
  record = getState(CONTENT_KEY_ASK_STATE_KEY)[owner.pubkey][trusted]
  assert.equal(record.publicationPending, false)
  assert.equal(nextContentKeyAskRetryAt(), null)
})

test('content-key announce contains only public key metadata', async () => {
  secrets.unlock(generateSecretKey(), null)
  const owner = await addNsecAccount()
  const content = await addContentKey(owner.pubkey, 30)
  const messenger = fakeMessenger()

  await announceContentKeys({
    messenger,
    ownerPubkey: owner.pubkey,
    receiverPubkeys: ['4'.repeat(64)]
  })

  assert.equal(messenger.sent[0].method, 'yell')
  assert.equal(messenger.sent[0].options.code, CONTENT_KEYS_ANNOUNCE_CODE)
  assert.equal(messenger.sent[0].options.useBulkPacing, true)
  assert.deepEqual(messenger.sent[0].options.payload, {
    keys: [{ pubkey: content.pubkey, createdAt: 30 }]
  })
  assert.equal(Object.hasOwn(messenger.sent[0].options.payload, 'ownerPubkey'), false)
  assert.equal(Object.hasOwn(messenger.sent[0].options.payload.keys[0], 'seckey'), false)
})

test('content-key requests reply with only locally held requested secrets', async () => {
  secrets.unlock(generateSecretKey(), null)
  const owner = await addNsecAccount()
  const content = await addContentKey(owner.pubkey, 40)
  const trusted = '5'.repeat(64)
  const absent = pubkeyFromSecret(seckey())
  const messenger = fakeMessenger()

  await handleMessage(syncMessage({
    channelPubkey: owner.pubkey,
    senderPubkey: trusted,
    code: CONTENT_KEYS_ASK_CODE,
    payload: { pubkeys: [content.pubkey, absent] }
  }), {
    messenger,
    trustedByPubkey: new Map([[trusted, { pubkey: trusted }]])
  })

  assert.equal(messenger.sent.length, 1)
  assert.equal(messenger.sent[0].method, 'reply')
  assert.equal(messenger.sent[0].options.code, CONTENT_KEYS_REPLY_CODE)
  assert.equal(messenger.sent[0].options.idempotencyKey, `${CONTENT_KEYS_REPLY_CODE}:${messenger.sent[0].options.question.id}`)
  assert.equal(messenger.sent[0].options.useBulkPacing, true)
  assert.equal(messenger.sent[0].options.payload.keys.length, 1)
  assert.deepEqual(messenger.sent[0].options.payload.keys[0], {
    pubkey: content.pubkey,
    seckey: content.secret,
    createdAt: 40
  })
})

test('content-key replies fail when no relay accepted the response', async () => {
  secrets.unlock(generateSecretKey(), null)
  const owner = await addNsecAccount()
  const content = await addContentKey(owner.pubkey, 40)
  const trusted = '5'.repeat(64)

  await assert.rejects(handleMessage(syncMessage({
    channelPubkey: owner.pubkey,
    senderPubkey: trusted,
    code: CONTENT_KEYS_ASK_CODE,
    payload: { pubkeys: [content.pubkey] }
  }), {
    messenger: {
      reply: async () => ({ delivery: { reports: [{ success: false, retryAt: Date.now() + 120000 }] } })
    },
    trustedByPubkey: new Map([[trusted, { pubkey: trusted }]])
  }), error => {
    assert.equal(error.code, 'CONTENT_KEY_REPLY_PUBLICATION_FAILED')
    assert.equal(error.inboxRetryScope, 'message')
    assert.ok(error.retryAt > Date.now())
    return true
  })
})

test('content-key replies import valid keys, keep older keys, and notify the sync subscription', async () => {
  secrets.unlock(generateSecretKey(), null)
  const owner = await addNsecAccount()
  const older = await addContentKey(owner.pubkey, freshCreatedAt(20))
  const syncedSecret = seckey()
  const syncedPubkey = pubkeyFromSecret(syncedSecret)
  const syncedCreatedAt = freshCreatedAt(10)
  const invalidSecret = seckey()
  const trusted = '6'.repeat(64)
  const scheduled = []
  const notified = []
  const unsubscribe = secrets.subscribeContentKeys(ownerPubkey => notified.push(ownerPubkey))

  try {
    await assert.rejects(handleMessage(syncMessage({
      channelPubkey: owner.pubkey,
      senderPubkey: trusted,
      code: CONTENT_KEYS_REPLY_CODE,
      payload: {
        keys: [
          { pubkey: syncedPubkey, seckey: syncedSecret, createdAt: syncedCreatedAt },
          { pubkey: '7'.repeat(64), seckey: invalidSecret, createdAt: freshCreatedAt(5) }
        ]
      }
    }), {
      messenger: fakeMessenger(),
      trustedByPubkey: new Map([[trusted, { pubkey: trusted, platform: 'Tablet' }]]),
      scheduleAnnounce: (ownerPubkey, options) => scheduled.push({ ownerPubkey, options })
    }), error => error.code === 'SYNC_PAYLOAD_INVALID' && error.partial === true)
  } finally {
    unsubscribe()
  }

  assert.ok(secrets.getContentKeySigner(owner.pubkey, older.pubkey))
  assert.ok(secrets.getContentKeySigner(owner.pubkey, syncedPubkey))
  assert.equal(secrets.getContentKeySigner(owner.pubkey, '7'.repeat(64)), null)
  assert.equal(secrets.getLatestContentKeySigner(owner.pubkey).getPublicKey(), syncedPubkey)
  assert.deepEqual(scheduled, [])
  assert.deepEqual(notified, [owner.pubkey])

  const row = getDebugSnapshot().accounts.find(row => row.account.pubkey === owner.pubkey)
  assert.equal(row.latest.pubkey, syncedPubkey)
  assert.equal(row.source, 'synced from Tablet')
})

test('a historical key received last leaves debug selection and encryption on the newer local key', async () => {
  secrets.unlock(generateSecretKey(), null)
  const owner = await addNsecAccount()
  const active = await addContentKey(owner.pubkey, freshCreatedAt())
  const historicalSecret = seckey()
  const historicalPubkey = pubkeyFromSecret(historicalSecret)
  const trusted = '6'.repeat(64)
  await handleMessage(syncMessage({
    channelPubkey: owner.pubkey,
    senderPubkey: trusted,
    code: CONTENT_KEYS_REPLY_CODE,
    payload: { keys: [{ pubkey: historicalPubkey, seckey: historicalSecret, createdAt: freshCreatedAt(10) }] }
  }), {
    messenger: fakeMessenger(),
    trustedByPubkey: new Map([[trusted, { pubkey: trusted, platform: 'Tablet' }]])
  })

  assert.ok(secrets.getContentKeySigner(owner.pubkey, historicalPubkey))
  assert.equal(getDebugSnapshot().accounts.find(row => row.account.pubkey === owner.pubkey).latest.pubkey, active.pubkey)
  const encrypted = await secrets.getNsecSigner(owner.pubkey).nip44EncryptDoubleDH(owner.pubkey, 26300, '', btoa('local key'))
  assert.equal(encrypted[1], active.pubkey)
})

test('content-key replies keep a stale key only until a newer key exists', async () => {
  secrets.unlock(generateSecretKey(), null)
  const owner = await addNsecAccount()
  const trusted = 'a'.repeat(64)
  const staleSecret = seckey()
  const stalePubkey = pubkeyFromSecret(staleSecret)
  const newer = await addContentKey(owner.pubkey, freshCreatedAt(10))
  const notified = []
  const unsubscribe = secrets.subscribeContentKeys(ownerPubkey => notified.push(ownerPubkey))

  try {
    await handleMessage(syncMessage({
      channelPubkey: owner.pubkey,
      senderPubkey: trusted,
      code: CONTENT_KEYS_REPLY_CODE,
      payload: {
        keys: [{ pubkey: stalePubkey, seckey: staleSecret, createdAt: staleCreatedAt(5) }]
      }
    }), {
      messenger: fakeMessenger(),
      trustedByPubkey: new Map([[trusted, { pubkey: trusted, platform: 'Tablet' }]])
    })
  } finally {
    unsubscribe()
  }

  assert.ok(secrets.getContentKeySigner(owner.pubkey, newer.pubkey))
  assert.equal(secrets.getContentKeySigner(owner.pubkey, stalePubkey), null)
  assert.deepEqual(notified, [])
})

test('content-key replies can import a stale key when it is the only key', async () => {
  secrets.unlock(generateSecretKey(), null)
  const owner = await addNsecAccount()
  const trusted = 'b'.repeat(64)
  const staleSecret = seckey()
  const stalePubkey = pubkeyFromSecret(staleSecret)

  await handleMessage(syncMessage({
    channelPubkey: owner.pubkey,
    senderPubkey: trusted,
    code: CONTENT_KEYS_REPLY_CODE,
    payload: {
      keys: [{ pubkey: stalePubkey, seckey: staleSecret, createdAt: staleCreatedAt(5) }]
    }
  }), {
    messenger: fakeMessenger(),
    trustedByPubkey: new Map([[trusted, { pubkey: trusted, platform: 'Tablet' }]])
  })

  assert.ok(secrets.getContentKeySigner(owner.pubkey, stalePubkey))
  assert.equal(secrets.listContentKeys(owner.pubkey).length, 1)
})

test('dev content-key generation persists, publishes, updates debug source, and keeps key on publish failure', async () => {
  secrets.unlock(generateSecretKey(), null)
  const owner = await addNsecAccount()
  // owner.pubkey = ''
  const scheduled = []
  const notified = []
  const calls = []
  const unsubscribe = secrets.subscribeContentKeys(ownerPubkey => notified.push(ownerPubkey))

  try {
    const first = await generateAndPublishContentKey({
      ownerPubkey: owner.pubkey,
      scheduleAnnounce: (ownerPubkey, options) => scheduled.push({ ownerPubkey, options }),
      _upsertContentKeyEvent: async options => {
        calls.push(options)
        return { result: { success: true } }
      }
    })

    assert.ok(secrets.getContentKeySigner(owner.pubkey, first.pubkey))
    assert.equal(calls.length, 1)
    assert.equal(calls[0].contentKeySigner.getPublicKey(), first.pubkey)
    assert.equal(calls[0].createdAt, first.createdAt)
    assert.deepEqual(scheduled, [])
    assert.deepEqual(notified, [owner.pubkey])
    assert.equal(getDebugSnapshot().accounts[0].source, 'generated locally')

    const second = await generateAndPublishContentKey({
      ownerPubkey: owner.pubkey,
      scheduleAnnounce: (ownerPubkey, options) => scheduled.push({ ownerPubkey, options }),
      _upsertContentKeyEvent: async () => { throw new Error('relay offline') }
    })

    assert.ok(secrets.getContentKeySigner(owner.pubkey, second.pubkey))
    assert.equal(second.error.message, 'relay offline')
    assert.deepEqual(scheduled, [])
    assert.deepEqual(notified, [owner.pubkey, owner.pubkey])
    assert.equal(getDebugSnapshot().accounts[0].latest.pubkey, second.pubkey)
    assert.equal(getDebugSnapshot().accounts[0].source, 'generated locally')
    assert.equal(getDebugSnapshot().accounts[0].publishStatus.state, 'publish failed')
  } finally {
    unsubscribe()
  }
})

test('sync only acknowledges a successful handler and nacks a failed delivery without spinning', async () => {
  const storeStub = createSubscribable({
    list: () => [{ type: 'nsec', pubkey: 'nsec1' }]
  })
  const secretsStub = createSubscribable({
    isUnlocked: () => true,
    getDeviceSigner: async () => signer('device')
  })
  const trustedStub = createSubscribable({
    list: () => [{ pubkey: 'trusted1', platform: 'Laptop' }]
  })
  const handled = []
  const acknowledgements = []; const rejections = []
  const debugEvents = []
  let messenger = null

  class FakeMessenger {
    constructor (options) {
      this.options = options
      this.queue = [{ id: 'a' }]
      messenger = this
    }

    async init (options) {
      this.initOptions = options
      return this
    }

    async nextMessage () {
      const message = this.queue.shift()
      return message ? { message, ack: async () => { acknowledgements.push(message.id); return true }, nack: async () => { rejections.push(message.id); this.queue.unshift(message); return true } } : null
    }

    close () {}
  }

  const controller = createSyncController({
    MessengerClass: FakeMessenger,
    _store: storeStub,
    _secrets: secretsStub,
    _trustedSigners: trustedStub,
    _contentKeys: {
      resetDebugSources: () => {},
      announceContentKeys: async () => {},
      handleMessage: async message => {
        handled.push(message.id)
        throw new Error('storage failed')
      }
    },
    _claimSigner: () => signer('nsec1'),
    _setTimeout: () => ({}),
    _clearTimeout: () => {},
    _setInterval: () => ({}),
    _clearInterval: () => {},
    onError: () => {},
    _debug: event => debugEvents.push(event)
  })

  await controller.init()
  await flushMicrotasks()

  assert.deepEqual(handled, ['a'])
  assert.deepEqual(acknowledgements, [])
  assert.deepEqual(rejections, ['a'])
  assert.equal(messenger.queue.length, 1)

  controller.close()
})

test('sync persists invalid data payloads before ACK and drops invalid requests without quarantine', async () => {
  const storeStub = createSubscribable({
    list: () => [{ type: 'nsec', pubkey: 'nsec1' }]
  })
  const secretsStub = createSubscribable({
    isUnlocked: () => true,
    getDeviceSigner: async () => signer('device')
  })
  const trustedStub = createSubscribable({
    list: () => [{ pubkey: 'trusted1', platform: 'Laptop' }]
  })
  const acknowledgements = []
  const rejections = []
  const quarantined = []
  const diagnostics = []
  const debugEvents = []
  let performanceTime = 0

  class FakeMessenger {
    constructor (options) {
      this.options = options
      this.queue = [
        { type: 'reply', channelPubkey: 'channel', event: { id: 'data', pubkey: 'trusted1' }, payload: { code: 'data_code' } },
        { type: 'ask', channelPubkey: 'channel', event: { id: 'request', pubkey: 'trusted1' }, payload: { code: 'request_code' } },
        { type: 'reply', channelPubkey: 'channel', event: { id: 'unknown', pubkey: 'trusted1' }, payload: { code: 'unknown_code' } },
        { type: 'reply', channelPubkey: 'channel', event: { id: 'storage', pubkey: 'trusted1' }, payload: { code: 'data_code' } }
      ]
    }

    async init (options) { this.initOptions = options; return this }
    async nextMessage () {
      const message = this.queue.shift()
      return message
        ? {
            message,
            ack: async () => { acknowledgements.push(message.event.id); return true },
            nack: async () => { rejections.push(message.event.id); this.queue.unshift(message); return true }
          }
        : null
    }

    close () {}
  }

  const controller = createSyncController({
    MessengerClass: FakeMessenger,
    _store: storeStub,
    _secrets: secretsStub,
    _trustedSigners: trustedStub,
    _contentKeys: {
      resetDebugSources: () => {},
      announceContentKeys: async () => {},
      handleMessage: async message => {
        if (message.payload.code === 'unknown_code') return false
        throw syncPayloadInvalid('bad-shape', { quarantineable: message.type !== 'ask' })
      }
    },
    _trustedSignerSync: {
      TRUSTED_SIGNER_SYNC_INFO: SIGNER_LIST_SYNC_INFO,
      announceTrustedSignerState: async () => {},
      handleMessage: async () => false
    },
    _createNostrDbSyncController: () => ({
      announceRange: async () => {},
      ensureSubscriptions: () => {},
      handleMessage: async () => false,
      resumeAfterPause: async () => {},
      stop: () => {}
    }),
    _syncQuarantine: {
      replay: async () => ({ pruned: 0, replayed: 0, retained: 0 }),
      add: async (message, error, options) => {
        if (message.event.id === 'storage') throw new Error('QUARANTINE_WRITE_FAILED')
        quarantined.push({ message, error, options })
        return { status: 'stored', evicted: 0 }
      }
    },
    _claimSigner: () => signer('nsec1'),
    _setTimeout: () => ({}),
    _clearTimeout: () => {},
    _setInterval: () => ({}),
    _clearInterval: () => {},
    onError: error => diagnostics.push(error),
    _performanceNow: () => performanceTime++,
    _debug: event => debugEvents.push(event)
  })

  await controller.init()
  await flushMicrotasks()
  await new Promise(resolve => setImmediate(resolve))

  assert.deepEqual(quarantined.map(entry => entry.message.event.id), ['data'])
  assert.deepEqual(acknowledgements, ['data', 'request', 'unknown'])
  assert.deepEqual(rejections, ['storage'])
  assert.equal(diagnostics.filter(error => error.code === 'SYNC_MESSAGE_QUARANTINED').length, 1)
  assert.ok(diagnostics.some(error => error.message === 'QUARANTINE_WRITE_FAILED'))
  const processed = debugEvents.filter(event => event.action === 'message-processed')
  assert.deepEqual(processed.map(event => event.operationCode), ['data_code', 'request_code', 'unknown_code', 'data_code'])
  assert.deepEqual(processed.map(event => event.outcome), ['failed', 'failed', 'ok', 'failed'])
  assert.ok(processed.every(event => event.elapsedMs >= 0))
  assert.equal(JSON.stringify(processed).includes('trusted1'), false)
  assert.equal(controller.getDebugSnapshot().peerGuard.violations, 3)
  assert.equal(controller.getDebugSnapshot().peerGuard.violationsByReason['invalid-payload'], 3)
  assert.equal(controller.getDebugSnapshot().peerGuard.cooldownsOpened, 1)
  controller.close()
})

test('default sync diagnostics suppress the duplicate inbound peer drop', () => {
  const originalWindow = globalThis.window
  const originalLog = console.log
  const logs = []
  let sink
  const fakeWindow = { location: { search: '?debug=1' } }
  fakeWindow.top = fakeWindow
  globalThis.window = fakeWindow
  console.log = (...args) => logs.push(args)
  try {
    const controller = createSyncController({
      _createPeerGuard: ({ onDebug }) => {
        sink = onDebug
        return { admit: () => true, recordInvalidPayload: () => false, getDebugSnapshot: () => ({ peerGuard: {} }) }
      }
    })
    sink({ source: 'sync', action: 'inbound-peer-dropped', reason: 'quota' })
    sink({ source: 'sync-peer-guard', action: 'peer-cooldown-opened', reason: 'quota' })
    controller.close()
  } finally {
    globalThis.window = originalWindow
    console.log = originalLog
  }

  assert.deepEqual(logs.map(args => args[1]), ['peer-cooldown-opened'])
})

test('custom sync diagnostics still receive inbound peer drops', () => {
  const events = []
  let sink
  const controller = createSyncController({
    _debug: event => events.push(event),
    _createPeerGuard: ({ onDebug }) => {
      sink = onDebug
      return { admit: () => true, recordInvalidPayload: () => false, getDebugSnapshot: () => ({ peerGuard: {} }) }
    }
  })
  sink({ source: 'sync', action: 'inbound-peer-dropped', reason: 'quota' })
  controller.close()

  assert.equal(events.length, 1)
  assert.equal(events[0].action, 'inbound-peer-dropped')
})

test('sync replays quarantine once before inbox deliveries and leaves storage failures held', async () => {
  const storeStub = createSubscribable({
    list: () => [{ type: 'nsec', pubkey: 'nsec1' }]
  })
  const secretsStub = createSubscribable({
    isUnlocked: () => true,
    getDeviceSigner: async () => signer('device')
  })
  const trustedStub = createSubscribable({
    list: () => [{ pubkey: 'trusted1', platform: 'Laptop' }]
  })
  const order = []
  const rejections = []
  let messenger = null
  let replayCalls = 0

  class FakeMessenger {
    constructor (options) {
      this.options = options
      this.queue = [{ type: 'message', event: { id: 'inbox', pubkey: 'trusted1' }, payload: { code: 'other' } }]
      messenger = this
    }

    async init (options) { this.initOptions = options; return this }
    async nextMessage () {
      const message = this.queue.shift()
      if (message) order.push(`delivery:${message.event.id}`)
      return message
        ? {
            message,
            ack: async () => true,
            nack: async () => { rejections.push(message.event.id); this.queue.unshift(message); return true }
          }
        : null
    }

    close () {}
  }

  const controller = createSyncController({
    MessengerClass: FakeMessenger,
    _store: storeStub,
    _secrets: secretsStub,
    _trustedSigners: trustedStub,
    _contentKeys: {
      resetDebugSources: () => {},
      announceContentKeys: async () => {},
      handleMessage: async () => true
    },
    _trustedSignerSync: {
      TRUSTED_SIGNER_SYNC_INFO: SIGNER_LIST_SYNC_INFO,
      announceTrustedSignerState: async () => {},
      handleMessage: async () => false
    },
    _createNostrDbSyncController: () => ({
      announceRange: async () => {},
      ensureSubscriptions: () => {},
      handleMessage: async () => false,
      resumeAfterPause: async () => {},
      stop: () => {}
    }),
    _syncQuarantine: {
      replay: async () => {
        replayCalls++
        order.push('replay')
        return { pruned: 0, replayed: 0, retained: 0 }
      },
      add: async () => ({ status: 'stored', evicted: 0 })
    },
    _claimSigner: () => signer('nsec1'),
    _setTimeout: () => ({}),
    _clearTimeout: () => {},
    _setInterval: () => ({}),
    _clearInterval: () => {},
    onError: () => {},
    _debug: () => {}
  })

  await controller.init()
  await flushMicrotasks()
  messenger.options.onMessageQueued()
  await flushMicrotasks()

  assert.equal(replayCalls, 1)
  assert.deepEqual(order, ['replay', 'delivery:inbox'])
  assert.deepEqual(rejections, [])
  controller.close()
})
