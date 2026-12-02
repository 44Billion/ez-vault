import * as secrets from './services/secrets.js'
import * as passkey from './services/passkey.js'
import { rehydrateAll } from './services/profile-rehydrator.js'
import { recoverPendingMutation } from './services/account-mutations.js'
import { initMessenger } from './services/messenger.js'
import * as sync from './services/sync/index.js'
import { startContentKeyEventRefresh } from './services/content-key/index.js'
import { startDeviceRelayListRefresh } from './services/device-relays.js'
import { startRevocationRotation } from './services/sync/revocation-rotation.js'
import { initShellI18n } from './i18n/shell.js'
import { getT, subscribeLocaleChanged } from './i18n/index.js'
import { swUpdateLocales } from './i18n/sw-update.js'
import { initializeStorage } from './services/storage/index.js'
import { applySwUpdate, initSwManager, isUpdateAvailable, subscribeSwUpdate } from './services/sw-manager.js'
import { setVaultViewShell } from './services/view-state.js'
import { debugEnabledForWindow } from './helpers/diagnostics-mode.js'

// Storage is a hard prerequisite: no component may observe an empty cache
// while IndexedDB is still opening. Initialization fails closed when IDB is
// unavailable.
await initializeStorage()
await passkey.initializeVaultProtection()
// Best-effort warmup keeps favicon I/O outside a later WebAuthn click. A
// registration that happens before it resolves simply omits the optional icon
// and can update it through signalCurrentUserDetails on a future unlock.
if (!passkey.hasPasskey()) passkey.preparePasskeyRegistration().catch(() => {})
await Promise.all([
  import('./components/account-list.js'),
  import('./components/account-add.js'),
  import('./components/sync/sync-panel.js'),
  import('./components/trusted-signers-panel.js'),
  import('./components/shared/accordion-panel.js'),
  import('./components/shared/toast.js'),
  import('./components/activity-log.js'),
  import('./components/vault-lock-button.js'),
  import('./components/lock-overlay.js'),
  import('./components/create-overlay.js')
])

// The overlay components were upgraded during the imports above and already
// decided their visibility; the main interface can now be revealed.
// A successful boot also re-arms the inline boot failsafe's single automatic
// reload for a future failure (see index.html).
try {
  sessionStorage.removeItem('ezVaultBootAutoReloaded')
} catch {
  // ignore: the failsafe already handles unavailable sessionStorage
}
document.getElementById('vault').style.visibility = 'visible'

const list = document.querySelector('account-list')
const addPanel = document.querySelector('account-add')
const syncPanel = document.querySelector('sync-panel')
const createBtn = document.getElementById('create-account-btn')
const addBtn = document.getElementById('add-account-btn')
const syncBtn = document.getElementById('sync-devices-btn')
const lockButton = document.querySelector('vault-lock-button')

initShellI18n()

// Non-dismissible update banner: always visible while a new service worker is
// waiting; the user applies it explicitly (skipWaiting -> reload).
const updateBanner = document.getElementById('update-banner')
const updateBannerText = updateBanner.querySelector('.update-banner-text')
const updateBannerButton = updateBanner.querySelector('.update-banner-button')
const updateT = getT(swUpdateLocales)
function translateUpdateBanner () {
  updateBannerText.textContent = updateT('Update available')
  updateBannerButton.textContent = updateT('Update')
}
subscribeSwUpdate(available => updateBanner.toggleAttribute('hidden', !isUpdateAvailable(available)))
updateBannerButton.addEventListener('click', applySwUpdate)
translateUpdateBanner()
subscribeLocaleChanged(translateUpdateBanner)
initSwManager()

// Each toolbar button represents one mutually-exclusive feature. The owning
// component disables its sibling actions (including manual lock) while its
// feature is open, and flips its own button to .is-active so the user can tell
// which feature owns the screen (we deliberately don't have sub-routes).
list.toolbarButtons = [addBtn, syncBtn, lockButton]
list.createButton = createBtn

addPanel.toolbarButtons = [createBtn, syncBtn, lockButton]
addPanel.activeButton = addBtn

syncPanel.list = list
syncPanel.toolbarButtons = [createBtn, addBtn, lockButton]
syncPanel.activeButton = syncBtn

setVaultViewShell({
  list,
  addPanel,
  syncPanel,
  activityLog: document.querySelector('activity-log'),
  toolbarButtons: [createBtn, addBtn, syncBtn, lockButton]
})

// When the button is already active, route the click to the feature's own
// cancel ("X") control instead of re-opening. Lets the toolbar button act
// as a quick toggle and keeps the cancel logic in one place (each flow's
// X handler already knows how to abort in-flight work).
createBtn.addEventListener('click', () => {
  if (createBtn.classList.contains('is-active')) {
    list.querySelector('account-avatar[mode="creating"] button[data-action="cancel-create"]')?.click()
  } else {
    list.startCreate()
  }
})
addBtn.addEventListener('click', () => {
  if (addBtn.classList.contains('is-active')) {
    addPanel.querySelector('button[data-action="cancel"]')?.click()
  } else {
    addPanel.open()
  }
})
syncBtn.addEventListener('click', () => {
  if (syncBtn.classList.contains('is-active')) {
    syncPanel.querySelector('.panel-cancel')?.click()
  } else {
    syncPanel.open()
  }
})

// Bunker rehydrate needs the per-account client key from `secrets`, so the
// initial pass only succeeds if the vault is already unlocked (typical only
// for an npub-only state). The subscription below re-runs rehydrate the
// moment the user unlocks so bunker connections come back without waiting
// for the 60s backoff timer.
async function recoverThenRehydrate () {
  await recoverPendingMutation()
  await rehydrateAll()
}

let lastUnlocked = secrets.isUnlocked()
secrets.subscribe(() => {
  const nowUnlocked = secrets.isUnlocked()
  if (!lastUnlocked && nowUnlocked) recoverThenRehydrate()
  lastUnlocked = nowUnlocked
})
recoverThenRehydrate()
initMessenger()
sync.init()
startContentKeyEventRefresh()
startDeviceRelayListRefresh()
startRevocationRotation().catch(err => {
  console.warn('revocation rotation startup failed', err?.message ?? err)
})

if (debugEnabledForWindow()) {
  document.body.classList.add('dev')
  import('./components/dev-panel.js').then(() => {
    document.querySelector('.diagnostics-section')?.append(document.createElement('dev-panel'))
  })
}

// If we boot into a locked state, take the opportunity to compare the live
// favicon against what was stored at the last passkey registration/signal.
// Any difference is staged for `lock-overlay` to push via
// `signalCurrentUserDetails` right after the user unlocks.
if (passkey.hasPasskey() && !secrets.isUnlocked()) {
  passkey.checkForIconUpdate().catch(err => {
    console.warn('icon update check failed', err?.message ?? err)
  })
}
