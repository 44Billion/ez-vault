import test from 'node:test'
import assert from 'node:assert/strict'
import { createSyncController } from '../src/services/sync/index.js'
import {
  createNostrDbSyncController,
  NOSTRDB_SYNC_ADVERTISE_CODE,
  NOSTRDB_SYNC_ASK_CODE,
  NOSTRDB_SYNC_PUSH_CODE,
  NOSTRDB_SYNC_REPLY_CODE
} from '../src/services/sync/nostrdb.js'

const OWNER = 'a'.repeat(64)
const PEER = 'b'.repeat(64)
const DEVICE = 'c'.repeat(64)
const CHANNEL = 'd'.repeat(64)

function createMemoryStorage () {
  const map = new Map()
  return {
    getItem: key => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
    removeItem: key => map.delete(key)
  }
}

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

function createSyncHarness ({ nowRef, relayPresence, askLog }) {
  const storage = createMemoryStorage()
  const deletedEventIds = []
  let publishSeq = 0

  const db = {
    query: async () => ({ results: [], meta: {} }),
    add: async event => ({ ok: true, storedEvent: event }),
    subscribe: () => ({ [Symbol.asyncIterator]: () => ({ next: () => new Promise(() => {}) }) })
  }

  const messenger = {
    readStatus: () => ({ paused: false }),
    ask: async ({ code, payload, receiverPubkey }) => {
      publishSeq++
      const wireId = publishSeq.toString(16).padStart(64, '0')
      askLog.push({ code, payload, receiverPubkey, wireId })
      return {
        delivery: {
          deletionSeckey: '1'.repeat(64),
          reports: [{
            success: true,
            outerEventId: wireId,
            succeededRelays: ['wss://relay.44billion.net', 'wss://relay.primal.net']
          }]
        }
      }
    },
    yell: async () => ({ delivery: { reports: [{ success: true }] } })
  }

  const relayPool = {
    getEvents: async (filter, relays) => {
      const result = []
      for (const id of filter.ids || []) {
        for (const relay of relayPresence(id)) {
          if (relays.includes(relay)) result.push({ relay, event: { id } })
        }
      }
      return {
        result,
        relays: relays.map(relay => ({ relay, status: 'eose' }))
      }
    },
    sendEvent: async event => {
      const eTags = (event.tags || []).filter(t => t[0] === 'e').map(t => t[1])
      deletedEventIds.push(...eTags)
      return { reports: [{ success: true }] }
    }
  }

  const controller = createNostrDbSyncController({
    storage,
    getDb: () => db,
    _relayPool: relayPool,
    _nowMs: () => nowRef.value,
    _isOnline: async () => true,
    _onOnline: () => () => {},
    _setTimeout: () => ({ unref () {} }),
    _clearTimeout: () => {},
    getLaneMode: () => 'recent',
    onError: err => { throw err }
  })

  const context = {
    messenger,
    backgroundMessenger: messenger,
    ownerPubkeys: new Set([OWNER]),
    readyOwnerPubkeys: new Set([OWNER]),
    trustedByPubkey: new Map([[PEER, { pubkey: PEER }]]),
    ownerPubkeyForChannel: ch => (ch === CHANNEL ? OWNER : ''),
    channelPubkeyForOwner: owner => (owner === OWNER ? CHANNEL : ''),
    relaysForChannel: () => ['wss://relay.44billion.net', 'wss://relay.primal.net'],
    debug: null
  }
  controller.ensureSubscriptions(context)

  return { controller, storage, context, deletedEventIds }
}

