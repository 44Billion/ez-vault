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

async function waitFor (predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('WAIT_FOR_TIMEOUT')
    await new Promise(resolve => setImmediate(resolve))
  }
}

test('normal push lane publishes without waiting for an in-flight slow lower push chunk', async () => {
  const owner = '1'.repeat(64)
  const peer = '2'.repeat(64)
  const channel = '3'.repeat(64)
  let now = 1000
  const timers = []
  const started = []
  const finished = []
  let releaseLower = null

  const msg = {
    readStatus: () => ({ paused: false, pauseReasons: [] }),
    yell: async options => {
      const priority = options.payload?.priority || 'normal'
      const firstId = JSON.parse(options.payload.jsonl.trim().split('\n')[0]).id
      started.push(`${priority}:${firstId}`)
      if (priority === 'lower') {
        await new Promise(resolve => { releaseLower = resolve })
      }
      finished.push(`${priority}:${firstId}`)
      return { delivery: { reports: [{ success: true, succeededRelays: ['wss://relay.example'] }] } }
    }
  }

  const controller = createNostrDbSyncController({
    _nowMs: () => now,
    _indexedDB: null,
    getDb: () => ({ subscribe: () => ({ async * [Symbol.asyncIterator] () {} }) }),
    _setTimeout: (fn, ms) => {
      const timer = { fn, ms }
      timers.push(timer)
      return timer
    },
    _clearTimeout: timer => {
      const index = timers.indexOf(timer)
      if (index >= 0) timers.splice(index, 1)
    },
    onError: err => { throw err }
  })

  try {
    controller.ensureSubscriptions({
      messenger: msg,
      ownerPubkeys: new Set([owner]),
      readyOwnerPubkeys: new Set([owner]),
      ownerPubkeyForChannel: ch => ch === channel ? owner : '',
      channelPubkeyForOwner: ow => ow === owner ? channel : '',
      trustedByPubkey: new Map([[peer, { pubkey: peer }]]),
      relaySetByChannelPubkey: new Map([[channel, ['wss://relay.example']]]),
      devicePubkey: owner
    })

    const lowerEvent = {
      id: 'a'.repeat(64),
      kind: 1006,
      pubkey: owner,
      created_at: 1000,
      tags: [['k', '34601'], ['c', 'dm:peer']],
      content: 'chunk',
      sig: '5'.repeat(128)
    }
    await controller.queuePush(owner, lowerEvent)
    assert.equal(timers.length, 1)
    assert.equal(timers[0].ms, 200)

    // Start flushing the lower chunk and pause it mid-network-publish.
    now = 1200
    const lowerFlushPromise = timers.shift().fn()
    await waitFor(() => started.length === 1 && releaseLower != null)
    assert.deepEqual(started, [`lower:${lowerEvent.id}`])
    assert.deepEqual(finished, [])

    // Enqueue a normal interactive event while the lower chunk is still in-flight.
    const normalEvent = {
      id: 'b'.repeat(64),
      kind: 1006,
      pubkey: owner,
      created_at: 1201,
      tags: [['k', '9'], ['c', 'dm:self']],
      content: 'msg',
      sig: '6'.repeat(128)
    }
    await controller.queuePush(owner, normalEvent)
    const normalTimer = timers.find(timer => timer.ms === 0)
    assert.ok(normalTimer)
    timers.splice(timers.indexOf(normalTimer), 1)
    await normalTimer.fn()

    // Normal chunk must finish immediately while lower is still blocked!
    assert.deepEqual(finished, [`normal:${normalEvent.id}`])

    releaseLower()
    await lowerFlushPromise
    assert.deepEqual(finished, [`normal:${normalEvent.id}`, `lower:${lowerEvent.id}`])
  } finally {
    controller.stop()
  }
})

