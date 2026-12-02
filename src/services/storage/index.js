import { run } from 'libp2r2p/idb'

const DATABASE_NAME = 'ez-vault'
const DATABASE_VERSION = 1
const ACCOUNTS_STORE = 'accounts'
const STATE_STORE = 'state'
const MESSENGER_LOG_STORE = 'messengerLog'
const REVOCATION_ROTATIONS_STORE = 'revocationRotations'
const NOSTRDB_SYNC_STORE = 'nostrDbSync'
const LOG_USAGE_KEY = 'messenger-log:usage'

/*
IndexedDB schema, shared by the ez-vault application:

database "ez-vault", version 1

PrivateMessenger additionally owns the separate identity/device-scoped
`libp2r2p:private-messenger:<pubkey>:pending-decryption:idb-queue` database.
It has the library's items/state schema, 16 MiB FIFO ciphertext-only budget,
persisted MAC-attempt counts and no per-item TTL. Channel/identity cleanup is
owned by libp2r2p; content-key changes never clear pending ciphertext.

accounts, keyPath "pubkey"
  pubkey          account public key
  type            "nsec", "npub", or "bunker"
  bunker          optional persistent bunker URL
  name/picture/about  resolved profile presentation (may be provisional)
  profileEvent    optional latest signed kind 0 event
  relayListEvent  optional latest kind 10002 event
  writeRelays     resolved NIP-65 write relay URLs
  __order         internal account-list position; removed from records returned to callers

state, keyPath "key"
  key    state record name
  value  passkey metadata, encrypted vault/sidecars, mutation journal,
         refresh timestamps, hints, or the messenger-log byte counter

  ez-vault:content-keys is an encrypted array of { ownerPubkey, seckey, createdAt }.
  Active selection: greatest createdAt, then smallest derived pubkey. Rotations
  retain history; retention removes only historical keys older than 45 days and
  always protects the active key. Announcements are not persisted in NostrDB.

  ez-vault:sync-quarantine:v1 is one encrypted bounded quarantine/retry state.
  It retains structurally incompatible data-bearing sync messages for replay
  after the decoder version changes. No plaintext payload or identity metadata
  is stored outside the sealed state value.

  ez-vault:trusted-signer-sync:content-key-asks:v1 stores public content-key
  request coordinates, exact requested sets and retry deadlines. It never
  stores secrets, payloads or ciphertext.

revocationRotations, keyPath "key"
  key    stable rotation-intent coordinate
  value  content-key rotation intent and retry state

nostrDbSync, keyPath "key"
  key    sync-controller state record name
  value  evolving normalized NostrDB sync state
         state.pushCursors maps owner pubkeys to the last NostrDB sync score
         durably admitted to the per-owner push outbox

messengerLog, keyPath "id", autoIncrement
  id        monotonically assigned log entry id
  appKey    per-app retention bucket, or "launcher"
  pubkey    optional account public key associated with the operation
  ts        operation timestamp in seconds
  byteSize  logical serialized size used by the global log budget
  sealed    optional encrypted JSON containing sensitive params/result
  ...       non-sensitive operation metadata such as method, status, and app identity

messengerLog indexes
  byApp     [appKey, id]
  byPubkey  pubkey
*/

/*
NostrDB push durability uses two additional reject-policy IDB queues per owner:

  ez-vault:trusted-signer-sync:nostrdb-push:v1:events:<owner>:idb-queue
    source records awaiting priority packing; unique id, 32 MiB logical cap

  ez-vault:trusted-signer-sync:nostrdb-push-chunks:v1:<owner>:idb-queue
    packed JSONL, receiver snapshot, priority and idempotency key; unique id,
    16 MiB logical cap

A chunk is removed only after publication acceptance. Source records are
removed only after their packed chunk is durable. Account removal clears both.
*/

const textEncoder = new TextEncoder()

let factory = null
let dbPromise = null
let readyPromise = null
let database = null
let storageClosed = false
let mutationTail = Promise.resolve()
let accountCache = []
let messengerLogHasEntries = null
const stateCache = new Map()
const recordCaches = new Map([
  [REVOCATION_ROTATIONS_STORE, []],
  [NOSTRDB_SYNC_STORE, []]
])

