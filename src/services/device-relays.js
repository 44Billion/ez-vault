import { freeRelays, relayPool, seedRelays } from 'libp2r2p/relay'
import { fetchRelayListEvent, parseRelayListEvent } from './relay.js'
import * as secrets from './secrets.js'
import { isOnline, onOnline } from 'libp2r2p/network'
import { getState, setState } from './storage/index.js'
import { publicationErrorFromResult, publicationRetryAt, retryAtAfterPublicationError } from '../helpers/publication-retry.js'

export const DEVICE_RELAY_LIST_REFRESH_INTERVAL_MS = 4 * 60 * 60 * 1000

const LAST_REFRESH_KEY = 'ez-vault:device-relays:last-refresh'
const RELAY_CONNECT_TIMEOUT_MS = 5000
const RELAY_COUNT = 2
const RELAY_PROBE_ID = '0'.repeat(64)

let stopDeviceRelayListRefresh = null

function nowSeconds () {
  return Math.floor(Date.now() / 1000)
}

function maybeUnref (timer) {
  timer?.unref?.()
  return timer
}

function unique (values) {
  return [...new Set((Array.isArray(values) ? values : []).filter(Boolean))]
}

function fallbackRelays () {
  return freeRelays.slice(0, RELAY_COUNT)
}

function relayListTemplate ({ relays, createdAt = nowSeconds() }) {
  return {
    kind: 10002,
    created_at: createdAt,
    tags: unique(relays).slice(0, RELAY_COUNT).map(relay => ['r', relay]),
    content: ''
  }
}

function readLastRefresh () {
  const value = Math.floor(Number(getState(LAST_REFRESH_KEY, 0)) || 0)
  return Number.isSafeInteger(value) && value > 0 ? value : 0
}

function writeLastRefresh (value = Date.now()) {
  return setState(LAST_REFRESH_KEY, Math.max(0, Math.floor(Number(value) || 0)))
}

export function relaysFromEventOrFallback (event) {
  const parsed = parseRelayListEvent(event)
  const relays = unique([...parsed.read, ...parsed.write]).slice(0, RELAY_COUNT)
  return relays.length ? relays : fallbackRelays()
}

export async function canConnectRelay (relay, { _relayPool = relayPool } = {}) {
  try {
    const result = await _relayPool.getEvents({ ids: [RELAY_PROBE_ID], limit: 0 }, [relay], {
      timeout: RELAY_CONNECT_TIMEOUT_MS,
      timeoutAfterFirstEose: null,
      rateLimitRetries: 0
    })
    return result.success
  } catch {
    return false
  }
}

async function firstConnectableReplacement (current, { _canConnectRelay = canConnectRelay } = {}) {
  const currentSet = new Set(current)
  for (const relay of freeRelays) {
    if (currentSet.has(relay)) continue
    if (await _canConnectRelay(relay)) return relay
  }
  return ''
}

export async function resolveDeviceRelays (pubkey, { _fetchRelayListEvent = fetchRelayListEvent } = {}) {
  try {
    return relaysFromEventOrFallback(await _fetchRelayListEvent(pubkey))
  } catch (err) {
    console.warn('device relay lookup failed', err?.message ?? err)
    return fallbackRelays()
  }
}