test('stale published ask does not reissue while peer appears offline, but reissues and deletes old ask once peer sends newer advert', async () => {
  const nowRef = { value: 1_800_000_000_000 }
  const presentWireIds = new Set()
  const askLog = []
  const { controller, context, deletedEventIds } = createSyncHarness({
    nowRef,
    relayPresence: id => (presentWireIds.has(id) ? ['wss://relay.primal.net'] : []),
    askLog
  })

  // Peer advertises initial range -> controller sends first descent ask.
  await controller.handleMessage({
    channelPubkey: CHANNEL,
    event: { id: '1'.repeat(64), pubkey: PEER, created_at: Math.floor(nowRef.value / 1000) },
    outer: { created_at: Math.floor(nowRef.value / 1000) },
    payload: {
      code: NOSTRDB_SYNC_ADVERTISE_CODE,
      payload: { generatedAt: nowRef.value, minScore: 1_799_000_000_000, maxScore: nowRef.value - 10_000 }
    }
  }, context)

  assert.equal(askLog.length, 1)
  const firstAsk = askLog[0]
  presentWireIds.add(firstAsk.wireId)

  // Advance 30 minutes with NO newer advert and NO partial reply -> peer may be offline, must NOT reissue.
  nowRef.value += 30 * 60 * 1000
  await controller.runExchangeMaintenance(context)
  assert.equal(askLog.length, 1, 'must not reissue while peer appears offline and ask is on relays')

  // Peer sends a newer advert (proving peer is online after lastAskPublishedAt).
  await controller.handleMessage({
    channelPubkey: CHANNEL,
    event: { id: '2'.repeat(64), pubkey: PEER, created_at: Math.floor(nowRef.value / 1000) },
    outer: { created_at: Math.floor(nowRef.value / 1000) },
    payload: {
      code: NOSTRDB_SYNC_ADVERTISE_CODE,
      payload: { generatedAt: nowRef.value, minScore: 1_799_000_000_000, maxScore: 1_800_000_000_000 - 10_000 }
    }
  }, context)

  await controller.runExchangeMaintenance(context)
  assert.equal(askLog.length, 2, 'must reissue stale ask after peer is proven online')
  assert.notEqual(askLog[1].payload.requestId, firstAsk.payload.requestId)

  // Next maintenance pass deletes the old ask via NIP-09 using its deletionSeckey.
  await controller.runExchangeMaintenance(context)
  assert.ok(deletedEventIds.includes(firstAsk.wireId), 'must attempt NIP-09 deletion of old ask')
  controller.stop()
})

test('newer advertise opening gap-head preempts idle descent ask during exchange maintenance and marks old ask for deletion', async () => {
  const nowRef = { value: 1_800_000_000_000 }
  const askLog = []
  const { controller, storage, context } = createSyncHarness({
    nowRef,
    relayPresence: () => ['wss://relay.primal.net'],
    askLog
  })

  const initialMax = nowRef.value - 60_000
  await controller.handleMessage({
    channelPubkey: CHANNEL,
    event: { id: '1'.repeat(64), pubkey: PEER, created_at: Math.floor(nowRef.value / 1000) },
    outer: { created_at: Math.floor(nowRef.value / 1000) },
    payload: {
      code: NOSTRDB_SYNC_ADVERTISE_CODE,
      payload: { generatedAt: nowRef.value, minScore: 1_799_000_000_000, maxScore: initialMax }
    }
  }, context)

  assert.equal(askLog.length, 1)
  const firstRequestId = askLog[0].payload.requestId

  // Advance 3 minutes (> 2 min DESCENT_PREEMPT_IDLE_MS) and receive a newer advertise opening gap-head.
  nowRef.value += 3 * 60 * 1000
  const newerMax = nowRef.value
  await controller.handleMessage({
    channelPubkey: CHANNEL,
    event: { id: '3'.repeat(64), pubkey: PEER, created_at: Math.floor(nowRef.value / 1000) },
    outer: { created_at: Math.floor(nowRef.value / 1000) },
    payload: {
      code: NOSTRDB_SYNC_ADVERTISE_CODE,
      payload: { generatedAt: nowRef.value, minScore: 1_799_000_000_000, maxScore: newerMax }
    }
  }, context)

  // Advert anticipates exchange check rather than bypassing verification; once maintenance runs it preempts to gap-head.
  assert.equal(askLog.length, 1)
  await controller.runExchangeMaintenance(context)
  assert.equal(askLog.length, 2, 'must preempt idle descent ask to issue gap-head ask on maintenance')
  assert.notEqual(askLog[1].payload.requestId, firstRequestId)
  assert.ok(askLog[1].payload.untilScore >= newerMax, 'new ask should cover the newer advertised head')

  const saved = JSON.parse(storage.getItem('ez-vault:trusted-signer-sync:nostrdb:v1'))
  assert.equal(saved.exchanges[OWNER][PEER][`ask:${firstRequestId}`].status, 'deleting-ask')
  controller.stop()
})

