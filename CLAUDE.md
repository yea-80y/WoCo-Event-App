WoCo App — decentralised event platform on Swarm + Ethereum.

PUBLIC FILE — this repo is public. Architecture, conventions and code map only.
No server addresses, SSH targets, deploy commands, or env-secret management here:
that lives in CLAUDE.local.md (untracked, gitignored). Keep it that way.

This file is loaded into EVERY session. Keep it short and high-signal — depth belongs
in `docs/` and gets read on demand. If a section grows past a screen, move it out.

============================================================================
WHERE THE DEPTH LIVES
============================================================================

  README.md                       # public front door (rewritten 2026-09-08)
  docs/README.md                  # INDEX of all docs, sorted by how far to trust each
  docs/ARCHITECTURE.md            # the map: layers, trust boundaries, one ticket traced
  docs/IDENTITY_AND_KEYS.md       # all four keys, the one seed, sealed envelopes, API auth
  docs/PASSKEY_WINDOW.md          # passkeys run in a window on auth.woco.eth.limo (RP ID); app never sees the PRF
  docs/SWARM_DATA_MODEL.md        # SOC/CAC addressing, versioned feeds, topics, bands
  docs/TICKETING.md               # issuance -> sale -> mint -> door
  docs/SITE_BUILDER.md            # sites: publish/deploy, feeds, quota
  docs/CONTRIBUTING.md            # setup, tests, CI gates, conventions
  docs/LICENSING.md               # packages/shared + contracts MIT, rest FSL-1.1-MIT; licensor WoCo Network Ltd
  docs/DEVLOG.md                  # running history of completed work + roadmap
  docs/NEXT.md                    # current working order
  docs/PAYMENTS_INTEGRATION.md    # Stripe mechanics, crypto rail (off), reservations, ticket card
  docs/PAYOUTS.md                 # AUTHORITY on payouts — manual, released after the event
  docs/PRICING_AND_EMAIL.md       # ALL fee arithmetic (§7, §15–§17). Never restate rates elsewhere.
  docs/EMAIL_NEXT_HANDOVER.md     # email subsystem state + what is next (start here for email work)
  docs/MARKETING_COMPLIANCE.md    # marketing lists, suppression, RFC 8058, abuse gate
  docs/SWARM_SOCIAL_PLAN.md       # AUTHORITY on likes/follows (Swarm-native, not EAS)
  docs/EAS_LIKES_HANDOVER.md      # SUPERSEDED rail — kept for its abuse model only
  docs/STYLUS_AGGREGATOR.md       # SUPERSEDED — went with EAS
  docs/MULTI_PAGE_SITE_BUILDER.md # site builder background
  docs/AI_LINKS.md                # a person's own AI prepares an event, website or email as a link: ai.txt, the link formats
  docs/SEO_PLAN.md                # SEO + custom domains
  docs/legal/                     # DATA_INVENTORY, PRIVACY_POLICY, ORGANISER_TERMS, DPA
  docs/CRYPTO_AUDIT_2026-04-08.md + docs/SECURITY_FIXES_2026-04-09.md

============================================================================
STACK & STRUCTURE
============================================================================

- Frontend: Vite + Svelte 5 (runes) + TypeScript — `apps/web`
- Backend:  Hono + TypeScript — `apps/server`
- Storage:  Swarm feeds (no database)
- Auth:     EIP-712 session delegation (wallet → session key)
- Monorepo: npm workspaces

apps/web/              # Vite + Svelte main platform UI
apps/server/           # Hono API server (Swarm relay + auth)
packages/shared/       # Shared types, object schema, constants (single source of truth)
packages/embed/        # <woco-tickets> (IIFE 51KB, guest Stripe checkout) + <woco-lap-count> (42KB, separate bundle)
contracts/             # WoCoEscrow.sol + deploy scripts

============================================================================
FEATURE FLAGS — READ BEFORE ASSUMING A RAIL IS LIVE
============================================================================

`packages/shared/src/features.ts` is the source of truth. Currently OFF:

  cryptoPaymentsAllowed = false   # crypto rail built but unreachable (deferred to #41)
  freeEventsAllowed     = false
  badgesAllowed         = false   # badge/drop creation + gated ticket sales (#664); Objects page stays (dashboard link)
  shopAllowed           = false   # shops, POS, spend-permission draws (#124)
  walletLoginAllowed    = false   # MetaMask/WalletConnect login: phishable sign-to-derive seed (#186)
  accountBackupsAllowed = false   # email accounts' Protect backups; passkey accounts add passkeys (#186)
  webhooksAllowed       = false   # dashboard order webhook: its relay was our server's one plaintext attendee path
  seatedEventsAllowed   = false   # allocated seating (docs/SEATING.md): on only when every slice there has shipped
  holdingReceiptsAllowed = false  # private ticket receipts: on only with the app's Keep page, and email click tracking OFF
  resaleAllowed         = false   # ticket resale (/api/resale): on only when matching, refunds, screens and the scanner have shipped
  coasterCreditsAllowed = false   # coaster credits + lap diaries (profile Credits, /coaster, verify.html): rebuilt for the campaign
  (also off: agentCommerceAllowed, coinbaseLoginAllowed, organiserSendingDomains)

Flags gate UI AND server validation in lockstep — an old client cannot reach a disabled
rail past the API. Stripe card payment is the ONLY live payment method.

============================================================================
DEV & DEPLOYMENT
============================================================================

DEV COMMANDS:
  npm run dev:web        # Vite dev server :5173
  npm run dev:server     # opens SSH tunnel to Hetzner bee, then tsx watch :3001
  npm run build:web      # production frontend build
  npm run build:server   # tsc typecheck + build
  npm run build:embed    # BOTH bundles → dist/woco-embed.js, dist/woco-count.js + dist/overlay.html
  npm run build:site     # generated-site build → apps/web/dist-site/
  npm run build:multisite # deployed-site runtime → apps/web/dist-multisite/
  npm run build:auth     # passkey sign-in window → apps/web/dist-auth/ (immutable, Safe-pinned)
  npm run dev:auth       # dev window on :5174 for the dev app on :5173 (run beside dev:web)