function deferred () {
  let resolve
  let reject
  const promise = new Promise((_resolve, _reject) => {
    resolve = _resolve
    reject = _reject
  })
  return { promise, resolve, reject }
}

function transactionDone (tx) {
  const pending = deferred()
  tx.oncomplete = () => pending.resolve()
  tx.onabort = () => pending.reject(tx.error || new Error('IDB_TRANSACTION_ABORTED'))
  tx.onerror = () => pending.reject(tx.error || new Error('IDB_TRANSACTION_FAILED'))
  return pending.promise
}

function clone (value) {
  return value === undefined ? undefined : structuredClone(value)
}

function openDatabase (indexedDB) {
  if (!indexedDB?.open) return Promise.reject(new Error('IDB_UNAVAILABLE'))
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DATABASE_NAME, DATABASE_VERSION)
    request.onerror = () => reject(request.error || new Error('IDB_OPEN_FAILED'))
    request.onblocked = () => reject(new Error('IDB_DATABASE_BLOCKED'))
    request.onupgradeneeded = () => {
      const db = request.result
      if (!db.objectStoreNames.contains(ACCOUNTS_STORE)) {
        db.createObjectStore(ACCOUNTS_STORE, { keyPath: 'pubkey' })
      }
      if (!db.objectStoreNames.contains(STATE_STORE)) {
        db.createObjectStore(STATE_STORE, { keyPath: 'key' })
      }
      if (!db.objectStoreNames.contains(REVOCATION_ROTATIONS_STORE)) {
        db.createObjectStore(REVOCATION_ROTATIONS_STORE, { keyPath: 'key' })
      }
      if (!db.objectStoreNames.contains(NOSTRDB_SYNC_STORE)) {
        db.createObjectStore(NOSTRDB_SYNC_STORE, { keyPath: 'key' })
      }
      if (!db.objectStoreNames.contains(MESSENGER_LOG_STORE)) {
        const log = db.createObjectStore(MESSENGER_LOG_STORE, { keyPath: 'id', autoIncrement: true })
        log.createIndex('byApp', ['appKey', 'id'])
        log.createIndex('byPubkey', 'pubkey')
      }
    }
    request.onsuccess = () => {
      const db = request.result
      db.onversionchange = () => db.close()
      resolve(db)
    }
  })
}

async function transaction (storeNames, mode, work) {
  const db = await ensureDatabase()
  const tx = db.transaction(storeNames, mode)
  // Completion handlers are attached before any request is issued. Code in
  // `work` may await only IndexedDB requests belonging to this transaction.
  const done = transactionDone(tx)
  try {
    const result = await work(tx)
    await done
    return result
  } catch (err) {
    try { tx.abort() } catch {}
    try { await done } catch {}
    throw err
  }
}

function storageClosedError () {
  return new Error('STORAGE_CLOSED')
}

function ensureDatabase () {
  if (storageClosed) return Promise.reject(storageClosedError())
  if (!dbPromise) {
    dbPromise = openDatabase(factory).then(db => {
      if (storageClosed) {
        db.close()
        throw storageClosedError()
      }
      database = db
      return db
    })
  }
  return dbPromise
}

function enqueueMutation (operation) {
  const pending = mutationTail.then(operation)
  mutationTail = pending.catch(() => {})
  return pending
}

function cleanAccountRecord (record) {
  if (!record?.pubkey) return null
  const account = clone(record)
  delete account.__order
  return account
}