test('background lane yields cooperatively while normal lane is active without starving past fairness budget', async () => {
  const deviceSigner = {
    getPublicKey: () => DEVICE,
    withSharedKey: () => ({ getPublicKey: () => 'e'.repeat(64) })
  }
  const accountSigner = {
    getPublicKey: () => OWNER,
    getRelays: async () => ({ read: ['wss://relay.example'] }),
    withSharedKey: () => ({ getPublicKey: () => CHANNEL })
  }
  const storeStub = createSubscribable({
    list: () => [{ type: 'nsec', pubkey: OWNER, relays: { read: ['wss://relay.example'] } }]
  })
  const secretsStub = createSubscribable({
    isUnlocked: () => true,
    getDeviceSigner: async () => deviceSigner
  })
  const trustedStub = createSubscribable({
    list: () => [{ pubkey: PEER, platform: 'Phone' }],
    listRecords: () => [{ pubkey: PEER, platform: 'Phone', status: 'trusted', updatedAt: 1, actorPubkey: OWNER }],
    listRemovedForReminder: () => []
  })

  let messenger = null
  const order = []
  const normalGates = []

  class FairnessFakeMessenger {
    constructor (options) {
      this.options = options
      this.supportsPriorityLanes = true
      this.lanes = { normal: [], lower: [] }
      messenger = this
    }

    async init () { return this }
    async update () { return this }
    readStatus () { return { paused: false } }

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
            ack: async () => true,
            nack: async () => true
          }
        }
      }
      return null
    }

    close () {}
  }

  const fakeNostrDbSync = {
    ensureSubscriptions () {},
    announceRange: async () => {},
    resumeAfterPause: async () => {},
    stop () {},
    getDebugSnapshot: () => ({}),
    handleMessage: async (message, context) => {
      const id = message.event.id
      order.push(`start:${id}`)
      if (id.startsWith('normal-')) {
        await new Promise(resolve => normalGates.push(resolve))
      } else if (id === 'bg-multi') {
        order.push('bg-ev-1')
        await context.yieldForNormalLane?.()
        order.push('bg-ev-2')
      }
      order.push(`end:${id}`)
      return true
    }
  }

  const controller = createSyncController({
    MessengerClass: FairnessFakeMessenger,
    _store: storeStub,
    _secrets: secretsStub,
    _trustedSigners: trustedStub,
    _deviceRelays: { resolveDeviceRelays: async () => ['wss://relay.example'] },
    _contentKeys: {
      announceContentKeys: async () => {},
      handleMessage: async () => false,
      resetDebugSources: () => {},
      nextContentKeyAskRetryAt: () => 0
    },
    _trustedSignerSync: {
      TRUSTED_SIGNER_SYNC_INFO: 'trusted-signer-sync-v1',
      announceTrustedSignerState: async () => {},
      handleMessage: async () => false
    },
    _revocationRotation: { subscribe: () => () => {} },
    _createNostrDbSyncController: () => fakeNostrDbSync,
    _syncQuarantine: { replay: async () => ({ replayed: 0 }) },
    _claimSigner: () => accountSigner,
    _subscribeRelayListUpdates: () => () => {},
    _hasPendingMutation: () => false,
    _subscribePendingMutations: () => () => {},
    backgroundYieldMaxNormalItems: 2,
    backgroundYieldMaxWaitMs: 5000,
    _debug: null,
    onError: err => { throw err }
  })

  try {
    await controller.init()
    await new Promise(resolve => setImmediate(resolve))

    // Start normal-1 first so fastLaneHasWork is active, then enqueue normal-2, normal-3, and bg-multi.
    messenger.enqueue('normal', {
      type: 'yell',
      channelPubkey: CHANNEL,
      event: { id: 'normal-1', pubkey: PEER },
      payload: { code: NOSTRDB_SYNC_PUSH_CODE, payload: { index: 0, isLast: true, jsonl: '' } }
    })
    await new Promise(resolve => setImmediate(resolve))
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(order, ['start:normal-1'])

    for (const id of ['normal-2', 'normal-3']) {
      messenger.enqueue('normal', {
        type: 'yell',
        channelPubkey: CHANNEL,
        event: { id, pubkey: PEER },
        payload: { code: NOSTRDB_SYNC_PUSH_CODE, payload: { index: 0, isLast: true, jsonl: '' } }
      })
    }
    messenger.enqueue('lower', {
      type: 'reply',
      channelPubkey: CHANNEL,
      event: { id: 'bg-multi', pubkey: PEER },
      payload: { code: NOSTRDB_SYNC_REPLY_CODE, payload: { requestId: 'r1', index: 0, isLast: true, jsonl: '' } }
    })

    await new Promise(resolve => setTimeout(resolve, 15))
    // Background must yield before starting because normal-1 is running!
    assert.deepEqual(order, ['start:normal-1'])

    // Release normal-1 -> normal-2 starts, background STILL yields (1 of 2 items completed).
    normalGates.shift()()
    await new Promise(resolve => setTimeout(resolve, 15))
    assert.deepEqual(order, ['start:normal-1', 'end:normal-1', 'start:normal-2'])

    // Release normal-2 -> 2 normal items completed -> fairness cap releases background so it does NOT starve behind normal-3!
    normalGates.shift()()
    await new Promise(resolve => setTimeout(resolve, 15))
    assert.ok(order.includes('start:bg-multi'), 'background must run after 2 normal items complete')
    assert.ok(order.includes('bg-ev-1'))
    // Inside bg-multi, between ev-1 and ev-2, normal-3 is active so bg yields again until normal-3 completes!
    assert.ok(!order.includes('bg-ev-2'), 'background should yield between events while normal-3 is active')

    normalGates.shift()()
    await new Promise(resolve => setTimeout(resolve, 15))
    assert.ok(order.includes('end:normal-3'))
    assert.ok(order.includes('bg-ev-2'))
    assert.ok(order.includes('end:bg-multi'))
  } finally {
    await controller.close()
  }
})