- Server deploy goes through `scripts/deploy-server.mjs` — it refuses an unclean tree, a
  HEAD that is not `origin/main`, a linked worktree (which lacks the untracked files
  `--delete` would then remove) and a non-monorepo root, dry-runs first and prints the
  removal count, re-checks cleanliness after the prompt, and stamps the verified commit so
  `/api/health` reports what is actually running (#125). The destination comes from
  `WOCO_DEPLOY_HOST`/`WOCO_DEPLOY_PATH`, never from this repo.
- All operational detail (dev bee tunnel, deploy procedure, env management, required
  production secrets) lives in CLAUDE.local.md — untracked, this machine only.
- Public shape: backend = Docker Compose stack (bee + bee-proxy + server) on a VM;
  frontend = Swarm feed behind gateway.woco-net.com and woco.eth.limo; API =
  events-api.woco-net.com. Deploys are manual (rsync + compose rebuild).
- IMPORTANT for dev: `npm run dev:server` tunnels to the PRODUCTION bee — anything you
  publish locally lands in the real platform feeds. Be careful. The one thing a dev
  server never does is rebuild the public events directory: the dev scripts set
  `DIRECTORY_PUBLISH=off` (a rebuild would publish the laptop's own listing).
- Required server env (names only; see `apps/server/.env.example`): EMAIL_HASH_SECRET,
  PAYMENT_QUOTE_SECRET, STRIPE_WEBHOOK_SECRET + STRIPE_WEBHOOK_SECRET_PLATFORM,
  SHOP_SPENDER_SECRET, ZERODEV_RPC, POSTAGE_BATCH_ID, FEED_PRIVATE_KEY, ALLOWED_HOSTS,
  PUBLIC_API_BASE, WOCO_EVENT_CHAIN_ID (no default since #607 - boot refuses).
  Optional: SOCIAL_INDEXER_PRIVATE_KEY — signs the indexer's published evidence reports
  (#312), never user data; its address must match `SOCIAL_INDEXER_ADDRESS` in `packages/shared`.
  Unset = reports served on request, never published.
  Sub-ENS: `SUB_ENS_SPONSOR_PRIVATE_KEY` — the NAMES sponsor (mints + relays holder-signed
  pointer/release writes), never the same key as `WOCO_SPONSOR_PRIVATE_KEY` (boot refuses);
  unset = names 503. The platform holds NO key that can repoint a name (registrar v2.2).
  `ATTENDEE_STAMPER_PRIVATE_KEY` owns the attendee order batch (#546): unset, or no active batch it
  owns (`/api/ops/attendee-batch/register` + `/activate`), and checkout refuses (503). Never FEED_PRIVATE_KEY.
  Register the production batch on the production server ONLY: a second ledger for it evicts live orders
  (dev scripts blank the key for this reason).
  Ledger2 relay: `LEDGER2_RELAY_PRIVATE_KEY` pays the gas for organiser-SIGNED ledger2 changes (capacity,
  cutoff, seats, cancel; `routes/ledger2-relay.ts`); no role on any contract, boot refuses it equal to any
  other platform key; once ledger2 is configured, unset = those changes 503 and `ledger2Relay` red.
  `LEDGER3_MINT_SEED_SECRET` (32 bytes hex, equal to no other value or boot refuses): half of what makes a paid order's ticket keys again on ledger
  version 3 (`lib/ledger3-mint/keys.ts`); unset = no card sale there, `ticketKeys` red. Check `ticketKeys.secretFp` after an env change.
  Sponsorship (#758): `ZERODEV_POLICY_SECRET` + `ZERODEV_PROJECT_ID` — the ZeroDev custom gas policy
  webhook (`/api/zerodev/policy/:secret`); unset = every sponsored userOp refused, `zerodevPolicy` red.
  Optional `ZERODEV_POLICY_MAX_OP_COST_WEI` (per-op ceiling, default 5e14).
  Safe accounts on Base (Phase 5, only when `ACCOUNT_STACK` in `@woco/shared/account/stack` is "safe"):
  `PIMLICO_API_KEY` + `PIMLICO_SPONSORSHIP_POLICY_ID` (a key without a valid id refuses boot on either stack;
  unset = sponsorship 503), optional `SAFE_SPONSOR_MAX_OP_COST_WEI` (lowers the shared 5e14 only), and a keyed
  `RPC_URL_8453` (sign-in reads it; `accountChain` alarms). Health sections follow the stack.
  `STORED_ADDRESSES_SEAL_KEY`: the PUBLIC key (X-Wing, 2432 hex) the stored-address list is sealed to. Needed
  wherever `ETHERNA_PLATFORM_BATCH` is set: unset = nothing is listed and `storedAddresses` is red. The private
  half never goes in any server env.
  Optional: `CAMPAIGN_ISSUER_PRIVATE_KEY` — signs referral confirmations + badges
  (#476), address must match `CAMPAIGN_ISSUER_ADDRESS`; unset = confirm 503s.
  Also optional, all with defaults baked in (#421/#522/#420/#598/#662 health alarms; a bad value is
  ignored and reported as `configError`, never fatal): `PAYMASTER_DEPOSIT_MIN_ETH`,
  `POSTAGE_TTL_MIN_SECONDS`, `POSTAGE_UTILIZATION_MAX_PCT`, `BEE_CHAIN_LAG_MAX_BLOCKS`,
  `BEE_CHEQUEBOOK_MIN_XBZZ` (our bee's chequebook, default 0.1, #1073),
  `ENS_MAINNET_RPC_URL`, `ENS_EXPIRY_MIN_DAYS`, `SUB_ENS_SPONSOR_MIN_ETH`,
  `TICKET_SPONSOR_MIN_ETH` (ticket sponsor gas, default 0.0005, #706),
  `TICKET_MINT_ALLOWANCE_MIN` (ledger sponsor mint-cap headroom, default 10), `TICKET_MINT_ALARM_PCT`
  (busy-hour share of the cap, default 50, #672). `GET /api/health/alarms[?sections=a,b.c][&except=d]` is 503 when a
  watched section is red (`except` = all but those, so a new alarm is watched by itself) - point the uptime monitor there, not at `/api/health` (always 200).

============================================================================
AUTH ARCHITECTURE
============================================================================

FIVE keys per account — items 1, 2, 4, 5 and 6 below; item 3 is the SEED, which is not a key.
(Four after #518 removed the ed25519 holder key, 2026-09-10; the organiser key, 6, came with
ledger2, 2026-11-01; issuer-curve migration #443, PRs #447–#453, 2026-09-01).
Full map + why each exists: `docs/IDENTITY_AND_KEYS.md`.
1. Primary wallet (secp256k1) — permanent identity
2. Session key (secp256k1, random, 30-day expiry) — signs API requests
3. Identity SEED (32 bytes) — NOT a key: the HKDF root for 4, 5 and the X25519 encryption
   key. Wallet/email: keccak256 of ONE deterministic EIP-712 signature under "WoCo Account
   Keys" / `DeriveAccountKeys`, so a fresh device needs TWO signatures total (session
   delegation + this). PASSKEY (#642): HKDF of the PRF output, no signature, never through a
   secp256k1 key — labels FROZEN in `packages/shared/src/crypto/passkey-prf.ts`, derived ONLY in the passkey window
   (RP ID `auth.woco.eth.limo`; the app never holds the PRF, `docs/PASSKEY_WINDOW.md`). A passkey seed at rest is LOCKED
   under a PRF-derived key (#746): an unlock (sign-in, or the confirm `auth.ensureOrganiserUnlock()` asks before every
   organiser action) opens it for 2 h across reloads, one constant `SEED_UNLOCK_POLICY`; everyday posts sign with a cached
   feed signer (`ensureContentSigner()`) and never ask. `ensureIdentitySeed()` returns a
   BOOLEAN (is the seed available), never a public key. The ed25519 HOLDER key it used to
   derive is GONE from every launch path (#518): `creatorObjectKey` and `holderPubKey` are deleted
   end to end, and no auth surface holds an ed25519 key. Two OUT-OF-LAUNCH-SCOPE rails still
   specify the curve in frozen formats (`woco.credit.v1` holderSig, `woco.cert-challenge.v1`)
   and derive it lazily from the seed themselves — `apps/web/src/lib/credits/holder-key.ts`,
   `@noble/ed25519` imported DYNAMICALLY so it stays out of the eager bundle
   (`apps/web/test/no-eager-ed25519.test.ts` fails if that regresses). CONSEQUENCE: the
   platform holds NO holder identity, so `/attendee-keys` serves none and the cert-issuance
   surface reports every attendee un-certifiable until the cert rail migrates to secp256k1.
4. Issuing key (secp256k1, HKDF from the same seed, generation-parameterised —
   `packages/shared/src/crypto/issuing.ts`) — organiser side: signs manifests + certs.
   Identity of record = its 20-byte ADDRESS, bound to the parent by proof-of-possession
   at every create and by the issuer registry (`woco/issuer/{parent}`, parent-signed
   EIP-712 statements; rotation = a gen bump, no new secret at rest)
5. Content-feed signer (secp256k1, HKDF from the SAME seed as 4 — info "woco/feed-signer/v1",
   `packages/shared/src/crypto/feed-signer.ts`) — its address OWNS the user's content SOCs.
   NO signature of its own since 2026-09-10: it used to sign-to-derive under its own domain
   and be stored + escrowed as an independent secret with a "stored copy wins" rule. The seed
   IS that rule now — one AAD-bound slot, one escrow secret, and a rotated credential cannot
   fork the feeds because it cannot change the seed. Never falls back to platform signing.
   Coinbase Smart Wallet stays parked (non-deterministic 1271 ⇒ no reproducible seed).
6. Organiser key (secp256k1, HKDF of the CURRENT account secret — info "woco/organiser-key/v1",
   `packages/shared/src/crypto/organiser-key.ts`) — signs a ledger2 event's terms (supply,
   cutoff, cancel, seat moves) as EIP-712 anyone can submit; named on chain per event (per ACCOUNT on
   ledger version 3; what a version does = `@woco/shared/ticket/ledger-traits`, never `=== "ledger2"`) at
   registration after a proof-of-possession binding (`lib/event/organiser-key.ts`). Derived on
   use after the organiser unlock (`apps/web/src/lib/auth/organiser-key.ts`), zeroed, never stored.

ACCOUNT SECRET GENERATIONS (#186): a passkey removal makes a RANDOM account secret S_{g+1} (S_0 =
the seed); keys 5, 6, the X-Wing order key and the door-pass secret P derive from the CURRENT one
(the issuing key stays on S_0). The current generation is a key ring named onchain by `WoCoKeyRing`
(`@woco/shared/keyring/*`), set in the same Kernel op as the co-owner change. Clients sign/seal only
on a CONFIRMED-current verdict (`apps/web/src/lib/keyring/account-keys.ts`, lazy); the server reads
events under the ring's signer and refuses boxes sealed to a replaced key. `docs/IDENTITY_AND_KEYS.md`.

NAMING (owner decision, extended 2026-09-10): the retired noun is gone from every code
name, file name and wire literal, so a real 0xPARC POD integration would arrive into an
empty namespace. The product noun is **object** (never a bare `object`/`Object`
identifier — always compounded: `ObjectKind`, `objectEntry`, `objectsRouter`), and the
key material is the **identity seed**. Topics are `woco/object/*`, routes `/api/objects`
and `/creator/objects`, storage keys `woco:auth:identity-seed` / `woco:auth:seed-address`.
`packages/shared/test/no-pod-source.test.ts` fails CI on any reintroduction, and on any
bare `object`/`Object` declaration. The ONE thing frozen through it all is the account-keys
EIP-712 message (`ACCOUNT_KEYS_*`), which was renamed separately on 2026-09-10.

Login methods. AUTHORITATIVE LIST = `AuthKind` in `packages/shared/src/auth/types.ts`
(`"web3" | "passkey" | "web3auth" | "coinbase" | "zupass" | "none"`) — read it there.
`zupass` is declared but NOT implemented (needs an ed25519 adapter).

REMOVED — do not reintroduce from old docs: Para embedded wallet and the local browser
account (secp256k1 in IndexedDB) were both deleted in `e127c97` to cut eager bundle size.
`backup-signer.ts:173` carries a comment explaining why. Websites and event pages carry NO login code:
their builds swap the store for `lib/auth/signed-out.ts` (`vite-plugins/signed-out.ts`).

Deferred signing: login just connects; the signatures are asked for on the first action
that needs them, through ONE entry point — `auth.ensureAccountSetup({ identity })`, which
plans the outstanding steps (`lib/auth/account-setup-plan.ts`) and, for external wallets
only, explains them first via `AccountSetupSheet`. Never call `ensureSession()` +
`ensureIdentitySeed()` in sequence at a call site and never count the prompts: how many a
person sees depends on the login kind (passkey/web3auth sign the session silently) and on
what is already on the device. `ensureIssuingKey()` (`lib/auth/issuing-key.ts`) wraps the
seed + derivation — FAIL LOUD when no seed, never another signer.

Global login popup pattern: `loginRequest.request() → Promise<boolean>` — opens
`LoginModal` from any component. Used by ClaimButton, PublishButton, nav.

CANONICAL REQUEST SIGNING (auth v2, 2026-04-09):

  woco-session-v1\n{METHOD}\n{path}\n{timestamp}\n{nonce}\n{sha256(rawBody)}

Signed EIP-191 by the session key. Server rebuilds the challenge from `c.req.text()`
(raw body bytes — no parse/re-stringify) and `verifyMessage`s it. Timestamp window ±5 min.
All auth material lives in headers:
  X-Session-Address | X-Session-Delegation (b64 JSON) | X-Session-Sig | X-Session-Nonce | X-Session-Timestamp

Session revocation: `POST /api/auth/revoke-session` (single nonce) or `/api/auth/revoke-all`
(all sessions for parent before now). State in `.data/revoked-sessions.json`.

============================================================================
SWARM
============================================================================

- Frontend Bee gateway: https://gateway.woco-net.com (dev) / gateway.ethswarm.org (generated prod sites)
- Backend Bee (in-cluster): http://bee-node:1633 (internal docker DNS, set as BEE_URL on the VM)
- Postage batch: `POSTAGE_BATCH_ID` (server-only)
- Frontend deploys (`scripts/`) use two batches: feed updates + manifests on the core batch (`POSTAGE_BATCH_ID`,
  never replaced, only topped up), app + scanner bundles on a builds batch (`BUILD_BATCH_ID`, replaced when full).
  `scripts/swarm-batches.cjs` refuses the deploy on a bad split, a builds batch under 1 day or 3/4 full. The live
  app names its builds batch in index.html (`woco-build-batch` meta); `/api/health` `postage.builds` is red under 2 days.
  The app feed topic is `woco-app-v1` (since launch).
- Site runtime releases go ONCE, erasure-coded, on a releases batch of their own on Etherna (`RELEASE_BATCH_ID`).
  When it fills, the next release goes on a new one; the old batch stays topped up until the pages on its releases
  are republished (each release is kept as uploaded in `RELEASE_ARCHIVE_DIR`; no tool stores one again yet). Only
  the one-chunk descriptor update goes on core. `publish-site-runtime.cjs --hold` uploads and checks without
  publishing; `--release-held` makes that release the latest. The server env takes `RELEASE_BATCH_ID` only to
  watch it (`/api/health` `postage.releases`, red under 2 days or off the chain), and the script refuses a batch
  the live server is not watching: set the server's first. On the server it may be a comma-separated list: a
  replaced batch STAYS on it until the pages on its releases are republished - nothing else watches it.
- Feed private key: `FEED_PRIVATE_KEY` (server-only). Owns PLATFORM feeds — directory pointer,
  site events index, creator site directory, issuer-log relay, recovery status, marketing pointer,
  shop config, passport collection — PLUS any event/site feed whose client sent no feed signer.
  User content feeds are owned by the user's OWN signer (key 5 above). The site events index
  stays platform-signed BY DESIGN: it carries `creatorFeedSigner` and is consumed on the
  claim/payment path, so it is a server-written TRUST CARRIER (`routes/sites.ts`)

PATTERNS:
- Feed data = 4096-byte binary pages (128 slots × 32 bytes); JSON feeds pad with null bytes
- Topic naming: `woco/{domain}/{entity}/{id}`
- Retry with exponential backoff for feed propagation delays

FEED TOPICS:
  woco/event/directory/snapshot/{gen}     # Global event listing: pointer to the snapshot blob (docs/EVENTS_DIRECTORY.md)
  woco/event/{eventId}                    # Event details + ticket series
  woco/event/creator/{ethAddress}         # Per-organiser event index (never deleted from)
  woco/object/collection/{ethAddress}     # User's collection
  woco/recovery/{kernelAddress}[...]      # Recovery escrow + status + by-guardian hint (see topics.ts)
  woco/issuer/{parentAddress}             # Issuer-registry statement log (parent-signed)
  woco/profile/data/{ethAddress}          # User profile
  woco/profile/avatar/{ethAddress}        # Avatar ref (separate feed → independent updates)
  woco/legal/privacy-notice/{ethAddress}  # Organiser's privacy notice (client-signed; served via /api/privacy-notice)
  woco/marketing/list/{ethAddress}        # Sealed contact-list pointer
  woco/site/config/{siteId}               # Site JSON (config + theme + pages)
  woco/site/{siteId}/events               # SiteEventsIndex
  woco/site/creator/{ethAddress}          # Creator's site directory (page 0 + one overflow blob, #950)
  woco-multisite-{siteId}                 # Per-site feed → latest BZZ content hash (for ENS)
  woco/holding/v1/{HMAC(salt_g, …)}       # Buyer's own receipt copies + list: own copy signer + salt from the CURRENT account secret (holding/copy.ts)
  woco/names/v1/{chainId}/{registry}/{acct} # Names the account holds, hints the chain checks (Safe stack; sub-ens/names-record.ts)
  woco/registry/verified-frontends        # [planned] content hash registry

============================================================================
TICKET / CLAIM FLOW
============================================================================

Payment mechanics: `docs/PAYMENTS_INTEGRATION.md`. Payouts: `docs/PAYOUTS.md`.

TICKETS:
- Series = event ticket type (`totalSupply`, metadata, image)
- Editions = individual tickets ("object data") — committed by a Merkle root in a
  manifest the creator's ISSUING key personal-signs; nothing signs per-edition
- Formats: `woco.manifest.v2` + `woco.edition.v1` (tickets/badges) · `woco.cert.v1` +
  `woco.cert-challenge.v1` (awarded certificates). The v1 formats are DELETED and every
  verifier dispatch-refuses them; creates also require the `issuerBinding` PoP, verified
  and pinned server-side (`.data/issuer-bindings.json`)
- Always-on encryption: every claim encrypts `seriesId + claimerAddress/Email` for the
  organiser dashboard, even without order form fields

BUYING — THERE IS NO CLAIM ENDPOINT (corrected 2026-09-08). The v1 rail's per-kind claim
paths (wallet / email / passkey, the 3-per-15min email limit, the in-flight lock + per-series
write queue) went with #207 and are NOT in the tree. `routes/claims.ts` serves only
`GET /:eventId/series/:seriesId/claim-status`. The one live path is:

  reserve (10-min hold, atomic) → Stripe checkout → webhook → fulfilment:
  seal order to the organiser's X-Wing key (#642) → one EPHEMERAL BURNER keypair per
  ticket → `batchClaimFor` as the sponsor → burner signs its ticket message,
  key DISCARDED → email the ticket

- Ticket trust root = the on-chain `slotOwner`. A ticket verifies when EIP-191 recover of
  `buildTicketCanonicalMessage` equals it. `unverified` (chain unreachable) is a DISTINCT
  verdict from `invalid` — never collapse them
- Which on-chain event to mint against comes from SERVER state (the id validated into the
  Stripe session, else `onchain-events.json`) — NEVER re-read from the event feed at mint
  time (#426: for a Phase B event that feed is the creator's own SOC, so re-signing it after
  checkout re-pointed the mint with the money already taken)
- Inventory is bounded by reservations + the per-network seat cap (`seat-cap.ts`, #223) plus
  the contract's own `nextSlot` — not by a server-side write lock
- Server uses the VERIFIED parentAddress, never an address from the request body
- Email addresses are HMAC-SHA256 (`hashEmail`); `EMAIL_HASH_SECRET` is MANDATORY and the
  legacy unsalted path is deleted. Still used by marketing + bounce suppression
- No free-ticket path exists (no v2 mint path for one) — `freeEventsAllowed = false`
- No sale without the organiser's CONFIRMED privacy notice (owner 2026-10-11): reserve, create-checkout and
  the agent rail refuse `PRIVACY_NOTICE_REQUIRED` (409) / `_UNAVAILABLE` (503, fail closed), read under
  `eventKeys` through `lib/legal/notice-gate.ts`. Public pages never show the pre-filled draft.
  `docs/legal/ORGANISER_PRIVACY_NOTICE.md`
- Full lifecycle: `docs/TICKETING.md`

APPROVAL FLOW — REMOVED with the v1 claim-rail retirement (#207): routes, flags and
UI are all gone. Do not reintroduce from old docs; #202 tracks its return on the v2
contract rail.

============================================================================
SOCIAL GRAPH — SWARM-NATIVE, NOT EAS (#4)
============================================================================

LIKES AND FOLLOWS LEFT THE CHAIN. Live rail = `woco.like.v1` / `woco.follow.v1`,
chain-free Swarm statements written to the USER'S OWN feed (`packages/shared/src/social/`,
`apps/web/src/lib/social/`, `routes/social.ts`). Authority: `docs/SWARM_SOCIAL_PLAN.md`.
Frozen rules every statement type shares: `packages/shared/src/statement/discipline.ts`.

- Author IS the feed owner, so the SOC signature already binds authorship and the version
  sequence already orders — hence NO holder, NO holderSig, NO seq on these payloads
- Retraction is `value: false`, never a deletion (a SOC cannot be deleted, and absent is
  indistinguishable from never-existed)
- Like/follow STATEMENT feeds are PINNED to band 0 (latest-wins ⇒ no growth axis) — NEVER
  band-walk those. Their SUBJECT INDEX genuinely is banded and IS discovered by walking openers
  (one version per new subject, never removed). Do not conflate the two
- Subjects are keyed by ACCOUNT ADDRESS (owner decision 2026-09-03), not a name namehash —
  a namehash keyed an audience to something governance/custody could move
- Counting is an INDEXER's job, not the platform's; it can publish evidence reports
  (`statement/evidence-report.ts`, #312)
- Writing one needs the SAME unlock as a name (ticket, Stripe, confirmed invite — `lib/gate/check.ts`):
  the relay refuses like/follow formats with `ticket_required` (`routes/swarm.ts`, owner 2026-10-01),
  and `toggleSocial` turns that into the unlock popup

EAS LIKES RAIL DELETED 2026-09-12 (#475) - `shared/src/likes/`, `routes/likes.ts`, `lib/likes/*`,
`api/likes.ts` and ProfilePage's Following/Trending are all gone. EAS is gone from the tree (#476,
2026-09-13): referrals and cohort badges are Swarm-native signed records
(`packages/shared/src/campaign/records.ts`, server `lib/campaign/issuer.ts`, client
`lib/campaign/records.ts`); `packages/shared/test/no-eas.test.ts` fails CI on any EAS symbol.

============================================================================
MULTI-PAGE SITE BUILDER
============================================================================

Builder UI lives at `#/build` inside the main WoCo app. Deployed sites are standalone BZZ
collections on Swarm — no server at runtime. Background: `docs/MULTI_PAGE_SITE_BUILDER.md`.

SCHEMA: `packages/shared/src/site/types.ts` is the single source of truth (Site, ThemeTokens,
Page, Section union, SiteEventsIndex, SiteDirectory[Entry], SiteRuntimeConfig → injected as
`window.SITE_CONFIG` at deploy time). Read it there.

PUBLISH FLOW (two-step):
1. `POST /api/sites` → writes Site + SiteEventsIndex feeds atomically; upserts
   SiteDirectoryEntry into the creator's directory feed
2. `POST /api/sites/:id/deploy` → the BROWSER builds the site on the shared runtime release
   (`@woco/shared/site/collection`: SITE_CONFIG + SEO/PWA meta rendered, release linked, 6 objects
   ~3 KB, #1032); the server rebuilds it from its own copy of the release and stores its build only
   if byte-identical, writes the content hash to the per-site feed, auto-whitelists hashes on the
   gateway, re-upserts the directory entry. No runtime copy on the server. Returns
   `{ contentHash, feedManifestHash, siteUrl, runtimeVersion }`. New runtime = a release
   (`node scripts/publish-site-runtime.cjs`), not a server deploy

AUTH: all write endpoints require the same EIP-712 session delegation used by events. Owner
is stamped server-side from the verified parentAddress. Save, logo upload, deploy and adding an event also need a Stripe-verified
organiser, on EVERY gateway (2026-10-02 — the router's free-hosting check alone covered only the Etherna
fallback). An own Etherna batch no longer lets an account past (2026-12-15). Designing is open to anyone (2026-12-28):
until Publish the site and its photos stay in the browser (`builder/{site-drafts,held-photos.svelte}.ts`).

SITE IDS PROVE THEIR OWNER: `s2-{nonce}-{tag}`, the tag derived from the owner's account address
(`@woco/shared` `site/site-id.ts`, format FROZEN). Every site write checks the id against the verified
parent BEFORE any Swarm read (`lib/site/site-owner-rule.ts`), so no pointer state decides ownership.
Old random ids are refused (409 `SITE_ID_RETIRED`) except three test sites listed there. The builder
gives a draft its id at the first signed-in save (`builder/owned-site-id.ts`), never before sign-in.

MY SITES: `GET /api/sites/mine` reads the creator's Swarm directory. localStorage
`woco:my-sites` is a write-through cache seeded for instant paint; the API is truth.

EVENT LOADING (deployed site): `GET /api/sites/:id/events-full` — bundled, kept on the
server a day and re-read behind after 5 min (`lib/site/site-events-list.ts`; one event's details the same way,
`lib/event/event-details.ts`: a new way to change an event must drop both, through `invalidateEventCache` or
`organiserSaved`) + Cache-Control for CF edge; client 2h stale-while-revalidate. Preview mode skips cache.

SEO: `siteDescription` injected at DEPLOY time (meta description, og:*, twitter:card;
ogImage = logo Swarm ref); MultiSiteApp updates meta description per-page at runtime.

TEMPLATE PRESETS: pub-venue-v1 · nightlife-v1 · clean-modern-v1 (`TemplateId` in
site/types.ts is the list). `newSiteFromTemplate()` in shared.

============================================================================
CONVENTIONS
============================================================================

- TypeScript strict mode everywhere; shared types in `packages/shared`
- Env vars: `VITE_` prefix for frontend, plain for server
- API responses: `{ ok: boolean, data?: T, error?: string }`
- Addresses: lowercase for deterministic feed topics
- Hex: no `0x` prefix for Swarm refs (Hex64), `0x` prefix for eth (Hex0x)
- CSS: use `var(--token)` from `app.css`, never hardcoded hex
- Svelte 5 runes (`$state`, `$derived`, `$effect`) — no stores API
- Hono: `AppEnv` type in `src/types.ts`; `SESSION_TYPES as unknown as Record<string, TypedDataField[]>`

============================================================================
KEY FILE MAP
============================================================================

AUTH (frontend):
  apps/web/src/lib/auth/auth-store.svelte.ts         # main state machine + signRequest
  apps/web/src/lib/auth/login-request.svelte.ts      # global login popup trigger
  apps/web/src/lib/auth/signing-request.svelte.ts    # EIP-712 confirm dialog trigger
  apps/web/src/lib/auth/session-delegation.ts        # session key + delegation
  apps/web/src/lib/auth/identity-seed.ts             # identity-seed derivation + AAD-bound storage
  apps/web/src/lib/auth/passkey-window.ts            # opens the passkey window, one request, one answer
  apps/web/src/auth-window/                          # the window itself: every WebAuthn ceremony + PRF derivation
  apps/web/src/lib/credits/holder-key.ts             # ed25519 holder key — credits/cert rails ONLY, dynamic import
  apps/web/src/lib/auth/issuing-key.ts               # ensureIssuingKey() — fail-loud wrapper
  apps/web/src/lib/auth/ensure-action.ts             # requireAccountForAction() gate
  apps/web/src/lib/auth/signers/{index,web3-signer,passkey-signer,coinbase-signer,local-signer}.ts
  apps/web/src/lib/auth/{web3auth-account,passkey-account,kernel-account,coinbase-account}.ts
  apps/web/src/lib/api/client.ts                     # authPost/authGet + buildAuthHeaders

AUTH (server):
  apps/server/src/middleware/auth.ts                 # session delegation + canonical sig verify
  apps/server/src/lib/auth/verify-delegation.ts      # EIP-712 verify + sessionProof + revocation
  apps/server/src/lib/auth/revocation.ts             # nonce blacklist + revoke-all
  apps/server/src/lib/auth/device-grants.ts          # added passkeys (#746): signed grant registry
  apps/web/src/lib/auth/device-verdict.ts            # added passkey sign-in: the server's verdict before any commit
  apps/web/src/lib/auth/pairing-channel.ts           # linking another device (#746 step 4): code + sealed mailbox
  apps/web/src/lib/keyring/{account-keys,rotate,rotate-live,adopt,members}.ts  # #186 key ring: verdict, removal, repair
  apps/server/src/lib/keyring/{current-ring,event-keys}.ts  # #186 server reads the anchor; ORDER_KEY_STALE

CLAIMS / EVENTS:
  apps/server/src/routes/claims.ts                   # claim-status ONLY (v1 claim rail deleted, #207)
  apps/server/src/routes/events.ts                   # create / discover / list / unlist
  apps/server/src/routes/tickets.ts                  # ticket email builder (PNG + /t link); fulfilment-only, NO route
  apps/server/src/lib/event/claim-service.ts         # email HMAC + passport collection feed (NOT claims)
  apps/server/src/lib/event/service.ts               # event creation
  apps/server/src/lib/swarm/topics.ts                # feed topic derivation
  packages/shared/src/edition/                       # woco.manifest.v2 + woco.edition.v1 (sign/verify)
  packages/shared/src/cert/                          # woco.cert.v1 rail (sign/verify/log/door)
  packages/shared/src/crypto/issuing.ts              # issuing-key derivation + personal-sign wrapper
  packages/shared/src/issuer/types.ts                # issuer-registry statements + log verify
  apps/server/src/lib/issuer/{binding,registry}.ts   # PoP pin + rotation relay

FRONTEND COMPONENTS:
  apps/web/src/App.svelte                            # shell: top bar + routing + bottom nav
  apps/web/src/lib/components/auth/{LoginModal,SigningConfirmDialog}.svelte
  apps/web/src/lib/attendee/events/{ClaimButton,EventCard,EventDetail}.svelte
  apps/web/src/lib/creator/events/PublishButton.svelte
  apps/web/src/lib/attendee/passport/{PassportTab,PassportTicket}.svelte
  apps/web/src/lib/creator/dashboard/Dashboard.svelte
  apps/web/src/lib/creator/embed/EmbedSetup.svelte
  apps/web/src/lib/components/profile/{ProfilePage,UserAvatar,CreatorChip,WalletTab,ConnectWalletModal}.svelte

SITE BUILDER:
  apps/web/src/MultiSiteApp.svelte                          # deployed site runtime shell
  apps/web/src/lib/creator/builder/MultiSiteBuilder.svelte  # builder UI
  apps/web/src/lib/creator/builder/MySitesScreen.svelte     # "Your websites" landing
  apps/web/src/lib/creator/builder/tabs/{BrandTab,PagesTab,NavTab,EventsTab,TemplateTab}.svelte
  apps/web/src/lib/creator/builder/SectionEditor.svelte
  apps/web/src/lib/components/site/sections/{SectionRenderer,EventsGridSection,FeaturedEventSection}.svelte
  apps/web/src/lib/api/sites.ts                             # publish/deploy/load/getCreatorSites
  apps/server/src/routes/sites.ts                           # /api/sites/*
  apps/server/src/lib/site/service.ts                       # getCreatorSites / upsertCreatorSite
  packages/shared/src/site/{types,templates,topics}.ts
  apps/web/src/lib/cache/cache.ts                           # stale-while-revalidate localStorage cache

WALLET / CONTRACTS:
  apps/web/src/lib/wallet/{provider,wc-provider,connection}.ts
  contracts/src/WoCoEscrow.sol                       # time-locked escrow (ReentrancyGuard, 150bp fee)
  contracts/src/ContentHashRegistry.sol              # World Computer Registry
  contracts/script/{Deploy,DeployRegistry}.s.sol
  contracts/test/{WoCoEscrow,ContentHashRegistry}.t.sol

Payments + marketing file maps live in their own docs (see WHERE THE DEPTH LIVES).

============================================================================
KNOWN GOTCHAS
============================================================================

BUILD / DEPLOY:
- `Vite base` must be `'./'` (relative) — absolute paths break under Swarm `/bzz/` URLs
- Upload script is `.cjs` (monorepo has `"type": "module"`)
- ALLOWED_HOSTS must include every frontend host or session delegation 403s
- Server start script is `npm run start` (`node --import tsx src/index.ts`), NOT `node dist/index.js`
- Hono default 404 returns plain text "404 Not Found" — `authPost`'s `resp.json()` throws
  "Unexpected non-whitespace character at position 4". Consider a global 404 JSON handler
- `build:multisite` → dist-multisite/ (websites), `build:site` → dist-site/ (single-event pages).
  Neither is baked on the server any more (#1032): ONE release carries both
  (`node scripts/publish-site-runtime.cjs`, real repo, clean main), the browser builds each page on
  it and the server admits only an identical rebuild. A page picks a runtime change up when its
  organiser re-publishes (My Sites says "Update ready" for websites)
- `GET /api/sites/mine` must be registered BEFORE `/:id` in Hono or "mine" matches as a siteId
- Creator directory upsert is fire-and-forget on both publish and deploy — non-fatal
- `contracts/` is a NESTED git repo (Foundry project, branch `master`) — commit there
  separately from the monorepo; `git status` at the root will not show its changes

SECURITY / AUTH:
- `EMAIL_HASH_SECRET`: the server REFUSES TO BOOT without it (`index.ts`, no dev fallback
  since 2026-04-09) and the legacy unsalted-SHA-256 path is deleted — so the old "falls back
  to unsalted" warning no longer applies. Rotating it still invalidates every outstanding
  unsubscribe link AND orphans every existing email hash
- 🔴 `ACCOUNT_KEYS_DOMAIN` / `ACCOUNT_KEYS_TYPES` / `ACCOUNT_KEYS_PURPOSE` / `ACCOUNT_KEYS_NONCE`
  (`packages/shared/src/auth/`) are FROZEN FROM LAUNCH — the exact bytes of the one signature
  that establishes an account. Change ANY of them (including the purpose string, which reads
  like UI copy and is not) and every account derives a different seed: sealed orders stop
  decrypting, issuer identities move, and every content SOC is orphaned under an address
  nothing looks at. `apps/web/test/identity-vectors.test.ts` fails on a one-byte change.
  They were renamed off their retired predecessors on 2026-09-10 — a deliberate
  pre-launch break, salt deliberately unchanged
- Canonical challenge relies on raw body bytes: server MUST use `c.req.text()` BEFORE any
  parse/re-stringify, and the client must hash the exact bytes it sends
- SESSION_DOMAIN has NO chainId — ALLOWED_HOSTS is the host security guard

GATEWAY WHITELIST IS NOW DATA-PLANE STATE, not a cache. The bee-proxy serves only addresses
in its whitelist and tags its refusal (`X-Chunk-Gate: not-whitelisted`); the client treats that
tagged 403 as "this chunk does not exist" — which is what took a cold credit read from 15.2s to
~1.4s (#329). So a LOST whitelist entry makes real data read as absent, and an absent read is
`clean`, which is exactly what the `scanClean`/`bandClean` erasure guards check for. Reads that
feed a read-modify-write pass `thorough` and never trust the gate for this reason. Back up
`whitelist.json`; never deploy an empty one over it. Attendee order roots are listed at store and
delisted at erasure, and an hourly reconcile from the attendee ledger repairs both (#965,
`lib/attendee-batch/order-gateway.ts`) - so a lost whitelist heals for orders, not for anything else.

`.data/broadcast-chunks/` is the OPPOSITE case — it must NOT survive. Broadcast recipients
are encrypted under a key held only in the running process, so a restart makes them
permanently unreadable and the boot sweep deletes them. A deploy therefore kills in-flight
broadcasts; the organiser resumes from the builder. Check for running jobs before deploying:
`curl https://events-api.woco-net.com/api/health | jq .email.broadcasts` — `pendingRecipients`
0 is safe. Paced first sends (#619) run for hours or days, so `pacedJobs` will often be non-zero;
deploying then is acceptable (the organiser's resume is one press and exact), just deliberate.

`.data/` FILES THAT MUST SURVIVE RESTARTS (loaded on startup — don't delete):
  consumed-tx-hashes.json · revoked-sessions.json
  consumed-stripe-sessions.json (which paid sessions were taken: losing it lets a redelivered payment mint
    again. Unreadable = never overwritten, card sales pause, `/api/health` `stripeSessions` alarm)
  reservations/ (holds, ONE FILE PER HOLD since 2026-12-07; the old single `reservations.json` is no longer
    read and can be removed. `seated/`: money-path state - the mint takes its seats from it and nowhere else,
    so a lost one refunds a paid seat; fsynced; a file that will not load is never touched and pauses seated
    sales (`/api/health` `reservations` alarms). `general/`: fsynced only while a
    payment page is bound to it (losing one can sell its ticket twice: a refund); a file that will not load is skipped,
    counted, and removed once older than any hold; dropped at the first sweep after the hold ends, or 3 days on when nobody has said
    whether its payment page was paid (`reservations` alarms after 10 min of that). An
    unlistable directory: nothing written or removed, seated sales paused. ROLLBACK: an older build reads
    `reservations.json` instead - the holds open at that moment are lost (general: at worst a refund))
  onchain-events.json (#424 — eventId+seriesId → the on-chain event THIS server
    registered. The checkout refuses to charge for a series with no record, and
    `byEventSeries` CANNOT be rebuilt from chain: the walk fills `byManifestRef`
    only, and a registered series never re-enters the tier-3 fill. Losing it
    stops ALL sales until restored. It was a pure cache before #424 — it is not
    one now. Since #563 a record also names its CONTRACT (chain, address,
    version) and mints/reads follow it, so do NOT wipe it at a contract cutover
    (at a CHAIN flip a record on the old chain still verifies, never sells);
    pre-#563 records are bare id strings, never rewritten. ROLLBACK HAZARD: a
    build older than #563 loads the file only up to the first new-shape record
    (a swallowed TypeError), boots normally, and on its next registration
    OVERWRITES the file with that partial map — silently dropping every
    registration #563 made after it. Back the file up before any rollback. If
    the old build then records anything, its file is the partial map: on
    rolling forward, restore the backup and re-add the bare-string records the
    old build wrote (this build reads them). Seating (docs/SEATING.md): a seated
    series' record also holds `seated: true` + `planDigest` - the seat mint's
    ONLY source for choosing the seat path and the plan (the chain cannot say
    which plan). A build from before seating reads it as ordinary and drops both
    fields on its next write: those series then refund rather than mint (the
    ledger refuses the general path), the door refuses their tickets until the
    record is restored (the ledger still says seated: `/api/health` `doorSeats`
    red), and the plan link must be restored from
    the backup - and those series must NOT be re-registered, which would mint a
    second on-chain event)
  kernel-deployed.json (which Kernels have been seen with an on-chain owner, WHICH
    owner, at which L2 block, and — since #489 — on which CHAIN: records are keyed
    `{chainId}:{address}` and a record from another chain is ignored, never deleted.
    Losing it reopens the #200 windows, silently, on the next deploy: the
    counterfactual fallback returns and a lagging RPC replica can roll the owner
    back to a retired key. Since #746 a record can also say `root: "weighted"` (every
    passkey a co-owner): losing it lets a REMOVED first passkey back in through its
    counterfactual during an RPC outage. A build older than #746 ignores the field
    and refuses co-owned accounts - fails closed on a rollback)
  safe-accounts.json (Safe stack only: what `kernel-deployed.json` is for Kernels - each account's owner set as last
    read, and the keys seen leaving it. Losing it lets a REMOVED first key back in while Base cannot be read, and an
    account that has locked again loses WoCo's help to get back in until it unlocks. Unreadable = moved aside, red on health)
  safe-gas-months.json (Safe stack only: the changes to each account's ways in WoCo paid for in the last 30 days, adds
    and removals apart; the limits are `SAFE_SPONSOR_LIMITS`. Losing it only starts everybody's count again. Unreadable =
    never overwritten, counted in memory, nobody locked out, `/api/health` `safeSponsor` alarm)
  stripe-accounts.json · stripe-payout-ledger.json · stripe-payout-intents.json
  stripe-payout-surplus.json (#781 part 2 — surplus clocks. Losing it only restarts the 7-day
    wait before money the ledger cannot explain is paid out; it never pays early)
  stripe-first-sales.json (launch rate — each account's first paid sale, read from our Stripe fees. A
    CACHE: lost or unreadable = every account on 0.9% until the next hourly sweep rebuilds it; never overcharges)
  stripe-unledgered-charges.json (#805 — WoCo charges with no ledger row; each holds its account's
    surplus. Losing it costs one full rescan of our fees and re-opens operator resolutions; never pays)
  pending-refunds.json (#367 — auto-refunds Stripe refused to create; losing it = a buyer
    charged with no ticket and no refund, and no alarm. `/api/health` `pendingRefunds` is red while
    any refund is owed; unreadable = never overwritten, red. It had no `ok` until 2026-12-28, so it never paged)
  referral-payout-journal.json (#12 — referral payouts made + withholds, append-only. Losing it
    forgets every payout, so the next statement offers to pay them all again. Unreadable = never
    overwritten, payouts refused, `/api/health` `referralEarnings` alarm. docs/REFERRAL_EARNINGS.md)
  marketing-consent.json (Art. 7(1) evidence for checkout opt-ins; unreadable = never overwritten, `/api/health` `marketingConsent` alarm, #882)
  profile-names.json (#464 — which sub-ENS name is an account's PROFILE name, and
    its rename clock. The role is unknowable from chain: a registry says who HOLDS
    a name, never what it is FOR, and the profile feed is client-signed. Losing it
    FAILS OPEN by design — cooldowns reset and the profile-name refusal at the
    binding points stops firing until each user re-binds; nothing is lost that a
    user cannot redo. Note the clock deliberately OUTLIVES the name it refers to:
    nothing deletes a record, or `release old -> mint new -> bind` would read as
    a first bind and skip the cooldown. One section PER REGISTRY (`{chainId}:{registry}`),
    only the current one read: a registry change starts clean by itself, no file to move
    aside (the 10-23 reset needed that by hand). A migration that carries names over
    must carry the section over too. ROLLBACK: a build older than 2026-11-02 reads the
    sectioned file as EMPTY (fails open) and its first bind writes a flat map over it,
    dropping every section - back the file up before a rollback, restore it rolling forward)
  event-attendees.json (#387 — eventId → attendee email hashes, appended at fulfilment;
    the ONLY server-visible proof a broadcast recipient holds a ticket. Losing it means no
    organiser can tell attendees their event is cancelled, and it CANNOT be rebuilt: the
    plaintext address is never stored anywhere we could re-derive it from)
  marketing-suppression.json (losing it = emailing unsubscribers, a legal breach; unreadable = never overwritten, sends refuse, `/api/health` `marketingSuppression` alarm, #882)
  sender-pacing/ (#619 — each sender's ramp, 7-day bounce/complaint counts, stops and the
    proven set. Losing it FORGETS A STOP and lets a stopped organiser mail again)
  marketing-lists.json · marketing-domains.json · marketing-send-log.json
  consumed-resend-events.json
  consumed-sns-events.json (also dedupes the failure-ledger write for an async bounce —
    losing it double-records an undelivered ticket, not just a repeated suppression)
  email-failures.json (the undelivered-ticket ledger — the /api/health alarm reads it)
  broadcast-jobs/*.json (hash-only send accounting — losing it loses the "resume the
    broadcast that died" path AND the /api/health alarm that says one did)
  content-reports/ (one file per report of illegal content or complaint, fsynced before the reporter is thanked. Losing an open one =
    something illegal nobody looks at, and for a private sexual image a missed 48-hour legal limit. Unreadable = never overwritten,
    `/api/health` `contentReports` alarms; also red when one waits past its time (24 h, 7 days for the rest) or was not emailed to us.
    Decide with `/api/ops/content-reports`. Closed ones are deleted after 12 months)
  nca-reports/ (per report about a child: the National Crime Agency's number for ours, or why none was sent. Kept 5 years, long after the
    report itself. Written before that report may close. Losing it loses what the law has us keep. Unreadable = never overwritten,
    that report cannot be closed, `/api/health` `ncaReports` alarms)
  desk-trail.json (the last thousand changes made at the safety desk (`lib/desk/`), each emailed to support@ within a minute: the only sign
    of a stolen sign-in. Losing it loses the list, never a decision. Unreadable = never overwritten, the emails still go, `/api/health` `desk` alarms)
  event-listing-state.json (#37 global-directory overlay) — if lost or unreadable the listing is
  incomplete, and the builder restores a row for each event of the last snapshot that has none
  (directory-snapshot.ts) rather than publishing a directory without them; that only recovers
  events already in a snapshot (an empty `{}` file is whole: nothing listed). Present-but-unreadable
  is never overwritten, and a missing one is written only by that restore (never a partial file):
  changes made meanwhile go to event-listing-state.pending.json. Repair = remove the broken file,
  KEEP the pending file, restart (restored from the last snapshot, changes on top). Never put a
  backup back instead, and after a whole-`.data` restore remove this file before the first start:
  an older copy wins over the snapshot wherever they disagree (docs/EVENTS_DIRECTORY.md).
  `listingState` alarms.
  ROLLBACK: an older build ignores the pending file and overwrites an unreadable listing: repair first. `directory` alarms when the public list is not being rebuilt
  (`DIRECTORY_PUBLISH=off` outside dev), is serving nothing, or 3 rebuilds failed
  ticket-sales.json (#645 part C — sessionId → payment intent + minted slots + what we
    refunded ourselves + single tickets taken back (`takenBack`) + whether fulfilment finished (`/api/health` `unfinishedSales`, `/api/ops/unfinished-sales`). Refunds and chargebacks void tickets THROUGH it. Losing it fails OPEN:
    every refunded ticket reads valid at the door again. The money side does not depend on
    it (the payout sweep re-reads Stripe). Present-but-unreadable is never overwritten. ROLLBACK: a build before
    2026-12-30 ignores `takenBack`: those tickets work again)
  paid-orders/ (one file per paid order, fsynced: every transaction signed for its mint, written BEFORE it is sent - no
    record = no send. Losing an open one = an unfinished sale reads "nothing was signed" when it may have minted, so its
    buyer could be refunded with tickets on the way. A file unreadable = never overwritten, that order signs nothing and
    is not refunded; the folder unlistable or a write failing = sales paused (checkout refuses, the webhook answers 503 and
    Stripe redelivers for days) until a write works. `/api/health` `paidOrders` alarms, also when an order that had
    ended minted after all (`/api/ops/unfinished-sales` `ended`; `resolve` clears it). Deleted a day after
    closing, only on proof at a final block (`oldestClosedHours` climbing = one cannot be settled: keep a chain's RPC until its
    orders are gone). `/api/health` `sponsorAccount` red = the ticket wallet's transaction number `stuckAt` has not run for 2 min and every mint
    behind it waits: free that number (or the next mint takes it). ROLLBACK: an older build ignores the directory: finish the open ones first)
  event-cancellations.json (#644 — cancelled events + one refund row per sale. The ONLY
    authority the money path reads for "cancelled": checkout, holds and fulfilment refuse from
    it, payouts hold the event's takings until its refunds settle. Losing it lets a cancelled
    event SELL AGAIN and forgets which buyers are still owed. Present-but-unreadable is never
    overwritten and refuses EVERY sale (fail closed) until restored; `/api/health`
    `eventCancellations` alarms)
  held-orders/*.json (#546, one file per hold — sealed order boxes held from checkout until PAID, then stored on the
    attendee batch. A paid entry not yet stored exists NOWHERE else. Unreadable = never overwritten;
    sales continue with the minimal seal; `/api/health` `heldOrders` alarms)
  attendee-slots.json (#546 — which slot of the attendee batch holds each order chunk: the ONLY way
    to erase one order. Losing it loses per-record erasure for everything written so far, and that
    batch must NEVER be registered again (buy a new one). Unreadable = checkout refuses until restored.
    Since #797 each record also holds the buyer's email HMAC + organiser: it is the index the ops
    lookup answers access/erasure requests from, and an EMAIL_HASH_SECRET rotation blinds it. Since #547 a
    record also holds retainMonths, the retention sweep's only source for the period, and erasedBy + rule.
    Since #965 the gateway reconcile lists every record not erased: a RESTORE FROM BACKUP re-lists orders
    erased since that backup - with the server stopped, restore, then re-run those erasures (ops burn
    route) before the first reconcile, 3 min after boot)
  event-feed-signers.json (#670 — eventId → the organiser's content-feed signer + verified
    creator, pinned at create, write-once. The money path's ONLY carrier for an UNLISTED event.
    Losing it fails CLOSED: unlisted events stop selling until re-created; listed ones fall back
    to the directory. The server cannot rebuild it (creators are not enumerable); an operator can
    restore one organiser's records, best effort, from their creator index
    `woco/event/creator/{address}`. A website's publish reads it too: with no record, a cancelled
    event's page goes at the next publish. Unreadable = `/api/health` `eventFeedSigners` alarm)
  keyring-high-water.json (#186 — per account, the highest key-ring generation this server has seen.
    A chain read below it PAUSES that organiser's sales (never serves the remembered ring: rings are
    unsigned), so a lagging replica after a restart cannot hand back an older generation's keys.
    Losing it only reopens that window; present-but-unreadable is never overwritten; `/api/health`
    `keyRing` alarms, also when an account stays below its mark for 10 min - remove its entry with
    the server stopped if the recorded generation is wrong)
  site-runtime-high-water.json (#1032 — the highest site runtime release version accepted, so a
    restart cannot be handed an older (genuinely signed) release to build browser-built sites on.
    Losing it only reopens that window. Unreadable = never overwritten, no release accepted (browser
    builds refused, the old build path unaffected), `/api/health` `siteRuntime` red)
  storage-ledger.json (what each account stored, on which batch: the website quota, the list a batch move walks, and
    which pages this server built for whom. Losing it resets quotas, loses that list, and no page's pointer can be signed
    until the page is published again. Unreadable = read as empty, with no alarm, and overwritten by the next upload)
  name-targets.json (feed manifest -> the collection a deploy last baked there: the ONLY thing a site or
    event-page name, or a custom domain, may show - the CCIP gateway's WoCo-built rule never signs the holder's
    pointer, and a domain never serves a hash from its bind request (`lib/domains/deploy-record.ts`). Losing it
    fails SAFE: every such name shows the app and every custom domain shows nothing until republished.
    Unreadable = never overwritten, same, `/api/health` `nameTargets` alarm. `words` = a mark of what the page's files
    say of its events, which tells the organiser app what to publish again (`lib/site/pages-behind.ts`): lost, that
    page waits for a publish by hand. A build from before it drops `words` on its next write)
  domains.json (custom domains; also who last held each disconnected name and the open TXT-proof claims. Losing
    it disconnects every domain AND forgets the holders: a record left pointing here could then be claimed by
    any verified organiser without the proof (`lib/domains/proof.ts`). Restore it before anyone reconnects.
    Unreadable = never overwritten, every domain request and custom-domain page fails until restored)
  device-grants.json (#746 — each account's added passkeys: owner-signed grants, signed removals
    and every nonce used. Losing it signs every added device out (re-add from the main passkey);
    nothing leaks or is granted. Losing the NONCES lets an old removal or grant be replayed.
    Unreadable = no device signs in, nothing written, `/api/health` `deviceGrants` alarm)
  etherna-relay-ledger/ (#912 — one file per SOC sent to Etherna not yet seen on our bee, and per relayed
    save stamped on WoCo while Etherna could not take it; `_state.json` holds when recording began. Nothing
    is recorded while ETHERNA_FAILOVER is off. The read rule that lets our bee's 404 decide during an Etherna
    outage trusts it only after an hour of recording. Losing it leaves failover chunks on the WoCo batch for
    good and restarts that hour. A file unreadable = never overwritten, failover and the read rule off,
    `/api/health` `ethernaFailover` alarms; also red when full (10,000 entries = rail off) or `ledger.dirty`
    (a write not yet on disk, retried each minute: do not restart until it clears, or delete the directory
    first). After a ROLLBACK to a build without it, delete the directory when rolling forward: that build's
    Etherna sends are not listed. `ethernaFailover.push` (auto only; `force` lists nothing pending) red = a
    send still not on our bee 15 min on: Etherna not pushing (2026-10-20), or Etherna/our bee unreachable.
    One that never will arrive - CHECK its batch is dead first - is cleared by moving its file out with the
    server stopped: a restart, so `ledger.dirty` false and no broadcasts running. A live batch's chunk
    moved out loses its read-rule protection. `ethernaFailover.away` red = a save stamped on WoCo not moved
    back an hour after it was listed: Etherna down that long, or the move back stuck (no batch, or Etherna
    refusing that chunk). An Etherna-wide refusal HOLDS an entry 5 min and never backs it off, so it moves
    within ~5 min of Etherna taking writes again, however long the outage. Slice 2a: also one file per `/bytes`
    root stamped on WoCo (`kind: "bytes"` - event image/manifest/order key, avatar, site image, seat plan),
    moved back by re-uploading the same bytes at the entry's level and cleared ONLY when Etherna returns the same
    root. A bytes file holds `level: 1` when the save was stored with repair data (every new save but a multi-chunk
    deploy part; none = 0). A build from before the field moves such a root back at level 0: a one-chunk root still
    moves, a larger one stays on WoCo (`away` red) until rolling forward - leave its file in place.
    Slice 2b: website and event-page DEPLOYS too (each part, and the feed manifest - built here, never Etherna's
    POST /feeds - as `bytes` roots) and the server-signed SOCs (site pointer, site events index/config, legacy
    event feeds, server content feeds) as ordinary SOC entries; no new file kind, so no new rollback hazard.
    ROLLBACK to a pre-2a build refuses the WHOLE ledger on the first such file (fail closed): move the
    `"kind":"bytes"` files out before rolling back, back in after. `ethernaFailover.plainTree` red = Etherna
    or our bee built another tree than the level asked for makes (`last.what` says which; also the boot canary,
    four fixed files saved to Etherna at level 1 and compared with the roots our bee gave; not on a dev server): `/bytes` saves stamped
    on WoCo may no longer move back. Re-measure the canary roots when our bee is upgraded (`level1-canary.ts`))
  stored-addresses/ (every address this server put on the Etherna PLATFORM batch: addresses only, no
    account, IP or time of day. Each file is SEALED to `STORED_ADDRESSES_SEAL_KEY`, a public key whose
    private half is NOT on the server: it is needed only to plan a batch change, and losing it costs
    what losing the list costs. No key (or not one) = nothing is listed and `storedAddresses` is red;
    an unsealed file is never written. `storedAddresses.sealedTo` is the fingerprint of the key in
    use: check it against the key on file after every env change - a real key that is not the kept
    one seals without complaint and its files can never be opened. Written by the two functions that send anything to Etherna
    (`postSocToEtherna`, `postPlainBytes`), never read back: each run writes its own files, so an old or
    damaged file is never overwritten. It is what a replacement of that batch carries the live content
    from; an address can only be listed when it is sent. It errs towards too much: a signed chunk
    whose send got no answer is listed too, so a listed address that reads absent was never stored and
    is skipped, not alarmed as lost. Losing the list loses nothing stored: the next
    batch change must then carry everything it can find. Never a gate on a save. `/api/health`
    `storedAddresses` red with `unsavedFiles` = a file whose write failed, retried each minute: do NOT
    restart until it clears, its rows are only in memory. Red with `lostFiles` or `droppedRows` (until
    restart) = rows that never reached the list. NOT on the list, with no alarm: anything stored before
    it existed, by a build without it (a rollback), or by a dev server holding the production Etherna
    key (it lists into its own `.data`). A batch change must not take the list as complete on its own)
  holding-receipts/ (ticket receipts, behind FEATURES.holdingReceiptsAllowed - per sale, the order's public
    values and the attendee-batch root of its sealed receipt box; the box itself until stored there. Losing
    it loses the buyer's way to find their receipt. Unreadable = never overwritten, `/api/health`
    `holdingReceipts` alarm; also red when a box has waited over an hour to be stored, and for a day
    after a paid sale owed receipts got none. The buyer's erase (`/api/holdings/pickup/erase`) is written
    BEFORE its burn and leaves only the public values, until the event's onchain end; each file is deleted
    on its own clock (end + 12 months), never only by the attendee batch. Erasure requests: the ops lookup
    lists unstored boxes under `receipts`, and `.../orders/:root/burn` deletes the file whole (refused while
    the attendee ledger is unreadable or has lost a stored box's slots). ROLLBACK: a build before 2b reads
    an erased signed-in file as unreadable (alarm, fails closed))
  no-backup/sent-sites/ (finished websites on their way to somebody, and ones sent along with a request for help: sealed in the
    sender's browser, kept 30 days. Losing it only stops links already sent. Unreadable = never overwritten, `/api/health`
    `sentSites` alarm, also when the room (2 GB) is four fifths gone, or the part people asking for help share (`help.full`: clear
    old ones with `/api/ops/sent-sites/clear-help`). Turn one off: `/api/ops/sent-sites/turn-off` with its link)
  no-backup/help-requests/ ("Need a hand?" requests not yet emailed to us, fsynced, deleted once the email has left. Losing one =
    somebody was promised an answer and nobody knows. Unreadable = never overwritten, `/api/health` `helpRequests` alarm, also
    when one could not be emailed for 30 min)
  no-backup/ledger3-mint-seeds/ (ledger version 3 - per paid order, the random value its ticket keys are made from until they are
    delivered. NEVER in a backup or copied off the server: with the env secret it makes a live door code. Losing an open one leaves
    those tickets to be replaced by their organiser. Unreadable, or made under another secret = never overwritten, `/api/health`
    `ticketKeys` alarm, also when one is still kept 3 h on. A server stopped mid-order finishes it from this + `paid-orders/`)
  ticket-holds/ (#983 — per sale, each emailed ticket's QR sealed to the organiser's order key: the ONLY copy
    a bounced ticket can be resent from (the signing key is discarded at mint). Losing it leaves those
    tickets reissue-only. Unreadable = never overwritten, `/api/health` `email.ticketHolds` alarm. Never restore
    an old copy of a file whose sale has a later ticket move: it would resend a dead code)
  resale-listings/ (one file per ticket put up for resale, fsynced. An offer, never a hold: the seller's ticket works until it
    sells. `matched` = a paid order has it: only that order ends it. `winding` = coming down, up only for buyers
    who held before. Losing one takes that ticket off sale without its
    seller knowing. Unreadable = never overwritten, and no ticket of its event (in the file's NAME, `lib/util/scoped-files.ts`) can be
    listed; `/api/health` `resaleListings` alarms, also when a `matched` one has no `resales/` record (lost: it stays off sale).
    Closed ones are deleted after 90 days)
  resales/ (one file per ticket a paid order took from a listing, fsynced: who has it, and which side is still owed a
    refund. Losing an open one leaves a seller or a buyer unpaid with nobody knowing. Unreadable = never overwritten, and for the
    event and Stripe account in the file's NAME only: no ticket sells on, a seller of a listed one hears "scan again" at the door, that
    event's cancellation refunds and that organiser's payouts wait. A file renamed by hand stops everybody's. `/api/health` `resales` alarms,
    also when one needs an operator (`/api/ops/resales`). `PAYMENT_QUOTE_SECRET` signs the mark on these refunds in Stripe: do not rotate it
    while any is under 60 days old, or losing this directory as well voids tickets their holders paid for.
    ROLLBACK with a row open: an older build pays nobody, keeps nothing back from payouts and does not alarm. Finish
    the open ones first, or roll forward soon)
  resale-stops/ (one file per event whose resale has stopped for good: the organiser pressed stop, or a door phone that may work with no
    signal was given its last list. Losing one lets resale open again while that phone would still let a seller in. Unreadable = never
    overwritten, and for the event in the file's NAME: nothing new is put up or sold on, its door phones ask the server for every ticket;
    `/api/health` `resaleStops` alarms)
  takedowns/ (what WoCo has taken down: one file per event, website, account or file, fsynced; `restored/` keeps what was put back.
    Losing one puts it back up. A file unreadable = what it names stays down, and while it is an account's, every event with no
    feed-signer record is neither shown nor sold; the folder unreadable = events are neither shown nor sold, websites and
    names stay up. Never overwritten, `/api/health` `takedowns` alarms, also when open payment pages are not
    expired after 10 min or the gateway's own list is behind. Restoring an old backup: compare `takedowns.down` first, a later
    takedown would be undone. `/api/ops/takedowns`. ROLLBACK: an older build ignores it: everything is back up except at the gateway,
    a blocked account works again, and held payouts go out at the next sweep. It also drops `past` from `name-targets.json` on its
    next write, so a later takedown of those pages no longer names their earlier builds)
  attendee-gate-bindings.json (which account each ticket is saved to: the profile unlock, and who may resell it. Losing it
    lets a ticket unlock a second account. Unreadable = never overwritten, nothing can be saved, replaced or put up for
    resale, `/api/health` `gateBindings` alarms)
  ticket-moves/ (one file per ticket given a new code (a replacement, later a resale), fsynced. While a move is
    open its file holds the ONLY copy of the new ticket, and the address it goes to; both leave the file once it
    is delivered. Losing an open one leaves a ticket nobody can show. Unreadable = never overwritten and no ticket of its
    event (in the file's name) can be moved; `/api/health` `ticketMoves` alarms, also when a move is open 10 min. Restoring an old
    backup: each step reads the chain and the erasure record first; a restored open row may send its ticket twice.
    The door refuses a ticket's old code while its move is open; a replacement not on the chain in 5 min is called off.
    The same for `resale-listings/` and `resales/`: files are named `{event}[.{account}].{id}.json` since 2027-01. One named by its id
    alone (an older build's) is damage nobody can place: no ticket of ANY event can be moved, so check all three are empty before the
    deploy. ROLLBACK: an older build skips the new names without a word - the old codes of open moves work again and their new
    tickets are never sent: finish the open ones first)
  checkins/ (who has been let in, one file per event, each record with the code it was for. Losing it lets everybody in a second
    time. Unreadable = that event's door answers 503, never overwritten. ROLLBACK: a build before 2026-12-30 keeps one record per
    ticket and phone and counts old codes again. Deploy the server BEFORE a scanner that records codes)
  checkin-door-entries/ (live door attendee list — per event, later buyers' email + card name sealed to the
    door pass's key, plus erasure removals. Losing it only empties the door's later-buyer list until the
    pass is regenerated (scanning unaffected); losing it after an erasure can leave a scanner showing that
    ticket until regenerated. Unreadable = never overwritten, `/api/health` `doorEntries` alarm)

SVELTE 5 / BEE-JS:
- Svelte 5 `$state` proxy: properties absent from the initial object literal aren't reactive;
  always initialise ALL fields at declaration (e.g. `approvalRequired: false`, not omitted)
- bee-js v11: `writer.upload()` requires `new Reference(hexString)`, not a plain string;
  feed verification uses `feed.feedIndex` (not `feed.reference`, which no longer exists)

RUNTIME:
- Local account sign-out clears session but keeps keypair for re-login
- A blocked account: `requireAuth` refuses it by default. Only its own safety, its own things and people who already paid use
  `requireAuthEvenIfBlocked`, each named in `test/takedown-account.test.ts`. A new route that shows or sells an event asks
  `lib/takedown/gate.ts` (`test/takedown-edges.test.ts` fails until somebody has chosen). The app and the websites ask `GET /api/verdict`
  beside their Swarm read (`lib/takedown/taken-down.ts`): only "removed" hides, no answer shows
- The passport (Profile tab, `#/tickets`) never prompts on open: its tickets are the unlock
  status's linked tickets, read only when a session is already on the device
- Embed widget is card-only (#141 decision): guest Stripe checkout, no wallet/passkey/account.
  Bump the `?v=` cache-buster (EmbedSetup + the frame page) whenever its behaviour changes
- Web3 auth init: if the wallet isn't immediately available after redirect, session restores
  from IndexedDB and the wallet reconnects in background (10s retry). Prevents logout on
  external redirects (Stripe onboarding, etc.)