export async function refreshDeviceRelayList ({
  _fetchRelayListEvent = fetchRelayListEvent,
  _relayPool = relayPool,
  _canConnectRelay = canConnectRelay,
  _isOnline = isOnline,
  _nowSeconds = nowSeconds
} = {}) {
  if (!secrets.isUnlocked()) return { skipped: 'locked' }
  if (!await _isOnline()) return { skipped: 'offline' }

  const deviceSigner = await secrets.getDeviceSigner()
  const devicePubkey = await deviceSigner.getPublicKey()
  const relayListEvent = await _fetchRelayListEvent(devicePubkey)
  const currentRelays = relaysFromEventOrFallback(relayListEvent)
  const nextRelays = [...currentRelays]
  let reason = relayListEvent ? '' : 'missing'

  if (relayListEvent) {
    for (let i = 0; i < nextRelays.length; i++) {
      if (await _canConnectRelay(nextRelays[i])) continue
      const replacement = await firstConnectableReplacement(nextRelays, { _canConnectRelay })
      if (replacement) {
        nextRelays[i] = replacement
        reason = 'replace-offline'
      } else {
        reason = 'offline-no-replacement'
      }
      break
    }
  }

  if (!reason || reason === 'offline-no-replacement') {
    return { pubkey: devicePubkey, relays: currentRelays, published: false, reason }
  }

  const event = await deviceSigner.signEvent(relayListTemplate({
    relays: nextRelays,
    createdAt: _nowSeconds()
  }))
  const result = await _relayPool.sendEvent(event, seedRelays, { rateLimitRetries: 0 })
  const error = await publicationErrorFromResult(result, 'DEVICE_RELAY_PUBLICATION_FAILED')
  if (error) throw error
  return {
    pubkey: devicePubkey,
    relays: nextRelays,
    event,
    result,
    published: true,
    reason
  }
}

export async function refreshDeviceRelayListIfDue ({
  intervalMs = DEVICE_RELAY_LIST_REFRESH_INTERVAL_MS,
  _nowMs = () => Date.now(),
  ...options
} = {}) {
  if (!secrets.isUnlocked()) return { skipped: 'locked' }
  const now = _nowMs()
  const last = readLastRefresh()
  if (last && now - last < intervalMs) return { skipped: 'fresh', nextInMs: intervalMs - (now - last) }
  const result = await refreshDeviceRelayList(options)
  if (result.skipped !== 'offline' && result.skipped !== 'locked' && result.reason !== 'offline-no-replacement') await writeLastRefresh(now)
  return result
}

export function startDeviceRelayListRefresh ({
  intervalMs = DEVICE_RELAY_LIST_REFRESH_INTERVAL_MS,
  _setTimeout = setTimeout,
  _clearTimeout = clearTimeout,
  _onOnline = onOnline,
  _nowMs = () => Date.now(),
  ...options
} = {}) {
  stopDeviceRelayListRefresh?.()
  let stopped = false
  let timer = null
  let running = null
  let retryAt = 0
  let relayRetryAt = 0

  const clearTimer = () => {
    if (timer) _clearTimeout(timer)
    timer = null
  }
  const delayUntilDue = () => {
    if (retryAt) return Math.max(0, retryAt - _nowMs())
    const last = readLastRefresh()
    if (!last) return 0
    return Math.max(0, intervalMs - (_nowMs() - last))
  }
  const schedule = () => {
    if (stopped) return
    clearTimer()
    if (!secrets.isUnlocked()) return
    timer = maybeUnref(_setTimeout(tick, delayUntilDue()))
  }
  const tick = () => {
    if (stopped || !secrets.isUnlocked()) return Promise.resolve()
    if (relayRetryAt > _nowMs()) {
      schedule()
      return Promise.resolve()
    }
    if (!running) {
      running = refreshDeviceRelayListIfDue({ intervalMs, _nowMs, ...options })
        .catch(err => {
          console.warn('device relay refresh failed', err?.message ?? err)
          return { skipped: 'error', error: err }
        })
        .then(result => {
          const now = _nowMs()
          const failed = result?.skipped === 'offline' || result?.skipped === 'error'
          retryAt = failed
            ? retryAtAfterPublicationError(result.error, Math.min(intervalMs, 60_000), now)
            : 0
          relayRetryAt = failed ? publicationRetryAt(result.error, now) : 0
          return result
        })
        .finally(() => {
          running = null
          schedule()
        })
    }
    return running
  }

  const unsubSecrets = secrets.subscribe(() => {
    if (secrets.isUnlocked()) tick()
  })
  const unsubOnline = typeof window === 'undefined' ? () => {} : _onOnline(() => tick())
  stopDeviceRelayListRefresh = () => {
    stopped = true
    clearTimer()
    unsubSecrets()
    unsubOnline()
    stopDeviceRelayListRefresh = null
  }
  tick()
  return stopDeviceRelayListRefresh
}