test('NOSTRDB_SYNC_ASK_CODE constant remains exported for stale ask tracking', () => {
  assert.equal(NOSTRDB_SYNC_ASK_CODE, 'nostrDbSync_ask_kpkr')
})

test('active exchange presence ignores non-channel mirror relays while deletion still cleans them up', async () => {
  const nowRef = { value: 1_800_000_000_000 }
  const storage = createMemoryStorage()
  const askLog = []
  const queriedRelays = []
  const deletionSends = []
  let publishSeq = 0
  const presentByRelay = new Map([
    ['wss://relay.44billion.net', new Set()],
    ['wss://nos.lol', new Set()],
    ['wss://relay.primal.net', new Set()],
    ['wss://relay.dreamith.to', new Set()]
  ])

  const messenger = {
    readStatus: () => ({ paused: false }),
    ask: async ({ code, payload, receiverPubkey }) => {
      publishSeq++
      const wireId = publishSeq.toString(16).padStart(64, '0')
      askLog.push({ code, payload, receiverPubkey, wireId })
      // First ask mimics legacy bug: mirrored onto non-channel device relays.
      const succeededRelays = publishSeq === 1
        ? ['wss://relay.44billion.net', 'wss://nos.lol', 'wss://relay.primal.net', 'wss://relay.dreamith.to']
        : ['wss://relay.44billion.net', 'wss://nos.lol']
      return {
        delivery: {
          deletionSeckey: '1'.repeat(64),
          reports: [{ success: true, outerEventId: wireId, succeededRelays }]
        }
      }
    },
    yell: async () => ({ delivery: { reports: [{ success: true }] } })
  }

  const relayPool = {
    getEvents: async (filter, relays) => {
      queriedRelays.push([...relays])
      const result = []
      for (const id of filter.ids || []) {
        for (const relay of relays) {
          if (presentByRelay.get(relay)?.has(id)) result.push({ relay, event: { id } })
        }
      }
      return { result, relays: relays.map(relay => ({ relay, status: 'eose' })) }
    },
    sendEvent: async (event, relays) => {
      const eTags = (event.tags || []).filter(t => t[0] === 'e').map(t => t[1])
      deletionSends.push({ relays: [...relays], ids: eTags })
      return { reports: [{ success: true }] }
    }
  }

  const controller = createNostrDbSyncController({
    storage,
    getDb: () => ({
      query: async () => ({ results: [], meta: {} }),
      add: async event => ({ ok: true, storedEvent: event }),
      subscribe: () => ({ [Symbol.asyncIterator]: () => ({ next: () => new Promise(() => {}) }) })
    }),
    _relayPool: relayPool,
    _nowMs: () => nowRef.value,
    _isOnline: async () => true,
    _onOnline: () => () => {},
    _setTimeout: () => ({ unref () {} }),
    _clearTimeout: () => {},
    getLaneMode: () => 'recent',
    onError: err => { throw err }
  })

  const context = {
    messenger,
    backgroundMessenger: messenger,
    ownerPubkeys: new Set([OWNER]),
    readyOwnerPubkeys: new Set([OWNER]),
    trustedByPubkey: new Map([[PEER, { pubkey: PEER }]]),
    ownerPubkeyForChannel: ch => (ch === CHANNEL ? OWNER : ''),
    channelPubkeyForOwner: owner => (owner === OWNER ? CHANNEL : ''),
    relaysForChannel: () => ['wss://relay.44billion.net', 'wss://nos.lol'],
    debug: null
  }
  controller.ensureSubscriptions(context)

  // Peer advert triggers first ask.
  await controller.handleMessage({
    channelPubkey: CHANNEL,
    event: { id: 'a'.repeat(64), pubkey: PEER, created_at: Math.floor(nowRef.value / 1000) },
    outer: { created_at: Math.floor(nowRef.value / 1000) },
    payload: {
      code: NOSTRDB_SYNC_ADVERTISE_CODE,
      payload: { generatedAt: nowRef.value, minScore: 1_799_000_000_000, maxScore: nowRef.value - 10_000 }
    }
  }, context)
  assert.equal(askLog.length, 1)
  const firstWireId = askLog[0].wireId
  const requestId = askLog[0].payload.requestId

  // Ask is gone from channel relays, but STILL survives on unrelated mirror relays.
  presentByRelay.get('wss://relay.primal.net').add(firstWireId)
  presentByRelay.get('wss://relay.dreamith.to').add(firstWireId)

  nowRef.value += 20 * 60 * 1000
  await controller.runExchangeMaintenance(context)

  // Active presence check must ONLY query channel relays and republish immediately.
  assert.deepEqual(queriedRelays, [['wss://relay.44billion.net', 'wss://nos.lol']])
  assert.equal(askLog.length, 2, 'must republish when ask is absent from channel relays despite mirror presence')
  assert.equal(askLog[1].payload.requestId, requestId)

  // Now complete the exchange with a final empty reply so status becomes deleting-ask.
  await controller.handleMessage({
    channelPubkey: CHANNEL,
    event: { id: 'b'.repeat(64), pubkey: PEER, created_at: Math.floor(nowRef.value / 1000) },
    outer: { created_at: Math.floor(nowRef.value / 1000) },
    payload: {
      code: NOSTRDB_SYNC_REPLY_CODE,
      payload: { requestId, index: 0, isLast: true, jsonl: '' }
    }
  }, context)

  queriedRelays.length = 0
  await controller.runExchangeMaintenance(context)

  // Deletion check must still inspect mirror relays and send NIP-09 to clean up firstWireId there.
  assert.ok(
    queriedRelays.some(relays => relays.includes('wss://relay.primal.net') && relays.includes('wss://relay.dreamith.to')),
    'deleting-ask must query mirror relays recorded on the event'
  )
  assert.equal(deletionSends.length, 1)
  assert.deepEqual(deletionSends[0].ids, [firstWireId])
  assert.deepEqual(
    deletionSends[0].relays.slice().sort(),
    ['wss://relay.dreamith.to', 'wss://relay.primal.net']
  )

  // Once mirror relays drop the deleted event, the next check prunes the record.
  presentByRelay.get('wss://relay.primal.net').delete(firstWireId)
  presentByRelay.get('wss://relay.dreamith.to').delete(firstWireId)
  nowRef.value += 20 * 60 * 1000
  await controller.runExchangeMaintenance(context)
  assert.equal(controller._getState().exchanges?.[OWNER]?.[PEER]?.[`ask:${requestId}`], undefined)
})
