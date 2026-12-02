import * as nostrdb from '../nostrdb.js'
import { createEventReplyPacker } from 'libp2r2p/private-messenger/recovery'
import { bytesToHex } from 'libp2r2p/base16'
import { finalizeEvent } from 'libp2r2p/event'
import { PERSONAL_COPY } from 'libp2r2p/kind'
import { createQueue } from 'libp2r2p/idb-queue'
import { keypairFromSeckey } from 'libp2r2p/key'
import {
  isOnline as defaultIsOnline,
  onOnline as defaultOnOnline
} from 'libp2r2p/network'
import { PRIVATE_BROADCAST_KIND } from 'libp2r2p/private-channel'
import { relayPool as defaultRelayPool } from 'libp2r2p/relay'
import { sha256 } from '@noble/hashes/sha2.js'
import { NOSTRDB_SYNC, readRecords, replaceRecords } from '../storage/index.js'
import {
  publicationErrorFromResult,
  publicationRetryAt
} from '../../helpers/publication-retry.js'
import { assertSupportedPayloadVersion, syncPayloadInvalid } from './payload-error.js'

// Flow notes:
// - Adverts ride the trusted-device announce cadence: debounced after startup
//   or local changes, then every four hours from the parent sync controller.
// - The parent currently flushes owner accounts in series; each advert is one
//   yell to all trusted peer pubkeys on that owner's derived sync channel.
// - Asks are per owner+peer and replies arrive later through the normal message
//   drain, so we never block waiting for an offline peer to answer. Asks retain
//   an explicit publication state: short retries until a relay ACK, 20-minute
//   presence checks once published, and five-minute-to-six-hour peer backoff.
//   Published wire envelopes are checked every 20 minutes; missing asks/replies
//   are republished only after five minutes, and observed envelopes are deleted.
// - A recent lane walks backward from the advertised edge while the historical
//   lane advances from local completeness, so an old blocked range cannot hide
//   current messages.
// - Pushes are per owner and priority lane. Normal events are immediate;
//   lower/lowest events use a 200 ms quiet window capped at one second.
//   RelayConnection applies bulk pacing and retry backoff per relay.
// - App-install backfills use the same account channel, but page by app export
//   cursor (`after` event id) instead of sync-anchor score windows.
// - Sync windows use NostrDB `sa` millisecond scores, not Nostr created_at.

// payload: { generatedAt, minScore, maxScore }
export const NOSTRDB_SYNC_ADVERTISE_CODE = 'nostrDbSync_advertise_kpkr'
// payload: { requestId, sinceScore, untilScore, excludeIds, limit }
export const NOSTRDB_SYNC_ASK_CODE = 'nostrDbSync_ask_kpkr'
// payload: { requestId, sinceScore, untilScore, hasMore, index, isLast, jsonl }
// `isLast` closes the chunked private-message reply: no more JSONL chunks are
// expected for this specific response. `hasMore` describes the requested score
// window itself: true means the responder hit its page cap, so the requester
// should re-ask the same window after rebuilding its local excludeIds.
export const NOSTRDB_SYNC_REPLY_CODE = 'nostrDbSync_reply_kpkr'
// payload: { index, isLast, jsonl, priority? }
// `priority` is optional and may only lower delivery to `lower` or `lowest`.
export const NOSTRDB_SYNC_PUSH_CODE = 'nostrDbSync_push_kpkr'
// payload: { requestId, appId, after, batchSize }
export const NOSTRDB_SYNC_APP_ASK_CODE = 'nostrDbSync_appAsk_7c93'
// payload: { requestId, appId, after, nextAfter, hasMore, index, isLast, jsonl }
export const NOSTRDB_SYNC_APP_REPLY_CODE = 'nostrDbSync_appReply_7c93'

const STATE_KEY = 'ez-vault:trusted-signer-sync:nostrdb:v1'
const HEX32 = /^[0-9a-f]{64}$/i
const APP_ID_MAX_LENGTH = 512
const REQUEST_ID_MAX_LENGTH = 256
const MAX_SYNC_JSONL_CHARS = 4 * 1024 * 1024
const MAX_SYNC_JSONL_BYTES = 4 * 1024 * 1024
const DEFAULT_WINDOW_MS = 15 * 60 * 1000
const MIN_WINDOW_MS = 1000
// Small ranges may grow directly back to minutes after a complete reply.
const MIN_ADAPTIVE_WINDOW_MS = 60 * 1000
const MAX_WINDOW_MS = 30 * 24 * 60 * 60 * 1000
const SYNC_ANCHOR_MAX_FUTURE_SKEW_MS = 5000
const INVENTORY_LIMIT = 200
// Scores are monotonic milliseconds, so a one-second range has about 1,000
// possible values. The extra slot distinguishes a complete range from one
// whose local inventory still exceeds the safe exclusion budget.
const MAX_DENSE_INVENTORY_IDS = 1024
const DENSE_INVENTORY_QUERY_LIMIT = MAX_DENSE_INVENTORY_IDS + 1
const DENSE_RANGE_BATCH_SIZE = 32
const REQUEST_LIMIT = 200
const DEFAULT_NOSTRDB_LANE_MODE = 'recent'
const NOSTRDB_LANE_MODES = new Set(['recent', 'history', 'both'])
const ASK_PUBLICATION_STATES = new Set([
  'unconfirmed',
  'published',
  'offline',
  'waitingForResume'
])
const SMALL_REPLY_COUNT = 20
const ONLINE_RETRY_MIN_MS = 5 * 60 * 1000
const ONLINE_RETRY_MAX_MS = 6 * 60 * 60 * 1000
const EXCHANGE_CHECK_INTERVAL_MS = 20 * 60 * 1000
const EXCHANGE_MIN_RESEND_MS = 5 * 60 * 1000
const ASK_STALE_RETRY_MS = 20 * 60 * 1000
const DESCENT_PREEMPT_IDLE_MS = 2 * 60 * 1000
const ASK_PUBLICATION_RETRY_MIN_MS = 1000
const ASK_PUBLICATION_RETRY_MAX_MS = 60 * 1000
const FRESH_ADVERT_MS = 5 * 60 * 1000
const EXCHANGE_EXPIRY_GRACE_MS = 10 * 60 * 1000
const EXCHANGE_PRESENCE_BATCH_SIZE = 200
const EXCHANGE_DELETE_BATCH_SIZE = 100
const EXCHANGE_MAX_OWNERS = 32
const EXCHANGE_MAX_PER_OWNER = 1024
const EXCHANGE_PRESENCE_TIMEOUT_MS = 5000
const SYNC_EVENT_EXPIRATION_MS = 2 * 24 * 60 * 60 * 1000
const STATE_PRUNE_MS = 30 * 24 * 60 * 60 * 1000
const PUSH_EVENTS_PER_CHUNK = 100
const SYNC_BYTES_PER_CHUNK = 128 * 1024
const PUSH_INGEST_PROGRESS_VERSION = 1
const PUSH_INGEST_CHECKPOINT_EVENTS = 8
const PUSH_INGEST_CHECKPOINT_MS = 10 * 1000
const encoder = new TextEncoder()
const RECENT_SYNC_EVENT_TTL_MS = 2 * 60 * 1000
const PUSH_BATCH_WINDOW_MS = 200
const PUSH_BATCH_MAX_WAIT_MS = 1000
const PUSH_OUTBOX_PREFIX = 'ez-vault:trusted-signer-sync:nostrdb-push:v1'
const PUSH_CHUNK_OUTBOX_PREFIX = 'ez-vault:trusted-signer-sync:nostrdb-push-chunks:v1'
const PUSH_EVENT_OUTBOX_MAX_BYTES = 32 * 1024 * 1024
const PUSH_CHUNK_OUTBOX_MAX_BYTES = 16 * 1024 * 1024
const PUSH_RECOVERY_PAGE_SIZE = 200
const PUSH_COALESCING_INDEX = 'byCoalescingKey'
const PUSH_PRIORITIES = Object.freeze(['normal', 'lower', 'lowest'])
const PUSH_FAST_PRIORITIES = Object.freeze(['normal'])
const PUSH_BACKGROUND_PRIORITIES = Object.freeze(['lower', 'lowest'])
const PUSH_BACKGROUND_YIELD_MAX_WAIT_MS = 2500
const PUSH_BACKGROUND_YIELD_MAX_NORMAL_CHUNKS = 2
const PUSH_PRIORITY_RANK = Object.freeze({
  normal: 2,
  lower: 1,
  lowest: 0
})

const SYNC_CODES = new Set([
  NOSTRDB_SYNC_ADVERTISE_CODE,
  NOSTRDB_SYNC_ASK_CODE,
  NOSTRDB_SYNC_REPLY_CODE,
  NOSTRDB_SYNC_PUSH_CODE,
  NOSTRDB_SYNC_APP_ASK_CODE,
  NOSTRDB_SYNC_APP_REPLY_CODE
])

function nowMs () {
  return Date.now()
}

function isPlainObject (value) {
  return value && typeof value === 'object' && !Array.isArray(value)
}

function normalizePubkey (value) {
  const pubkey = typeof value === 'string' ? value.toLowerCase() : ''
  return HEX32.test(pubkey) ? pubkey : ''
}

function normalizeAppId (value) {
  const appId = typeof value === 'string' ? value : ''
  return appId && appId.length <= APP_ID_MAX_LENGTH ? appId : ''
}

function appStateKey (appId) {
  return JSON.stringify(appId)
}

function appIdFromStateKey (key) {
  try {
    return normalizeAppId(JSON.parse(key))
  } catch {
    return ''
  }
}

function normalizeOptionalEventId (value) {
  if (value == null || value === '') return ''
  return normalizePubkey(value)
}

function messageCode (message) {
  return isPlainObject(message?.payload) ? message.payload.code || '' : ''
}

function messageBody (message) {
  return isPlainObject(message?.payload?.payload) ? message.payload.payload : {}
}

function coalescingDigest (parts) {
  return bytesToHex(sha256(encoder.encode(JSON.stringify(parts))))
}

function pushChunkIdempotencyKey (events) {
  return coalescingDigest([
    'nostrdb-push',
    ...events.map(event => event.id).sort()
  ])
}

function pushChunkReceiverKey (chunk) {
  return normalizeIdList(chunk?.receiverPubkeys, Number.MAX_SAFE_INTEGER).sort().join(',')
}

function canCoalescePushChunks (first, second) {
  if (!first || !second || first.id === second.id ||
      (first.retryAt || 0) > 0 || (second.retryAt || 0) > 0 ||
      first.channelPubkey !== second.channelPubkey ||
      first.priority !== second.priority ||
      pushChunkReceiverKey(first) !== pushChunkReceiverKey(second)) return false
  if (first.eventIds.length + second.eventIds.length > PUSH_EVENTS_PER_CHUNK) return false
  return encoder.encode(first.jsonl).byteLength + encoder.encode(second.jsonl).byteLength <=
    SYNC_BYTES_PER_CHUNK
}

function personalCopyTag (event, name) {
  const tags = Array.isArray(event?.tags)
    ? event.tags.filter(tag => Array.isArray(tag) && tag[0] === name && tag.length === 2)
    : []
  return tags.length === 1 && typeof tags[0][1] === 'string' ? tags[0][1] : ''
}

function pushEventCoalescingKey (event) {
  // The derived wrapper d binds context, inner kind, effective author and
  // inner d-tag without exposing their plaintext values.
  if (event?.kind !== PERSONAL_COPY) return ''
  const innerKind = personalCopyTag(event, 'k')
  const context = personalCopyTag(event, 'c')
  const coordinate = personalCopyTag(event, 'd')
  if (!innerKind || !context || !coordinate) return ''
  return coalescingDigest(['nostrdb-personal-copy', innerKind, context, coordinate])
}

function comparePushEventRecords (left, right) {
  const leftScore = isSafeScore(left?.score) ? left.score : -1
  const rightScore = isSafeScore(right?.score) ? right.score : -1
  if (leftScore !== rightScore) return leftScore > rightScore ? 1 : -1
  const leftCreatedAt = Number(left?.event?.created_at) || 0
  const rightCreatedAt = Number(right?.event?.created_at) || 0
  if (leftCreatedAt !== rightCreatedAt) return leftCreatedAt > rightCreatedAt ? 1 : -1
  if (left?.id === right?.id) return 0
  return String(left?.id || '') < String(right?.id || '') ? 1 : -1
}

function requireDataBody (message) {
  const body = message?.payload?.payload
  if (!isPlainObject(body)) throw syncPayloadInvalid('payload-object-required')
  assertSupportedPayloadVersion(body)
  return body
}

function messageTimeMs (message) {
  const seconds = message?.outer?.created_at || message?.event?.created_at || 0
  return Number.isSafeInteger(seconds) && seconds > 0 ? seconds * 1000 : 0
}

function messageExpirationSeconds (message) {
  const tags = Array.isArray(message?.outer?.tags) ? message.outer.tags : []
  const values = tags
    .filter(tag => Array.isArray(tag) && tag[0] === 'expiration')
    .map(tag => Number(tag[1]))
  return values.length === 1 && Number.isSafeInteger(values[0]) && values[0] > 0
    ? values[0]
    : null
}

function isSafeScore (value) {
  return Number.isSafeInteger(value) && value >= 0
}

function normalizeScore (value) {
  return isSafeScore(value) ? value : null
}

function normalizePositiveInteger (value, fallback, max = Number.MAX_SAFE_INTEGER) {
  const number = Math.floor(Number(value))
  return Number.isSafeInteger(number) && number > 0 ? Math.min(number, max) : fallback
}

function clampWindow (value) {
  const number = normalizePositiveInteger(value, DEFAULT_WINDOW_MS, MAX_WINDOW_MS)
  return Math.max(MIN_WINDOW_MS, Math.min(MAX_WINDOW_MS, number))
}

function adaptWindow (current, replyCount, limit) {
  const windowMs = clampWindow(current)
  const growthBase = Math.max(windowMs, MIN_ADAPTIVE_WINDOW_MS)
  if (replyCount <= 0) return clampWindow(growthBase * 4)
  if (replyCount < SMALL_REPLY_COUNT) return clampWindow(growthBase * 2)
  if (replyCount >= limit) return clampWindow(Math.floor(windowMs / 2))
  return windowMs
}

function shrinkWindow (current) {
  return clampWindow(Math.floor(clampWindow(current) / 2))
}

function normalizeIdList (values, limit = INVENTORY_LIMIT) {
  const out = []
  const seen = new Set()
  for (const value of Array.isArray(values) ? values : []) {
    const id = normalizePubkey(value)
    if (!id || seen.has(id)) continue
    seen.add(id)
    out.push(id)
    if (out.length >= limit) break
  }
  return out
}

function mergeIdLists (limit, ...lists) {
  const out = []
  const seen = new Set()
  for (const values of lists) {
    for (const value of Array.isArray(values) ? values : []) {
      const id = normalizePubkey(value)
      if (!id || seen.has(id)) continue
      seen.add(id)
      out.push(id)
      if (out.length >= limit) return out
    }
  }
  return out
}

function normalizeAdvert (payload) {
  if (!isPlainObject(payload)) return null
  const generatedAt = normalizePositiveInteger(payload.generatedAt, 0)
  if (!generatedAt) return null

  const minScore = payload.minScore == null ? null : normalizeScore(payload.minScore)
  const maxScore = payload.maxScore == null ? null : normalizeScore(payload.maxScore)
  if ((minScore == null) !== (maxScore == null)) return null
  if (minScore != null && maxScore < minScore) return null
  return { generatedAt, minScore, maxScore }
}

function normalizeAsk (payload) {
  if (!isPlainObject(payload)) return null
  const requestId = typeof payload.requestId === 'string' && payload.requestId &&
    payload.requestId.length <= REQUEST_ID_MAX_LENGTH
    ? payload.requestId
    : ''
  const sinceScore = normalizeScore(payload.sinceScore)
  const untilScore = normalizeScore(payload.untilScore)
  if (!requestId || sinceScore == null || untilScore == null || untilScore < sinceScore) return null
  const excludeIds = normalizeIdList(payload.excludeIds, DENSE_INVENTORY_QUERY_LIMIT)
  if (excludeIds.length > MAX_DENSE_INVENTORY_IDS) return null
  return {
    requestId,
    sinceScore,
    untilScore,
    excludeIds,
    limit: normalizePositiveInteger(payload.limit, REQUEST_LIMIT, REQUEST_LIMIT),
    priority: payload.priority === 'lower' || payload.priority === 'lowest'
      ? payload.priority
      : 'normal'
  }
}

function normalizeAppAsk (payload) {
  if (!isPlainObject(payload)) return null
  const requestId = typeof payload.requestId === 'string' && payload.requestId &&
    payload.requestId.length <= REQUEST_ID_MAX_LENGTH
    ? payload.requestId
    : ''
  const appId = normalizeAppId(payload.appId)
  const after = normalizeOptionalEventId(payload.after)
  if (!requestId || !appId || (payload.after && !after)) return null
  return {
    requestId,
    appId,
    after,
    batchSize: normalizePositiveInteger(payload.batchSize, REQUEST_LIMIT, REQUEST_LIMIT)
  }
}

export function askCoalescingDigest (message) {
  const code = messageCode(message)
  if (code === NOSTRDB_SYNC_ASK_CODE) {
    const ask = normalizeAsk(messageBody(message))
    if (!ask) return null
    return coalescingDigest([
      'nostrdb-range-ask',
      ask.sinceScore,
      ask.untilScore,
      [...ask.excludeIds].sort(),
      ask.limit,
      ask.priority
    ])
  }
  if (code === NOSTRDB_SYNC_APP_ASK_CODE) {
    const ask = normalizeAppAsk(messageBody(message))
    if (!ask) return null
    return coalescingDigest([
      'nostrdb-app-ask',
      ask.appId,
      ask.after,
      ask.batchSize
    ])
  }
  return null
}

export function coalescingHint (message) {
  const code = messageCode(message)
  if (code === NOSTRDB_SYNC_ADVERTISE_CODE) {
    const advert = normalizeAdvert(messageBody(message))
    if (!advert) return null
    return {
      key: coalescingDigest(['nostrdb-advertise-stream']),
      keep: 'latest',
      sequence: advert.generatedAt
    }
  }
  const key = askCoalescingDigest(message)
  return key ? { key, keep: 'latest' } : null
}

function normalizeEventBatchPayload (payload) {
  if (!isPlainObject(payload)) return null
  const index = Math.floor(Number(payload.index))
  if (!Number.isSafeInteger(index) || index < 0) return null
  if (typeof payload.isLast !== 'boolean') return null
  if (typeof payload.jsonl !== 'string' || payload.jsonl.length > MAX_SYNC_JSONL_CHARS ||
    encoder.encode(payload.jsonl).byteLength > MAX_SYNC_JSONL_BYTES) return null
  if (payload.requestId != null &&
    (typeof payload.requestId !== 'string' || payload.requestId.length > REQUEST_ID_MAX_LENGTH)) return null
  return {
    requestId: typeof payload.requestId === 'string' ? payload.requestId : '',
    sinceScore: normalizeScore(payload.sinceScore),
    untilScore: normalizeScore(payload.untilScore),
    index,
    isLast: payload.isLast,
    hasMore: typeof payload.hasMore === 'boolean' ? payload.hasMore : null,
    priority: PUSH_PRIORITIES.includes(payload.priority) ? payload.priority : 'normal',
    jsonl: payload.jsonl
  }
}

function normalizeAppEventBatchPayload (payload) {
  const normalized = normalizeEventBatchPayload(payload)
  if (!normalized) return null
  const appId = normalizeAppId(payload.appId)
  const after = normalizeOptionalEventId(payload.after)
  const nextAfter = normalizeOptionalEventId(payload.nextAfter)
  if (!appId || (payload.after && !after) || (payload.nextAfter && !nextAfter)) return null
  return {
    ...normalized,
    appId,
    after,
    nextAfter
  }
}

function parseJsonlEventsDetailed (jsonl) {
  const events = []
  let rejected = 0
  for (const line of String(jsonl || '').split('\n')) {
    if (!line) continue
    try {
      const event = JSON.parse(line)
      if (isPlainObject(event) && Number.isInteger(event.kind)) events.push(event)
      else rejected++
    } catch {
      rejected++
    }
  }
  return { events, rejected }
}

function pushIngestProgress (value, messageEventId, payloadIndex, eventCount) {
  if (value == null) return { processedEvents: 0, valid: true, previous: false }
  if (!isPlainObject(value) ||
      value.version !== PUSH_INGEST_PROGRESS_VERSION ||
      value.messageEventId !== messageEventId ||
      value.payloadIndex !== payloadIndex) {
    return { processedEvents: 0, valid: false, previous: true }
  }
  if (!Number.isSafeInteger(value.processedEvents) ||
      value.processedEvents < 0 ||
      value.processedEvents > eventCount) {
    return { processedEvents: 0, valid: false, previous: true }
  }
  return { processedEvents: value.processedEvents, valid: true, previous: true }
}

function eventsToJsonl (events) {
  return events.map(event => JSON.stringify(event)).join('\n') + (events.length ? '\n' : '')
}

function readState (storage) {
  try {
    const state = JSON.parse(storage?.getItem?.(STATE_KEY) || '{}')
    return isPlainObject(state) ? state : {}
  } catch {
    return {}
  }
}

function writeState (storage, state) {
  try {
    storage?.setItem?.(STATE_KEY, JSON.stringify(state))
  } catch {
  }
}

function normalizeRelayUrl (value) {
  try {
    const url = new URL(value)
    if (!['ws:', 'wss:'].includes(url.protocol)) return ''
    url.hash = ''
    return url.toString().replace(/\/$/, '')
  } catch {
    return ''
  }
}

function normalizeRelayList (values) {
  return [...new Set((Array.isArray(values) ? values : [])
    .map(normalizeRelayUrl)
    .filter(Boolean))]
}

function normalizeSecret (value) {
  const secret = typeof value === 'string' ? value.toLowerCase() : ''
  return /^[0-9a-f]{64}$/.test(secret) ? secret : ''
}

function exchangesState (state) {
  if (!isPlainObject(state.exchanges)) state.exchanges = {}
  return state.exchanges
}

function ownerExchangesState (state, ownerPubkey) {
  const exchanges = exchangesState(state)
  if (!isPlainObject(exchanges[ownerPubkey])) exchanges[ownerPubkey] = {}
  return exchanges[ownerPubkey]
}

function peerExchangesState (state, ownerPubkey, peerPubkey) {
  const owner = ownerExchangesState(state, ownerPubkey)
  if (!isPlainObject(owner[peerPubkey])) owner[peerPubkey] = {}
  return owner[peerPubkey]
}

function exchangeStateKey (direction, requestId) {
  return `${direction}:${requestId}`
}

function exchangeRecord (state, ownerPubkey, peerPubkey, direction, requestId, create = false) {
  const existingPeers = state.exchanges?.[ownerPubkey]?.[peerPubkey]
  if (!isPlainObject(existingPeers) && !create) return null
  const peers = isPlainObject(existingPeers)
    ? existingPeers
    : peerExchangesState(state, ownerPubkey, peerPubkey)
  const key = exchangeStateKey(direction, requestId)
  if (!isPlainObject(peers[key]) && create) peers[key] = { direction, requestId, events: {} }
  const record = peers[key]
  if (!isPlainObject(record)) return null
  if (!isPlainObject(record.events)) record.events = {}
  for (const kind of ['ask', 'reply', 'advert']) {
    if (!Array.isArray(record.events[kind])) record.events[kind] = []
  }
  record.ownerPubkey = ownerPubkey
  record.peerPubkey = peerPubkey
  record.direction = direction
  record.requestId = requestId
  return record
}

function allExchangeRecords (state) {
  const records = []
  for (const [ownerPubkey, peers] of Object.entries(state.exchanges || {})) {
    for (const [peerPubkey, entries] of Object.entries(peers || {})) {
      for (const [key, record] of Object.entries(entries || {})) {
        if (isPlainObject(record)) records.push({ ownerPubkey, peerPubkey, key, record })
      }
    }
  }
  return records
}

function trimOwnerExchanges (state, ownerPubkey) {
  const records = allExchangeRecords(state).filter(entry => entry.ownerPubkey === ownerPubkey)
  if (records.length <= EXCHANGE_MAX_PER_OWNER) return
  records
    .sort((left, right) => (left.record.updatedAt || 0) - (right.record.updatedAt || 0))
    .slice(0, records.length - EXCHANGE_MAX_PER_OWNER)
    .forEach(entry => {
      delete state.exchanges?.[entry.ownerPubkey]?.[entry.peerPubkey]?.[entry.key]
    })
}

function trimExchangeOwners (state) {
  const owners = Object.keys(state.exchanges || {})
  if (owners.length <= EXCHANGE_MAX_OWNERS) return
  owners
    .map(ownerPubkey => ({
      ownerPubkey,
      updatedAt: Math.max(0, ...allExchangeRecords(state)
        .filter(entry => entry.ownerPubkey === ownerPubkey)
        .map(entry => entry.record.updatedAt || 0))
    }))
    .sort((left, right) => left.updatedAt - right.updatedAt)
    .slice(0, owners.length - EXCHANGE_MAX_OWNERS)
    .forEach(({ ownerPubkey }) => { delete state.exchanges[ownerPubkey] })
}

function mergeWireEvents (current, incoming) {
  const merged = new Map((Array.isArray(current) ? current : [])
    .filter(event => normalizePubkey(event?.id))
    .map(event => [event.id, event]))
  for (const event of incoming || []) {
    const id = normalizePubkey(event?.id)
    if (!id) continue
    const next = {
      id,
      relays: normalizeRelayList(event.relays),
      deletionSeckey: normalizeSecret(event.deletionSeckey),
      expiresAt: isSafeScore(event.expiresAt)
        ? event.expiresAt
        : 0
    }
    const previous = merged.get(id)
    merged.set(id, previous
      ? {
          ...previous,
          relays: normalizeRelayList([...(previous.relays || []), ...next.relays]),
          deletionSeckey: previous.deletionSeckey || next.deletionSeckey,
          expiresAt: Math.max(previous.expiresAt || 0, next.expiresAt || 0)
        }
      : next)
  }
  return [...merged.values()]
}

function ownerState (state, ownerPubkey) {
  if (!isPlainObject(state.owners)) state.owners = {}
  if (!isPlainObject(state.owners[ownerPubkey])) state.owners[ownerPubkey] = {}
  return state.owners[ownerPubkey]
}

function peerState (state, ownerPubkey, peerPubkey) {
  const owner = ownerState(state, ownerPubkey)
  if (!isPlainObject(owner[peerPubkey])) owner[peerPubkey] = {}
  return owner[peerPubkey]
}