export function initializeStorage ({ indexedDB = globalThis.indexedDB } = {}) {
  if (storageClosed) return Promise.reject(storageClosedError())
  if (readyPromise) {
    if (factory !== indexedDB) throw new Error('IDB_FACTORY_ALREADY_SELECTED')
    return readyPromise
  }
  factory = indexedDB
  readyPromise = (async () => {
    await ensureDatabase()
    const snapshot = await transaction([ACCOUNTS_STORE, STATE_STORE, REVOCATION_ROTATIONS_STORE, NOSTRDB_SYNC_STORE], 'readonly', async tx => {
      const accounts = (await run('getAll', [], ACCOUNTS_STORE, null, { tx })).result
      const state = (await run('getAll', [], STATE_STORE, null, { tx })).result
      const revocations = (await run('getAll', [], REVOCATION_ROTATIONS_STORE, null, { tx })).result
      const nostrDbSync = (await run('getAll', [], NOSTRDB_SYNC_STORE, null, { tx })).result
      return { accounts, state, revocations, nostrDbSync }
    })
    accountCache = snapshot.accounts
      .sort((left, right) => (left.__order || 0) - (right.__order || 0))
      .map(cleanAccountRecord)
      .filter(Boolean)
    stateCache.clear()
    for (const record of snapshot.state) stateCache.set(record.key, clone(record.value))
    recordCaches.set(REVOCATION_ROTATIONS_STORE, clone(snapshot.revocations))
    recordCaches.set(NOSTRDB_SYNC_STORE, clone(snapshot.nostrDbSync))
    return true
  })()
  return readyPromise
}

export function listAccounts () {
  return clone(accountCache)
}

export async function mutateAccounts (mutator) {
  if (typeof mutator !== 'function') throw new TypeError('ACCOUNT_MUTATOR_REQUIRED')
  await initializeStorage()
  return enqueueMutation(async () => {
    // The caller runs before the transaction opens, so it cannot accidentally
    // auto-commit an IDB transaction by awaiting unrelated work.
    const mutation = mutator(clone(accountCache)) || {}
    if (typeof mutation?.then === 'function') throw new TypeError('ACCOUNT_MUTATOR_MUST_BE_SYNCHRONOUS')
    const next = (Array.isArray(mutation.accounts) ? mutation.accounts : [])
      .map(cleanAccountRecord)
      .filter(Boolean)
    await transaction([ACCOUNTS_STORE], 'readwrite', async tx => {
      await run('clear', [], ACCOUNTS_STORE, null, { tx })
      for (let index = 0; index < next.length; index++) {
        await run('put', [{ ...next[index], __order: index }], ACCOUNTS_STORE, null, { tx })
      }
    })
    accountCache = clone(next)
    return mutation.result
  })
}

export function getState (key, fallback = null) {
  return stateCache.has(key) ? clone(stateCache.get(key)) : clone(fallback)
}

export function hasState (key) {
  return stateCache.has(key)
}

export async function updateState ({ set = {}, remove = [] } = {}) {
  const entries = Object.entries(set).map(([key, value]) => [String(key), clone(value)])
  const removals = [...new Set(remove.map(String))]
  await initializeStorage()
  return enqueueMutation(async () => {
    await transaction([STATE_STORE], 'readwrite', async tx => {
      for (const key of removals) await run('delete', [key], STATE_STORE, null, { tx })
      for (const [key, value] of entries) await run('put', [{ key, value }], STATE_STORE, null, { tx })
    })
    for (const key of removals) stateCache.delete(key)
    for (const [key, value] of entries) stateCache.set(key, clone(value))
  })
}

