# AGENTS.md

This document is the primary brief for AI assistants working on this repository. Read it in full before making changes.

## Project Overview

This project is a **Nostr signer** implemented as a Single Page Application. It is designed to be loaded inside an `<iframe>` by a host **app launcher** (the parent window), and it hosts the user's Nostr private keys (`nsec`) so that the launcher and any client apps never touch them directly.

Because the signer custodies private keys, the overriding design principle is **auditability**: any reasonably-experienced developer should be able to read the source and convince themselves it is safe. Without that trust, no one will store their `nsec` with us.

## Core Constraints

- **Vanilla JavaScript.** No framework, no TypeScript, no transpilation.
- The sole allowed `thenameisf` surface is the signal-free
  `thenameisf/i18n` utility. Do not import the package root, reactive APIs or
  `thenameisf/components`; author UI as native Custom Elements and inline SVG
  markup directly in their templates.
- **esbuild bundles the app** (`npm run build`, see [`bin/build.js`](bin/build.js)); the source modules in `src/` remain the audit contract — tests run on the source, and the bundle is unminified so the shipped artifact stays readable.
- **Nostr primitives come from the sibling [`libp2r2p`](../libp2r2p) package.** Everything else is standard Web APIs or an explicitly listed focused dependency. Do not add new runtime dependencies without explicit approval.
- Local `nip44v3_*` commands accept/return attached `ArrayBuffer` plaintext,
  including Double DH and shared-key contexts. Dispatch snapshots input before
  asynchronous key selection and uses the signers' byte methods. Decrypt returns
  only the plaintext byte range, never a backing buffer containing padding.
  Only bunker adapters convert local plaintext to/from standard Base64 for
  remote NIP-46. Keep Base64 signer methods for private-channel/private-messenger
  consumers; activity logs represent buffers as Base64 inside sealed JSON.
- Local signer success/error replies never await activity-log persistence.
  `messenger-log.appendInBackground` snapshots each complete entry, including
  binary fields, before the reply; encryption still respects the vault transition
  barrier and persists only sealed params/results. Pending writes are best-effort
  on page termination. `flush` waits for already queued background work, and
  explicit log clearing/account-log removal drains that work before deleting it.
  Audit write/snapshot failures cannot change the signer result. Keep disclosure
  methods unlogged and preserve the existing reply/error protocol and context.
  `node ../44billion/bin/run-browser-tests.js -- node tests/browser/signer-log.js`
  verifies real binary signer success/error replies while audit writes are held,
  followed by complete encrypted records after the transition barrier releases.
- Keep development crypto and content-key performance records bounded in memory
  and silent by default. `globalThis.__EZ_VAULT_PERFORMANCE_TRACE__ = true`
  enables their sanitized `console.debug` lines in the vault context; it never
  includes payloads, ciphertext, scopes or keys.
- The launcher-only `NIP07_BATCH / obfuscateMany` protocol is outside the
  app-facing NIP-07 whitelist. Accept at most 64 exact `value/kind/scope`
  operations and 256 KiB, deduplicate them, preserve result order and never put
  batch params/results in the activity log. Unknown batch methods fail with
  `UNSUPPORTED_METHOD` so the launcher can use its individual-call fallback.
- Activity-log writes serialize preparation/commit, while metadata backfills use
  one coalescing worker per app. A metadata read failure must not prevent new log
  entries from committing or notifying the UI. Storage failures use independent
  global-writer/per-app-retention/per-app-metadata cooldowns of 5/10/20/40/60
  seconds, driven by new activity without recurring timers. During writer
  cooldown, skip entries before cloning
  when possible and count the audit gap; do not retain an unbounded retry queue.
  Existing queued writes check the gate again. A different app's successful write
  must not reset a failed app-retention gate or announce its recovery. Shared
  append, usage and global-retention failures still use the global writer gate.
  Explicit clear or account-log removal resets cooldowns. Never delete a record
  on arbitrary read errors. The specific large-value recovery policy below may
  discard unreadable audit entries during retention/removal and recount.
  JSON diagnostics identify phase, appKey when known, database/store, operation,
  stage and known record ID, plus retry/skipped counts. Allowlist error names/messages; never emit
  params/results, ciphertext, raw scope, arbitrary exception text or stack/cause.
  Successful writes remain complete and sealed. Flush/removal must still drain
  pending background writes and metadata workers before deleting data.
- Keep the activity-log schema unchanged. For the specific Chromium
  `UnknownError: Failed to read large IndexedDB value`, an ID selected by
  FIFO/explicit removal may be deleted without reading its payload.
  `idb.run()` aborts on request failure: retry the transaction under the same
  selection rules, delete that selected ID by key, and sum surviving entries to
  rebuild the exact usage counter before commit. Additional audit entries failing
  with the same error during recount are also discarded by ID. Other errors roll
  back admission, deletions and bookkeeping; never guess sizes or purge healthy
  entries. Keep this limited to the audit store, never account/secret data.
  Emit a bounded removal diagnostic only after commit, including count and up
  to ten public IDs/stages.
- **Small, readable surface area.** Prefer straightforward code over clever abstractions — the code is the documentation for our security claims.

## Hosting & Entry Point

- The SPA is published by **GitHub Actions** to **GitHub Pages** using `.github/workflows/pages.yml`. `npm run build` generates `dist/` from `src/`; the workflow uploads its contents as a Pages artifact. Generated output is ignored by Git and must never be committed. `docs/` is reserved for authored documentation.
- `src/index.html` is the only authored application HTML file and must stay minimal; the build copies it to `dist/index.html` and emits `dist/app.js`, `dist/chunks/` (hashed), `dist/sw.js` and `dist/styles/`.
- Pages must use **GitHub Actions** as its publishing source. The workflow deploys only `main`, on relevant source/build changes or manual dispatch.
- A `<link>` tag per CSS file (currently `styles/reset.css` and `styles/global.css` — there is no `icons.css` yet).
- A final `<script type="module" src="./app.js">`.

## Service Worker & Updates