function laneCycleReplyIds (entry, lane) {
  // A hasMore cycle spans several requestIds. Retain every received id because
  // the peer database may contain older replaceable/addressable versions.
  const values = lane === 'recent' ? entry?.recent?.cycleReplyIds : entry?.historyCycleReplyIds
  return normalizeIdList(values, DENSE_INVENTORY_QUERY_LIMIT)
}

function setLaneCycleReplyIds (entry, lane, values) {
  const ids = normalizeIdList(values, DENSE_INVENTORY_QUERY_LIMIT)
  if (lane === 'recent') {
    entry.recent = isPlainObject(entry.recent) ? entry.recent : {}
    if (ids.length) entry.recent.cycleReplyIds = ids
    else delete entry.recent.cycleReplyIds
    return
  }
  if (ids.length) entry.historyCycleReplyIds = ids
  else delete entry.historyCycleReplyIds
}

function normalizedRecentHead (value) {
  const floor = isSafeScore(value?.floor) ? value.floor : null
  const ceiling = isSafeScore(value?.ceiling) ? value.ceiling : null
  return floor != null && ceiling != null && floor <= ceiling
    ? { floor, ceiling }
    : null
}

// Recent keeps one contiguous base and at most one fresh head. The head gives
// priority to the latest advert while the middle gap is filled from old to new.
function normalizeRecentState (entry, advertisedTarget, completedScore) {
  const previous = isPlainObject(entry.recent) ? entry.recent : {}
  const structured = isSafeScore(previous.descentScore) && isSafeScore(previous.coveredCeiling)
  const legacyTarget = isSafeScore(previous.targetScore)
    ? Math.min(previous.targetScore, advertisedTarget)
    : null
  const descentScore = isSafeScore(previous.descentScore)
    ? previous.descentScore
    : legacyTarget ?? advertisedTarget
  let coveredCeiling = Math.max(
    completedScore,
    isSafeScore(previous.coveredCeiling)
      ? previous.coveredCeiling
      : legacyTarget ?? completedScore
  )
  let headCoverage = normalizedRecentHead(previous.headCoverage)
  let gapCeiling = isSafeScore(previous.gapCeiling) ? previous.gapCeiling : null
  let pending = isPlainObject(previous.pending) ? previous.pending : null
  if (!structured && pending && pending.untilScore > advertisedTarget) pending = null
  if (pending && !['descent', 'gap-head', 'gap-fill'].includes(pending.phase)) {
    pending.phase = 'descent'
  }
  if (headCoverage && headCoverage.floor <= coveredCeiling + 1) {
    coveredCeiling = Math.max(coveredCeiling, headCoverage.ceiling)
    headCoverage = null
  }
  if (headCoverage && (gapCeiling == null || gapCeiling < headCoverage.ceiling)) {
    gapCeiling = headCoverage.ceiling
  }
  if (gapCeiling != null && gapCeiling <= coveredCeiling) gapCeiling = null
  const next = {
    ...previous,
    descentScore,
    coveredCeiling,
    gapCeiling,
    headCoverage,
    pending
  }
  delete next.targetScore
  return next
}

function reconcileRecentCoverage (recent) {
  if (recent.headCoverage && recent.headCoverage.floor <= recent.coveredCeiling + 1) {
    recent.coveredCeiling = Math.max(recent.coveredCeiling, recent.headCoverage.ceiling)
    recent.headCoverage = null
  }
  if (recent.headCoverage &&
      (recent.gapCeiling == null || recent.gapCeiling < recent.headCoverage.ceiling)) {
    recent.gapCeiling = recent.headCoverage.ceiling
  }
  if (recent.gapCeiling != null && recent.gapCeiling <= recent.coveredCeiling) {
    recent.gapCeiling = null
  }
}

function recentPhase (recent) {
  reconcileRecentCoverage(recent)
  if (recent.gapCeiling != null && recent.gapCeiling > recent.coveredCeiling) {
    if (!recent.headCoverage || recent.gapCeiling > recent.headCoverage.ceiling) return 'gap-head'
    return 'gap-fill'
  }
  return 'descent'
}

function advanceRecentCoverage (recent, pending) {
  const phase = pending.phase || 'descent'
  if (phase === 'descent') {
    recent.descentScore = Math.min(
      isSafeScore(recent.descentScore) ? recent.descentScore : pending.untilScore,
      pending.sinceScore - 1
    )
    recent.coveredCeiling = Math.max(recent.coveredCeiling, pending.untilScore)
  } else if (phase === 'gap-head') {
    const previous = normalizedRecentHead(recent.headCoverage)
    recent.headCoverage = previous && pending.sinceScore === previous.ceiling + 1
      ? { floor: previous.floor, ceiling: pending.untilScore }
      : { floor: pending.sinceScore, ceiling: pending.untilScore }
  } else {
    recent.coveredCeiling = Math.max(recent.coveredCeiling, pending.untilScore)
  }
  reconcileRecentCoverage(recent)
}

function appBackfillsState (state) {
  if (!isPlainObject(state.appBackfills)) state.appBackfills = {}
  return state.appBackfills
}

function ownerAppBackfillsState (state, ownerPubkey) {
  const backfills = appBackfillsState(state)
  if (!isPlainObject(backfills[ownerPubkey])) backfills[ownerPubkey] = {}
  return backfills[ownerPubkey]
}

function appBackfillState (state, ownerPubkey, appId) {
  const owner = ownerAppBackfillsState(state, ownerPubkey)
  const key = appStateKey(appId)
  if (!isPlainObject(owner[key])) owner[key] = { appId, peers: {} }
  if (!isPlainObject(owner[key].peers)) owner[key].peers = {}
  owner[key].appId = appId
  return owner[key]
}

function appBackfillPeerState (state, ownerPubkey, appId, peerPubkey) {
  const app = appBackfillState(state, ownerPubkey, appId)
  if (!isPlainObject(app.peers[peerPubkey])) app.peers[peerPubkey] = {}
  return app.peers[peerPubkey]
}

function existingAppBackfillPeerState (state, ownerPubkey, appId, peerPubkey) {
  const app = state.appBackfills?.[ownerPubkey]?.[appStateKey(appId)]
  const entry = app?.peers?.[peerPubkey]
  return isPlainObject(app) && isPlainObject(entry) ? { app, entry } : {}
}

function appBackfillPeerKeys (app) {
  return Object.keys(isPlainObject(app?.peers) ? app.peers : {})
}

function setAppBackfillTargetPeers (app, peerPubkeys) {
  app.peers = {}
  for (const peerPubkey of peerPubkeys) app.peers[peerPubkey] = {}
}

function appBackfillIsSettled (entry) {
  return entry?.settled === true ||
    (entry?.settled == null && entry?.completed === true)
}

function settleAppBackfillPeer (entry, backfillState, settledReason, now) {
  entry.settled = true
  entry.completed = true
  entry.backfillState = backfillState
  entry.settledReason = settledReason
  entry.pending = null
  if (backfillState === 'stalled') entry.stalledAt = now
  else delete entry.stalledAt
  entry.updatedAt = now
}

function activateAppBackfillPeer (entry, now) {
  entry.settled = false
  entry.completed = false
  entry.backfillState = 'active'
  delete entry.settledReason
  delete entry.stalledAt
  entry.updatedAt = now
}

function compareAdvert (next, current) {
  if (!current) return 1
  if ((next.generatedAt || 0) !== (current.generatedAt || 0)) return (next.generatedAt || 0) - (current.generatedAt || 0)
  if ((next.messageAt || 0) !== (current.messageAt || 0)) return (next.messageAt || 0) - (current.messageAt || 0)
  return String(next.eventId || '').localeCompare(String(current.eventId || ''))
}

function syncQuery (since, until, extra = {}) {
  return {
    since,
    until,
    search: 'algo:sync sort:asc',
    ...extra
  }
}

async function dbRange (db, emptyScore) {
  const first = await db.query({ search: 'algo:sync sort:asc', limit: 1 })
  const minScore = first?.meta?.firstScore ?? null
  // Empty DBs still advertise a current anchor so peers can later ask through
  // maxScore + the normal advert freshness window.
  if (minScore == null) return { minScore: emptyScore, maxScore: emptyScore }
  const last = await db.query({ search: 'algo:sync sort:desc', limit: 1 })
  return {
    minScore,
    maxScore: last?.meta?.firstScore ?? first?.meta?.lastScore ?? minScore
  }
}

function localOwnerForMessage (message, context) {
  const ownerPubkey = normalizePubkey(context.ownerPubkeyForChannel?.(message?.channelPubkey) || '')
  if (!ownerPubkey) return ''
  const owners = context.ownerPubkeys
  if (owners instanceof Set) return owners.has(ownerPubkey) ? ownerPubkey : ''
  return ownerPubkey
}

function isTrustedSender (message, context) {
  return context.trustedByPubkey?.has?.(message?.event?.pubkey) || false
}

function ownerChannelPubkey (ownerPubkey, context) {
  return context.channelPubkeyForOwner?.(ownerPubkey) || ''
}

function isOwnerReady (ownerPubkey, context) {
  const ready = context.readyOwnerPubkeys
  if (ready instanceof Set) return ready.has(ownerPubkey)
  return Boolean(ownerChannelPubkey(ownerPubkey, context))
}

function publicationSucceeded (result) {
  if (!result?.delivery) return true
  const reports = result.delivery.reports
  return Array.isArray(reports) && reports.length > 0 && reports.every(report => report?.success === true)
}

function publicationHasAck (result) {
  return publicationAckCount(result) > 0
}

function publicationAckCount (result) {
  // Older test doubles and pre-delivery messenger versions did not expose
  // reports. Their resolved promise still meant that publication completed.
  if (result?.success === false) return 0
  if (!result?.delivery) return 1
  const reports = result.delivery.reports
  if (!Array.isArray(reports)) return 0
  let count = 0
  for (const report of reports) {
    if (report?.success !== true) continue
    count += Array.isArray(report.succeededRelays) && report.succeededRelays.length
      ? report.succeededRelays.length
      : 1
  }
  return count
}

function askPublicationRetryDelay (attempt) {
  const safeAttempt = Number.isSafeInteger(attempt) && attempt > 0 ? attempt : 0
  return Math.min(
    ASK_PUBLICATION_RETRY_MAX_MS,
    ASK_PUBLICATION_RETRY_MIN_MS * (2 ** Math.min(safeAttempt, 6))
  )
}

function onlineRetryDelay (attempt) {
  const safeAttempt = Number.isSafeInteger(attempt) && attempt > 0 ? attempt : 0
  return Math.min(
    ONLINE_RETRY_MAX_MS,
    ONLINE_RETRY_MIN_MS * (2 ** Math.min(safeAttempt, 32))
  )
}

function pendingPublicationState (pending) {
  if (ASK_PUBLICATION_STATES.has(pending?.publicationState)) return pending.publicationState
  return pending?.waitingForResume ? 'waitingForResume' : 'unconfirmed'
}

function pendingIsWaitingForResume (pending) {
  return pendingPublicationState(pending) === 'waitingForResume'
}

function clearPendingPublicationDeadlines (pending) {
  pending.nextRetryAt = 0
  pending.onlineRetryAt = 0
  pending.nextCheckAt = 0
}

function setPendingUnconfirmed (pending, now, attempt, retryAt = 0) {
  pending.publicationState = 'unconfirmed'
  delete pending.waitingForResume
  delete pending.publishedAt
  pending.relayAckCount = 0
  clearPendingPublicationDeadlines(pending)
  const nextRetryAt = Math.max(now + askPublicationRetryDelay(attempt), retryAt)
  pending.nextRetryAt = nextRetryAt
  pending.onlineRetryAt = nextRetryAt
}

function setPendingPublished (pending, now, relayAckCount) {
  pending.publicationState = 'published'
  delete pending.waitingForResume
  pending.publishedAt = now
  pending.relayAckCount = Math.max(1, relayAckCount || 1)
  clearPendingPublicationDeadlines(pending)
  pending.nextCheckAt = now + EXCHANGE_CHECK_INTERVAL_MS
}

function setPendingOffline (pending, now, attempt, retryAt = 0) {
  pending.publicationState = 'offline'
  delete pending.waitingForResume
  delete pending.publishedAt
  pending.relayAckCount = 0
  clearPendingPublicationDeadlines(pending)
  const nextRetryAt = Math.max(now + onlineRetryDelay(attempt), retryAt)
  pending.nextRetryAt = nextRetryAt
  pending.onlineRetryAt = nextRetryAt
}

function setPendingWaitingForResume (pending, retryAt = 0) {
  pending.publicationState = 'waitingForResume'
  pending.waitingForResume = true
  delete pending.publishedAt
  pending.relayAckCount = 0
  clearPendingPublicationDeadlines(pending)
  if (retryAt > 0) {
    pending.nextRetryAt = retryAt
    pending.onlineRetryAt = retryAt
  }
}

function advertIsFresh (advert, now) {
  const timestamp = advert?.messageAt || advert?.generatedAt
  return Number.isSafeInteger(timestamp) &&
    timestamp >= now - FRESH_ADVERT_MS &&
    timestamp <= now + SYNC_ANCHOR_MAX_FUTURE_SKEW_MS
}

function appBackfillImportResultUnknown (cause = null) {
  return Object.assign(new Error('APP_BACKFILL_IMPORT_RESULT_UNKNOWN'), {
    code: 'APP_BACKFILL_IMPORT_RESULT_UNKNOWN',
    cause
  })
}

function messengerPausedError (error) {
  const pending = [error]
  const seen = new Set()
  while (pending.length) {
    const current = pending.pop()
    if (!current || typeof current !== 'object' || seen.has(current)) continue
    seen.add(current)
    if (current.code === 'PRIVATE_MESSENGER_PAUSED' ||
        current.code === 'PRIVATE_MESSENGER_CAPACITY_PAUSED' ||
        current.message === 'PRIVATE_MESSENGER_PAUSED' ||
        current.message === 'PRIVATE_MESSENGER_CAPACITY_PAUSED') return true
    for (const key of ['cause', 'reason', 'error']) pending.push(current[key])
    for (const key of ['errors', 'reports', 'relays']) {
      if (Array.isArray(current[key])) pending.push(...current[key])
    }
  }
  return false
}

function isCapacityOnlyPause (status) {
  return status?.paused === true &&
    Array.isArray(status.pauseReasons) &&
    status.pauseReasons.length === 1 &&
    status.pauseReasons[0] === 'capacity'
}

function supportsCapacityPush (messenger, status = messenger?.readStatus?.()) {
  return isCapacityOnlyPause(status) &&
    typeof messenger?.createCapacityEgress === 'function'
}

function pushMayFlush (messenger, status = messenger?.readStatus?.()) {
  return status?.paused !== true || supportsCapacityPush(messenger, status)
}

function trustedPubkeys (context) {
  if (Array.isArray(context.receiverPubkeys)) return context.receiverPubkeys.filter(Boolean)
  return [...(context.trustedByPubkey?.keys?.() || [])]
}

function emitDebug (debug, action, detail = {}) {
  try {
    debug?.({ source: 'nostrdb-sync', action, ...detail })
  } catch {
  }
}

function debugToken (value) {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9:._-]{0,159}$/.test(value)
    ? value
    : undefined
}