test('background push lane yields to active normal lane until two normal chunks complete', async () => {
  const owner = '1'.repeat(64)
  const peer = '2'.repeat(64)
  const channel = '3'.repeat(64)
  let now = 1000
  const timers = []
  const sendOrder = []
  const normalResolvers = []

  const msg = {
    readStatus: () => ({ paused: false, pauseReasons: [] }),
    yell: async options => {
      const priority = options.payload?.priority || 'normal'
      sendOrder.push(priority)
      if (priority === 'normal') {
        await new Promise(resolve => normalResolvers.push(resolve))
      }
      return { delivery: { reports: [{ success: true, succeededRelays: ['wss://relay.example'] }] } }
    }
  }

  const controller = createNostrDbSyncController({
    _nowMs: () => now,
    _indexedDB: null,
    _pushBackgroundYieldMaxWaitMs: 60_000,
    _pushBackgroundYieldMaxNormalChunks: 2,
    getDb: () => ({ subscribe: () => ({ async * [Symbol.asyncIterator] () {} }) }),
    _setTimeout: (fn, ms) => {
      const timer = { fn, ms }
      timers.push(timer)
      return timer
    },
    _clearTimeout: timer => {
      const index = timers.indexOf(timer)
      if (index >= 0) timers.splice(index, 1)
    },
    onError: err => { throw err }
  })

  try {
    controller.ensureSubscriptions({
      messenger: msg,
      ownerPubkeys: new Set([owner]),
      readyOwnerPubkeys: new Set([owner]),
      ownerPubkeyForChannel: ch => ch === channel ? owner : '',
      channelPubkeyForOwner: ow => ow === owner ? channel : '',
      trustedByPubkey: new Map([[peer, { pubkey: peer }]]),
      relaySetByChannelPubkey: new Map([[channel, ['wss://relay.example']]]),
      devicePubkey: owner
    })

    // Queue normal #1 and lower #1.
    await controller.queuePush(owner, {
      id: '1'.repeat(64),
      kind: 1006,
      pubkey: owner,
      created_at: 1000,
      tags: [['k', '9'], ['c', 'dm:self']],
      content: 'm1',
      sig: 'a'.repeat(128)
    })
    await controller.queuePush(owner, {
      id: '2'.repeat(64),
      kind: 1006,
      pubkey: owner,
      created_at: 1000,
      tags: [['k', '34601'], ['c', 'dm:peer']],
      content: 'bg1',
      sig: 'b'.repeat(128)
    })

    // Start normal #1 (held in-flight).
    const normalTimer = timers.find(t => t.ms === 0)
    timers.splice(timers.indexOf(normalTimer), 1)
    const normalFlush = normalTimer.fn()
    await waitFor(() => sendOrder.length === 1 && normalResolvers.length === 1)
    assert.deepEqual(sendOrder, ['normal'])

    // Start background lane while normal is active — it must yield, not publish yet!
    now = 1200
    const bgTimer = timers.find(t => t.ms === 200)
    timers.splice(timers.indexOf(bgTimer), 1)
    const bgFlush = bgTimer.fn()
    await waitFor(() => timers.some(t => t.ms === 60_000))
    assert.deepEqual(sendOrder, ['normal'])

    // Queue normal #2 while normal #1 is still in-flight (keeps normal busy via rerun),
    // then finish normal #1 -> only 1 normal completed, normal #2 starts, background still yields!
    await controller.queuePush(owner, {
      id: '3'.repeat(64),
      kind: 1006,
      pubkey: owner,
      created_at: 1201,
      tags: [['k', '9'], ['c', 'dm:self']],
      content: 'm2',
      sig: 'c'.repeat(128)
    })
    normalResolvers.shift()()
    await normalFlush
    await waitFor(() => sendOrder.length === 2 && normalResolvers.length === 1)
    assert.deepEqual(sendOrder, ['normal', 'normal'])

    // Queue normal #3 so normal stays busy even after normal #2 completes.
    await controller.queuePush(owner, {
      id: '4'.repeat(64),
      kind: 1006,
      pubkey: owner,
      created_at: 1202,
      tags: [['k', '9'], ['c', 'dm:self']],
      content: 'm3',
      sig: 'd'.repeat(128)
    })

    // Complete normal #2 -> 2 normal chunks completed, so background wakes up and publishes!
    normalResolvers.shift()()
    await waitFor(() => sendOrder.includes('lower'))
    assert.ok(sendOrder.includes('lower'))

    // Drain remaining normal #3.
    await waitFor(() => normalResolvers.length >= 1)
    while (normalResolvers.length) normalResolvers.shift()()
    await bgFlush
  } finally {
    controller.stop()
  }
})

test('handleReply passes schedulerClass background to db.add while handlePush keeps normal priority', async () => {
  const owner = '1'.repeat(64)
  const peer = '2'.repeat(64)
  const channel = '3'.repeat(64)
  const addCalls = []

  const controller = createNostrDbSyncController({
    getDb: () => ({
      add: async (event, options) => {
        addCalls.push({ id: event.id, options })
        return { ok: true }
      }
    }),
    _nowMs: () => 2000000,
    onError: err => { throw err }
  })

  const ctx = {
    messenger: {},
    ownerPubkeys: new Set([owner]),
    readyOwnerPubkeys: new Set([owner]),
    ownerPubkeyForChannel: ch => ch === channel ? owner : '',
    channelPubkeyForOwner: ow => ow === owner ? channel : '',
    trustedByPubkey: new Map([[peer, { pubkey: peer }]]),
    relaySetByChannelPubkey: new Map([[channel, ['wss://relay.example']]]),
    devicePubkey: owner
  }

  const replyEvent = {
    id: 'a'.repeat(64),
    kind: 1,
    pubkey: owner,
    created_at: 1000,
    tags: [],
    content: 'from-reply',
    sig: '5'.repeat(128)
  }
  const pushEvt = {
    id: 'b'.repeat(64),
    kind: 1,
    pubkey: owner,
    created_at: 1001,
    tags: [],
    content: 'from-push',
    sig: '6'.repeat(128)
  }

  try {
    await controller.handleMessage({
      type: 'reply',
      channelPubkey: channel,
      event: { id: '8'.repeat(64), pubkey: peer, created_at: 1999 },
      payload: {
        code: NOSTRDB_SYNC_REPLY_CODE,
        payload: {
          requestId: 'req-bg',
          index: 0,
          isLast: true,
          jsonl: `${JSON.stringify(replyEvent)}\n`
        }
      }
    }, ctx)

    await controller.handleMessage({
      type: 'yell',
      channelPubkey: channel,
      event: { id: '9'.repeat(64), pubkey: peer, created_at: 2000 },
      payload: {
        code: NOSTRDB_SYNC_PUSH_CODE,
        payload: {
          index: 0,
          isLast: true,
          jsonl: `${JSON.stringify(pushEvt)}\n`
        }
      }
    }, ctx)

    assert.deepEqual(addCalls, [
      { id: replyEvent.id, options: { mergeSource: 'sync', schedulerClass: 'background' } },
      { id: pushEvt.id, options: { mergeSource: 'sync' } }
    ])
  } finally {
    controller.stop()
  }
})