// Atomically replace every vault-key-encrypted IDB payload while a passkey
// promotion changes the vault key. `prepare` runs after a coherent snapshot
// has been read and after the prior transaction has completed, so it may do
// crypto without risking IndexedDB's eager auto-commit. The global mutation
// queue remains held throughout, preventing a normal state/log write from
// landing between the snapshot and the final commit.
export async function commitVaultProtectionUpgrade (prepare) {
  if (typeof prepare !== 'function') throw new TypeError('VAULT_UPGRADE_PREPARE_REQUIRED')
  await initializeStorage()
  return enqueueMutation(async () => {
    const snapshot = await transaction([STATE_STORE, MESSENGER_LOG_STORE], 'readonly', async tx => {
      const state = (await run('getAll', [], STATE_STORE, null, { tx })).result
      const messengerLogs = (await run('getAll', [], MESSENGER_LOG_STORE, null, { tx })).result
      return {
        state: Object.fromEntries(state.map(record => [record.key, clone(record.value)])),
        messengerLogs: clone(messengerLogs)
      }
    })

    const prepared = await prepare(snapshot)
    if (!prepared || typeof prepared !== 'object') throw new Error('VAULT_UPGRADE_INVALID_RESULT')
    const stageEntries = Object.entries(prepared.stageSet || {}).map(([key, value]) => [String(key), clone(value)])
    const stageRemovals = [...new Set((prepared.stageRemove || []).map(String))]
    if (stageEntries.length || stageRemovals.length) {
      await transaction([STATE_STORE], 'readwrite', async tx => {
        for (const key of stageRemovals) await run('delete', [key], STATE_STORE, null, { tx })
        for (const [key, value] of stageEntries) await run('put', [{ key, value }], STATE_STORE, null, { tx })
      })
      for (const key of stageRemovals) stateCache.delete(key)
      for (const [key, value] of stageEntries) stateCache.set(key, clone(value))
    }
    const entries = Object.entries(prepared.set || {}).map(([key, value]) => [String(key), clone(value)])
    const removals = [...new Set((prepared.remove || []).map(String))]
    const logs = Array.isArray(prepared.messengerLogs) ? clone(prepared.messengerLogs) : snapshot.messengerLogs

    let usage = 0
    for (const record of logs) {
      record.byteSize = 0
      while (true) {
        const nextSize = byteLength(record)
        if (nextSize === record.byteSize) break
        record.byteSize = nextSize
      }
      usage += record.byteSize
    }

    await transaction([STATE_STORE, MESSENGER_LOG_STORE], 'readwrite', async tx => {
      for (const key of removals) await run('delete', [key], STATE_STORE, null, { tx })
      for (const [key, value] of entries) await run('put', [{ key, value }], STATE_STORE, null, { tx })
      await run('put', [{ key: LOG_USAGE_KEY, value: usage }], STATE_STORE, null, { tx })
      await run('clear', [], MESSENGER_LOG_STORE, null, { tx })
      for (const record of logs) await run('put', [record], MESSENGER_LOG_STORE, null, { tx })
    })

    for (const key of removals) stateCache.delete(key)
    for (const [key, value] of entries) stateCache.set(key, clone(value))
    stateCache.set(LOG_USAGE_KEY, usage)
    return prepared.result
  })
}

export function setState (key, value) {
  return updateState({ set: { [key]: value } })
}

export function removeState (key) {
  return updateState({ remove: [key] })
}

function byteLength (record) {
  return textEncoder.encode(JSON.stringify(record)).byteLength
}

function idRangeForApp (appKey) {
  const keyRange = globalThis.IDBKeyRange
  if (!keyRange?.bound) throw new Error('IDB_KEY_RANGE_UNAVAILABLE')
  return keyRange.bound([appKey, 0], [appKey, Number.MAX_SAFE_INTEGER])
}

function logStorageError (error, stage, operation, store, recordId) {
  const wrapped = new Error(error?.message || 'ACTIVITY_LOG_STORAGE_FAILED', { cause: error })
  wrapped.name = error?.name || 'Error'
  wrapped.activityLog = { stage, operation, store, ...(Number.isSafeInteger(recordId) ? { recordId } : {}) }
  return wrapped
}

async function logRequest (tx, stage, operation, args, { store = MESSENGER_LOG_STORE, index = null, recordId } = {}) {
  try {
    return (await run(operation, args, store, index, { tx })).result
  } catch (error) {
    throw logStorageError(error, stage, operation, store, recordId)
  }
}