export function createNostrDbSyncController ({
  getDb = nostrdb.forAccount,
  storage,
  _setTimeout = globalThis.setTimeout?.bind(globalThis),
  _clearTimeout = globalThis.clearTimeout?.bind(globalThis),
  _nowMs = nowMs,
  _performanceNow = () => performance.now(),
  _random = Math.random,
  _indexedDB = globalThis.indexedDB,
  _createPushQueue = createQueue,
  _relayPool = defaultRelayPool,
  _isOnline = defaultIsOnline,
  _onOnline = defaultOnOnline,
  _pushBackgroundYieldMaxWaitMs = PUSH_BACKGROUND_YIELD_MAX_WAIT_MS,
  _pushBackgroundYieldMaxNormalChunks = PUSH_BACKGROUND_YIELD_MAX_NORMAL_CHUNKS,
  getLaneMode = () => DEFAULT_NOSTRDB_LANE_MODE,
  onError = err => console.warn('nostrdb sync failed', err?.message ?? err)
} = {}) {
  if (typeof getLaneMode !== 'function') throw new Error('INVALID_NOSTRDB_LANE_MODE_GETTER')
  const pushBackgroundYieldMaxWaitMs = Number.isSafeInteger(_pushBackgroundYieldMaxWaitMs) &&
    _pushBackgroundYieldMaxWaitMs > 0
    ? _pushBackgroundYieldMaxWaitMs
    : PUSH_BACKGROUND_YIELD_MAX_WAIT_MS
  const pushBackgroundYieldMaxNormalChunks = Number.isSafeInteger(_pushBackgroundYieldMaxNormalChunks) &&
    _pushBackgroundYieldMaxNormalChunks > 0
    ? _pushBackgroundYieldMaxNormalChunks
    : PUSH_BACKGROUND_YIELD_MAX_NORMAL_CHUNKS
  const subscriptions = new Map()
  const pushQueues = new Map()
  const pushOutboxes = new Map()
  const emptyContextByOwner = new Map()
  const recentSyncEventIds = new Map()
  const publishingAsks = new Set()
  let runtime = {}
  let retryTimer = null
  let exchangeTimer = null
  let exchangeChecking = false
  let exchangeAgain = false
  let exchangeGeneration = 0
  let requestSequence = 0
  let appBackfillProcessTail = Promise.resolve()
  let appBackfillProcessGeneration = 0
  let pendingAppBackfillProcess = null
  let stopOnlinePushWake = null
  let onlinePushWakeActive = false
  let durableState = storage
    ? readState(storage)
    : (readRecords(NOSTRDB_SYNC).find(record => record.key === 'state')?.value || {})
  let stateWriteTail = Promise.resolve()
  const askStats = { emitted: {}, suppressed: {} }
  const exchangeStats = {
    checked: 0,
    present: 0,
    absent: 0,
    unknown: 0,
    asksRepublished: 0,
    advertsRepublished: 0,
    repliesRegenerated: 0,
    deletionAttempts: 0,
    deletionConfirmed: 0,
    pruned: 0
  }
  const pushStats = {
    idleWakeCount: 0,
    idleWakeMs: 0,
    lastIdleWakeAt: null
  }

  function report (err) {
    try { onError?.(err) } catch {}
  }

  function throwIfHandlerAborted (context) {
    context.signal?.throwIfAborted()
  }

  function inboxOwnershipLostError () {
    return Object.assign(new Error('INBOX_DELIVERY_LOST'), {
      code: 'INBOX_DELIVERY_LOST',
      retryWhenAvailable: true
    })
  }

  function backgroundContext (context = runtime) {
    if (!context?.signal && !context?.backgroundMessenger) return context
    return {
      ...context,
      messenger: context.backgroundMessenger || context.messenger,
      signal: undefined
    }
  }

  function laneModeFor (ownerPubkey, peerPubkey, context = runtime) {
    const channelPubkey = ownerChannelPubkey(ownerPubkey, context)
    let mode
    try {
      mode = getLaneMode({ ownerPubkey, channelPubkey })
    } catch (error) {
      report(error)
      return DEFAULT_NOSTRDB_LANE_MODE
    }
    if (mode == null) return DEFAULT_NOSTRDB_LANE_MODE
    if (typeof mode !== 'string' || !NOSTRDB_LANE_MODES.has(mode)) {
      report(Object.assign(new Error('INVALID_NOSTRDB_LANE_MODE'), {
        code: 'INVALID_NOSTRDB_LANE_MODE'
      }))
      return DEFAULT_NOSTRDB_LANE_MODE
    }
    return mode
  }

  function getState () {
    return storage ? readState(storage) : structuredClone(durableState)
  }

  function laneEnabled (mode, lane) {
    return mode === 'both' || mode === lane
  }

  function removeLanePending (state, ownerPubkey, peerPubkey, entry, lane, now) {
    const pending = lane === 'history' ? entry.pending : entry.recent?.pending
    if (!pending) return false
    const exchange = exchangeRecord(state, ownerPubkey, peerPubkey, 'ask', pending.requestId)
    if (exchange) {
      exchange.status = 'deleting-ask'
      exchange.nextCheckAt = now
      exchange.updatedAt = now
    }
    if (lane === 'history') entry.pending = null
    else entry.recent.pending = null
    setLaneCycleReplyIds(entry, lane, [])
    return true
  }

  function absorbRecentBaseIntoHistory (entry) {
    const recent = entry.recent
    if (!isPlainObject(recent) ||
        !isSafeScore(recent.descentScore) ||
        !isSafeScore(recent.coveredCeiling) ||
        !isSafeScore(entry.completedScore) ||
        entry.completedScore < recent.descentScore) return false
    if (recent.coveredCeiling <= entry.completedScore) return false
    entry.completedScore = recent.coveredCeiling
    recent.descentScore = recent.coveredCeiling
    reconcileRecentCoverage(recent)
    return true
  }

  function reconcileEntryLaneMode (state, ownerPubkey, peerPubkey, entry, mode, now) {
    let changed = false
    if (!laneEnabled(mode, 'history')) {
      changed = removeLanePending(state, ownerPubkey, peerPubkey, entry, 'history', now) || changed
    }
    if (!laneEnabled(mode, 'recent')) {
      changed = removeLanePending(state, ownerPubkey, peerPubkey, entry, 'recent', now) || changed
    }
    if (mode === 'history') {
      changed = absorbRecentBaseIntoHistory(entry) || changed
    }
    if (mode === 'both' &&
        entry.pending &&
        isSafeScore(entry.recent?.descentScore) &&
        entry.pending.untilScore > entry.recent.descentScore) {
      changed = removeLanePending(state, ownerPubkey, peerPubkey, entry, 'history', now) || changed
    }
    if (changed) entry.updatedAt = now
    return changed
  }

  function historyTargetScore (entry, targetScore, mode) {
    if (mode !== 'both' || !isSafeScore(entry?.recent?.descentScore)) return targetScore
    return Math.min(targetScore, entry.recent.descentScore)
  }

  function nextRequestId () {
    requestSequence += 1
    return `${_nowMs().toString(36)}:${requestSequence.toString(36)}:${_random().toString(36).slice(2)}`
  }

  function queueStateWrite (state) {
    const snapshot = structuredClone(state)
    const write = stateWriteTail.then(() => replaceRecords(
      NOSTRDB_SYNC,
      [{ key: 'state', value: snapshot }]
    ))
    stateWriteTail = write.catch(report)
    return write
  }

  function notifyRangeChanged (ownerPubkey, priority, context = runtime) {
    if (priority !== 'normal') return
    try {
      context.onRangeChanged?.(ownerPubkey)
    } catch (error) {
      report(error)
    }
  }

  function setState (state, { replaceKeys = [] } = {}) {
    const snapshot = structuredClone(state)
    const merge = current => {
      const next = { ...current, ...snapshot }
      for (const key of replaceKeys) {
        if (snapshot[key] === undefined) delete next[key]
        else next[key] = structuredClone(snapshot[key])
      }
      return next
    }
    if (storage) {
      const current = getState()
      const next = merge(current)
      if (snapshot.pushCursors === undefined && current.pushCursors !== undefined) {
        next.pushCursors = current.pushCursors
      }
      writeState(storage, next)
      return
    }
    const current = getState()
    const next = merge(current)
    if (snapshot.pushCursors === undefined && current.pushCursors !== undefined) {
      next.pushCursors = current.pushCursors
    }
    durableState = structuredClone(next)
    return queueStateWrite(next)
  }

  function channelRelays (channelPubkey, context = runtime) {
    return normalizeRelayList(context.relaysForChannel?.(channelPubkey))
  }

  function updateWireRelays (ownerPubkey, peerPubkey, direction, requestId, eventId, relays, context) {
    throwIfHandlerAborted(context)
    const state = getState()
    const record = exchangeRecord(state, ownerPubkey, peerPubkey, direction, requestId)
    if (!record) return
    let changed = false
    for (const kind of ['ask', 'reply', 'advert']) {
      for (const event of record.events[kind]) {
        if (event.id !== eventId) continue
        const next = normalizeRelayList([...(event.relays || []), ...relays])
        if (next.length === event.relays.length) continue
        event.relays = next
        changed = true
      }
    }
    if (changed) {
      record.updatedAt = _nowMs()
      setState(state)
    }
  }

  async function trackPublication ({
    ownerPubkey,
    peerPubkey,
    direction,
    requestId,
    code,
    channelPubkey,
    result,
    question,
    range,
    lane,
    context = runtime
  }) {
    throwIfHandlerAborted(context)
    ownerPubkey = normalizePubkey(ownerPubkey)
    peerPubkey = normalizePubkey(peerPubkey)
    if (!ownerPubkey || !peerPubkey) throw new Error('SYNC_EXCHANGE_IDENTITY_REQUIRED')
    const reports = Array.isArray(result?.delivery?.reports) ? result.delivery.reports : []
    const fallbackRelays = channelRelays(channelPubkey, context)
    const deletionSeckey = normalizeSecret(result?.delivery?.deletionSeckey)
    const now = _nowMs()
    const relayAckCount = publicationAckCount(result)
    const publicationComplete = publicationSucceeded(result)
    const state = getState()
    const record = exchangeRecord(state, ownerPubkey, peerPubkey, direction, requestId, true)
    record.code = code
    record.channelPubkey = channelPubkey
    record.updatedAt = now
    record.lastPublishedAt = now
    record.notBeforeAt = 0
    const confirmed = direction === 'ask' ? relayAckCount > 0 : publicationComplete
    record.nextCheckAt = confirmed ? now + EXCHANGE_CHECK_INTERVAL_MS : 0
    record.expiresAt = Math.max(
      record.expiresAt || 0,
      now + SYNC_EVENT_EXPIRATION_MS + EXCHANGE_EXPIRY_GRACE_MS
    )
    record.range = range ? structuredClone(range) : record.range
    if (lane) record.lane = lane
    if (question) record.question = structuredClone(question)
    if (direction === 'ask' && range) {
      record.requestPayload = structuredClone(range)
      if (code === NOSTRDB_SYNC_APP_ASK_CODE) record.appId = normalizeAppId(range.appId)
    }
    if (direction === 'advert' && range) {
      record.requestPayload = structuredClone(range)
      if (publicationSucceeded(result)) {
        for (const peer of Object.values(state.exchanges?.[ownerPubkey] || {})) {
          for (const existing of Object.values(peer || {})) {
            if (existing === record || existing.direction !== 'advert' || existing.requestId === requestId) continue
            if (existing.status !== 'deleting-advert') {
              existing.status = 'deleting-advert'
              existing.updatedAt = now
            }
          }
        }
      }
    }
    const incoming = reports
      .map(report => ({
        id: normalizePubkey(report?.outerEventId),
        relays: normalizeRelayList(report?.succeededRelays || fallbackRelays),
        deletionSeckey,
        expiresAt: now + SYNC_EVENT_EXPIRATION_MS
      }))
      .filter(event => event.id)
    record.events[direction] = mergeWireEvents(record.events[direction], incoming)
    if (direction === 'ask') {
      record.status = relayAckCount > 0 ? 'awaiting-reply' : 'unconfirmed'
      if (relayAckCount > 0) record.lastAskPublishedAt = now
    } else if (direction === 'reply') {
      record.status = publicationComplete ? 'reply-published' : 'reply-unconfirmed'
      if (publicationComplete) record.lastReplyPublishedAt = now
    } else {
      record.status = publicationComplete ? 'advert-published' : 'advert-unconfirmed'
      if (publicationComplete) record.lastAdvertPublishedAt = now
    }
    trimOwnerExchanges(state, ownerPubkey)
    trimExchangeOwners(state)
    await setState(state)
    scheduleExchangeMaintenance(context)
    for (let index = 0; index < reports.length; index++) {
      const report = reports[index]
      const eventId = normalizePubkey(report?.outerEventId)
      if (!eventId || !report?.promise?.then) continue
      report.promise
        .then(summary => updateWireRelays(
          ownerPubkey,
          peerPubkey,
          direction,
          requestId,
          eventId,
          summary?.succeededRelays || fallbackRelays,
          context
        ))
        .then(() => scheduleExchangeMaintenance(context))
        .catch(() => {})
    }
    return record
  }

  async function trackInboundAsk ({
    ownerPubkey,
    peerPubkey,
    message,
    code,
    ask,
    context = runtime
  }) {
    throwIfHandlerAborted(context)
    const requestId = ask.requestId
    const now = _nowMs()
    const state = getState()
    const record = exchangeRecord(state, ownerPubkey, peerPubkey, 'reply', requestId, true)
    record.code = code
    record.channelPubkey = message.channelPubkey
    record.question = structuredClone(message.event)
    record.inboundPayload = structuredClone(message.payload)
    record.range = code === NOSTRDB_SYNC_APP_ASK_CODE
      ? { appId: ask.appId, after: ask.after, batchSize: ask.batchSize }
      : { sinceScore: ask.sinceScore, untilScore: ask.untilScore }
    record.updatedAt = now
    record.nextCheckAt = now + EXCHANGE_CHECK_INTERVAL_MS
    const askId = normalizePubkey(message.outer?.id)
    if (askId) {
      const createdAt = Number.isSafeInteger(message.outer?.created_at)
        ? message.outer.created_at * 1000
        : now
      record.events.ask = mergeWireEvents(record.events.ask, [{
        id: askId,
        relays: channelRelays(message.channelPubkey, context),
        expiresAt: createdAt + SYNC_EVENT_EXPIRATION_MS
      }])
      record.expiresAt = Math.max(
        record.expiresAt || 0,
        createdAt + SYNC_EVENT_EXPIRATION_MS + EXCHANGE_EXPIRY_GRACE_MS
      )
    }
    if (!record.expiresAt) record.expiresAt = now + SYNC_EVENT_EXPIRATION_MS + EXCHANGE_EXPIRY_GRACE_MS
    trimOwnerExchanges(state, ownerPubkey)
    trimExchangeOwners(state)
    await setState(state)
    scheduleExchangeMaintenance(context)
    return record
  }

  function pendingAskState (state, ownerPubkey, peerPubkey, lane, appId = '') {
    if (lane === 'app-backfill') {
      const { app, entry } = existingAppBackfillPeerState(state, ownerPubkey, appId, peerPubkey)
      return entry?.pending ? { app, entry, pending: entry.pending, lane, appId } : null
    }
    const entry = state.owners?.[ownerPubkey]?.[peerPubkey]
    const pending = lane === 'recent' ? entry?.recent?.pending : entry?.pending
    return pending ? { entry, pending, lane, appId } : null
  }

  function pendingAskForRecord (state, recordEntry) {
    const record = recordEntry.record
    if (record.direction !== 'ask') return null
    const ownerPubkey = recordEntry.ownerPubkey || record.ownerPubkey
    const peerPubkey = recordEntry.peerPubkey || record.peerPubkey
    const appId = normalizeAppId(
      record.appId ||
      record.requestPayload?.appId ||
      record.range?.appId
    )
    const candidates = record.code === NOSTRDB_SYNC_APP_ASK_CODE
      ? [['app-backfill', appId]]
      : [
          ['history', ''],
          ['recent', '']
        ]
    for (const [lane, candidateAppId] of candidates) {
      const pendingState = pendingAskState(
        state,
        ownerPubkey,
        peerPubkey,
        lane,
        candidateAppId
      )
      if (pendingState?.pending?.requestId === record.requestId) return pendingState
    }
    return null
  }

  function pendingRecordIgnoredForExchangeCheck (pending) {
    if (!pending) return false
    const state = pendingPublicationState(pending)
    return state === 'waitingForResume' || state === 'unconfirmed' || state === 'offline'
  }

  function exchangeEntryNeedsPresenceCheck (state, entry) {
    if (entry.record.direction !== 'ask' || entry.record.status === 'deleting-ask') return true
    return !pendingRecordIgnoredForExchangeCheck(pendingAskForRecord(state, entry)?.pending)
  }

  function exchangeDeadline (state) {
    let next = Infinity
    for (const entry of allExchangeRecords(state)) {
      if (entry.record.status === 'done') continue
      if (!exchangeEntryNeedsPresenceCheck(state, entry)) continue
      next = Math.min(next, entry.record.nextCheckAt || Infinity)
    }
    return next
  }

  function hasPendingExchangeWork (state) {
    if (allExchangeRecords(state).length) return true
    for (const peers of Object.values(state.owners || {})) {
      for (const entry of Object.values(peers || {})) {
        if (entry?.pending || entry?.recent?.pending) return true
      }
    }
    for (const apps of Object.values(state.appBackfills || {})) {
      for (const app of Object.values(apps || {})) {
        for (const entry of Object.values(app?.peers || {})) if (entry?.pending) return true
      }
    }
    return false
  }

  function syncPendingCheckDeadline (state, record, nextCheckAt) {
    if (record.direction !== 'ask') return
    const pendingState = pendingAskForRecord(state, { record })
    if (!pendingState) return
    const pending = pendingState.pending
    if (pendingPublicationState(pending) !== 'published') {
      pending.nextCheckAt = 0
      return
    }
    pending.nextCheckAt = nextCheckAt
  }

  function migratePendingState (pending, record, now) {
    if (!pending?.requestId) return false
    let changed = false
    if (!ASK_PUBLICATION_STATES.has(pending.publicationState)) {
      const askedEnvelope = (record?.events?.ask || []).some(event => normalizePubkey(event?.id))
      let inferred = 'unconfirmed'
      if (pending.waitingForResume || record?.status === 'paused') inferred = 'waitingForResume'
      else if (record?.status === 'awaiting-reply' && askedEnvelope) inferred = 'published'
      const attempt = pending.attempt || 0
      if (inferred === 'waitingForResume') {
        const externalRetryAt = Number.isSafeInteger(pending.nextRetryAt) &&
          pending.nextRetryAt > now
          ? pending.nextRetryAt
          : 0
        setPendingWaitingForResume(pending, externalRetryAt)
      } else if (inferred === 'published') {
        setPendingPublished(
          pending,
          record.lastAskPublishedAt || record.lastPublishedAt || pending.sentAt || now,
          Math.max(
            1,
            Number.isSafeInteger(pending.relayAckCount)
              ? pending.relayAckCount
              : (record.events?.ask || []).length
          )
        )
      } else {
        setPendingUnconfirmed(pending, now, attempt)
      }
      changed = true
    }

    const state = pendingPublicationState(pending)
    if (state === 'published') {
      const publishedAt = pending.publishedAt || pending.sentAt || now
      const nextCheckAt = record?.nextCheckAt || publishedAt + EXCHANGE_CHECK_INTERVAL_MS
      if (pending.publishedAt !== publishedAt) {
        pending.publishedAt = publishedAt
        changed = true
      }
      if (pending.nextCheckAt !== nextCheckAt) {
        pending.nextCheckAt = nextCheckAt
        changed = true
      }
      if (record && record.nextCheckAt !== nextCheckAt) {
        record.nextCheckAt = nextCheckAt
        changed = true
      }
      if (record && record.status !== 'awaiting-reply') {
        record.status = 'awaiting-reply'
        changed = true
      }
    } else if (record) {
      const status = state === 'waitingForResume'
        ? 'paused'
        : state
      if (record.status !== status) {
        record.status = status
        changed = true
      }
      if (record.nextCheckAt !== 0) {
        record.nextCheckAt = 0
        changed = true
      }
    }
    return changed
  }

  async function migratePendingExchanges (context = runtime) {
    const state = getState()
    const now = _nowMs()
    let changed = false
    for (const [ownerPubkey, peers] of Object.entries(state.owners || {})) {
      for (const [peerPubkey, entry] of Object.entries(peers || {})) {
        for (const [lane, pending] of [['history', entry?.pending], ['recent', entry?.recent?.pending]]) {
          if (!pending?.requestId) continue
          const record = exchangeRecord(state, ownerPubkey, peerPubkey, 'ask', pending.requestId, true)
          const sentAt = pending.sentAt || now
          if (!record.code || !record.requestPayload) {
            record.code = NOSTRDB_SYNC_ASK_CODE
            record.channelPubkey = ownerChannelPubkey(ownerPubkey, context)
            record.lane = lane
            record.requestPayload = {
              requestId: pending.requestId,
              sinceScore: pending.sinceScore,
              untilScore: pending.untilScore,
              excludeIds: Array.isArray(pending.excludeIds) ? pending.excludeIds : [],
              limit: pending.limit || REQUEST_LIMIT
            }
            record.lastPublishedAt ||= sentAt
            record.notBeforeAt ||= Math.max(pending.nextRetryAt || 0, pending.onlineRetryAt || 0)
            record.expiresAt ||= sentAt + SYNC_EVENT_EXPIRATION_MS + EXCHANGE_EXPIRY_GRACE_MS
            changed = true
          }
          changed = migratePendingState(pending, record, now) || changed
        }
      }
    }
    for (const [ownerPubkey, apps] of Object.entries(state.appBackfills || {})) {
      for (const app of Object.values(apps || {})) {
        for (const [peerPubkey, entry] of Object.entries(app?.peers || {})) {
          const pending = entry?.pending
          if (!pending?.requestId) continue
          const record = exchangeRecord(state, ownerPubkey, peerPubkey, 'ask', pending.requestId, true)
          const sentAt = pending.sentAt || now
          if (!record.code || !record.requestPayload) {
            record.code = NOSTRDB_SYNC_APP_ASK_CODE
            record.channelPubkey = ownerChannelPubkey(ownerPubkey, context)
            record.lane = 'app-backfill'
            record.appId = pending.appId
            record.requestPayload = {
              requestId: pending.requestId,
              appId: pending.appId,
              after: pending.after || '',
              batchSize: pending.batchSize || REQUEST_LIMIT
            }
            record.lastPublishedAt ||= sentAt
            record.notBeforeAt ||= Math.max(pending.nextRetryAt || 0, pending.onlineRetryAt || 0)
            record.expiresAt ||= sentAt + SYNC_EVENT_EXPIRATION_MS + EXCHANGE_EXPIRY_GRACE_MS
            changed = true
          }
          changed = migratePendingState(pending, record, now) || changed
        }
      }
    }
    if (changed) {
      await setState(state)
      scheduleRetrySweep(context)
    }
    return changed
  }

  function scheduleExchangeMaintenance (context = runtime, { immediate = false } = {}) {
    context = backgroundContext(context)
    if (exchangeTimer) _clearTimeout?.(exchangeTimer)
    exchangeTimer = null
    const state = getState()
    if (!hasPendingExchangeWork(state)) return
    const next = immediate ? _nowMs() : exchangeDeadline(state)
    if (!Number.isFinite(next)) return
    const generation = exchangeGeneration
    exchangeTimer = _setTimeout(() => {
      exchangeTimer = null
      runExchangeMaintenance(context, generation).catch(report)
    }, Math.max(0, next - _nowMs()))
    exchangeTimer?.unref?.()
  }

  function stopExchangeMaintenance () {
    exchangeGeneration += 1
    if (exchangeTimer) _clearTimeout?.(exchangeTimer)
    exchangeTimer = null
    exchangeChecking = false
    exchangeAgain = false
  }

  function wireStatus (record, kind, presence) {
    const events = record.events?.[kind] || []
    if (!events.length) return { allPresent: false, anyPresent: false, allAbsent: true, unknown: false }
    let allPresent = true
    let anyPresent = false
    let allAbsent = true
    let unknown = false
    for (const event of events) {
      const status = presence.get(event.id)
      if (!status || status.unknown) unknown = true
      if (status?.present) {
        anyPresent = true
        allAbsent = false
      } else {
        allPresent = false
      }
      if (!status?.absent) allAbsent = false
    }
    return { allPresent, anyPresent, allAbsent, unknown }
  }

  async function pruneExchangeRecord (ownerPubkey, peerPubkey, key) {
    const state = getState()
    const entries = state.exchanges?.[ownerPubkey]?.[peerPubkey]
    if (!isPlainObject(entries) || !Object.hasOwn(entries, key)) return false
    const record = entries[key]
    if (record.direction === 'ask') {
      const peer = state.owners?.[ownerPubkey]?.[peerPubkey]
      if (isPlainObject(peer)) {
        if (peer.pending?.requestId === record.requestId) peer.pending = null
        if (peer.recent?.pending?.requestId === record.requestId) peer.recent.pending = null
        peer.updatedAt = _nowMs()
      }
      const appId = normalizeAppId(
        record.appId ||
        record.requestPayload?.appId ||
        record.range?.appId
      )
      const appPeer = state.appBackfills?.[ownerPubkey]?.[appStateKey(appId)]?.peers?.[peerPubkey]
      if (appPeer?.pending?.requestId === record.requestId) appPeer.pending = null
    }
    delete entries[key]
    if (!Object.keys(entries).length) delete state.exchanges[ownerPubkey][peerPubkey]
    if (isPlainObject(state.exchanges?.[ownerPubkey]) && !Object.keys(state.exchanges[ownerPubkey]).length) {
      delete state.exchanges[ownerPubkey]
    }
    if (isPlainObject(state.exchanges) && !Object.keys(state.exchanges).length) delete state.exchanges
    await setState(state, { replaceKeys: ['exchanges'] })
    exchangeStats.pruned++
    return true
  }

  async function deleteWireEvents (entry, kind, context, presence) {
    const events = (entry.record.events?.[kind] || []).filter(event => normalizePubkey(event.id))
    if (!events.length) return
    const groups = new Map()
    for (const event of events) {
      const presentRelays = presence.get(event.id)?.relays || []
      const relays = normalizeRelayList(event.relays.filter(relay => presentRelays.includes(normalizeRelayUrl(relay))))
      const secret = normalizeSecret(event.deletionSeckey)
      if (!relays.length) continue
      const key = `${secret}\n${relays.slice().sort().join('\n')}`
      const group = groups.get(key) || { secret, relays, ids: [] }
      group.ids.push(event.id)
      groups.set(key, group)
    }
    const channelSigner = context.channelSignerFor?.(entry.record.channelPubkey)
    for (const group of groups.values()) {
      for (let offset = 0; offset < group.ids.length; offset += EXCHANGE_DELETE_BATCH_SIZE) {
        const ids = [...new Set(group.ids.slice(offset, offset + EXCHANGE_DELETE_BATCH_SIZE))]
        if (!ids.length) continue
        const tags = [['k', String(PRIVATE_BROADCAST_KIND)], ...ids.map(id => ['e', id])]
        if (group.secret) {
          const keypair = keypairFromSeckey(group.secret)
          const deletion = finalizeEvent({
            kind: 5,
            created_at: Math.floor(_nowMs() / 1000),
            tags,
            content: ''
          }, keypair.secretKey)
          const result = await _relayPool.sendEvent(deletion, group.relays, {
            rateLimitRetries: 0
          })
          await result.promise?.catch?.(() => {})
          exchangeStats.deletionAttempts++
        }
        if (channelSigner) {
          const deletion = await channelSigner.signEvent({
            kind: 5,
            created_at: Math.floor(_nowMs() / 1000),
            tags,
            content: ''
          })
          const result = await _relayPool.sendEvent(deletion, group.relays, {
            rateLimitRetries: 0
          })
          await result.promise?.catch?.(() => {})
          exchangeStats.deletionAttempts++
        }
      }
    }
    const state = getState()
    const current = exchangeRecord(
      state,
      entry.ownerPubkey,
      entry.peerPubkey,
      entry.record.direction,
      entry.record.requestId
    )
    if (current) {
      current.lastDeleteAt = _nowMs()
      current.updatedAt = _nowMs()
      await setState(state)
    }
  }

  async function republishTrackedAsk (entry, context) {
    const record = entry.record
    if ((record.notBeforeAt || 0) > _nowMs()) return false
    if (!record.requestPayload || !record.channelPubkey || !record.peerPubkey) return false
    const state = getState()
    const pendingState = pendingAskForRecord(state, entry)
    if (pendingState &&
        pendingState.lane !== 'app-backfill' &&
        !laneEnabled(laneModeFor(entry.ownerPubkey, entry.peerPubkey, context), pendingState.lane)) {
      return false
    }
    if (pendingState) {
      const published = await publishPendingAsk({
        ownerPubkey: entry.ownerPubkey,
        peerPubkey: entry.peerPubkey,
        lane: pendingState.lane,
        appId: pendingState.appId,
        requestId: record.requestId,
        context,
        reason: 'presence-missing',
        incrementAttempt: true
      })
      if (!published) return false
      exchangeStats.asksRepublished++
      emitDebug(context.debug, 'ask-republished', {
        code: record.code,
        ownerPubkey: entry.ownerPubkey,
        receiverPubkey: entry.peerPubkey,
        requestId: record.requestId
      })
      return true
    }

    const result = await context.messenger.ask({
      channelPubkey: record.channelPubkey,
      receiverPubkey: record.peerPubkey,
      code: record.code,
      payload: record.requestPayload,
      idempotencyKey: coalescingDigest(['nostrdb-ask', record.code, record.requestId]),
      useBulkPacing: true,
      seedable: false
    })
    if (!publicationHasAck(result)) throw new Error('SYNC_PUBLICATION_FAILED')
    await trackPublication({
      ownerPubkey: entry.ownerPubkey,
      peerPubkey: entry.peerPubkey,
      direction: 'ask',
      requestId: record.requestId,
      code: record.code,
      channelPubkey: record.channelPubkey,
      result,
      range: record.requestPayload,
      context
    })
    exchangeStats.asksRepublished++
    emitDebug(context.debug, 'ask-republished', {
      code: record.code,
      ownerPubkey: entry.ownerPubkey,
      receiverPubkey: entry.peerPubkey,
      requestId: record.requestId
    })
    return true
  }

  async function republishTrackedAdvert (entry, context) {
    const record = entry.record
    if (!record.requestPayload || !record.channelPubkey || !record.peerPubkey) return false
    const result = await context.messenger.yell({
      channelPubkey: record.channelPubkey,
      receiverPubkeys: [record.peerPubkey],
      code: NOSTRDB_SYNC_ADVERTISE_CODE,
      payload: record.requestPayload,
      idempotencyKey: coalescingDigest(['nostrdb-advertise', record.requestId]),
      useBulkPacing: true,
      seedable: false
    })
    if (!publicationSucceeded(result)) throw new Error('SYNC_PUBLICATION_FAILED')
    await trackPublication({
      ownerPubkey: entry.ownerPubkey,
      peerPubkey: entry.peerPubkey,
      direction: 'advert',
      requestId: record.requestId,
      code: NOSTRDB_SYNC_ADVERTISE_CODE,
      channelPubkey: record.channelPubkey,
      result,
      range: record.requestPayload,
      context
    })
    exchangeStats.advertsRepublished++
    emitDebug(context.debug, 'advert-republished', {
      ownerPubkey: entry.ownerPubkey,
      receiverPubkey: entry.peerPubkey,
      requestId: record.requestId
    })
    return true
  }

  async function regenerateTrackedReply (entry, context) {
    const record = entry.record
    if (!record.question || !record.inboundPayload) return false
    const message = {
      channelPubkey: record.channelPubkey,
      event: record.question,
      payload: record.inboundPayload
    }
    if (record.code === NOSTRDB_SYNC_APP_REPLY_CODE) {
      await handleAppAsk(entry.ownerPubkey, message, context, { tracking: false })
    } else {
      await handleAsk(entry.ownerPubkey, message, context, { tracking: false })
    }
    exchangeStats.repliesRegenerated++
    emitDebug(context.debug, 'reply-regenerated', {
      code: record.code,
      ownerPubkey: entry.ownerPubkey,
      receiverPubkey: entry.peerPubkey,
      requestId: record.requestId
    })
    return true
  }

  function isDeletingWireKind (record, kind) {
    return (record.status === 'deleting-ask' && kind === 'ask') ||
      (record.status === 'deleting-reply' && kind === 'reply') ||
      (record.status === 'deleting-advert' && kind === 'advert')
  }

  function exchangePresenceRelays (record, kind, event, context = runtime) {
    const storedRelays = normalizeRelayList(event.relays)
    if (!storedRelays.length) return []
    if (isDeletingWireKind(record, kind)) return storedRelays
    const activeChannelRelays = channelRelays(record.channelPubkey, context)
    if (!activeChannelRelays.length) return storedRelays
    const allowed = new Set(activeChannelRelays)
    return storedRelays.filter(relay => allowed.has(relay))
  }

  async function queryExchangePresence (state, exchanges = allExchangeRecords(state), context = runtime) {
    const groups = new Map()
    const presence = new Map()
    for (const entry of exchanges) {
      for (const kind of ['ask', 'reply', 'advert']) {
        for (const event of entry.record.events[kind] || []) {
          const id = normalizePubkey(event.id)
          const storedRelays = normalizeRelayList(event.relays)
          if (!id || !storedRelays.length) continue
          const relays = exchangePresenceRelays(entry.record, kind, event, context)
          if (!relays.length) {
            if (!presence.has(id)) {
              presence.set(id, { present: false, absent: true, unknown: false, relays: [] })
            }
            continue
          }
          const key = relays.slice().sort().join('\n')
          const group = groups.get(key) || { relays, ids: new Set() }
          group.ids.add(id)
          groups.set(key, group)
        }
      }
    }
    for (const group of groups.values()) {
      const ids = [...group.ids]
      for (let offset = 0; offset < ids.length; offset += EXCHANGE_PRESENCE_BATCH_SIZE) {
        const batch = ids.slice(offset, offset + EXCHANGE_PRESENCE_BATCH_SIZE)
        let response
        try {
          response = await _relayPool.getEvents({ kinds: [PRIVATE_BROADCAST_KIND], ids: batch }, group.relays, {
            deduplicateAcrossRelays: false,
            rateLimitRetries: 0,
            timeout: EXCHANGE_PRESENCE_TIMEOUT_MS,
            timeoutAfterFirstEose: null
          })
        } catch {
          response = { result: [], relays: group.relays.map(relay => ({ relay, status: 'error' })) }
        }
        const presentRelays = new Map()
        for (const item of response?.result || []) {
          const id = normalizePubkey(item?.event?.id)
          if (!id) continue
          const set = presentRelays.get(id) || new Set()
          if (item.relay) set.add(normalizeRelayUrl(item.relay))
          presentRelays.set(id, set)
        }
        const complete = (response?.relays || []).length === group.relays.length &&
          response.relays.every(relay => ['eose', 'satisfied'].includes(relay.status))
        for (const id of batch) {
          const current = presence.get(id) || { present: false, absent: false, unknown: false, relays: [] }
          const relays = presentRelays.get(id)
          if (relays?.size) {
            current.present = true
            current.absent = false
            current.relays = [...new Set([...current.relays, ...relays])]
          } else if (complete && !current.present && !current.unknown) {
            current.absent = true
          } else if (!complete && !current.present) {
            current.unknown = true
            current.absent = false
          }
          presence.set(id, current)
        }
      }
    }
    return presence
  }

  async function deferExchangeChecks () {
    const state = getState()
    const nextCheckAt = _nowMs() + EXCHANGE_CHECK_INTERVAL_MS
    for (const entry of allExchangeRecords(state)) {
      if (!exchangeEntryNeedsPresenceCheck(state, entry)) continue
      entry.record.nextCheckAt = Math.max(nextCheckAt, entry.record.notBeforeAt || 0)
      entry.record.updatedAt = _nowMs()
      syncPendingCheckDeadline(state, entry.record, entry.record.nextCheckAt)
    }
    await setState(state)
  }

  function shouldPreemptIdleDescentForGapHead (peerEntry, pending, record, now) {
    if (!peerEntry?.recent || !pending || pending.phase !== 'descent') return false
    if (pendingPublicationState(pending) !== 'published') return false
    if (recentPhase(peerEntry.recent) !== 'gap-head') return false
    const lastActivityAt = Math.max(
      pending.lastReplyAt || 0,
      record?.lastAskPublishedAt || 0,
      pending.publishedAt || 0,
      pending.sentAt || 0
    )
    return lastActivityAt > 0 && now - lastActivityAt >= DESCENT_PREEMPT_IDLE_MS
  }

  function isPublishedAskStale (peerEntry, pending, record, now, lane = '') {
    if (!peerEntry || !pending || pendingPublicationState(pending) !== 'published') return false
    if (lane === 'recent' && shouldPreemptIdleDescentForGapHead(peerEntry, pending, record, now)) {
      return true
    }
    const lastSentAt = Math.max(
      record?.lastAskPublishedAt || 0,
      pending.publishedAt || 0,
      pending.sentAt || 0
    )
    const lastProgressAt = Math.max(lastSentAt, pending.lastReplyAt || 0)
    if (!lastProgressAt || now - lastProgressAt < ASK_STALE_RETRY_MS) return false
    const hasPartialReply = Array.isArray(pending.replyIndexes) && pending.replyIndexes.length > 0
    const peerProvenOnlineAfterAsk = Number.isSafeInteger(peerEntry.advertReceivedAt) &&
      peerEntry.advertReceivedAt > lastSentAt
    return hasPartialReply || peerProvenOnlineAfterAsk
  }

  async function reissueStaleAsk (entry, lane, context) {
    const state = getState()
    const peerEntry = state.owners?.[entry.ownerPubkey]?.[entry.peerPubkey]
    if (!peerEntry) return false
    const pending = lane === 'history' ? peerEntry.pending : peerEntry.recent?.pending
    const record = exchangeRecord(
      state,
      entry.ownerPubkey,
      entry.peerPubkey,
      'ask',
      entry.record.requestId
    )
    const now = _nowMs()
    if (!pending || pending.requestId !== entry.record.requestId ||
        !isPublishedAskStale(peerEntry, pending, record, now, lane)) {
      return false
    }
    const mode = laneModeFor(entry.ownerPubkey, entry.peerPubkey, context)
    if (!laneEnabled(mode, lane)) return false
    removeLanePending(state, entry.ownerPubkey, entry.peerPubkey, peerEntry, lane, now)
    peerEntry.updatedAt = now
    await setState(state)
    emitDebug(context.debug, 'ask-stale-reissued', {
      ownerPubkey: entry.ownerPubkey,
      receiverPubkey: entry.peerPubkey,
      requestId: entry.record.requestId,
      lane
    })
    scheduleExchangeMaintenance(context, { immediate: true })
    if (lane === 'recent') {
      await maybeAskRecent(entry.ownerPubkey, entry.peerPubkey, context, { reason: 'stale-ask' })
    } else {
      await maybeAsk(entry.ownerPubkey, entry.peerPubkey, context, { onlineHint: true, reason: 'stale-ask' })
    }
    return true
  }

  async function runExchangeMaintenance (context = runtime, generation = exchangeGeneration) {
    if (generation !== exchangeGeneration) return null
    if (exchangeChecking) {
      exchangeAgain = true
      return null
    }
    exchangeChecking = true
    const actions = []
    try {
      await migratePendingExchanges(context)
      let state = getState()
      const now = _nowMs()
      for (const entry of allExchangeRecords(state)) {
        if (entry.record.expiresAt && entry.record.expiresAt <= now) {
          await pruneExchangeRecord(entry.ownerPubkey, entry.peerPubkey, entry.key)
        }
      }
      state = getState()
      let online = false
      try {
        online = await _isOnline()
      } catch {
        online = false
      }
      if (runtime.messenger?.readStatus?.().paused === true || !online) {
        await deferExchangeChecks()
        return null
      }
      const exchanges = allExchangeRecords(state)
        .filter(entry => exchangeEntryNeedsPresenceCheck(state, entry))
      const presence = await queryExchangePresence(state, exchanges, context)
      if (generation !== exchangeGeneration) return null
      for (const entry of exchanges) {
        const record = entry.record
        const asks = wireStatus(record, 'ask', presence)
        const replies = wireStatus(record, 'reply', presence)
        const adverts = wireStatus(record, 'advert', presence)
        const askLastSent = record.lastAskPublishedAt || record.lastPublishedAt || 0
        const replyLastSent = record.lastReplyPublishedAt || record.lastPublishedAt || 0
        const advertLastSent = record.lastAdvertPublishedAt || record.lastPublishedAt || 0
        const primaryStatus = record.direction === 'advert' ? adverts : asks
        exchangeStats.checked++
        if (primaryStatus.anyPresent) exchangeStats.present++
        else if (primaryStatus.allAbsent) exchangeStats.absent++
        else exchangeStats.unknown++

        if (record.direction === 'advert') {
          if (record.status === 'deleting-advert') {
            if (adverts.allAbsent) {
              exchangeStats.deletionConfirmed++
              actions.push({ type: 'prune', entry })
            } else {
              actions.push({ type: 'delete', entry, kind: 'advert', context, presence })
            }
          } else if ((adverts.allAbsent || !record.events.advert.length) &&
              now - advertLastSent >= EXCHANGE_MIN_RESEND_MS) {
            actions.push({ type: 'advert', entry, context })
          }
          continue
        }

        if (record.direction === 'ask') {
          const pendingState = pendingAskForRecord(state, entry)
          const publicationState = pendingState
            ? pendingPublicationState(pendingState.pending)
            : ''
          if (record.status === 'deleting-ask') {
            if (asks.allAbsent) {
              exchangeStats.deletionConfirmed++
              actions.push({ type: 'prune', entry })
            } else {
              actions.push({ type: 'delete', entry, kind: 'ask', context, presence })
            }
          } else if (publicationState && publicationState !== 'published') {
            continue
          } else if (record.status === 'paused' ||
              ((asks.allAbsent || !record.events.ask.length) && now - askLastSent >= EXCHANGE_MIN_RESEND_MS)) {
            actions.push({ type: 'ask', entry, context })
          } else if (pendingState &&
              pendingState.lane !== 'app-backfill' &&
              isPublishedAskStale(pendingState.entry, pendingState.pending, record, now, pendingState.lane)) {
            actions.push({ type: 'reissue-stale-ask', entry, lane: pendingState.lane, context })
          }
          continue
        }

        if (record.status === 'deleting-reply') {
          if (asks.allAbsent && replies.allAbsent) {
            exchangeStats.deletionConfirmed++
            actions.push({ type: 'prune', entry })
          } else {
            actions.push({ type: 'delete', entry, kind: 'reply', context, presence })
          }
          continue
        }
        if (asks.allAbsent) {
          record.status = 'deleting-reply'
          actions.push({ type: 'delete', entry, kind: 'reply', context, presence })
          continue
        }
        if (!asks.unknown && (asks.anyPresent || asks.allPresent) &&
            !replies.unknown && !replies.allPresent && now - replyLastSent >= EXCHANGE_MIN_RESEND_MS) {
          actions.push({ type: 'reply', entry, context })
        }
      }
      for (const entry of exchanges) {
        entry.record.nextCheckAt = Math.max(
          now + EXCHANGE_CHECK_INTERVAL_MS,
          entry.record.notBeforeAt || 0
        )
        entry.record.updatedAt = now
        syncPendingCheckDeadline(state, entry.record, entry.record.nextCheckAt)
      }
      await setState(state)
      for (const action of actions) {
        if (generation !== exchangeGeneration) return null
        try {
          if (action.type === 'prune') {
            await pruneExchangeRecord(action.entry.ownerPubkey, action.entry.peerPubkey, action.entry.key)
          } else if (action.type === 'delete') {
            await deleteWireEvents(action.entry, action.kind, action.context, action.presence)
          } else if (action.type === 'ask') {
            await republishTrackedAsk(action.entry, action.context)
          } else if (action.type === 'reissue-stale-ask') {
            await reissueStaleAsk(action.entry, action.lane, action.context)
          } else if (action.type === 'advert') {
            await republishTrackedAdvert(action.entry, action.context)
          } else if (action.type === 'reply') {
            await regenerateTrackedReply(action.entry, action.context)
          }
        } catch (error) {
          report(error)
        }
      }
      return { actions: actions.length, checked: exchangeStats.checked }
    } catch (error) {
      report(error)
      return null
    } finally {
      exchangeChecking = false
      if (generation === exchangeGeneration) {
        scheduleExchangeMaintenance(context, { immediate: exchangeAgain })
        exchangeAgain = false
      }
    }
  }

  function pushCursorForOwner (ownerPubkey) {
    const value = getState().pushCursors?.[ownerPubkey]
    return isSafeScore(value) ? value : null
  }

  function updatePushCursor (ownerPubkey, score) {
    if (!normalizePubkey(ownerPubkey) || !isSafeScore(score)) return Promise.resolve()
    if (storage) {
      const state = getState()
      const current = isSafeScore(state.pushCursors?.[ownerPubkey])
        ? state.pushCursors[ownerPubkey]
        : null
      if (current != null && current >= score) return Promise.resolve()
      state.pushCursors = isPlainObject(state.pushCursors) ? state.pushCursors : {}
      state.pushCursors[ownerPubkey] = score
      writeState(storage, state)
      return Promise.resolve()
    }
    const state = getState()
    const current = isSafeScore(state.pushCursors?.[ownerPubkey])
      ? state.pushCursors[ownerPubkey]
      : null
    if (current != null && current >= score) return Promise.resolve()
    state.pushCursors = isPlainObject(state.pushCursors) ? state.pushCursors : {}
    state.pushCursors[ownerPubkey] = score
    durableState = structuredClone(state)
    return queueStateWrite(state)
  }

  function clearPushCursor (ownerPubkey) {
    if (storage) {
      const state = getState()
      if (!isPlainObject(state.pushCursors) ||
          !Object.hasOwn(state.pushCursors, ownerPubkey)) return Promise.resolve()
      delete state.pushCursors[ownerPubkey]
      if (!Object.keys(state.pushCursors).length) delete state.pushCursors
      writeState(storage, state)
      return Promise.resolve()
    }
    const state = getState()
    if (!isPlainObject(state.pushCursors) ||
        !Object.hasOwn(state.pushCursors, ownerPubkey)) return Promise.resolve()
    delete state.pushCursors[ownerPubkey]
    if (!Object.keys(state.pushCursors).length) delete state.pushCursors
    durableState = structuredClone(state)
    return queueStateWrite(state)
  }

  function recordAskStat (kind, code, reason) {
    const key = `${code}:${reason}`
    askStats[kind][key] = (askStats[kind][key] || 0) + 1
  }

  function askStatsSnapshot () {
    return {
      emitted: { ...askStats.emitted },
      suppressed: { ...askStats.suppressed }
    }
  }

  function pruneRecentSyncEventIds () {
    const now = _nowMs()
    for (const [id, expiresAt] of recentSyncEventIds) {
      if (expiresAt <= now) recentSyncEventIds.delete(id)
    }
  }

  function markRecentSyncEvent (event) {
    if (!normalizePubkey(event?.id)) return
    pruneRecentSyncEventIds()
    // Prevent echo: a sync-imported event may trigger our DB subscription, but
    // it should not be pushed right back to the peer that just sent it.
    recentSyncEventIds.set(event.id, _nowMs() + RECENT_SYNC_EVENT_TTL_MS)
  }

  function isRecentSyncEvent (event) {
    pruneRecentSyncEventIds()
    return recentSyncEventIds.has(event?.id)
  }

  async function announceRange ({ messenger, ownerPubkey, channelPubkey = '', receiverPubkeys, debug = runtime.debug } = {}) {
    const receivers = [...new Set((receiverPubkeys || []).filter(Boolean))]
    if (!messenger?.yell || !ownerPubkey || !channelPubkey || !receivers.length) return null
    let range
    const generatedAt = _nowMs()
    try {
      range = await dbRange(getDb(ownerPubkey), generatedAt)
    } catch (err) {
      report(err)
      return null
    }

    const payload = {
      generatedAt,
      minScore: range.minScore,
      maxScore: range.maxScore
    }
    emitDebug(debug, 'advertise', {
      channelPubkey,
      ownerPubkey,
      receiverPubkeys: receivers,
      receiverCount: receivers.length,
      minScore: payload.minScore,
      maxScore: payload.maxScore
    })
    const advertRequestId = nextRequestId()
    const result = await messenger.yell({
      channelPubkey,
      receiverPubkeys: receivers,
      code: NOSTRDB_SYNC_ADVERTISE_CODE,
      payload,
      useBulkPacing: true,
      seedable: false
    })
    const reports = Array.isArray(result?.delivery?.reports) ? result.delivery.reports : []
    if (reports.length) {
      for (const receiverPubkey of receivers) {
        const peerPubkey = normalizePubkey(receiverPubkey)
        if (!peerPubkey) continue
        const peerReports = reports.filter(report =>
          !Array.isArray(report.receiverPubkeys) || report.receiverPubkeys.includes(peerPubkey)
        )
        if (!peerReports.length) continue
        try {
          await trackPublication({
            ownerPubkey,
            peerPubkey,
            direction: 'advert',
            requestId: advertRequestId,
            code: NOSTRDB_SYNC_ADVERTISE_CODE,
            channelPubkey,
            result: {
              ...result,
              delivery: {
                ...result.delivery,
                reports: peerReports
              }
            },
            range: payload,
            context: runtime
          })
        } catch (error) {
          report(error)
        }
      }
    }
    return result
  }

  async function localInventoryIds (db, sinceScore, untilScore, limit = INVENTORY_LIMIT) {
    const { results } = await db.query(syncQuery(sinceScore, untilScore, {
      ids_only: true,
      limit
    }))
    return normalizeIdList(results, limit)
  }

  async function buildAskWindow (db, sinceScore, targetScore, windowMs, {
    allowExpanded = false,
    additionalExcludeIds = []
  } = {}) {
    // Windows are over NostrDB sync-anchor scores (`sa`, milliseconds), not
    // Nostr event created_at seconds.
    let size = clampWindow(windowMs)
    while (true) {
      const untilScore = Math.min(targetScore, sinceScore + size - 1)
      const excludeIds = await localInventoryIds(db, sinceScore, untilScore)
      const mergedIds = mergeIdLists(
        DENSE_INVENTORY_QUERY_LIMIT,
        excludeIds,
        additionalExcludeIds
      )
      if (excludeIds.length < INVENTORY_LIMIT && mergedIds.length <= MAX_DENSE_INVENTORY_IDS) {
        return { sinceScore, untilScore, excludeIds: mergedIds, windowMs: size, saturated: false }
      }
      const expand = allowExpanded || size <= MIN_WINDOW_MS
      if (expand) {
        const expandedIds = await localInventoryIds(
          db,
          sinceScore,
          untilScore,
          DENSE_INVENTORY_QUERY_LIMIT
        )
        const denseIds = mergeIdLists(
          DENSE_INVENTORY_QUERY_LIMIT,
          expandedIds,
          additionalExcludeIds
        )
        if (denseIds.length <= MAX_DENSE_INVENTORY_IDS) {
          return { sinceScore, untilScore, excludeIds: denseIds, windowMs: size, saturated: false }
        }
      }
      if (size <= MIN_WINDOW_MS) {
        return {
          sinceScore,
          untilScore,
          excludeIds: [],
          inventoryCount: mergedIds.length,
          windowMs: size,
          saturated: true
        }
      }
      size = Math.max(MIN_WINDOW_MS, Math.floor(size / 2))
    }
  }

  function newDenseRangeBatch (lane) {
    return {
      lane,
      startScore: null,
      endScore: null,
      count: 0
    }
  }

  function addDenseRange (batch, sinceScore, untilScore) {
    batch.startScore = batch.startScore == null
      ? sinceScore
      : Math.min(batch.startScore, sinceScore)
    batch.endScore = batch.endScore == null
      ? untilScore
      : Math.max(batch.endScore, untilScore)
    batch.count++
  }

  function flushDenseRangeDebug (context, batch) {
    if (!batch?.count) return
    emitDebug(context.debug, 'dense-range', {
      lane: batch.lane,
      rangeStart: batch.startScore,
      rangeEnd: batch.endScore,
      rangeCount: batch.count,
      inventoryLimit: MAX_DENSE_INVENTORY_IDS
    })
    batch.startScore = null
    batch.endScore = null
    batch.count = 0
  }

  function scheduleDenseContinuation (ownerPubkey, peerPubkey, lane, context) {
    context = backgroundContext(context)
    const run = () => {
      if (lane === 'history') {
        return maybeAsk(ownerPubkey, peerPubkey, context, {
          reason: 'dense-next',
          denseBatch: newDenseRangeBatch('history')
        })
      }
      return maybeAskRecent(ownerPubkey, peerPubkey, context, {
        reason: 'dense-next',
        denseBatch: newDenseRangeBatch('recent')
      })
    }
    _setTimeout(() => {
      if (runtime.messenger?.readStatus?.().paused === true) return
      Promise.resolve().then(run).catch(report)
    }, 0)?.unref?.()
  }

  function pendingAskPayload (pending, lane, appId = '') {
    if (lane === 'app-backfill') {
      return {
        requestId: pending.requestId,
        appId: pending.appId || appId,
        after: pending.after || '',
        batchSize: pending.batchSize || REQUEST_LIMIT
      }
    }
    return {
      requestId: pending.requestId,
      sinceScore: pending.sinceScore,
      untilScore: pending.untilScore,
      excludeIds: Array.isArray(pending.excludeIds) ? [...pending.excludeIds] : [],
      limit: pending.limit || REQUEST_LIMIT,
      ...(pending.priority ? { priority: pending.priority } : {})
    }
  }

  function pendingAskPublicationKey (ownerPubkey, peerPubkey, pendingState) {
    return JSON.stringify([
      ownerPubkey,
      peerPubkey,
      pendingState.lane,
      pendingState.appId || '',
      pendingState.pending.requestId
    ])
  }

  function savePendingPublicationState (state, pendingState, ownerPubkey, peerPubkey, code) {
    const record = exchangeRecord(state, ownerPubkey, peerPubkey, 'ask', pendingState.pending.requestId, true)
    record.code = code
    record.lane = pendingState.lane
    if (pendingState.lane === 'app-backfill') record.appId = pendingState.appId
    record.updatedAt = _nowMs()
    record.lastPublishedAt ||= pendingState.pending.sentAt || record.updatedAt
    record.expiresAt ||= record.lastPublishedAt + SYNC_EVENT_EXPIRATION_MS + EXCHANGE_EXPIRY_GRACE_MS
    record.requestPayload = pendingAskPayload(
      pendingState.pending,
      pendingState.lane,
      pendingState.appId
    )
    const publicationState = pendingPublicationState(pendingState.pending)
    record.status = publicationState === 'published'
      ? 'awaiting-reply'
      : publicationState === 'waitingForResume'
        ? 'paused'
        : publicationState
    syncPendingCheckDeadline(state, record, pendingState.pending.nextCheckAt || 0)
  }

  async function publishPendingAsk ({
    ownerPubkey,
    peerPubkey,
    lane,
    appId = '',
    requestId,
    context = runtime,
    reason,
    incrementAttempt = true
  }) {
    throwIfHandlerAborted(context)
    if (!context.messenger?.ask) return null
    const channelPubkey = ownerChannelPubkey(ownerPubkey, context)
    if (!isOwnerReady(ownerPubkey, context) || !channelPubkey) return null
    if (lane === 'app-backfill' && !context.trustedByPubkey?.has?.(peerPubkey)) return null

    let state = getState()
    let pendingState = pendingAskState(state, ownerPubkey, peerPubkey, lane, appId)
    if (!pendingState || pendingState.pending.requestId !== requestId) return null
    const now = _nowMs()
    if (pendingPublicationState(pendingState.pending) === 'waitingForResume' &&
        pendingState.pending.nextRetryAt > now) {
      scheduleRetrySweep(context)
      return null
    }
    const publicationKey = pendingAskPublicationKey(ownerPubkey, peerPubkey, pendingState)
    if (publishingAsks.has(publicationKey)) return null
    publishingAsks.add(publicationKey)

    const pending = pendingState.pending
    const attempt = (pending.attempt || 0) + (incrementAttempt ? 1 : 0)
    pending.attempt = attempt
    pending.sentAt = now
    setPendingUnconfirmed(pending, now, attempt)
    pendingState.entry.updatedAt = now
    if (pendingState.app) pendingState.app.updatedAt = now
    const code = lane === 'app-backfill'
      ? NOSTRDB_SYNC_APP_ASK_CODE
      : NOSTRDB_SYNC_ASK_CODE
    savePendingPublicationState(state, pendingState, ownerPubkey, peerPubkey, code)
    try {
      await setState(state)
      const payload = pendingAskPayload(pending, lane, appId)
      throwIfHandlerAborted(context)
      const result = await context.messenger.ask({
        channelPubkey,
        receiverPubkey: peerPubkey,
        code,
        payload,
        idempotencyKey: coalescingDigest([
          lane === 'app-backfill' ? 'nostrdb-app-ask' : 'nostrdb-ask',
          code,
          requestId
        ]),
        useBulkPacing: true,
        seedable: false
      })
      throwIfHandlerAborted(context)
      const relayAckCount = publicationAckCount(result)
      await trackPublication({
        ownerPubkey,
        peerPubkey,
        direction: 'ask',
        requestId,
        code,
        channelPubkey,
        result,
        range: payload,
        lane,
        context
      })

      state = getState()
      pendingState = pendingAskState(state, ownerPubkey, peerPubkey, lane, appId)
      if (pendingState?.pending?.requestId === requestId) {
        const finishedAt = _nowMs()
        if (relayAckCount > 0) {
          setPendingPublished(pendingState.pending, finishedAt, relayAckCount)
        } else {
          setPendingUnconfirmed(
            pendingState.pending,
            finishedAt,
            attempt,
            publicationRetryAt(result, finishedAt)
          )
          report(new Error('SYNC_PUBLICATION_FAILED'))
        }
        pendingState.entry.updatedAt = finishedAt
        if (pendingState.app) pendingState.app.updatedAt = finishedAt
        savePendingPublicationState(state, pendingState, ownerPubkey, peerPubkey, code)
        await setState(state)
      }

      scheduleRetrySweep(context)
      scheduleExchangeMaintenance(context)
      recordAskStat('emitted', code, reason)
      const detail = {
        code,
        ownerPubkey,
        receiverPubkey: peerPubkey,
        requestId,
        reason,
        attempt,
        relayAckCount,
        publicationState: relayAckCount > 0 ? 'published' : 'unconfirmed'
      }
      if (lane === 'app-backfill') {
        Object.assign(detail, {
          appId,
          after: payload.after
        })
        emitDebug(context.debug, 'app-ask', detail)
      } else {
        Object.assign(detail, {
          sinceScore: payload.sinceScore,
          untilScore: payload.untilScore,
          excludeCount: payload.excludeIds.length,
          lane,
          ...(lane === 'recent' ? { recentPhase: pending.phase } : {})
        })
        emitDebug(context.debug, 'ask', detail)
      }
      return payload
    } catch (error) {
      if (context.signal?.aborted) throw error
      state = getState()
      pendingState = pendingAskState(state, ownerPubkey, peerPubkey, lane, appId)
      if (pendingState?.pending?.requestId === requestId) {
        const failedAt = _nowMs()
        if (messengerPausedError(error)) {
          setPendingWaitingForResume(pendingState.pending, publicationRetryAt(error, failedAt))
        } else {
          setPendingOffline(
            pendingState.pending,
            failedAt,
            attempt,
            publicationRetryAt(error, failedAt)
          )
        }
        pendingState.entry.updatedAt = failedAt
        if (pendingState.app) pendingState.app.updatedAt = failedAt
        savePendingPublicationState(state, pendingState, ownerPubkey, peerPubkey, code)
        await setState(state)
      }
      scheduleRetrySweep(context)
      report(error)
      return null
    } finally {
      publishingAsks.delete(publicationKey)
      scheduleRetrySweep(context)
    }
  }

  async function maybeAsk (ownerPubkey, peerPubkey, context = runtime, {
    onlineHint = false,
    force = false,
    resume = false,
    reason = onlineHint ? 'advertise' : 'initial',
    denseBatch = null
  } = {}) {
    throwIfHandlerAborted(context)
    if (!context.messenger?.ask) return null
    const channelPubkey = ownerChannelPubkey(ownerPubkey, context)
    if (!isOwnerReady(ownerPubkey, context) || !channelPubkey) return null
    const mode = laneModeFor(ownerPubkey, peerPubkey, context)
    const state = getState()
    const entry = peerState(state, ownerPubkey, peerPubkey)
    if (!laneEnabled(mode, 'history')) {
      if (removeLanePending(state, ownerPubkey, peerPubkey, entry, 'history', _nowMs())) {
        entry.updatedAt = _nowMs()
        throwIfHandlerAborted(context)
        await setState(state)
        scheduleExchangeMaintenance(context, { immediate: true })
      }
      return null
    }
    const advert = entry.advert
    if (!advert || advert.maxScore == null || advert.minScore == null) return null

    const now = _nowMs()
    const storedCompleted = Number.isSafeInteger(entry.completedScore)
      ? entry.completedScore
      : advert.minScore - 1
    const completedValue = storedCompleted > advert.maxScore
      ? advert.minScore - 1
      : storedCompleted
    if (completedValue !== storedCompleted) {
      entry.completedScore = completedValue
      setLaneCycleReplyIds(entry, 'history', [])
    }
    const advertisedTarget = Math.max(advert.maxScore, now + SYNC_ANCHOR_MAX_FUTURE_SKEW_MS)
    const targetScore = historyTargetScore(entry, advertisedTarget, mode)
    if (entry.pending && entry.pending.untilScore > targetScore) {
      removeLanePending(state, ownerPubkey, peerPubkey, entry, 'history', now)
      entry.updatedAt = now
      throwIfHandlerAborted(context)
      await setState(state)
      scheduleExchangeMaintenance(context, { immediate: true })
    }
    const pendingState = entry.pending ? pendingPublicationState(entry.pending) : ''
    if (pendingState === 'waitingForResume' && !resume) return null
    if (entry.pending && resume && pendingState !== 'waitingForResume') return null
    if (entry.pending && (force || resume)) {
      return publishPendingAsk({
        ownerPubkey,
        peerPubkey,
        lane: 'history',
        requestId: entry.pending.requestId,
        context,
        reason,
        incrementAttempt: true
      })
    }
    if (entry.pending) {
      if (onlineHint) {
        recordAskStat('suppressed', NOSTRDB_SYNC_ASK_CODE, reason)
        const retryAt = entry.pending.nextRetryAt || entry.pending.nextCheckAt || 0
        emitDebug(context.debug, 'ask-suppressed', {
          code: NOSTRDB_SYNC_ASK_CODE,
          ownerPubkey,
          receiverPubkey: peerPubkey,
          requestId: entry.pending.requestId,
          reason,
          attempt: entry.pending.attempt || 0,
          publicationState: pendingState,
          retryAt,
          waitMs: retryAt > now ? retryAt - now : 0
        })
      }
      scheduleExchangeMaintenance(context)
      return null
    }
    const completed = completedValue
    const sinceScore = Math.max(advert.minScore, completed + 1)
    if (sinceScore > targetScore) {
      flushDenseRangeDebug(context, denseBatch)
      entry.pending = null
      setLaneCycleReplyIds(entry, 'history', [])
      entry.updatedAt = now
      setState(state)
      return null
    }

    let askWindow
    try {
      askWindow = await buildAskWindow(getDb(ownerPubkey), sinceScore, targetScore, entry.windowMs, {
        allowExpanded: reason === 'has-more',
        additionalExcludeIds: laneCycleReplyIds(entry, 'history')
      })
      throwIfHandlerAborted(context)
    } catch (err) {
      if (context.signal?.aborted) throw err
      report(err)
      return null
    }
    if (askWindow.saturated) {
      entry.completedScore = Math.max(completedValue, askWindow.untilScore)
      entry.windowMs = askWindow.windowMs
      entry.pending = null
      setLaneCycleReplyIds(entry, 'history', [])
      entry.updatedAt = now
      throwIfHandlerAborted(context)
      await setState(state)
      const batch = denseBatch || newDenseRangeBatch('history')
      addDenseRange(batch, askWindow.sinceScore, askWindow.untilScore)
      if (batch.count >= DENSE_RANGE_BATCH_SIZE) {
        flushDenseRangeDebug(context, batch)
        scheduleDenseContinuation(ownerPubkey, peerPubkey, 'history', context)
        return null
      }
      return maybeAsk(ownerPubkey, peerPubkey, context, {
        reason: 'dense-next',
        denseBatch: batch
      })
    }

    const id = nextRequestId()
    const attempt = 0

    entry.windowMs = askWindow.windowMs
    entry.pending = {
      requestId: id,
      sinceScore: askWindow.sinceScore,
      untilScore: askWindow.untilScore,
      excludeIds: [...askWindow.excludeIds],
      limit: REQUEST_LIMIT,
      priority: 'lower',
      replyCount: 0,
      replyIndexes: [],
      replyIds: [],
      attempt,
      sentAt: now,
      publicationState: 'unconfirmed',
      relayAckCount: 0,
      nextRetryAt: now + ASK_PUBLICATION_RETRY_MIN_MS,
      onlineRetryAt: now + ASK_PUBLICATION_RETRY_MIN_MS,
      nextCheckAt: 0
    }
    entry.updatedAt = now
    throwIfHandlerAborted(context)
    await setState(state)
    const published = await publishPendingAsk({
      ownerPubkey,
      peerPubkey,
      lane: 'history',
      requestId: id,
      context,
      reason,
      incrementAttempt: false
    })
    if (published) flushDenseRangeDebug(context, denseBatch)
    return published
  }

  async function buildRecentAskWindow (db, minScore, targetScore, windowMs, {
    allowExpanded = false,
    additionalExcludeIds = [],
    minSince = minScore
  } = {}) {
    let size = clampWindow(windowMs)
    while (true) {
      const sinceScore = Math.max(minScore, minSince, targetScore - size + 1)
      const excludeIds = await localInventoryIds(db, sinceScore, targetScore)
      const mergedIds = mergeIdLists(
        DENSE_INVENTORY_QUERY_LIMIT,
        excludeIds,
        additionalExcludeIds
      )
      if (excludeIds.length < INVENTORY_LIMIT && mergedIds.length <= MAX_DENSE_INVENTORY_IDS) {
        return {
          sinceScore,
          untilScore: targetScore,
          excludeIds: mergedIds,
          windowMs: size,
          saturated: false
        }
      }
      const expand = allowExpanded || size <= MIN_WINDOW_MS
      if (expand) {
        const expandedIds = await localInventoryIds(
          db,
          sinceScore,
          targetScore,
          DENSE_INVENTORY_QUERY_LIMIT
        )
        const denseIds = mergeIdLists(
          DENSE_INVENTORY_QUERY_LIMIT,
          expandedIds,
          additionalExcludeIds
        )
        if (denseIds.length <= MAX_DENSE_INVENTORY_IDS) {
          return {
            sinceScore,
            untilScore: targetScore,
            excludeIds: denseIds,
            windowMs: size,
            saturated: false
          }
        }
      }
      if (size <= MIN_WINDOW_MS) {
        return {
          sinceScore,
          untilScore: targetScore,
          excludeIds: [],
          inventoryCount: mergedIds.length,
          windowMs: size,
          saturated: true
        }
      }
      size = Math.max(MIN_WINDOW_MS, Math.floor(size / 2))
    }
  }

  async function maybeAskRecent (ownerPubkey, peerPubkey, context = runtime, {
    reason = 'recent',
    denseBatch = null
  } = {}) {
    throwIfHandlerAborted(context)
    if (!context.messenger?.ask) return null
    const channelPubkey = ownerChannelPubkey(ownerPubkey, context)
    if (!isOwnerReady(ownerPubkey, context) || !channelPubkey) return null
    const state = getState()
    const entry = peerState(state, ownerPubkey, peerPubkey)
    const mode = laneModeFor(ownerPubkey, peerPubkey, context)
    if (!laneEnabled(mode, 'recent')) {
      if (removeLanePending(state, ownerPubkey, peerPubkey, entry, 'recent', _nowMs())) {
        entry.updatedAt = _nowMs()
        throwIfHandlerAborted(context)
        await setState(state)
        scheduleExchangeMaintenance(context, { immediate: true })
      }
      return null
    }
    const advert = entry.advert
    if (!advert || advert.maxScore == null || advert.minScore == null) return null
    const now = _nowMs()
    const storedCompleted = Number.isSafeInteger(entry.completedScore)
      ? entry.completedScore
      : advert.minScore - 1
    const completedValue = storedCompleted > advert.maxScore
      ? advert.minScore - 1
      : storedCompleted
    if (completedValue !== storedCompleted) {
      entry.completedScore = completedValue
      setLaneCycleReplyIds(entry, 'recent', [])
    }
    const advertisedTarget = Math.max(advert.maxScore, now + SYNC_ANCHOR_MAX_FUTURE_SKEW_MS)
    const hadRecentState = isPlainObject(entry.recent)
    const recent = normalizeRecentState(entry, advertisedTarget, completedValue)
    entry.recent = recent
    const pending = recent.pending
    if (pending) {
      const coveredThrough = Math.max(
        recent.coveredCeiling,
        recent.gapCeiling || -1,
        recent.headCoverage?.ceiling ?? -1,
        pending.untilScore || -1
      )
      if (advertisedTarget > coveredThrough) {
        recent.gapCeiling = advertisedTarget
        entry.updatedAt = now
        throwIfHandlerAborted(context)
        await setState(state)
      }
      scheduleExchangeMaintenance(context)
      return null
    }
    if (reason === 'advertise' &&
        hadRecentState &&
        advertisedTarget > recent.coveredCeiling &&
        advertisedTarget > (recent.gapCeiling ?? -1)) {
      recent.gapCeiling = advertisedTarget
    }
    const minScore = Math.max(advert.minScore, completedValue + 1)
    if (recent.coveredCeiling < completedValue) recent.coveredCeiling = completedValue
    if (recent.descentScore < minScore - 1) recent.descentScore = minScore - 1
    reconcileRecentCoverage(recent)
    const phase = recentPhase(recent)
    let targetScore
    let askWindow
    if (phase === 'gap-fill') {
      const sinceScore = recent.coveredCeiling + 1
      targetScore = recent.headCoverage.floor - 1
      if (sinceScore > targetScore) {
        reconcileRecentCoverage(recent)
        entry.updatedAt = now
        setState(state)
        return maybeAskRecent(ownerPubkey, peerPubkey, context, {
          reason: 'gap-connected',
          denseBatch
        })
      }
      try {
        askWindow = await buildAskWindow(getDb(ownerPubkey), sinceScore, targetScore, recent.windowMs, {
          allowExpanded: reason === 'has-more',
          additionalExcludeIds: laneCycleReplyIds(entry, 'recent')
        })
        throwIfHandlerAborted(context)
      } catch (error) {
        if (context.signal?.aborted) throw error
        report(error)
        return null
      }
    } else {
      targetScore = phase === 'gap-head' ? recent.gapCeiling : recent.descentScore
      if (!isSafeScore(targetScore) || targetScore < minScore) {
        flushDenseRangeDebug(context, denseBatch)
        recent.descentScore = minScore - 1
        recent.pending = null
        entry.updatedAt = now
        setState(state)
        return null
      }
      let minSince = minScore
      if (phase === 'gap-head') {
        minSince = Math.max(
          minScore,
          recent.coveredCeiling + 1,
          recent.headCoverage ? recent.headCoverage.ceiling + 1 : recent.coveredCeiling + 1
        )
      }
      try {
        askWindow = await buildRecentAskWindow(
          getDb(ownerPubkey),
          minScore,
          targetScore,
          recent.windowMs,
          {
            allowExpanded: reason === 'has-more',
            additionalExcludeIds: laneCycleReplyIds(entry, 'recent'),
            minSince
          }
        )
        throwIfHandlerAborted(context)
      } catch (error) {
        if (context.signal?.aborted) throw error
        report(error)
        return null
      }
    }
    if (askWindow.saturated) {
      const coveredPending = {
        phase,
        sinceScore: askWindow.sinceScore,
        untilScore: askWindow.untilScore
      }
      advanceRecentCoverage(recent, coveredPending)
      recent.windowMs = askWindow.windowMs
      recent.pending = null
      setLaneCycleReplyIds(entry, 'recent', [])
      entry.updatedAt = now
      throwIfHandlerAborted(context)
      await setState(state)
      if (laneModeFor(ownerPubkey, peerPubkey, context) === 'both') {
        await maybeAsk(ownerPubkey, peerPubkey, context, { reason: 'recent-boundary' })
      }
      const batch = denseBatch || newDenseRangeBatch('recent')
      addDenseRange(batch, askWindow.sinceScore, askWindow.untilScore)
      if (batch.count >= DENSE_RANGE_BATCH_SIZE) {
        flushDenseRangeDebug(context, batch)
        scheduleDenseContinuation(ownerPubkey, peerPubkey, 'recent', context)
        return null
      }
      return maybeAskRecent(ownerPubkey, peerPubkey, context, {
        reason: 'dense-next',
        denseBatch: batch
      })
    }
    const id = nextRequestId()
    const attempt = 0
    const cycleReplyIds = laneCycleReplyIds(entry, 'recent')
    entry.recent = {
      ...recent,
      windowMs: askWindow.windowMs,
      ...(cycleReplyIds.length ? { cycleReplyIds } : {}),
      pending: {
        phase,
        requestId: id,
        sinceScore: askWindow.sinceScore,
        untilScore: askWindow.untilScore,
        excludeIds: [...askWindow.excludeIds],
        limit: REQUEST_LIMIT,
        replyCount: 0,
        replyIndexes: [],
        replyIds: [],
        attempt,
        sentAt: now,
        publicationState: 'unconfirmed',
        relayAckCount: 0,
        nextRetryAt: now + ASK_PUBLICATION_RETRY_MIN_MS,
        onlineRetryAt: now + ASK_PUBLICATION_RETRY_MIN_MS,
        nextCheckAt: 0
      }
    }
    entry.updatedAt = now
    throwIfHandlerAborted(context)
    await setState(state)
    const published = await publishPendingAsk({
      ownerPubkey,
      peerPubkey,
      lane: 'recent',
      requestId: id,
      context,
      reason,
      incrementAttempt: false
    })
    if (published) flushDenseRangeDebug(context, denseBatch)
    return published
  }

  async function maybeAskAppBackfill (ownerPubkey, appId, peerPubkey, context = runtime, {
    onlineHint = false,
    resume = false,
    reason = onlineHint ? 'online-hint' : resume ? 'resume' : 'initial'
  } = {}) {
    throwIfHandlerAborted(context)
    if (!context.messenger?.ask) return null
    const channelPubkey = ownerChannelPubkey(ownerPubkey, context)
    if (!isOwnerReady(ownerPubkey, context) || !channelPubkey) return null
    if (!normalizeAppId(appId) || !normalizePubkey(peerPubkey)) return null
    if (context.ownerPubkeys instanceof Set && !context.ownerPubkeys.has(ownerPubkey)) return null
    if (!context.trustedByPubkey?.has?.(peerPubkey)) return null

    const state = getState()
    const appKey = appStateKey(appId)
    const existingApp = state.appBackfills?.[ownerPubkey]?.[appKey]
    if (!isPlainObject(existingApp?.peers) || !Object.hasOwn(existingApp.peers, peerPubkey)) return null
    const app = appBackfillState(state, ownerPubkey, appId)
    const entry = appBackfillPeerState(state, ownerPubkey, appId, peerPubkey)
    if (appBackfillIsSettled(entry)) return null

    const now = _nowMs()
    const pendingState = entry.pending ? pendingPublicationState(entry.pending) : ''
    if (pendingState === 'waitingForResume' && !resume) return null
    if (entry.pending && resume && pendingState !== 'waitingForResume') return null
    if (entry.pending && resume) {
      return publishPendingAsk({
        ownerPubkey,
        peerPubkey,
        lane: 'app-backfill',
        appId,
        requestId: entry.pending.requestId,
        context,
        reason,
        incrementAttempt: true
      })
    }
    if (entry.pending) {
      if (onlineHint) {
        recordAskStat('suppressed', NOSTRDB_SYNC_APP_ASK_CODE, reason)
        const retryAt = entry.pending.nextRetryAt || entry.pending.nextCheckAt || 0
        emitDebug(context.debug, 'app-ask-suppressed', {
          code: NOSTRDB_SYNC_APP_ASK_CODE,
          ownerPubkey,
          appId,
          receiverPubkey: peerPubkey,
          requestId: entry.pending.requestId,
          reason,
          attempt: entry.pending.attempt || 0,
          publicationState: pendingState,
          retryAt,
          waitMs: retryAt > now ? retryAt - now : 0
        })
      }
      scheduleExchangeMaintenance(context)
      return null
    }

    const id = nextRequestId()
    const attempt = 0
    const payload = {
      requestId: id,
      appId,
      after: entry.after || '',
      batchSize: REQUEST_LIMIT
    }

    activateAppBackfillPeer(entry, now)
    entry.pending = {
      requestId: id,
      appId,
      after: payload.after,
      batchSize: REQUEST_LIMIT,
      replyCount: 0,
      replyIndexes: [],
      attempt,
      sentAt: now,
      publicationState: 'unconfirmed',
      relayAckCount: 0,
      nextRetryAt: now + ASK_PUBLICATION_RETRY_MIN_MS,
      onlineRetryAt: now + ASK_PUBLICATION_RETRY_MIN_MS,
      nextCheckAt: 0
    }
    entry.updatedAt = now
    app.updatedAt = now
    throwIfHandlerAborted(context)
    await setState(state)
    return publishPendingAsk({
      ownerPubkey,
      peerPubkey,
      lane: 'app-backfill',
      appId,
      requestId: id,
      context,
      reason,
      incrementAttempt: false
    })
  }

  async function processAppBackfillsNow (context = runtime, {
    ownerPubkey = '',
    peerPubkey = '',
    onlineHint = false,
    resume = false,
    reason = onlineHint ? 'online-hint' : resume ? 'resume' : 'initial'
  } = {}) {
    throwIfHandlerAborted(context)
    const state = getState()
    const owners = state.appBackfills || {}
    const contextOwners = context.ownerPubkeys instanceof Set ? context.ownerPubkeys : new Set(context.ownerPubkeys || [])
    const contextPeers = trustedPubkeys(context)
    let changed = false
    for (const [owner, apps] of Object.entries(owners)) {
      if (ownerPubkey && owner !== ownerPubkey) continue
      if (contextOwners.size && !contextOwners.has(owner)) continue
      for (const [key, appState] of Object.entries(apps || {})) {
        const appId = normalizeAppId(appState?.appId) || appIdFromStateKey(key)
        if (!appId) continue
        if (appState.unresolvedPeers) {
          if (!contextPeers.length) continue
          setAppBackfillTargetPeers(appState, contextPeers)
          appState.unresolvedPeers = false
          appState.updatedAt = _nowMs()
          changed = true
        }
        const peers = peerPubkey
          ? (Object.hasOwn(appState.peers || {}, peerPubkey) ? [peerPubkey] : [])
          : appBackfillPeerKeys(appState)
        if (changed) {
          throwIfHandlerAborted(context)
          setState(state)
          changed = false
        }
        for (const peer of peers) {
          throwIfHandlerAborted(context)
          await maybeAskAppBackfill(owner, appId, peer, context, { onlineHint, resume, reason })
        }
      }
      if (Object.keys(apps || {}).length === 0) {
        delete owners[owner]
        changed = true
      }
    }
    if (changed) {
      throwIfHandlerAborted(context)
      setState(state)
    }
  }

  function processAppBackfills (context = runtime, options = {}) {
    const generation = appBackfillProcessGeneration
    if (pendingAppBackfillProcess?.generation === generation) {
      const pending = pendingAppBackfillProcess
      pending.context = context
      pending.options = {
        ownerPubkey: pending.options.ownerPubkey && options.ownerPubkey === pending.options.ownerPubkey
          ? pending.options.ownerPubkey
          : '',
        peerPubkey: pending.options.peerPubkey && options.peerPubkey === pending.options.peerPubkey
          ? pending.options.peerPubkey
          : '',
        onlineHint: Boolean(pending.options.onlineHint || options.onlineHint),
        resume: Boolean(pending.options.resume || options.resume),
        reason: options.reason || pending.options.reason || ''
      }
      return pending.promise
    }
    const pending = {
      generation,
      context,
      options: {
        ownerPubkey: options.ownerPubkey || '',
        peerPubkey: options.peerPubkey || '',
        onlineHint: Boolean(options.onlineHint),
        resume: Boolean(options.resume),
        reason: options.reason || ''
      },
      promise: null
    }
    const run = appBackfillProcessTail
      .catch(() => {})
      .then(() => {
        if (pendingAppBackfillProcess === pending) pendingAppBackfillProcess = null
        if (generation !== appBackfillProcessGeneration) return null
        return processAppBackfillsNow(pending.context, pending.options)
      })
    pending.promise = run
    pendingAppBackfillProcess = pending
    appBackfillProcessTail = run
    return run
  }

  function requestAppBackfill ({ ownerPubkey, appId } = {}, context = runtime) {
    const owner = normalizePubkey(ownerPubkey)
    const app = normalizeAppId(appId)
    if (!owner || !app) return false
    const peers = trustedPubkeys(context)
    const state = getState()
    const entry = appBackfillState(state, owner, app)
    const now = _nowMs()
    // A reinstall wants a complete replay for this app, so old per-peer
    // cursors are intentionally discarded. The peer set is frozen at request
    // time; peers discovered later will get the regular owner DB sync instead.
    setAppBackfillTargetPeers(entry, peers)
    entry.unresolvedPeers = peers.length === 0
    entry.requestedAt = now
    entry.updatedAt = now
    setState(state)
    processAppBackfills(context, { ownerPubkey: owner, reason: 'initial' }).catch(report)
    scheduleRetrySweep(context)
    scheduleExchangeMaintenance(context)
    emitDebug(context.debug, 'app-backfill-requested', { ownerPubkey: owner, appId: app })
    return true
  }

  async function refreshLaneModes (context = runtime, { wake = true } = {}) {
    runtime = { ...runtime, ...context }
    const state = getState()
    const now = _nowMs()
    let changed = false
    const modes = new Map()
    for (const [ownerPubkey, owner] of Object.entries(state.owners || {})) {
      for (const [peerPubkey, entry] of Object.entries(owner || {})) {
        const mode = laneModeFor(ownerPubkey, peerPubkey, runtime)
        modes.set(`${ownerPubkey}:${peerPubkey}`, mode)
        changed = reconcileEntryLaneMode(
          state,
          ownerPubkey,
          peerPubkey,
          entry,
          mode,
          now
        ) || changed
      }
    }
    if (changed) {
      await setState(state)
      scheduleExchangeMaintenance(runtime, { immediate: true })
    }
    if (!wake) return changed
    for (const [ownerPubkey, owner] of Object.entries(state.owners || {})) {
      for (const [peerPubkey] of Object.entries(owner || {})) {
        const mode = modes.get(`${ownerPubkey}:${peerPubkey}`) || DEFAULT_NOSTRDB_LANE_MODE
        if (laneEnabled(mode, 'recent')) {
          await maybeAskRecent(ownerPubkey, peerPubkey, runtime, { reason: 'lane-mode' })
        }
        if (laneEnabled(mode, 'history')) {
          await maybeAsk(ownerPubkey, peerPubkey, runtime, { reason: 'lane-mode' })
        }
      }
    }
    return changed
  }

  function anticipatePendingAsksForAdvert (state, ownerPubkey, peerPubkey, advert, now) {
    if (!advertIsFresh(advert, now)) return { retry: false, check: false }
    let retry = false
    let check = false
    const entry = state.owners?.[ownerPubkey]?.[peerPubkey]
    const appStates = Object.values(state.appBackfills?.[ownerPubkey] || {})
    const pendingStates = [
      entry?.pending
        ? { entry, pending: entry.pending, lane: 'history', appId: '' }
        : null,
      entry?.recent?.pending
        ? { entry, pending: entry.recent.pending, lane: 'recent', appId: '' }
        : null,
      ...appStates.map(app => {
        const appEntry = app?.peers?.[peerPubkey]
        return appEntry?.pending
          ? { app, entry: appEntry, pending: appEntry.pending, lane: 'app-backfill', appId: app.appId }
          : null
      })
    ].filter(Boolean)

    for (const pendingState of pendingStates) {
      const publicationState = pendingPublicationState(pendingState.pending)
      if (publicationState === 'unconfirmed' || publicationState === 'offline') {
        pendingState.pending.nextRetryAt = now
        pendingState.pending.onlineRetryAt = now
        pendingState.entry.updatedAt = now
        if (pendingState.app) pendingState.app.updatedAt = now
        retry = true
      } else if (publicationState === 'published') {
        const code = pendingState.lane === 'app-backfill'
          ? NOSTRDB_SYNC_APP_ASK_CODE
          : NOSTRDB_SYNC_ASK_CODE
        const record = exchangeRecord(
          state,
          ownerPubkey,
          peerPubkey,
          'ask',
          pendingState.pending.requestId
        )
        if (!record) continue
        record.code = code
        record.nextCheckAt = now
        record.updatedAt = now
        pendingState.pending.nextCheckAt = now
        check = true
      }
    }
    return { retry, check }
  }

  async function handleAdvertise (ownerPubkey, message, context) {
    throwIfHandlerAborted(context)
    const advert = normalizeAdvert(requireDataBody(message))
    const peerPubkey = normalizePubkey(message?.event?.pubkey)
    if (!advert) throw syncPayloadInvalid('advertise-payload-invalid')
    if (!peerPubkey) return true

    const nextAdvert = {
      ...advert,
      messageAt: messageTimeMs(message),
      eventId: message?.event?.id || ''
    }
    const state = getState()
    const entry = peerState(state, ownerPubkey, peerPubkey)
    if (compareAdvert(nextAdvert, entry.advert) <= 0) return true
    entry.advert = nextAdvert
    const now = _nowMs()
    entry.advertReceivedAt = now
    const anticipation = anticipatePendingAsksForAdvert(
      state,
      ownerPubkey,
      peerPubkey,
      nextAdvert,
      now
    )
    entry.updatedAt = now
    throwIfHandlerAborted(context)
    await setState(state)
    if (anticipation.retry) scheduleRetrySweep(context)
    if (anticipation.check) scheduleExchangeMaintenance(context, { immediate: true })
    emitDebug(context.debug, 'advertise-received', {
      ownerPubkey,
      senderPubkey: peerPubkey,
      minScore: advert.minScore,
      maxScore: advert.maxScore,
      fresh: advertIsFresh(nextAdvert, now),
      anticipatedRetry: anticipation.retry,
      anticipatedCheck: anticipation.check
    })
    const mode = laneModeFor(ownerPubkey, peerPubkey, context)
    if (laneEnabled(mode, 'recent')) {
      await maybeAskRecent(ownerPubkey, peerPubkey, context, { reason: 'advertise' })
    }
    if (laneEnabled(mode, 'history')) {
      await maybeAsk(ownerPubkey, peerPubkey, context, { onlineHint: true, reason: 'advertise' })
    }
    await processAppBackfills(context, {
      ownerPubkey,
      peerPubkey,
      onlineHint: true,
      reason: 'advertise'
    })
    return true
  }

  async function handleAsk (ownerPubkey, message, context, { tracking = true } = {}) {
    throwIfHandlerAborted(context)
    const ask = normalizeAsk(messageBody(message))
    if (!ask) return true
    const peerPubkey = normalizePubkey(message.event?.pubkey)
    if (!peerPubkey) return true
    const expiresAt = messageExpirationSeconds(message)
    if (expiresAt != null && expiresAt <= Math.floor(_nowMs() / 1000)) return true
    const previousState = getState()
    const previousRecord = exchangeRecord(
      previousState,
      ownerPubkey,
      peerPubkey,
      'reply',
      ask.requestId
    )
    throwIfHandlerAborted(context)
    await trackInboundAsk({
      ownerPubkey,
      peerPubkey,
      message,
      code: NOSTRDB_SYNC_ASK_CODE,
      ask,
      context
    })
    if (tracking &&
        previousRecord?.status === 'reply-published' &&
        previousRecord.events.reply.length) return true
    throwIfHandlerAborted(context)

    const db = getDb(ownerPubkey)
    const effectiveLimit = Math.min(ask.limit, REQUEST_LIMIT)
    const queryStartedAt = _performanceNow()
    const response = await db.query(syncQuery(ask.sinceScore, ask.untilScore, {
      '!ids': ask.excludeIds,
      limit: effectiveLimit + 1
    }))
    const queryElapsedMs = Math.max(0, Math.round(_performanceNow() - queryStartedAt))
    throwIfHandlerAborted(context)
    const queried = Array.isArray(response?.results) ? response.results : []
    const hasMore = queried.length > effectiveLimit
    const results = queried.slice(0, effectiveLimit)

    const options = {
      channelPubkey: message.channelPubkey,
      question: message.event,
      receiverPubkey: message.event?.pubkey,
      code: NOSTRDB_SYNC_REPLY_CODE,
      idempotencyKey: coalescingDigest(['nostrdb-reply', NOSTRDB_SYNC_REPLY_CODE, ask.requestId]),
      payload: {
        requestId: ask.requestId,
        sinceScore: ask.sinceScore,
        untilScore: ask.untilScore,
        hasMore,
        priority: ask.priority
      },
      bytesPerChunk: SYNC_BYTES_PER_CHUNK,
      sendEmptyReply: true,
      seedable: false
    }
    const trackedMessenger = {
      reply: async replyOptions => {
        throwIfHandlerAborted(context)
        const result = await context.messenger.reply({
          ...replyOptions,
          seedable: false,
          ...(expiresAt == null ? {} : { expiresAt })
        })
        throwIfHandlerAborted(context)
        await trackPublication({
          ownerPubkey,
          peerPubkey,
          direction: 'reply',
          requestId: ask.requestId,
          code: NOSTRDB_SYNC_REPLY_CODE,
          channelPubkey: message.channelPubkey,
          result,
          question: message.event,
          range: {
            sinceScore: ask.sinceScore,
            untilScore: ask.untilScore
          },
          context
        })
        return result
      }
    }
    const packer = createEventReplyPacker({ messenger: trackedMessenger, ...options })

    // Failures reach the parent drain, which nacks instead of acknowledging.
    const publishStartedAt = _performanceNow()
    for (const event of results) {
      throwIfHandlerAborted(context)
      await packer.update(event)
    }
    throwIfHandlerAborted(context)
    await packer.finalize()
    const publishElapsedMs = Math.max(0, Math.round(_performanceNow() - publishStartedAt))
    emitDebug(context.debug, 'reply', {
      ownerPubkey,
      receiverPubkey: message.event?.pubkey || '',
      requestId: ask.requestId,
      hasMore,
      count: results.length,
      queryElapsedMs,
      publishElapsedMs
    })
    return true
  }

  async function handleAppAsk (ownerPubkey, message, context, { tracking = true } = {}) {
    throwIfHandlerAborted(context)
    const ask = normalizeAppAsk(messageBody(message))
    if (!ask) return true
    const peerPubkey = normalizePubkey(message.event?.pubkey)
    if (!peerPubkey) return true
    const expiresAt = messageExpirationSeconds(message)
    if (expiresAt != null && expiresAt <= Math.floor(_nowMs() / 1000)) return true
    const previousState = getState()
    const previousRecord = exchangeRecord(
      previousState,
      ownerPubkey,
      peerPubkey,
      'reply',
      ask.requestId
    )
    throwIfHandlerAborted(context)
    await trackInboundAsk({
      ownerPubkey,
      peerPubkey,
      message,
      code: NOSTRDB_SYNC_APP_ASK_CODE,
      ask,
      context
    })
    if (tracking &&
        previousRecord?.status === 'reply-published' &&
        previousRecord.events.reply.length) return true
    throwIfHandlerAborted(context)

    let results = []
    let hasMore = false
    let nextAfter = ask.after
    const db = getDb(ownerPubkey)
    const queryStartedAt = _performanceNow()
    if (typeof db.exportEventsByAppPage === 'function') {
      const page = await db.exportEventsByAppPage(ask.appId, {
        after: ask.after,
        batchSize: ask.batchSize
      })
      throwIfHandlerAborted(context)
      results = Array.isArray(page?.events) ? page.events.slice(0, ask.batchSize) : []
      hasMore = page?.hasMore === true
      nextAfter = normalizeOptionalEventId(page?.nextAfter) || results.at(-1)?.id || ask.after
    }
    const queryElapsedMs = Math.max(0, Math.round(_performanceNow() - queryStartedAt))

    const options = {
      channelPubkey: message.channelPubkey,
      question: message.event,
      receiverPubkey: message.event?.pubkey,
      code: NOSTRDB_SYNC_APP_REPLY_CODE,
      idempotencyKey: coalescingDigest(['nostrdb-app-reply', NOSTRDB_SYNC_APP_REPLY_CODE, ask.requestId]),
      payload: {
        requestId: ask.requestId,
        appId: ask.appId,
        after: ask.after,
        nextAfter,
        hasMore
      },
      bytesPerChunk: SYNC_BYTES_PER_CHUNK,
      sendEmptyReply: true,
      seedable: false
    }
    const trackedMessenger = {
      reply: async replyOptions => {
        throwIfHandlerAborted(context)
        const result = await context.messenger.reply({
          ...replyOptions,
          seedable: false,
          ...(expiresAt == null ? {} : { expiresAt })
        })
        throwIfHandlerAborted(context)
        await trackPublication({
          ownerPubkey,
          peerPubkey,
          direction: 'reply',
          requestId: ask.requestId,
          code: NOSTRDB_SYNC_APP_REPLY_CODE,
          channelPubkey: message.channelPubkey,
          result,
          question: message.event,
          range: { appId: ask.appId, after: ask.after, batchSize: ask.batchSize },
          context
        })
        return result
      }
    }
    const packer = createEventReplyPacker({ messenger: trackedMessenger, ...options })

    // Failures reach the parent drain, which nacks instead of acknowledging.
    const publishStartedAt = _performanceNow()
    for (const event of results) {
      throwIfHandlerAborted(context)
      await packer.update(event)
    }
    throwIfHandlerAborted(context)
    await packer.finalize()
    const publishElapsedMs = Math.max(0, Math.round(_performanceNow() - publishStartedAt))
    emitDebug(context.debug, 'app-reply', {
      ownerPubkey,
      appId: ask.appId,
      receiverPubkey: message.event?.pubkey || '',
      requestId: ask.requestId,
      hasMore,
      count: results.length,
      queryElapsedMs,
      publishElapsedMs
    })
    return true
  }

  async function ingestEvents (ownerPubkey, events, {
    context = null,
    startIndex = 0,
    progressScope = null,
    checkpoint = null,
    schedulerClass = ''
  } = {}) {
    if (!events.length) return 0
    let imported = 0
    let db
    try {
      db = getDb(ownerPubkey)
    } catch (err) {
      report(err)
      return 0
    }
    const canCheckpoint = Boolean(context && progressScope && typeof checkpoint === 'function')
    let processedEvents = Math.max(0, Math.min(events.length, startIndex))
    let lastCheckpoint = processedEvents
    let checkpointStartedAt = _nowMs()
    const persistProgress = async () => {
      if (!canCheckpoint || processedEvents <= lastCheckpoint) return
      throwIfHandlerAborted(context)
      const saved = await checkpoint({
        ...progressScope,
        processedEvents
      })
      if (!saved) throw inboxOwnershipLostError()
      lastCheckpoint = processedEvents
      checkpointStartedAt = _nowMs()
      emitDebug(context.debug, 'push-checkpoint', {
        processedEvents,
        eventCount: events.length
      })
    }
    for (let index = processedEvents; index < events.length; index++) {
      if (canCheckpoint) throwIfHandlerAborted(context)
      if (typeof context?.yieldForNormalLane === 'function') {
        await context.yieldForNormalLane()
        if (canCheckpoint) throwIfHandlerAborted(context)
      }
      const event = events[index]
      markRecentSyncEvent(event)
      try {
        // Synced rows stay app-neutral; CRDT merge uses deterministic sync
        // ordering instead of local authoring-time ordering.
        const addOptions = schedulerClass
          ? { mergeSource: 'sync', schedulerClass }
          : { mergeSource: 'sync' }
        const result = await db.add(event, addOptions)
        // A merged personal copy is rewritten under a new wrapper id; mark it
        // too so the peer is not asked for it again immediately.
        if (result?.storedEvent) markRecentSyncEvent(result.storedEvent)
        if (result?.ok !== false) imported++
      } catch (err) {
        report(err)
        if (canCheckpoint) throw err
      }
      if (canCheckpoint) throwIfHandlerAborted(context)
      processedEvents = index + 1
      if (canCheckpoint &&
          (processedEvents - lastCheckpoint >= PUSH_INGEST_CHECKPOINT_EVENTS ||
           _nowMs() - checkpointStartedAt >= PUSH_INGEST_CHECKPOINT_MS)) {
        await persistProgress()
      }
    }
    await persistProgress()
    return imported
  }

  async function ingestAppEvents (ownerPubkey, appId, events) {
    if (!events.length) return { added: 0, skipped: 0 }
    for (const event of events) markRecentSyncEvent(event)
    const db = getDb(ownerPubkey)
    if (typeof db.addEventsForApp === 'function') {
      const result = await db.addEventsForApp(appId, events)
      if (!isPlainObject(result) ||
          !Number.isSafeInteger(result.added) ||
          result.added < 0 ||
          (result.storedIds !== undefined && !Array.isArray(result.storedIds))) {
        throw appBackfillImportResultUnknown()
      }
      const skipped = result.skipped === undefined
        ? events.length - result.added
        : result.skipped
      if (!Number.isSafeInteger(skipped) ||
          skipped < 0 ||
          result.added + skipped !== events.length) {
        throw appBackfillImportResultUnknown()
      }
      // Merged personal copies are stored under a new wrapper id; mark those
      // too so the peer is not asked for them immediately.
      for (const id of result.storedIds || []) markRecentSyncEvent({ id })
      return { added: result.added, skipped }
    }

    let added = 0
    let skipped = 0
    for (const event of events) {
      const result = await db.add(event, { appId, mergeSource: 'sync' })
      if (!isPlainObject(result) || typeof result.ok !== 'boolean') {
        throw appBackfillImportResultUnknown()
      }
      if (!result.ok) {
        skipped++
        continue
      }
      added++
      if (result.storedEvent) markRecentSyncEvent(result.storedEvent)
    }
    return { added, skipped }
  }

  async function handleReply (ownerPubkey, message, context) {
    throwIfHandlerAborted(context)
    const body = requireDataBody(message)
    const payload = normalizeEventBatchPayload(body)
    const peerPubkey = normalizePubkey(message?.event?.pubkey)
    if (!payload) throw syncPayloadInvalid('reply-payload-invalid')
    if (!peerPubkey) return true

    const state = getState()
    const entry = peerState(state, ownerPubkey, peerPubkey)
    const historyPending = entry.pending?.requestId === payload.requestId
      ? entry.pending
      : null
    const recentPending = entry.recent?.pending?.requestId === payload.requestId
      ? entry.recent.pending
      : null
    const pending = historyPending || recentPending
    if (pending) {
      const hasSinceScore = Object.hasOwn(body, 'sinceScore')
      const hasUntilScore = Object.hasOwn(body, 'untilScore')
      if (hasSinceScore !== hasUntilScore) {
        throw syncPayloadInvalid('reply-range-incomplete')
      }
      if (hasSinceScore &&
          (payload.sinceScore !== pending.sinceScore || payload.untilScore !== pending.untilScore)) {
        throw syncPayloadInvalid('reply-range-mismatch')
      }
    }

    const { events, rejected } = parseJsonlEventsDetailed(payload.jsonl)
    await ingestEvents(ownerPubkey, events, { context, schedulerClass: 'background' })
    throwIfHandlerAborted(context)

    if (pending) {
      const lane = historyPending ? 'history' : 'recent'
      pending.lastReplyAt = _nowMs()
      pending.replyCount = (pending.replyCount || 0) + events.length
      pending.replyIds = mergeIdLists(
        DENSE_INVENTORY_QUERY_LIMIT,
        pending.replyIds,
        events.map(event => event.id)
      )
      if (Number.isSafeInteger(payload.index) && payload.index >= 0) {
        pending.replyIndexes = [...new Set([...(pending.replyIndexes || []), payload.index])]
          .sort((left, right) => left - right)
      }
      if (payload.isLast) {
        const expectedReplyIndexes = Number.isSafeInteger(payload.index)
          ? Array.from({ length: payload.index + 1 }, (_, index) => index)
          : [0]
        const contiguous = expectedReplyIndexes.every(index =>
          (pending.replyIndexes || []).includes(index)
        )
        if (!contiguous) {
          entry.updatedAt = _nowMs()
          throwIfHandlerAborted(context)
          setState(state)
          emitDebug(context.debug, 'reply-incomplete', {
            ownerPubkey,
            senderPubkey: peerPubkey,
            requestId: payload.requestId,
            lane,
            lastIndex: payload.index,
            receivedIndexes: pending.replyIndexes || []
          })
          scheduleExchangeMaintenance(context)
          return true
        }
        const replyCount = pending.replyCount || 0
        const hasMore = payload.hasMore ?? replyCount >= (pending.limit || REQUEST_LIMIT)
        if (hasMore) {
          setLaneCycleReplyIds(entry, lane, mergeIdLists(
            DENSE_INVENTORY_QUERY_LIMIT,
            laneCycleReplyIds(entry, lane),
            pending.replyIds
          ))
        } else {
          setLaneCycleReplyIds(entry, lane, [])
        }
        if (hasMore) {
          if (lane === 'history') entry.windowMs = shrinkWindow(entry.windowMs)
          else entry.recent.windowMs = shrinkWindow(entry.recent.windowMs)
        } else {
          if (lane === 'history') {
            entry.completedScore = Math.max(entry.completedScore || 0, pending.untilScore)
            entry.windowMs = adaptWindow(entry.windowMs, replyCount, pending.limit || REQUEST_LIMIT)
          } else {
            entry.recent.windowMs = adaptWindow(entry.recent.windowMs, replyCount, pending.limit || REQUEST_LIMIT)
            advanceRecentCoverage(entry.recent, pending)
          }
        }
        if (lane === 'history') entry.pending = null
        else entry.recent.pending = null
        const exchange = exchangeRecord(state, ownerPubkey, peerPubkey, 'ask', payload.requestId, true)
        exchange.status = 'deleting-ask'
        exchange.updatedAt = _nowMs()
        entry.updatedAt = _nowMs()
        throwIfHandlerAborted(context)
        await setState(state)
        emitDebug(context.debug, 'reply-received', {
          ownerPubkey,
          senderPubkey: peerPubkey,
          requestId: payload.requestId,
          count: replyCount,
          hasMore,
          untilScore: pending.untilScore,
          lane
        })
        scheduleExchangeMaintenance(context, { immediate: true })
        throwIfHandlerAborted(context)
        if (hasMore) {
          if (lane === 'history') await maybeAsk(ownerPubkey, peerPubkey, context, { force: true, reason: 'has-more' })
        } else if (lane === 'history') {
          await maybeAsk(ownerPubkey, peerPubkey, context, { reason: 'history-next' })
        }
        if (lane === 'recent') {
          const mode = laneModeFor(ownerPubkey, peerPubkey, context)
          if (laneEnabled(mode, 'recent')) {
            await maybeAskRecent(ownerPubkey, peerPubkey, context, {
              reason: hasMore ? 'has-more' : 'recent-next'
            })
          }
          if (laneEnabled(mode, 'history')) {
            await maybeAsk(ownerPubkey, peerPubkey, context, { reason: 'recent-boundary' })
          }
        }
        if (rejected) throw syncPayloadInvalid('jsonl-entries-invalid', { partial: true })
        return true
      }
      entry.updatedAt = _nowMs()
      throwIfHandlerAborted(context)
      setState(state)
    }
    if (rejected) throw syncPayloadInvalid('jsonl-entries-invalid', { partial: true })
    return true
  }

  function settleAppBackfillRequest ({
    ownerPubkey,
    peerPubkey,
    appId,
    requestId,
    backfillState,
    settledReason,
    now = _nowMs()
  }) {
    const state = getState()
    const { app, entry } = existingAppBackfillPeerState(
      state,
      ownerPubkey,
      appId,
      peerPubkey
    )
    if (entry?.pending?.requestId !== requestId) return null
    settleAppBackfillPeer(entry, backfillState, settledReason, now)
    app.updatedAt = now
    const exchange = exchangeRecord(
      state,
      ownerPubkey,
      peerPubkey,
      'ask',
      requestId,
      true
    )
    exchange.status = 'deleting-ask'
    exchange.updatedAt = now
    return { state, app, entry, exchange }
  }

  async function handleAppReply (ownerPubkey, message, context) {
    throwIfHandlerAborted(context)
    const payload = normalizeAppEventBatchPayload(requireDataBody(message))
    const peerPubkey = normalizePubkey(message?.event?.pubkey)
    if (!payload) throw syncPayloadInvalid('app-reply-payload-invalid')
    if (!peerPubkey) return true

    const state = getState()
    const { app, entry } = existingAppBackfillPeerState(state, ownerPubkey, payload.appId, peerPubkey)
    const pending = entry?.pending
    if (!pending || !payload.requestId || pending.requestId !== payload.requestId) {
      const { rejected } = parseJsonlEventsDetailed(payload.jsonl)
      if (rejected) throw syncPayloadInvalid('jsonl-entries-invalid', { partial: true })
      return true
    }

    if (payload.after !== (pending.after || '')) {
      const now = _nowMs()
      const settled = settleAppBackfillRequest({
        ownerPubkey,
        peerPubkey,
        appId: payload.appId,
        requestId: payload.requestId,
        backfillState: 'best-effort-complete',
        settledReason: 'cursor-mismatch',
        now
      })
      if (settled) {
        throwIfHandlerAborted(context)
        await setState(settled.state)
        scheduleExchangeMaintenance(context, { immediate: true })
        emitDebug(context.debug, 'app-backfill-best-effort', {
          ownerPubkey,
          appId: payload.appId,
          senderPubkey: peerPubkey,
          requestId: payload.requestId,
          reason: 'cursor-mismatch',
          count: 0,
          cursorAdvanced: false
        })
      }
      return true
    }

    const { events, rejected } = parseJsonlEventsDetailed(payload.jsonl)
    try {
      await ingestAppEvents(ownerPubkey, payload.appId, events)
    } catch (error) {
      if (context.signal?.aborted) throw error
      const now = _nowMs()
      const settledReason = error?.code === 'APP_BACKFILL_IMPORT_RESULT_UNKNOWN'
        ? 'import-result-unknown'
        : 'import-failed'
      const settled = settleAppBackfillRequest({
        ownerPubkey,
        peerPubkey,
        appId: payload.appId,
        requestId: payload.requestId,
        backfillState: 'stalled',
        settledReason,
        now
      })
      if (settled) {
        await setState(settled.state)
        scheduleExchangeMaintenance(context, { immediate: true })
        emitDebug(context.debug, 'app-backfill-stalled', {
          ownerPubkey,
          appId: payload.appId,
          senderPubkey: peerPubkey,
          requestId: payload.requestId,
          reason: settledReason,
          count: events.length,
          cursorAdvanced: false
        })
      }
      report(error)
      return true
    }
    throwIfHandlerAborted(context)
    pending.replyCount = (pending.replyCount || 0) + events.length
    if (Number.isSafeInteger(payload.index) && payload.index >= 0) {
      pending.replyIndexes = [...new Set([...(pending.replyIndexes || []), payload.index])]
        .sort((left, right) => left - right)
    }
    if (events.length) pending.lastEventId = events.at(-1).id

    if (payload.isLast) {
      const expectedReplyIndexes = Number.isSafeInteger(payload.index)
        ? Array.from({ length: payload.index + 1 }, (_, index) => index)
        : [0]
      if (!expectedReplyIndexes.every(index => (pending.replyIndexes || []).includes(index))) {
        entry.updatedAt = _nowMs()
        app.updatedAt = entry.updatedAt
        throwIfHandlerAborted(context)
        setState(state)
        emitDebug(context.debug, 'app-reply-incomplete', {
          ownerPubkey,
          appId: payload.appId,
          senderPubkey: peerPubkey,
          requestId: payload.requestId,
          lastIndex: payload.index,
          receivedIndexes: pending.replyIndexes || []
        })
        scheduleExchangeMaintenance(context)
        return true
      }
      const replyCount = pending.replyCount || 0
      const nextAfter = payload.nextAfter || pending.lastEventId || pending.after || ''
      const hasMore = payload.hasMore ?? replyCount >= (pending.batchSize || REQUEST_LIMIT)
      const cursorAdvanced = nextAfter !== (pending.after || '')
      const now = _nowMs()
      if (!hasMore) {
        entry.after = nextAfter
        settleAppBackfillPeer(entry, 'complete', 'completed', now)
      } else if (!cursorAdvanced) {
        settleAppBackfillPeer(entry, 'best-effort-complete', 'peer-no-progress', now)
      } else {
        entry.after = nextAfter
        activateAppBackfillPeer(entry, now)
        entry.pending = null
      }
      const exchange = exchangeRecord(state, ownerPubkey, peerPubkey, 'ask', payload.requestId, true)
      exchange.status = 'deleting-ask'
      exchange.updatedAt = now
      app.updatedAt = now
      throwIfHandlerAborted(context)
      await setState(state)
      scheduleExchangeMaintenance(context, { immediate: true })
      emitDebug(context.debug, 'app-reply-received', {
        ownerPubkey,
        appId: payload.appId,
        senderPubkey: peerPubkey,
        requestId: payload.requestId,
        count: replyCount,
        hasMore,
        nextAfter,
        cursorAdvanced,
        settled: entry.settled,
        settledReason: entry.settledReason
      })
      if (entry.settled && entry.settledReason === 'peer-no-progress') {
        emitDebug(context.debug, 'app-backfill-best-effort', {
          ownerPubkey,
          appId: payload.appId,
          senderPubkey: peerPubkey,
          requestId: payload.requestId,
          reason: 'peer-no-progress',
          count: replyCount,
          cursorAdvanced
        })
      } else if (hasMore) {
        await processAppBackfills(context, {
          ownerPubkey,
          peerPubkey,
          reason: 'has-more'
        })
      }
      if (rejected) throw syncPayloadInvalid('jsonl-entries-invalid', { partial: true })
      return true
    }

    entry.updatedAt = _nowMs()
    app.updatedAt = entry.updatedAt
    throwIfHandlerAborted(context)
    setState(state)
    if (rejected) throw syncPayloadInvalid('jsonl-entries-invalid', { partial: true })
    return true
  }

  async function handlePush (ownerPubkey, message, context) {
    throwIfHandlerAborted(context)
    const payload = normalizeEventBatchPayload(requireDataBody(message))
    if (!payload) throw syncPayloadInvalid('push-payload-invalid')
    const { events, rejected } = parseJsonlEventsDetailed(payload.jsonl)
    const messageEventId = typeof message.event?.id === 'string' ? message.event.id : ''
    const progress = pushIngestProgress(
      context.progress,
      messageEventId,
      payload.index,
      events.length
    )
    if (progress.previous && !progress.valid) {
      emitDebug(context.debug, 'push-progress-ignored', {
        reason: 'invalid-or-scope-mismatch'
      })
    }
    const imported = await ingestEvents(ownerPubkey, events, {
      context,
      startIndex: progress.processedEvents,
      progressScope: {
        version: PUSH_INGEST_PROGRESS_VERSION,
        messageEventId,
        payloadIndex: payload.index
      },
      checkpoint: context.checkpoint
    })
    throwIfHandlerAborted(context)
    emitDebug(context.debug, 'push-received', {
      ownerPubkey,
      senderPubkey: message.event?.pubkey || '',
      count: imported,
      processedEvents: events.length,
      resumedFrom: progress.processedEvents
    })
    await processAppBackfills(context, {
      ownerPubkey,
      peerPubkey: message.event?.pubkey || '',
      onlineHint: true,
      reason: 'push'
    })
    if (rejected) throw syncPayloadInvalid('jsonl-entries-invalid', { partial: true })
    return true
  }

  async function handleMessage (message, context = runtime) {
    throwIfHandlerAborted(context)
    const code = messageCode(message)
    if (!SYNC_CODES.has(code)) return false
    const ownerPubkey = localOwnerForMessage(message, context)
    if (!ownerPubkey || !isTrustedSender(message, context)) return false

    if (code === NOSTRDB_SYNC_ADVERTISE_CODE) return handleAdvertise(ownerPubkey, message, context)
    if (code === NOSTRDB_SYNC_ASK_CODE) return handleAsk(ownerPubkey, message, context)
    if (code === NOSTRDB_SYNC_REPLY_CODE) return handleReply(ownerPubkey, message, context)
    if (code === NOSTRDB_SYNC_PUSH_CODE) return handlePush(ownerPubkey, message, context)
    if (code === NOSTRDB_SYNC_APP_ASK_CODE) return handleAppAsk(ownerPubkey, message, context)
    return handleAppReply(ownerPubkey, message, context)
  }

  function pushRuntime (ownerPubkey) {
    const receiverPubkeys = trustedPubkeys(runtime)
    const channelPubkey = ownerChannelPubkey(ownerPubkey, runtime)
    if (!runtime.messenger?.yell || !receiverPubkeys.length || !isOwnerReady(ownerPubkey, runtime) || !channelPubkey) return null
    return {
      messenger: runtime.messenger,
      channelPubkey,
      receiverPubkeys
    }
  }

  function createPushLane (name, priorities) {
    return {
      name,
      priorities,
      timer: null,
      timerAt: Infinity,
      cooling: false,
      flushing: false,
      rerun: false
    }
  }

  function pushLaneNameForPriority (priority) {
    return priority === 'normal' ? 'normal' : 'background'
  }

  function isAnyPushLaneFlushing (queue) {
    return Boolean(queue.lanes.normal.flushing || queue.lanes.background.flushing)
  }

  function clearPushLaneTimer (lane) {
    if (lane.timer) _clearTimeout?.(lane.timer)
    lane.timer = null
    lane.timerAt = Infinity
    lane.cooling = false
  }

  function clearPushTimer (queue) {
    clearPushLaneTimer(queue.lanes.normal)
    clearPushLaneTimer(queue.lanes.background)
  }

  function notifyPushNormalProgress (queue) {
    if (!queue?.normalWaiters?.size) return
    for (const waiter of [...queue.normalWaiters]) waiter()
  }

  function isPushNormalBusy (ownerPubkey, queue) {
    if (pushQueues.get(ownerPubkey) !== queue) return false
    if (queue.normalBusy) return true
    const now = _nowMs()
    if (Number.isFinite(queue.readyAt.normal) && queue.readyAt.normal <= now) return true
    for (const chunk of queue.chunks.values()) {
      if (chunk.priority === 'normal' && (chunk.retryAt || 0) <= now) return true
    }
    return false
  }

  async function yieldPushBackgroundForNormal (ownerPubkey, queue) {
    if (!isPushNormalBusy(ownerPubkey, queue)) return
    const startCompleted = queue.normalCompletedCount
    await new Promise(resolve => {
      let done = false
      let timer = null
      const finish = () => {
        if (done) return
        done = true
        queue.normalWaiters.delete(onProgress)
        if (timer) _clearTimeout?.(timer)
        resolve()
      }
      const onProgress = () => {
        if (pushQueues.get(ownerPubkey) !== queue ||
            !isPushNormalBusy(ownerPubkey, queue) ||
            queue.normalCompletedCount - startCompleted >= pushBackgroundYieldMaxNormalChunks) {
          finish()
        }
      }
      queue.normalWaiters.add(onProgress)
      timer = _setTimeout(finish, pushBackgroundYieldMaxWaitMs)
      timer?.unref?.()
      onProgress()
    })
  }

  function serializeQueueOutboxOp (queue, fn) {
    const run = queue.outboxOpTail.then(fn, fn)
    queue.outboxOpTail = run.then(() => {}, () => {})
    return run
  }

  function parkPushQueue (ownerPubkey, queue, error = null) {
    if (pushQueues.get(ownerPubkey) !== queue) return
    const retryAt = error ? publicationRetryAt(error, _nowMs()) : 0
    if (retryAt > _nowMs()) queue.retryAt = Math.max(queue.retryAt || 0, retryAt)
    clearPushTimer(queue)
    const status = runtime.messenger?.readStatus?.()
    const pausedFailure = Boolean(error && messengerPausedError(error))
    const capacityPush = supportsCapacityPush(runtime.messenger, status)
    if (!pushMayFlush(runtime.messenger, status) ||
        ((queue.waitingForResume || pausedFailure) && !capacityPush)) {
      if (isAnyPushLaneFlushing(queue) && queue.retryAt > _nowMs() && status?.paused !== true) {
        queue.waitingForResume = false
        return
      }
      queue.waitingForResume = true
      return
    }
    queue.waitingForResume = false
    if (!isAnyPushLaneFlushing(queue)) schedulePushWake(ownerPubkey, queue)
  }

  function hasPushQueueWaitingForOnline () {
    for (const queue of pushQueues.values()) {
      if (queue.waitingForOnline) return true
    }
    return false
  }

  function releaseOnlinePushWake () {
    if (hasPushQueueWaitingForOnline()) return
    stopOnlinePushWake?.()
    stopOnlinePushWake = null
    onlinePushWakeActive = false
  }

  function ensureOnlinePushWake () {
    if (onlinePushWakeActive) return
    onlinePushWakeActive = true
    try {
      const stop = _onOnline(() => {
        for (const [ownerPubkey, queue] of pushQueues) {
          if (!queue.waitingForOnline) continue
          queue.waitingForOnline = false
          schedulePushWake(ownerPubkey, queue)
        }
        releaseOnlinePushWake()
      })
      stopOnlinePushWake = typeof stop === 'function' ? stop : null
    } catch (error) {
      onlinePushWakeActive = false
      report(error)
      for (const [ownerPubkey, queue] of pushQueues) {
        if (!queue.waitingForOnline) continue
        queue.waitingForOnline = false
        queue.retryAt = Math.max(queue.retryAt || 0, _nowMs() + 1000)
        schedulePushWake(ownerPubkey, queue)
      }
    }
  }

  function isPushBackpressureError (error) {
    return error?.code === 'QUEUE_CAPACITY_EXCEEDED' ||
      error?.message === 'QUEUE_ITEM_TOO_LARGE' ||
      error?.name === 'QuotaExceededError'
  }

  function getPushQueue (ownerPubkey) {
    let queue = pushQueues.get(ownerPubkey)
    if (!queue) {
      queue = {
        events: new Map(),
        chunks: new Map(),
        readyAt: {
          normal: Infinity,
          lower: Infinity,
          lowest: Infinity
        },
        batchStartedAt: {
          lower: Infinity,
          lowest: Infinity
        },
        batchQuietAt: {
          lower: Infinity,
          lowest: Infinity
        },
        lanes: {
          normal: createPushLane('normal', PUSH_FAST_PRIORITIES),
          background: createPushLane('background', PUSH_BACKGROUND_PRIORITIES)
        },
        inFlightChunkIds: new Set(),
        normalBusy: false,
        normalCompletedCount: 0,
        normalWaiters: new Set(),
        outboxOpTail: Promise.resolve(),
        retryAt: 0,
        waitingForResume: false,
        waitingForOnline: false,
        resumePending: false,
        eventBackpressure: false,
        eventRetryAt: 0,
        eventRetryDelayMs: 1000,
        chunkBackpressure: false,
        chunkRetryAt: 0,
        chunkRetryDelayMs: 1000,
        recovering: false,
        recoveryAgain: false,
        nextChunkIndex: 0
      }
      pushQueues.set(ownerPubkey, queue)
    }
    return queue
  }

  function pushRecordOrder (left, right) {
    return (PUSH_PRIORITY_RANK[right.priority] || 0) - (PUSH_PRIORITY_RANK[left.priority] || 0) ||
      (left.addedAt || 0) - (right.addedAt || 0)
  }

  function normalizePushEventRecord (ownerPubkey, record) {
    const id = normalizePubkey(record?.id || record?.event?.id)
    const event = record?.event
    if (!id || !isPlainObject(event) || normalizePubkey(event.id) !== id) return null
    return {
      id,
      event,
      coalescingKey: pushEventCoalescingKey(event),
      priority: PUSH_PRIORITIES.includes(record.priority)
        ? record.priority
        : pushPriorityForEvent(ownerPubkey, event),
      score: isSafeScore(record.score) ? record.score : null,
      addedAt: Number.isSafeInteger(record.addedAt) && record.addedAt >= 0
        ? record.addedAt
        : _nowMs()
    }
  }

  function normalizePushChunkRecord (record) {
    const id = normalizePubkey(record?.id)
    const channelPubkey = normalizePubkey(record?.channelPubkey)
    if (!id || !channelPubkey || !PUSH_PRIORITIES.includes(record?.priority) ||
        typeof record.jsonl !== 'string' || !record.jsonl ||
        encoder.encode(record.jsonl).byteLength > MAX_SYNC_JSONL_BYTES) return null
    const eventIds = normalizeIdList(record.eventIds, Number.MAX_SAFE_INTEGER)
    const receiverPubkeys = normalizeIdList(record.receiverPubkeys, Number.MAX_SAFE_INTEGER)
    if (!eventIds.length || !receiverPubkeys.length) return null
    return {
      id,
      channelPubkey,
      receiverPubkeys,
      eventIds,
      eventCount: eventIds.length,
      priority: record.priority,
      index: Number.isSafeInteger(record.index) && record.index >= 0 ? record.index : 0,
      isLast: record.isLast === true,
      jsonl: record.jsonl,
      bytes: Number.isSafeInteger(record.bytes) && record.bytes >= 0
        ? record.bytes
        : encoder.encode(record.jsonl).byteLength,
      retryAt: Number.isSafeInteger(record.retryAt) && record.retryAt >= 0
        ? record.retryAt
        : 0,
      retryDelayMs: normalizePositiveInteger(record.retryDelayMs, 1000, 30000),
      attempt: Number.isSafeInteger(record.attempt) && record.attempt >= 0
        ? record.attempt
        : 0,
      addedAt: Number.isSafeInteger(record.addedAt) && record.addedAt >= 0
        ? record.addedAt
        : _nowMs()
    }
  }

  function getPushOutboxes (ownerPubkey) {
    if (!_indexedDB || !_createPushQueue) return Promise.resolve(null)
    let outboxes = pushOutboxes.get(ownerPubkey)
    if (!outboxes) {
      outboxes = Promise.all([
        _createPushQueue({
          prefix: `${PUSH_OUTBOX_PREFIX}:events:${ownerPubkey}`,
          indexedDB: _indexedDB,
          evictionPolicy: 'reject',
          maxBytes: PUSH_EVENT_OUTBOX_MAX_BYTES,
          indexes: {
            id: { keyPath: 'id', unique: true },
            [PUSH_COALESCING_INDEX]: 'coalescingKey'
          }
        }),
        _createPushQueue({
          prefix: `${PUSH_CHUNK_OUTBOX_PREFIX}:${ownerPubkey}`,
          indexedDB: _indexedDB,
          evictionPolicy: 'reject',
          maxBytes: PUSH_CHUNK_OUTBOX_MAX_BYTES,
          indexes: { id: { keyPath: 'id', unique: true } }
        })
      ]).then(([events, chunks]) => ({ events, chunks })).catch(error => {
        pushOutboxes.delete(ownerPubkey)
        throw error
      })
      pushOutboxes.set(ownerPubkey, outboxes)
    }
    return outboxes
  }

  async function refreshPushOutboxes (ownerPubkey, queue) {
    const outboxes = await getPushOutboxes(ownerPubkey)
    if (!outboxes) return
    for await (const value of outboxes.events.storedItems()) {
      const record = normalizePushEventRecord(ownerPubkey, value)
      if (record) {
        record.persisted = true
        queue.events.set(record.id, record)
      }
    }
    for await (const value of outboxes.chunks.storedItems()) {
      const record = normalizePushChunkRecord(value)
      if (record) queue.chunks.set(record.id, record)
    }
  }

  function coalescePushEventInMemory (queue, record) {
    if (!record.coalescingKey) return 'inserted'
    const matches = [...queue.events.values()]
      .filter(candidate => candidate.id !== record.id && candidate.coalescingKey === record.coalescingKey)
    const latest = matches.reduce((current, candidate) => (
      !current || comparePushEventRecords(candidate, current) > 0 ? candidate : current
    ), null)
    if (latest && comparePushEventRecords(record, latest) <= 0) {
      if (queue.events.get(record.id) === record) queue.events.delete(record.id)
      return 'ignored'
    }
    for (const candidate of matches) queue.events.delete(candidate.id)
    queue.events.set(record.id, record)
    return matches.length ? 'replaced' : 'inserted'
  }

  async function reconcilePushCoalescingGroup (ownerPubkey, outboxes, queue, key) {
    const persisted = new Map()
    for await (const value of outboxes.events.storedItemsBy(PUSH_COALESCING_INDEX, key)) {
      const record = normalizePushEventRecord(ownerPubkey, value)
      if (!record || record.coalescingKey !== key) continue
      record.persisted = true
      persisted.set(record.id, record)
    }
    for (const [id, record] of queue.events) {
      if (record.coalescingKey === key && !persisted.has(id)) queue.events.delete(id)
    }
    for (const [id, record] of persisted) queue.events.set(id, record)
  }

  async function compactRestoredPushQueue (ownerPubkey, outboxes, queue) {
    const groups = new Map()
    for (const record of queue.events.values()) {
      if (!record.coalescingKey) continue
      const group = groups.get(record.coalescingKey) || []
      group.push(record)
      groups.set(record.coalescingKey, group)
    }
    for (const [key, group] of groups) {
      if (group.length < 2) continue
      const latest = group.reduce((current, record) =>
        comparePushEventRecords(record, current) > 0 ? record : current
      )
      for (const record of group) {
        if (record === latest) continue
        if (queue.events.get(record.id) === record) queue.events.delete(record.id)
        try { await outboxes.events.removeBy('id', record.id) } catch (error) { report(error) }
      }
      await outboxes.events.putBy('id', latest)
      await reconcilePushCoalescingGroup(ownerPubkey, outboxes, queue, key)
    }
  }

  async function persistPushEventRecord (ownerPubkey, queue, record) {
    const outboxes = await getPushOutboxes(ownerPubkey)
    if (!outboxes) {
      coalescePushEventInMemory(queue, record)
      return true
    }
    try {
      if (record.coalescingKey) {
        await outboxes.events.coalesceBy(PUSH_COALESCING_INDEX, record, {
          compare: comparePushEventRecords,
          keep: 'latest'
        })
        await reconcilePushCoalescingGroup(ownerPubkey, outboxes, queue, record.coalescingKey)
      } else {
        await outboxes.events.putBy('id', record)
      }
      queue.eventBackpressure = false
      queue.eventRetryAt = 0
      queue.eventRetryDelayMs = 1000
      return true
    } catch (error) {
      queue.eventBackpressure = true
      queue.eventRetryAt = _nowMs() + queue.eventRetryDelayMs
      queue.eventRetryDelayMs = Math.min(30000, queue.eventRetryDelayMs * 2)
      if (isPushBackpressureError(error)) {
        if (error?.message === 'QUEUE_ITEM_TOO_LARGE') report(error)
        return false
      }
      report(error)
      return false
    }
  }

  async function persistPushChunkRecord (ownerPubkey, queue, record) {
    const outboxes = await getPushOutboxes(ownerPubkey)
    if (!outboxes) return true
    try {
      await outboxes.chunks.putBy('id', record)
      queue.chunkBackpressure = false
      queue.chunkRetryAt = 0
      queue.chunkRetryDelayMs = 1000
      return true
    } catch (error) {
      queue.chunkBackpressure = true
      queue.chunkRetryAt = _nowMs() + queue.chunkRetryDelayMs
      queue.chunkRetryDelayMs = Math.min(30000, queue.chunkRetryDelayMs * 2)
      if (!isPushBackpressureError(error) || error?.message === 'QUEUE_ITEM_TOO_LARGE') report(error)
      return false
    }
  }

  async function removePushEventRecord (ownerPubkey, record) {
    const outboxes = await getPushOutboxes(ownerPubkey)
    if (!outboxes) return
    try {
      await outboxes.events.removeBy('id', record.id)
    } catch (error) {
      report(error)
    }
  }

  async function removePushChunkRecord (ownerPubkey, record) {
    const outboxes = await getPushOutboxes(ownerPubkey)
    if (!outboxes) return
    try {
      await outboxes.chunks.removeBy('id', record.id)
    } catch (error) {
      report(error)
    }
  }

  function hasPushLaneItems (queue, lane) {
    for (const record of queue.events.values()) {
      if (lane.priorities.includes(record.priority)) return true
    }
    for (const chunk of queue.chunks.values()) {
      if (lane.priorities.includes(chunk.priority)) return true
    }
    return false
  }

  function nextPushDueAtForLane (ownerPubkey, queue, lane) {
    if (queue.waitingForOnline) return Infinity
    const status = runtime.messenger?.readStatus?.()
    if ((queue.waitingForResume || status?.paused === true) &&
        !supportsCapacityPush(runtime.messenger, status)) return Infinity
    if (!pushRuntime(ownerPubkey)) return Infinity
    const now = _nowMs()
    if ((queue.retryAt || 0) > now) return hasPushLaneItems(queue, lane) ? queue.retryAt : Infinity
    let dueAt = Infinity
    let hasUnpersistedInLane = false
    let hasPersistedInLane = false
    let hasChunkInLane = false
    for (const record of queue.events.values()) {
      if (!lane.priorities.includes(record.priority)) continue
      if (!record.persisted) {
        hasUnpersistedInLane = true
        continue
      }
      hasPersistedInLane = true
      const readyAt = queue.readyAt[record.priority]
      if (Number.isFinite(readyAt)) dueAt = Math.min(dueAt, Math.max(now, readyAt))
    }
    if (queue.eventBackpressure && hasUnpersistedInLane) {
      dueAt = Math.min(dueAt, Math.max(now, queue.eventRetryAt || now))
    }
    for (const chunk of queue.chunks.values()) {
      if (!lane.priorities.includes(chunk.priority)) continue
      hasChunkInLane = true
      dueAt = Math.min(dueAt, Math.max(now, chunk.retryAt || 0))
    }
    if (queue.chunkBackpressure && !hasChunkInLane && hasPersistedInLane) {
      dueAt = Math.min(dueAt, Math.max(now, queue.chunkRetryAt || now))
    }
    return dueAt
  }

  function schedulePushLaneWake (ownerPubkey, queue, lane) {
    if (pushQueues.get(ownerPubkey) !== queue) return
    if (lane.flushing) {
      lane.rerun = true
      return
    }
    const now = _nowMs()
    const dueAt = nextPushDueAtForLane(ownerPubkey, queue, lane)
    if (!Number.isFinite(dueAt)) {
      clearPushLaneTimer(lane)
      return
    }
    let trailingDueAt = Infinity
    if (lane.name === 'background') {
      for (const priority of lane.priorities) {
        if (Number.isFinite(queue.readyAt[priority])) {
          trailingDueAt = Math.min(trailingDueAt, Math.max(now, queue.readyAt[priority]))
        }
      }
    }
    const extendsTrailingWindow = dueAt > lane.timerAt && dueAt === trailingDueAt
    if (lane.timer && lane.timerAt <= dueAt && !extendsTrailingWindow) return
    clearPushLaneTimer(lane)
    lane.cooling = true
    lane.timerAt = dueAt
    lane.timer = _setTimeout(async () => {
      lane.timer = null
      lane.timerAt = Infinity
      lane.cooling = false
      if (pushQueues.get(ownerPubkey) !== queue) return
      if (hasPushLaneItems(queue, lane)) {
        await flushPushLane(ownerPubkey, lane.name)
        if (!lane.timer && !queue.waitingForResume) schedulePushLaneWake(ownerPubkey, queue, lane)
      }
    }, Math.max(0, dueAt - now))
    lane.timer?.unref?.()
  }

  function schedulePushWake (ownerPubkey, queue, laneName = null) {
    if (pushQueues.get(ownerPubkey) !== queue) return
    if (queue.waitingForOnline) {
      clearPushTimer(queue)
      ensureOnlinePushWake()
      return
    }
    const status = runtime.messenger?.readStatus?.()
    if ((queue.waitingForResume || status?.paused === true) &&
        !supportsCapacityPush(runtime.messenger, status)) {
      parkPushQueue(ownerPubkey, queue)
      return
    }
    if (queue.waitingForResume) queue.waitingForResume = false
    if (laneName && queue.lanes[laneName]) {
      schedulePushLaneWake(ownerPubkey, queue, queue.lanes[laneName])
      return
    }
    schedulePushLaneWake(ownerPubkey, queue, queue.lanes.normal)
    schedulePushLaneWake(ownerPubkey, queue, queue.lanes.background)
  }

  function pushPriorityForEvent (ownerPubkey, event) {
    if (event?.kind !== PERSONAL_COPY) return 'lowest'
    const innerKind = personalCopyTag(event, 'k')
    if (innerKind === '34601') return 'lower'
    const context = personalCopyTag(event, 'c')
    if (emptyContextByOwner.has(ownerPubkey) &&
        context === emptyContextByOwner.get(ownerPubkey)) return 'lower'
    return 'normal'
  }

  function markPushPriorityReady (queue, priority) {
    const now = _nowMs()
    if (priority === 'normal') {
      queue.readyAt[priority] = now
      return
    }
    if (!Number.isFinite(queue.batchStartedAt[priority])) {
      queue.batchStartedAt[priority] = now
    }
    queue.batchQuietAt[priority] = now + PUSH_BATCH_WINDOW_MS
    queue.readyAt[priority] = Math.min(
      queue.batchStartedAt[priority] + PUSH_BATCH_MAX_WAIT_MS,
      queue.batchQuietAt[priority]
    )
  }

  async function restorePushQueue (ownerPubkey) {
    const queue = getPushQueue(ownerPubkey)
    await refreshPushOutboxes(ownerPubkey, queue)
    const outboxes = await getPushOutboxes(ownerPubkey)
    if (outboxes) await compactRestoredPushQueue(ownerPubkey, outboxes, queue)
    for (const record of queue.events.values()) {
      record.persisted = true
      markPushPriorityReady(queue, record.priority)
    }
    await recoverPendingPushEvents(ownerPubkey)
    if (queue.events.size || queue.chunks.size) schedulePushWake(ownerPubkey, queue)
  }

  async function recoverPendingPushEvents (ownerPubkey) {
    const queue = getPushQueue(ownerPubkey)
    if (queue.recovering) {
      queue.recoveryAgain = true
      return
    }
    queue.recovering = true
    queue.recoveryAgain = false
    try {
      const db = getDb(ownerPubkey)
      if (typeof db?.query !== 'function') return
      let cursor = pushCursorForOwner(ownerPubkey)
      if (cursor == null) {
        const restoredScores = [...queue.events.values()]
          .map(record => record.score)
          .filter(isSafeScore)
        if (restoredScores.length) {
          cursor = Math.max(...restoredScores)
        } else {
          const current = await db.query({ search: 'algo:sync sort:desc', limit: 1 })
          const baseline = normalizeScore(current?.meta?.firstScore ?? current?.meta?.lastScore)
          if (baseline == null) return
          await updatePushCursor(ownerPubkey, baseline)
          return
        }
      }

      for (let page = 0; page < 20; page++) {
        const response = await db.query(syncQuery(cursor, undefined, {
          limit: PUSH_RECOVERY_PAGE_SIZE
        }))
        const records = Array.isArray(response?.results) ? response.results : []
        if (!records.length) return
        const scores = Array.isArray(response?.meta?.scores) ? response.meta.scores : []
        let persisted = true
        let nextCursor = cursor
        for (let index = 0; index < records.length; index++) {
          const event = records[index]
          const score = normalizeScore(scores[index])
          if (score != null) nextCursor = Math.max(nextCursor, score)
          if (isRecentSyncEvent(event)) continue
          const ok = await queuePush(ownerPubkey, event, score)
          persisted = persisted && ok
        }
        const lastScore = normalizeScore(response?.meta?.lastScore)
        if (lastScore != null) nextCursor = Math.max(nextCursor, lastScore)
        if (!persisted) {
          queue.recoveryAgain = true
          return
        }
        if (nextCursor <= cursor) return
        await updatePushCursor(ownerPubkey, nextCursor)
        cursor = nextCursor
        if (records.length < PUSH_RECOVERY_PAGE_SIZE) return
      }
      queue.recoveryAgain = true
    } catch (error) {
      queue.recoveryAgain = true
      report(error)
    } finally {
      queue.recovering = false
    }
  }

  async function enqueuePushInMemory (ownerPubkey, event, priority, score = null) {
    const queue = getPushQueue(ownerPubkey)
    const id = normalizePubkey(event?.id)
    if (!id) return false
    const existing = queue.events.get(id)
    if (existing?.persisted) return true
    const record = {
      id,
      event,
      coalescingKey: pushEventCoalescingKey(event),
      priority,
      score: isSafeScore(score) ? score : null,
      addedAt: existing?.addedAt ?? _nowMs(),
      persisted: false
    }
    queue.events.set(id, record)
    const persisted = await persistPushEventRecord(ownerPubkey, queue, record)
    record.persisted = persisted
    if (!persisted) {
      queue.recoveryAgain = true
      return false
    }
    notifyRangeChanged(ownerPubkey, priority)
    markPushPriorityReady(queue, priority)
    const status = runtime.messenger?.readStatus?.()
    if (status?.paused === true && !supportsCapacityPush(runtime.messenger, status)) {
      parkPushQueue(ownerPubkey, queue)
      return true
    }
    schedulePushWake(ownerPubkey, queue, pushLaneNameForPriority(priority))
    return true
  }

  async function queuePush (ownerPubkey, event, score = null) {
    if (!normalizePubkey(event?.id)) return true
    if (isRecentSyncEvent(event)) {
      if (isSafeScore(score)) await updatePushCursor(ownerPubkey, score)
      return true
    }
    const priority = pushPriorityForEvent(ownerPubkey, event)
    return enqueuePushInMemory(ownerPubkey, event, priority, score)
  }

  async function retryUnpersistedPushEvents (ownerPubkey, queue) {
    if (!queue.eventBackpressure) return
    for (const record of queue.events.values()) {
      if (record.persisted) continue
      const persisted = await persistPushEventRecord(ownerPubkey, queue, record)
      record.persisted = persisted
      if (!persisted) return
      markPushPriorityReady(queue, record.priority)
    }
    queue.recoveryAgain = true
  }

  async function coalescePushChunkPair (ownerPubkey, queue, priorities = PUSH_PRIORITIES) {
    const chunks = [...queue.chunks.values()]
      .filter(chunk => priorities.includes(chunk.priority) && !queue.inFlightChunkIds.has(chunk.id))
      .sort((left, right) => pushRecordOrder(left, right) || left.index - right.index)
    for (let index = 0; index < chunks.length - 1; index++) {
      const first = chunks[index]
      const second = chunks[index + 1]
      if (!canCoalescePushChunks(first, second)) continue
      const eventIds = [...first.eventIds, ...second.eventIds]
      const jsonl = first.jsonl + second.jsonl
      const id = pushChunkIdempotencyKey(eventIds.map(eventId => ({ id: eventId })))
      if (id === first.id || id === second.id) continue
      const chunk = {
        id,
        channelPubkey: first.channelPubkey,
        receiverPubkeys: [...first.receiverPubkeys],
        eventIds,
        eventCount: eventIds.length,
        priority: first.priority,
        index: first.index,
        isLast: second.isLast,
        jsonl,
        bytes: encoder.encode(jsonl).byteLength,
        retryAt: 0,
        retryDelayMs: 1000,
        attempt: 0,
        addedAt: Math.min(first.addedAt, second.addedAt)
      }
      const persisted = await persistPushChunkRecord(ownerPubkey, queue, chunk)
      if (!persisted) return false
      queue.chunks.set(chunk.id, chunk)
      queue.chunks.delete(first.id)
      queue.chunks.delete(second.id)
      await removePushChunkRecord(ownerPubkey, first)
      await removePushChunkRecord(ownerPubkey, second)
      return true
    }
    return false
  }

  async function packPushPriority (ownerPubkey, queue, priority, target) {
    const rawRecords = [...queue.events.values()]
      .filter(record => record.persisted && record.priority === priority)
      .sort((left, right) => left.addedAt - right.addedAt)
    const latestByKey = new Map()
    for (const record of rawRecords) {
      if (!record.coalescingKey) continue
      const current = latestByKey.get(record.coalescingKey)
      if (!current || comparePushEventRecords(record, current) > 0) {
        latestByKey.set(record.coalescingKey, record)
      }
    }
    const records = rawRecords.filter(record =>
      !record.coalescingKey || latestByKey.get(record.coalescingKey) === record
    )
    const selected = new Set(records)
    const superseded = rawRecords.filter(record => !selected.has(record))
    if (!records.length) return true
    let persistedThroughScore = null
    for (const record of superseded) {
      if (queue.events.get(record.id) === record) queue.events.delete(record.id)
      if (isSafeScore(record.score)) {
        persistedThroughScore = persistedThroughScore == null
          ? record.score
          : Math.max(persistedThroughScore, record.score)
      }
      await removePushEventRecord(ownerPubkey, record)
    }
    let cursor = 0
    while (cursor < records.length) {
      const start = cursor
      let jsonl = ''
      let bytes = 0
      while (cursor < records.length && cursor - start < PUSH_EVENTS_PER_CHUNK) {
        const line = eventsToJsonl([records[cursor].event])
        const length = encoder.encode(line).length
        if (cursor > start && bytes + length > SYNC_BYTES_PER_CHUNK) break
        jsonl += line
        bytes += length
        cursor++
      }
      const chunkEvents = records.slice(start, cursor).map(record => record.event)
      const id = pushChunkIdempotencyKey(chunkEvents)
      const chunk = {
        id,
        channelPubkey: target.channelPubkey,
        receiverPubkeys: [...target.receiverPubkeys],
        eventIds: chunkEvents.map(event => event.id),
        eventCount: chunkEvents.length,
        priority,
        index: queue.nextChunkIndex++,
        isLast: cursor === records.length,
        jsonl,
        bytes,
        retryAt: 0,
        retryDelayMs: 1000,
        attempt: 0,
        addedAt: _nowMs()
      }
      const persisted = await persistPushChunkRecord(ownerPubkey, queue, chunk)
      if (!persisted) return false
      queue.chunks.set(chunk.id, chunk)
      for (const record of records.slice(start, cursor)) {
        if (queue.events.get(record.id) !== record) continue
        if (isSafeScore(record.score)) {
          persistedThroughScore = persistedThroughScore == null
            ? record.score
            : Math.max(persistedThroughScore, record.score)
        }
        queue.events.delete(record.id)
        await removePushEventRecord(ownerPubkey, record)
      }
    }
    if (persistedThroughScore != null) await updatePushCursor(ownerPubkey, persistedThroughScore)
    queue.readyAt[priority] = Infinity
    if (priority !== 'normal') {
      queue.batchStartedAt[priority] = Infinity
      queue.batchQuietAt[priority] = Infinity
    }
    return true
  }

  async function sendPushChunk (ownerPubkey, queue, target, chunk, capacityEgress = null) {
    const receiverPubkeys = chunk.receiverPubkeys.filter(pubkey =>
      target.receiverPubkeys.includes(pubkey)
    )
    if (!receiverPubkeys.length) {
      queue.chunks.delete(chunk.id)
      await removePushChunkRecord(ownerPubkey, chunk)
      return {
        removed: true,
        empty: true,
        relayAckCount: 0,
        reportCount: 0,
        failedReportCount: 0
      }
    }
    if (receiverPubkeys.length !== chunk.receiverPubkeys.length ||
        chunk.channelPubkey !== target.channelPubkey) {
      chunk = {
        ...chunk,
        channelPubkey: target.channelPubkey,
        receiverPubkeys
      }
      const persisted = await persistPushChunkRecord(ownerPubkey, queue, chunk)
      if (!persisted) return { paused: true }
      queue.chunks.set(chunk.id, chunk)
    }
    const payload = {
      index: chunk.index,
      isLast: chunk.isLast,
      jsonl: chunk.jsonl
    }
    if (chunk.priority !== 'normal') payload.priority = chunk.priority
    const result = await target.messenger.yell({
      channelPubkey: target.channelPubkey,
      receiverPubkeys,
      code: NOSTRDB_SYNC_PUSH_CODE,
      payload,
      idempotencyKey: chunk.id,
      useBulkPacing: chunk.priority !== 'normal',
      ...(capacityEgress ? { capacityEgress: capacityEgress.token } : {})
    })
    const reports = Array.isArray(result?.delivery?.reports) ? result.delivery.reports : []
    const relayAckCount = publicationAckCount(result)
    const failedReportCount = reports.filter(report => report?.success !== true).length
    if (relayAckCount <= 0) {
      const error = await publicationErrorFromResult(
        result,
        'SYNC_PUSH_PUBLICATION_FAILED'
      ) || Object.assign(new Error('SYNC_PUSH_PUBLICATION_FAILED'), {
        code: 'SYNC_PUSH_PUBLICATION_FAILED'
      })
      error.relayAckCount = 0
      error.reportCount = reports.length
      error.failedReportCount = failedReportCount
      throw error
    }
    queue.chunks.delete(chunk.id)
    await removePushChunkRecord(ownerPubkey, chunk)
    return {
      removed: true,
      relayAckCount,
      reportCount: reports.length,
      failedReportCount
    }
  }

  async function flushPushLane (ownerPubkey, laneName) {
    const queue = pushQueues.get(ownerPubkey)
    const lane = queue?.lanes?.[laneName]
    if (!queue || !lane) return
    if (queue.waitingForOnline) {
      ensureOnlinePushWake()
      return
    }
    const target = pushRuntime(ownerPubkey)
    if (!target) return
    const status = target.messenger.readStatus?.()
    if ((queue.waitingForResume || status?.paused === true) &&
        !supportsCapacityPush(target.messenger, status)) {
      parkPushQueue(ownerPubkey, queue)
      return
    }
    queue.waitingForResume = false
    if (lane.flushing) {
      lane.rerun = true
      return
    }

    const current = () => pushQueues.get(ownerPubkey) === queue && runtime.messenger === target.messenger
    lane.flushing = true
    if (laneName === 'normal') queue.normalBusy = true
    const flushStartedAt = _performanceNow()
    let publishedBytes = 0
    let sentChunks = 0
    let capacityEgress = null
    try {
      if (isCapacityOnlyPause(status)) {
        capacityEgress = target.messenger.createCapacityEgress()
        if (!capacityEgress?.token || typeof capacityEgress.release !== 'function') {
          throw new Error('INVALID_CAPACITY_EGRESS')
        }
      }
      await serializeQueueOutboxOp(queue, async () => {
        if (!current()) return
        await refreshPushOutboxes(ownerPubkey, queue)
        await retryUnpersistedPushEvents(ownerPubkey, queue)
        const now = _nowMs()
        if ((queue.retryAt || 0) <= now) {
          const canPack = !queue.chunkBackpressure || queue.chunkRetryAt <= now
          if (canPack) {
            for (const priority of lane.priorities) {
              if (!current()) return
              if (queue.readyAt[priority] > now) continue
              const packed = await packPushPriority(ownerPubkey, queue, priority, target)
              if (!packed) break
            }
          }
        }
        if (current()) await coalescePushChunkPair(ownerPubkey, queue, lane.priorities)
      })
      if (!current()) return
      const chunks = [...queue.chunks.values()]
        .filter(chunk => lane.priorities.includes(chunk.priority) && !queue.inFlightChunkIds.has(chunk.id))
        .sort((left, right) => pushRecordOrder(left, right) || left.index - right.index)
      for (const chunk of chunks) {
        if (!current()) return
        if (laneName === 'background') {
          await yieldPushBackgroundForNormal(ownerPubkey, queue)
          if (!current()) return
        }
        if (!queue.chunks.has(chunk.id) || queue.inFlightChunkIds.has(chunk.id)) continue
        const currentStatus = target.messenger.readStatus?.()
        if (currentStatus?.paused === true &&
            !supportsCapacityPush(target.messenger, currentStatus)) {
          parkPushQueue(ownerPubkey, queue)
          break
        }
        if ((queue.retryAt || 0) > _nowMs()) break
        if ((chunk.retryAt || 0) > _nowMs()) continue
        const startedAt = runtime.debug ? _performanceNow() : 0
        queue.inFlightChunkIds.add(chunk.id)
        try {
          const result = await sendPushChunk(ownerPubkey, queue, target, chunk, capacityEgress)
          if (result.paused) break
          sentChunks++
          publishedBytes += chunk.bytes
          if (laneName === 'normal') {
            queue.normalCompletedCount++
            notifyPushNormalProgress(queue)
          }
          emitDebug(runtime.debug, 'push-chunk', {
            code: NOSTRDB_SYNC_PUSH_CODE,
            priority: chunk.priority,
            chunkIndex: chunk.index,
            eventCount: chunk.eventCount,
            bytes: chunk.bytes,
            elapsedMs: Math.max(0, Math.round(_performanceNow() - startedAt)),
            outcome: result.empty ? 'dropped-no-recipients' : 'published',
            ...(capacityEgress ? { capacityEgress: true } : {}),
            relayAckCount: result.relayAckCount,
            reportCount: result.reportCount,
            failedReportCount: result.failedReportCount
          })
        } catch (error) {
          if (!current()) return
          const failedAt = _nowMs()
          const advisedRetryAt = publicationRetryAt(error, failedAt)
          const retryWhenOnline = error?.retryWhenOnline === true
          const retryWhenAvailable = error?.retryWhenAvailable === true
          const failedChunk = queue.chunks.get(chunk.id) || chunk
          const retryDelayMs = Math.min(30000, Math.max(1000, failedChunk.retryDelayMs || 1000))
          const retryAt = retryWhenOnline
            ? advisedRetryAt
            : advisedRetryAt || failedAt + retryDelayMs
          emitDebug(runtime.debug, 'push-chunk', {
            code: NOSTRDB_SYNC_PUSH_CODE,
            priority: chunk.priority,
            chunkIndex: chunk.index,
            eventCount: chunk.eventCount,
            bytes: chunk.bytes,
            elapsedMs: Math.max(0, Math.round(_performanceNow() - startedAt)),
            outcome: 'failed',
            errorCode: debugToken(error?.code) || debugToken(error?.name) || 'UNKNOWN',
            retryAt,
            retryAfterMs: Math.max(0, retryAt - failedAt),
            retryWhenOnline,
            retryWhenAvailable,
            ...(capacityEgress ? { capacityEgress: true } : {}),
            relayAckCount: error?.relayAckCount || 0,
            reportCount: error?.reportCount || 0,
            failedReportCount: error?.failedReportCount || 0
          })
          if (messengerPausedError(error)) {
            parkPushQueue(ownerPubkey, queue, error)
          } else if (retryWhenOnline) {
            queue.waitingForOnline = true
            queue.waitingForResume = false
            queue.retryAt = advisedRetryAt
            clearPushTimer(queue)
            ensureOnlinePushWake()
          } else {
            const nextChunk = {
              ...failedChunk,
              retryAt,
              retryDelayMs: Math.min(
                30000,
                Math.max(retryDelayMs * 2, Math.max(1000, retryAt - failedAt))
              ),
              attempt: (failedChunk.attempt || 0) + 1
            }
            const persisted = await persistPushChunkRecord(ownerPubkey, queue, nextChunk)
            if (!persisted) {
              queue.retryAt = retryAt
              report(error)
              break
            }
            if (queue.chunks.has(failedChunk.id)) queue.chunks.set(nextChunk.id, nextChunk)
            report(error)
            continue
          }
          break
        } finally {
          queue.inFlightChunkIds.delete(chunk.id)
        }
      }
      if (current() && !queue.chunks.size && !queue.events.size) {
        queue.retryAt = 0
        queue.waitingForOnline = false
        releaseOnlinePushWake()
      }
      if (current() && !queue.waitingForOnline && queue.chunks.size && (queue.retryAt || 0) <= _nowMs()) {
        queue.retryAt = _nowMs()
      }
      if (current() && (sentChunks > 0 || publishedBytes > 0)) {
        emitDebug(runtime.debug, 'push', {
          lane: laneName,
          receiverCount: target.receiverPubkeys.length,
          chunkCount: sentChunks,
          bytes: publishedBytes,
          elapsedMs: Math.max(0, Math.round(_performanceNow() - flushStartedAt))
        })
      } else if (current()) {
        pushStats.idleWakeCount++
        pushStats.idleWakeMs += Math.max(0, Math.round(_performanceNow() - flushStartedAt))
        pushStats.lastIdleWakeAt = _nowMs()
      }
    } finally {
      capacityEgress?.release()
      lane.flushing = false
      const rerun = lane.rerun
      lane.rerun = false
      if (laneName === 'normal') {
        queue.normalBusy = false
        notifyPushNormalProgress(queue)
      }
      if (pushQueues.get(ownerPubkey) === queue) {
        if (rerun) {
          Promise.resolve().then(() => flushPushLane(ownerPubkey, laneName)).catch(report)
        } else {
          if (queue.recoveryAgain && !queue.eventBackpressure) {
            queue.recoveryAgain = false
            Promise.resolve().then(() => recoverPendingPushEvents(ownerPubkey)).catch(report)
          }
          schedulePushLaneWake(ownerPubkey, queue, lane)
        }
      }
    }
  }

  function stopSubscription (ownerPubkey, { removePending = false } = {}) {
    const sub = subscriptions.get(ownerPubkey)
    if (sub) {
      sub.stopped = true
      sub.iterator?.return?.().catch?.(() => {})
      subscriptions.delete(ownerPubkey)
    }
    if (removePending) clearPushOwner(ownerPubkey).catch(report)
  }

  async function clearPushOwner (ownerPubkey) {
    const queue = pushQueues.get(ownerPubkey)
    pushQueues.delete(ownerPubkey)
    if (queue) {
      clearPushTimer(queue)
      queue.normalBusy = false
      notifyPushNormalProgress(queue)
    }
    releaseOnlinePushWake()
    const outboxes = pushOutboxes.get(ownerPubkey)
    pushOutboxes.delete(ownerPubkey)
    try {
      if (outboxes) {
        const current = await outboxes
        await Promise.all([
          current.events.clear(),
          current.chunks.clear()
        ])
        await Promise.all([
          current.events.close?.(),
          current.chunks.close?.()
        ])
      }
    } finally {
      await clearPushCursor(ownerPubkey)
    }
  }

  function startSubscription (ownerPubkey) {
    if (subscriptions.has(ownerPubkey)) return
    let iterator
    try {
      const iterable = getDb(ownerPubkey).subscribe({ search: 'algo:sync sort:asc' }, { scheduled: false })
      iterator = iterable?.[Symbol.asyncIterator]?.() || iterable
    } catch (err) {
      report(err)
      return
    }
    if (!iterator?.next) return

    const sub = { iterator, stopped: false }
    subscriptions.set(ownerPubkey, sub)
    ;(async () => {
      try {
        try {
          await restorePushQueue(ownerPubkey)
        } catch (error) {
          report(error)
        }
        for await (const item of iterator) {
          if (sub.stopped) break
          if (item?.type === 'event') await queuePush(ownerPubkey, item.event, item.meta?.score)
        }
      } catch (err) {
        if (!sub.stopped) report(err)
      } finally {
        if (subscriptions.get(ownerPubkey) === sub) subscriptions.delete(ownerPubkey)
      }
    })()
  }

  function pruneState ({ ownerPubkeys = new Set(), trustedByPubkey = new Map() } = {}) {
    const owners = ownerPubkeys instanceof Set ? ownerPubkeys : new Set(ownerPubkeys || [])
    const peers = new Set(trustedByPubkey?.keys?.() || [])
    const cutoff = _nowMs() - STATE_PRUNE_MS
    const state = getState()
    if (isPlainObject(state.owners)) {
      for (const ownerPubkey of Object.keys(state.owners)) {
        if (!owners.has(ownerPubkey)) {
          delete state.owners[ownerPubkey]
          continue
        }
        const owner = state.owners[ownerPubkey]
        for (const peerPubkey of Object.keys(owner)) {
          const entry = owner[peerPubkey]
          if (!peers.has(peerPubkey) || (entry.updatedAt || 0) < cutoff) delete owner[peerPubkey]
        }
        if (Object.keys(owner).length === 0) delete state.owners[ownerPubkey]
      }
    }
    if (isPlainObject(state.appBackfills)) {
      for (const ownerPubkey of Object.keys(state.appBackfills)) {
        if (!owners.has(ownerPubkey)) {
          delete state.appBackfills[ownerPubkey]
          continue
        }
        const apps = state.appBackfills[ownerPubkey]
        for (const [key, app] of Object.entries(apps)) {
          if (!normalizeAppId(app?.appId) && !appIdFromStateKey(key)) {
            delete apps[key]
            continue
          }
          const appPeers = isPlainObject(app.peers) ? app.peers : {}
          for (const peerPubkey of Object.keys(appPeers)) {
            const entry = appPeers[peerPubkey]
            if (!peers.has(peerPubkey) || (entry.updatedAt || 0) < cutoff) delete appPeers[peerPubkey]
          }
          const hasFreshRequest = (app.updatedAt || app.requestedAt || 0) >= cutoff
          if (!hasFreshRequest && Object.keys(appPeers).length === 0) delete apps[key]
          else app.peers = appPeers
        }
        if (Object.keys(apps).length === 0) delete state.appBackfills[ownerPubkey]
      }
    }
    if (isPlainObject(state.exchanges)) {
      for (const [ownerPubkey, peerEntries] of Object.entries(state.exchanges)) {
        if (!owners.has(ownerPubkey)) {
          delete state.exchanges[ownerPubkey]
          continue
        }
        for (const [peerPubkey, entries] of Object.entries(peerEntries || {})) {
          if (!peers.has(peerPubkey)) {
            delete peerEntries[peerPubkey]
            continue
          }
          for (const [key, record] of Object.entries(entries || {})) {
            const expiresAt = Number.isSafeInteger(record?.expiresAt) ? record.expiresAt : 0
            if ((!expiresAt || expiresAt + EXCHANGE_EXPIRY_GRACE_MS < _nowMs()) &&
                (record?.updatedAt || 0) < cutoff) {
              delete entries[key]
            }
          }
          if (!Object.keys(entries || {}).length) delete peerEntries[peerPubkey]
        }
        if (!Object.keys(peerEntries || {}).length) delete state.exchanges[ownerPubkey]
      }
      if (!Object.keys(state.exchanges).length) delete state.exchanges
    }
    if (isPlainObject(state.pushCursors)) {
      for (const ownerPubkey of Object.keys(state.pushCursors)) {
        if (!owners.has(ownerPubkey)) delete state.pushCursors[ownerPubkey]
      }
      if (!Object.keys(state.pushCursors).length) delete state.pushCursors
    }
    setState(state, {
      replaceKeys: ['owners', 'appBackfills', 'exchanges', 'pushCursors']
    })
  }

  function nextRetryAt (context = runtime) {
    const state = getState()
    let next = Infinity
    const include = (ownerPubkey, peerPubkey, pendingState) => {
      const pending = pendingState?.pending
      if (!pending) return
      if (publishingAsks.has(pendingAskPublicationKey(ownerPubkey, peerPubkey, pendingState))) return
      const publicationState = pendingPublicationState(pending)
      if (publicationState === 'published') return
      if (publicationState === 'waitingForResume' && !(pending.nextRetryAt > 0)) return
      next = Math.min(next, pending.nextRetryAt || Infinity)
    }
    for (const [ownerPubkey, owner] of Object.entries(state.owners || {})) {
      if (!isOwnerReady(ownerPubkey, context)) continue
      for (const [peerPubkey, entry] of Object.entries(owner || {})) {
        if (entry?.pending) {
          include(ownerPubkey, peerPubkey, {
            lane: 'history',
            appId: '',
            pending: entry.pending
          })
        }
        if (entry?.recent?.pending) {
          include(ownerPubkey, peerPubkey, {
            lane: 'recent',
            appId: '',
            pending: entry.recent.pending
          })
        }
      }
    }
    for (const [ownerPubkey, apps] of Object.entries(state.appBackfills || {})) {
      if (!isOwnerReady(ownerPubkey, context)) continue
      for (const [key, app] of Object.entries(apps || {})) {
        const appId = normalizeAppId(app?.appId) || appIdFromStateKey(key)
        for (const [peerPubkey, entry] of Object.entries(app?.peers || {})) {
          if (!entry?.pending) continue
          include(ownerPubkey, peerPubkey, {
            lane: 'app-backfill',
            appId,
            pending: entry.pending
          })
        }
      }
    }
    return Number.isFinite(next) ? next : 0
  }

  function scheduleRetrySweep (context = runtime) {
    context = backgroundContext(context)
    if (retryTimer) _clearTimeout?.(retryTimer)
    retryTimer = null
    const next = nextRetryAt(context)
    if (!next) return
    retryTimer = _setTimeout(() => {
      retryTimer = null
      retryDueRequests(context).catch(report)
    }, Math.max(0, next - _nowMs()))
    retryTimer?.unref?.()
  }

  async function retryDueRequests (context = runtime, { force = false, resume = false, apps = true } = {}) {
    const state = getState()
    const now = _nowMs()
    const due = []
    const include = (ownerPubkey, peerPubkey, pendingState) => {
      const pending = pendingState.pending
      if (publishingAsks.has(pendingAskPublicationKey(ownerPubkey, peerPubkey, pendingState))) return
      const publicationState = pendingPublicationState(pending)
      if (publicationState === 'published') return
      if (resume) {
        if (publicationState !== 'waitingForResume') return
        if (pending.nextRetryAt > now) return
      } else if (!force &&
          (!pending.nextRetryAt || pending.nextRetryAt > now)) {
        return
      }
      if (!resume && publicationState === 'waitingForResume' &&
          pending.nextRetryAt > now) return
      due.push({ ownerPubkey, peerPubkey, pendingState, publicationState })
    }

    for (const [ownerPubkey, owner] of Object.entries(state.owners || {})) {
      if (context.ownerPubkeys instanceof Set && !context.ownerPubkeys.has(ownerPubkey)) continue
      for (const [peerPubkey, entry] of Object.entries(owner || {})) {
        if (entry?.pending) {
          include(ownerPubkey, peerPubkey, {
            lane: 'history',
            entry,
            pending: entry.pending,
            appId: ''
          })
        }
        if (entry?.recent?.pending) {
          include(ownerPubkey, peerPubkey, {
            lane: 'recent',
            entry,
            pending: entry.recent.pending,
            appId: ''
          })
        }
      }
    }
    if (apps) {
      for (const [ownerPubkey, appStates] of Object.entries(state.appBackfills || {})) {
        if (context.ownerPubkeys instanceof Set && !context.ownerPubkeys.has(ownerPubkey)) continue
        for (const [key, app] of Object.entries(appStates || {})) {
          const appId = normalizeAppId(app?.appId) || appIdFromStateKey(key)
          if (!appId) continue
          for (const [peerPubkey, entry] of Object.entries(app?.peers || {})) {
            if (!entry?.pending) continue
            include(ownerPubkey, peerPubkey, {
              lane: 'app-backfill',
              app,
              entry,
              pending: entry.pending,
              appId
            })
          }
        }
      }
    }
    for (const item of due) {
      const reason = resume
        ? 'resume'
        : item.publicationState === 'unconfirmed'
          ? 'unconfirmed-retry'
          : item.publicationState === 'offline'
            ? 'offline-retry'
            : 'resume-retry'
      await publishPendingAsk({
        ownerPubkey: item.ownerPubkey,
        peerPubkey: item.peerPubkey,
        lane: item.pendingState.lane,
        appId: item.pendingState.appId,
        requestId: item.pendingState.pending.requestId,
        context,
        reason,
        incrementAttempt: true
      })
    }
    scheduleRetrySweep(context)
    scheduleExchangeMaintenance(context)
  }

  function hasWaitingForResume (state = getState()) {
    for (const owner of Object.values(state.owners || {})) {
      for (const entry of Object.values(owner || {})) {
        if (pendingIsWaitingForResume(entry?.pending) ||
            pendingIsWaitingForResume(entry?.recent?.pending)) return true
      }
    }
    for (const apps of Object.values(state.appBackfills || {})) {
      for (const app of Object.values(apps || {})) {
        for (const entry of Object.values(app?.peers || {})) {
          if (pendingIsWaitingForResume(entry?.pending)) return true
        }
      }
    }
    return false
  }

  function appBackfillDebugSnapshot (state = getState()) {
    const counts = {
      active: 0,
      stalled: 0,
      bestEffortComplete: 0,
      complete: 0
    }
    const settledReasons = {}
    const incrementReason = reason => {
      const token = debugToken(reason) || 'unknown'
      settledReasons[token] = (settledReasons[token] || 0) + 1
    }
    for (const apps of Object.values(state.appBackfills || {})) {
      for (const app of Object.values(apps || {})) {
        for (const entry of Object.values(app?.peers || {})) {
          if (!appBackfillIsSettled(entry)) {
            counts.active++
            continue
          }
          if (entry.backfillState === 'stalled') counts.stalled++
          else if (entry.backfillState === 'best-effort-complete') counts.bestEffortComplete++
          else counts.complete++
          incrementReason(entry.settledReason || 'completed')
        }
      }
    }
    return { counts, settledReasons }
  }

  async function resumeAfterPause (context = runtime) {
    runtime = { ...runtime, ...context }
    const pushes = []
    for (const [ownerPubkey, queue] of pushQueues) {
      clearPushTimer(queue)
      queue.waitingForResume = false
      queue.resumePending = false
      const status = runtime.messenger?.readStatus?.()
      if (status?.paused === true && !supportsCapacityPush(runtime.messenger, status)) {
        parkPushQueue(ownerPubkey, queue)
        continue
      }
      if ((queue.retryAt || 0) > _nowMs()) {
        schedulePushWake(ownerPubkey, queue)
        continue
      }
      queue.retryAt = 0
      if (queue.events.size > 0 || queue.chunks.size > 0) {
        for (const laneName of ['normal', 'background']) {
          const lane = queue.lanes[laneName]
          if (!hasPushLaneItems(queue, lane)) continue
          if (lane.flushing) {
            lane.rerun = true
            queue.resumePending = true
          } else {
            pushes.push(flushPushLane(ownerPubkey, laneName).catch(report))
          }
        }
      }
    }
    await Promise.all(pushes)
    await retryDueRequests(runtime, { resume: true, apps: false })
    await processAppBackfills(runtime, { resume: true, reason: 'resume' })
    scheduleRetrySweep(runtime)
    scheduleExchangeMaintenance(runtime, { immediate: true })
  }

  function ensureSubscriptions (context = {}) {
    runtime = { ...runtime, ...context }
    emptyContextByOwner.clear()
    for (const [ownerPubkey, value] of context.emptyPersonalCopyContextByOwner || []) {
      emptyContextByOwner.set(ownerPubkey, value)
    }
    const owners = runtime.ownerPubkeys instanceof Set ? runtime.ownerPubkeys : new Set(runtime.ownerPubkeys || [])
    for (const ownerPubkey of [...subscriptions.keys()]) {
      if (!owners.has(ownerPubkey)) stopSubscription(ownerPubkey, { removePending: true })
    }
    for (const ownerPubkey of [...pushQueues.keys()]) {
      if (!owners.has(ownerPubkey)) clearPushOwner(ownerPubkey).catch(report)
    }
    for (const ownerPubkey of owners) startSubscription(ownerPubkey)
    for (const [ownerPubkey, queue] of pushQueues) {
      if (queue.events.size || queue.chunks.size) schedulePushWake(ownerPubkey, queue)
    }
    pruneState({ ownerPubkeys: owners, trustedByPubkey: runtime.trustedByPubkey })
    if (runtime.messenger?.readStatus?.().paused === false && hasWaitingForResume()) {
      resumeAfterPause(runtime).catch(report)
    }
    processAppBackfills(runtime, { reason: 'initial' }).catch(report)
    scheduleRetrySweep(runtime)
    migratePendingExchanges(runtime)
      .then(async () => {
        await refreshLaneModes(runtime, { wake: false })
        scheduleExchangeMaintenance(runtime)
      })
      .catch(report)
  }

  function stop () {
    for (const ownerPubkey of [...subscriptions.keys()]) stopSubscription(ownerPubkey)
    const queues = [...pushQueues.values()]
    pushQueues.clear()
    for (const queue of queues) {
      clearPushTimer(queue)
      queue.normalBusy = false
      notifyPushNormalProgress(queue)
    }
    for (const outboxes of pushOutboxes.values()) {
      Promise.resolve(outboxes).then(({ events, chunks }) => Promise.all([
        events.close?.(),
        chunks.close?.()
      ])).catch(report)
    }
    pushOutboxes.clear()
    emptyContextByOwner.clear()
    if (retryTimer) _clearTimeout?.(retryTimer)
    retryTimer = null
    releaseOnlinePushWake()
    stopExchangeMaintenance()
    appBackfillProcessGeneration += 1
    appBackfillProcessTail = Promise.resolve()
    pendingAppBackfillProcess = null
    runtime = {}
  }

  return {
    announceRange,
    handleMessage,
    ensureSubscriptions,
    refreshLaneModes,
    resumeAfterPause,
    requestAppBackfill,
    processAppBackfills,
    queuePush,
    runExchangeMaintenance,
    stop,
    getDebugSnapshot: () => ({
      askStats: askStatsSnapshot(),
      appBackfills: appBackfillDebugSnapshot(),
      push: { ...pushStats },
      exchange: { ...exchangeStats }
    }),
    _getState: getState
  }
}