- The service worker source is `src/sw.src.js`, built to `dist/sw.js`. The build injects `LAUNCHER_SW_VERSION` (content hash of the worker logic → cache name) and `LAUNCHER_DEPLOY_HASH` (content hash of the vault sources and package-lock.json → dependency-only deploys also announce an update). Keep the two hashes independent.
- Entries (`index.html`, `app.js`) are network-first; hashed chunks are cache-first. GitHub Pages serves every file with `Cache-Control: max-age=600` (10 min); the worker fetches with revalidation headers (legacy 44b-vault mitigation), and a first load shortly after a deploy may serve the previous — coherent — version for up to ~10 minutes (accepted).
- Updates are **never applied automatically**: once a new worker is waiting, a non-dismissible banner (main UI) and compact indicators (lock/create overlays) stay visible until the user clicks "Update" (`SKIP_WAITING` → one guarded reload). The vault's `launcherPort` handshake re-runs on that reload, so the connection to 44billion recovers automatically.
- Register with `updateViaCache: 'none'` and check hourly + on `visibilitychange` (see `src/services/sw-manager.js`).

## Communication Model

The vault is an iframe signer that talks to the parent window (app launcher) directly using `window.postMessage`. An app requests a permission to the app launcher that, if granted, talks to the vault on behalf of the app. Manual locking must call `secrets.lock()`, immediately publish `SET_ACCOUNTS_STATE` with locked account snapshots, and only then request `CLOSE_VAULT_VIEW`; do not add a separate protocol message for locking.
`VAULT_READY` carries the complete initial account snapshot. Subsequent
`SET_ACCOUNTS_STATE` messages are deduplicated by their launcher-facing
payload, and every vault-requested close synchronously flushes the latest
committed snapshot before posting `CLOSE_VAULT_VIEW`.

## Nostr Relays & Event Discovery (NIP-65)

Not all relays are equal. We distinguish two relay roles:

- **Seed relays** — a small, well-known list of indexer-style relays that reliably hold users' [NIP-65](https://github.com/nostr-protocol/nips/blob/master/65.md) relay-list events (kind `10002`). We use seed relays **only** to discover which relays a given user actually publishes to. They are not a general broadcast target.
- **Free relays** — a short fallback list of open write-accepting relays. We use them:
  - as the initial write-relay set for a brand-new account (picked as the `write` tags in the account's first kind:10002 event), and
  - as a fallback when we cannot find or reach a user's own write relays.

### Discovering a user's write relays (NIP-65)

To fetch *any* user-authored event (e.g. kind:0 profile, kind:30023 long-form, etc.):

1. Query kind:10002 for `authors: [pubkey]` from **seed relays**.
2. Pick the event with the highest `created_at` across whichever relays responded.
3. Parse its `r` tags — the entries without a marker or tagged `write` are the user's write relays.
4. Fetch the user-authored event from those write relays. If no write relays were found (or the lookup failed), fall back to the free-relay list.

### Account bootstrap (when creating a new account)

1. Pick the first two entries from the free-relay list as the initial write set.
2. Sign a kind:10002 event tagging those two URLs as both read and write.
3. **Publish kind:10002 to the seed relays.** This is what makes the account discoverable via NIP-65.
4. Sign the kind:0 profile event.
5. **Publish kind:0 to the user's write relays** (the two free relays chosen in step 1).
6. Only persist the account locally if both publishes succeed.

Reuse this same bootstrap for a Pomegranate account only when `/account`
initially returned `404` and EZ Vault created the account with its ephemeral
nsec. Never republish kind:10002 or kind:0 merely when importing an existing
Pomegranate account returned by the Central.

### Multi-relay fetch timing

When querying multiple relays for the same filter, do not wait for every relay to EOSE or time out:

- Collect events as they arrive from any relay.
- **As soon as the first relay sends EOSE, start a 500ms grace timer.** When it fires, close all subscriptions and return the best event collected so far (typically the one with the highest `created_at`).
- Keep an outer hard timeout (~5s) as a safety net in case no relay ever EOSEs.

This 500ms-after-first-EOSE pattern is the default for every multi-relay read in this codebase. Re-use the shared helper in [`src/services/relays.js`](src/services/relays.js) rather than reimplementing it.

## Layout & UX Shape

The vault is always embedded in a **vertical drawer that slides in from the right** of the host page. Design every screen around that shape:

- **Tall, narrow, one-column by default.** Think "vertical strip", not "page".
- **On portrait-mode mobile** the drawer takes most of the viewport width.
- **On landscape or desktop** the drawer stays roughly the same narrow width — it does **not** expand to fill extra horizontal space. Do not design desktop-specific wide layouts.
- **Column count depends on item type.** Aside from case-by-case exceptions, items should span one to four (virtual) columns so that all columns are filled per row.
- **Configuration uses accordions, not pages.** Each config section is a collapsible accordion panel on the same screen. This keeps every setting one tap away.
- **No client-side router.** The SPA is effectively always on `/` — there are no route transitions to design for. State lives in the DOM (open accordion, selected account, etc.), not in the URL path.
- **Query-string parameters on the iframe `src` are allowed** for the initial handshake / configuration passed in by the launcher. Read them from `location.search` at startup; do not mutate them afterwards.

When in doubt about a layout decision, ask: "does this still work as a tall vertical strip?" If the answer is no, the design is wrong for this app.

## Key Storage

- Account secrets are encrypted with a vault key obtained from the WebAuthn
  PRF extension. The passkey unlocks that key; it does not itself hold account
  secrets. Persistence is adaptive and recorded under
  `ez-vault:passkey:storage-policy`: `idb` means assertion PRF plus authoritative
  ciphertext at `ez-vault:passkey:blob`; `largeblob` means a compatibility PRF
  backup in IDB plus authoritative authenticator `largeBlob`; `idb-compat`
  means both values in IDB because `largeBlob` was unavailable. In `largeblob`
  mode, a local ciphertext is a newer write fallback and always wins until it
  is synced to the authenticator.
- If registration is unavailable or refused before any passkey exists, the
  user may explicitly enter an unprotected local mode. A random vault key is
  stored in clear at `ez-vault:passkey:local-key` beside the ordinary
  ciphertexts; this is equivalent to plaintext against an IndexedDB reader.
  User-initiated account creation/import and trusted-device creation retry
  registration. In local mode, copying or removing an existing account, and
  removing a trusted device, do not retry registration. Destructive local
  removals use a textual browser confirmation. Once a passkey exists,
  deliberate secret copying, account removal and trusted-device removal
  require a fresh assertion instead.
  Frequent background writes such
  as activity logs, content-key rotation and bunker drift do not open WebAuthn.
  Promotion reciphers the vault blob,
  content keys, trusted signers and sealed activity-log fields under PRF in
  one `state` + `messengerLog` transaction, then removes the local key.
  `ez-vault:passkey:upgrade-pending` makes the short staged window recoverable;
  once present it must be completed with that passkey and must not fall back
  to local unlock. Manual locking is unavailable until local mode is promoted:
  use the strict passkey requirement path, never show the local-fallback dialog,
  and leave the vault open and unlocked when registration is cancelled or
  unsupported.
  In both the generic fallback and Pomegranate protection-choice dialogs,
  Escape or a backdrop click selects local mode; component teardown must still
  cancel without starting persistence work.
- Raw `nsec`, bunker handler pubkeys, bunker client keys, content-key secret
  keys and decrypted activity payloads must never be persisted literally in
  plaintext. The explicit local mode is the sole equivalent-security
  exception because its decryption key is co-resident in IndexedDB.
  Bunker account records keep only normalized relay URLs publicly; the
  encrypted TLV repeats the account pubkey as its deterministic local index
  and carries `handlerPubkey || clientKey`. The create-time PRF
  compatibility backup is the sole exception. Every registration must perform
  a follow-up `get()` with `userVerification: 'discouraged'`; when that
  assertion returns PRF, do not persist a plaintext backup. If it is cancelled
  or omits PRF, some authenticators require the creation-time output to be
  stored in IDB. Request `largeBlob: { support: 'preferred' }` during creation
  and use the reported support to keep that backup separate from ciphertext
  where possible. A future assertion PRF must match the backup and decrypt the
  selected ciphertext before one IDB transaction stores the blob, switches to
  `idb`, and removes the backup. This promotion is irreversible; never recreate
  the backup afterward. If `largeBlob` was unavailable, backup and ciphertext
  may remain together indefinitely, which is a conscious compatibility tradeoff.
- Normal secret writes go directly to IDB in `idb` and `idb-compat` modes. In
  `largeblob` mode they use a PRF + `largeBlob.write` assertion with
  `userVerification: 'discouraged'`; `NotAllowedError` and `written !== true`
  retain the new ciphertext as the authoritative IDB fallback, while other
  failures roll the whole account mutation back. If an existing fallback is
  present, update it before WebAuthn so interruption cannot resurrect stale
  secrets. Once assertion PRF works, promote monotonically to `idb` and erase
  the obsolete `largeBlob` best-effort on a later required assertion.
- Pairing (`nostrpair://`) is the recovery and cross-device transfer mechanism.
  WebAuthn exposes no RP option that prohibits authenticator/vendor sync.
  `residentKey`, `credProps.rk`, backup eligibility (`BE`) and backup state
  (`BS`) describe distinct properties; do not treat any of them as proof that
  a credential is unsynced or add UI/policy based on them.
- Registration orders the advisory WebAuthn `hints` as `client-device`,
  `hybrid`, then `security-key`, but does not require
  `authenticatorAttachment: 'platform'`. Security keys and hybrid phone
  authentication must remain available for browsers without a platform
  authenticator. Persist the result of `response.getTransports()` (including
  an empty array meaning unknown) and use it in future allow-credential
  descriptors; only legacy registrations, which were platform-only, may
  default to `['internal']`. Do not put a client-device hint on assertions for
  a specific credential because it can contradict its stored transports.
- Bunker backup URLs use a strictly validated local
  `#client_key=<64 lowercase hex>` fragment. Strip the fragment before any
  NIP-46 connection, never retain a consumed one-use `secret`, and require a
  fresh `passkey.openSecrets()` before copying the backup in passkey-backed
  modes; local mode deliberately discloses its already-unlocked entry without
  registering a passkey. New encrypted bunker
  TLVs are 96 bytes (`accountPubkey || handlerPubkey || clientKey`); continue to
  decode legacy 64-byte (`accountPubkey || clientKey`) records and migrate them
  only after a normal secret write has committed. `switch_relays` changes only
  public relay metadata and must not reseal secrets.
- “Continue with Google” is fixed to `https://auth.njump.me` and creates new
  Pomegranate accounts as FROST 2-of-4 across `po.coracle.social`, `po.f7z.io`,
  `po.jumble.social` and `po.njump.me`. OAuth tokens, e-mail, setup nsec and
  shards are ephemeral and must not be logged or persisted. Validate the
  popup window/origin, signed kind-20443 token, returned account configuration
  and bunker-reported pubkey. This flow explicitly trusts the Central as the
  OAuth intermediary and trusts that fewer than two operators collude. The
  OAuth popup has a 10-minute deadline; on expiry, close the script-opened
  window, release the shared busy operation and show the localized timeout.
  OAuth completion has no usable transient activation for cross-origin iframe
  WebAuthn: after read-only Central lookup, an unprotected vault must show the
  explicit passkey-recommended/local choice and use its fresh click directly
  for `credentials.create()`. Do not perform account/profile creation or the
  first bunker connection before that choice has settled.
- IndexedDB database `ez-vault` is the durable store for account records,
  encrypted vault/sidecars, passkey metadata, sync state and the bounded
  activity log. Do not add new `localStorage` or `sessionStorage` persistence.
- A development build answers `LOCAL_DEV_WIPE` from the launcher (after the
  `VAULT_READY` handshake, so only the trusted parent can ask): it closes the
  storage connection, deletes every database in this origin, clears
  localStorage/sessionStorage, cache storage and OPFS, replies with the report
  and reloads. Production builds ignore the message and never reply, so a
  shipped launcher cannot wipe a shipped vault. Keep this path development-only
  and keep the launcher's full reset the only caller.
- Use `libp2r2p/idb.run()` for IndexedDB requests. Attach transaction
  completion/error handlers immediately, await `oncomplete`, and publish
  cache updates or notifications only after commit.
- Inside an active IndexedDB transaction, await only requests issued against
  that same transaction. Perform crypto, hashing, network requests, WebAuthn,
  timers and external callbacks before opening the transaction or after it
  has committed; otherwise browsers may auto-commit the transaction early.
- IndexedDB unavailability is fatal for bootstrap. Request persistent storage
  best-effort after passkey registration and successful unlock.

## Folder Structure

```
/ (repo root)
├── src/                  # Authored sources (audit contract) — components / helpers / services
│   ├── index.html        # Single authored entry — copied by the build to dist/
│   ├── index.js          # Module entry — imports components / helpers / services
│   ├── components/       # Custom Elements (Web Components)
│   ├── helpers/          # Pure helper functions (e.g. string.js → string helpers)
│   ├── services/         # Service classes, singletons, or method-bag objects
│   │                     # encapsulating a specific feature area
│   ├── styles/           # CSS sources (reset.css, global.css, plus feature stylesheets)
│   └── sw.src.js         # Service worker source — built to dist/sw.js
├── dist/                 # Generated production build — Pages artifact, ignored by Git
│   ├── index.html        # Single entry point
│   ├── app.js            # Bundled entry
│   ├── chunks/           # Hashed, immutable chunks
│   ├── sw.js             # Bundled service worker
│   └── styles/           # Copied CSS
├── .dev/                 # Generated development build, ignored by Git
├── docs/                 # Authored documentation (created as needed)
├── tests/                # Automated tests run with the Node built-in test runner
├── server.py             # Local dev server
└── package.json          # npm scripts: `start` (dev server), `end` (kill server),
                          #   `test` (node --test), `build` / `build:watch` (esbuild)
```

Development-only tooling and scripts live **outside** `src/` (e.g. `bin/`, `tests/`) so they are never served to the browser.

### Where new code goes

- **Custom element?** → `src/components/`
- **Pure function (string/array/date/etc. util)?** → `src/helpers/`
- **Feature logic, API client, stateful singleton, or a bag of related methods?** → `src/services/`
- **Styling?** → `src/styles/` — either extend an existing file or add a new one and link it from `index.html`.

### Services that grow auxiliary files

A service typically lives in a single file (e.g. `src/services/foo.js`). When a service grows enough that it wants to ship alongside auxiliary files (fixtures, JSON data, helper modules used only by that service), promote it to its own folder:

```
src/services/foo/
├── index.js        # the public entry — same exports as the old foo.js
├── fixtures.json   # auxiliary data, only loaded when needed
└── ...             # additional internal modules, each kept small
```

Importers should write `from './services/foo/index.js'`. Keep the index file as the only public surface — internal modules are not imported from outside the folder. See `src/services/messenger-log/` for the canonical example.

## Styling Rules

The CSS reset in [`src/styles/reset.css`](src/styles/reset.css) sets `html { font-size: 0.0625em }` so that `1rem ≈ 1px`. This is a deliberate trick with two consequences:

1. **Use `rem` for `font-size` only.** For example, write `font-size: 16rem;` where you would normally write `font-size: 16px;`. This keeps the text responsive to the user's browser-level font-size zoom (an accessibility feature we care about).
2. **Use `px` for everything else** — `width`, `height`, `padding`, `margin`, `border-width`, etc. Do not assume the usual "1rem = 16px" outside of `font-size`.

Other style conventions:

- **Colors come from [`src/styles/theme.css`](src/styles/theme.css).** Every token is a `light-dark(<light>, <dark>)` pair resolved natively from `prefers-color-scheme` (via `color-scheme: light dark`). Do not author color literals (`oklch(...)`, `#hex`, `rgb(...)`, `light-dark(...)`) outside `theme.css` (or the `inverted-colors` accessibility rule in `reset.css`) — consume tokens via `var()` references. Relative color syntax (`oklch(from <token> l c h / 0.5)`) is allowed when genuinely useful, e.g. translucent states of a token. UGC media (avatar photos, images, video) must never receive theme inversion filters — with tokens it stays untouched by construction.
- **Loading indicators:** prefer the existing `.pulsate` animation defined in `global.css`. The typical pattern is: on click, `disabled` the button and add the `pulsate` class while the async work runs; remove both on completion. Reach for spinners only when pulsate is genuinely unsuitable.
  - When the button has its own background color (e.g. a colored pill wrapping an icon), apply `.pulsate` to the inner icon/label element rather than the button itself — animating opacity on the whole button makes the background go transparent, which looks wrong. Wrap the glyph in a dedicated inner element so you have something to target.
- **Icons:** use [Tabler outline icons](https://github.com/tabler/tabler-icons/tree/main/icons/outline). Icons already copied into the project live under [`icons/`](icons/); grab any missing icon from the Tabler repo and drop the `.svg` in there. Inline the SVG markup directly in the template (HTML or JS template literal) so `stroke="currentColor"` inherits the host text color — loading via `<img src>` isolates the SVG from CSS and breaks theming.
- **Prefer `:active` over `:hover`.** This app is primarily used on touch devices where hover does not exist (and, when it does, it fires on tap-and-hold, which is a poor UX). Style the *pressed* state on `:active` so mobile users get visible feedback. Only add `:hover` when there is a specific desktop affordance worth highlighting — never as the sole feedback mechanism.

### Component-scoped styles

Page-level and cross-component styles live under `src/styles/` (`reset.css`, `global.css`, `index.css`). Styles that only concern a single Web Component should live **inside that component's `.js` file** so the component is self-contained.

Pattern (using light DOM — we deliberately avoid Shadow DOM so `:root` theme tokens inherit consistently and the `1rem = 1px` font-size trick keeps working):

```js
import { injectComponentStyles } from '../helpers/dom.js'

const STYLES = /* css */`
  account-avatar { /* ... tag-prefixed to avoid collisions ... */ }
  account-avatar .avatar-btn { /* ... */ }
`

export class AccountAvatar extends HTMLElement {
  connectedCallback () {
    injectComponentStyles('account-avatar', STYLES)
    // ...
  }
}
```

Rules for component CSS:

- **Always prefix selectors with the component's tag name** (e.g. `account-avatar .avatar-btn`). The styles live in the global stylesheet scope, so the tag prefix is the scoping mechanism.
- **Use `injectComponentStyles(id, css)`** from [`src/helpers/dom.js`](src/helpers/dom.js). It is idempotent — safe to call from every `connectedCallback`.
- **Tag the template literal with a leading `/* css */` comment** so editors / extensions that opt into tag-based highlighting syntax-highlight the CSS inside. Same idea applies to any HTML template literal (`/* html */`).
- Keep theme color tokens in `src/styles/theme.css` (single source, `light-dark()` pairs). Spacing and other shared tokens live in `global.css`. Consume them via CSS custom properties.

## JavaScript Module Conventions

- Import local modules with **relative paths** (`./`, `../`). Bare specifiers (`libp2r2p/*`, Noble, `thenameisf`) are resolved by esbuild from `node_modules` at build time — there is no runtime importmap or CDN dependency.
- Keep `src/index.js` as the single SPA entry. It wires up components and kicks off any needed service initialization.
- Custom elements (Web Components) are the default UI primitive. Register them from their file in `src/components/` and use them declaratively in markup.

## Testing & Local Development

- **Build:** `npm run build` (or `npm run build:watch` for development).
- **Run tests:** `npm test` (executes `node --test 'tests/**/*.test.js'`).
- **Start dev server:** `npm start` (runs `bin/dev.js`: esbuild watch + `server.py` serving the untracked `.dev/` output with no-cache — the watcher never touches `dist/` or documentation in `docs/`). `npm run start:peer` serves the same `.dev/` on a second port — it assumes the watcher from `npm start` is running. `npm run build` writes the untracked `dist/` (GitHub Pages artifact). `python3 server.py` serves `dist/` by default for a production preview.
- **Stop dev server:** `npm run end`.
- Add new automated tests under `tests/` using Node's built-in test runner — no extra framework.
- Dev dependencies may be added when they materially improve testing or are needed by the esbuild bundle. Keep them in `devDependencies` / `package-lock.json`; they are bundled at build time and never shipped as a runtime CDN dependency.
- Small manual-check scripts and other developer-facing files may live at the repo root; authored documentation belongs in `docs/`. Only generated `dist/` contents are shipped to GitHub Pages.

## Security Mindset (Read Before Every Change)

Because this app holds users' Nostr private keys, every change should be evaluated against these questions:

1. Does this add a new runtime dependency or network origin? (Default answer: no.)
2. Does this make the code harder to audit by a careful human reader?
3. Does this enlarge the attack surface around `nsec` storage, reading, or transport?
4. Does this bypass or weaken the NIP-46 boundary?

If the answer to any of these is "yes", the change needs an explicit justification and should be discussed with the user before proceeding.


Personal-copy (`kind:1006`) double signing for local nsec accounts uses an
existing or newly persisted encrypted content key without relay discovery or
publication. This allows offline event-store writes; the ordinary content-key
sidecar and device synchronization retain the key. Public double-signed events
still require a published content key. Account locks, read-only restrictions
and signer permissions are unchanged. Bunker accounts delegate to their remote
signer and therefore do not gain offline signing.

Content-key selection belongs to secrets.getLatestContentKeySigner: greatest
secret createdAt, then smallest pubkey. Bind that selection explicitly into the
NsecSigner; never infer it from Map insertion order or a relay announcement.
Local dispatch pins the selected signer through discovery/publication and crypto;
the internal optional signer argument is not part of the launcher/app wire API.
Local rotations use createContentKeySecret, advancing past the prior creation
timestamp and retaining historical secrets in the encrypted sidecar. Prune only
historical keys older than 45 days, protecting the same deterministically selected
active key. Imports preserve their timestamps. Public announcement checks and
periodic maintenance advertise this local selection, including when another
device advertises an unavailable secret. Personal copies remain offline-capable.
Do not persist announcements in NostrDB or introduce a separate active pointer.
Preserve best-effort encryption and publication-required public signing on errors.

The top-level Development panel remains available for direct vault access.
The launcher may enable the same diagnostics in its iframe only with the exact
`?debug=1` query; do not persist this opt-in or add a hidden gesture to a
functional control. Render one local inventory sorted by active-key selection,
including creation dates and known sources, with `Active` and `Advertised` as
independent badges. A valid kind-18716 announcement not present locally must show
`Secret unavailable`; failed or partial relay lookups must remain `Unknown`, not
`Not advertised`. Run one bounded announcement read only while this diagnostic
component is mounted and unlocked, repeat it only from explicit `Refresh` or after
`Upsert`, and never write NIP-65 or kind-18716 during the read. Never display or
return content-key secrets. Keep `Upsert` in the inventory header and require the
existing local-confirmation/fresh-passkey policy before generating and publishing
a new active key.

Present `Relay announcement` as the first diagnostic group, with its own fixed
status slot above an optional `Remote` key card styled like a local key. Follow it
with `Local content keys`; keep its title and `Last Upsert` status in one
left-aligned cell centered against the `Upsert` button. Separate the groups with
spacing only, not a rule or border.


The Python development server resolves its output directory explicitly instead
of changing its working directory. Rebuilding generated output can replace the
directory without invalidating the running server's working directory.

Activity-log rendering reads/decrypts one page at a time and coalesces concurrent
notifications. Collapsed rows contain a bounded 512-character preview and an
empty JSON body. Materialize the complete record with textContent only when its
details opens; release that text on collapse and retained entries on disconnect.
Keep full audit data and Copy available on expansion; do not truncate storage or
weaken sealed fields to reduce rendering memory.

## Private-messenger delivery contract

- Consume the prepared 0.11.22 library patch: automatic legacy-index migration,
  separate bounded pending-decryption FIFO and event-driven retries. Keep vault
  sync seed storage local. Only committed subscribeContentKeys notifications
  request retries and forward CONTENT_KEYS_CHANGED to the trusted launcher port;
  never include key inventory or secrets. Generic handler/storage failures retain
  their ACK/NACK behavior. Successful content-key publication remembers the
  authenticated event in the shared library cache; failed sends never do.

- Messenger init/update default to local readiness in 0.11.20. Hold inbox drain
  while applying local channels and publish the corresponding account/channel
  snapshot before processing initial callbacks. Do not await remote recovery to
  enable sync; background errors never imply account unavailability. Preserve
  ACK/NACK, local seed storage, lock generations and queued initial deliveries.

`nextMessage()` returns `{ message, ack, nack }` in libp2r2p 0.10.20. Sync must
finish its handler before acknowledging, and nack failed or superseded work.
Never destructively drain a reservation on lock, shutdown or handler failure.

Private-messenger uses the coordinated libp2r2p 0.11 router (`p` recipient,
without legacy router `r` fallback). Do not rename inner sync control tags.
Outgoing seeds no longer depend on relay echo. Consumer apps can persist recovery
seeds and file grants as personal copies through libp2r2p/private-messenger/event-store.
The vault's own synchronization messenger MUST retain its local default seed
storage: synchronizing seeds of messages that synchronize seeds recursively
creates more synchronization data. Do not inject that event-store adapter here.

NostrDB push batches are scoped to their queue and messenger lifetime. On stop or
replacement, stale in-flight results must not report shutdown errors, send the
next chunk or rearm the trailing cooldown. Active messenger/storage errors still
reach onError; lifecycle suppression must not become a blanket error filter.
Observe PrivateMessenger state changes and, after the final pause reason clears,
run one fenced resume pass for existing announcements, parked range asks and
app-backfills, push queues and inbox delivery. Requests receiving
PRIVATE_MESSENGER_PAUSED persist `waitingForResume`, create no retry timer and
preserve any relay retryAt; a reload with an active messenger resumes them.
When `capacity` is the only pause reason and the messenger exposes
`createCapacityEgress()`, NostrDB push may instead drain immediately with a
fresh scoped token. Recheck the current pause reasons before every chunk; any
additional reason parks the queue. Keep existing retry deadlines, `retryWhenOnline`
behavior and chunk ordering. Do not extend this bypass to asks, replies,
announcements, presence, app-backfills or other control traffic. Older
messengers without the API retain the waiting-for-resume behavior.
Capacity diagnostics may include queue kind, required/used/max bytes and pause
reasons plus bounded counts by inner message code, never payloads, filters or
identities. Detailed NostrDB sync diagnostics require the exact `?debug=1`
iframe query and report sanitized queue age, payload bytes, batch sizes, elapsed
time, subscription interruption/recovery and recovery-range outcomes. Keep the
default sink silent without that query.

NostrDB push priority is derived only from stored events. A push payload may
carry additive `priority: 'lower' | 'lowest'`; omission is `normal`, and unknown
or promoting values never raise priority. Personal copies with inner kind 34601
or the obfuscated empty `c` context are `lower`; other personal copies are
`normal`; non-personal-copy events are `lowest`. Never inspect a literal app
context or accept app priority. The library persists this rank internally and
reserves it through the `byDeliveryPriority` IDB index, whose cursor preserves
FIFO within each lane; legacy rows are backfilled to `normal`. Normal chunks
publish immediately without bulk
pacing. Lower/lowest events wait for one 200 ms trailing window, remain separate
by priority, preserve FIFO inside the class, and use bulk pacing. Persist source
events and packed chunks in bounded rejecting IndexedDB queues, advance a
NostrDB score cursor only after source durability, and remove a chunk only after
publication acceptance. Outbox capacity pauses production instead of evicting.
Owner removal clears queues and cursor. Capacity pressure blocks new admission
but still wakes the drain and permits existing durable rows through ACK/NACK.
NostrDB historical range recovery asks use `lower`; the recent tail lane uses
`normal`, and replies inherit only an explicitly lower ask priority. An empty
push flush must not emit the aggregate `push` debug event;
expose `push.idleWakeCount`, `push.idleWakeMs` and `push.lastIdleWakeAt` in the
debug snapshot instead.

Persist NostrDB sync-state mutations into the in-memory authority synchronously
before queuing IndexedDB writes. A caller that mutates and immediately reads the
state must observe the mutation even when the prior write is still pending.
After a persisted normal-priority local range change, debounce a new advert so a
lost push can be reconciled without waiting for the periodic announcement
interval. Bulk/recovery changes must not trigger advert storms.

Both score lanes target `max(advert.maxScore, now + 5s)`, matching the database's
bounded future skew. A legacy `completedScore` above the advertised max is
untrusted and resets below `minScore` so the ascending lane rebuilds it. Track
advert outer envelopes like asks/replies: verify every 20 minutes, republish
missing adverts after at least five minutes, delete superseded adverts, and
retain IDs/secrets until confirmed deletion or expiration plus ten minutes.


## Launcher relay bridge

- Use the coordinated libp2r2p 0.12.17 release, pinned exactly in the
  dev dependency and lockfile. Its live readers stop definitive per-route refusals
  and recover transient errors through bounded offline-aware backoff/cooldowns.
  Keep the existing facade/protocol and standalone fallback. Validate sync,
  NIP-46 and bridge regressions, then validate the production build in untracked `dist/`.
  The private-sync browser fixture must answer connectivity probes at the HTTP
  boundary while keeping the real monitor and recovery code active. Force live
  overflow with a constrained byte budget, not assumptions about a network
  burst reaching one consumer turn. Preserve held EVENT/EOSE/CLOSED ordering;
  restore only future stream limits and let automatic recovery recreate input.

- `src/services/launcher-relay-pool.js` is only a WebSocket facade over the
  dedicated launcher port; registry, routing and physical sockets stay in the
  launcher. Standalone/unsupported launchers retain native sockets.
- Preserve FIFO within each outgoing scheduling class, even if a newer small
  frame fits remaining credit. Match launcher priority/credit policy by parity tests. Keep the outgoing 64-frame/256-KiB credit window and
  256-frame/1-MiB queue limits, including the existing string-length accounting.
- Return trailing receive credits in a microtask. Close releases local buffers
  and suppresses pending refunds; an overflow also sends `RELAY_CLOSE` so the
  launcher releases its attachment. Late `RELAY_ATTACHED` must not reopen a
  closing socket. Receive-queue diagnostics belong to the launcher and must not
  include message contents or account keys.
- Cover ordering, credit return and overflow cleanup in
  `tests/launcher-relay-pool.test.js`; validate the production build in untracked `dist/`.

- Receive refunds echo optional `sequence` as `through`, with `receivedAt` and
  `returnedAt` from performance.timeOrigin + performance.now(). The launcher
  owns incoming budgets, credit validation and bounded latency diagnostics;
  these timestamps acknowledge port handling, not downstream async persistence.
  Remain compatible with frames that carry no sequence or timing metadata.

- NostrDB reply handlers must propagate database/publication failures so the
  parent delivery drain nacks them. Pushes are serialized per owner and retain
  failed/unsent batches for the next cooldown while their runtime stays active.
  A paused messenger parks pushes without a timer or `onError`; resume flushes
  once and preserves any relay `retryAt`. Sync JSONL batches target 128 KiB UTF-8
  plus the 100-record cap; an indivisible oversized event travels alone. Keep
  non-pause native errors visible and never raise browser storage quotas or
  acknowledge an unsent final response. Mark lower/lowest synchronization
  publications with `useBulkPacing: true`; normal priority push chunks stay
  interactive. RelayConnection owns the one-second serial pacing and
  the 1..30 second exponential retry. A relay `retryAt` overrides that local
  backoff. RelayPool owns the configurable rate-limit cap, defaulting to five
  minutes; consumers must not duplicate either mechanism.

- Durable publication owners pass `rateLimitRetries: 0`: content-key jobs and
  revocation rotation, device-relay cadence, sync announcements and NostrDB push
  retries retain their own persisted deadlines. Ephemeral bootstrap/profile
  publications may use the library's guarded one-retry default.

- Trusted-device sync data payloads are validated independently of their Nostr
  event/private-channel envelope. Structurally invalid data-bearing messages use
  `SYNC_PAYLOAD_INVALID`/`SYNC_SCHEMA_UNSUPPORTED` and are sealed in
  `ez-vault:sync-quarantine:v1` before ACK; invalid requests are ACK/drop and are
  never replayed. Operational storage/network/pause failures still NACK.
  Quarantine has 100-record/4 MiB global and 25-record/1 MiB per-peer caps, a
  30-day TTL, and 1 MiB maximum per record. Replay runs once per lifecycle only
  for records from an older decoder version, ahead of inbox delivery, and keeps
  transient failures encrypted without advancing their version. Diagnostics
  contain classifications/counts only, never payloads or identities. Passkey
  promotion must rekey this state with the existing local-state scope. Increment
  `SYNC_QUARANTINE_DECODER_VERSION` whenever an accepted sync payload shape or
  decoder compatibility rule changes.
- Coalesce asks through semantic digests. Content-key announcements and
  `trustedSigners_state_v1` use complete-stream keys ordered by the inner event
  timestamp plus its `ms` tag. Do not read ordering from legacy payload
  `generatedAt`; tolerate and ignore it without changing admission. Missing or
  malformed milliseconds order as zero. Snapshots and trusted-signer removal
  reminders remain in the same stream. Do not coalesce partially invalid payloads.
- With 0.12.17, resolver and `D` identities retain precedence and scope. If both
  are absent, the messenger coalesces all inbox types by Nostr address or event
  ID inside channel and type. Replaceable/addressable versions follow NIP-01;
  hearsay cannot displace direct/signed state.
- Keep `generatedAt` in `nostrDbSync_advertise_kpkr` and use it as `sequence`.
  It is database snapshot freshness and the empty-range score anchor, not merely
  an event timestamp.
- Persist content-key ask coordination under
  `ez-vault:trusted-signer-sync:content-key-asks:v1` by owner and peer. Suppress
  only an exact requested-key set until `retryAt`; changed sets request
  immediately and subsets are not suppressed. Retry only when another
  announcement arrives, using 5 minutes doubling to 6 hours. Clear imported
  keys, empty-missing announcements, removed owners/peers and records older than
  seven days. A failed publication must not create or advance pending state.
- Range-ask attempts increment whenever an existing pending operation is
  replaced, including advertisement, no-reply and resume retries. A new window
  after a successful `hasMore` reply starts at attempt zero. Keep the two-day
  no-reply deadline and the 5-minute..6-hour online retry gate.
- Aggregate ask diagnostics may count emitted/suppressed requests by operation
  code and reason when `?debug=1` is active. Public diagnostics contain counts,
  attempts and timings only; never payloads, filters, event IDs or identities.
- Enable `PrivateMessenger.admitInboundPeer` with an in-memory sync peer guard.
  Use token buckets per channel/sender for 300 messages/minute, 32 MiB/minute
  and 240 work units/minute; announcement codes additionally allow 12/hour.
  Charge content asks 1..5 units, range/app asks 1..10 and push/replies/seeds
  1..33 by 128 KiB blocks. Quota violations are ACK/drop, never NACK/retry.
- Open peer cooldown after three quota or invalid-payload violations in ten
  minutes: 5, 15, then 30 minutes. Drops during cooldown do not extend it.
  Reset escalation after 30 quiet minutes. Never count relay, storage, pause,
  cancellation or local internal errors as peer violations. State is
  controller-memory only; do not mutate trusted signers or create a manual
  blocklist.
- NostrDB pushes carry a per-chunk idempotency key derived only from the sorted
  set of event IDs. Chunk index, `isLast`, queue position and timestamps stay
  out, so an identical retry keeps the key while a repacked chunk gets a new one.
  Content-key replies carry a question-scoped D; NostrDB reply packers receive a
  digest base and append the chunk index. Coalescing never replaces exact event
  deduplication, trusted-sender checks, quarantine, ACK/NACK, pause, high-water
  or physical capacity policy. It is not a per-peer rate limit.


Account presentation (`name`, `picture`, `about`) may come from pairing before
signed metadata is available. Intake never fabricates Nostr profile events.
Metadata sent to or received from the launcher must have a valid signature,
matching account author and expected kind (0/10002). Legacy unsigned timestamp-0
placeholders remain readable for presentation/export only; no bulk migration or
storage reset is required. A valid signed timestamp-0 event is acceptable.
Sync overflow warnings include only bounded operational queue diagnostics.

- Forward Nostr frames and standard relative `retryAfter` params unchanged after
  the launcher normalizes them for consumer delivery. Never accept proprietary
  `@` params or add properties to WebSocket events.
  Outgoing overflow may report operational facts over the internal bridge; the
  launcher treats consumer reports as unverified. Remote origin/policy fields
  do not supply trusted local-failure attribution.

- The 0.11.20 private messenger exposes readStatus/onStateChanged and recovers
  internally owned network/storage pauses. Preserve explicit vault lock ownership,
  durable ACK/NACK ordering and local sync seed storage. Session factory state
  observation is mandatory; do not introduce polling compatibility or custom
  WebSocket properties. Rebuild dist/ from the published lockfile; never commit it.

- Consume the published 0.11.20 patch for cancellable shared publications and
  optional early fallback. Vault sync retains fallbackDelayMs: null, durable
  ACK/NACK ordering and existing lock/pause ownership; no bridge or signer API
  changes. Regenerate dist/ only from the registry-resolved dependency; never commit it.

- The private-sync browser fixture yields between separately granted app API
  calls, allowing the native permission dialog close event to finish. Keep real
  UI permission grants and account/store boundaries; never bypass permissions
  or change launcher modal behavior to make this regression pass.

## Prepared relay package validation

Before registry publication, validate and rebuild with the exact prepared 0.11.22
tarball through public imports. Final lockfiles retain npm URLs and its real
integrity; publish that same archive. The facade preserves params unchanged.

Import kind 18716 as `CONTENT_KEY_ANNOUNCEMENT` from `libp2r2p/kind`; content-key
event helpers no longer export a separate kind constant. Do not add a legacy alias
to the vault's content-key service.

Message DoubleDH encryption waits only for local content-key selection and
persistence. The pinned key's announcement runs through the shared serial
content-key publication coordinator; coalesce by account/key and retry on its
next scheduler turn. RelayConnection owns the bulk pacing and exponential
rate-limit backoff. Periodic refresh uses that coordinator too. Lock, account removal,
rotation and pagehide fence stale continuations, including multi-account refresh
loops. Public signing still requires publication and explicit publish/rotate
operations retain their contracts. Development timings contain identifiers and
measurements only; the additional correlation stays outside NIP07 parameters.

Common NIP44v3 and final DoubleDH conversation keys share one module-private LRU
(32 entries/signer, 128/vault, 60s idle, one timer), with distinct protocol
namespaces. Never expose keys or reuse the NIP44-v2 cache. Captured
crypto/fill references and fresh nonces preserve the secret boundary. Revocation
includes derived signers and pending derivations; lock releases all signers.
Outgoing bridge classification matches the launcher: outer 3560 and validated
AUTH only (3:1; 4 frames/32 KiB reserved). Inner kinds/chunks published directly
are normal; encrypted chunks inside 3560 cannot be distinguished by the pool.
Signer priorities are unchanged. Launcher-owned return scheduling correlates
high private OK/AUTH and intermediate OK/COUNT/EOSE/CLOSED/NEG, preserving
own-stream dependencies. Payload/credit formats and standalone sockets remain
unchanged.

Account revocation conservatively purges the complete new NIP44v3 cache. Do not
add a parallel signer-ownership registry that retains retired secret objects.
Each crypto call pins a private key copy through the synchronous primitive and
zeroizes it in finally; use captured native copy/fill functions. A reentrant
cache purge must never turn an active encryption key into zero bytes. Check idle
expiry after OS sleep using wall time as well as the monotonic timer.
DoubleDH keys bind the actual signer, role, content pubkeys, peer identity, kind
and scope. Select/check content material before every hit; preserve argument
validation and fresh nonces. Content-binding changes purge DoubleDH entries;
unchanged bindings do not. An operation selected before rotation may finish with
its pinned key but cannot reinsert it after invalidation. Root authorization for
derived signers crosses asynchronous selection only as private call context,
never app/launcher parameters. Do not cache raw DoubleDH intermediate secrets.

## Sync priority lanes and non-seedable control traffic

- `resolveInboundPriority` keeps `nostrDbSync_push_kpkr`, `contentKeys_*`, and
  `trustedSigners_state_v1` at `normal` by default (honoring explicit payload
  lowering on pushes), while defaulting `nostrDbSync_ask_kpkr`,
  `nostrDbSync_appAsk_7c93`, `nostrDbSync_reply_kpkr`,
  `nostrDbSync_appReply_7c93`, and `nostrDbSync_advertise_kpkr` to `lower` (or
  `lowest` when requested).
- When `messenger.supportsPriorityLanes === true`, `sync/index.js` drains two
  concurrent lanes — `['normal']` and `['lower', 'lowest']` — with independent
  stalled-handler budgets so slow background asks/replies cannot block
  interactive pushes or key announcements. Legacy/mock messengers without
  `supportsPriorityLanes` retain the single sequential drain.
- `nostrDbSync_advertise_kpkr`, `nostrDbSync_ask_kpkr`, `nostrDbSync_appAsk_7c93`,
  `nostrDbSync_reply_kpkr`, and `nostrDbSync_appReply_7c93` are sent with
  `seedable: false` and defensively filtered by `resolveInboundSeedable` for
  older peers, while `nostrDbSync_push_kpkr`, `contentKeys_*`, and
  `trustedSigners_state_v1` stay seedable.
- `handleAsk` and `handleAppAsk` retain `useBulkPacing: true` and emit sanitized
  `queryElapsedMs` and `publishElapsedMs` in their `reply`/`app-reply` debug
  events.
- While the `normal` drain lane is active, the `background` lane cooperatively
  yields between messages and between `db.add` calls inside `ingestEvents`,
  bounded by whichever finishes first: `normal` becoming idle, 2 `normal` items
  completing, or 2.5 s (zero wait when `normal` is idle).
- Outbound NostrDB pushes (`nostrdb.js`) use the same two-lane model (`normal`
  vs `background` for `lower`/`lowest`): `normal` packs and publishes without
  waiting on in-flight background chunks, while `background` yields before each
  chunk while `normal` is active (bounded by `normal` idle, 2 `normal` chunks,
  or 2.5 s). `handleReply` passes `schedulerClass: 'background'` to `db.add`
  while `handlePush` keeps normal write priority.
- `nostrdb.js` does not reissue `published` asks still present on relays while a
  peer appears offline; it reissues (marking the old ask `deleting-ask` for
  NIP-09 deletion) after 20 min of idle only when a newer `advertise` proved the
  peer online after `lastAskPublishedAt` or partial reply chunks arrived without
  `isLast`. A newer `advertise` opening `gap-head` may also preempt a `descent`
  ask idle for ≥ 2 min (likewise scheduling NIP-09 deletion of the old ask).
- `sync/index.js` tracks pending announcements and retries independently across
  content keys, NostrDB range advertisements, and trusted-signer state:
  `onRangeChanged` schedules only `announceRange`, `onContentKeyChange`
  schedules only `announceContentKeys`, and `trustedSigners_state_v1` is
  published only on full announcements (startup, trusted-signer changes,
  online/resume recovery, periodic interval) or its own retry deadline.
  Active `queryExchangePresence` checks evaluate presence only on the channel's
  configured relays (`relaysForChannel`), ignoring unrelated legacy mirror
  relays so an expired ask republishes promptly, while `deleting-*` records
  continue querying and sending NIP-09 deletions to all recorded event relays.
- `device-relays.js` probes relay reachability with `{ ids: ['0'.repeat(64)], limit: 0 }`
  instead of `{ limit: 0 }` so relays that reject overly broad filters (such as
  `44b-relay`) return `EOSE` rather than `CLOSED` without querying stored events.
- `helpers/window-message.js` rejects timeouts with an `Error`
  (`code: 'WINDOW_MESSAGE_TIMEOUT'`) and grants a single 30 s wake-up grace
  window when wall-clock drift exceeds 5 s (mobile/OS tab suspension).
- `<activity-log>` renders its `<table-saw>` table lazily only while its parent
  `<accordion-panel > details>` is open (coalescing open-state log bursts at
  250 ms) and tears the table down on collapse and on `resetVaultView()`. While
  collapsed it keeps `[data-empty]` synced via `messenger-log.hasEntries()`
  (backed by an in-memory existence cache + O(1) IDB `count()`) without reading
  or decrypting log rows. `table-saw.js` reads `textContent` and caches header
  `font-weight` to avoid forced synchronous layout on rebuilds.