async function logMutation (stage, work, appKey) {
  try {
    return await enqueueMutation(async () => {
      const unreadable = new Set()
      while (true) {
        const discarded = { count: 0, records: [] }
        let result
        try {
          result = await transaction([MESSENGER_LOG_STORE, STATE_STORE], 'readwrite', tx => work(tx, discarded, unreadable))
        } catch (error) {
          const id = error?.activityLog?.recordId
          if (!error?.activityLog?.discardUnreadable || !isUnreadableLogValue(error) || unreadable.has(id)) throw error
          // run() aborts a failed request's transaction. Retry with the same
          // FIFO rules, deleting unreadable audit entries by key this time.
          unreadable.add(id)
          continue
        }
        // Only report deletions after commit, never for rolled-back transactions.
        if (discarded.count) {
          console.warn('messenger-log unreadable entries removed', JSON.stringify({
            phase: 'cleanup', database: DATABASE_NAME, store: MESSENGER_LOG_STORE,
            ...(appKey ? { appKey: String(appKey).slice(0, 256) } : {}), operation: 'delete',
            count: discarded.count, records: discarded.records,
            errorName: 'UnknownError', message: 'Failed to read large IndexedDB value'
          }))
        }
        return result
      }
    })
  } catch (error) {
    const failure = error?.activityLog ? error : logStorageError(error, stage, 'transaction', MESSENGER_LOG_STORE)
    if (appKey) failure.activityLog.appKey = appKey
    throw failure
  }
}

async function readLogUsage (tx, stage = 'usage-read') {
  const record = await logRequest(tx, stage, 'get', [LOG_USAGE_KEY], { store: STATE_STORE })
  return Number.isSafeInteger(record?.value) && record.value >= 0 ? record.value : 0
}

function isUnreadableLogValue (error) {
  return error?.name === 'UnknownError' && error.message === 'Failed to read large IndexedDB value'
}

async function removeLogInTransaction (tx, id, usage, stage, discarded, unreadable) {
  let record
  if (unreadable.has(id)) {
    discarded.count++
    if (discarded.records.length < 10) discarded.records.push({ stage, recordId: id })
    usage = null
  } else {
    try {
      record = await logRequest(tx, stage, 'get', [id], { recordId: id })
    } catch (error) {
      // Permission, quota and unrelated storage failures still abort.
      if (isUnreadableLogValue(error)) error.activityLog.discardUnreadable = true
      throw error
    }
  }
  if (record === undefined && usage !== null) return usage
  await logRequest(tx, stage, 'delete', [id], { recordId: id })
  return usage === null ? null : Math.max(0, usage - (Number(record.byteSize) || byteLength(record)))
}

async function reconcileLogUsage (tx, stage, discarded, unreadable, admitted) {
  const keys = await logRequest(tx, stage, 'getAllKeys', [])
  let usage = 0
  for (const id of keys) {
    if (id === admitted?.id) {
      // The new payload and size are already known; don't reread a large value.
      usage += admitted.byteSize
    } else if (unreadable.has(id)) {
      await removeLogInTransaction(tx, id, null, stage, discarded, unreadable)
    } else {
      try {
        const record = await logRequest(tx, stage, 'get', [id], { recordId: id })
        usage += Number(record.byteSize) || byteLength(record)
      } catch (error) {
        if (isUnreadableLogValue(error)) error.activityLog.discardUnreadable = true
        throw error
      }
    }
  }
  return usage
}

export async function appendMessengerLog (entry, {
  maxEntriesPerApp = 500,
  maxBytes = 64 * 1024 * 1024
} = {}) {
  const prepared = clone(entry)
  prepared.byteSize = 0
  while (true) {
    const nextSize = byteLength(prepared)
    if (nextSize === prepared.byteSize) break
    prepared.byteSize = nextSize
  }
  await initializeStorage()
  return logMutation('append', async (tx, discarded, unreadable) => {
    let usage = await readLogUsage(tx)
    const id = await logRequest(tx, 'append', 'add', [prepared])
    usage += prepared.byteSize

    const appKeys = await logRequest(tx, 'retention-app', 'getAllKeys', [idRangeForApp(prepared.appKey)], { index: 'byApp' })
    const perAppExcess = Math.max(0, appKeys.length - maxEntriesPerApp)
    for (let index = 0; index < perAppExcess; index++) {
      usage = await removeLogInTransaction(tx, appKeys[index], usage, 'retention-app', discarded, unreadable)
    }
    if (usage === null) usage = await reconcileLogUsage(tx, 'retention-app', discarded, unreadable, { id, byteSize: prepared.byteSize })

    while (usage > maxBytes) {
      const oldestId = (await logRequest(tx, 'retention-global', 'getAllKeys', [undefined, 1]))[0]
      if (oldestId === undefined) break
      usage = await removeLogInTransaction(tx, oldestId, usage, 'retention-global', discarded, unreadable)
      if (usage === null) usage = await reconcileLogUsage(tx, 'retention-global', discarded, unreadable, { id, byteSize: prepared.byteSize })
    }
    await logRequest(tx, 'usage-write', 'put', [{ key: LOG_USAGE_KEY, value: usage }], { store: STATE_STORE })
    return id
  }, prepared.appKey).then(id => {
    messengerLogHasEntries = true
    return id
  })
}

