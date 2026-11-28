import test from 'node:test'
import assert from 'node:assert/strict'
import {
  createSyncController,
  resolveInboundPriority,
  resolveInboundSeedable
} from '../src/services/sync/index.js'
import {
  createNostrDbSyncController,
  NOSTRDB_SYNC_ADVERTISE_CODE,
  NOSTRDB_SYNC_ASK_CODE,
  NOSTRDB_SYNC_APP_ASK_CODE,
  NOSTRDB_SYNC_APP_REPLY_CODE,
  NOSTRDB_SYNC_PUSH_CODE,
  NOSTRDB_SYNC_REPLY_CODE
} from '../src/services/sync/nostrdb.js'

function createSubscribable (value) {
  const listeners = new Set()
  return {
    ...value,
    subscribe (fn) {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    emit (detail) {
      for (const fn of listeners) fn(detail)
    }
  }
}

test('resolveInboundPriority lowers ask, reply, appAsk, appReply and advertise while keeping push normal', () => {
  assert.equal(resolveInboundPriority({ payload: { code: NOSTRDB_SYNC_PUSH_CODE, payload: {} } }), null)
  assert.equal(resolveInboundPriority({ payload: { code: NOSTRDB_SYNC_PUSH_CODE, payload: { priority: 'lower' } } }), 'lower')
  assert.equal(resolveInboundPriority({ payload: { code: NOSTRDB_SYNC_ASK_CODE, payload: {} } }), 'lower')
  assert.equal(resolveInboundPriority({ payload: { code: NOSTRDB_SYNC_ASK_CODE, payload: { priority: 'lowest' } } }), 'lowest')
  assert.equal(resolveInboundPriority({ payload: { code: NOSTRDB_SYNC_APP_ASK_CODE, payload: {} } }), 'lower')
  assert.equal(resolveInboundPriority({ payload: { code: NOSTRDB_SYNC_REPLY_CODE, payload: {} } }), 'lower')
  assert.equal(resolveInboundPriority({ payload: { code: NOSTRDB_SYNC_APP_REPLY_CODE, payload: {} } }), 'lower')
  assert.equal(resolveInboundPriority({ payload: { code: NOSTRDB_SYNC_ADVERTISE_CODE, payload: {} } }), 'lower')
  assert.equal(resolveInboundPriority({ payload: { code: 'contentKeys_announce_t7y8', payload: {} } }), null)
  assert.equal(resolveInboundPriority({ payload: { code: 'trustedSigners_state_v1', payload: {} } }), null)
})

test('resolveInboundSeedable blocks legacy sync control codes while keeping pushes and key sync seedable', () => {
  for (const code of [
    NOSTRDB_SYNC_ADVERTISE_CODE,
    NOSTRDB_SYNC_ASK_CODE,
    NOSTRDB_SYNC_APP_ASK_CODE,
    NOSTRDB_SYNC_REPLY_CODE,
    NOSTRDB_SYNC_APP_REPLY_CODE
  ]) {
    assert.equal(resolveInboundSeedable({ code }), false)
  }
  assert.equal(resolveInboundSeedable({ code: NOSTRDB_SYNC_PUSH_CODE }), true)
  assert.equal(resolveInboundSeedable({ code: 'contentKeys_announce_t7y8' }), true)
  assert.equal(resolveInboundSeedable({ code: 'trustedSigners_state_v1' }), true)
})

test('dual priority lanes let normal pushes finish while a slow background ask is still running', async () => {
  const owner = 'a'.repeat(64)
  const trusted = 'b'.repeat(64)
  const device = 'c'.repeat(64)
  const channel = 'd'.repeat(64)

  const deviceSigner = {
    getPublicKey: () => device,
    withSharedKey: () => ({ getPublicKey: () => 'e'.repeat(64) })
  }
  const accountSigner = {
    getPublicKey: () => owner,
    getRelays: async () => ({ read: ['wss://relay.example'] }),
    withSharedKey: () => ({ getPublicKey: () => channel })
  }
  const storeStub = createSubscribable({
    list: () => [{ type: 'nsec', pubkey: owner, relays: { read: ['wss://relay.example'] } }]
  })
  const secretsStub = createSubscribable({
    isUnlocked: () => true,
    getDeviceSigner: async () => deviceSigner
  })
  const trustedStub = createSubscribable({
    list: () => [{ pubkey: trusted, platform: 'Phone' }],
    listRecords: () => [{ pubkey: trusted, platform: 'Phone', status: 'trusted', updatedAt: 1, actorPubkey: owner }],
    listRemovedForReminder: () => []
  })

  let messenger = null
  const acked = []
  const handled = []
  let releaseSlowAsk

  class PriorityFakeMessenger {
    constructor (options) {
      this.options = options
      this.supportsPriorityLanes = true
      this.lanes = { normal: [], lower: [] }
      messenger = this
    }

    async init () { return this }
    async update () { return this }

    enqueue (priority, message) {
      this.lanes[priority].push(message)
      this.options.onMessageQueued?.()
    }

    async nextMessage ({ priorities = ['normal', 'lower', 'lowest'] } = {}) {
      for (const priority of priorities) {
        const list = this.lanes[priority]
        if (list?.length) {
          const message = list.shift()
          return {
            message,
            ack: async () => { acked.push(message.event.id); return true },
            nack: async () => true
          }
        }
      }
      return null
    }

    close () {}
  }

  const controller = createSyncController({
    MessengerClass: PriorityFakeMessenger,
    _store: storeStub,
    _secrets: secretsStub,
    _trustedSigners: trustedStub,
    _claimSigner: () => accountSigner,
    _subscribePendingMutations: () => () => {},
    _hasPendingMutation: () => false,
    _subscribeRelayListUpdates: () => () => {},
    _contentKeys: {
      announceContentKeys: async () => {},
      handleMessage: async () => false,
      resetDebugSources: () => {}
    },
    _trustedSignerSync: {
      TRUSTED_SIGNER_SYNC_INFO: 'trusted-signer-sync-v1',
      announceTrustedSignerState: async () => {},
      handleMessage: async () => false
    },
    _createNostrDbSyncController: () => ({
      ensureSubscriptions: () => {},
      announceRange: async () => {},
      resumeAfterPause: async () => {},
      stop: () => {},
      getDebugSnapshot: () => ({}),
      handleMessage: async message => {
        const code = message.payload?.code
        handled.push(`start:${code}:${message.event.id}`)
        if (code === NOSTRDB_SYNC_ASK_CODE) {
          await new Promise(resolve => { releaseSlowAsk = resolve })
        }
        handled.push(`end:${code}:${message.event.id}`)
        return true
      }
    }),
    _debug: null,
    onError: err => { throw err }
  })

  try {
    await controller.init()
    assert.ok(messenger)
    assert.equal(typeof messenger.options.resolveInboundSeedable, 'function')

    // Queue slow ask in background lane.
    messenger.enqueue('lower', {
      type: 'ask',
      channelPubkey: channel,
      event: { id: 'ask-slow', pubkey: trusted },
      payload: { code: NOSTRDB_SYNC_ASK_CODE, payload: {} }
    })
    await new Promise(resolve => setImmediate(resolve))
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(handled, [`start:${NOSTRDB_SYNC_ASK_CODE}:ask-slow`])

    // Queue normal push while ask-slow is blocked.
    messenger.enqueue('normal', {
      type: 'yell',
      channelPubkey: channel,
      event: { id: 'push-fast', pubkey: trusted },
      payload: { code: NOSTRDB_SYNC_PUSH_CODE, payload: {} }
    })
    await new Promise(resolve => setImmediate(resolve))
    await new Promise(resolve => setImmediate(resolve))

    // Normal push completes and ACKs before ask-slow finishes!
    assert.deepEqual(acked, ['push-fast'])
    assert.deepEqual(handled, [
      `start:${NOSTRDB_SYNC_ASK_CODE}:ask-slow`,
      `start:${NOSTRDB_SYNC_PUSH_CODE}:push-fast`,
      `end:${NOSTRDB_SYNC_PUSH_CODE}:push-fast`
    ])

    releaseSlowAsk()
    await new Promise(resolve => setImmediate(resolve))
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(acked, ['push-fast', 'ask-slow'])
  } finally {
    await controller.close()
  }
})

test('handleAsk sets seedable:false on replies and emits queryElapsedMs and publishElapsedMs', async () => {
  const owner = '1'.repeat(64)
  const peer = '2'.repeat(64)
  const channel = '3'.repeat(64)
  let perfMs = 100
  const debugEvents = []
  const replyCalls = []
  const advertCalls = []
  const storageMap = new Map()
  const storage = {
    getItem: key => storageMap.has(key) ? storageMap.get(key) : null,
    setItem: (key, value) => storageMap.set(key, String(value)),
    removeItem: key => storageMap.delete(key)
  }

  const nostrDbSync = createNostrDbSyncController({
    storage,
    getDb: () => ({
      query: async () => {
        perfMs += 15
        return {
          results: [{
            id: '4'.repeat(64),
            kind: 1,
            pubkey: owner,
            created_at: 1000,
            tags: [],
            content: 'hello',
            sig: '5'.repeat(128)
          }]
        }
      },
      getSyncScoreRange: async () => ({ minScore: 1000, maxScore: 2000 })
    }),
    _performanceNow: () => perfMs,
    _nowMs: () => 2000000,
    onError: err => { throw err }
  })

  const messenger = {
    yell: async options => {
      advertCalls.push(options)
      return { delivery: { reports: [{ ok: true, success: true, outerEventId: '6'.repeat(64), succeededRelays: ['wss://relay.example'] }] } }
    },
    reply: async options => {
      perfMs += 40
      replyCalls.push(options)
      return { delivery: { reports: [{ ok: true, success: true, outerEventId: '7'.repeat(64), succeededRelays: ['wss://relay.example'] }] } }
    }
  }

  const context = {
    messenger,
    debug: event => debugEvents.push(event),
    ownerPubkeys: new Set([owner]),
    readyOwnerPubkeys: new Set([owner]),
    ownerPubkeyForChannel: ch => ch === channel ? owner : '',
    channelPubkeyForOwner: ow => ow === owner ? channel : '',
    trustedByPubkey: new Map([[peer, { pubkey: peer }]]),
    relaySetByChannelPubkey: new Map([[channel, ['wss://relay.example']]]),
    devicePubkey: owner
  }

  await nostrDbSync.announceRange({
    messenger,
    ownerPubkey: owner,
    channelPubkey: channel,
    receiverPubkeys: [peer],
    debug: context.debug
  })
  assert.equal(advertCalls.length, 1)
  assert.equal(advertCalls[0].seedable, false)

  await nostrDbSync.handleMessage({
    type: 'ask',
    channelPubkey: channel,
    event: { id: '8'.repeat(64), pubkey: peer, created_at: 1999 },
    payload: {
      code: NOSTRDB_SYNC_ASK_CODE,
      payload: { requestId: 'req-1', sinceScore: 0, untilScore: 2000, excludeIds: [], limit: 10 }
    }
  }, context)

  assert.equal(replyCalls.length, 1)
  assert.equal(replyCalls[0].seedable, false)
  const replyDebug = debugEvents.find(event => event.action === 'reply')
  assert.ok(replyDebug)
  assert.equal(replyDebug.queryElapsedMs, 15)
  assert.equal(replyDebug.publishElapsedMs, 40)
  nostrDbSync.stop()
})