// Fill presentation gaps (name/icon/alias) in an existing app identity with
// the incoming values; never downgrades richer fields. Returns the original
// object when nothing changed so callers can skip the write.
function mergeLogAppMetadata (existing, incoming) {
  if (!incoming || typeof incoming !== 'object') return existing
  const merged = { ...(existing && typeof existing === 'object' ? existing : {}) }
  let changed = false
  for (const field of ['name', 'icon', 'alias']) {
    if (incoming[field] && !merged[field]) {
      merged[field] = incoming[field]
      changed = true
    }
  }
  return changed ? merged : existing
}

// Backfill richer app metadata (name/icon/alias) into every stored log entry
// of an app bucket, keeping the global byte budget accurate.
export async function updateMessengerLogAppMetadata (appKey, app) {
  await initializeStorage()
  return logMutation('metadata', async tx => {
    let usage = await readLogUsage(tx, 'metadata')
    const keys = await logRequest(tx, 'metadata', 'getAllKeys', [idRangeForApp(appKey)], { index: 'byApp' })
    let updated = 0
    for (const id of keys) {
      const record = await logRequest(tx, 'metadata', 'get', [id], { recordId: id })
      if (!record) continue
      const patchedApp = mergeLogAppMetadata(record.app, app)
      if (patchedApp === record.app) continue
      usage = Math.max(0, usage - (Number(record.byteSize) || byteLength(record)))
      record.app = patchedApp
      record.byteSize = byteLength(record)
      usage += record.byteSize
      await logRequest(tx, 'metadata', 'put', [record], { recordId: id })
      updated++
    }
    if (updated > 0) {
      await logRequest(tx, 'metadata', 'put', [{ key: LOG_USAGE_KEY, value: usage }], { store: STATE_STORE })
    }
    return updated
  }, appKey)
}

function cursorPage (tx, { beforeId, limit }) {
  const store = tx.objectStore(MESSENGER_LOG_STORE)
  const range = Number.isSafeInteger(beforeId) && beforeId > 0
    ? globalThis.IDBKeyRange.upperBound(beforeId, true)
    : null
  return new Promise((resolve, reject) => {
    const records = []
    const request = store.openCursor(range, 'prev')
    request.onerror = () => reject(logStorageError(request.error || new Error('IDB_REQUEST_FAILED'), 'list', 'openCursor', MESSENGER_LOG_STORE))
    request.onsuccess = () => {
      const cursor = request.result
      if (!cursor || records.length >= limit) return resolve(records)
      records.push(cursor.value)
      cursor.continue()
    }
  })
}

export async function hasMessengerLogs () {
  if (messengerLogHasEntries !== null) return messengerLogHasEntries
  await initializeStorage()
  const count = await transaction([MESSENGER_LOG_STORE], 'readonly', tx =>
    run('count', [], MESSENGER_LOG_STORE, null, { tx })
  )
  messengerLogHasEntries = count > 0
  return messengerLogHasEntries
}

export async function listMessengerLogs ({ beforeId, limit = 100 } = {}) {
  await initializeStorage()
  const pageSize = Math.max(1, Math.min(500, Math.floor(Number(limit) || 100)))
  const records = await transaction([MESSENGER_LOG_STORE], 'readonly', tx => cursorPage(tx, { beforeId, limit: pageSize }))
  if (beforeId === undefined) messengerLogHasEntries = records.length > 0
  return records
}

export async function removeMessengerLogsForPubkey (pubkey) {
  if (!pubkey) return 0
  await initializeStorage()
  const removed = await logMutation('remove', async (tx, discarded, unreadable) => {
    let usage = await readLogUsage(tx, 'remove')
    const keys = await logRequest(tx, 'remove', 'getAllKeys', [pubkey], { index: 'byPubkey' })
    for (const id of keys) usage = await removeLogInTransaction(tx, id, usage, 'remove', discarded, unreadable)
    if (usage === null) usage = await reconcileLogUsage(tx, 'remove', discarded, unreadable)
    await logRequest(tx, 'remove', 'put', [{ key: LOG_USAGE_KEY, value: usage }], { store: STATE_STORE })
    return keys.length
  })
  if (removed > 0) messengerLogHasEntries = null
  return removed
}

export async function clearMessengerLogs () {
  await initializeStorage()
  await logMutation('clear', async tx => {
    await logRequest(tx, 'clear', 'clear', [])
    await logRequest(tx, 'clear', 'put', [{ key: LOG_USAGE_KEY, value: 0 }], { store: STATE_STORE })
  })
  messengerLogHasEntries = false
}

export function readRecords (storeName) {
  if (storeName !== REVOCATION_ROTATIONS_STORE && storeName !== NOSTRDB_SYNC_STORE) throw new Error('IDB_STORE_UNSUPPORTED')
  return clone(recordCaches.get(storeName) || [])
}

export async function replaceRecords (storeName, records) {
  if (storeName !== REVOCATION_ROTATIONS_STORE && storeName !== NOSTRDB_SYNC_STORE) throw new Error('IDB_STORE_UNSUPPORTED')
  const snapshot = clone(records || [])
  await initializeStorage()
  return enqueueMutation(async () => {
    await transaction([storeName], 'readwrite', async tx => {
      await run('clear', [], storeName, null, { tx })
      for (const record of snapshot) await run('put', [record], storeName, null, { tx })
    })
    recordCaches.set(storeName, clone(snapshot))
  })
}

export const REVOCATION_ROTATIONS = REVOCATION_ROTATIONS_STORE
export const NOSTRDB_SYNC = NOSTRDB_SYNC_STORE

export async function requestPersistentStorage () {
  try {
    return await globalThis.navigator?.storage?.persist?.() === true
  } catch {
    return false
  }
}

// Enter a permanent shutdown state before a full development wipe. New storage
// callers must fail instead of reopening the database after it has been
// deleted; a document reload creates a fresh module and removes this state.
export function beginStorageShutdown () {
  storageClosed = true
}

// Drop the open connection and every in-memory snapshot. Callers that delete
// databases in this origin (development reset, tests) must await this first:
// an open connection blocks `deleteDatabase` and leaves the wipe half applied.
// `terminal` is used by the full development reset so late operations cannot
// recreate the database between deletion and the page reload.
export async function closeStorage ({ terminal = false } = {}) {
  if (terminal) beginStorageShutdown()
  const connecting = dbPromise
  await mutationTail
  try { await connecting } catch {}
  try { database?.close() } catch {}
  database = null
  dbPromise = null
  readyPromise = null
  mutationTail = Promise.resolve()
  accountCache = []
  messengerLogHasEntries = null
  stateCache.clear()
  recordCaches.set(REVOCATION_ROTATIONS_STORE, [])
  recordCaches.set(NOSTRDB_SYNC_STORE, [])
}

export async function resetStorageForTests ({ indexedDB = globalThis.indexedDB } = {}) {
  await closeStorage()
  storageClosed = false
  factory = indexedDB
  if (!indexedDB?.deleteDatabase) return
  await new Promise((resolve, reject) => {
    const request = indexedDB.deleteDatabase(DATABASE_NAME)
    request.onsuccess = () => resolve()
    request.onerror = () => reject(request.error || new Error('IDB_DELETE_FAILED'))
    request.onblocked = () => resolve()
  })
}
