import {
  type AuthKind,
  type EIP712Signer,
  StorageKeys,
  type SessionDelegation,
  deriveFeedSignerKey,
  deriveManifestSealKey,
  FEATURES,
  KERNEL_CHAIN_ID,
  MAX_DEVICE_GRANTS,
  credentialTagOf,
  type DeviceGrantMessage,
  type DeviceGrantRevokeMessage,
  type PasskeyProviderId,
  type PasskeyAccountKeys,
} from "@woco/shared";
import type { PortabilitySecrets } from "./recovery-portability.js";
import type { Web3AuthRoute } from "./web3auth-direct.js";
import { getKV, putKV, delKV } from "./storage/indexeddb.js";
import { stackKey } from "./stack-key.js";
import { AUTH_NOTICE_KEY } from "./auth-notice.js";
import {
  provenOrphanOwner,
  isOrphanedCredentialError,
  refuseOrphanedCredential,
  postOrphanedCredentialNotice,
  OrphanedCredentialError,
  MOVED_OR_RECOVERED_MESSAGE,
  KEY_OFF_ACCOUNT_MESSAGE,
  UPGRADED_TO_PASSKEY_MESSAGE,
  UPGRADE_UNFINISHED_MESSAGE,
} from "./orphaned-credential.js";
import { parseUpgradeMarker, upgradeMarkerKey } from "./upgrade-marker.js";
import { readOrphanTombstone, writeOrphanTombstone } from "./orphan-tombstone.js";
import {
  KEY_CHANGED_MESSAGE,
  identityTag,
  keyChanged,
  readIdentityRecord,
  writeIdentityRecord,
  type IdentityRecord,
  type Web3AuthIdentity,
} from "./web3auth-identity.js";
import {
  isWeb3AuthSignInError,
  WEB3AUTH_KEY_GONE_MESSAGE,
  WEB3AUTH_KEY_LOADING_MESSAGE,
} from "./web3auth-signin-error.js";
import { SignInFailedError, signInFailureCode, type SignInStep } from "./signin-failure.js";
import { takePendingWeb3AuthRedirect, type PendingRedirect } from "./web3auth-redirect.js";
import { postSignInFailure, signInFailureView } from "./signin-failure-notice.js";
import { guardianConfigForBackup } from "./guardian-config.js";
import {
  requestSessionDelegation,
  restoreSession,
  signWithSession,
  getSessionDelegation,
  clearSession,
  storeSession,
} from "./session-delegation.js";
import {
  requestIdentitySeed,
  establishPasskeyIdentitySeed,
  restoreIdentitySeed,
  storeIdentitySeed,
  clearIdentitySeed,
  clearLockedSeed,
  openLockedSeed,
  storeLockedSeed,
  restoreSilentSeed,
  writeUnlockWindow,
  sweepLegacySeed,
  storeFeedSignerCache,
  readFeedSignerCache,
  clearDeviceUnlock,
  writePublicKeys,
  readPublicFeedSignerAddress,
  readPublicOrderKey,
  hasLockedSeed,
  clearPublicKeys,
} from "./identity-seed.js";
import { SEED_UNLOCK_POLICY, holderKeyReady, unlockExpiry } from "./seed-unlock-policy.js";
import { HolderKeyLockedError } from "./holder-key-locked.js";
import { allSecretsOf, clearChainWindow, clearLockedChain, currentSecretOf, storeLockedChain, type AccountChain } from "./account-chain.js";
import type { AccountKeysHost, KeyRingNotice, KeysVerdict } from "../keyring/account-keys.js";
import { linkedEnvelopePendingKey } from "./make-main-key.js";
import { linkMark } from "./link-mark.js";
import { wayInOf } from "./sign-in-hint.js";
import { requestChallenge, sha256Hex } from "./request-challenge.js";
import { apiBase } from "../api/http.js";
import { unlocksWhen } from "../attendee/gate/unlock-copy.js";
import {
  connectWallet,
  getConnectedAddress,
  onAccountsChanged,
} from "../wallet/connection.js";
import {
  authenticatePasskey,
  restorePasskeyAccount,
  createPasskeyAccount,
  createPasskeyAccountUnpinned,
  pinPasskeyCredential,
  type PasskeyCredentialHandle,
  hasStoredPasskeyCredential,
  clearPasskeyCredential,
  createAddedPasskey,
  enterRecoveryCode,
  asCeremonyCancel,
  PasskeyCeremonyCancelledError,
} from "./passkey-account.js";
import { createWeb3Signer, createLocalSigner } from "./signers/index.js";
import type { BuiltKernel } from "./kernel-account.js";
import type { PasskeyLogin } from "./passkey-account.js";
import type { ContentFeedSigner } from "../swarm/content-feed.js";
import { signingRequest } from "./signing-request.svelte.js";
import { accountSetupRequest } from "./account-setup-request.svelte.js";
import { sessionForRequest, signWithStoredSession, type RequestSigningOptions } from "./request-session.js";
import {
  planAccountSetup,
  hasExplainedAccountSetup,
  markAccountSetupExplained,
  type AccountSetupStep,
} from "./account-setup-plan.js";
import { cacheClearByPrefix, USER_SCOPED_PREFIXES } from "../cache/cache.js";
import { BackupInventoryMemo } from "../manifest/backup-inventory-memo.js";
import { ShownError } from "../shown-error.js";
import { answeredByPinned, PasskeyMovedError } from "./passkey-moved.js";
import { DOORS_UNREAD_MESSAGE, LAST_CODE_MESSAGE, LAST_OPENER_SELF_MESSAGE, OPENERS_UNREAD_MESSAGE, organiserRefusal } from "./organiser-account.js";
import { nextDoorsAnswer, owedFinish, reusableDoorsAnswer, type DoorsAnswer, type OwedFinish } from "./doors-answer.js";
import { WRITES_HELD_MESSAGE, writesHeld, writesHeldBy } from "../swarm/write-hold.js";
import { RECORD_NOT_YET_REMOVED_MESSAGE } from "../keyring/removal-steps.js";
import { ACCOUNT_STACK } from "@woco/shared/account/stack";
import type { SafeStoreHost, SafePasskeyCommit } from "./safe-store.js";
import type { SafeBackgroundCheck, SafeStandingReader } from "./safe-signin.js";
import type { SafeAccountEnv, SafeOwnerSigner } from "./safe-account.js";

// ---------------------------------------------------------------------------
// The account stack (Base + Safe move, 5b3). Under "safe" the sign-in, restore, background
// check and anchor read go through `safe-store.ts` (loaded lazily, never the Kernel modules);
// the Kernel paths below are left as they were. Every read of ACCOUNT_STACK in this app is
// listed in `test/stack-entry-points.test.ts`.
// ---------------------------------------------------------------------------

/** Owner changes (passkeys, the ring's writes, the upgrade, recovery) on this stack: Safe's arrive in 5b4. */
const OWNER_CHANGES = ACCOUNT_STACK === "kernel";
const NOT_YET_MESSAGE = "This isn't available on your account yet.";

/** Refuse an owner change before any ceremony or write (Fable C7). */
function _refuseUntilOwnerChanges(): void {
  if (!OWNER_CHANGES) throw new ShownError(NOT_YET_MESSAGE);
}

const _safe = () => import("./safe-store.js");

// ---------------------------------------------------------------------------
// State (Svelte 5 runes)
// ---------------------------------------------------------------------------

let _kind = $state<AuthKind>("none");
let _parent = $state<string | null>(null);
let _sessionAddress = $state<string | null>(null);
// Whether this account's identity SEED is established and readable on this
// device. A BOOLEAN, not a key: the seed derives the encryption and issuing
// keys on demand and no launch path holds a public key of its own any more
// (#518). The seed itself is never mirrored into reactive state.
let _identitySeedPresent = $state(false);
let _ready = $state(false);
let _busy = $state(false);

// Login progress for the modal's authenticating scene — display-only, never
// gates logic. "waiting" = the user-facing credential step (WebAuthn prompt,
// wallet popup, Web3Auth modal); "finalizing" = post-credential account setup.
/** "stalled": a Web3Auth wait whose spinner's time is up - the sheet shows a message
 *  and a way out while the wait goes on listening (web3auth-signin-wait.ts). */
let _loginStage = $state<"waiting" | "stalled" | "finalizing" | null>(null);

// In-memory only — never exposed reactively
let _passkeyPrivateKey: string | null = null;
// What the passkey's PRF output gives besides the owner key (#642): its identity seed,
// seed lock, box key and portability keys - handed over by the sign-in window, which
// keeps the output itself. Set and cleared at exactly the sites `_passkeyPrivateKey`
// is - the two come out of one ceremony.
let _passkeyKeys: PasskeyAccountKeys | null = null;
let _web3authPrivateKey: string | null = null;
/** The background key retry after a slow reload is still running (#803). */
let _web3authKeyRetrying = false;
/** Set while a Web3Auth sign-in waits on the SDK's pop-up: closes the SDK's modal
 *  so that wait settles (its own loader cannot be closed while connecting). */
let _cancelLogin: (() => void) | null = null;
// A passkey account's UNLOCKED seed (#746). At rest it is locked under the passkey;
// an unlock opens it until `expiresAt` (`SEED_UNLOCK_POLICY`; null = until the tab
// closes). Stamped with the account it belongs to and read only through
// `_unlockedSeed()`, so an account switch can never hand one account's seed to another.
let _unlocked: { seedAddress: string; parent: string; seed: string; expiresAt: number | null; chain: AccountChain | null } | null = null;
// The account's later secrets (#186) load right after the seed unlocks and are checked
// against the chain; the getters that sign or seal wait for that verdict.
let _chainLoad: Promise<void> | null = null;
// Whether this unlock's generation is CONFIRMED current (#186). Only "ok" signs or
// seals; "behind" = the chain names a newer ring (an unlock takes it); "keyless" = this
// passkey was left out of it; "unknown" = the chain could not be read.
let _keysVerdict: KeysVerdict = "pending";
let _anchorMemo: { account: string; ref: string | null; at: number } | null = null;
// What the last ring check found worth saying (#186): this passkey was left out of the
// account's keys, the keys moved on from another passkey, or (Safe) the ledger's account key
// is not this device's. Null = nothing to say.
let _keyRingNotice = $state<null | KeyRingNotice>(null);
// Is every way into this account a door that holds its keys (5b4b-3, Fable 12-08 Q3)? Safe only: the answer for
// the sign-in it was read for (`account:key`), and when. Hosting and saved receipts open only on "yes".
let _doors = $state<DoorsAnswer | null>(null);
// An email login's key verdict under Safe (it holds generation 0 only), per account and ring read.
let _seedOnlyVerdict: { account: string; verdict: KeysVerdict; at: number } | null = null;
// A removal this device began and did not finish before its flip (#186): it waits for
// the person to press "Finish removing". One past the flip finishes by itself - and one
// whose flip no safe head showed in time (5b4b-1b) is `confirming`, finished at the next open.
let _pendingRemoval = $state<null | import("../keyring/account-keys.js").PendingRemoval>(null);
// The last removal locked out here, for its done screen (#186).
let _removalDone = $state<import("../keyring/account-keys.js").RemovalDone | null>(null);
// Its background finish (websites, event pages, list, receipts, likes) while it runs; null when none does.
let _removalFinishing = $state<import("../keyring/rotate.js").FinishProgress | null>(null);
// The content-feed signer a passkey account posts with while its seed is locked
// (#746), memoised from its cached copy. Survives a relock - that is the point - but
// never an account switch, a heal or a sign-out.
// With it, the manifest key of the same secret.
let _feedSignerCache: {
  seedAddress: string;
  parent: string;
  signer: ContentFeedSigner;
  manifestKey: string;
  ringRef: string | null;
} | null = null;
// Closes the unlock window on time in an open tab; `_expireUnlockIfDue` at every
// entry point covers a timer the browser throttled.
let _unlockTimer: ReturnType<typeof setTimeout> | null = null;
// Set when a passkey account's seed CANNOT be unlocked here, rather than declined:
// a recovered account with no copy on this device, which only its envelope at
// sign-in restores. Lets the screens say so instead of "try again".
let _seedUnavailable = $state<null | "recovered-no-copy">(null);
// This passkey is an ADDED one (#746 step 3): a device of the account, not its
// owner. Set from the device binding in `_restoreCachedAuth`, which the server's
// verdict wrote; never inferred from a response.
let _deviceRole = $state(false);
// Bumped by every relock and sign-out, so work that resumes after one - a Kernel
// build that was waiting on the network - cannot put the keys back.
let _lockGen = 0;
/** Sign-outs begun. One takes several steps before the account is gone from memory, and a sign-in that runs beside it
 *  must not outlive it. */
let _signOuts = 0;

// ZeroDev Kernel logins (passkey + web3auth). The Kernel smart-account address
// is the parent identity; the identity seed stays on the raw signer key + its
// EOA address (invariant #1 — deterministic, wallet-independent).
//  - _seedAddress: passkey PRF-EOA address — the seed's storage slot + AAD key.
//  - _web3authSeedAddress: Web3Auth EOA address — the Web3Auth seed address + AAD
//    (the Kernel parent is NOT the seed key; same invariant #1 as passkey).
//  - _kernel: the built Kernel (account + client + sudo validator), cached in
//    memory after the first key ceremony of a session. Never persisted.
let _seedAddress: string | null = null;
let _web3authSeedAddress: string | null = null;
let _kernel: BuiltKernel | null = null;

// Cleanup function for wallet event listeners
let _cleanupAccountListener: (() => void) | null = null;

// In-flight singletons — coalesce concurrent ensureSession/ensureIdentitySeed
// calls so parallel authGets after login don't each trigger their own EIP-712
// prompt. First caller signs; the rest await the same promise.
let _sessionInFlight: Promise<boolean> | null = null;
let _seedInFlight: Promise<boolean> | null = null;
let _feedSignerInFlight: Promise<ContentFeedSigner | null> | null = null;

// In-memory memo of the feed-signer ADDRESS for passive self-reads, always
// validated against the CURRENT parent before use. Its durable twin for a LOCKED
// passkey seed is the public-keys record (#746 fix 1), stored per seed address and
// read back only when its recorded parent is the current one - so it cannot leak
// a previous account's signer into this one's reads, as a single global cache did.
let _feedSignerAddressMemo: { parent: string; address: string } | null = null;
// Bumped whenever the signer above becomes known or changes, so a read of this account's own profile that ran
// before it reads again: a device just linked asks for its picture before the account's keys arrive (owner test
// 12-07), and that early read cannot see a profile the account's signer owns.
let _feedSignerRevision = $state(0);
function _rememberFeedSigner(parent: string, address: string): void {
  const changed = _feedSignerAddressMemo?.parent !== parent || _feedSignerAddressMemo.address !== address;
  _feedSignerAddressMemo = { parent, address };
  if (changed) _feedSignerRevision++;
}

// ---------------------------------------------------------------------------
// Derived
// ---------------------------------------------------------------------------

const hasSession = $derived(_sessionAddress !== null);
const hasIdentitySeed = $derived(_identitySeedPresent);
const isConnected = $derived(_kind !== "none" && _parent !== null);
const isAuthenticated = $derived(isConnected && hasSession);

// ---------------------------------------------------------------------------
// Private helpers
// ---------------------------------------------------------------------------

/**
 * Get the right EIP712Signer based on the current auth kind.
 */
async function _getSigner(): Promise<EIP712Signer> {
  if (_kind === "web3" && _parent) {
    return createWeb3Signer(_parent);
  }
  if (_kind === "passkey") {
    // Passkey parent stays the ZeroDev Kernel (the user's identity), but
    // AuthorizeSession is signed by the RAW PRF-EOA key — ecrecover-able, so
    // the server verifies it RPC-free and authorizes by owner-of-Kernel
    // (kernel-owner.ts). Replaces Kernel ERC-1271, which needed deployed +
    // owner==live-key + working RPC and 403-wedged recovered/rotated accounts
    // (2026-07 split-brain fix). Silent (no confirm dialog) like the Kernel
    // signer it replaces. The seed never signs at all for passkey (#642).
    await _ensurePasskeyKey();
    if (!_passkeyPrivateKey) throw new Error("Passkey key unavailable for signer");
    return createLocalSigner(_passkeyPrivateKey, async () => true);
  }
  if (_kind === "web3auth") {
    // web3auth parent is the Kernel too; AuthorizeSession is signed by the raw
    // Web3Auth EOA key (same owner-of-Kernel server authorization as passkey).
    if (!_web3authPrivateKey) throw _web3authKeyMissing();
    return createLocalSigner(_web3authPrivateKey, async () => true);
  }
  if (_kind === "coinbase" && _parent) {
    const { createCoinbaseSigner } = await import("./signers/coinbase-signer.js");
    return createCoinbaseSigner(_parent);
  }
  throw new Error("No signer available for auth kind: " + _kind);
}

/**
 * Signer used ONLY for identity seed derivation, for the kinds whose seed IS a
 * signature. Passkey is not one of them: its seed roots on the PRF output
 * (`establishPasskeyIdentitySeed`, #642), so no passkey path signs for it.
 *
 * INVARIANT #1: the seed must come from a DETERMINISTIC signature — the raw key
 * (ethers Wallet → RFC-6979), never a Kernel (smart-account 1271 signatures are
 * non-deterministic and would corrupt the user's encryption + ticket-signing
 * identity). For web3 the seed signer is the same as the request signer.
 */
async function _getSeedSigner(): Promise<EIP712Signer> {
  if (_kind === "passkey") {
    throw new Error("A passkey account's seed comes from its PRF output, never a signature");
  }
  if (_kind === "web3auth") {
    // INVARIANT #1: object derives from the raw Web3Auth secp256k1 key (ethers
    // Wallet → RFC-6979 deterministic), NOT the Kernel (`_getSigner` returns the
    // non-deterministic 1271 signer, which would corrupt the identity seed).
    if (!_web3authPrivateKey) throw _web3authKeyMissing();
    return createLocalSigner(_web3authPrivateKey, (info) => signingRequest.request(info));
  }
  return _getSigner();
}

/**
 * Address used as the seed EIP-712 `address` field + encryption AAD.
 *
 * INVARIANT #1: the passkey seed is keyed by the PRF-EOA address (not the Kernel
 * parent), so the derived identity seed is stable across the Option 2 swap.
 * Kind-aware so a stale passkey `_seedAddress` can never leak into another
 * login method after an in-tab account switch.
 */
function _getSeedAddress(): string | null {
  if (_kind === "passkey") return _seedAddress ?? _parent;
  // The Web3Auth seed is keyed by the Web3Auth EOA, NOT the Kernel parent (invariant
  // #1). `_parent` here is the Kernel address, so it must NEVER be the fallback
  // for a logged-in web3auth user — `_web3authSeedAddress` is loaded at login and
  // on restore before this is read.
  if (_kind === "web3auth") return _web3authSeedAddress ?? _parent;
  return _parent;
}

const SEED_UNAVAILABLE_MESSAGE = "Your account keys aren't on this device. Sign in again to fetch them.";

export const MAIN_PASSKEY_REQUIRED_MESSAGE =
  "This device was linked before every passkey could do everything. To do this here, remove it and add it again from one of your other passkeys.";

/** An owner-only action (names, adding passkeys) from a device linked before co-owners (#746). */
export class MainPasskeyRequiredError extends Error {
  constructor() {
    super(MAIN_PASSKEY_REQUIRED_MESSAGE);
    this.name = "MainPasskeyRequiredError";
  }
}

/** Thrown at sign-in when this passkey's grant was revoked (#746 step 3). */
export class DeviceRemovedError extends Error {
  constructor() {
    super(DEVICE_REMOVED_MESSAGE);
    this.name = "DeviceRemovedError";
  }
}

const DEVICE_REMOVED_MESSAGE =
  "This device was removed from your account. To use it again, add it from one of your other passkeys.";
const SESSION_REVOKED_MESSAGE = "You were signed out on every device. Sign in again to carry on.";
const NOT_LINKED_MESSAGE =
  "Couldn't confirm this passkey is on your account. Try again - if it keeps happening, add it again from one of your other passkeys.";
const NOT_SET_UP_MESSAGE = "This passkey wasn't fully set up. Add it again from one of your other passkeys.";
const KEYS_UNREACHABLE_MESSAGE = "Couldn't fetch your account keys right now - try again.";
const VERDICT_UNREACHABLE_MESSAGE = "Couldn't check this passkey with WoCo just now - try again in a moment.";

/** Why the seed is not available: not here at all, or the person did not confirm. */
function _seedLockedMessage(): string {
  return _seedUnavailable
    ? SEED_UNAVAILABLE_MESSAGE
    : "Your account keys stay locked until you confirm it's you - try again when you're ready.";
}

/** The same, for an organiser action that was refused. */
function _organiserLockedMessage(): string {
  return _seedUnavailable
    ? SEED_UNAVAILABLE_MESSAGE
    : "Organiser actions stay locked until you confirm it's you - try again when you're ready.";
}

/** The unlocked passkey seed, only for the account it was unlocked for, and only
 *  while its window is open. Pure: the relock itself happens at the entry points. */
function _unlockedSeed(): string | null {
  if (_kind !== "passkey" || !_unlocked || !_parent) return null;
  if (_unlocked.expiresAt !== null && Date.now() >= _unlocked.expiresAt) return null;
  const seedAddr = _getSeedAddress();
  if (!seedAddr || _unlocked.seedAddress !== seedAddr.toLowerCase()) return null;
  return _unlocked.parent === _parent.toLowerCase() ? _unlocked.seed : null;
}

/**
 * The seed WITHOUT asking anyone: a passkey account's unlocked copy, or for every
 * other kind the device-key copy. Null means "not available now" - for a passkey
 * account after a reload, until the next ceremony.
 */
async function _seedIfPresent(): Promise<string | null> {
  if (_kind === "passkey") return _unlockedSeed();
  const seedAddr = _getSeedAddress();
  return seedAddr ? restoreIdentitySeed(seedAddr) : null;
}

/**
 * Record a passkey account's seed as unlocked until its window closes, plus what
 * stays usable once it locks again: the public values passive reads need, and the
 * content-feed signer everyday posts sign with. `restoredUntil` = a silent restore
 * from the window copy, which keeps the window it found.
 */
function _setUnlockedSeed(
  seedAddress: string,
  parent: string,
  seed: string,
  opts: { restoredUntil?: number } = {},
): void {
  const seedAddr = seedAddress.toLowerCase();
  const account = parent.toLowerCase();
  // A silent restore is not an unlock: re-stamping here would keep the window open
  // for as long as the app is reloaded inside it.
  const expiresAt = opts.restoredUntil ?? unlockExpiry(SEED_UNLOCK_POLICY);
  // A re-stamp of the same account keeps its later secrets; anything else starts with
  // none until `_loadAccountChain` finds them.
  const prior = _unlocked;
  const chain = prior && prior.seedAddress === seedAddr && prior.parent === account && prior.seed === seed ? prior.chain : null;
  _unlocked = { seedAddress: seedAddr, parent: account, seed, expiresAt, chain };
  _identitySeedPresent = true;
  _seedUnavailable = null;
  _scheduleUnlockExpiry(expiresAt);
  // Nothing signs, seals or is cached as this account's signer until the chain says
  // which generation is current (#186): `_loadAccountChain` sets the verdict and only
  // an "ok" commits the signer.
  _keysVerdict = "pending";
  const gen = _lockGen;
  if (opts.restoredUntil !== undefined) {
    _chainLoad = _loadAccountChain(seedAddr, account, gen, "window");
    return;
  }
  const current = () => gen === _lockGen;
  void writeUnlockWindow(seedAddr, account, seed, expiresAt, current).catch((e) =>
    console.warn("[auth] could not keep the unlock window (non-fatal):", e),
  );
  _chainLoad = _loadAccountChain(seedAddr, account, gen, "unlock");
}

// The key-ring flows (#186) load lazily: the store keeps the state and the gates that
// read it, and lends both through `_keysHost()` - every page load stays as light as before.
const _keys = () => import("../keyring/account-keys.js");

function _keysHost(): AccountKeysHost {
  return {
    holdsBoxSeed: () => _holdsBoxSeed(),
    deviceRole: () => !!_deviceRole,
    unlocked: () => _unlocked,
    setChain: (chain) => {
      if (_unlocked) _unlocked = { ..._unlocked, chain };
    },
    lockGen: () => _lockGen,
    passkeyKeys: () => _passkeyKeys,
    ownerKey: () => _passkeyPrivateKey,
    self: () => _seedAddress?.toLowerCase() ?? null,
    relock: () => _relockPasskey(),
    setVerdict: (v) => {
      _keysVerdict = v;
    },
    setNotice: (n) => {
      _keyRingNotice = n;
    },
    commitSigner: () => _commitSigner(),
    requireCurrentKeys: (o) => _requireCurrentKeys(o),
    currentKeysConfirmed: () => _currentKeysConfirmed(),
    anchorMemo: () => _anchorMemo,
    setAnchorMemo: (m) => {
      _anchorMemo = m;
    },
    ensurePasskeyKey: () => _ensurePasskeyKey(),
    ensureKernel: () => _ensureKernel(),
    kernel: () => _kernel,
    coOwnerHost: () => _coOwnerHost(),
    removeRecordAfterList: (parent, key, bind) => _removeRecordAfterList(parent, key, bind),
    // A removal re-points names only with the owner key in hand - after its fresh confirm,
    // or the unlock that resumes it - so it never asks again: a key that lapsed mid-way
    // leaves that step for the next unlock (`HolderKeyLockedError`).
    signTypedDataAsHolder: (typed) => signTypedDataAsHolder(typed as Parameters<typeof signTypedDataAsHolder>[0], { silent: true }),
    setRemovalProgress: (p) => {
      _removalProgress = p;
    },
    setPendingRemoval: (p) => {
      _pendingRemoval = p;
    },
    setRemovalDone: (d) => {
      _removalDone = d;
    },
    removalDone: () => _removalDone,
    setRemovalFinishing: (p) => {
      _removalFinishing = p;
    },
    parent: () => _parent,
    seedLockedMessage: () => _seedLockedMessage(),
    readRingAnchor: (account) => _readRingAnchorByStack(account),
    // Under Safe the ring flows read and change the account through its Safe handle (5b4b), never a Kernel.
    safe: () => (ACCOUNT_STACK === "safe" ? { coOwnerHost: _safeCoOwnerHost } : null),
  };
}

/**
 * The account's later secrets, right after its seed unlocked (`account-keys.ts`). ANY
 * failure - the module not loading included - leaves the verdict short of "ok": nothing
 * then signs or seals (fail closed).
 */
async function _loadAccountChain(seedAddr: string, parent: string, gen: number, mode: "window" | "unlock"): Promise<void> {
  try {
    await (await _keys()).loadAccountChain(_keysHost(), seedAddr, parent, gen, mode);
  } catch (e) {
    console.warn("[auth] account keys could not be checked:", e);
    if (gen === _lockGen) _keysVerdict = "unknown";
  }
}

/**
 * The current generation's signer, now that the chain confirmed it: in memory, as the
 * cached copy everyday posts sign with while the seed is locked (stamped with the ring
 * it belongs to, so a later move is noticed), and as the public address self-reads use.
 */
function _commitSigner(): void {
  const u = _unlocked;
  if (!u) return;
  const { signer, manifestKey } = _contentKeysOf(currentSecretOf(u.seed, u.chain));
  _rememberFeedSigner(u.parent, signer.address);
  _feedSignerCache = { seedAddress: u.seedAddress, parent: u.parent, signer, manifestKey, ringRef: u.chain?.ringRef ?? null };
  const gen = _lockGen;
  const current = () => gen === _lockGen;
  void _writePublicRecord(u, signer.address, current).catch((e) =>
    console.warn("[auth] could not record the public keys (non-fatal):", e),
  );
  void storeFeedSignerCache(u.seedAddress, u.parent, { ...signer, manifestKey }, current, u.chain?.ringRef ?? null).catch((e) =>
    console.warn("[auth] could not keep the feed signer (non-fatal):", e),
  );
  // The ring this unlock just checked (or took) may have moved: the doors' answer is read again (Safe).
  void _confirmDoors({ fresh: true }).catch(() => {});
  // The account's keys are confirmed current here: its receipts can be collected.
  _collectReceiptsSoon();
}

/**
 * The public record for this unlock. Receipts off: exactly as before. On: with the
 * current generation's order key and the ring it was confirmed under, so a checkout can
 * seal to the account while the seed is locked (spec-receipt-note 5.1). The record is
 * written whole, so a write that lost the race to a newer unlock or a relock is dropped
 * rather than land over the newer one.
 */
async function _writePublicRecord(u: NonNullable<typeof _unlocked>, feedSignerAddress: string, current: () => boolean): Promise<void> {
  if (!FEATURES.holdingReceiptsAllowed) {
    await writePublicKeys(u.seedAddress, { parent: u.parent, feedSignerAddress });
    return;
  }
  const { publicOrderRecordOf } = await import("../holding/order-seal-key.js");
  const order = await publicOrderRecordOf(currentSecretOf(u.seed, u.chain), u.chain?.ringRef ?? null);
  if (!current()) return;
  await writePublicKeys(u.seedAddress, { parent: u.parent, feedSignerAddress, order });
}

/**
 * A passkey account's CURRENT order public key, for a signed-in checkout to seal the order's
 * secret to (spec-receipt-note 5.1) - asking NOTHING, or null and the sale goes on with the
 * emailed receipt. The rule is `orderSealKeyFor` (tested there); this hands it the live state.
 */
async function _orderSealKeyIfPresent(): Promise<Uint8Array | null> {
  const { orderSealKeyFor } = await import("../holding/order-seal-key.js");
  return orderSealKeyFor({
    account: () => ({ kind: _kind, parent: _parent, seedAddress: _getSeedAddress() }),
    unlocked: () => {
      _expireUnlockIfDue();
      return _unlocked;
    },
    keysConfirmed: () => _currentKeysConfirmed(),
    secretOf: (u) => ({ secretHex: currentSecretOf(u.seed, u.chain), ringRef: u.chain?.ringRef ?? null }),
    readRecord: (seedAddress, parent) => readPublicOrderKey(seedAddress, parent),
    readAnchor: (parent) => _readAnchor(parent, { fresh: true }),
    doorsSealed: () => _confirmDoors({ fresh: true }),
  });
}

/**
 * The automatic collection of signed-in receipts (spec-receipt-note 5.1), registered by
 * the main app (main.ts) - never imported here, so the deployed-site builds that share
 * this store do not carry it. It asks for nothing and decides for itself whether to run
 * (`holding/collect-live.ts`).
 */
type ReceiptCollector = { collectInBackground(opts?: { force?: boolean }): Promise<unknown>; collectAfterPurchase(): Promise<void> };
let _receiptCollector: (() => Promise<ReceiptCollector>) | null = null;
function registerReceiptCollector(load: () => Promise<ReceiptCollector>): void {
  _receiptCollector = load;
}

/** A moment after the trigger: the sign-in it follows finishes first. */
const RECEIPT_COLLECT_DELAY_MS = 3_000;

function _collectReceiptsSoon(): void {
  if (!_receiptCollector || !FEATURES.holdingReceiptsAllowed) return;
  const load = _receiptCollector;
  setTimeout(() => {
    void load()
      .then((m) => m.collectInBackground())
      .catch((e) => console.warn("[auth] receipt collection not run (tried again at the next sign-in):", e));
  }, RECEIPT_COLLECT_DELAY_MS);
}

/**
 * Back from paying (the buyer may have been signed in): collect the new sale's receipt
 * now, not at the next unlock (Fable 3c PR 2). The collector decides whether anything
 * runs; on a deployed site none is registered, so this does nothing there.
 */
function collectReceiptsAfterPurchase(): void {
  if (!_receiptCollector || !FEATURES.holdingReceiptsAllowed) return;
  const load = _receiptCollector;
  const since = Date.now();
  const go = (): void => {
    // The page is a fresh load after Stripe's redirect: the sign-in it restores comes
    // first, or the first run finds no session and the retries never start.
    if (!_ready && Date.now() - since < AFTER_PURCHASE_READY_WAIT_MS) {
      setTimeout(go, 250);
      return;
    }
    setTimeout(() => {
      void load()
        .then((m) => m.collectAfterPurchase())
        .catch((e) => console.warn("[auth] receipt collection after the purchase not run (tried again at the next sign-in):", e));
    }, RECEIPT_COLLECT_DELAY_MS);
  };
  go();
}

/** How long the collection after a purchase waits for the sign-in to restore. */
const AFTER_PURCHASE_READY_WAIT_MS = 30_000;

/** The anchor, cached briefly for the silent paths that ask it often. */
async function _readAnchor(account: string, opts: { fresh?: boolean } = {}): Promise<string | null | "error"> {
  return (await _keys()).readAnchor(_keysHost(), account, opts);
}

/**
 * The verdict for this unlock, waiting for it. With `prompt`, a device that is merely
 * BEHIND asks for the passkey once and takes the newer ring. Anything short of "ok"
 * throws: signing or sealing under a generation the account has left is exactly what
 * removing a passkey must stop.
 */
async function _requireCurrentKeys(opts: { prompt?: boolean } = {}): Promise<void> {
  if (!_holdsBoxSeed()) {
    // No box key (email): generation 0 is all it can hold - under Safe, only while it is still current.
    // The 30 s memo: every email like, follow, save and sign-in comes here (Fable PR 1 sign-off change 4); a write
    // in the background reads fresh (`_keyRingStillCurrent`).
    const v = await _seedOnlyKeys();
    if (v !== "ok") throw new ShownError((await _keys()).keysVerdictMessage(v));
    return;
  }
  if (_chainLoad) await _chainLoad;
  if (_keysVerdict === "behind" && opts.prompt) await (await _keys()).catchUp(_keysHost());
  // Shown as written: each sentence tells the person what to do, which a generic fallback would hide.
  if (_keysVerdict !== "ok") throw new ShownError((await _keys()).keysVerdictMessage(_keysVerdict));
}

/** As `_requireCurrentKeys`, for silent paths: true only when the current generation is confirmed. */
async function _currentKeysConfirmed(): Promise<boolean> {
  if (!_holdsBoxSeed()) return (await _seedOnlyKeys()) === "ok";
  if (_chainLoad) await _chainLoad.catch(() => {});
  return _keysVerdict === "ok";
}

/** The secret everything this account signs or seals NOW is derived from. */
function _currentSecretFor(seed: string): string {
  return _kind === "passkey" && _unlocked?.seed === seed ? currentSecretOf(seed, _unlocked.chain) : seed;
}

/**
 * Every secret this device holds for the account, generation 0 first, and the current
 * one. `toSeal`: the caller will sign or seal with `current`, so the generation must be
 * CONFIRMED current (prompting once when this device is only behind); opening old boxes
 * needs no such check. `silent`: a seal nobody asked for at this moment (the audience
 * sync) - never the catch-up prompt; an unconfirmed generation throws instead.
 */
async function _accountSecretsIfPresent(opts: { toSeal?: boolean; silent?: boolean } = {}): Promise<{ current: string; all: string[]; gen: number } | null> {
  // Every sealing caller is hosting or a saved receipt: under Safe, only when every way in holds the keys (5b4b-3).
  if (opts.toSeal) await _requireDoors();
  const seed = await _seedIfPresent();
  if (!seed) return null;
  if (opts.toSeal) await _requireCurrentKeys({ prompt: !opts.silent });
  else if (_chainLoad) await _chainLoad.catch(() => {});
  const chain = _kind === "passkey" && _unlocked?.seed === seed ? _unlocked.chain : null;
  return { current: currentSecretOf(seed, chain), all: allSecretsOf(seed, chain), gen: chain?.gen ?? 0 };
}

/**
 * A FRESH read of the account's key-ring anchor (one RPC, never a prompt) equals the
 * ring this device seals under. Asked right before an upload sealed in the background
 * (the audience sync), so a ring replaced since this device last looked (#186) means
 * no write - the in-memory verdict alone could be stale.
 */
async function _keyRingStillCurrent(): Promise<boolean> {
  if (!_holdsBoxSeed()) return (await _seedOnlyKeys({ fresh: true })) === "ok";
  const u = _unlocked;
  if (!u) return false;
  const ref = await (await _keys()).readAnchor(_keysHost(), u.parent, { fresh: true });
  return ref !== "error" && ref === (u.chain?.ringRef ?? null) && _unlocked === u;
}

/**
 * Lock a passkey account's keys again: the seed, the owner key, the PRF output and
 * the Kernel built from it go together, so the next signing action asks the passkey
 * once. Never mid-ceremony - a key arriving after the relock would undo it.
 */
function _relockPasskey(): void {
  if (_kind !== "passkey" || _passkeyKeyInFlight || _seedInFlight) return;
  _lockGen++;
  _unlocked = null;
  _chainLoad = null;
  _keysVerdict = "pending";
  _identitySeedPresent = false;
  _passkeyPrivateKey = null;
  _passkeyKeys = null;
  _kernel = null;
}

/** Lock again once the unlock window has closed. Called at every entry point that
 *  could otherwise act on keys left in memory - the PRF output above all, which
 *  would reopen the locked copy without a new confirm. */
function _expireUnlockIfDue(): void {
  if (_unlocked?.expiresAt != null && Date.now() >= _unlocked.expiresAt) _relockPasskey();
}

function _scheduleUnlockExpiry(expiresAt: number | null): void {
  if (_unlockTimer !== null) clearTimeout(_unlockTimer);
  _unlockTimer = null;
  if (expiresAt === null) return;
  _unlockTimer = setTimeout(() => {
    _unlockTimer = null;
    _expireUnlockIfDue();
    // Refused while a passkey sheet is open: look again shortly.
    const open = _unlocked?.expiresAt;
    if (open != null) _scheduleUnlockExpiry(Math.max(open, Date.now() + 5_000));
  }, Math.max(0, expiresAt - Date.now()));
}

// A tab that slept through the end of its window (background timers are throttled)
// locks as it comes back, before anything on it can act.
function _onVisibilityChange(): void {
  if (document.visibilityState === "visible") _expireUnlockIfDue();
}

/**
 * The user's content-feed signer (Phase B), or null when this kind/state can't
 * own client-signed feeds. The address is the SOC owner + the registry value.
 *
 * Concurrent callers coalesce onto one establish ceremony (same pattern as
 * ensureSession/ensureIdentitySeed): two parallel first-writes would otherwise
 * each fire a derive, and `signingRequest` auto-rejects an overlapping confirm
 * dialog — which surfaces as a signer failure with no visible prompt.
 */
async function _getContentFeedSigner(opts: { silent?: boolean } = {}): Promise<ContentFeedSigner | null> {
  if (_feedSignerInFlight) return _feedSignerInFlight;
  const inFlight = _getContentFeedSignerInner(opts).finally(() => {
    _feedSignerInFlight = null;
  });
  _feedSignerInFlight = inFlight;
  return inFlight;
}

async function _getContentFeedSignerInner(
  opts: { silent?: boolean } = {},
): Promise<ContentFeedSigner | null> {
  const parent = _parent;

  // (1) Coinbase Smart Wallet: 1271/6492 signatures are non-deterministic, so it
  // cannot establish a reproducible seed — client feeds stay PARKED for CSW
  // (post-launch). Null here is the legacy platform-signed path, the ONLY
  // remaining such exception.
  if (!parent || _kind === "coinbase") return null;
  if (_kind !== "web3" && _kind !== "web3auth" && _kind !== "passkey") return null;

  // (2) The signer IS a KDF of the account seed, so there is nothing separate to
  // store, escrow or keep in step: same seed ⇒ same SOC owner, on every device
  // and after every recovery. The "stored copy wins" rule that used to live in a
  // second at-rest blob now lives in exactly one place — the seed's AAD-bound
  // slot — which is what makes a rotated credential unable to fork the feeds.
  const seedAddr = _getSeedAddress();
  if (!seedAddr) return null;
  // Already here: derived from a seed on the device, or a passkey account's cached
  // signer while its seed is locked (#746) - an everyday post never asks.
  const ready = await _feedSignerIfPresent();
  if (ready) {
    _rememberFeedSigner(parent.toLowerCase(), ready.address);
    return ready;
  }

  {
    // Anti-divergence guard: a RECOVERED account's credential has ROTATED, so
    // establishing a seed here would produce a DIFFERENT one than the account's
    // existing feeds (and encrypted history) were written under — silently
    // forking them. Its real seed only comes from escrow/portability restore,
    // done at login. Reaching here means that restore didn't happen, so FAIL
    // LOUD rather than fork. `ensureIdentitySeed` carries the twin guard; this one
    // exists to throw a message that names the feeds, since a null return here
    // would read as "no feed signer" and fall back to platform signing.
    //
    // NOT passkey-only: `recoverAndRekey` also supports a WEB3AUTH new owner,
    // which gets the same durable binding and the same un-re-derivable seed but
    // has no PRF portability envelope. The binding is the correct signal (#149).
    //
    // `_getSeedAddress()`, NOT `_seedAddress` (#174): the bare field is only ever
    // assigned on passkey paths, so for a web3auth session it is null and
    // `_recoveryKernelFor` would return undefined at its first line — inert for
    // exactly the population the paragraph above describes.
    // Not for passkey (#746 fix 1): a recovered passkey account keeps its carried
    // seed LOCKED on the device and opens it below; `_ensureIdentitySeed` refuses
    // to derive for it when there is none.
    if (_kind !== "passkey" && (await _recoveryKernelFor(_getSeedAddress()))) {
      throw new Error(
        "Recovered account feed signer unavailable — restore from recovery escrow required; refusing to derive a divergent key.",
      );
    }
    // FAIL-LOUD: these kinds MUST own client-signed content, so a refused or
    // failed establish THROWS. We NEVER fall through to a platform signer, which
    // would silently split the user's feeds across two owners.
    if (!(await _ensureIdentitySeed(opts))) throw new Error(_seedLockedMessage());
  }
  const seed = await _seedIfPresent();
  if (!seed) throw new Error(_seedLockedMessage());
  await _requireCurrentKeys({ prompt: !opts.silent });

  const signer = deriveFeedSignerKey(_currentSecretFor(seed));
  _rememberFeedSigner(parent.toLowerCase(), signer.address);
  return signer;
}

/** The feed signer and the manifest key of one account secret: always derived together. */
function _contentKeysOf(secretHex: string): { signer: ContentFeedSigner; manifestKey: string } {
  return { signer: deriveFeedSignerKey(secretHex), manifestKey: deriveManifestSealKey(secretHex) };
}

/**
 * The content-feed signer and manifest key WITHOUT asking anyone: derived from a seed
 * already here, else - a passkey account whose seed is locked (#746) - their cached
 * copy, read for exactly this account. Null = this device has neither.
 */
async function _contentKeysIfPresent(): Promise<{ signer: ContentFeedSigner; manifestKey: string } | null> {
  const seed = await _seedIfPresent();
  if (seed) {
    if (!(await _currentKeysConfirmed())) return null;
    return _contentKeysOf(_currentSecretFor(seed));
  }
  if (_kind !== "passkey" || !_parent) return null;
  const seedAddr = _getSeedAddress()?.toLowerCase();
  const parent = _parent.toLowerCase();
  if (!seedAddr) return null;
  let cached: { signer: ContentFeedSigner; manifestKey: string; ringRef: string | null } | null =
    _feedSignerCache?.seedAddress === seedAddr && _feedSignerCache.parent === parent
      ? { signer: _feedSignerCache.signer, manifestKey: _feedSignerCache.manifestKey, ringRef: _feedSignerCache.ringRef }
      : null;
  if (!cached) {
    const read = await readFeedSignerCache(seedAddr, parent);
    // The account may have changed while the device key was busy.
    if (!read || _kind !== "passkey" || _parent?.toLowerCase() !== parent) return null;
    if (_getSeedAddress()?.toLowerCase() !== seedAddr) return null;
    cached = {
      signer: { privKey: read.privKey, address: read.address } as ContentFeedSigner,
      manifestKey: read.manifestKey,
      ringRef: read.ringRef,
    };
    _feedSignerCache = { seedAddress: seedAddr, parent, ...cached };
  }
  // A cached signer is good only for the ring it was committed under (#186): if the
  // account's keys moved on since, it signs nothing until the next unlock takes them.
  const anchor = await _readAnchor(parent);
  if (anchor === "error" || (anchor !== null && anchor !== cached.ringRef)) return null;
  return { signer: cached.signer, manifestKey: cached.manifestKey };
}

async function _feedSignerIfPresent(): Promise<ContentFeedSigner | null> {
  return (await _contentKeysIfPresent())?.signer ?? null;
}

/**
 * A passkey removal holds the signer THIS account signs with now (`write-hold.ts`). A hold carried on keys this device
 * has since left (a catch-up took the new ones), or on another account's, never stops this one; no signer here yet
 * means nothing could be signed, and every send is checked again (Fable 12-08 gap 1 consult).
 */
async function _writesHeldHere(): Promise<boolean> {
  if (!writesHeld()) return false;
  return writesHeldBy((await _feedSignerIfPresent())?.address);
}

/**
 * Eagerly (re-)establish the account SEED — and with it the content-feed signer —
 * for the one kind that can do it SILENTLY from an in-memory raw key (web3auth).
 * This is what makes client feeds actually work across sessions and devices:
 *   - logout wipes the on-device seed (shared-device hygiene), so a plain
 *     re-login would leave passive reads (avatar/profile) with no signer to resolve
 *     → they'd fall back to the empty legacy feed and show blank;
 *   - a COLD device has never stored it at all.
 * Because the derivation is deterministic (Web3Auth key × the frozen account-keys
 * message), every session and device re-derives the SAME seed → the SAME signer →
 * the same SOCs → the user sees their own content. Runs after the raw key is in
 * memory; silent (no dialog — ethers signs the raw key with RFC-6979, no user
 * decision to take) and NON-FATAL: a failure here must not block login/restore, it
 * just defers to the lazy establish on first write.
 *
 * NOT WIDENED, deliberately. web3 would pop a wallet prompt on every page load,
 * passkey a biometric, and CSW cannot derive at all — so those three keep their
 * lazy establish at the point where a prompt is something the user asked for.
 */
/**
 * Unlock (or first establish) a passkey account's seed while the PRF output a
 * ceremony just produced is in memory (#642, #746 fix 1) - at login, and after any
 * later ceremony. Nothing else then needs a biometric for it this app open, and
 * passive self-reads resolve at once instead of waiting for a first write.
 *
 * No gate of its own on purpose: `_ensureIdentitySeed`'s recovery-binding refusal
 * is the one rule for "never derive a seed for a rotated credential", and a second
 * copy here could only drift from it. Best-effort — a failure leaves the lazy path
 * exactly as it was.
 */
async function _establishPasskeySeedEagerly(): Promise<void> {
  if (_kind !== "passkey" || !_passkeyKeys) return;
  // The ceremony that just ran is a fresh confirm: it restarts an open window, as
  // GitHub's sudo mode does on a success (#746).
  const held = _unlocked;
  if (held && held.parent === _parent?.toLowerCase() && held.seedAddress === _seedAddress?.toLowerCase()) {
    _setUnlockedSeed(held.seedAddress, held.parent, held.seed);
    return;
  }
  try {
    await _ensureIdentitySeed({ silent: true });
  } catch (e) {
    console.warn("[auth] eager passkey seed establishment failed (non-fatal):", e);
  }
}

async function _establishFeedSignerEagerly(): Promise<void> {
  if (_kind !== "web3auth") return;
  try {
    await _getContentFeedSigner({ silent: true });
    // No receipt collection here: receipts are collected into passkey accounts only (holding/collect-live.ts).
  } catch (e) {
    console.warn("[auth] eager feed-signer establishment failed (non-fatal):", e);
  }
}

/**
 * The user's content-feed signer ADDRESS for self-reads, resolved WITHOUT a
 * prompt. It is a pure function of the account SEED, so a device that already
 * holds the seed computes it with no signature and no network — a device-key
 * decrypt and an HKDF. That blob is the SINGLE durable source of truth: AES-GCM
 * AAD-bound to the account, so it cryptographically cannot resolve for the wrong
 * identity — unlike a plaintext address cache, which once leaked a previous
 * account's signer into the next login's self-reads. A parent-validated
 * in-memory memo skips the decrypt on repeat calls. Returns null for CSW (no
 * client feed — parked) or when this device has no seed yet (no self-owned feed
 * to read). Never prompts — safe to call from passive UI (e.g. rendering your
 * own avatar).
 */
async function _getContentFeedSignerAddress(): Promise<string | null> {
  if (_kind === "coinbase") return null;
  const parent = _parent?.toLowerCase();
  if (!parent) return null;
  if (_feedSignerAddressMemo?.parent === parent) return _feedSignerAddressMemo.address;

  const seed = await _seedIfPresent();
  if (seed) {
    if (!(await _currentKeysConfirmed())) return null;
    const address = deriveFeedSignerKey(_currentSecretFor(seed)).address;
    _rememberFeedSigner(parent, address);
    return address;
  }

  // A passkey account whose seed is locked (#746 fix 1): the address is public, and
  // the last unlock recorded it for exactly this account.
  if (_kind === "passkey") {
    const seedAddr = _getSeedAddress();
    const address = seedAddr ? await readPublicFeedSignerAddress(seedAddr, parent) : null;
    if (address) _rememberFeedSigner(parent, address);
    return address;
  }

  // No seed yet, but for the kind whose seed is SILENTLY derivable from an
  // in-memory raw key (web3auth) we ESTABLISH it on demand rather than returning
  // null. This closes the cold-restore race: `init()` flips isConnected true
  // (→ ProfilePage re-reads) the instant _kind/_parent are set, BEFORE the awaited
  // eager establishment has persisted the seed. A null here would make the
  // self-read fall back to the empty legacy feed AND cache that blank for 5min
  // (profiles.ts) — the exact cold-device symptom. Establishing coalesces onto the
  // in-flight eager ceremony and pops NO dialog (ethers RFC-6979 over the
  // in-memory key). Gated on the raw key actually being in memory so we never take
  // a prompting path. Other kinds require a prompt to establish and MUST stay
  // prompt-free here, so they return null and defer to lazy establish on first write.
  const silentRawKey = _kind === "web3auth" ? _web3authPrivateKey : null;
  if (silentRawKey) {
    const signer = await _getContentFeedSigner({ silent: true }).catch(() => null);
    return signer?.address ?? null;
  }
  return null;
}

/**
 * The user's content-feed SIGNER resolved WITHOUT a prompt — the twin of
 * {@link _getContentFeedSignerAddress}, returning the key rather than only the
 * address it computes.
 *
 * WHY A SECOND ENTRY POINT EXISTS, when `_getContentFeedSigner` already returns
 * a signer: that one ESTABLISHES the seed when the device has none, which is a
 * wallet popup or a biometric. It is the right behaviour at a write the user
 * asked for. It is the wrong behaviour for the referral statement, which is
 * written on the user's behalf at a moment they did not ask to sign anything —
 * their first authenticated page load after following an invite. A ceremony
 * there is unexplained, and an unexplained ceremony is one the user declines.
 *
 * So this may only ever use a seed ALREADY available: `_seedIfPresent` is a
 * passkey account's unlocked seed or another kind's device-key decrypt, and
 * `deriveFeedSignerKey` an HKDF, none of which asks the user for anything. Null — never a prompt — for Coinbase Smart Wallet
 * (client feeds parked), when not signed in, and on a device with no seed yet.
 * The caller's answer to null is to WAIT: the seed arrives with whatever action
 * the user takes next, and `auth.hasIdentitySeed` tells them when.
 *
 * Deliberately does NOT reuse `_getContentFeedSigner({ silent: true })`:
 * `silent` only suppresses the confirm dialog for web3auth (see its doc), so on
 * web3 and passkey that call still prompts. A flag whose meaning depends on the
 * login kind cannot carry a guarantee this function has to make unconditionally.
 */
async function _getContentFeedSignerIfPresent(): Promise<ContentFeedSigner | null> {
  if (_kind === "coinbase") return null;
  const parent = _parent?.toLowerCase();
  if (!parent) return null;

  const signer = await _feedSignerIfPresent();
  if (!signer) return null;
  // Same memo its sibling fills, and for the same reason: the address is a pure
  // function of the seed, so a later passive self-read must not repeat the
  // decrypt. Parent-keyed, so it cannot survive an account switch.
  _rememberFeedSigner(parent, signer.address);
  return signer;
}

/**
 * The user's configured recovery backups from their encrypted-to-self manifest
 * (Increment 3a) — the LOGGED-IN comfort layer that lets the "Protect your
 * account" panel show what's already set up. Prompt-free: both the SOC owner
 * address and the seal key are derived from the STORED account seed (a device-key
 * decrypt, never a PRF/wallet signature), so passive UI can call it freely.
 * Returns [] when not signed in, no feed signer established, or no manifest yet.
 */
// Session memo for the backup inventory - what it may keep, and why a write must
// drop it, is in backup-inventory-memo.ts.
const _backupInv = new BackupInventoryMemo(10 * 60 * 1000);

/**
 * What the backup panels may claim (#166 item 4). `unavailable` means NOTHING
 * may be rendered as "no backups": the manifest could not be read, or this
 * device has no feed signer to read it with — which is also the state of a
 * recovered device whose escrow restore never ran, i.e. an account that may
 * well be protected.
 */
export type BackupInventoryRead =
  | { status: "known"; backups: import("@woco/shared").BackupInventoryEntry[] }
  | {
      status: "unavailable";
      reason?: string;
      /**
       * The manifest is FROZEN at this version — permanent, so the panel must
       * offer repair instead of "try again" (#190). Unset = a fault that may
       * clear by itself, which must keep the transient copy.
       */
      unusableAt?: number;
      /** Saved by a newer app: reload to update, never repair. */
      newerFormat?: boolean;
    };

/** The account's LIVE backups — retired ones are filtered out (see getRetiredBackups). */
/** Under Safe there is no backup list to read yet (Phase 6): never "none", which would nudge. */
const NO_BACKUPS_YET: BackupInventoryRead = { status: "unavailable", reason: "no account backups on this account type yet" };

async function getBackupInventory(): Promise<BackupInventoryRead> {
  if (!OWNER_CHANGES) return NO_BACKUPS_YET;
  const read = await _getBackupHistory();
  if (read.status !== "known") return read;
  return { status: "known", backups: read.backups.filter((b) => !b.revoked) };
}

/**
 * Backups retired by "Remove all backups" (#165) or a per-backup revoke (#164).
 * History the panel may show, and the durable list of guardians whose server-side
 * hints may still need tombstoning — which is why the entries are marked rather
 * than deleted. (Until #164 this list was ALSO a live hazard: re-adding on the
 * legacy ZeroDev hook resurrected every entry. Every route installed since points
 * at the WoCo hook, whose set-semantics ended that.) `unavailable` must still
 * surface as "couldn't check", never as "nothing here".
 */
async function getRetiredBackups(): Promise<BackupInventoryRead> {
  if (!OWNER_CHANGES) return NO_BACKUPS_YET;
  const read = await _getBackupHistory();
  if (read.status !== "known") return read;
  return { status: "known", backups: read.backups.filter((b) => b.revoked) };
}

async function _getBackupHistory(): Promise<BackupInventoryRead> {
  const parent = _parent;
  if (!parent) return { status: "unavailable", reason: "not signed in" };
  return _backupInv.read(parent, () => _readBackupInventoryUncached(parent));
}

/**
 * The prompt-free manifest signer, or null when this device has none (a fresh
 * device before the seed lands, or a recovered one whose escrow restore never
 * ran). Shared by every manifest read and write so none can reach the manifest
 * with different key material than another.
 */
async function _manifestSigner(): Promise<import("../manifest/inventory.js").ManifestSigner | null> {
  const keys = await _contentKeysIfPresent();
  if (!keys) return null;
  return { privKey: keys.signer.privKey, address: keys.signer.address, sealKey: keys.manifestKey };
}

async function _readBackupInventoryUncached(parent: string): Promise<import("../manifest/backup-inventory.js").BackupHistoryRead> {
  // No prompt-free signer on this device (or none yet — it may appear right
  // after login, so this is never memoized). Without it the manifest cannot be
  // read, and "couldn't read" is not "no backups".
  const signer = await _manifestSigner();
  if (!signer) return { status: "unavailable", reason: "no feed signer on this device" };
  try {
    // Read the FULL history — the memo backs both the live-backups view and the
    // retired-guardian warning, and one read serves both.
    const { readBackupHistoryResult } = await import("../manifest/backup-inventory.js");
    return await readBackupHistoryResult({ signer, parentAddress: parent });
  } catch (e) {
    return { status: "unavailable", reason: String(e) };
  }
}

/**
 * Diagnose a manifest the panel could not read (#190) — is it frozen for good, and
 * is there an older copy to seed a rebuild from? Reads only; writes nothing.
 *
 * Lives here rather than in the panel because it needs the feed-signer SECRET (the
 * manifest is sealed to it), and no component may hold that.
 */
async function diagnoseUserManifest(): Promise<import("../manifest/inventory.js").ManifestDiagnosis> {
  const parent = _parent;
  if (!parent) return { kind: "transient", reason: "not signed in" };
  const signer = await _manifestSigner();
  // No signer is genuinely "can't tell from this device" — never a frozen verdict,
  // which would offer to overwrite a manifest nobody here can even read.
  if (!signer) return { kind: "transient", reason: "no feed signer on this device" };
  const { diagnoseManifest } = await import("../manifest/inventory.js");
  return diagnoseManifest({ signer, parentAddress: parent });
}

/**
 * Write a fresh manifest past a frozen version, seeded with `seed` (or empty).
 * Throws when the manifest turns out to be readable or merely offline — the guard
 * lives in `rebuildManifest`, which re-reads before it writes. Returns the version
 * written; drops the panel memo so the next read shows the rebuilt list.
 */
async function repairUserManifest(seed: import("@woco/shared").UserManifest | null): Promise<number> {
  const parent = _parent;
  if (!parent) throw new Error("Sign in first.");
  const signer = await _manifestSigner();
  if (!signer) throw new Error("This device can't read your saved list yet — sign in again, then retry.");
  const { rebuildManifest } = await import("../manifest/inventory.js");
  const version = await rebuildManifest({ signer, parentAddress: parent, seed });
  _backupInv.drop(); // the panel must read the rebuilt manifest, not the pre-repair memo
  return version;
}

/**
 * Restore cached session + seed from IndexedDB (shared by all login methods).
 * Passes the current `_parent` as the expected parent so a stale delegation
 * from a different identity can never be silently re-attached.
 */
async function _restoreCachedAuth(): Promise<void> {
  if (!_parent) return;
  // A passkey session must be one THIS passkey signed (#746): two passkeys of one
  // account share the parent-keyed slot, and the AAD cannot tell them apart.
  const session = await restoreSession(_parent, _kind === "passkey" ? (_seedAddress ?? undefined) : undefined);
  if (session) {
    _sessionAddress = session.sessionWallet.address;
  }
  // The seed is keyed by the PRF-EOA address for passkey (invariant #1), the parent
  // for everyone else. restoreIdentitySeed deletes the blob on an AAD mismatch, so
  // it must never be called with the Kernel address for a passkey user — the
  // PRF-EOA address is loaded from storage in init() before this runs.
  const seedAddr = _getSeedAddress();
  if (!seedAddr) return;
  if (_kind === "passkey") {
    if (ACCOUNT_STACK === "kernel") {
      _deviceRole = (await _boundKernelFor(seedAddr))?.role === "device";
      if (_deviceRole && _parent) void _upgradeIfCoOwner(seedAddr, _parent);
      void _retryLinkedEnvelope(seedAddr);
      void _retryPendingRemovals().catch(() => {});
      void _resumeUpgrade();
    } else {
      // No device role under Safe: every passkey on the list is an owner (C10). A link that did not finish its
      // envelope shows as such; its retry and the kept removals' need the passkey's keys (`_safeAfterUnlock`).
      _deviceRole = false;
      _refreshLinkUnfinished();
    }
    // Locked at rest (#746 fix 1): present only when this tab already unlocked it,
    // or when SEED_UNLOCK_POLICY keeps a copy that opens without the passkey. A
    // legacy device-key copy counts as LOCKED from this build's first load; it is
    // locked under the passkey, then dropped, at the first unlock.
    if (_unlockedSeed()) {
      _identitySeedPresent = true;
      return;
    }
    const parent = _parent;
    const silent = await restoreSilentSeed(seedAddr, parent, SEED_UNLOCK_POLICY);
    if (silent && _kind === "passkey" && _parent === parent) {
      _setUnlockedSeed(seedAddr, parent, silent.seed, { restoredUntil: silent.expiresAt });
    } else {
      _identitySeedPresent = false;
      void sweepLegacySeed(seedAddr).catch(() => {});
    }
    return;
  }
  _identitySeedPresent = !!(await restoreIdentitySeed(seedAddr));
}

/**
 * Session-slot step shared by the two paths that rotate a credential INTO an
 * account this device may already hold a session for: `recoverAndRekey`, and
 * `loginPasskey`'s portability-apply (#260 — the sibling #259 missed). The
 * rotation invalidates ANY session for the target; parent equality says
 * nothing, so `_clearStaleAuthForSwitch` no-ops exactly here by design.
 * Without the reset, `_restoreCachedAuth` re-attaches a delegation signed by
 * the rotated-away owner — degraded-until-self-heal at best (client.ts wipes
 * and re-mints on SESSION_INVALID), and the #245 short-circuit at worst.
 *
 * ORDER IS LOAD-BEARING (see recoverAndRekey's site note): this MUST run only
 * after the new identity is fully committed. Cleared earlier, a concurrent
 * `ensureSession` (no `_busy` gate) would mint under the rotated-out owner
 * still in the store, and the restore below would re-attach it.
 */
async function _restoreAuthAfterRotation(): Promise<void> {
  await resetSession();
  await _restoreCachedAuth();
}

/**
 * If the prior `PARENT_ADDRESS` in storage differs from `address`, wipe the
 * cached SESSION before adopting the new account — the session key + delegation
 * are still single-slot, so without this a delegation signed by the previous
 * wallet would be misattributed to the newly-logged-in identity (cross-identity
 * leak). The identity seed + feed signer are per-account keyed (identitySeedKey /
 * feedSignerKey) and left in place, so a switch back to the prior account restores
 * instantly; each account's blobs are wiped on ITS OWN logout (clearAllAuth). Only
 * the in-memory feed-signer memo must be reset, since it's keyed by the outgoing
 * parent.
 *
 * This used to say the blobs "are AAD-bound, so they cannot be misattributed".
 * That is FALSE and was load-bearing (#227, #233): the identity seed's AAD is derived
 * from the OWNER address, not the account, so two accounts reachable from one
 * credential share an AAD byte-for-byte and each other's seeds decrypt cleanly.
 * The AEAD cannot object, because there is nothing for it to object to. What
 * actually keeps this safe is that every path which makes one credential point
 * somewhere new now clears the seed alongside the binding — not the cryptography.
 * Do not restore the old claim; it is the assumption that produced the bug.
 */
async function _clearStaleAuthForSwitch(address: string): Promise<void> {
  // Every sign-in that commits comes through here: whatever the last passkey answered no longer matters.
  _passkeyMoved = null;
  const priorParent = await getKV<string>(StorageKeys.PARENT_ADDRESS);
  if (priorParent && priorParent.toLowerCase() !== address.toLowerCase()) {
    const priorSeedAddr = await getKV<string>(StorageKeys.SEED_ADDRESS);
    await clearSession();
    _feedSignerAddressMemo = null;
    _feedSignerCache = null;
    _unlocked = null;
    _anchorMemo = null;
    _keyRingNotice = null;
    _linkNotice = null;
    _onePressNotice = null;
    _pendingRemoval = null;
    _removalDone = null;
    _removalFinishing = null;
    _removalProgress = null;
    // What opens the outgoing account without its passkey goes with it, as at
    // sign-out (#746); its locked copy stays.
    if (priorSeedAddr) {
      await clearDeviceUnlock(priorSeedAddr).catch(() => {});
      await clearChainWindow(priorSeedAddr).catch(() => {});
    }
  }
}

/**
 * Re-derive the raw PRF key + PRF-EOA address via a biometric prompt (if not
 * already in memory). This is the deterministic seed-key source (invariant #1)
 * and the Kernel's sudo signer source — it never builds the Kernel itself.
 *
 * SINGLE-FLIGHT. `_getSigner` and `_getSeedSigner` both call this, and a first
 * authenticated action can drive `ensureSession` + `ensureIdentitySeed`
 * concurrently. Two ceremonies would mean two biometric prompts, and WebAuthn
 * rejects the second with an opaque NotAllowedError — which used to cascade
 * into wiping the credential metadata. Concurrent callers want the same key, so
 * they share one in-flight promise (the passkey module's ceremony lock is the
 * backstop for races this doesn't cover).
 */
let _passkeyKeyInFlight: Promise<void> | null = null;
// A declined or failed ceremony offers the account picker on the NEXT attempt, not
// straight after: cancelling the passkey sheet must not open a second one (#746 fix 1).
let _offerPickerNext = false;

/** This sign-in's passkey now gives another secret (must-do 9): what the banner says, until a passkey answers right,
 *  a new sign-in starts, or the account is left. */
let _passkeyMoved = $state<string | null>(null);

function _passkeyMovedError(): PasskeyMovedError {
  const e = new PasskeyMovedError(ACCOUNT_STACK === "safe");
  _passkeyMoved = e.message;
  return e;
}

/** The credential pinned here, only while the pin is this sign-in's own: another tab signing in as someone else moves
 *  the pin and this device's stored sign-in key together. */
async function _pinnedForThisSignIn(): Promise<string | null> {
  const [pin, stored] = await Promise.all([
    getKV<PasskeyCredentialHandle>(StorageKeys.PASSKEY_CREDENTIAL),
    getKV<string>(StorageKeys.SEED_ADDRESS),
  ]).catch(() => [null, null] as const);
  return pin && stored && stored.toLowerCase() === _seedAddress?.toLowerCase() ? pin.credentialId : null;
}


async function _ensurePasskeyKey(): Promise<void> {
  _expireUnlockIfDue();
  if (_passkeyPrivateKey && _passkeyKeys && _seedAddress) return;
  if (_passkeyKeyInFlight) return _passkeyKeyInFlight;
  _passkeyKeyInFlight = (async () => {
    let result: Awaited<ReturnType<typeof restorePasskeyAccount>>;
    // Read before the sheet: a picker that answers with another passkey moves the pin.
    const pinned = await _pinnedForThisSignIn();
    try {
      result = await restorePasskeyAccount({ retryDiscoverable: _offerPickerNext });
    } catch (e) {
      _offerPickerNext = true;
      throw e;
    }
    _offerPickerNext = false;

    // A biometric sheet can stay open across a sign-out: `clearAllAuth` nulls
    // `_seedAddress` AND deletes the KV slot, so an orphaned ceremony settling
    // afterwards would find `sessionSeedAddr` null and pass the guard below
    // VACUOUSLY — adopting whichever credential the picker returned into module
    // state. Today nothing can sign with it (every reader is `_kind`-gated and
    // every login path overwrites both fields first), but that is an invariant
    // spread across the whole file. Re-check the kind here so the guarantee is
    // local: if the session this ceremony belonged to is gone, discard its result.
    if (_kind !== "passkey") {
      throw new Error("Passkey session ended before the ceremony completed.");
    }

    // Identity guard. A discoverable fallback inside restorePasskeyAccount shows
    // the picker, and every WoCo passkey is labelled identically — so the user
    // can pick a DIFFERENT account than the one this session belongs to. Adopting
    // it would sign content and requests with one identity under another's parent
    // address (invariant #1 violated silently). A mismatch is a wrong pick, not a
    // new login — switching accounts goes through loginPasskey, which never calls
    // this mid-flight.
    //
    // Compare against the IN-MEMORY `_seedAddress` first. StorageKeys.SEED_ADDRESS
    // is ONE global IDB slot shared by every tab and every login kind (web3auth
    // writes it too), so trusting it alone fails both ways: another tab logging
    // in as a different account would reject THIS session's correct passkey, and
    // another tab logging OUT would delete the slot and let the guard pass
    // vacuously — permitting exactly the adoption it exists to stop. `_seedAddress`
    // is set on every passkey session entry (init, all three loginPasskey paths,
    // recoverAndRekey), so it is the authority; KV is only a cold-start fallback.
    const sessionSeedAddr = _seedAddress ?? (await getKV<string>(StorageKeys.SEED_ADDRESS));
    if (sessionSeedAddr && sessionSeedAddr.toLowerCase() !== result.address.toLowerCase()) {
      // The very passkey this device signed in with, giving another secret than it did: not a wrong pick, so its pin
      // stays, and there is no other account to switch to (two doors PR 4, must-do 9).
      if (answeredByPinned(pinned, result)) throw _passkeyMovedError();
      // Unpin the credential we just proved wrong. `authenticatePasskey` writes
      // PASSKEY_CREDENTIAL for whatever the picker returned BEFORE this guard can
      // run, so a wrong pick leaves the wrong credential pinned: the next ceremony
      // jumps straight back to it, the user authorises with a fingerprint, and it
      // fails here again — a loop only escapable by cancelling into the picker.
      //
      // Deleting is safe HERE and nowhere else on this path. `restorePasskeyAccount`
      // deliberately refuses to delete on a NotAllowedError because that would be a
      // guess — a cancel is indistinguishable from a missing credential. This is not
      // a guess: a successful assertion proved the pinned credential derives a
      // DIFFERENT account. Dropping the pin sends the next attempt to the picker,
      // where the right choice rewrites the metadata itself.
      // Best-effort: delKV rejects on an IDB fault, and letting that propagate
      // would replace the actionable message below with an opaque storage error
      // for every caller joined to this single-flight. Failing to unpin only
      // costs the user the retry loop this is here to avoid — it never adopts
      // the wrong identity, because the throw happens either way.
      try {
        await clearPasskeyCredential();
      } catch (e) {
        console.warn("[auth] could not unpin the mismatched passkey credential:", e);
      }
      throw new Error(
        "That passkey belongs to a different WoCo account. Sign out and sign back in to switch accounts.",
      );
    }

    _passkeyPrivateKey = result.privateKey;
    _passkeyKeys = result.keys;
    _seedAddress = result.address; // PRF-EOA address — seed slot/AAD key
    _passkeyMoved = null;
  })();
  const inFlight = _passkeyKeyInFlight;
  try {
    await inFlight;
  } finally {
    // Only clear OUR entry. `clearAllAuth` nulls this slot mid-flight, so a later
    // caller may already have installed a newer promise — blindly nulling here
    // would strand it and let the next caller start a second ceremony.
    if (_passkeyKeyInFlight === inFlight) _passkeyKeyInFlight = null;
  }
  // Whatever asked for the passkey - a session, the Kernel, the seed - the same
  // ceremony unlocks the seed, so one biometric covers them all. Under Safe the PRF output is in memory now: the
  // one moment a link's unfinished envelope can be written without asking again (Fable 5b4b-2 Q2 rule 4).
  void _establishPasskeySeedEagerly().then(_safeAfterUnlock);
}

/**
 * Recovered-account bindings, as a MAP `{ [prfEoaLower]: kernelAddress }`
 * (see StorageKeys.RECOVERED_KERNEL_BINDING). Each entry means: this device
 * recovered an account whose Kernel address is PRESERVED while its sudo owner was
 * rotated to the passkey whose PRF-EOA is the key. Migrates a legacy single-object
 * `{seedAddress,kernel}` blob to the map shape transparently.
 */
type RecoveryBindings = Record<string, string>;
async function _getRecoveryBindings(): Promise<RecoveryBindings> {
  const raw = await getKV<RecoveryBindings | { seedAddress: string; kernel: string }>(
    StorageKeys.RECOVERED_KERNEL_BINDING,
  );
  if (!raw) return {};
  // Legacy single-object shape → map (one-time transparent migration).
  if (typeof (raw as { seedAddress?: unknown }).seedAddress === "string") {
    const legacy = raw as { seedAddress: string; kernel: string };
    return { [legacy.seedAddress.toLowerCase()]: legacy.kernel };
  }
  return raw as RecoveryBindings;
}

/**
 * The preserved Kernel address bound to the passkey whose PRF-EOA is `seedAddress`,
 * or undefined if this device holds no recovery binding for it. Callers use it as
 * the CREATE2 override so a recovered account rebuilds at its real (preserved)
 * address instead of the rotated credential's divergent counterfactual.
 */
async function _recoveryKernelFor(seedAddress: string | null): Promise<`0x${string}` | undefined> {
  if (!seedAddress) return undefined;
  const kernel = (await _getRecoveryBindings())[seedAddress.toLowerCase()];
  return kernel ? (kernel as `0x${string}`) : undefined;
}

/** Upsert the binding for one passkey (never clobbers other accounts' bindings). */
async function _putRecoveryBinding(seedAddress: string, kernel: string): Promise<void> {
  const bindings = await _getRecoveryBindings();
  bindings[seedAddress.toLowerCase()] = kernel;
  await putKV(StorageKeys.RECOVERED_KERNEL_BINDING, bindings);
}

/** Drop one passkey's recovery binding: it handed the account to another device (#746 step 4). */
async function _clearRecoveryBinding(seedAddress: string): Promise<void> {
  const bindings = await _getRecoveryBindings();
  if (!(seedAddress.toLowerCase() in bindings)) return;
  delete bindings[seedAddress.toLowerCase()];
  await putKV(StorageKeys.RECOVERED_KERNEL_BINDING, bindings);
}

/** ADDED-passkey bindings `{ [prfEoaLower]: kernel }` (#746 step 3), see StorageKeys. */
async function _getDeviceBindings(): Promise<Record<string, string>> {
  return (await getKV<Record<string, string>>(StorageKeys.DEVICE_KERNEL_BINDING)) ?? {};
}

async function _putDeviceBinding(seedAddress: string, kernel: string): Promise<void> {
  const bindings = await _getDeviceBindings();
  bindings[seedAddress.toLowerCase()] = kernel.toLowerCase();
  await putKV(StorageKeys.DEVICE_KERNEL_BINDING, bindings);
}

async function _clearDeviceBinding(seedAddress: string): Promise<void> {
  const bindings = await _getDeviceBindings();
  if (!(seedAddress.toLowerCase() in bindings)) return;
  delete bindings[seedAddress.toLowerCase()];
  await putKV(StorageKeys.DEVICE_KERNEL_BINDING, bindings);
}

/**
 * The Kernel this passkey acts for when it is not its own counterfactual, and in
 * which role: "recovered" (rotated in as the owner) or "device" (granted by the
 * owner, #746). Recovered wins - a passkey made the main one leaves its device
 * binding behind. The Kernel override and the never-derive-a-seed rule read both;
 * the owner checks at sign-in dispatch on the role.
 */
async function _boundKernelFor(
  seedAddress: string | null,
): Promise<{ kernel: `0x${string}`; role: "recovered" | "device" } | undefined> {
  if (!seedAddress) return undefined;
  const recovered = await _recoveryKernelFor(seedAddress);
  if (recovered) return { kernel: recovered, role: "recovered" };
  const device = (await _getDeviceBindings())[seedAddress.toLowerCase()];
  return device ? { kernel: device as `0x${string}`, role: "device" } : undefined;
}

/** Either binding's Kernel - for the rules that hold whatever the role. */
async function _boundKernelAddress(seedAddress: string | null): Promise<`0x${string}` | undefined> {
  return (await _boundKernelFor(seedAddress))?.kernel;
}

/**
 * NEW-DEVICE recovered-passkey check (CROSS_DEVICE_RECOVERY.md §3). When a passkey
 * logs in with NO local recovery binding, it could still be a recovered account
 * being opened on a second device. Read the PRF-sealed portability envelope, then
 * VERIFY ON-CHAIN that the preserved Kernel's current ECDSA owner equals this
 * device's PRF-EOA before trusting it — the chain, not the blob, is the authority.
 *
 * Pure check: returns `{ preserved, identitySeed }` to apply; `null` ONLY when the read
 * stack definitively established that no envelope chunk exists (the cacheable
 * answer for a never-recovered account); `{ orphaned }` when the envelope was
 * found and the chain ANSWERED that its preserved Kernel is owned by someone
 * else — an envelope only decrypts under this credential's own PRF key, so
 * that answer is proof the account was later recovered away from it (#255),
 * never a forgery; or `"unavailable"` for every other non-result — the read
 * failed, the envelope was unusable, or nobody could answer the owner check.
 * `"unavailable"` is treated as absent for THIS login but is never cached.
 * The caller does the storage writes (storeIdentitySeed + binding) AFTER
 * `_clearStaleAuthForSwitch`, which would otherwise wipe a freshly-stored
 * seed. The read is unauthenticated, so this works during login before any
 * session exists.
 */
async function _verifyPortabilityEnvelope(
  portability: PortabilitySecrets,
  seedAddress: string,
): Promise<
  | { preserved: `0x${string}`; identitySeed: string }
  | { foreign: { preserved: string; identitySeed: string; onChainOwner: string | null } }
  | null
  | "unavailable"
> {
  try {
    const { readPortabilityEnvelope } = await import("./recovery-portability.js");
    const read = await readPortabilityEnvelope({ portability });
    if (read.status === "absent") return null;
    if (read.status !== "found") {
      // Either bytes were there and we could not use them (`unusable`), or nobody
      // could tell us whether they were there at all (`unreadable`). This login
      // proceeds WITHOUT the override, but the answer is not "never recovered"
      // and must never be cached as one.
      console.warn(`[auth] portability envelope ${read.status} — treating as unknown:`, read.reason);
      return "unavailable";
    }
    const opened = read.value;

    // Trust backstop: the override is applied ONLY if the deployed Kernel at the
    // claimed address currently has THIS PRF-EOA as its ECDSA sudo owner. An
    // ANSWERED foreign owner is proof of orphaning and is returned as such so
    // the login can refuse honestly (#255). Silence (null read) stays
    // "unavailable", not "absent": an RPC blip on the owner read must neither
    // poison the returning-device cache nor condemn the credential.
    // STRICT read (#746 step 3): "nobody answered" stays unavailable, while "no
    // owner" (an undeployed Kernel, which most organisers' are) and "someone else"
    // both mean this passkey does not own the account. That is an ADDED passkey -
    // or one recovered away from - and only the server can say which, so the seed
    // is kept for the verdict rather than dropped.
    const { readKernelSignerFor } = await import("./kernel-account.js");
    const owner = await readKernelSignerFor(opened.preservedKernelAddress, seedAddress);
    if (owner === "error") {
      console.warn("[auth] portability envelope owner check unanswered — ignoring for this login");
      return "unavailable";
    }
    if (owner === null || owner.toLowerCase() !== seedAddress.toLowerCase()) {
      return {
        foreign: {
          preserved: opened.preservedKernelAddress,
          identitySeed: opened.identitySeed,
          onChainOwner: owner,
        },
      };
    }
    return {
      preserved: opened.preservedKernelAddress as `0x${string}`,
      identitySeed: opened.identitySeed,
    };
  } catch (e) {
    console.warn("[auth] portability envelope check failed (non-fatal):", e);
    return "unavailable";
  }
}

/**
 * Best-effort sync of the cross-device portability envelope for the CURRENT
 * recovered passkey account. Fire-and-forget from `ensureSession` (needs a
 * session for the authenticated SOC stamp): the first authenticated action after
 * a recovery persists the envelope so the account becomes portable to future
 * devices. No-op for non-recovered accounts (no local binding).
 *
 * The decide-and-write lives in `recovery-portability.ts`
 * (`backfillPortabilityEnvelope`) — it skips when the stored envelope already
 * carries these exact secrets, so this settles after one write per account
 * instead of re-uploading on every session mint (#153). The secret-gathering
 * preamble is `gatherBackfillArgs` (#260) — the SAME one finalizeRecovery
 * uses, so the two callers can never drift on fields; this caller's posture is
 * best-effort, so any `unavailable` is its silent no-op.
 */
/**
 * A just-created account's passkey record (#746) waits here until a session exists:
 * the SOC relay needs one, and a new account has none until its first action. Kept
 * in localStorage so a reload in between does not lose it; one slot, keyed by the
 * account, is enough because only creation sets it.
 */
// By stack (5b3): a Kernel build's unwritten record names a Kernel account, and a Safe build would
// write it in its own format - pinning the passkey to the wrong account.
const PENDING_PASSKEY_RECORD_KEY = stackKey("woco:passkey-record-pending");

function _setPendingPasskeyRecord(pending: { credentialId: string; parent: string }): void {
  try {
    globalThis.localStorage?.setItem(PENDING_PASSKEY_RECORD_KEY, JSON.stringify(pending));
  } catch {
    /* without storage the record waits for nothing - the guard just stays inactive */
  }
}

/** The pending slot's raw text; null when there is none or storage is unavailable. */
function _pendingPasskeyRecordRaw(): string | null {
  try {
    return globalThis.localStorage?.getItem(PENDING_PASSKEY_RECORD_KEY) ?? null;
  } catch {
    return null;
  }
}

async function _maybeWritePasskeyRecord(): Promise<void> {
  try {
    const raw = _pendingPasskeyRecordRaw();
    if (!raw) return;
    const { ensurePasskeyRecord, parsePendingPasskeyRecord } = await import("./passkey-record.js");
    const pending = parsePendingPasskeyRecord(raw);
    if (!pending) {
      globalThis.localStorage?.removeItem(PENDING_PASSKEY_RECORD_KEY);
      return;
    }
    if (_kind !== "passkey" || _parent?.toLowerCase() !== pending.parent.toLowerCase()) return;
    // Never mint a session for this: a write that waits costs nothing, a prompt does.
    if (!_sessionAddress) return;
    const outcome = await ensurePasskeyRecord({ credentialId: pending.credentialId, parent: pending.parent });
    if (outcome === "unavailable") return; // the next session retries
    if (outcome === "conflict") {
      console.error("[auth] this passkey already has a record naming another account - left unchanged");
    }
    globalThis.localStorage?.removeItem(PENDING_PASSKEY_RECORD_KEY);
  } catch (e) {
    console.warn("[auth] passkey record write failed (non-fatal, retried next session):", e);
  }
}

async function _maybeBackfillPortabilityEnvelope(): Promise<boolean> {
  try {
    if (_kind !== "passkey") return false;
    const { gatherBackfillArgs } = await import("./recovery-finalize.js");
    const gathered = await gatherBackfillArgs(_backfillGatherDeps());
    if (gathered.status !== "ready") {
      // "no recovery binding" is the everyday non-recovered account — silence is
      // right there. A FAULT staying silent is how #245 hid; keep it visible.
      if (!gathered.reason.startsWith("no recovery binding")) {
        console.warn(`[auth] portability back-fill not attempted: ${gathered.reason}`);
      }
      return false;
    }

    // Captured before the await: the back-fill runs in the background, and the
    // user may have signed out or switched by the time it answers.
    const eoa = _seedAddress;
    const parent = _parent;
    const { backfillPortabilityEnvelope } = await import("./recovery-portability.js");
    const outcome = await backfillPortabilityEnvelope(gathered.args);
    if (outcome.action === "refused") {
      console.error(`[auth] portability envelope back-fill REFUSED: ${outcome.reason}`);
      if (eoa && parent) await _healRefusedBackfill(eoa, parent);
      return false;
    }
    console.log(`[auth] portability envelope back-fill: ${outcome.action} (${outcome.reason})`);
    // "deferred" = the read could not answer: not written yet.
    return outcome.action === "wrote" || outcome.action === "skipped";
  } catch (e) {
    console.warn("[auth] portability envelope back-fill failed (non-fatal):", e);
    return false;
  }
}

/**
 * A refused back-fill means this device's seed disagrees with the account's own
 * envelope. The envelope wins: it was written with the escrow-restored seed at
 * recovery and the back-fill never overwrites it, while the device's copy can only
 * have been derived on the wrong Kernel (#245). Logging alone would leave the
 * device signing every write with the wrong seed, because with a binding AND a
 * stored seed the next login skips the envelope entirely.
 *
 * So, as the #245 re-probe heal does: drop the seed stored under this credential,
 * and sign out with an explanation if the user is still in that account. The next
 * login finds binding + no seed, reads the envelope, checks its Kernel's owner on
 * chain, and restores the right seed.
 */
async function _healRefusedBackfill(eoa: string, parent: string): Promise<void> {
  await _clearSeedEverywhere(eoa);
  const stillIn =
    _kind === "passkey" &&
    _seedAddress?.toLowerCase() === eoa.toLowerCase() &&
    _parent?.toLowerCase() === parent.toLowerCase();
  if (!stillIn) return;
  try {
    globalThis.sessionStorage?.setItem(
      AUTH_NOTICE_KEY,
      "This device had an out-of-date copy of your account keys. Sign in again to restore them.",
    );
  } catch {
    /* the notice is an explanation, never a step */
  }
  await logout({ force: true });
}

/** A seed known to be WRONG for this credential (a heal): every copy goes, the
 *  locked one included, and the unlocked one if it is this credential's. */
async function _clearSeedEverywhere(eoa: string): Promise<void> {
  if (_unlocked?.seedAddress === eoa.toLowerCase()) {
    _unlocked = null;
    if (_kind === "passkey") _identitySeedPresent = false;
  }
  if (_seedAddress?.toLowerCase() === eoa.toLowerCase()) {
    // What was decided about the keys being cleared goes with them (#186): no verdict,
    // ring or signer address outlives the seed it was worked out from.
    _keysVerdict = "pending";
    _chainLoad = null;
    _anchorMemo = null;
    _feedSignerAddressMemo = null;
  }
  if (_feedSignerCache?.seedAddress === eoa.toLowerCase()) _feedSignerCache = null;
  await clearIdentitySeed(eoa);
  await clearLockedSeed(eoa);
  // The account's later secrets go with the seed (#186): a passkey leaving the account
  // takes nothing it could open them with, and they are no use without it.
  await clearLockedChain(eoa);
  await clearChainWindow(eoa);
  await (await import("../keyring/pending-rotation.js")).clearPendingRotation(eoa);
  try {
    globalThis.localStorage?.removeItem(stackKey(`woco:keyring:enrolled:${eoa.toLowerCase()}`));
  } catch {
    /* nothing kept */
  }
}

/** The one accessor bundle both backfill preambles read through (#260). */
function _backfillGatherDeps(): import("./recovery-finalize.js").BackfillGatherDeps {
  return {
    getPasskeyPortability: () => _passkeyKeys,
    getSeedAddress: () => _seedAddress,
    recoveryKernelFor: _boundKernelAddress,
    // The back-fill runs with the PRF output in memory: the unlocked seed, or the
    // locked copy opened with it. Never the device-key copy (#746 fix 1).
    restoreIdentitySeed: async (seedAddress: string) => {
      const unlocked = _unlockedSeed();
      if (unlocked && _unlocked?.seedAddress === seedAddress.toLowerCase()) return unlocked;
      return _passkeyKeys && _parent ? openLockedSeed(seedAddress, _parent, _passkeyKeys.seedKek) : null;
    },
  };
}

/**
 * Ensure the ZeroDev Kernel is built and cached in memory. Triggers one PRF
 * ceremony (via _ensurePasskeyKey) on first use of a session, then builds the
 * Kernel from the raw PRF key. The Kernel address is deterministic (CREATE2),
 * so we assert it matches the stored parent — refusing to attach a divergent
 * smart account that would break the user's on-chain + auth identity.
 *
 * EXCEPTION — recovered accounts: the address is preserved while the owner was
 * rotated, so the counterfactual address legitimately diverges. A durable
 * binding (written at recovery, keyed to this PRF-EOA) tells us to rebuild AT
 * the preserved address via the override; the assertion below still holds (the
 * override == the stored parent), so a wrong passkey is still caught.
 */
async function _ensureKernel(opts: { silent?: boolean } = {}): Promise<void> {
  // No Kernel under Safe, whoever calls (Fable C7): refused at the leaf, before any prompt.
  if (ACCOUNT_STACK !== "kernel") throw new ShownError(NOT_YET_MESSAGE);
  // An added passkey is not the Kernel's owner: every userOp it signed would be
  // refused on chain. The screens gate these actions; this is the backstop, before
  // any prompt (#746 step 3).
  if ((await _boundKernelFor(_seedAddress ?? _getSeedAddress()))?.role === "device") {
    throw new MainPasskeyRequiredError();
  }
  // A silent build must never START a ceremony, as `_ensureIdentitySeed` (checked after
  // the await above, which a closing window can outlast).
  _expireUnlockIfDue();
  if (opts.silent && !(_passkeyPrivateKey && _passkeyKeys && _seedAddress)) throw new HolderKeyLockedError();
  await _ensurePasskeyKey();
  // A Kernel built at sign-in assumed the ECDSA root; the first signature reads the
  // account's root and opens it with the validator it really has (co-owners, #746).
  if (_kernel?.rootChecked) return;
  if (!_passkeyPrivateKey) throw new Error("Passkey key unavailable — cannot build Kernel");
  const gen = _lockGen;
  const { buildKernelFromPrivateKey, readKernelRoot } = await import("./kernel-account.js");
  const override = await _boundKernelAddress(_seedAddress);
  const at = override ?? _kernel?.address ?? _parent?.toLowerCase();
  const root = at ? await readKernelRoot(at) : "none";
  if (root === "error") throw new Error("Couldn't reach the network to prepare your account - try again.");
  const kernel = await buildKernelFromPrivateKey(_passkeyPrivateKey, {
    ...(override || root === "weighted" ? { address: override ?? at } : {}),
    root: root === "weighted" ? "weighted" : "ecdsa",
  });
  if (_parent && kernel.address !== _parent.toLowerCase()) {
    throw new Error(
      "Kernel address mismatch on restore — refusing to attach a divergent smart account.",
    );
  }
  // The keys were locked (or the account signed out) while this build waited on the
  // network: the Kernel carries the owner key, so it must not outlive the relock.
  if (gen !== _lockGen) throw new Error("Your account keys were locked while it was being prepared - try again.");
  _kernel = kernel;
}

/**
 * Build + cache the ZeroDev Kernel for a web3auth login. The raw Web3Auth key is
 * already in memory (no biometric/prompt, unlike passkey's PRF ceremony), so this
 * is a pure build. The Kernel address is deterministic from that key; assert it
 * matches the stored parent so a key change (or a stale parent) can never silently
 * attach a divergent smart account.
 *
 * RECOVERED accounts: if this web3auth key is the rotated owner of a recovered
 * account, its Kernel address was PRESERVED (≠ this key's counterfactual) — honour
 * the durable binding (mirrors _ensureKernel) so we rebuild at the real account
 * instead of a fresh counterfactual one. Without the override a recovered web3auth
 * account would throw "address mismatch" on the first reload after the ceremony.
 */
async function _ensureKernelForWeb3Auth(): Promise<void> {
  if (ACCOUNT_STACK !== "kernel") throw new ShownError(NOT_YET_MESSAGE);
  if (_kernel) return;
  if (!_web3authPrivateKey) throw _web3authKeyMissing();
  const { buildKernelFromPrivateKey } = await import("./kernel-account.js");
  const override = await _recoveryKernelFor(_getSeedAddress());
  const kernel = await buildKernelFromPrivateKey(
    _web3authPrivateKey,
    override ? { address: override } : undefined,
  );
  if (_parent && kernel.address !== _parent.toLowerCase()) {
    throw new Error(
      "Kernel address mismatch (web3auth) — refusing to attach a divergent smart account.",
    );
  }
  _kernel = kernel;
}

/** Build the Kernel for whichever Kernel-backed kind is active (passkey/web3auth). */
async function _ensureKernelForKind(opts: { silent?: boolean } = {}): Promise<void> {
  if (_kind === "passkey") return _ensureKernel(opts);
  if (_kind === "web3auth") return _ensureKernelForWeb3Auth();
  throw new Error("No Kernel available for auth kind: " + _kind);
}

/**
 * After a transient web3auth restore (`unavailable`), keep re-attempting the SDK
 * init off the critical path until the raw key comes back — in dev the second
 * attempt succeeds once the dep-optimizer settles; in prod a network blip clears.
 * Never clears the session: an `expired` result here just stops the retries and
 * leaves the cached WoCo session in place until a key-requiring action forces a
 * re-login. Backs off 2s → 4s → 8s → 16s (capped), giving up after a few tries.
 */
function _retryWeb3AuthKeyInBackground(attempt = 0): void {
  if (_web3authPrivateKey || _kind !== "web3auth") {
    _web3authKeyRetrying = false;
    return;
  }
  _web3authKeyRetrying = true;
  setTimeout(async () => {
    if (_web3authPrivateKey || _kind !== "web3auth") {
      _web3authKeyRetrying = false;
      return;
    }
    try {
      const { restoreWeb3AuthSession } = await import("./web3auth-account.js");
      const { decideWeb3AuthKeyRetry } = await import("./web3auth-restore-guard.js");
      const r = await restoreWeb3AuthSession();
      // The same pairing check as boot (#183): the key that finally arrives must
      // belong to the identity already adopted, or the mismatch the boot check
      // refuses would be reintroduced here, asynchronously.
      const d = decideWeb3AuthKeyRetry({ restore: r, adoptedSeedAddr: _web3authSeedAddress });
      if (d.action === "adopt") {
        _web3authPrivateKey = d.privateKey as `0x${string}`;
        _web3authKeyRetrying = false;
        return;
      }
      if (d.action === "stop") {
        _web3authKeyRetrying = false;
        return; // genuinely logged out — leave cache as-is
      }
      if (d.action === "clear") {
        _web3authKeyRetrying = false;
        console.warn("[auth] live Web3Auth session is not the stored identity — clearing (#183)");
        await clearAllAuth();
        return;
      }
    } catch { /* keep trying */ }
    if (attempt < 4) _retryWeb3AuthKeyInBackground(attempt + 1);
    else _web3authKeyRetrying = false;
  }, Math.min(2000 * 2 ** attempt, 16000));
}

/**
 * The error for an action that needs the Web3Auth key while it is not in
 * memory. While the background retry may still bring it back, saying the
 * sign-in "has ended" would be false - and the advice (sign out) would throw
 * away a session about to work (#803).
 */
function _web3authKeyMissing(): Error {
  return new Error(_web3authKeyRetrying ? WEB3AUTH_KEY_LOADING_MESSAGE : WEB3AUTH_KEY_GONE_MESSAGE);
}

// ---------------------------------------------------------------------------
// Initialisation (call once on app mount)
// ---------------------------------------------------------------------------

async function init(): Promise<void> {
  if (_ready) return;
  if (typeof document !== "undefined") document.addEventListener("visibilitychange", _onVisibilityChange);

  try {
    // A Web3Auth redirect sign-in this tab started has come back (iPhone/iPad):
    // finished instead of any stored-session restore, never alongside one.
    const redirect = takePendingWeb3AuthRedirect();
    if (redirect) {
      void _finishWeb3AuthRedirect(redirect);
      return;
    }

    const kind = await getKV<AuthKind>(StorageKeys.AUTH_KIND);

    if (kind === "web3") {
      // A stored wallet session from before the flag flip must not outlive it.
      if (!FEATURES.walletLoginAllowed) {
        console.warn("[auth] stored wallet session not restored: walletLoginAllowed is off (#186)");
        await clearAllAuth();
        return;
      }
      // getConnectedAddress() can hang if window.ethereum is injected but broken
      // (e.g. MetaMask inpage.js present but extension unavailable) — cap at 3 s.
      let walletAddr = await Promise.race([
        getConnectedAddress(),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 3000)),
      ]);
      const storedParent = await getKV<string>(StorageKeys.PARENT_ADDRESS);

      // No injected wallet — try to silently restore a WalletConnect session.
      // EthereumProvider.init() can hang on network requests, so cap at 3 s.
      if (!walletAddr && typeof window !== "undefined" && !window.ethereum) {
        const { tryRestoreWalletConnectSession } = await import("../wallet/wc-provider.js");
        walletAddr = await Promise.race([
          tryRestoreWalletConnectSession(),
          new Promise<null>((resolve) => setTimeout(() => resolve(null), 3000)),
        ]);
      }

      if (walletAddr && storedParent && walletAddr === storedParent) {
        // Wallet connected and matches stored parent — full restore
        _kind = "web3";
        _parent = storedParent;
        await _restoreCachedAuth();
        _cleanupAccountListener = onAccountsChanged(handleAccountsChanged);
      } else if (walletAddr && storedParent && walletAddr !== storedParent) {
        // Wallet switched to a different account — clear stale session
        await clearAllAuth();
      } else if (!walletAddr && storedParent) {
        // Wallet not accessible: extension locked, uninstalled, or WC
        // pairing lapsed. The 30-day session key alone MUST NOT grant
        // authenticated access — a locked wallet = logged-out UX.
        // Leave encrypted session + identity seed in IndexedDB untouched so the
        // user gets back in with a single wallet unlock (no EIP-712 re-sign)
        // via loginWeb3(), which restores the cached auth if addresses match.
        _kind = "none";
        _parent = null;
        // Background retry: MetaMask can be slow to inject in a fresh tab
        // (e.g. after Stripe onboarding redirect). Try once more via
        // eth_accounts only — never prompts the user.
        setTimeout(async () => {
          if (_kind !== "none") return; // already reconnected elsewhere
          const addr = await getConnectedAddress();
          if (_kind !== "none") return; // signed in some other way while we waited
          if (addr && addr.toLowerCase() === storedParent.toLowerCase()) {
            _kind = "web3";
            _parent = storedParent;
            await _restoreCachedAuth();
            _cleanupAccountListener = onAccountsChanged(handleAccountsChanged);
          }
        }, 2000);
      } else {
        await clearAllAuth();
      }
    } else if (kind === "passkey") {
      const storedParent = await getKV<string>(StorageKeys.PARENT_ADDRESS);
      const storedSeedAddr = await getKV<string>(StorageKeys.SEED_ADDRESS);
      const hasCredential = await hasStoredPasskeyCredential();

      if (hasCredential && storedParent && storedSeedAddr && !(await _safeRestoreOk("passkey", storedParent, storedSeedAddr))) {
        await clearAllAuth();
      } else if (hasCredential && storedParent && storedSeedAddr) {
        // Connected state only — the Kernel (and raw PRF key) stay null until
        // first use; the biometric prompt is deferred to ensureSession /
        // ensureIdentitySeed. storedParent = Kernel address; storedSeedAddr =
        // PRF-EOA address (loaded BEFORE _restoreCachedAuth so seed restore uses
        // the right AAD and never deletes the seed on a Kernel-address mismatch).
        _kind = "passkey";
        _parent = storedParent;
        _seedAddress = storedSeedAddr;
        await _restoreCachedAuth();
        // A record write that failed earlier retries on load, not only at the next
        // session mint (up to 30 days away). Needs the restored session; no prompt.
        void _maybeWritePasskeyRecord();
        // No blocking read at restore; the background check looks once per load (Safe only).
        _safeCheckSoon();
      } else {
        // Missing SEED_ADDRESS = a pre-Kernel-upgrade session (parent was the
        // PRF-EOA, not the Kernel). Force a clean re-login so the parent becomes
        // the Kernel address rather than silently mixing identity layers.
        await clearAllAuth();
      }
    } else if (kind === "web3auth") {
      const { restoreWeb3AuthSession } = await import("./web3auth-account.js");
      const { decideWeb3AuthRestore } = await import("./web3auth-restore-guard.js");
      const restore = await restoreWeb3AuthSession();
      const storedParent = await getKV<string>(StorageKeys.PARENT_ADDRESS);
      const storedSeedAddr = await getKV<string>(StorageKeys.SEED_ADDRESS);
      // The live session's key is paired with the STORED identity only when the
      // SDK's address is the EOA that identity names (#183). A half-completed
      // sign-out on a shared device leaves A's PARENT/SEED_ADDRESS behind; B's
      // session must not be adopted as A — the eager feed-signer step below
      // would otherwise derive A's signer from B's key and persist it under A.
      const decision = decideWeb3AuthRestore({ restore, storedParent, storedSeedAddr });

      if (
        (decision.action === "adopt" || decision.action === "adopt-without-key") &&
        !(await _safeRestoreOk("email", storedParent, storedSeedAddr))
      ) {
        await clearAllAuth();
      } else if (decision.action === "adopt") {
        // Connected state only — the Kernel is rebuilt lazily on first use
        // (deferred-signing), so no eth_call here. storedParent = Kernel address;
        // storedSeedAddr = Web3Auth EOA (loaded BEFORE _restoreCachedAuth so object
        // restore uses the EOA AAD, never the Kernel address — invariant #1).
        _kind = "web3auth";
        _parent = storedParent!;
        _web3authPrivateKey = decision.privateKey as `0x${string}`;
        _web3authSeedAddress = storedSeedAddr!;
        await _restoreCachedAuth();
        // Re-establish the feed signer on cold-restore too (silent). A refresh
        // keeps the blob, but a device that only ever restored (never logged in on
        // this tab) still needs its signer resolvable for passive profile reads.
        await _establishFeedSignerEagerly();
        // A device that only ever restores never passes the sign-in sheet, so it would
        // have no reference for the key-change guard (#1051) until its next explicit
        // sign-in. The restore check above has already paired this key with this identity.
        _recordEmailIdentityIfAbsent(storedSeedAddr!, storedParent!);
        _safeCheckSoon();
      } else if (decision.action === "adopt-without-key") {
        // Web3Auth SDK couldn't init (dev dep-optimizer 504, or a network blip) —
        // a transient failure, NOT a logout. The WoCo session (session key,
        // delegation, identity seed, feed signer) is fully persisted and independent of
        // the live provider, so stay logged in and reconnect the raw key in the
        // background instead of nuking a valid session on every refresh. Actions
        // that genuinely need the key (Kernel build, session renewal) lazily
        // restore it — or prompt — if the retry hasn't landed yet. Mirrors the
        // web3 "wallet not accessible" background-reconnect above. The retry
        // re-applies the pairing check before adopting the key.
        _kind = "web3auth";
        _parent = storedParent!;
        _web3authSeedAddress = storedSeedAddr!;
        await _restoreCachedAuth();
        await _establishFeedSignerEagerly().catch(() => {}); // best-effort w/o key
        _retryWeb3AuthKeyInBackground();
        _safeCheckSoon();
      } else {
        // "expired" (SDK init OK, session genuinely gone), "no-identity" (a
        // pre-Kernel-upgrade session — parent was the raw EOA, not the Kernel),
        // or "identity-mismatch" (a different person's session). Force a clean
        // re-login rather than silently mixing identity layers or people
        // (mirrors the passkey pre-Kernel guard and the coinbase address check).
        if (decision.reason === "identity-mismatch") {
          console.warn("[auth] stored web3auth identity does not match the live Web3Auth session — clearing (#183)");
        }
        await clearAllAuth();
      }
    } else if (kind === "coinbase") {
      // #173: a persisted CSW session from before the flag flip must not
      // outlive it — restore refuses and clears, same as an expired session.
      if (!FEATURES.coinbaseLoginAllowed) {
        console.warn("[auth] stored coinbase session not restored: coinbaseLoginAllowed is off (#173)");
        await clearAllAuth();
        return;
      }
      const storedParent = await getKV<string>(StorageKeys.PARENT_ADDRESS);
      const { restoreCoinbaseSession } = await import("./coinbase-account.js");
      const session = await restoreCoinbaseSession();
      if (session && storedParent && session.address === storedParent) {
        _kind = "coinbase";
        _parent = storedParent;
        await _restoreCachedAuth();
      } else {
        await clearAllAuth();
      }
    }
  } catch (e) {
    console.error("[auth] init failed:", e);
  } finally {
    _ready = true;
  }
}

// ---------------------------------------------------------------------------
// Kernel-address login cache — the RETURNING-device fast path
//
// A Kernel-backed login's parent address is a pure function of the owner EOA
// (CREATE2), yet every explicit login used to rebuild the Kernel (viem+zerodev
// chunk + ZeroDev RPC) just to re-learn it — and passkey logins additionally
// probed Swarm for a portability envelope that, for a never-recovered account,
// does not exist (a missing-chunk probe is a full network search — seconds).
// Both results are stable per EOA, so they are cached durably (localStorage,
// survives logout — same class as RECOVERED_KERNEL_BINDING):
//
//  - the entry is written ONLY when no recovery binding existed at login and
//    (passkey) the envelope probe definitively found nothing;
//  - a recovery can never make a cached entry stale: it always mints a FRESH
//    credential (new EOA), and an existing EOA that becomes a recovered
//    account's new owner gets a durable binding, which is checked BEFORE this
//    cache and takes precedence;
//  - safety net: the cache only short-circuits login. `_ensureKernel*` still
//    asserts the rebuilt Kernel address against the parent on first on-chain
//    use, and the server authorizes sessions by owner-of-Kernel — a corrupt
//    entry fails loudly, it cannot attach a divergent identity.
//
// Residual risk (accepted): a recovered account's FIRST login on a new device
// that cannot read the envelope lands in the wrong counterfactual account for
// that login, and re-running recovery on the device heals it (it writes the
// binding, which wins over this cache).
//
// NARROWED, NOT CLOSED (#138 — kept open deliberately). The old note scoped the
// risk to "a total gateway+server outage" and leaned on navigator.onLine, but the
// read stack turned any completed-but-failed response — a 403 whitelist lag, a
// 5xx, a Cloudflare error page — into the same "absent" as an empty one, and
// navigator.onLine is true for every one of those. The probe now answers absent /
// unavailable separately all the way down (probeSoc → readContentFeedResult →
// readPortabilityEnvelope), which closes that whole class.
//
// What still gets here (adversarial review, 2026-08-04): the server can mint a 404
// from a NON-verdict — it maps bee's 500 "read chunk failed" to not-found, and its
// Etherna backstop returns null when Etherna is merely unreachable. A non-thorough
// gateway 404 is likewise trusted with no server fallback. Each of those becomes
// `absent` here and gets cached. The window went from "any failed HTTP response"
// to "a bee-level retrieval fault on a chunk that exists" — much smaller, still
// real. Closing it needs either an honest 404 from the server (#156) or a cache
// that never seeds off an absence at all.
// ---------------------------------------------------------------------------

const KERNEL_ADDR_CACHE_PREFIX = "woco:kaddr:";

function readCachedKernelAddress(kind: "passkey" | "web3auth", eoa: string): string | null {
  try {
    const v = globalThis.localStorage?.getItem(
      `${KERNEL_ADDR_CACHE_PREFIX}${kind}:${eoa.toLowerCase()}`,
    );
    return v && /^0x[0-9a-f]{40}$/.test(v) ? v : null;
  } catch {
    return null;
  }
}

function writeCachedKernelAddress(kind: "passkey" | "web3auth", eoa: string, kernelAddress: string): void {
  try {
    globalThis.localStorage?.setItem(
      `${KERNEL_ADDR_CACHE_PREFIX}${kind}:${eoa.toLowerCase()}`,
      kernelAddress.toLowerCase(),
    );
  } catch {
    /* cache is best-effort */
  }
}

/** Drop a cached entry: on a HEAL (#245 fix 4), and when the main passkey moved to
 *  another device (#746 step 4) — this cache is written from a definitive absence,
 *  so removing an entry is always safe and re-writing one from a background path
 *  never is. */
function clearCachedKernelAddress(kind: "passkey" | "web3auth", eoa: string): void {
  try {
    globalThis.localStorage?.removeItem(
      `${KERNEL_ADDR_CACHE_PREFIX}${kind}:${eoa.toLowerCase()}`,
    );
  } catch {
    /* cache is best-effort */
  }
}

// A RECOVERED account can never use the kaddr cache (its parent is the PRESERVED
// Kernel address, not this EOA's counterfactual), so every explicit login re-paid
// the on-chain owner read + the Kernel build. Both are skippable on a RETURNING
// device: once this device has passed the binding's on-chain ECDSA-owner guard,
// record binding-kernel per EOA. A later login whose binding still matches the
// marker fast-paths like a non-recovered login and RE-VERIFIES the owner in the
// background (_verifyRecoveredBindingInBackground) — a binding gone stale since
// (owner rotated away elsewhere) clears the marker + binding and logs out, so
// staleness is corrected within one session instead of trusted forever.
const KERNEL_BINDING_VERIFIED_PREFIX = "woco:kbindok:";

function readVerifiedBinding(kind: "passkey" | "web3auth", eoa: string): string | null {
  try {
    const v = globalThis.localStorage?.getItem(
      `${KERNEL_BINDING_VERIFIED_PREFIX}${kind}:${eoa.toLowerCase()}`,
    );
    return v && /^0x[0-9a-f]{40}$/.test(v) ? v : null;
  } catch {
    return null;
  }
}

function writeVerifiedBinding(kind: "passkey" | "web3auth", eoa: string, kernelAddress: string): void {
  try {
    globalThis.localStorage?.setItem(
      `${KERNEL_BINDING_VERIFIED_PREFIX}${kind}:${eoa.toLowerCase()}`,
      kernelAddress.toLowerCase(),
    );
  } catch {
    /* marker is best-effort */
  }
}

function clearVerifiedBinding(kind: "passkey" | "web3auth", eoa: string): void {
  try {
    globalThis.localStorage?.removeItem(
      `${KERNEL_BINDING_VERIFIED_PREFIX}${kind}:${eoa.toLowerCase()}`,
    );
  } catch {
    /* marker is best-effort */
  }
}

/** Off a co-owned account's list twice, ten seconds apart: a replica a few blocks
 *  behind a fresh add must not sign a just-linked passkey out (Fable sign-off SHOULD-3).
 *  `seenOnce`: the caller's own read already said so - only the second is made. */
async function _offListConfirmed(kernel: string, eoa: string, seenOnce = false): Promise<boolean> {
  const { readKernelSignerFor, NOT_ON_LIST } = await import("./kernel-account.js");
  if (!seenOnce && (await readKernelSignerFor(kernel, eoa)) !== NOT_ON_LIST) return false;
  await new Promise((r) => setTimeout(r, 10_000));
  return (await readKernelSignerFor(kernel, eoa)) === NOT_ON_LIST;
}

/** The never-recovered fast path makes no chain read: a FIRST passkey removed from
 *  another device would open the account here until its first server call. One
 *  background check ends it with the removed words instead (SHOULD-3). */
function _verifyCoOwnerInBackground(kernel: string, eoa: string): void {
  void (async () => {
    try {
      if (!(await _offListConfirmed(kernel, eoa))) return;
      const stillThisSession =
        _kind === "passkey" && _seedAddress?.toLowerCase() === eoa.toLowerCase() && _parent?.toLowerCase() === kernel.toLowerCase();
      if (stillThisSession) await onDeviceRemoved();
    } catch {
      /* transient - the next sign-in checks again, and the server refuses meanwhile */
    }
  })();
}

/** Off-critical-path twin of the login-time stale-binding guard: re-check the
 *  preserved Kernel's on-chain ECDSA owner after a recovered-account fast-path
 *  login. A confirmed mismatch means this credential was orphaned by a recovery
 *  elsewhere: drop the fast-path marker, explain through the one-shot notice,
 *  and log out. The BINDING deliberately survives — it routes the next login
 *  into the slow path's owner guard, which refuses honestly (#255) instead of
 *  minting a counterfactual account. (Deleting it here was also the last writer
 *  of the #233 landmine shape, "binding gone, seed still present".) RPC errors
 *  change nothing (the marker was only ever written after a full check). */
function _verifyRecoveredBindingInBackground(
  kind: "passkey" | "web3auth",
  kernel: `0x${string}`,
  eoa: string,
): void {
  void (async () => {
    try {
      const { readKernelSignerFor, NOT_ON_LIST } = await import("./kernel-account.js");
      const signer = await readKernelSignerFor(kernel, eoa);
      if (signer === NOT_ON_LIST) {
        // A co-owner taken off the list: confirmed twice, then the removed words (#746).
        if (await _offListConfirmed(kernel, eoa, true)) {
          const still = _kind === kind && _getSeedAddress()?.toLowerCase() === eoa.toLowerCase() && _parent?.toLowerCase() === kernel.toLowerCase();
          if (still) await onDeviceRemoved();
        }
        return;
      }
      const foreignOwner = provenOrphanOwner(signer === "error" ? null : signer, eoa);
      if (foreignOwner) {
        console.warn(
          "[auth] recovered-account binding went stale — on-chain owner is",
          foreignOwner, "not", eoa, "— signing out; binding kept for the honest refusal (#255)",
        );
        clearVerifiedBinding(kind, eoa);
        // Tear down only the session this probe was launched for (#285): this
        // is a background task racing the user, and after a sign-out or account
        // switch inside the RPC window the logout would hit a bystander session
        // and the notice would explain a refusal that never happened to it. The
        // marker clear above stays unconditional — it records a fact about the
        // CREDENTIAL, not the session. Mirrors reprobeEnvelope's gate.
        const stillThisSession =
          _kind === kind &&
          _getSeedAddress()?.toLowerCase() === eoa.toLowerCase() &&
          _parent?.toLowerCase() === kernel.toLowerCase();
        if (stillThisSession) {
          // A passkey here may also have made another device the main one (#746
          // step 4); the next sign-in asks the server which.
          postOrphanedCredentialNotice(kind, undefined, kind === "passkey" ? MOVED_OR_RECOVERED_MESSAGE : undefined);
          // force: the refusal already decided this session ends — a failed
          // provider logout must not keep the orphan signed in locally.
          await logout({ force: true });
        }
      }
    } catch {
      /* transient RPC failure — the next fast-path login re-checks */
    }
  })();
}

/** Sibling of the above for the NEVER-recovered fast path (#245 fix 4): a cached
 *  parent that the chain says is undeployed may be a phantom counterfactual this
 *  device was pinned to during the rotation → envelope-write race, so re-probe the
 *  portability envelope and heal if one is now there. Everything that makes this
 *  safe to run — the throttle, the cheap chain gate, what may be written — lives
 *  in `envelope-reprobe.ts`; this is scheduling only.
 *
 *  Deferred past the Kernel prebuild so the two don't contend for the first
 *  seconds after login, and past any plausible first user action, so the sign-out
 *  a heal performs lands on an idle screen rather than mid-flow. */
function _scheduleEnvelopeReprobe(cachedParent: string, eoa: string, portability: PortabilitySecrets): void {
  const stillSignedInAs = (e: string, parent: string): boolean =>
    _kind === "passkey" &&
    _seedAddress?.toLowerCase() === e.toLowerCase() &&
    _parent?.toLowerCase() === parent.toLowerCase();
  setTimeout(() => {
    void (async () => {
      try {
        // The 5s deferral can outlive the session (sign-out, account switch).
        // Bail before the imports so a departed session spends no network, no
        // ladder attempt, and never touches the PRF key after logout.
        if (!stillSignedInAs(eoa, cachedParent)) return;
        const { reprobeEnvelope } = await import("./envelope-reprobe.js");
        const { readKernelSignerFor } = await import("./kernel-account.js");
        const outcome = await reprobeEnvelope(
          { kind: "passkey", eoa, cachedParent, portability },
          {
            // A co-owned account reads as this key when it is on the list (#746).
            readKernelOwner: (kernel) => readKernelSignerFor(kernel, eoa),
            envelopeExists: async (key) => {
              const { portabilityEnvelopeExists } = await import("./recovery-portability.js");
              return portabilityEnvelopeExists({ portability: key });
            },
            readEnvelope: async (key) => {
              const { readPortabilityEnvelope } = await import("./recovery-portability.js");
              return readPortabilityEnvelope({ portability: key });
            },
            putRecoveryBinding: _putRecoveryBinding,
            clearIdentitySeed: _clearSeedEverywhere,
            writeOrphanTombstone,
            clearCachedKernelAddress,
            isStillSignedInAs: stillSignedInAs,
            // force: same rationale as the background binding probe — the
            // reprobe's sign-out is a security decision already taken.
            logout: () => logout({ force: true }),
            postNotice: (message) => {
              try {
                globalThis.sessionStorage?.setItem(AUTH_NOTICE_KEY, message);
              } catch {
                /* the notice is an explanation, never a step */
              }
            },
          },
        );
        if (outcome.status === "healed") {
          console.warn("[auth] portability envelope found on re-probe — bound to", outcome.preserved);
        } else if (outcome.status === "moved") {
          console.warn("[auth] this passkey is no longer the account's main one — next sign-in asks the server");
        } else if (outcome.status === "orphaned") {
          console.warn(
            "[auth] this credential no longer owns its cached account — on-chain owner is",
            outcome.owner,
            outcome.signedOut ? "— tombstoned + signed out (#283)" : "— tombstoned (#283)",
          );
        }
      } catch (e) {
        console.warn("[auth] envelope re-probe failed (non-fatal):", e);
      }
    })();
  }, 5_000);
}

/** After a fast-path login the Kernel is deliberately unbuilt, so the FIRST
 *  action that needs it (ensureSession's EIP-712 delegation, any on-chain op)
 *  used to pay the viem/zerodev chunk + build serially — login felt fast but
 *  the first click paid the bill. Prebuild once the login flow has yielded:
 *  same work, off the critical path, and no biometric (key already in memory). */
function _scheduleKernelPrebuild(): void {
  if (ACCOUNT_STACK !== "kernel") return;
  setTimeout(() => {
    _ensureKernelForKind().catch(() => {
      /* lazy build on first use remains the fallback */
    });
  }, 1500);
}

/** True if ANY Kernel-backed login has completed on this device — the signal
 *  that the next login will very likely take the fast path (no Kernel build),
 *  so the heavy viem/zerodev prefetch would be wasted bytes. */
function hasAnyCachedKernelAddress(): boolean {
  try {
    const ls = globalThis.localStorage;
    if (!ls) return false;
    for (let i = 0; i < ls.length; i++) {
      if (ls.key(i)?.startsWith(KERNEL_ADDR_CACHE_PREFIX)) return true;
    }
    return false;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Login — method-specific (connect/create only, NO EIP-712 popups)
// ---------------------------------------------------------------------------

async function loginWeb3(): Promise<boolean> {
  // Holds even if a path other than the (gated) login choices reaches this.
  if (!FEATURES.walletLoginAllowed) {
    console.warn("[auth] wallet login refused: walletLoginAllowed is off (#186)");
    return false;
  }
  if (_busy) return false;
  _busy = true;
  _loginStage = "waiting";

  try {
    const address = await connectWallet();
    if (!address) return false;
    _loginStage = "finalizing";

    await _clearStaleAuthForSwitch(address);

    await putKV(StorageKeys.AUTH_KIND, "web3" as AuthKind);
    await putKV(StorageKeys.PARENT_ADDRESS, address);
    _kind = "web3";
    _parent = address;

    // Restore any cached session/seed from a previous login with the same
    // parent. When unlocking MetaMask after init() skipped the session-only
    // path, this is the rehydration point — no EIP-712 re-prompt needed.
    await _restoreCachedAuth();

    // Listen for account changes
    _cleanupAccountListener?.();
    _cleanupAccountListener = onAccountsChanged(handleAccountsChanged);

    return true;
  } catch (e) {
    console.error("[auth] web3 login failed:", e);
    return false;
  } finally {
    _busy = false;
    _loginStage = null;
  }
}

/**
 * Open the Web3Auth PnP modal (email / social login), or start the one sign-in a
 * WoCo button named (`route`, web3auth-direct.ts). Extracts the raw key
 * client-side and keeps it in memory as the session signer, sourced from
 * Web3Auth's MPC reconstruction. Web3Auth's stored session enables silent
 * restore on page reload.
 */
async function loginWeb3Auth(route?: Web3AuthRoute): Promise<boolean> {
  return _runWeb3AuthSignIn("waiting", async (m) => {
    _cancelLogin = m.cancelWeb3AuthSignIn;
    return m.loginWithWeb3Auth({
      route,
      onStall: () => {
        _loginStage = "stalled";
      },
    });
  });
}

/**
 * A redirect sign-in (iPhone/iPad, web3auth-redirect.ts) coming back: the boot
 * runs it INSTEAD of the stored-session restore, so a rehydrated session is never
 * read as a sign-in. The key comes from the result in the URL; everything after
 * it is the pop-up sign-in's own path (`_runWeb3AuthSignIn`), not a copy. A
 * failure is posted for the login sheet, which opens on it.
 */
let _redirectSignIn = $state<"finishing" | null>(null);

async function _finishWeb3AuthRedirect(pending: PendingRedirect): Promise<void> {
  _redirectSignIn = "finishing";
  try {
    await _runWeb3AuthSignIn("finalizing", (m) => m.finishWeb3AuthRedirectSignIn(pending));
  } catch (e) {
    // An orphaned-credential refusal posted its own notice (#255); a cancel says nothing.
    if (isOrphanedCredentialError(e) || (isWeb3AuthSignInError(e) && e.cancelled)) return;
    // Posted whole - line, code and redacted details - so the sheet's banner can
    // offer "Show details" just as the email button does (signin-failure-notice.ts).
    postSignInFailure(globalThis.sessionStorage, signInFailureView(e));
  } finally {
    _redirectSignIn = null;
  }
}

/**
 * Every Web3Auth sign-in, whichever way its key arrived: `acquire` produces the
 * key (the pop-up, or a redirect's return), and this does the rest - the
 * upgraded-account refusal, the account lookup or build, storing the sign-in -
 * and turns an unexplained failure into the copyable code.
 */
async function _runWeb3AuthSignIn(
  firstStage: "waiting" | "finalizing",
  acquire: (m: typeof import("./web3auth-account.js")) => Promise<{ address: string; privateKey: `0x${string}` }>,
): Promise<boolean> {
  if (_busy) return false;
  _busy = true;
  _loginStage = firstStage;
  // Where this attempt is, for the code a failure shows (signin-failure.ts).
  const t0 = performance.now();
  let step: SignInStep = "sdk";
  let fast = false;

  try {
    const { address, privateKey } = await acquire(await import("./web3auth-account.js"));
    _cancelLogin = null;
    _loginStage = "finalizing";

    // Under Safe: the key's own account, read once on Base (5b3). No Kernel caches or tombstones.
    if (ACCOUNT_STACK === "safe") {
      await _runSafeEmailSignIn(address, privateKey, (s) => (step = s));
      return true;
    }

    step = "tombstone";
    // Upgraded to a passkey on this device (#746): the email key opens nothing now.
    const upgraded = readOrphanTombstone("web3auth", address);
    if (upgraded) throw await _refuseUpgradedEmailLogin(address, upgraded.kernel, upgraded.owner);

    // FAST PATH (returning device): Kernel address already resolved for this
    // EOA on a previous non-recovered login — skip the build (viem/zerodev
    // chunk + ZeroDev RPC); `_ensureKernelForWeb3Auth` rebuilds + asserts
    // lazily, exactly like the reload-restore path. Binding checked first so a
    // recovered account always resolves through its preserved address.
    step = "lookup";
    const fastOverride = await _recoveryKernelFor(address);
    if (!fastOverride) {
      const cachedKernel = readCachedKernelAddress("web3auth", address);
      if (cachedKernel) {
        fast = true;
        step = "switch";
        await _clearStaleAuthForSwitch(cachedKernel);
        step = "store";
        await putKV(StorageKeys.AUTH_KIND, "web3auth" as AuthKind);
        await putKV(StorageKeys.PARENT_ADDRESS, cachedKernel);
        await putKV(StorageKeys.SEED_ADDRESS, address);
        _kind = "web3auth";
        _parent = cachedKernel;
        _web3authPrivateKey = privateKey;
        _web3authSeedAddress = address;
        _kernel = null;
        _passkeyPrivateKey = null;
        _passkeyKeys = null;
        step = "restore";
        await _restoreCachedAuth();
        step = "feed";
        await _establishFeedSignerEagerly();
        _scheduleKernelPrebuild();
        // The cache makes no chain read: an account upgraded to a passkey from
        // another device is found here instead (#746).
        _verifyEmailKeyInBackground(cachedKernel, address);
        // A device that signed in before the guard (#1051) has no reference yet.
        _recordEmailIdentityIfAbsent(address, cachedKernel);
        _cleanupAccountListener?.();
        _cleanupAccountListener = null;
        return true;
      }
    }

    // A known person with a NEW key (#1051): refuse before any account is opened or
    // anything is written. Only here - the fast path above means this very key has
    // opened an account on this device - and never for a recovered account, whose key
    // moved on purpose (its binding is the authority). Who signed in must be readable:
    // without it a changed key would look like a first sign-in.
    step = "identity";
    const who = await _currentEmailIdentity();
    if (!fastOverride) {
      if (!who) throw new Error("could not read who signed in to Web3Auth");
      const known = readIdentityRecord(who.tag);
      if (keyChanged(known, address)) throw await _refuseChangedEmailKey(address, known!, who.identity);
    }

    // Kernelize: build the ZeroDev Kernel from the raw Web3Auth key. The Kernel
    // address (not the EOA) becomes the parent identity, so email users get the
    // gasless on-chain rail (the referral attestation) — `attester == parent` holds because
    // the Kernel is msg.sender. The seed stays on the raw EOA key (invariant #1).
    //
    // If this web3auth key is the rotated owner of a RECOVERED account, its Kernel
    // address was preserved (≠ this key's counterfactual) — honour the durable
    // binding (mirrors loginPasskey) so an explicit re-login lands on the real
    // account, not a fresh counterfactual one. (No portability-envelope path here:
    // that channel is PRF-sealed and passkey-only; a web3auth account re-opened on a
    // NEW device recovers by re-running the portal.)
    step = "kernel";
    const { buildKernelFromPrivateKey, readKernelEcdsaOwner, readKernelSignerFor, NOT_ON_LIST } = await import(
      "./kernel-account.js"
    );
    const override = fastOverride;
    if (override) {
      // Stale-binding guard (mirror loginPasskey): only trust the local binding
      // if the preserved Kernel still has THIS EOA as its on-chain ECDSA owner.
      // A different answered owner is proof this credential was orphaned by a
      // recovery elsewhere — fail honestly (#255) instead of clearing state and
      // falling through to a fresh counterfactual account. Binding and seed
      // stay (nothing signs in, so the #233 foreign-seed landmine has no
      // trigger, and the kept binding is what keeps that path unreachable).
      step = "owner";
      const foreignOwner = provenOrphanOwner(await readKernelEcdsaOwner(override), address);
      if (foreignOwner) {
        clearVerifiedBinding("web3auth", address);
        const refusal = refuseOrphanedCredential("web3auth", { boundKernel: override, onChainOwner: foreignOwner });
        // Drop the Web3Auth session or the message's advice is a lie: the SDK
        // silently re-adopts a rehydrated session without showing the picker,
        // so "sign in with the one you chose during recovery" could never reach
        // a different identity. Same reasoning as the owner-collision refusal
        // in recoverAndRekey. Best-effort — a failed logout must not replace
        // the honest message.
        try {
          const { logoutWeb3Auth } = await import("./web3auth-account.js");
          await logoutWeb3Auth();
        } catch (e2) {
          console.warn("[auth] could not clear the Web3Auth session after an orphaned-credential refusal:", e2);
        }
        throw refusal;
      }
    }
    step = "kernel";
    const kernel = await buildKernelFromPrivateKey(
      privateKey,
      override ? { address: override } : undefined,
    );
    step = "signer";
    // Upgraded to a passkey (#746): the email key is off the list, so every session it
    // signed would be refused - say so instead of entering an account that fails.
    if ((await readKernelSignerFor(kernel.address, address)) === NOT_ON_LIST) {
      throw await _refuseUpgradedEmailLogin(address, kernel.address, null);
    }

    step = "switch";
    await _clearStaleAuthForSwitch(kernel.address);

    step = "store";
    await putKV(StorageKeys.AUTH_KIND, "web3auth" as AuthKind);
    await putKV(StorageKeys.PARENT_ADDRESS, kernel.address);
    // Web3Auth EOA persisted as the seed address so the seed restores on reload with
    // the correct AAD (invariant #1) — mirrors passkey's SEED_ADDRESS handling.
    await putKV(StorageKeys.SEED_ADDRESS, address);
    _kind = "web3auth";
    _parent = kernel.address;
    _web3authPrivateKey = privateKey;
    _web3authSeedAddress = address;
    _kernel = kernel;
    _passkeyPrivateKey = null;
    _passkeyKeys = null;

    step = "restore";
    await _restoreCachedAuth();

    step = "feed";
    // Establish the client feed signer now (silent, deterministic) so profile +
    // other client feeds resolve immediately — logout wipes the on-device blob, so
    // without this a re-login would read the empty legacy feed until the next write.
    await _establishFeedSignerEagerly();

    // Seed the returning-device fast path (never for a recovered account — its
    // binding is the authority and is checked before the cache anyway).
    if (!override) {
      writeCachedKernelAddress("web3auth", address, kernel.address);
    }
    // This person's key and account, as of now (#1051) - a recovered account's too,
    // so its new key is the reference from here on.
    if (who) writeIdentityRecord(who.tag, { eoa: address, kernel: kernel.address, identity: who.identity });

    _cleanupAccountListener?.();
    _cleanupAccountListener = null;

    return true;
  } catch (e) {
    // The honest refusal must reach the caller as itself — the generic
    // "Sign-in failed - please try again" below is exactly the advice an
    // orphaned credential must not get. Web3Auth's own outcomes
    // (cancelled, a previous session still loading) carry copy for the person
    // too (#803).
    if (isOrphanedCredentialError(e) || isWeb3AuthSignInError(e)) throw e;
    // A Safe refusal carries its own words (threshold, not ours) - never a failure code.
    if ((e as Error | null)?.name === "SafeSignInRefusedError") throw e;
    // Anything else has no words for the person, so it gets a code they can
    // screenshot: where it failed and what kind of error, never what it said.
    const code = signInFailureCode(e, {
      step,
      elapsedMs: performance.now() - t0,
      fast,
      hidden: globalThis.document?.visibilityState === "hidden",
      offline: globalThis.navigator?.onLine === false,
    });
    console.error(`[auth] web3auth login failed (${code}):`, e);
    throw new SignInFailedError(code, e);
  } finally {
    _cancelLogin = null;
    _busy = false;
    _loginStage = null;
  }
}

/**
 * The sign-in sheet was closed mid-attempt. Only a Web3Auth sign-in has anything
 * to cancel (its pop-up wait); a passkey ceremony is the browser's own sheet and
 * settles by itself. Never clears `busy`: the attempt clears it when it settles.
 */
function cancelLogin(): void {
  _cancelLogin?.();
}

/**
 * Idle-prefetch the chunks a passkey login needs (ethers for PRF-key
 * derivation + session signing; viem/zerodev for a first-device Kernel build)
 * so the post-biometric path never stalls on a chunk download. Call from
 * PasskeyLogin mount — the modal being open is the intent signal. Chunks are
 * immutable-cached, so repeat opens cost nothing.
 */
let _passkeyPrefetch: Promise<void> | null = null;
function prefetchPasskeySdk(): Promise<void> {
  if (!_passkeyPrefetch) {
    // Returning devices (any cached Kernel address) take the fast path, which
    // needs only ethers — don't pull the viem/zerodev chunk for them. Nor under Safe,
    // which never builds a Kernel.
    const heavy = ACCOUNT_STACK !== "kernel" || hasAnyCachedKernelAddress()
      ? []
      : [
          import("viem"),
          import("viem/accounts"),
          import("viem/chains"),
          import("@zerodev/sdk"),
          import("@zerodev/ecdsa-validator"),
          import("@zerodev/sdk/constants"),
        ];
    _passkeyPrefetch = Promise.all([import("ethers"), ...heavy]).then(
      () => undefined,
      () => {
        _passkeyPrefetch = null; // failed fetch → allow retry on next call
      },
    );
  }
  return _passkeyPrefetch;
}

/**
 * Idle-prefetch the Web3Auth modal SDK (large) so "Continue with Email" spends
 * its click on `init()` + the modal, not on downloading the bundle.
 */
let _web3authPrefetch: Promise<void> | null = null;
/** Build the sign-in instance ahead of a tap on WoCo's email panel (web3auth-account.ts). */
function prewarmWeb3AuthSignIn(): void {
  void import("./web3auth-account.js").then(
    (m) => m.prewarmWeb3AuthSignIn(),
    () => {},
  );
}

function prefetchWeb3AuthSdk(): Promise<void> {
  if (!_web3authPrefetch) {
    _web3authPrefetch = import("@web3auth/modal").then(
      () => undefined,
      () => {
        _web3authPrefetch = null;
      },
    );
  }
  return _web3authPrefetch;
}

/**
 * Idle-prefetch the Coinbase SDK + signer modules so the actual login click
 * doesn't burn its user-gesture token on dynamic imports. Call from
 * CoinbaseLogin button mount / hover / focus — safe to call repeatedly.
 */
let _coinbasePrefetch: Promise<void> | null = null;
function prefetchCoinbaseSdk(): Promise<void> {
  if (!_coinbasePrefetch) {
    _coinbasePrefetch = Promise.all([
      import("./coinbase-account.js"),
      import("./signers/coinbase-signer.js"),
    ]).then(() => undefined);
  }
  return _coinbasePrefetch;
}

/**
 * Open the Coinbase Smart Wallet popup, claim the connected address as the
 * parent. ERC-6492/1271 signature shape is handled transparently at verify time.
 *
 * Two-step UX is intentional. CSW (`@coinbase/wallet-sdk` v4) spawns one
 * popup per RPC call: `eth_requestAccounts` for connect, `eth_signTypedData_v4`
 * for sign. The connect popup self-closes when the user approves, and the
 * SDK's `Communicator.disconnect()` runs in response to the `PopupUnload`
 * event — rejecting any in-flight sign listener with EIP-1193 4001. So we
 * MUST NOT call signTypedData inside the same click as connect. Caller
 * (CoinbaseLogin.svelte) drives the second click for the AuthorizeSession
 * sign explicitly via `ensureSession()`.
 */
async function loginCoinbase(): Promise<boolean> {
  // #173: the flag must hold even if some path other than the (already
  // gated) LoginModal button reaches this — CSW's 1271/6492 signatures are
  // not byte-reproducible, so the identity seed it would mint forks on an
  // ordinary logout→login.
  if (!FEATURES.coinbaseLoginAllowed) {
    console.warn("[auth] coinbase login refused: coinbaseLoginAllowed is off (#173)");
    return false;
  }
  if (_busy) return false;
  _busy = true;
  _loginStage = "waiting";

  try {
    await prefetchCoinbaseSdk();
    const { connectCoinbase } = await import("./coinbase-account.js");
    const { address } = await connectCoinbase();
    _loginStage = "finalizing";

    await _clearStaleAuthForSwitch(address);
    await putKV(StorageKeys.AUTH_KIND, "coinbase" as AuthKind);
    await putKV(StorageKeys.PARENT_ADDRESS, address);
    _kind = "coinbase";
    _parent = address;
    _passkeyPrivateKey = null;
    _passkeyKeys = null;

    await _restoreCachedAuth();

    _cleanupAccountListener?.();
    _cleanupAccountListener = null;

    return true;
  } catch (e) {
    console.error("[auth] coinbase login failed:", e);
    return false;
  } finally {
    _busy = false;
    _loginStage = null;
  }
}

/**
 * `mode` is the user's EXPLICIT intent, never inferred. "signin" runs a
 * discoverable get() and fails loudly if no assertion comes back; "create"
 * mints a new credential. They were previously one call that silently
 * escalated sign-in into create, so a cancelled prompt forked the account.
 */
async function loginPasskey(mode: "signin" | "create" = "signin"): Promise<boolean> {
  return (await loginPasskeyResult(mode)).ok;
}

/** Same flow, but surfaces WHY it failed so the UI can offer the right next step. */
/** One line for the login modal to explain a refusal (the #255 notice channel). */
function _postAuthNotice(message: string): void {
  try {
    globalThis.sessionStorage?.setItem(AUTH_NOTICE_KEY, message);
  } catch {
    /* the notice is an explanation, never a step */
  }
}

/**
 * The passkey-record check (#746) every passkey sign-in runs before it commits to
 * `parent`; refuses by throwing. From another device (a phone by QR code, or a
 * security key) only a confirmed record - or this device's own unwritten one for
 * the same passkey and account - lets the sign-in commit.
 */
async function _guardPasskeyRecord(account: PasskeyLogin, parent: string): Promise<void> {
  const { guardPasskeyRecord, parsePendingPasskeyRecord } = await import("./passkey-record.js");
  await guardPasskeyRecord(account.credentialId, parent, account.attachment, {
    pending: parsePendingPasskeyRecord(_pendingPasskeyRecordRaw()),
  });
}

/** Refusals the record check makes - each before the sign-in commits anything. */
const RECORD_REFUSALS: ReadonlySet<string> = new Set([
  "PasskeyFromAnotherDeviceError",
  "PasskeyRecordUnreadableError",
  "PasskeyRecordMismatchError",
  "PasskeyIsBackupError",
]);

/** Put back the pin a refused sign-in's ceremony overwrote. Best-effort: a stale pin
 *  costs a wrong passkey sheet at the next unlock, never a wrong account. */
async function _restoreReplacedPin(pin: PasskeyLogin["replacedPin"]): Promise<void> {
  try {
    if (pin) await putKV(StorageKeys.PASSKEY_CREDENTIAL, pin);
    else await delKV(StorageKeys.PASSKEY_CREDENTIAL);
  } catch (e) {
    console.warn("[auth] could not restore this device's passkey after a refused sign-in:", e);
  }
}

/** Forget an added passkey on this device: its binding and every copy of the seed
 *  it held. Its locked copy would otherwise reopen for an account it left. */
async function _forgetAddedPasskey(seedAddress: string): Promise<void> {
  await _clearDeviceBinding(seedAddress);
  await _clearSeedEverywhere(seedAddress);
}

/**
 * Sign in with an ADDED passkey (#746 step 3): a device of account `parent`, granted
 * by its owner, never its owner. The seed comes from this device's locked copy, or
 * from the envelope the adding device wrote for this passkey.
 *
 * The SERVER decides, before anything is committed here: a session is signed but
 * not stored, and one `whoami` answers whether the grant is live. Accepted ->
 * commit as a device (or as the owner, if the passkey was made the main one);
 * removed or unknown -> refuse with storage untouched, beyond forgetting what this
 * device held for an added passkey. No answer -> commit; the first action says.
 */
async function _loginAddedPasskey(
  account: PasskeyLogin,
  start: { parent: string; seed: string | null; onChainOwner?: string | null; fromBinding?: boolean },
): Promise<void> {
  const seedAddr = account.address;
  const parent = start.parent.toLowerCase();
  let seed = start.seed ?? (await openLockedSeed(seedAddr, parent, account.keys.seedKek));
  if (!seed) {
    const { readPortabilityEnvelope } = await import("./recovery-portability.js");
    const read = await readPortabilityEnvelope({ portability: account.keys });
    if (read.status === "found" && read.value.preservedKernelAddress.toLowerCase() === parent) {
      seed = read.value.identitySeed;
    } else {
      // An envelope naming another account makes the binding a stale cache: drop
      // it, and the next attempt follows the envelope.
      if (read.status === "found") await _clearDeviceBinding(seedAddr);
      throw new Error(read.status === "absent" ? NOT_SET_UP_MESSAGE : KEYS_UNREACHABLE_MESSAGE);
    }
  }

  await _guardPasskeyRecord(account, parent);

  const minted = await requestSessionDelegation(
    parent,
    createLocalSigner(account.privateKey, async () => true),
    seedAddr,
    { persist: false },
  );
  const { deviceVerdict } = await import("./device-verdict.js");
  const verdict = await deviceVerdict({
    delegation: minted.delegation,
    sessionPrivateKey: minted.sessionPrivateKey,
    base: apiBase,
  });
  const added = account.handleKind === "added" || start.fromBinding === true;
  if (verdict === "removed") {
    await _forgetAddedPasskey(seedAddr);
    _postAuthNotice(DEVICE_REMOVED_MESSAGE);
    throw new DeviceRemovedError();
  }
  // On the account's co-owner list = one of its passkeys like any other, whatever
  // the server's cache says this minute (#746, Fable consult 9: role from the chain).
  const { readKernelSignerFor } = await import("./kernel-account.js");
  const onList = (await readKernelSignerFor(parent, seedAddr)) === seedAddr.toLowerCase();
  // The server's owner cache can trail a rotation by minutes (Fable sign-off SHOULD-3):
  // "owner" while this device's own fresh chain read names another key is no verdict.
  if (verdict === "owner" && start.onChainOwner && start.onChainOwner.toLowerCase() !== seedAddr.toLowerCase()) {
    throw new Error(VERDICT_UNREACHABLE_MESSAGE);
  }
  // Neither refusal below forgets anything: the server says SESSION_INVALID for more
  // than "no grant" (an owner read it could not make, a store it could not read), so
  // a refusal leaves this device as it found it; only `removed` is certain.
  if (verdict === "invalid" && (added || !start.onChainOwner)) throw new Error(NOT_LINKED_MESSAGE);
  if ((verdict === "invalid" || verdict === "unreachable") && !added && start.onChainOwner) {
    // Not an added passkey, its own envelope names this account, and the chain names
    // another owner. Two histories end here: recovered away (#255), or the account's
    // old main passkey after another device became the main one, before its new
    // grant landed (#746 step 4). Both carry an envelope, so nothing here tells them
    // apart: the words fit both, and it stays a refusal either way. An unanswered
    // server is no verdict at all, and forgets nothing.
    if (verdict === "unreachable") throw new Error(VERDICT_UNREACHABLE_MESSAGE);
    clearVerifiedBinding("passkey", seedAddr);
    throw refuseOrphanedCredential(
      "passkey",
      { boundKernel: parent, onChainOwner: start.onChainOwner },
      undefined,
      MOVED_OR_RECOVERED_MESSAGE,
    );
  }

  // Another passkey of the SAME account may have signed in here before, so the
  // parent-keyed session slot can hold its delegation: a new credential means a new
  // session, whatever the parent (as `_restoreAuthAfterRotation` puts it).
  await clearSession();
  await _clearStaleAuthForSwitch(parent);
  await putKV(StorageKeys.AUTH_KIND, "passkey" as AuthKind);
  await putKV(StorageKeys.PARENT_ADDRESS, parent);
  await putKV(StorageKeys.SEED_ADDRESS, seedAddr);
  _kind = "passkey";
  _parent = parent;
  _passkeyPrivateKey = account.privateKey;
  _passkeyKeys = account.keys;
  _seedAddress = seedAddr;
  _kernel = null;
  await storeLockedSeed(seedAddr, parent, seed, account.keys.seedKek);
  if (verdict === "owner" || onList) {
    // A co-owner, or made the main one since it was added: the account's own passkey now.
    await _putRecoveryBinding(seedAddr, parent);
    await _clearDeviceBinding(seedAddr);
  } else {
    await _putDeviceBinding(seedAddr, parent);
    // Recovered wins in `_boundKernelFor`: a main passkey that handed the account to
    // another device must not keep reading as the owner here (#746 step 4).
    await _clearRecoveryBinding(seedAddr);
  }
  if (verdict !== "unreachable") {
    await storeSession(parent, minted.sessionPrivateKey, minted.sessionAddress, minted.delegation);
  }
  _setUnlockedSeed(seedAddr, parent, seed);
  await _restoreCachedAuth();
  _cleanupAccountListener?.();
  _cleanupAccountListener = null;
}

// ---------------------------------------------------------------------------
// More than one passkey (#746 step 3): add one on this device, remove one
// ---------------------------------------------------------------------------

function _grantRefusalMessage(res: { code?: string; error?: string; status?: number }): string {
  if (res.code === "cap-reached") return `This account already has ${MAX_DEVICE_GRANTS} added passkeys. Remove one first.`;
  if (res.code === "store-unavailable") return "Passkeys can't be changed right now - try again later.";
  if (res.code === "not-owner" || res.code === "not-allowed") return new MainPasskeyRequiredError().message;
  if (res.status === 429) return "Too many changes just now - try again in a minute.";
  if (res.code === "ticket_required") return unlocksWhen("Linking another device");
  if (res.code === "chain_unavailable") return "Couldn't reach your account just now - try again.";
  return res.error ?? "Couldn't save that - try again.";
}

/** A linked device whose key is now on the account's co-owner list is one of its
 *  passkeys like any other: it becomes an owner here (#746). The chain decides; a
 *  read that fails changes nothing. */
async function _upgradeIfCoOwner(seedAddr: string, parent: string): Promise<void> {
  try {
    const { readKernelSignerFor } = await import("./kernel-account.js");
    if ((await readKernelSignerFor(parent, seedAddr)) === seedAddr.toLowerCase()) {
      await _becomeOwner(seedAddr.toLowerCase(), parent.toLowerCase());
    }
  } catch (e) {
    console.warn("[auth] co-owner check skipped:", e);
  }
}

/** What the lazily loaded co-owner flows (`co-owner-flows.ts`) borrow from this store. */
function _coOwnerHost(): import("./co-owner-flows.js").CoOwnerHost {
  return {
    ensureKernel: _ensureKernel,
    kernel: () => _kernel,
    self: () => _seedAddress?.toLowerCase() ?? null,
    parent: () => _parent?.toLowerCase() ?? null,
    dropKernel: () => {
      _kernel = null;
    },
    lockedMessage: _seedLockedMessage,
  };
}

/**
 * A new passkey on the list, then its device record - or off the list again (#746). `sent` false: it was listed
 * already, no op went, and the ring planned for it is not the account's - never adopt it then.
 *
 * Under Safe (5b4b-2 PR 3) the record goes FIRST and the op after (`safe-co-owner-flows.ts`), and `listedAt` is the
 * block the key is known listed at - what a link's answer carries. Kernel: unchanged, no `listedAt`. `record` is
 * given the block the add was planned on under Safe (`_grantDevice`'s `plannedAt`), nothing on the Kernel.
 */
async function _addCoOwnerWithRecord(
  key: string,
  record: (plannedAt?: number, secsLeft?: () => number) => Promise<DeviceGrantMessage>,
  ring?: { prev: string | null; next: string },
): Promise<{ value: DeviceGrantMessage; sent: boolean; added?: boolean; listedAt?: number }> {
  if (ACCOUNT_STACK !== "safe") return (await import("./co-owner-flows.js")).addCoOwnerWithRecord(_coOwnerHost(), key, record, ring);
  const parent = _parent?.toLowerCase();
  if (!parent) throw new Error(_seedLockedMessage());
  let written: DeviceGrantMessage | null = null;
  return (await import("./safe-co-owner-flows.js")).addCoOwnerWithRecord(
    await _safeCoOwnerHost(),
    key,
    async (plannedAt, secsLeft) => (written = await record(plannedAt, secsLeft)),
    ring,
    // An op that certainly died: the record it was made for goes, bound to itself so a newer one never does.
    async () => {
      if (written) await _revokeRecordOnce(parent, key, { grantNonce: written.nonce });
    },
  );
}

/** One signed, bound revoke of `grantee`'s device record; a refusal that means done is done. Throws otherwise. */
async function _revokeRecordOnce(parent: string, grantee: string, bind: { grantNonce: string | null }): Promise<void> {
  const signed = await _signRecordRemoval(parent, grantee);
  const { revokeDeviceGrant } = await import("../api/device-grants.js");
  const res = await revokeDeviceGrant(signed.revoke, signed.revokeSig, bind);
  if (!res.ok && !_recordRemovalDone(res)) throw new Error(_grantRefusalMessage(res));
}

/** The account's key ring for a co-owner change made from this device (`account-keys.ts`). */
async function _ringForChange(add: import("@woco/shared/keyring/ring").KeyRingMember[], opts: { coOwnerAdded?: boolean } = {}) {
  return (await _keys()).ringForChange(_keysHost(), add, opts);
}

/** The ring this device just named onchain is the account's now: hold it as current. */
async function _adoptOwnRing(parent: string, chain: AccountChain): Promise<boolean> {
  return (await _keys()).adoptOwnRing(_keysHost(), parent, chain);
}

/** Put THIS passkey into the account's key ring when it has no entry yet; once, retried at unlock. */
async function _enrolSelfInKeyRing(): Promise<void> {
  try {
    await (await _keys()).enrolSelfInKeyRing(_keysHost());
  } catch (e) {
    console.warn("[auth] could not add this passkey to the account's keys yet (retried at the next unlock):", e);
  }
}

/** Take `key` off the account's co-owner list, if it is on it. The last one never. */
async function _removeCoOwner(key: string): Promise<void> {
  return (await import("./co-owner-flows.js")).removeCoOwner(_coOwnerHost(), key);
}

/** Sign, raw as the owner, and register the grant that makes `grantee` a device of
 *  `parent` - for both ways a passkey is added. Throws the refusal, in words.
 *
 *  `plannedAt` (Safe, 5b4b-2 PR 3b): the block the add was planned on. The server reads the account at or above it
 *  before it keeps the grant, and answers `chain_unavailable` while its read is behind: asked again, the same signed
 *  grant (its nonce is used only once it is kept). The add's op is sent only after this returns. */
async function _grantDevice(
  ownerKey: string,
  parent: string,
  grantee: string,
  credentialTag: string,
  plannedAt?: number,
): Promise<DeviceGrantMessage> {
  const [{ signDeviceGrant }, { registerDeviceGrantInTime }] = await Promise.all([import("./device-grant-sign.js"), import("../api/device-grants.js")]);
  const { grant, grantSig } = await signDeviceGrant(ownerKey, parent, grantee, credentialTag);
  const res = await registerDeviceGrantInTime(grant, grantSig, plannedAt);
  if (!res.ok) throw new Error(_grantRefusalMessage(res));
  return grant;
}

/**
 * "Move to another password manager" - the main passkey makes another for the same
 * account, in a different password manager on this device, and grants it.
 *
 * Order (consult 6): the new passkey's envelope first, so the server never holds a
 * grant for a passkey that could not finish signing in; the grant, signed raw by
 * the owner key (the tap and the passkey sheet were the consent); its record; the
 * local label. A failure before the grant leaves an unused passkey in the manager,
 * which its added handle refuses honestly at sign-in.
 *
 * Under Safe (5b4b-2 PR 3b; Fable 3b consult Q1) the new passkey's envelope still comes before it is an owner, but
 * as the LAST thing before the op is sent, after the grant (`added-passkey-record.ts`): written first, any refusal
 * after it would leave a passkey on no list that still opens the seed. A link writes its envelope after the sign-in
 * instead (`safe-link-settle.ts`). The account is capped where the chain has it (consult Q3).
 */
async function addPasskeyOnThisDevice(
  onStep?: (step: "confirming" | "creating" | "saving" | "linking") => void,
): Promise<{ provider: PasskeyProviderId; grantee: string }> {
  const r = await _addPasskeyHere(onStep);
  return { provider: r.passkey.provider, grantee: r.grant.grantee };
}

/** What `_addPasskeyHere` made, for the one press (5b4b-3 PR 3b) to go on from. */
interface AddedHere {
  passkey: import("./passkey-account.js").AddedPasskey;
  grant: DeviceGrantMessage;
  parent: string;
  seed: string;
  /** Under Safe: this add's op put the passkey on the list (it was off it when planned). */
  addedNow: boolean;
  /** Under Safe: the block the passkey is known listed at - the op's. */
  listedAt: number | null;
  /** The ring that rode with the op, when one did. */
  ring: import("../keyring/account-keys.js").RingChange | null;
}

/** "Add a passkey" itself (`addPasskeyOnThisDevice`), handing back what it made. */
async function _addPasskeyHere(
  onStep?: (step: "confirming" | "creating" | "saving" | "linking") => void,
): Promise<AddedHere> {
  // A sign-in with a box key adds as it always has. One without - an email sign-in - adds under Safe only, signing as
  // the owner it is, with a generation-0 ring it has no entry in (5b4b-3 PR 2, Fable design consult Q1 rule 2). Under
  // the Kernel an email account upgrades instead (`upgradeToPasskey`).
  const boxKey = _holdsBoxSeed();
  const safe = ACCOUNT_STACK === "safe";
  if (_deviceRole || (!boxKey && !safe)) throw new MainPasskeyRequiredError();
  // An undelivered link's cleanup (X1, Safe only) is an op of this account at the same nonce: one of the two would
  // die after the new passkey was made (consult Q1 rule 1).
  if (_linkCleanup) throw new ShownError(LINK_CLEANUP_RUNNING_MESSAGE);
  if (!(await ensureAccountSetup({ identity: true }))) throw new Error(_seedLockedMessage());
  if (!boxKey) {
    // Before a passkey is made that could only be left unused: past generation 0 this seed is not the account's.
    const verdict = await _seedOnlyKeys({ fresh: true });
    if (verdict !== "ok") throw new Error((await _keys()).keysVerdictMessage(verdict));
  }
  // Adding a passkey changes who controls the account: it always asks fresh (#746).
  onStep?.("confirming");
  await _freshOwnerConfirm();
  const parent = _parent?.toLowerCase();
  const ownerKey = _ownerKeyHex();
  const seedAddr = _safeWho()?.key ?? null;
  const seed = await _seedIfPresent();
  if (!parent || !ownerKey || !seedAddr || !seed) throw new Error(_seedLockedMessage());
  if (safe) {
    // Every way in is an owner: an account with no room left for an ordinary add (the last slot is a recovery's) is
    // refused before a passkey is made that could only be left unused. Unread: the plan of the change decides.
    const listed = await (await _keys()).listedPasskeys(_keysHost());
    const [{ MAX_ORDINARY_OWNERS }, { TOO_MANY_OWNERS_MESSAGE }] = await Promise.all([import("@woco/shared/safe/stack"), import("@woco/shared/safe/calls")]);
    if (listed !== "error" && listed.length >= MAX_ORDINARY_OWNERS) throw new ShownError(TOO_MANY_OWNERS_MESSAGE);
  }

  const { readPasskeyMeta, writePasskeyMeta } = await import("./passkey-meta.js");
  const pinned = await getKV<{ credentialId?: string }>(StorageKeys.PASSKEY_CREDENTIAL);
  const exclude = [
    ...(pinned?.credentialId ? [pinned.credentialId] : []),
    ...Object.values(await readPasskeyMeta(parent)).map((m) => m.credentialId),
  ];

  onStep?.("creating");
  const added = await createAddedPasskey({
    exclude,
    createdOn: new Date().toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" }),
  });
  if (added.address.toLowerCase() === seedAddr.toLowerCase()) {
    throw new Error("That is the passkey you're signed in with. Pick a different password manager.");
  }

  const { ADD_NOT_SAVED_MESSAGE, addedPasskeyRecord } = await import("./added-passkey-record.js");
  if (!safe) {
    onStep?.("saving");
    try {
      const { writePortabilityEnvelope } = await import("./recovery-portability.js");
      await writePortabilityEnvelope({ portability: added.keys, preservedKernelAddress: parent, identitySeed: seed });
    } catch (e) {
      console.warn("[auth] added passkey's envelope not written:", e);
      throw new Error(ADD_NOT_SAVED_MESSAGE);
    }
  }

  onStep?.("linking");
  const { credentialIdBytes, makePasskeyRecord, writePasskeyRecord } = await import("./passkey-record.js");
  const credentialId = credentialIdBytes(added.credentialId);
  // Both passkeys are on this device: the new one goes into the account's key ring in
  // the same op that puts it on the list (#186).
  const { memberOf } = await import("../keyring/members.js");
  const member = await memberOf(parent, { address: added.address, privateKey: added.privateKey, boxSeed: added.keys.boxSeed });
  const ring = boxKey ? await _ringForChange([member]) : await (await _keys()).ringForSeedOnlyAdd(_keysHost(), seed, member);
  const grantAdded = (plannedAt?: number) => _grantDevice(ownerKey, parent, added.address, credentialTagOf(credentialId), plannedAt);
  const { value: grant, sent, added: addedNow, listedAt } = await _addCoOwnerWithRecord(
    added.address,
    safe
      ? (plannedAt, secsLeft) =>
          addedPasskeyRecord(
            {
              grant: grantAdded,
              // Believed only once the chain lists the key: one whose op never lands names nothing a sign-in accepts.
              envelope: async () =>
                (await import("./safe-portability.js")).writeSafePortability({
                  portability: added.keys,
                  account: parent,
                  identitySeed: seed,
                  firstWrite: true,
                }),
              revoke: (grantNonce) => _revokeRecordOnce(parent, added.address, { grantNonce }),
              sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
            },
            plannedAt!,
            secsLeft!,
          )
      : grantAdded,
    ring ?? undefined,
  );
  if (ring && sent && boxKey) await _adoptOwnRing(parent, ring.chain).catch((e) => console.warn("[auth] own ring not recorded (non-fatal):", e));
  if (ring && sent && !boxKey) _seedOnlyRingNamed(parent, ring.chain.ringRef);

  // Best-effort past this point: the passkey already works. Without its record
  // the sign-in guard simply has nothing to check; without the label the list
  // shows a generic one.
  try {
    await writePasskeyRecord(credentialId, makePasskeyRecord("added", parent, credentialId));
  } catch (e) {
    console.warn("[auth] added passkey's record not written (non-fatal):", e);
  }
  await writePasskeyMeta(parent, grant.credentialTag, {
    provider: added.provider,
    addedAt: Date.now(),
    credentialId: added.credentialId,
  }).catch((e) => console.warn("[auth] added passkey's label not kept (non-fatal):", e));
  return {
    passkey: added,
    grant,
    parent,
    seed,
    addedNow: addedNow === true,
    listedAt: listedAt ?? null,
    ring: ring && sent ? ring : null,
  };
}

/**
 * "Make a recovery code", or replace one (two doors PR 3): a code made and checked in the passkey window becomes a way
 * to recover this account - an owner the key ring seals the account's keys to. The order and every reason to stop are
 * `code-door.ts`; this lends it the account. From a passkey sign-in only: the ring needs its box key, and a code is no
 * substitute for having one. Under Safe only - a Kernel account has nowhere to put it.
 */
async function addRecoveryCode(
  opts: { first?: import("@woco/shared").PasskeyWindowCodeFirst; replace?: string; onStep?: (step: import("./code-door.js").CodeDoorStep) => void } = {},
): Promise<import("./code-door.js").CodeDoorResult> {
  if (ACCOUNT_STACK !== "safe") throw new ShownError(NOT_YET_MESSAGE);
  if (!_holdsBoxSeed() || _deviceRole) throw new MainPasskeyRequiredError();
  if (_linkCleanup) throw new ShownError(LINK_CLEANUP_RUNNING_MESSAGE);
  if (!(await ensureAccountSetup({ identity: true }))) throw new Error(_seedLockedMessage());
  const who = _safeWho();
  if (!who) throw new MainPasskeyRequiredError();
  const [{ addCodeDoor }, { liveCodeDoorIo }, m] = await Promise.all([import("./code-door.js"), import("./code-door-live.js"), _safe()]);
  const io = liveCodeDoorIo(
    {
      account: who.account,
      self: who.key,
      still: () => {
        const now = _safeWho();
        return _holdsBoxSeed() && now?.account === who.account && now.key === who.key;
      },
      canAdd: async () => {
        const res = await (await import("../api/device-grants.js")).listDeviceGrants();
        return res.ok ? (res.data?.canAddDevices ?? null) : null;
      },
      doors: async () => m.readSafeDoors(await _safeReader(), who.account, who.key, true, _ringEntries),
      reader: _safeReader,
      confirm: _freshMainPasskey,
      keys: _keysHost,
      coOwnerHost: _safeCoOwnerHost,
      removalMoving: () => _removalProgress !== null || !!_pendingRemoval?.confirming,
      remove: (key) => _rotateOnRemoval([key]),
    },
    { first: opts.first ?? "passwords", replacing: opts.replace !== undefined },
  );
  try {
    return await addCodeDoor(io, opts);
  } finally {
    void _confirmDoors({ fresh: true }).catch(() => {});
  }
}

/**
 * Remove an added passkey: the main passkey removes any, an added one only itself
 * ("sign this device out"). Signed raw by whichever passkey this is. Removing this
 * device's own passkey forgets what it held and signs out.
 */
async function removePasskey(grantee: string, opts: { emailSignIn?: boolean; evenLastCode?: boolean } = {}): Promise<void> {
  const { evenLastCode, ...words } = opts;
  if (!_holdsBoxSeed()) return _removePasskeysPlain([grantee], { evenLastCode });
  if (_kind !== "passkey" || !_parent || !_seedAddress) throw new MainPasskeyRequiredError();
  // Never the last key that opens the data removing itself (Guard G) - read before any prompt.
  if (!_deviceRole) await _removalGuard([grantee], { evenLastCode });
  // Removing a passkey changes who controls the account: a co-owner confirms fresh (#746). The sheet's answer must
  // give this sign-in's own key again, so the email sign-in never goes unless the passkey that stays still works (4.3).
  if (!_deviceRole) await _freshMainPasskey();
  await _removePasskeyConfirmed(grantee, words);
}

/**
 * "Turn off email sign-in" (5b4b-3 PR 3 Q4): the account's email sign-in leaves like any other key - the same removal,
 * which moves the account to new keys it never sees (rule 4.1). Only its words differ, chosen by the row.
 */
function turnOffEmailSignIn(emailKey: string): Promise<void> {
  return removePasskey(emailKey, { emailSignIn: true });
}

/** `removePasskey` past its confirm - also the undelivered-link cleanup, which runs
 *  straight after the approval's own fresh confirm. */
async function _removePasskeyConfirmed(grantee: string, opts: { emailSignIn?: boolean } = {}): Promise<void> {
  const parent = _parent?.toLowerCase();
  const self = _seedAddress?.toLowerCase();
  const target = grantee.toLowerCase();
  if (_kind !== "passkey" || !parent || !self) throw new MainPasskeyRequiredError();
  if (_deviceRole && target !== self) throw new MainPasskeyRequiredError();
  if (_deviceRole) {
    // A device linked before co-owners holds no onchain right: its record is all there is.
    await _ensurePasskeyKey();
    const signed = await _signRecordRemoval(parent, target);
    const { revokeDeviceGrant } = await import("../api/device-grants.js");
    const res = await revokeDeviceGrant(signed.revoke, signed.revokeSig);
    if (!res.ok) throw new Error(_grantRefusalMessage(res));
  } else if (target === self && ACCOUNT_STACK === "safe") {
    await _removeOwnPasskeySafe(parent, self);
    return;
  } else if (target === self) {
    // The passkey this device is signed in with: its record goes FIRST, while this
    // session still verifies - once off the list the server admits it no more (Fable
    // re-check). The device cooperates, so the off-the-list-first rule is not needed
    // here; the list change needs no session. Then forget it here, whatever happened.
    const signed = await _signRecordRemoval(parent, self);
    const { revokeDeviceGrant } = await import("../api/device-grants.js");
    const res = await revokeDeviceGrant(signed.revoke, signed.revokeSig);
    if (!res.ok && res.code !== "not-found") throw new Error(_grantRefusalMessage(res));
    try {
      await _removeCoOwner(self);
    } catch (e) {
      console.error("[auth] own passkey's record removed but the list change failed:", e);
      throw new Error("Signed out here, but your account still lists this passkey. Remove it from one of your other passkeys.");
    } finally {
      await _forgetThisPasskey(self);
    }
    return;
  } else {
    // A co-owner removes any OTHER passkey (#186): the account moves to new keys the
    // removed one never sees, in the same op that takes it OFF THE LIST FIRST; its
    // device record goes after the flip lands (#746, Fable sign-off).
    await _rotateOnRemoval([target], opts);
  }
  if (target === self) await _forgetThisPasskey(self);
}

/**
 * Remove several passkeys at once - the new-passkey alert's "No - remove them": one
 * confirm, one list change, then each record (Fable sign-off NIT-2). `evenLastCode`: see `_removalGuard`.
 */
async function removePasskeys(grantees: string[], opts: { evenLastCode?: boolean } = {}): Promise<void> {
  if (!_holdsBoxSeed()) return _removePasskeysPlain(grantees, opts);
  const parent = _parent?.toLowerCase();
  const self = _seedAddress?.toLowerCase();
  if (_kind !== "passkey" || !parent || !self || _deviceRole) throw new MainPasskeyRequiredError();
  const targets = [...new Set(grantees.map((g) => g.toLowerCase()))];
  if (targets.length === 0) return;
  // Never the last key that opens the data removing itself (Guard G) - read before any prompt.
  await _removalGuard(targets, opts);
  await _freshMainPasskey();
  // The others leave with a move to new keys (#186) - one flip for all of them, their
  // records after it. This device's own passkey leaving needs none: it holds them anyway.
  const others = targets.filter((t) => t !== self);
  if (others.length > 0) await _rotateOnRemoval(others);
  if (targets.includes(self)) {
    if (ACCOUNT_STACK === "safe") return _removeOwnPasskeySafe(parent, self);
    await (await import("./co-owner-flows.js")).removeCoOwners(_coOwnerHost(), [self]);
    await _removeRecordAfterList(parent, self).catch((e) => console.warn("[auth] own record not removed:", e));
    await _forgetThisPasskey(self);
  }
}

export const DOOR_CANNOT_REMOVE_ITSELF_MESSAGE = "Email sign-in is switched off from one of your passkeys, not from here.";

/**
 * Passkeys taken off by a sign-in with no box key - an email sign-in, under Safe (5b4b-3 PR 2; Fable design consult
 * Q1 rule 4): the list change alone (plain `D`), at any generation. It cannot build the next ring, and at generation
 * 0 a move to new keys hides nothing from a key that derives them - so nothing says "new keys", and no key check runs
 * (past generation 0 it answers "passkeys-only", and "that wasn't me" must still work). Never itself (rule 3): a door
 * with no box key leaves only through a removal that moves the keys, made from a passkey. Each record goes once the
 * server has read the list without it.
 */
async function _removePasskeysPlain(grantees: string[], opts: { evenLastCode?: boolean } = {}): Promise<void> {
  const parent = _parent?.toLowerCase();
  const who = _safeWho();
  if (ACCOUNT_STACK !== "safe" || _holdsBoxSeed() || !parent || !who) throw new MainPasskeyRequiredError();
  const targets = [...new Set(grantees.map((g) => g.toLowerCase()))];
  if (targets.includes(who.key)) throw new ShownError(DOOR_CANNOT_REMOVE_ITSELF_MESSAGE);
  if (targets.length === 0) return;
  // An undelivered link's cleanup is an op of this account at the same nonce (consult Q1 rule 1).
  if (_linkCleanup) throw new ShownError(LINK_CLEANUP_RUNNING_MESSAGE);
  // Guard G: never itself (refused above), so at most the warning the confirm already showed (a stolen last passkey),
  // or the refusal to take off the account's only recovery code.
  await _removalGuard(targets, opts);
  // Each target's record as it is now, so its revoke - kept and retried at a later open - can never hit one written
  // since, by an add of the same passkey (5b4b-2 consult Q4; Fable PR 2 sign-off change 2). Read before the confirm:
  // no email code is spent on a refusal.
  const nonces = await (await _keys()).activeGrantNonces(parent, targets);
  if (nonces === "error") throw new ShownError("Couldn't read your passkeys - nothing was changed. Try again.");
  // Removing a passkey changes who controls the account: it always asks fresh (#746).
  await _freshOwnerConfirm();
  const [flows, { safeRefresh, liveSafeOpIo }] = await Promise.all([import("./safe-co-owner-flows.js"), import("../api/safe-op.js")]);
  const off = await flows.removeCoOwners(await _safeCoOwnerHost(), targets);
  if (off) await flows.refreshUntilSeen((b) => safeRefresh(liveSafeOpIo(), b), off.block, targets);
  let recorded = true;
  for (const t of targets) {
    // Unfinished, it is kept and retried at the next open (`_retryPendingRemovals`).
    await _removeRecordAfterList(parent, t, { grantNonce: nonces[t] ?? null }).catch(() => {
      recorded = false;
    });
  }
  void _confirmDoors({ fresh: true });
  if (!recorded) throw new ShownError(RECORD_NOT_YET_REMOVED_MESSAGE);
}

/** The step of a removal under way, for its progress sheet (#186). Null = none. */
let _removalProgress = $state<import("../keyring/rotate.js").RotationProgress | null>(null);

/**
 * Remove passkeys and move the account to new keys (#186), or finish one (`resume`). A recovery code leaves the same
 * way; its boxes then say so, from what this tab read about the keys going (the guard, or the row) - words only.
 */
async function _rotateOnRemoval(
  going: string[],
  opts: { resume?: boolean; owed?: boolean; emailSignIn?: boolean } = {},
): Promise<import("../keyring/rotate.js").RotationResult> {
  const account = _parent;
  let code = false;
  if (ACCOUNT_STACK === "safe" && account && going.length > 0) {
    const { knownDoorKind } = await import("./door-kinds.js");
    code = going.every((k) => knownDoorKind(account, k) === "code");
  }
  return (await _keys()).rotateOnRemovalFor(_keysHost(), going, { ...opts, ...(code ? { code } : {}), ...(account ? { parent: account } : {}) });
}

/**
 * "Finish removing" (5b4b-3 PR 3 Q1, owner decision O1): a removal this device started and did not finish is resumed
 * first; otherwise, with a passkey taken off whose keys were not moved (the doors read "owed"), the account moves to
 * new keys from this passkey. Then the doors are read again, so the box and the gates follow at once.
 */
async function _finishRemoval(): Promise<import("../keyring/rotate.js").RotationResult> {
  await _freshMainPasskey();
  try {
    // By what this device stored, never by the box on screen: "Try again" on a done box has no pending box up.
    const resumed = await _rotateOnRemoval([], { resume: true });
    if (resumed.ran || ACCOUNT_STACK !== "safe") return resumed;
    return await _rotateOnRemoval([], { owed: true });
  } finally {
    void _confirmDoors({ fresh: true }).catch(() => {});
  }
}

// A Safe own removal under way: a DEVICE_REMOVED meanwhile waits for it - the self-pay retry re-signs with the
// owner key, which the handler's sign-out would zero (5b2 carried, Fable). The flow forgets the passkey itself.
let _ownRemovalInFlight = false;
let _removedDuringOwnRemoval = false;

/**
 * This device's own passkey off, under Safe (rule 15, `removeOwnPasskey`): sponsored and signed, then its record,
 * then the op. A record the server certainly kept stops it with nothing changed. Past the record the session went
 * with it, so the passkey is forgotten here and signed out whatever the op did, saying so when it may not be done.
 */
async function _removeOwnPasskeySafe(parent: string, self: string): Promise<void> {
  const [m, flows] = await Promise.all([_safe(), import("./safe-co-owner-flows.js")]);
  const host = await _safeCoOwnerHost();
  let pastRecord = false;
  let stopped: { e: unknown } | null = null;
  _ownRemovalInFlight = true;
  try {
    await flows.removeOwnPasskey(host, async () => {
      const signed = await _signRecordRemoval(parent, self);
      const { revokeDeviceGrant } = await import("../api/device-grants.js");
      const res = await revokeDeviceGrant(signed.revoke, signed.revokeSig).catch((e: unknown) => {
        console.warn("[auth] own record's revoke went unanswered - the removal goes on:", e);
        return null;
      });
      if (res && flows.ownRecordRevokeVerdict(res) === "stands") throw new Error(_grantRefusalMessage(res));
      pastRecord = true;
    });
  } catch (e) {
    stopped = { e };
  } finally {
    _ownRemovalInFlight = false;
  }
  const removedMeanwhile = _removedDuringOwnRemoval;
  _removedDuringOwnRemoval = false;
  if (stopped && !pastRecord) {
    // Nothing changed: the person may try again. A removal another passkey made meanwhile is acted on now.
    if (removedMeanwhile) void _onSafeKeyRemoved();
    throw stopped.e;
  }
  // Done, already off the list, or stopped past the record.
  const message = stopped ? flows.ownRemovalStoppedMessage(stopped.e) : null;
  _forgettingDevice = true;
  try {
    await m.forgetSafePasskey(await _safeHost(), self);
    if (message) _postAuthNotice(message);
    await logout({ force: true });
  } finally {
    _forgettingDevice = false;
  }
  if (message) throw new ShownError(message);
}

/** This device's own passkey left the account: forget it here and sign out. */
async function _forgetThisPasskey(self: string): Promise<void> {
  await _clearRecoveryBinding(self);
  clearVerifiedBinding("passkey", self);
  // A first passkey has no binding: without this the next tap re-enters the fast path.
  clearCachedKernelAddress("passkey", self);
  await _forgetAddedPasskey(self);
  await logout({ force: true });
}

async function _signRecordRemoval(parent: string, grantee: string): Promise<{ revoke: DeviceGrantRevokeMessage; revokeSig: string }> {
  // Whichever owner removes - an email sign-in too, under Safe (5b4b-3 PR 2, owner rule (b)).
  const key = _ownerKeyHex();
  if (!key) throw new Error(_seedLockedMessage());
  return (await import("./device-grant-sign.js")).signDeviceGrantRevoke(key, parent, grantee);
}

const pendingRemovalKey = (parent: string) => `woco:pending-record-removal:${parent.toLowerCase()}`;
type PendingRemoval = { revoke: DeviceGrantRevokeMessage; revokeSig: string; bind?: { grantNonce: string | null } };

function _readPendingRemovals(parent: string): PendingRemoval[] {
  try {
    const v = JSON.parse(globalThis.localStorage?.getItem(pendingRemovalKey(parent)) ?? "[]") as unknown;
    return Array.isArray(v) ? (v as PendingRemoval[]) : [];
  } catch {
    return [];
  }
}

function _writePendingRemovals(parent: string, list: PendingRemoval[]): void {
  try {
    if (list.length === 0) globalThis.localStorage?.removeItem(pendingRemovalKey(parent));
    else globalThis.localStorage?.setItem(pendingRemovalKey(parent), JSON.stringify(list));
  } catch {
    /* blocked storage: the error the person saw still tells them to try again */
  }
}

/**
 * The record removal after a landed list change (Fable sign-off SHOULD-1): retried
 * a few times; if it still fails, the signed removal is kept and retried at the next
 * open, and the person is told the passkey may still have access until then.
 */
async function _removeRecordAfterList(parent: string, grantee: string, bind?: { grantNonce: string | null }): Promise<void> {
  const signed = await _signRecordRemoval(parent, grantee);
  const { revokeDeviceGrant } = await import("../api/device-grants.js");
  for (const waitMs of [0, 1500, 4000]) {
    if (waitMs) await new Promise((r) => setTimeout(r, waitMs));
    const res = await revokeDeviceGrant(signed.revoke, signed.revokeSig, bind).catch(() => ({ ok: false as const, status: 0, code: undefined }));
    if (res.ok || _recordRemovalDone(res)) return;
  }
  _writePendingRemovals(parent, [..._readPendingRemovals(parent), bind ? { ...signed, bind } : signed]);
  throw new Error(RECORD_NOT_YET_REMOVED_MESSAGE);
}

/**
 * Under Safe a refused revoke can still mean done (Fable 5b4b-2 consult): `not-found` - the key is off the list and
 * had no record (Q5; the server says DEVICE_REMOVED only on its own evidence) - and `record-changed`, the record there
 * now not the one the removal planned against: the passkey was added back, and its new record stays (Q4).
 *
 * A `record-changed` record left active for a key that is off the account (its add-back never landed) admits nothing
 * - a Safe account is admitted by its owner list - and holds no slot: the Safe cap counts the chain's owners (Fable 3b
 * consult Q3). Its one effect: the server never says DEVICE_REMOVED for that key (an active record never earns it), so
 * that device learns it was removed from its own chain check.
 */
function _recordRemovalDone(res: { ok: boolean; code?: string }): boolean {
  return ACCOUNT_STACK === "safe" && !res.ok && (res.code === "not-found" || res.code === "record-changed");
}

/** Retry record removals a list change left behind (at sign-in restore, with a session). */
async function _retryPendingRemovals(): Promise<void> {
  const parent = _parent?.toLowerCase();
  if (!parent || !_sessionAddress) return;
  const pending = _readPendingRemovals(parent);
  if (pending.length === 0) return;
  // A passkey on the account again (added back since) keeps its record: a listed co-owner whose record is revoked
  // is signed out. The list unread: everything kept for the next try.
  const listed = await (await _keys()).listedPasskeys(_keysHost());
  if (listed === "error") return;
  const { revokeDeviceGrant } = await import("../api/device-grants.js");
  const finished = new Set<string>();
  for (const p of pending) {
    if (listed.includes(p.revoke.grantee.toLowerCase())) {
      finished.add(p.revokeSig);
      continue;
    }
    const res = await revokeDeviceGrant(p.revoke, p.revokeSig, p.bind).catch(() => ({ ok: false as const, code: undefined }));
    if (res.ok || _recordRemovalDone(res)) finished.add(p.revokeSig);
  }
  // Re-read: an entry appended while this ran (an X1 cleanup during a mint) stays; only what this run finished goes
  // (PR 3a sign-off Q3). Each entry's signature is its own.
  _writePendingRemovals(parent, _readPendingRemovals(parent).filter((p) => !finished.has(p.revokeSig)));
}

export const PASSKEY_BACKUP_MESSAGE =
  "Passkey accounts are backed up by linking another device - in Your passkeys.";

/**
 * The server says this device's grant was revoked (`DEVICE_REMOVED` on any
 * request, #746 step 3): forget what it held for the account and sign out, once.
 */
let _forgettingDevice = false;
async function onDeviceRemoved(): Promise<void> {
  // Under Safe it acts for an email key too: off the list is the same for every key (C5, PR 3 rule 9b).
  if (ACCOUNT_STACK === "safe") return _onSafeKeyRemoved();
  const seedAddr = _seedAddress;
  if (_forgettingDevice || _kind !== "passkey" || !seedAddr) return;
  _forgettingDevice = true;
  try {
    // A co-owner holds the account through its recovery binding (#746): forget it too.
    await _clearRecoveryBinding(seedAddr);
    clearVerifiedBinding("passkey", seedAddr);
    clearCachedKernelAddress("passkey", seedAddr);
    await _forgetAddedPasskey(seedAddr);
    _postAuthNotice(DEVICE_REMOVED_MESSAGE);
    await logout({ force: true });
  } finally {
    _forgettingDevice = false;
  }
}

/** The server revoked this session ("Sign out everywhere"). A silent re-sign
 *  would undo it, so sign out fully - which also ends an email login's
 *  Web3Auth session on this device - once, however many requests saw it. */
let _signingOutRevoked = false;
async function onSessionRevoked(): Promise<void> {
  if (_signingOutRevoked || _kind === "none") return;
  _signingOutRevoked = true;
  try {
    _postAuthNotice(SESSION_REVOKED_MESSAGE);
    await logout({ force: true });
  } finally {
    _signingOutRevoked = false;
  }
}

// ---------------------------------------------------------------------------
// Linking another device (#746 step 4, Fable consult 7). The flows live in the
// lazily loaded `device-link.ts`; only what needs this store's state is here.
// ---------------------------------------------------------------------------

/**
 * The new device's half: make its passkey, show a code, sign in once the main answers. `finished` false (Safe only):
 * signed in here, but the passkey's envelope is not written yet - never shown as linked.
 */
async function linkThisDevice(opts: import("./device-link.js").LinkThisDeviceOptions): Promise<import("./device-link.js").LinkSettled> {
  if (isConnected) throw new Error("You're already signed in on this device.");
  if (_busy) throw new Error("A sign-in is already in progress.");
  const { runLinkThisDevice } = await import("./device-link.js");
  if (ACCOUNT_STACK === "safe") {
    return runLinkThisDevice(opts, { apiBase, signIn: _linkSignInSafe, settle: _settleLinkedPasskeySafe });
  }
  return runLinkThisDevice(opts, {
    apiBase,
    // The server's verdict decides, as for any added passkey. Before it, only the checked chain is kept,
    // locked under this passkey (the sign-in's unlock opens it).
    signIn: async (account, secret) => {
      _busy = true;
      try {
        // Anyone holding the code can answer first: the account is believed through the sign-in's own
        // verdict, the secrets only once the account's key ring names them - before anything is kept.
        const chain = await _checkLinkAnswer(secret);
        // The account's later secrets first (#186), locked under this passkey, so the
        // unlock the sign-in makes opens the current generation, not generation 0.
        await storeLockedChain(account.address.toLowerCase(), secret.parent, chain, account.keys.seedKek);
        await _loginAddedPasskey(account, { parent: secret.parent, seed: secret.seed });
      } finally {
        _busy = false;
      }
      void _enrolSelfInKeyRing();
    },
  });
}

/**
 * The new device's sign-in under Safe (Fable 5b4b-2 Q1): the answer must name the block the key was listed at; the
 * chain must list this key at or above it, and its ring must name exactly the answer's secrets - checked against that
 * listing read's ring first - before anything is kept (`runSafeLinkSignIn`). Then this store commits.
 */
async function _linkSignInSafe(account: import("./device-link.js").LinkingPasskey, secret: import("./pairing-channel.js").LinkSecret): Promise<void> {
  const [{ isListedAt }, { LINK_CODE_UNKNOWN }] = await Promise.all([import("./pairing-channel.js"), import("./device-link.js")]);
  // Required under Safe (rule 2): an answer without it is from a build that cannot be checked - nothing is stored.
  if (!isListedAt(secret.listedAt)) throw new Error(LINK_CODE_UNKNOWN);
  const listedAt = secret.listedAt;
  _busy = true;
  try {
    const commit = await _safeCarriedCheck(account, secret, listedAt);
    await _commitSafePasskey(account, commit, "signin");
  } finally {
    _busy = false;
  }
  void _enrolSelfInKeyRing();
}

/**
 * A passkey carried to `secret.parent` with `secret`'s keys, under Safe, up to the commit (`runSafeLinkSignIn`, Fable
 * 5b4b-2 Q1): the chain must list it at or above `listedAt`, and the ring that same read anchors must name exactly
 * `secret`'s keys, before anything is kept. A link's sign-in, and the one press's switch (5b4b-3 PR 3b rule 6.2).
 */
async function _safeCarriedCheck(
  account: import("./device-link.js").LinkingPasskey,
  secret: import("./pairing-channel.js").LinkSecret,
  listedAt: number,
): Promise<SafePasskeyCommit> {
  const [m, { checkLinkAnswer, LinkAnswerRefusedError }, { fetchKeyRing }, reader] = await Promise.all([
    _safe(),
    import("./link-answer-check.js"),
    import("../keyring/ring-read.js"),
    _safeReader(),
  ]);
  const parent = secret.parent.toLowerCase();
  return m.runSafeLinkSignIn(await _safeHost(), account, { account: parent, identitySeed: secret.seed, listedAt }, {
    checkSecrets: (state, budgetMs) => {
      let first = true;
      return checkLinkAnswer(
        secret,
        {
          // The listing read's own ring first (rule 5: "from the same owner read"), then reads no earlier than it.
          readAnchor: async () => {
            if (first) {
              first = false;
              return state.ring;
            }
            return m.readSafeRingAnchor(reader, parent, state.block);
          },
          fetchRing: fetchKeyRing,
        },
        { budgetMs },
      );
    },
    storeLockedChain,
    unchecked: () => new LinkAnswerRefusedError("unchecked"),
  });
}

/** Past a link's sign-in under Safe (Fable 5b4b-2 Q2, `safe-link-settle.ts`): this store's steps. */
async function _settleLinkedPasskeySafe(
  account: import("./device-link.js").LinkingPasskey,
  secret: import("./pairing-channel.js").LinkSecret,
  credentialTag: string,
): Promise<import("./device-link.js").LinkSettled> {
  const parent = secret.parent.toLowerCase();
  const seedAddr = account.address.toLowerCase();
  const [{ settleSafeLink }, { pinPasskeyCredential, passkeyHandleOnThisOrigin }, rec, { writePasskeyMeta }] = await Promise.all([
    import("./safe-link-settle.js"),
    import("./passkey-account.js"),
    import("./passkey-record.js"),
    import("./passkey-meta.js"),
  ]);
  const id = rec.credentialIdBytes(account.credentialId);
  const finished = await settleSafeLink({
    here: () => _kind === "passkey" && _parent?.toLowerCase() === parent && _seedAddress?.toLowerCase() === seedAddr,
    pin: () => pinPasskeyCredential(passkeyHandleOnThisOrigin(account.credentialId, account.provider)),
    session: () => ensureSession(),
    envelope: () => _safeBackfillEnvelope(),
    mark: () => _markLinkEnvelope(seedAddr, parent),
    record: () => rec.writePasskeyRecord(id, rec.makePasskeyRecord("added", parent, id)),
    label: () =>
      writePasskeyMeta(parent, credentialTag, { provider: account.provider ?? "unknown", addedAt: Date.now(), credentialId: account.credentialId }),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  });
  return { finished };
}

// ---------------------------------------------------------------------------
// Getting back in with a recovery code (two doors PR 4). The flow lives in the
// lazily loaded `code-recovery.ts`; only what needs this store's state is here.
// ---------------------------------------------------------------------------

/** The code is entered now, inside the tap: this opens its window. The caller ends the recovery with `close()`. */
async function startCodeRecovery(): Promise<import("./code-recovery.js").CodeRecovery> {
  if (ACCOUNT_STACK !== "safe") throw new ShownError(NOT_YET_MESSAGE);
  const [m, live, { appOwnerAddress }] = await Promise.all([
    import("./code-recovery.js"),
    import("./code-recover-live.js"),
    import("./safe-account.js"),
  ]);
  const mayOpen = (account: string) => {
    if (isConnected && _parent?.toLowerCase() !== account.toLowerCase()) throw new ShownError(m.RECOVER_SIGNED_IN_ELSEWHERE_MESSAGE);
    const [kind, parent, key, outs] = [_kind, _parent, _getSeedAddress(), _signOuts];
    return () => {
      if (_kind !== kind || _parent !== parent || _getSeedAddress() !== key || _signOuts !== outs) throw new Error("recovery: this device's sign-in changed meanwhile");
    };
  };
  return m.startRecovery<import("./passkey-account.js").AddedPasskey>({
    enterCode: () => enterRecoveryCode(),
    addressOf: (ownerKey) => appOwnerAddress(ownerKey),
    io: (open) => live.liveCodeRecoverIo({ open }),
    mayOpen,
    // Nothing excluded: the passkey that stopped working may sit in this same manager, and must not block a new one.
    makePasskey: () =>
      createAddedPasskey({
        exclude: [],
        createdOn: new Date().toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" }),
      }),
    signIn: _signInRecovered,
    after: (ms, fn) => {
      const at = Date.now() + ms;
      const t = setInterval(() => {
        if (Date.now() < at) return;
        clearInterval(t);
        fn();
      }, 15_000);
      return () => clearInterval(t);
    },
  });
}

/**
 * This device signs in with the passkey a recovery just put on the account, by the link sign-in's own rule
 * (`_safeCarriedCheck`): the chain lists it, and the ring it anchors names these keys. Signed in to the same account
 * already - with the passkey that stopped working - the old session goes first and after, as at the one press's switch,
 * and what opened the account here without that sign-in goes with it: a later sign-out clears only the key signed in then.
 */
async function _signInRecovered(
  passkey: import("./passkey-account.js").AddedPasskey,
  got: import("./code-recover.js").RecoveredAccount,
  still: () => void,
): Promise<import("./device-link.js").LinkSettled> {
  if (_busy) throw new Error("A sign-in is already in progress.");
  const login: import("./device-link.js").LinkingPasskey = { ...passkey, handleKind: "added", attachment: "platform" };
  _busy = true;
  try {
    const commit = await _safeCarriedCheck(login, got, got.listedAt);
    // The check can take its whole read budget: a sign-out or another sign-in meanwhile stands.
    still();
    const before = isConnected ? { kind: _kind, key: _getSeedAddress()?.toLowerCase() ?? null } : null;
    if (before) await resetSession();
    // That can wait for a session being signed.
    still();
    await _commitSafePasskey(login, commit, "signin", still);
    if (before) await _restoreAuthAfterRotation();
    if (before?.key && before.key !== passkey.address.toLowerCase()) {
      if (before.kind === "web3auth") {
        await _forgetEmailSignIn(before.key).catch((e) => console.warn("[auth] the email sign-in here was not ended:", e));
      } else {
        await clearDeviceUnlock(before.key).catch(() => {});
        await clearChainWindow(before.key).catch(() => {});
      }
    }
  } finally {
    _busy = false;
  }
  const { credentialIdBytes } = await import("./passkey-record.js");
  return _settleLinkedPasskeySafe(login, got, credentialTagOf(credentialIdBytes(passkey.credentialId)));
}

/** A link's answer against the account's key ring on its own chain (`link-answer-check.ts`); the chain to keep. */
async function _checkLinkAnswer(secret: import("./pairing-channel.js").LinkSecret): Promise<import("./account-chain.js").AccountChain> {
  const [{ checkLinkAnswer }, { fetchKeyRing }] = await Promise.all([import("./link-answer-check.js"), import("../keyring/ring-read.js")]);
  return checkLinkAnswer(secret, { readAnchor: () => _readRingAnchorByStack(secret.parent.toLowerCase()), fetchRing: fetchKeyRing });
}

/**
 * A passkey sheet now, whatever the unlock window says, for the actions that hand
 * this account to another device. A link cannot be undone by removing the device
 * later - it already holds the account keys - so a phone left unlocked inside the
 * window must not be able to do it with one tap.
 */
async function _freshMainPasskey(): Promise<void> {
  if (_kind !== "passkey" || _deviceRole || !_seedAddress) throw new MainPasskeyRequiredError();
  if (!_passkeyPrivateKey) {
    // The sheet this asks for IS the fresh confirm.
    await _ensurePasskeyKey().catch((e) => {
      throw asCeremonyCancel(e);
    });
  } else {
    const pinned = await _pinnedForThisSignIn();
    const material = await restorePasskeyAccount({ retryDiscoverable: false }).catch((e) => {
      throw asCeremonyCancel(e);
    });
    if (material.address.toLowerCase() !== _seedAddress.toLowerCase()) {
      if (answeredByPinned(pinned, material)) throw _passkeyMovedError();
      throw new Error("That passkey opens a different account. Use the one you signed in with.");
    }
  }
  if (!(await _unlockPasskeySeed(_seedAddress))) throw new Error(_seedLockedMessage());
  // That sheet is a confirm too: a full window from now, so the keys cannot lock
  // under a handover that started at the end of the last one.
  const seed = _unlockedSeed();
  if (seed && _parent) _setUnlockedSeed(_seedAddress, _parent, seed);
}

/** The fresh confirm a change of who controls the account asks for (#746): this sign-in's own. */
async function _freshOwnerConfirm(): Promise<void> {
  return _holdsBoxSeed() ? _freshMainPasskey() : _freshEmailConfirm();
}

export const EMAIL_CONFIRM_OTHER_MESSAGE = "That's a different email account. Confirm with the one you're signed in with.";

/**
 * An email sign-in's fresh confirm (5b4b-3 PR 2): the sign-in pop-up again, which must hand back THIS sign-in's key -
 * the passkey sheet's counterpart. Without it anyone holding an unlocked device could add a passkey of their own
 * (the browser's sheet offers another phone). Web3Auth asks for a real code only once its stored session has ended
 * (`loginWithWeb3Auth`, #182), so a confirm cancelled half-way leaves this tab as it was but the stored session gone:
 * the next open asks to sign in again. Another account's key is signed out at once and never kept.
 */
async function _freshEmailConfirm(): Promise<void> {
  const expected = _web3authSeedAddress?.toLowerCase();
  if (_kind !== "web3auth" || !expected || !_parent) throw new MainPasskeyRequiredError();
  const account = _parent.toLowerCase();
  const m = await import("./web3auth-account.js");
  const got = await m.loginWithWeb3Auth();
  if (got.address.toLowerCase() !== expected) {
    await m.logoutWeb3Auth().catch((e) => console.warn("[auth] the other email account's session did not end:", e));
    throw new ShownError(EMAIL_CONFIRM_OTHER_MESSAGE);
  }
  // Still this sign-in: a sign-out or switch while the pop-up was open keeps nothing from it.
  if (_kind !== "web3auth" || _parent?.toLowerCase() !== account || _web3authSeedAddress?.toLowerCase() !== expected) {
    throw new MainPasskeyRequiredError();
  }
  _web3authPrivateKey = got.privateKey;
}

/**
 * An email sign-in's add named `ref` onchain (5b4b-3 PR 2): the anchor as it is now, and the email key's verdict and
 * the doors read again - the account has a passkey with keys, the email sign-in still none.
 */
function _seedOnlyRingNamed(parent: string, ref: string): void {
  _anchorMemo = { account: parent, ref, at: Date.now() };
  _seedOnlyVerdict = null;
  void _confirmDoors({ fresh: true });
}

export const LINK_CLEANUP_UNFINISHED_MESSAGE =
  "The other device's passkey may still be on your account. Check Your passkeys and remove it there if it is.";
export const LINK_CLEANUP_RUNNING_MESSAGE = "Still taking the last code's passkey off your account - try again in a moment.";

// An X1 cleanup still taking a passkey off (Safe): no new approval meanwhile (PR 3a sign-off change 3).
let _linkCleanup: Promise<void> | null = null;

/**
 * After an answer that certainly never reached the other device, under Safe (Fable 5b4b-2 X1), for a passkey THIS
 * approval's op put on the list (the caller checks): it never held the account's secrets, so it goes off the list
 * with no ring move - no new generation, no safe-head wait - then its record, bound to the grant this approval wrote,
 * once the server read the list without it. Runs after the warning is shown; a cleanup that did not finish is said
 * to the signed-in person, never thrown.
 */
async function _cleanupUndeliveredLinkSafe(parent: string, grantee: string, grantNonce: string | null): Promise<void> {
  try {
    await _takeBackAddedSafe(parent, grantee, grantNonce);
  } catch (e) {
    console.warn("[auth] an undelivered link's passkey was not cleaned up:", e);
    // Only to the sign-in this ran for: a sign-out meanwhile reset the notice, and the next person is not told.
    if (_parent?.toLowerCase() === parent) _linkNotice = LINK_CLEANUP_UNFINISHED_MESSAGE;
  }
}

/**
 * A passkey THIS sign-in's own op just put on the list, off it again with no ring move (Safe): the list change signed
 * by whoever is signed in, then its record - bound to the grant that add wrote - once the server read the list without
 * it. An undelivered link's (X1), and a one press whose new passkey failed its second answer (5b4b-3 PR 3b rule 6.3).
 * Throws when unfinished.
 */
async function _takeBackAddedSafe(parent: string, grantee: string, grantNonce: string | null): Promise<void> {
  const [flows, { safeRefresh, liveSafeOpIo }] = await Promise.all([import("./safe-co-owner-flows.js"), import("../api/safe-op.js")]);
  const off = await flows.removeCoOwners(await _safeCoOwnerHost(), [grantee]);
  if (off && !(await flows.refreshUntilSeen((b) => safeRefresh(liveSafeOpIo(), b), off.block, [grantee]))) {
    throw new Error("the server did not see the passkey off the account");
  }
  await _removeRecordAfterList(parent, grantee, { grantNonce });
}

/** The main device's half, after the person confirmed the code they scanned or typed. */
async function approveDeviceLink(code: Uint8Array, offer: import("./device-link.js").LinkOffer): Promise<void> {
  // A cleanup still taking a passkey off (X1): the other device keeps its passkey after "answered elsewhere", so the
  // next code is for the same key, and an approval planned on a list about to change would say "done" here and then
  // be signed out there.
  if (_linkCleanup) throw new ShownError(LINK_CLEANUP_RUNNING_MESSAGE);
  await _freshMainPasskey();
  const parent = _parent?.toLowerCase();
  const ownerKey = _passkeyPrivateKey;
  const seedAddr = _seedAddress?.toLowerCase();
  const seed = _unlockedSeed();
  if (!parent || !ownerKey || !seedAddr || !seed) throw new Error(_seedLockedMessage());
  const { runApproveDeviceLink } = await import("./device-link.js");
  // The new device cannot sign its ring entry before it knows the account (#186): this
  // device makes sure the ring exists with itself in it, hands the account's later
  // secrets over in the sealed answer, and the new device adds itself once signed in.
  const ring = await _ringForChange([], { coOwnerAdded: true });
  let grantNonce: string | null = null;
  let addedHere = false;
  await runApproveDeviceLink(code, offer, {
    apiBase,
    parent,
    self: seedAddr,
    seed,
    chain: () => _unlocked?.chain ?? null,
    grant: async (grantee, credentialTag) => {
      const { value: grant, sent, listedAt, added } = await _addCoOwnerWithRecord(
        grantee,
        (plannedAt) => _grantDevice(ownerKey, parent, grantee, credentialTag, plannedAt),
        ring ?? undefined,
      );
      grantNonce = grant.nonce;
      addedHere = added === true;
      if (ring && sent) await _adoptOwnRing(parent, ring.chain).catch((e) => console.warn("[auth] own ring not recorded (non-fatal):", e));
      return listedAt !== undefined ? { listedAt } : {};
    },
    // Safe: the warning first, the cleanup after it (X1). Kernel: unchanged.
    revoke:
      ACCOUNT_STACK === "safe"
        ? async (grantee) => {
            // On the list before this approval: an earlier answer may have reached it (a second tap on a code this
            // device already answered), so it may hold the account's secrets - never a plain removal. Said, and
            // left for the person: removing it in Your passkeys moves the account to new keys.
            if (!addedHere) {
              if (_parent?.toLowerCase() === parent) _linkNotice = LINK_CLEANUP_UNFINISHED_MESSAGE;
              return;
            }
            const run: Promise<void> = _cleanupUndeliveredLinkSafe(parent, grantee, grantNonce).finally(() => {
              if (_linkCleanup === run) _linkCleanup = null;
            });
            _linkCleanup = run;
          }
        : (grantee) => _removePasskeyConfirmed(grantee),
  });
}

// ---------------------------------------------------------------------------
// A passkey's role (#746). Every passkey on the account's co-owner list is an
// owner here; the chain decides (`_upgradeIfCoOwner`, `_loginAddedPasskey`).
// ---------------------------------------------------------------------------

/** This passkey is the account's owner now. */
async function _becomeOwner(seedAddr: string, parent: string): Promise<void> {
  await _putRecoveryBinding(seedAddr, parent);
  await _clearDeviceBinding(seedAddr);
  writeVerifiedBinding("passkey", seedAddr, parent);
  if (_seedAddress?.toLowerCase() === seedAddr) {
    _deviceRole = false;
    _kernel = null;
  }
}

/** A linked passkey whose envelope write failed at link time (`device-link.ts` leaves
 *  the marker): write it now, once there is a session and the PRF output is here. One
 *  storage read otherwise. */
async function _retryLinkedEnvelope(seedAddr: string): Promise<void> {
  const key = linkedEnvelopePendingKey(seedAddr);
  try {
    if (!globalThis.localStorage?.getItem(key) || !_sessionAddress || !_passkeyKeys) return;
    if (await _maybeBackfillPortabilityEnvelope()) globalThis.localStorage?.removeItem(key);
  } catch {
    /* retried at the next sign-in */
  }
}

// ---------------------------------------------------------------------------
// The Safe stack (5b3): what `safe-store.ts` borrows from this store, and the commits
// only this store can make. The decisions and the Safe-only writes are in the module.
// ---------------------------------------------------------------------------

/** One account reader per page load: it holds which endpoint answered last. */
let _safeReaderMemo: Promise<SafeStandingReader> | null = null;
function _safeReader(): Promise<SafeStandingReader> {
  // A chunk that failed to load is tried again at the next call, never held as the answer.
  return (_safeReaderMemo ??= _safe().then(
    (m) => m.safeSignInReader(),
    (e) => {
      _safeReaderMemo = null;
      throw e;
    },
  ));
}

async function _safeHost(): Promise<SafeStoreHost> {
  const [{ parsePendingPasskeyRecord, readPasskeyRecord, credentialIdBytes }, { readSafePortability }, { PASSKEY_RECORD_V2 }, m] =
    await Promise.all([import("./passkey-record.js"), import("./safe-portability.js"), import("@woco/shared/auth/passkey-record"), _safe()]);
  return {
    getKV,
    putKV,
    readState: async (account, minBlock) => (await _safeReader())(account, minBlock),
    readEnvelope: (keys) => readSafePortability({ portability: keys }),
    readRecord: (credentialId, thorough) => readPasskeyRecord(credentialIdBytes(credentialId), { thorough, format: PASSKEY_RECORD_V2 }),
    openLockedSeed,
    storeLockedSeed,
    clearSeedEverywhere: (seedAddr) => _clearSeedEverywhere(seedAddr),
    pendingRecord: () => parsePendingPasskeyRecord(_pendingPasskeyRecordRaw()),
    restoreReplacedPin: (pin) => _restoreReplacedPin(pin),
    switchTo: (account) => _clearStaleAuthForSwitch(account),
    raiseFloor: (account, block) => m.raiseSafeFloor(account, block),
    // One sentence for a key off the account, whatever kind it is (5b4b-3 PR 3 rule 9b).
    removedError: (who) => {
      _postAuthNotice(KEY_OFF_ACCOUNT_MESSAGE);
      return new OrphanedCredentialError(null, who.account, KEY_OFF_ACCOUNT_MESSAGE);
    },
  };
}

/** A passkey sign-in or creation under Safe: the module decides (and refuses), this store commits. */
async function _loginPasskeySafe(account: PasskeyLogin, mode: "signin" | "create"): Promise<void> {
  const commit = await (await _safe()).runSafePasskeySignIn(await _safeHost(), account, mode === "create" ? "create" : "sign-in");
  await _commitSafePasskey(account, commit, mode);
}

/** `still`, from a sign-in that replaces one already here: throws once a sign-out has begun. */
async function _commitSafePasskey(account: PasskeyLogin, c: SafePasskeyCommit, mode: "signin" | "create", still: () => void = () => {}): Promise<void> {
  await putKV(StorageKeys.AUTH_KIND, "passkey" as AuthKind);
  await putKV(StorageKeys.PARENT_ADDRESS, c.account);
  await putKV(StorageKeys.SEED_ADDRESS, account.address);
  try {
    still();
  } catch (e) {
    // The sign-out may have cleared these before they were written: left, a reload would sign in again.
    await Promise.all([delKV(StorageKeys.AUTH_KIND), delKV(StorageKeys.PARENT_ADDRESS), delKV(StorageKeys.SEED_ADDRESS)]);
    throw e;
  }
  _kind = "passkey";
  _parent = c.account;
  _passkeyPrivateKey = account.privateKey;
  _passkeyKeys = account.keys;
  _seedAddress = account.address;
  _kernel = null;
  _deviceRole = false;
  // Queued the moment the account exists, before anything can mint its first session (#746).
  if (mode === "create") _setPendingPasskeyRecord({ credentialId: account.credentialId, parent: c.account });
  // A carried seed opens now; the passkey's own is derived from the PRF output it just gave (C6 allows it).
  if (c.identitySeed) _setUnlockedSeed(account.address, c.account, c.identitySeed);
  // A session another passkey of this account left in the slot is dropped here: the restore
  // takes only one THIS key signed (`restoreSession`'s expected signer).
  await _restoreCachedAuth();
  if (!c.identitySeed) await _establishPasskeySeedEagerly();
  // Committed without the chain's word: the check runs now, past a restore's throttle.
  if (c.checkSoon) _safeCheckSoon({ force: true });
  _cleanupAccountListener?.();
  _cleanupAccountListener = null;
}

/** An email sign-in under Safe, after the Web3Auth key arrived. The #1051 guard first, before any read. */
async function _runSafeEmailSignIn(address: string, privateKey: `0x${string}`, at: (s: SignInStep) => void): Promise<void> {
  at("identity");
  const who = await _currentEmailIdentity();
  if (!who) throw new Error("could not read who signed in to Web3Auth");
  const known = readIdentityRecord(who.tag);
  if (keyChanged(known, address)) throw await _refuseChangedEmailKey(address, known!, who.identity);

  at("owner");
  let c: { account: string; checkSoon: boolean };
  try {
    c = await (await _safe()).runSafeEmailSignIn(await _safeHost(), address);
  } catch (e) {
    // A lasting refusal of this email's own account (threshold, not ours, the key off it): end the Web3Auth
    // session, or the next tap re-adopts the same key and refuses again (Fable sign-off 4). This runner made it.
    if ((e as Error | null)?.name === "SafeSignInRefusedError" || isOrphanedCredentialError(e)) {
      try {
        const { logoutWeb3Auth } = await import("./web3auth-account.js");
        await logoutWeb3Auth();
      } catch (le) {
        console.warn("[auth] could not clear the Web3Auth session after a refused email sign-in:", le);
      }
    }
    throw e;
  }

  at("store");
  await putKV(StorageKeys.AUTH_KIND, "web3auth" as AuthKind);
  await putKV(StorageKeys.PARENT_ADDRESS, c.account);
  await putKV(StorageKeys.SEED_ADDRESS, address);
  _kind = "web3auth";
  _parent = c.account;
  _web3authPrivateKey = privateKey;
  _web3authSeedAddress = address;
  _kernel = null;
  _passkeyPrivateKey = null;
  _passkeyKeys = null;

  at("restore");
  await _restoreCachedAuth();
  at("feed");
  await _establishFeedSignerEagerly();
  // The reference stays unscoped by stack (Fable C8); its account field is only shown.
  writeIdentityRecord(who.tag, { eoa: address, kernel: c.account, identity: who.identity });
  if (c.checkSoon) _safeCheckSoon({ force: true });
  _cleanupAccountListener?.();
  _cleanupAccountListener = null;
}

/** A restored sign-in under Safe is kept only for the key's own account or its bound one (C11). Kernel: always. */
async function _safeRestoreOk(kind: "passkey" | "email", parent: string | null, seedAddr: string | null): Promise<boolean> {
  if (ACCOUNT_STACK !== "safe") return true;
  const ok = await (await _safe()).safeRestoreAllowed(await _safeHost(), kind, parent, seedAddr);
  if (!ok) console.warn("[auth] stored sign-in names an account this key does not open here - clearing (C11)");
  return ok;
}

/**
 * The private key this sign-in signs as an owner with (a passkey's, or an email sign-in's Web3Auth key), while it is in
 * memory; null for any other sign-in. Which key, never whether it may: the gates ask what the account holds.
 */
function _ownerKeyHex(): string | null {
  return _kind === "passkey" ? _passkeyPrivateKey : _kind === "web3auth" ? _web3authPrivateKey : null;
}

/** The account and the key the background check asks about; null when no Safe sign-in is committed. */
function _safeWho(): { account: string; key: string } | null {
  if (!_parent) return null;
  const key = _kind === "passkey" ? _seedAddress : _kind === "web3auth" ? _web3authSeedAddress : null;
  return key ? { account: _parent.toLowerCase(), key: key.toLowerCase() } : null;
}

// ── Doors (5b4b-3, Fable design consult 12-08 Q3) ──────────────────────────────────────────────────────────

/**
 * This sign-in is a door with a box key - a passkey, whose PRF output gives one - so the key ring can seal the
 * account's secret to it. What a login HOLDS, asked where it matters (its own seed with no ring; which key verdict
 * applies); never a gate on its own (owner rule (a), 12-07).
 */
function _holdsBoxSeed(): boolean {
  return _kind === "passkey";
}

let _doorsRun: { who: string; at: number; run: Promise<import("./safe-store.js").SafeDoorsRead | "error"> } | null = null;
const _ringEntriesMemo = new Map<string, Promise<{ parent: string; coOwners: string[]; gen: number }>>();

/** The account, co-owners and generation a ring names, by its reference: content-addressed, so kept for the tab. */
function _ringEntries(ref: string): Promise<{ parent: string; coOwners: string[]; gen: number }> {
  let p = _ringEntriesMemo.get(ref);
  if (!p) {
    if (_ringEntriesMemo.size >= 16) _ringEntriesMemo.clear();
    p = import("../keyring/ring-read.js")
      .then((m) => m.fetchKeyRing(ref))
      .then((r) => ({ parent: r.parent, coOwners: r.entries.map((e) => e.statement.coOwner), gen: r.gen }));
    _ringEntriesMemo.set(ref, p);
    p.catch(() => _ringEntriesMemo.delete(ref));
  }
  return p;
}

/**
 * Hosting and saved receipts seal to keys from the account's current secret, so they open only when every way into
 * the account holds that secret (`doorsSealed`): "yes", "no", or "checking" while the answer for this sign-in is not
 * in. "checking" is never a refusal on screen; an action waits for `_confirmDoors`. The Kernel answers by the login
 * until 5e, as it always has: there every co-owner is a passkey.
 */
function _doorsState(): "yes" | "no" | "checking" {
  if (ACCOUNT_STACK !== "safe") return _holdsBoxSeed() ? "yes" : "no";
  const who = _safeWho();
  if (!who) return "no";
  const held = _doors;
  return held?.who === `${who.account}:${who.key}` ? (held.sealed ? "yes" : "no") : "checking";
}

/**
 * The answer for this sign-in, read again when older than 30 s (or `fresh`, before anything is sealed). An unread
 * answer is false and leaves the shown state as it was.
 */
async function _confirmDoors(opts: { fresh?: boolean } = {}): Promise<boolean> {
  if (ACCOUNT_STACK !== "safe") return _holdsBoxSeed();
  const who = _safeWho();
  if (!who) return false;
  const id = `${who.account}:${who.key}`;
  if (!opts.fresh) {
    const kept = reusableDoorsAnswer(_doors, id, Date.now());
    if (kept !== null) return kept;
  }
  // `fresh` never joins a read already going: it may have started before the change the caller is checking for.
  let current = !opts.fresh && _doorsRun?.who === id ? _doorsRun : null;
  if (!current) {
    const box = _holdsBoxSeed();
    const at = Date.now();
    const started: Promise<import("./safe-store.js").SafeDoorsRead | "error"> = (async () =>
      (await _safe()).readSafeDoors(await _safeReader(), who.account, who.key, box, _ringEntries))();
    current = { who: id, at, run: started };
    _doorsRun = current;
    void started.finally(() => {
      if (_doorsRun?.run === started) _doorsRun = null;
    });
  }
  const read = await current.run;
  if (read === "error") return false;
  const now = _safeWho();
  _doors = nextDoorsAnswer(_doors, now ? `${now.account}:${now.key}` : null, {
    who: id,
    sealed: read.sealed,
    at: current.at,
    ...(read.owed.length > 0 ? { owed: read.owed, finish: owedFinish(read.removal, who.key, _holdsBoxSeed()) } : {}),
  });
  return read.sealed;
}

/**
 * Passkeys taken off the account whose keys were not moved yet ("Finish removing", 5b4b-3 PR 3 rule 3.3), from the
 * doors' latest answer for this sign-in: words and the box only, never a gate. [] under the Kernel.
 */
function _doorsOwed(): string[] {
  return _heldDoors()?.owed ?? [];
}

/** The doors' latest answer, when it is this sign-in's. Only ever set under Safe (`_confirmDoors`). */
function _heldDoors(): DoorsAnswer | null {
  const who = _safeWho();
  const held = _doors;
  return who && held?.who === `${who.account}:${who.key}` ? held : null;
}

/**
 * Guard G (Fable PR 3 consult) and the two-doors rule (two doors PR 3): what removing `going` would leave
 * (`removalLeaves`), from a FRESH read of the account and of what each key is, before any op or prompt. Safe only - the
 * Kernel goes in 5e - so null there: nothing checked. Throws when the account could not be read.
 */
async function _removalVerdict(going: readonly string[]): Promise<import("@woco/shared/keyring/doors").RemovalVerdict | null> {
  if (ACCOUNT_STACK !== "safe") return null;
  const who = _safeWho();
  if (!who) throw new MainPasskeyRequiredError();
  const [m, { removalLeaves }, { kindsForRemoval, readDoorKinds }] = await Promise.all([_safe(), import("@woco/shared/keyring/doors"), import("./door-kinds.js")]);
  const read = await m.readSafeDoors(await _safeReader(), who.account, who.key, _holdsBoxSeed(), _ringEntries);
  if (read === "error") throw new ShownError("Couldn't read your passkeys - nothing was changed. Try again.");
  const kinds = await kindsForRemoval(read.removal, going, who.key, (keys) => readDoorKinds(who.account, keys, { fresh: true }));
  return removalLeaves({ ...read.removal, kinds }, going, who.key);
}

/**
 * The verdict as every removal acts on it. "refused" (this sign-in would remove itself with nothing left to sign in
 * with that opens the data) and "unread" always stop it. "last-opener" is returned for the words (another key, a stolen
 * phone: allowed).
 *
 * "last-code" stops it unless `evenLastCode`. That a key is a code is the KEY'S OWN CLAIM: whoever holds a stolen
 * passkey can write it for that passkey. So the claim may slow a removal down, never forbid it: the person can always
 * say "I didn't add it", and a key the account knows as a passkey is removed as one whatever it says.
 */
async function _removalGuard(going: readonly string[], opts: { evenLastCode?: boolean } = {}): Promise<import("@woco/shared/keyring/doors").RemovalVerdict | null> {
  const verdict = await _removalVerdict(going);
  if (verdict === "refused") throw new ShownError(LAST_OPENER_SELF_MESSAGE);
  if (verdict === "unread") throw new ShownError(OPENERS_UNREAD_MESSAGE);
  if (verdict === "last-code" && !opts.evenLastCode) throw new ShownError(LAST_CODE_MESSAGE);
  return verdict;
}

/**
 * Every seal under Safe waits for the doors (Fable PR 1 sign-off change 1): every `toSeal` caller is hosting or a
 * saved receipt, and the organiser confirm asks it too. "No" says what is missing; an unread answer says so, never
 * "not ready". The Kernel keeps its gates by login until 5e.
 */
async function _requireDoors(): Promise<void> {
  if (ACCOUNT_STACK !== "safe") return;
  if (await _confirmDoors()) return;
  throw new ShownError(_doorsState() === "no" ? organiserRefusal(_holdsBoxSeed(), _doorsOwed().length > 0) : DOORS_UNREAD_MESSAGE);
}

/**
 * The key verdict of a sign-in with no box key (email): the Kernel's "ok" until 5e; under Safe it holds generation 0
 * only (`verifySeedOnlyKeys`), read again after 30 s, or at once with `fresh`.
 */
async function _seedOnlyKeys(opts: { fresh?: boolean } = {}): Promise<KeysVerdict> {
  if (ACCOUNT_STACK !== "safe") return "ok";
  const parent = _parent?.toLowerCase();
  const seedAddress = _getSeedAddress()?.toLowerCase();
  if (!parent || !seedAddress) return "unknown";
  // Per account AND seed: two email doors on one account hold different seeds.
  const id = `${parent}:${seedAddress}`;
  const memo = _seedOnlyVerdict;
  if (!opts.fresh && memo?.account === id && Date.now() - memo.at < 30_000) return memo.verdict;
  const seed = await _seedIfPresent();
  if (!seed) return "unknown";
  const verdict = await (await _keys()).verifySeedOnlyKeys(_keysHost(), parent, seed, { fresh: opts.fresh });
  // An unread answer is asked again next time, never kept.
  if (verdict !== "unknown" && `${_parent?.toLowerCase()}:${_getSeedAddress()?.toLowerCase()}` === id) {
    _seedOnlyVerdict = { account: id, verdict, at: Date.now() };
  }
  return verdict;
}

let _safeChecks: Promise<SafeBackgroundCheck> | null = null;

/**
 * The background check (C4): throttled per account, at once with `force` (a session the server
 * refused). Only the removal evidence acts; it re-checks this sign-in after every await.
 */
function _safeCheckSoon(opts: { force?: boolean } = {}): void {
  if (ACCOUNT_STACK !== "safe") return;
  const who = _safeWho();
  if (!who) return;
  // Every committed sign-in and every refused session: the doors' answer is read with the standing.
  void _confirmDoors({ fresh: opts.force }).catch(() => {});
  void (async () => {
    _safeChecks ??= (async () => {
      const m = await _safe();
      return m.safeBackgroundCheck(
        await _safeReader(),
        (account, key) => {
          const now = _safeWho();
          return !!now && now.account === account && now.key === key;
        },
        () => _onSafeKeyRemoved(),
      );
    })().catch((e) => {
      _safeChecks = null;
      throw e;
    });
    await (await _safeChecks).run(who.account, who.key, opts);
  })().catch((e) => console.warn("[auth] the account check did not run (tried again later):", e));
}

/**
 * This key is off its account (the background evidence, or the server's DEVICE_REMOVED - C5, either
 * kind). One decision and one sentence, never by kind (5b4b-3 PR 3 rule 9b): what this device holds for
 * the key is forgotten, and the person is told and signed out once.
 */
async function _onSafeKeyRemoved(): Promise<void> {
  if (_ownRemovalInFlight) {
    _removedDuringOwnRemoval = true;
    return;
  }
  const who = _safeWho();
  if (_forgettingDevice || !who) return;
  _forgettingDevice = true;
  try {
    // What this device holds for the key goes, whatever kind of sign-in it was (5b4b-3 PR 3 rule 9b): the binding and
    // every stored secret under its address - each step skips what is not there. Then one sentence, and signed out.
    await (await _safe()).forgetSafePasskey(await _safeHost(), who.key);
    _postAuthNotice(KEY_OFF_ACCOUNT_MESSAGE);
    await logout({ force: true });
  } finally {
    _forgettingDevice = false;
  }
}

let _safeEnvMemo: { account: string; env: SafeAccountEnv } | null = null;

/**
 * The Safe account handle for owner changes and paid ops (D9; its callers arrive in 5b4): the env once per
 * signed-in account (it holds the read floors), the signer per unlock - dead at the next relock or account
 * change, and bound to the signed-in account, never derived from the key. `signHolder` is the same key's
 * name signature under the same rule (5b4b-2 names). Null when the key is not in memory: never a ceremony
 * from here.
 */
async function _safeAccount(): Promise<{
  account: string;
  env: SafeAccountEnv;
  signer: SafeOwnerSigner;
  signHolder: (typed: import("@woco/shared/safe/message").HolderTypedData) => Promise<string>;
  signOrganiserKey: (s: Omit<import("@woco/shared").OrganiserKeyOwnerStatement, "account">) => import("@woco/shared").Hex0x;
} | null> {
  if (ACCOUNT_STACK !== "safe" || !_parent) return null;
  const account = _parent.toLowerCase();
  const m = await _safe();
  const hexKey = _ownerKeyHex();
  if (!hexKey || _parent?.toLowerCase() !== account) return null;
  if (_safeEnvMemo?.account !== account) _safeEnvMemo = { account, env: m.safeOpsEnv() };
  const gen = _lockGen;
  const alive = () => gen === _lockGen && _parent?.toLowerCase() === account;
  const key = m.safeKeyBytes(hexKey);
  const env = _safeEnvMemo.env;
  const signer = m.safeUnlockSigner(key, account, alive);
  return {
    account, env, signer,
    signHolder: (typed) => m.signSafeHolder(env, key, account, typed, alive),
    signOrganiserKey: (s) => m.signSafeOrganiserKey(key, account, s, alive),
  };
}

/**
 * What the Safe flows borrow (`safe-co-owner-flows.ts`, `keyring/safe-keys.ts`): the handle above, taken once - the
 * account and the signer bound to it together. With the key not in memory it answers "locked", never a ceremony.
 */
async function _safeCoOwnerHost(): Promise<import("./safe-co-owner-flows.js").SafeCoOwnerHost> {
  const a = await _safeAccount();
  return {
    account: () => a?.account ?? null,
    signer: () => a?.signer ?? null,
    lockedMessage: _seedLockedMessage,
    env: async () => {
      if (!a) throw new Error(_seedLockedMessage());
      return a.env;
    },
  };
}

/** The key ring's anchor on the account's own chain (Fable C9): the Safe state read on Base, else the Kernel's. */
async function _readRingAnchorByStack(account: string): Promise<string | null | "error"> {
  if (ACCOUNT_STACK === "safe") return (await _safe()).readSafeRingAnchor(await _safeReader(), account);
  return (await import("./kernel-account.js")).readRingAnchor(account);
}

export const ENVELOPE_REFUSED_MESSAGE =
  "This passkey can't be set up to sign in on your other devices: its saved details point to a different account. It still works on this device. To use it elsewhere, remove it in Your passkeys and link it again.";

let _envelopeRefusedShown = false;
let _safeBackfillInFlight: { who: string; run: Promise<"done" | "refused" | "later"> } | null = null;

/**
 * Heal this passkey's envelope under Safe while the chain lists it (never on unread): after every session mint, and
 * for a link that did not finish it (Fable 5b4b-2 Q2), at every passkey unlock with a session and from the button.
 * "done" = an envelope naming this account and seed exists (written now, or already): the link's mark goes. A
 * REFUSED one (another account or seed there) is never overwritten: said once per app open, the mark kept, so Your
 * passkeys keeps showing it.
 *
 * Everything the write names is taken now, before any await, and a run is joined only by a caller asking for the
 * same passkey on the same account (PR 3a sign-off change 2): a sign-out or another sign-in meanwhile changes neither,
 * so a link's settle never takes another sign-in's "done". Two passkeys' envelopes are different SOCs under different
 * owners: two runs side by side are safe.
 */
function _safeBackfillEnvelope(): Promise<"done" | "refused" | "later"> {
  const seed = _unlockedSeed();
  if (_kind !== "passkey" || !_parent || !_seedAddress || !_passkeyKeys || !seed) return Promise.resolve("later" as const);
  const a = { seedAddr: _seedAddress.toLowerCase(), account: _parent.toLowerCase(), keys: _passkeyKeys, identitySeed: seed };
  const who = `${a.seedAddr}:${a.account}`;
  if (_safeBackfillInFlight?.who === who) return _safeBackfillInFlight.run;
  const run: Promise<"done" | "refused" | "later"> = (async () => {
    try {
      const r = await (await _safe()).backfillSafeEnvelope(await _safeHost(), a);
      if (r?.action === "wrote" || r?.action === "skipped") {
        _clearLinkEnvelopeMark(a.seedAddr);
        return "done" as const;
      }
      if (r?.action === "refused") {
        console.error("[auth] this passkey's envelope names another account or seed - left unchanged:", r.reason);
        // Only to the sign-in this ran for (a sign-out meanwhile reset the notice): the once-per-open flag too.
        if (_seedAddress?.toLowerCase() === a.seedAddr && _parent?.toLowerCase() === a.account && !_envelopeRefusedShown) {
          _envelopeRefusedShown = true;
          _linkNotice = ENVELOPE_REFUSED_MESSAGE;
        }
        return "refused" as const;
      }
      return "later" as const;
    } catch (e) {
      console.warn("[auth] envelope back-fill failed (non-fatal, retried next session):", e);
      return "later" as const;
    }
  })().finally(() => {
    if (_safeBackfillInFlight?.run === run) _safeBackfillInFlight = null;
  });
  _safeBackfillInFlight = { who, run };
  return run;
}

// A link under Safe whose envelope is not written yet: marked per passkey with the ACCOUNT it joined (Q2 rule 3).
let _linkUnfinished = $state(false);
// Said to a person who stays signed in (PR 3a sign-off change 1): the login sheet's notice slot (`_postAuthNotice`)
// is read only at the next sign-in.
let _linkNotice = $state<string | null>(null);

function _markLinkEnvelope(seedAddr: string, account: string): void {
  linkMark.set(globalThis.localStorage, seedAddr, account);
  _refreshLinkUnfinished();
}

function _clearLinkEnvelopeMark(seedAddr: string): void {
  linkMark.clear(globalThis.localStorage, seedAddr);
  _refreshLinkUnfinished();
}

/** The mark for the signed-in passkey and account only: one naming another account is ignored. */
function _refreshLinkUnfinished(): void {
  _linkUnfinished =
    ACCOUNT_STACK === "safe" && _kind === "passkey" && !!_seedAddress && !!_parent && linkMark.is(globalThis.localStorage, _seedAddress, _parent);
}

/** After a passkey ceremony under Safe, with a session: a marked link is finished, kept removals retried (2b). */
function _safeAfterUnlock(): void {
  if (ACCOUNT_STACK !== "safe" || _kind !== "passkey" || !_sessionAddress) return;
  _refreshLinkUnfinished();
  if (_linkUnfinished) void _safeBackfillEnvelope();
  void _retryPendingRemovals().catch(() => {});
}

/**
 * "Try again" for a link that did not finish (the link screen, Your passkeys): the passkey's keys, a session, then
 * the envelope. True once it names this account and seed. The keys may ask for the passkey when not in memory.
 */
async function finishLinkedPasskey(): Promise<boolean> {
  if (ACCOUNT_STACK !== "safe" || _kind !== "passkey") return false;
  await _ensurePasskeyKey();
  if (!(await ensureAccountSetup({ identity: true }))) throw new Error(_seedLockedMessage());
  if (!(await ensureSession())) throw new Error("Couldn't reach WoCo just now - try again in a moment.");
  const r = await _safeBackfillEnvelope();
  if (r === "refused") throw new ShownError(ENVELOPE_REFUSED_MESSAGE);
  return r === "done";
}

async function loginPasskeyResult(
  mode: "signin" | "create" = "signin",
): Promise<{
  ok: boolean;
  error?: Error;
  noAssertion?: boolean;
  noSheet?: boolean;
  orphaned?: boolean;
  removed?: boolean;
  otherDevice?: boolean;
}> {
  // Not a ceremony failure — no prompt ran. Say so, rather than letting the UI
  // render "authentication failed" for a collision with an in-flight login.
  if (_busy) return { ok: false, error: new Error("A sign-in is already in progress.") };
  _busy = true;
  _loginStage = "waiting";

  const t0 = performance.now();
  let tCeremony = t0;
  // The ceremony pins whatever answered before any check can refuse it; a refusal
  // puts the previous pin back (undefined = nothing to restore).
  let replacedPin: PasskeyLogin["replacedPin"];
  try {
    const account =
      mode === "create" ? await createPasskeyAccount() : await authenticatePasskey();
    replacedPin = account.replacedPin;
    tCeremony = performance.now();
    _loginStage = "finalizing";

    // Under Safe the sign-in is its own module (5b3), with none of the Kernel's recovery
    // machinery below. It puts the pin back itself on every refusal (C12).
    if (ACCOUNT_STACK === "safe") {
      replacedPin = undefined;
      await _loginPasskeySafe(account, mode);
      console.debug(`[auth] passkey login (safe): ceremony ${Math.round(tCeremony - t0)}ms, total ${Math.round(performance.now() - t0)}ms`);
      return { ok: true };
    }

    // A tombstone is kept chain-proof that this credential's account was
    // recovered away (#283, written by the envelope re-probe). Checked before
    // EVERY path — binding, marker, kaddr cache, envelope — because each of
    // them would sign into an account whose every request now fails. Recovery
    // always mints a fresh credential, so this fact cannot become false; the
    // refusal reuses #255's message and notice channel.
    const tombstone = readOrphanTombstone("passkey", account.address);
    if (tombstone) {
      clearVerifiedBinding("passkey", account.address);
      throw refuseOrphanedCredential("passkey", {
        boundKernel: tombstone.kernel,
        onChainOwner: tombstone.owner,
      });
    }

    // An ADDED passkey this device has signed in with before (#746 step 3): the
    // server decides, never the chain owner, which names the main passkey by design.
    const bound = await _boundKernelFor(account.address);
    if (bound?.role === "device") {
      await _loginAddedPasskey(account, { parent: bound.kernel, seed: null, fromBinding: true });
      return { ok: true };
    }
    let override = bound?.kernel;

    // FAST PATH (returning device, never-recovered passkey): a previous login
    // on this device already resolved this PRF-EOA — Kernel address cached, the
    // portability probe definitively found no envelope, no recovery binding.
    // Both facts are stable per EOA (see the cache header comment), so skip the
    // multi-second Swarm probe AND the Kernel build entirely; the Kernel is
    // rebuilt lazily on first on-chain use (`_ensureKernel`, which asserts the
    // address against this parent), exactly like the reload-restore path.
    if (!override) {
      // Never for an added passkey: it has no account of its own to cache.
      const cachedKernel =
        account.handleKind === "added" ? null : readCachedKernelAddress("passkey", account.address);
      if (cachedKernel) {
        // From another device the record must confirm even a cached account (#746):
        // a QR-code answer before this check could have cached an empty one.
        // Platform answers stay read-free here.
        if (account.attachment === "cross-platform") await _guardPasskeyRecord(account, cachedKernel);
        await _clearStaleAuthForSwitch(cachedKernel);
        await putKV(StorageKeys.AUTH_KIND, "passkey" as AuthKind);
        await putKV(StorageKeys.PARENT_ADDRESS, cachedKernel);
        await putKV(StorageKeys.SEED_ADDRESS, account.address);
        _kind = "passkey";
        _parent = cachedKernel;
        _passkeyPrivateKey = account.privateKey;
        _passkeyKeys = account.keys;
        _seedAddress = account.address;
        _kernel = null;
        await _restoreCachedAuth();
        await _establishPasskeySeedEagerly();
        _scheduleKernelPrebuild();
        // The cache entry was seeded from an ABSENCE, and #245 proved an absence
        // can be true at the time and false forever after. Throttled, chain-gated
        // re-check — see _scheduleEnvelopeReprobe.
        _scheduleEnvelopeReprobe(cachedKernel, account.address, account.keys);
        _verifyCoOwnerInBackground(cachedKernel, account.address);
        _cleanupAccountListener?.();
        _cleanupAccountListener = null;
        console.debug(`[auth] passkey login (fast path): ceremony ${Math.round(tCeremony - t0)}ms, total ${Math.round(performance.now() - t0)}ms`);
        return { ok: true };
      }
    } else if (readVerifiedBinding("passkey", account.address) === override.toLowerCase()) {
      // RECOVERED-ACCOUNT FAST PATH (returning device): this device has already
      // passed the binding's on-chain owner guard, and the ONE on-device secret a
      // recovered account can NEVER re-derive — the identity seed, which the feed
      // signer and the issuing key both fall out of — is still present, so skip
      // the owner-read RPC and the Kernel build exactly like the non-recovered
      // fast path. Owner staleness is re-checked in the background; the Kernel
      // rebuilds lazily at the preserved address via the binding (`_ensureKernel`
      // honours it and still asserts the parent).
      const seed = await openLockedSeed(account.address, override.toLowerCase(), account.keys.seedKek);
      if (seed) {
        const parent = override.toLowerCase();
        if (account.attachment === "cross-platform") await _guardPasskeyRecord(account, parent);
        await _clearStaleAuthForSwitch(parent);
        await putKV(StorageKeys.AUTH_KIND, "passkey" as AuthKind);
        await putKV(StorageKeys.PARENT_ADDRESS, parent);
        await putKV(StorageKeys.SEED_ADDRESS, account.address);
        _kind = "passkey";
        _parent = parent;
        _passkeyPrivateKey = account.privateKey;
        _passkeyKeys = account.keys;
        _seedAddress = account.address;
        _kernel = null;
        _setUnlockedSeed(account.address, parent, seed);
        await _restoreCachedAuth();
        _verifyRecoveredBindingInBackground("passkey", override, account.address);
        _scheduleKernelPrebuild();
        _cleanupAccountListener?.();
        _cleanupAccountListener = null;
        console.debug(`[auth] passkey login (recovered fast path): ceremony ${Math.round(tCeremony - t0)}ms, total ${Math.round(performance.now() - t0)}ms`);
        return { ok: true };
      }
    }

    // Build the ZeroDev Kernel; its deterministic address is the parent identity.
    // The raw PRF key remains the seed source + the Kernel's ECDSA sudo signer.
    // If this passkey is the rotated owner of a RECOVERED account, its Kernel
    // address was preserved (≠ this key's counterfactual) — honour the durable
    // binding so we log into the real account, not a fresh counterfactual one.
    const { buildKernelFromPrivateKey, readKernelSignerFor } = await import("./kernel-account.js");
    const hadBinding = !!override;

    // Guard: verify the local binding's Kernel still has this PRF-EOA as its
    // on-chain ECDSA owner before trusting it blindly — the Kernel's
    // isValidSignature returns false for a key it doesn't own, so a rotated-away
    // binding would otherwise wedge the session. A DIFFERENT answered owner is
    // proof this credential was orphaned by a recovery elsewhere (bindings are
    // written only after a confirmed rotation), so the login FAILS HONESTLY
    // (#255) instead of clearing state and falling through to a fresh
    // counterfactual account. The binding and identity seed deliberately stay: the
    // binding is what keeps the counterfactual path unreachable, and nothing
    // signs in, so the #233 foreign-seed landmine has no trigger. Only the
    // fast-path marker — a claim this read just disproved — is dropped.
    //
    // The read is STRICT (#166.1): an errored read still passes the guard
    // (silence never condemns a signer, #277) but is remembered as NOT an
    // on-chain check, so the fast-path marker below cannot record a
    // verification that never ran.
    let ownerAffirmed = false;
    if (override) {
      const ownerRead = await readKernelSignerFor(override, account.address);
      const answered = ownerRead !== "error" ? ownerRead : null;
      const foreignOwner = provenOrphanOwner(answered, account.address);
      if (foreignOwner) {
        // Made by an upgrade on this device whose switch has not landed (#746): the
        // email key still owns the account. Say so - nothing was recovered away.
        if (_upgradeUnfinishedFor(account.address, override, foreignOwner)) {
          console.warn("[auth] this passkey's upgrade has not landed - the email key still owns", override);
          postOrphanedCredentialNotice("passkey", undefined, UPGRADE_UNFINISHED_MESSAGE);
          throw new OrphanedCredentialError("passkey", foreignOwner, UPGRADE_UNFINISHED_MESSAGE);
        }
        clearVerifiedBinding("passkey", account.address);
        // Recovered away (#255) - or this passkey made another device the main one
        // and is a linked device now (#746 step 4). The server's verdict says which;
        // without a "device" verdict it is refused, as before.
        await _loginAddedPasskey(account, { parent: override, seed: null, onChainOwner: foreignOwner });
        return { ok: true };
      }
      ownerAffirmed = answered !== null && answered.toLowerCase() === account.address.toLowerCase();
    }

    // Recovered-account secret restore. A recovered passkey's PRF credential has
    // ROTATED, so its identity SEED can never be re-derived from it — and the seed
    // is now the whole of what must be restored, because the feed signer and the
    // issuing key are both KDFs of it. It lives only in the PRF-sealed portability
    // envelope (written after recovery). We consult that envelope when:
    //   (a) there is NO local binding — this may be the account opened on a 2ND device; OR
    //   (b) a binding exists but the seed was WIPED on logout (clearAllAuth drops
    //       it). Without (b) a plain logout→login of a recovered account comes back
    //       with no seed → it cannot decrypt its own history, `ensureIdentitySeed`
    //       would establish a DIVERGENT seed from the rotated credential, and every
    //       content feed it owns would fork under a new signer address. The envelope
    //       is the ONLY silent restore channel — the guardian escrow needs the
    //       guardian's signature.
    // The presence probe below doubles as self-heal: openLockedSeed drops a copy
    // locked for another account. Only meaningful with an override - without one
    // the envelope is consulted whatever the device holds.
    let portabilityRestore:
      | { preserved: `0x${string}`; identitySeed: string }
      | null = null;
    let envelopeAbsent = false;
    // The read could not say either way, so this login may be on the wrong Kernel.
    let envelopeUnknown = false;
    const identitySeedPresent = override
      ? !!(await openLockedSeed(account.address, override, account.keys.seedKek))
      : false;
    if (!override || !identitySeedPresent) {
      const check = await _verifyPortabilityEnvelope(account.keys, account.address);
      if (check === null) {
        envelopeAbsent = true; // definitive — makes this login cacheable below
      } else if (check !== "unavailable") {
        if ("foreign" in check) {
          if (check.foreign.onChainOwner === null && account.handleKind !== "added") {
            // An undeployed Kernel named by a credential that was not made by "Add
            // a passkey": says nothing, as before (#746 step 3 kept this case).
            envelopeUnknown = true;
          } else {
            // The envelope names an account this passkey does not own: an added
            // passkey, or one recovered away from (#255). The server says which.
            await _loginAddedPasskey(account, {
              parent: check.foreign.preserved,
              seed: check.foreign.identitySeed,
              onChainOwner: check.foreign.onChainOwner,
            });
            return { ok: true };
          }
        } else {
          portabilityRestore = check;
          if (!override) override = check.preserved;
        }
      } else {
        envelopeUnknown = true;
      }
    }

    // An added passkey has no account of its own: without its envelope it must not
    // fall through to minting its counterfactual one.
    if (account.handleKind === "added" && !override) {
      throw new Error(envelopeAbsent ? NOT_SET_UP_MESSAGE : KEYS_UNREACHABLE_MESSAGE);
    }

    const kernel = await buildKernelFromPrivateKey(
      account.privateKey,
      override ? { address: override } : undefined,
    );

    // #746: refuse a passkey whose record names another account - Apple's
    // QR-code PRF bug, or a backup picked here - BEFORE this login commits
    // anything, instead of opening an empty account. A new passkey has no record.
    if (mode === "signin") await _guardPasskeyRecord(account, kernel.address);

    await _clearStaleAuthForSwitch(kernel.address);

    // Persist the escrow-restored seed + durable binding (mirrors recoverAndRekey).
    // Runs AFTER _clearStaleAuthForSwitch (which wipes it on an account switch), and
    // covers BOTH first 2nd-device recovery AND a logged-out recovered account whose
    // on-device seed was wiped. The feed signer needs no restore of its own: it is a
    // KDF of this seed, so storing the seed restores ownership of the recovered
    // account's existing content feeds by construction.
    if (portabilityRestore) {
      // Under the account this login commits to, so the eager unlock below opens it:
      // the same address as the envelope's today, by construction rather than by luck.
      await storeLockedSeed(account.address, kernel.address, portabilityRestore.identitySeed, account.keys.seedKek);
      await _putRecoveryBinding(account.address, portabilityRestore.preserved);
      _feedSignerAddressMemo = null;
    }

    await putKV(StorageKeys.AUTH_KIND, "passkey" as AuthKind);
    await putKV(StorageKeys.PARENT_ADDRESS, kernel.address);
    // PRF-EOA address persisted so the locked seed is found on reload and opens
    // under the correct AAD (invariant #1).
    await putKV(StorageKeys.SEED_ADDRESS, account.address);
    _kind = "passkey";
    _parent = kernel.address;
    _passkeyPrivateKey = account.privateKey;
    _passkeyKeys = account.keys;
    _seedAddress = account.address;
    _kernel = kernel;
    // Queued the moment the account exists, before anything can mint its first
    // session (#746): whatever this creation answered IS the account.
    if (mode === "create") _setPendingPasskeyRecord({ credentialId: account.credentialId, parent: kernel.address });

    // An applied envelope means a rotation put THIS credential in charge — any
    // session this device already holds for the preserved parent predates it
    // and is dead on the server. Placed here, after the identity commit, per
    // the helper's ordering rule.
    if (portabilityRestore) {
      await _restoreAuthAfterRotation();
    } else {
      await _restoreCachedAuth();
    }

    // Not after an UNKNOWN envelope read: this login may be sitting on a fresh
    // counterfactual Kernel for an account that was really recovered, and a seed
    // derived now would belong to the wrong account. That case stays lazy.
    if (!envelopeUnknown) await _establishPasskeySeedEagerly();

    // Seed the returning-device fast path: only a never-recovered login may
    // cache (no binding, probe DEFINITIVELY empty — "unavailable" never lands
    // here), and never while offline (an offline probe can't be definitive).
    if (!hadBinding && envelopeAbsent && navigator.onLine !== false) {
      writeCachedKernelAddress("passkey", account.address, kernel.address);
    }

    // Seed the recovered-account fast path — ONLY when an on-chain owner check
    // actually AFFIRMED this credential (#166.1): either the login-time guard
    // read the owner and it matched, or the portability envelope verified it
    // (_verifyPortabilityEnvelope returns a result only on an owner match).
    // An override alone is not enough: with an errored read the guard passes
    // vacuously (silence never condemns), and the marker used to be written
    // anyway — recording a check that never ran. The cost of skipping is one
    // slow-path login next time; the cost of lying is a fast path built on it.
    if (override && (ownerAffirmed || portabilityRestore)) {
      writeVerifiedBinding("passkey", account.address, kernel.address);
    }

    _cleanupAccountListener?.();
    _cleanupAccountListener = null;

    console.debug(`[auth] passkey login (full path): ceremony ${Math.round(tCeremony - t0)}ms, total ${Math.round(performance.now() - t0)}ms`);
    return { ok: true };
  } catch (e) {
    // Log the raw fault (DOMException.name is the only thing that distinguishes
    // a cancel from a pending-request rejection from an unsupported PRF) — the
    // old copy collapsed every cause into one unactionable sentence.
    const err = e instanceof Error ? e : new Error(String(e));
    console.error(`[auth] passkey login failed (${mode}): ${err.name}: ${err.message}`, e);
    if (replacedPin !== undefined && RECORD_REFUSALS.has(err.name)) await _restoreReplacedPin(replacedPin);
    return {
      ok: false,
      error: err,
      noAssertion: err.name === "PasskeyAssertionUnavailableError",
      // The browser refused before any sheet: nothing was chosen, so no create offer.
      noSheet: (err as { noSheet?: boolean }).noSheet === true,
      // The modal's one-shot notice already explains this refusal — the flag
      // lets the button suppress a duplicate error line, not restyle it.
      orphaned: isOrphanedCredentialError(err),
      removed: err.name === "DeviceRemovedError",
      // Answered from another device without a confirmed account: the screen
      // points at "Add this device" (#746).
      otherDevice: err.name === "PasskeyFromAnotherDeviceError",
    };
  } finally {
    _busy = false;
    _loginStage = null;
  }
}

/**
 * Dispatcher: login with specified method, or show method picker.
 */
async function login(method?: "web3" | "passkey"): Promise<boolean> {
  if (method === "web3") return loginWeb3();
  if (method === "passkey") return loginPasskey();
  // No method specified — caller should show LoginModal
  return false;
}

// ---------------------------------------------------------------------------
// Deferred signing: ensureSession (lazy EIP-712 session delegation)
// ---------------------------------------------------------------------------

/**
 * Discard the stored session delegation so the next `ensureSession()` mints a
 * fresh one. Login state, identity seed and feed signer are all untouched.
 *
 * This exists for ONE case: the server rejected a delegation that every
 * client-side check still considers valid (`AuthErrorCode.SESSION_INVALID`).
 * The local checks in `restoreSession()` cover expiry, host and parent — but
 * they cannot see server-side truth (revocation, on-chain Kernel owner reads,
 * ALLOWED_HOSTS). Before this existed, that divergence wedged the client
 * permanently: it kept re-sending a delegation the server would never accept,
 * and only a manual sign-out/sign-in cleared it.
 *
 * Deliberately NOT a logout — the user keeps their identity and is at worst
 * asked to re-sign the session authorization.
 */
async function resetSession(): Promise<void> {
  // Let any in-flight mint finish first, or we would clear the blobs it is
  // about to write and leave the store holding a session the server never saw.
  if (_sessionInFlight) await _sessionInFlight.catch(() => {});
  _sessionAddress = null;
  await clearSession();
}

async function ensureSession(): Promise<boolean> {
  if (hasSession) return true;
  if (!isConnected || !_parent) return false;
  // Coalesce concurrent callers (e.g. CreatorHome firing /events/mine,
  // /sites/mine and /stripe/account-status in parallel) so the wallet
  // only ever sees a single AuthorizeSession prompt.
  if (_sessionInFlight) return _sessionInFlight;

  _busy = true;
  const parent = _parent;
  _sessionInFlight = (async () => {
    try {
      const signer = await _getSigner();
      // Kernel-backed kinds sign with the raw owner EOA (ecrecover-able) while
      // message.parent stays the Kernel — tell the local sanity check who the
      // signature should recover to. No Kernel build needed for HTTP sessions
      // any more; on-chain actions still build it lazily.
      const expectedSigner =
        _kind === "passkey"
          ? (_seedAddress ?? undefined)
          : _kind === "web3auth"
            ? (_web3authSeedAddress ?? undefined)
            : undefined;
      const { sessionAddress } = await requestSessionDelegation(parent, signer, expectedSigner);
      _sessionAddress = sessionAddress;
      // A session now exists — persist the cross-device portability envelope for
      // a recovered passkey account if it hasn't been written yet (covers device A
      // right after recovery + an already-recovered Account #2). Fire-and-forget;
      // never block the session on it.
      if (_kind === "passkey" && ACCOUNT_STACK === "safe") {
        // The record is written in this stack's format (v2); the back-fill is the Safe envelope's (and finishes a
        // marked link). Kept removals are retried here and at every passkey unlock (2b: nothing else retries them).
        void _safeBackfillEnvelope();
        void _maybeWritePasskeyRecord();
        void _retryPendingRemovals().catch(() => {});
      } else if (_kind === "passkey") {
        void _maybeBackfillPortabilityEnvelope();
        void _maybeWritePasskeyRecord();
        void _resumeUpgrade();
      }
      // The collection needs a session already here; the keys may have come first.
      _collectReceiptsSoon();
      return true;
    } catch (e) {
      console.error("[auth] session delegation failed:", e);
      return false;
    } finally {
      _busy = false;
      _sessionInFlight = null;
    }
  })();
  return _sessionInFlight;
}

// ---------------------------------------------------------------------------
// identity seed (lazy — called on first object action)
// ---------------------------------------------------------------------------

/**
 * Establish this account's identity SEED, prompting for the one deterministic
 * EIP-712 signature if it is not already on this device. True = the seed is
 * readable now (so `getIdentitySeed`, the issuing key and the encryption key all
 * resolve); false = it is not, and the caller must not proceed as if it were.
 *
 * Returns a BOOLEAN, not a key (#518). It used to hand back the ed25519 public
 * key, which no launch path signs with — the seed is the thing, and every key
 * hangs off it by KDF.
 */
async function ensureIdentitySeed(): Promise<boolean> {
  return _ensureIdentitySeed();
}

/**
 * `silent` establishes the seed with NO dialog and NO busy latch, and is only
 * ever true on the two eager paths. Web3auth: the signer is a raw secp256k1 key
 * already in memory, so the "signature" is an internal key-stretch (ethers →
 * RFC-6979) with no decision for the user to take. Passkey (#642): the seed is an
 * HKDF of the PRF output, and a silent call proceeds only when the login has just
 * put that output in memory — so the biometric already happened and was the
 * consent. It never widens WHICH kinds can establish silently: a wallet still
 * prompts, and a passkey without its PRF output in memory returns false rather
 * than start a biometric nobody asked for.
 */
async function _ensureIdentitySeed(opts: { silent?: boolean } = {}): Promise<boolean> {
  _expireUnlockIfDue();
  if (_identitySeedPresent) return true;
  if (!isConnected || !_parent) return false;
  // A silent establish must never START a ceremony. For passkey it is silent only
  // because the PRF output is already in memory; without it this would be a
  // biometric the user did not ask for.
  if (opts.silent && _kind === "passkey" && !_passkeyKeys) return false;
  if (_seedInFlight) return _seedInFlight;

  // The SILENT establish (the web3auth and passkey eager paths — see
  // _ensureIdentitySeed's doc) runs INSIDE login/restore flows that own `_busy`
  // themselves; toggling it here re-enabled the login buttons mid-flow. Only a
  // PROMPTING establish is a busy state of its own.
  const prompting = !opts.silent; // silent ⇔ the web3auth or passkey eager establish
  if (prompting) _busy = true;
  _seedInFlight = (async () => {
    try {
      // The seed is keyed by the PRF-EOA address for passkey (invariant #1), the
      // parent for every other kind. _getSeedAddress() reads the cached value;
      // restoreIdentitySeed below needs no signer, so resolve the address first.
      const seedAddr = _getSeedAddress();
      if (!seedAddr) return false;

      if (_kind === "passkey") return await _unlockPasskeySeed(seedAddr);

      // Prefer an already-stored seed over re-deriving from a fresh signature.
      // CRITICAL after recovery: the passkey credential (PRF-EOA) has rotated, so
      // a fresh requestIdentitySeed() would derive a DIVERGENT seed and clobber the
      // escrow-restored original — permanently breaking decryption of historical
      // encrypted data. Reusing the stored seed (escrow-restored, or a prior
      // derivation) also spares the user a redundant signature each session. For a
      // non-rotated credential the re-derived seed would be identical anyway, so
      // this never changes the identity — it only avoids the clobber + the prompt.
      if (await restoreIdentitySeed(seedAddr)) {
        _identitySeedPresent = true;
        return true;
      }

      // Anti-clobber guard: a RECOVERED passkey (binding present for this PRF-EOA)
      // has a ROTATED credential, so re-deriving below would produce a DIVERGENT seed
      // and permanently break decryption of its historical data. Its real seed only
      // comes from escrow/portability restore (done at login). If it's absent here,
      // return null (seed unavailable this session) rather than clobber it — login
      // should have restored it; failing soft keeps historical data recoverable once
      // the restore path runs, whereas a divergent derive would corrupt it forever.
      //
      // NOT passkey-only: a WEB3AUTH-recovered account carries the same binding and
      // the same un-re-derivable seed, and had NO guard at all — so a logout→login
      // silently derived a divergent seed and made its encrypted claim history
      // permanently undecryptable (#149). The binding is the correct signal; kinds
      // that can never carry one (web3/coinbase/local) are unaffected.
      if (await _recoveryKernelFor(seedAddr)) {
        console.error(
          "[auth] recovered account identity seed missing — refusing to re-derive a divergent seed",
        );
        return false;
      }

      // Every other kind signs `DeriveAccountKeys` with its deterministic signer.
      const silentRawKey = opts.silent && _kind === "web3auth" ? _web3authPrivateKey : null;
      const signer = silentRawKey
        ? createLocalSigner(silentRawKey, async () => true)
        : await _getSeedSigner();
      // External wallets are not under our control, so their determinism is
      // CHECKED rather than assumed — see requestIdentitySeed. Coinbase Smart
      // Wallet is included on purpose: its 1271/6492 signatures are NOT
      // reproducible, so without the check it would establish a DIFFERENT seed
      // every time and fork the account silently; with it, the wallet is refused
      // loudly at setup, which is the honest answer until CSW feeds un-park.
      await requestIdentitySeed(seedAddr, signer, {
        verifyDeterminism: _kind === "web3" || _kind === "coinbase",
      });
      _identitySeedPresent = true;
      return true;
    } catch (e) {
      console.error("[auth] holder identity derivation failed:", e);
      return false;
    } finally {
      if (prompting) _busy = false;
      _seedInFlight = null;
    }
  })();
  return _seedInFlight;
}

/**
 * Unlock a passkey account's seed (#746 fix 1): one ceremony if the PRF output is
 * not in memory, then open the copy locked under it - or, on a device that has
 * none, establish it from the PRF output (#642). Runs inside `_ensureIdentitySeed`'s
 * single flight and under its silent guard.
 *
 * Never derives for a RECOVERED credential: its seed was carried across and cannot
 * be re-derived from it; without a locked copy it comes back only through the
 * envelope at login. A divergent seed would fork every feed the account owns.
 */
async function _unlockPasskeySeed(seedAddr: string): Promise<boolean> {
  if (_unlockedSeed()) {
    _identitySeedPresent = true;
    return true;
  }
  const parent = _parent;
  if (!parent) return false;
  // Another tab may have confirmed since this one locked: its open window counts
  // here too, as it would after a reload.
  if (_seedAddress?.toLowerCase() === seedAddr.toLowerCase()) {
    const open = await restoreSilentSeed(seedAddr, parent, SEED_UNLOCK_POLICY);
    if (open) {
      if (_kind !== "passkey" || _parent !== parent) return false;
      _setUnlockedSeed(seedAddr, parent, open.seed, { restoredUntil: open.expiresAt });
      return true;
    }
  }
  await _ensurePasskeyKey();
  // `seedAddr` was read before the ceremony; if it was the parent fallback it is
  // not the PRF-EOA, and a seed stored under it would sit behind the wrong AAD.
  const keys = _passkeyKeys;
  if (!keys || _seedAddress?.toLowerCase() !== seedAddr.toLowerCase()) {
    throw new Error("Passkey PRF output unavailable for identity derivation");
  }
  let seed = await openLockedSeed(seedAddr, parent, keys.seedKek);
  if (!seed) {
    // Recovered OR added (#746): either way the seed was carried here, and this
    // passkey's own derivation would be a different account. Under Safe: derived only for
    // the account this key itself made (C6) - a carried passkey's seed comes from its copy.
    const carried =
      ACCOUNT_STACK === "safe"
        ? !(await import("./safe-signin.js")).maySafeDerivePasskeySeed(seedAddr, parent)
        : !!(await _boundKernelAddress(seedAddr));
    if (carried) {
      console.error("[auth] recovered account identity seed missing — refusing to re-derive a divergent seed");
      _seedUnavailable = "recovered-no-copy";
      return false;
    }
    seed = (await establishPasskeyIdentitySeed(seedAddr, parent, keys)).seed;
  }
  // The account may have changed while the sheet was open; its seed is not ours.
  if (_kind !== "passkey" || _parent !== parent) return false;
  _setUnlockedSeed(seedAddr, parent, seed);
  return true;
}

// ---------------------------------------------------------------------------
// Account setup — the ONE entry point every authenticated action calls
// ---------------------------------------------------------------------------

/** Run the outstanding steps in order, ticking the sheet's rail as each lands. */
async function _runAccountSetupSteps(steps: AccountSetupStep[]): Promise<boolean> {
  for (const step of steps) {
    const ok = step === "session" ? await ensureSession() : await ensureIdentitySeed();
    if (!ok) return false;
    accountSetupRequest.markDone(step);
  }
  return true;
}

/**
 * Get this account ready to act on this device: session delegation, and — when
 * the action needs the seed — the account keys. Returns false if the person
 * declined; callers must then do nothing, exactly as they did when they called
 * `ensureSession`/`ensureIdentitySeed` themselves.
 *
 * This exists because the call sites were COUNTING. They hard-coded "(1 of 2)"
 * and "(2 of 2)" step labels, which were wrong for the majority of logins: for
 * passkey and web3auth the session signature is silent, so the person saw one
 * prompt labelled "2 of 2" and no sign of a first. The number of prompts is not
 * knowable at a call site — it depends on the login kind and on what is already
 * on the device — so the decision moved to `planAccountSetup` and the narration
 * moved to the two components that can actually see a prompt happen.
 */
async function ensureAccountSetup(opts: { identity: boolean }): Promise<boolean> {
  if (!isConnected || !_parent) return false;
  const parent = _parent;
  _expireUnlockIfDue();

  const plan = planAccountSetup({
    kind: _kind,
    hasSession,
    hasSeed: hasIdentitySeed,
    identity: opts.identity,
    explainedBefore: hasExplainedAccountSetup(parent),
  });

  if (plan.steps.length === 0) return true;

  // passkey/web3auth: `SigningConfirmDialog` IS the consent, one tap. Anything
  // in front of it would be a screen explaining a screen.
  if (!plan.showSheet) return _runAccountSetupSteps(plan.steps);

  let proceed = await accountSetupRequest.request(plan);
  while (proceed) {
    if (await _runAccountSetupSteps(plan.steps)) {
      // Only remembered on success: a person who bailed out has not yet had the
      // explanation land, and meeting the popups cold next time would be worse.
      markAccountSetupExplained(parent);
      accountSetupRequest.finish();
      return true;
    }
    // A rejected popup. The sheet asks whether to retry; the earned ticks stay,
    // and the re-run short-circuits the steps that already succeeded.
    proceed = await accountSetupRequest.reportCancelled();
  }
  accountSetupRequest.close();
  return false;
}

/**
 * Ready for an everyday write - a like, a follow, the profile (#746): a session and
 * the content-feed signer. Silent while this device holds the signer, which a
 * passkey account keeps after its first unlock; otherwise the usual setup.
 */
async function ensureContentSigner(): Promise<boolean> {
  // A passkey removal is copying this account's feeds here: a save now would be lost at its flip.
  if (await _writesHeldHere()) throw new ShownError(WRITES_HELD_MESSAGE);
  return ensureAccountSetup({ identity: !(await _feedSignerIfPresent()) });
}

/**
 * The confirm before an organiser action (#746): publishing, editing or cancelling
 * an event, attendee details, broadcasts, payout settings. A passkey account
 * confirms once, then nothing until the unlock window closes (`SEED_UNLOCK_POLICY`).
 * Throws with the message to show when the person declines. Other kinds keep their
 * own gate: a wallet still asks for every signature itself.
 *
 * In the browser, so it guards a lost unlocked phone in the app, not the API: a
 * server check for money and broadcast routes is a later step.
 *
 * `holderKey`: the action will also sign as the name's holder once it finishes, in the
 * background (an event page's name, pointed after the publish). A passkey signs that
 * with the owner key, which only a passkey sheet in THIS tab puts in memory - a reload
 * reopens the seed but not it - and the tap that started the action is the one moment a
 * browser lets that sheet open. So it is asked for here: no sheet when this tab already
 * holds the key with time to spare (`holderKeyReady`), one otherwise. An added device
 * cannot sign as the holder and gets the plain confirm.
 */
async function ensureOrganiserUnlock(opts: { holderKey?: boolean } = {}): Promise<void> {
  // A passkey removal is copying this account's feeds here: anything published now would be lost at its flip. Said
  // first: mid-removal the doors may read "no" for a moment, and this is the true reason.
  if (await _writesHeldHere()) throw new ShownError(WRITES_HELD_MESSAGE);
  // Every organiser action seals to the account's current keys: under Safe only when every way into the account
  // holds them (5b4b-3), read before anything is asked. The Kernel's workspace gate (a passkey login) stays until 5e.
  await _requireDoors();
  if (_kind !== "passkey") return;
  _expireUnlockIfDue();
  if (opts.holderKey && !_deviceRole) {
    if (holderKeyReady({ ownerKeyInMemory: !!_passkeyPrivateKey, seedUnlocked: !!_unlockedSeed(), expiresAt: _unlocked?.expiresAt ?? null })) return;
    try {
      await _freshMainPasskey();
      return;
    } catch (e) {
      // Declined: an open seed still lets the action run, and the name waits for its button.
      if (_unlockedSeed()) return;
      throw e instanceof PasskeyCeremonyCancelledError && !e.noSheet ? new ShownError(_organiserLockedMessage()) : e;
    }
  }
  if (_unlockedSeed()) return;
  if (!(await ensureAccountSetup({ identity: true })) || !_unlockedSeed()) {
    throw new ShownError(_organiserLockedMessage());
  }
}

/**
 * `ensureOrganiserUnlock({ holderKey: true })`, and sure of the key: for an action the owner key must sign part-way
 * through, where going on without it would leave the action half done. Called from the tap that starts it.
 */
async function ensureOwnerUnlock(): Promise<void> {
  await ensureOrganiserUnlock({ holderKey: true });
  if (_ownerKeyHex()) return;
  if (_kind === "web3auth") throw _web3authKeyMissing();
  if (_kind === "passkey") throw new ShownError(_organiserLockedMessage());
}

/**
 * The owner key's statement naming the account's organiser key (ledger version 3). Never a ceremony from here, as it
 * runs after the publish's uploads, long past the tap: `ensureOwnerUnlock` comes first.
 */
async function signOrganiserKeyAsOwner(s: Omit<import("@woco/shared").OrganiserKeyOwnerStatement, "account">): Promise<import("@woco/shared").Hex0x> {
  const parent = _parent?.toLowerCase();
  const a = await _safeAccount();
  if (!a || a.account !== parent) throw _kind === "web3auth" ? _web3authKeyMissing() : new HolderKeyLockedError();
  return a.signOrganiserKey(s);
}

// ---------------------------------------------------------------------------
// Signing as the HOLDER (sub-ENS pointer + release)
// ---------------------------------------------------------------------------

/**
 * Sign EIP-712 typed data as the account that HOLDS this login's names —
 * `auth.parent`, which the registrar and registry check. Never the session key
 * and never the seed key: neither holds anything on chain.
 *
 *   web3              → the injected wallet, switched to the domain's chain
 *                       first (wallets refuse typed data for an inactive chain).
 *   passkey, web3auth → the Kernel's own ERC-1271 signature. While the account
 *                       is undeployed viem's smart-account wrapper makes it
 *                       ERC-6492, and the contracts' validator simulates the
 *                       deploy and accepts it — proven on Arbitrum Sepolia
 *                       2026-09-19, with the account left undeployed. The
 *                       passkey build may ask for the passkey; the click that
 *                       got here is the deliberate gesture. With `silent` it never
 *                       asks (`HolderKeyLockedError` instead): the caller's
 *                       gesture was an earlier confirm that put the key in memory
 *                       (`ensureOrganiserUnlock({ holderKey })`).
 *                       On the Safe stack: the Safe's ERC-1271 answer over a
 *                       SafeMessage (`_signAsHolderSafe`), the same gesture rules.
 *   coinbase          → refused. A Coinbase Smart Wallet signs for Base whatever
 *                       the domain says, so no signature of its can verify on
 *                       the names' chain; its holder acts by its own
 *                       transaction (Fable sponsor-key consult §11.1), which is
 *                       not built yet.
 */
async function signTypedDataAsHolder(
  typed: {
    domain: { chainId: number } & Record<string, unknown>;
    types: Record<string, Array<{ name: string; type: string }>>;
    message: Record<string, unknown>;
  },
  opts: { silent?: boolean } = {},
): Promise<string> {
  const parent = _parent;
  if (!parent) throw new Error("Sign in again first. Nothing was signed.");
  // A wallet asks for every signature itself, so it can never sign silently.
  if (opts.silent && _kind === "web3") throw new HolderKeyLockedError();
  if (_kind === "web3") {
    const [{ switchChain }, { getEthersProvider }, { JsonRpcSigner }] = await Promise.all([
      import("../payment/chains.js"),
      import("../wallet/provider.js"),
      import("ethers"),
    ]);
    await switchChain(typed.domain.chainId as Parameters<typeof switchChain>[0]);
    const signer = new JsonRpcSigner(await getEthersProvider(), parent);
    return signer.signTypedData(typed.domain, typed.types, typed.message);
  }
  if ((_kind === "passkey" || _kind === "web3auth") && ACCOUNT_STACK === "safe") return _signAsHolderSafe(typed, opts);
  if (_kind === "passkey" || _kind === "web3auth") {
    // A Kernel's ERC-1271 answer is bound to the chain it lives on. Asked to sign
    // for another chain, it would produce a signature that chain's contract can
    // never accept — so refuse here, before any passkey prompt, rather than
    // after the relay refuses it (Fable sign-off F7; `releaseRails` does the
    // same for discards).
    if (typed.domain.chainId !== KERNEL_CHAIN_ID) {
      throw new Error("This account can't sign for that network yet. Nothing was signed.");
    }
    // An ECDSA-built Kernel may predate a switch another device made: its 1271 would
    // name the uninstalled ECDSA validation. Re-read the root first (Fable sign-off SHOULD-2).
    if (_kind === "passkey" && _kernel?.sudo.kind === "ecdsa") _kernel.rootChecked = false;
    await _ensureKernelForKind(opts);
    if (!_kernel) throw new Error("Account unavailable — please sign in again. Nothing was signed.");
    const { createKernelTypedDataSigner } = await import("./kernel-account.js");
    return createKernelTypedDataSigner(_kernel.account)(typed.domain, typed.types, typed.message);
  }
  throw new Error("Signing for a domain isn't available for this sign-in method yet. Nothing was signed.");
}

/**
 * The Safe's name signature (5b4b-2, Phase 3 rule 16): the registry's two statements on Base only, checked
 * before any sheet; then the owner key, as the Kernel's build gets it - a passkey asks for its sheet unless
 * `silent` (then `HolderKeyLockedError`, never a sheet nobody tapped for), web3auth needs its key in memory.
 * Every passkey on a Safe is an owner, so no device role is refused here: the account read refuses a key
 * that is no longer listed.
 */
async function _signAsHolderSafe(typed: Parameters<typeof signTypedDataAsHolder>[0], opts: { silent?: boolean }): Promise<string> {
  const parent = _parent?.toLowerCase();
  const m = await _safe();
  m.checkSafeHolderStatement(typed);
  if (_kind === "passkey") {
    _expireUnlockIfDue();
    if (opts.silent && !(_passkeyPrivateKey && _passkeyKeys && _seedAddress)) throw new HolderKeyLockedError();
    await _ensurePasskeyKey();
  } else if (!_web3authPrivateKey) {
    throw _web3authKeyMissing();
  }
  // The account may have changed while the sheet was open: its key is not this account's.
  if (!parent || _parent?.toLowerCase() !== parent) throw new Error("Sign in again first. Nothing was signed.");
  const a = await _safeAccount();
  if (!a || a.account !== parent) throw new Error(_seedLockedMessage());
  return a.signHolder(typed);
}

// ---------------------------------------------------------------------------
// Shop spend-permission grant (passkey/Kernel only)
// ---------------------------------------------------------------------------

/**
 * Build + sudo-sign a spend-permission approval for the venue spender.
 * Wraps kernel-account.grantShopSpendPermission with the cached _kernel.
 * Returns the serialized approval blob (no private key).
 * Passkey-only — other login kinds use the per-order crypto rail instead.
 */
async function grantSpendPermission(args: {
  shopId: string;
  spenderAddress: string;
  usdcAddress: string;
  recipient: string;
  perDrawCeilingAtomic: string;
  maxDraws: number;
  validUntil: number;
}): Promise<string> {
  if (_kind !== "passkey") {
    throw new Error("Spend permissions require a passkey (Kernel) account");
  }
  await _ensureKernel();
  if (!_kernel) throw new Error("Kernel unavailable — cannot grant spend permission");
  const { grantShopSpendPermission } = await import("./kernel-account.js");
  return grantShopSpendPermission({ builtKernel: _kernel, ...args });
}

// ---------------------------------------------------------------------------
// Account recovery setup (Kernel-backed kinds: passkey + web3auth) — see
// docs/PASSKEY_RECOVERY_PLAN.md and docs/WEB3AUTH_GUARDIAN_ESCROW_HANDOVER_2026-07-02.md
// ---------------------------------------------------------------------------

/**
 * One-shot "protect this account" ceremony for a Kernel-backed user (passkey or
 * web3auth):
 *  1. install the on-chain recovery route pinned to a guardian derived from the
 *     backup wallet (sudo/passkey userOp, sponsored),
 *  2. escrow the account SEED — sealed to an X-Wing key the backup derives (a
 *     wallet by signing a fixed message, a passkey from its PRF output, #642) — so
 *     a recovered account also restores ticket decryption, its issuing identity
 *     and ownership of its content feeds (funds recovery alone cannot; §11.1).
 *     ONE secret covers all three: the encryption
 *     key, the issuing key and the feed signer are all KDFs of the seed, so there
 *     is nothing else that could go missing from the bundle.
 *
 * web3auth is included because its raw key is a `FEED_PRIVATE_KEY`-class EXTERNAL
 * config dependency: if Web3Auth ever repoints its key reconstruction, the user's
 * silent re-derivation yields a DIFFERENT seed and orphans their data. Escrow
 * restores it verbatim, closing that risk. (Not for web3 wallets:
 * re-sign IS their recovery and the parent identity is lost with the wallet.)
 *
 * The backup wallet is an EXTERNAL signer the UI connects (a normal wallet the
 * user already controls). It only ever SIGNS here — it never sends a tx. We hide
 * all of this behind "add a backup" in the UI.
 */
async function setupAccountRecovery(
  backup: {
    address: string;
    signTypedData: import("@woco/shared").EIP712Signer;
    recoveryReady?: boolean;
    /**
     * Self-describing labels for the backup-inventory manifest (Increment 3a) — the
     * signer knows only address+signer, so the UI supplies HOW the user added this
     * backup. Non-PII memory-jogs only; never a secret.
     */
    meta?: { method?: import("@woco/shared").BackupMethod; providerLabel?: string; maskedEmail?: string };
  },
  /**
   * What the panel had ALREADY read and shown the user (#505). Required, not
   * optional: the caller is the only one who knows what claim the user is acting
   * on, and a forgotten argument would silently reopen the silent-drop window
   * this guards — see `checkAddAgainstPriorProtection`.
   */
  prior: import("./guardian-hook.js").PriorProtection,
): Promise<{ guardianAddress: string; txHash: string; guardians: string[] }> {
  _refuseUntilOwnerChanges();
  if (_kind !== "passkey" && _kind !== "web3auth") {
    throw new Error("Account recovery is only available for passkey or email/social accounts");
  }
  // A passkey account backs up by linking another device that can recover it
  // (#746 step 5): every backup here escrows the seed to an email or wallet key,
  // a second door to keys its attendee data may be sealed to.
  if (_kind === "passkey") throw new Error(PASSKEY_BACKUP_MESSAGE);
  // Refuse to install a backup we could never recover FROM (e.g. a provider that
  // can derive the escrow key but cannot sign the guardian userOp). Installing it
  // would trap the user with an unrecoverable account.
  if (backup.recoveryReady === false) {
    throw new Error("This backup can't be used for recovery yet. Pick a wallet that can sign on Arbitrum.");
  }
  await _ensureKernelForKind();
  if (!_kernel) throw new Error("Account unavailable — please sign in again");
  const kernelAddress = _kernel.address;

  // The identity seed must exist to escrow it; derive it now if this is the first action.
  await ensureIdentitySeed();
  const seedAddr = _getSeedAddress();
  if (!seedAddr) throw new Error("Could not access your identity key");
  const seed = await _seedIfPresent();
  if (!seed) throw new Error("Could not access your identity key — open your dashboard once, then retry");

  const { deriveGuardianKeysForBackup, sealRecoveryBundle, openRecoveryBundle } = await import(
    "./recovery-escrow.js"
  );

  // Seal the escrow FIRST and verify it round-trips BEFORE the irreversible
  // on-chain install — so a non-deterministic backup signature (which would make
  // the bundle permanently un-openable) is caught here, with nothing committed.
  //
  // THE SEED IS THE WHOLE BUNDLE. The content-feed signer used to be escrowed
  // alongside it as a second independent secret; it is now a KDF of this seed, so
  // restoring the seed restores it byte-identically and a bundle can no longer be
  // written missing half of what an account needs.
  const secrets: Record<string, string> = { identitySeed: seed };
  // Still needed BELOW (the backup-inventory manifest is signed and sealed with
  // it), and cheap now: the seed above is already established, so this derives
  // rather than prompts.
  await _getContentFeedSigner();
  const manifestSigner = await _manifestSigner();

  // ONE guardian master (a wallet's signature, or a passkey's PRF output) derives
  // BOTH the HPKE escrow key and the SOC signer that OWNS the guardian recovery SOC
  // (§13) — no second wallet prompt.
  const gk = await deriveGuardianKeysForBackup(backup);
  const envelope = await sealRecoveryBundle({
    bundle: { version: 1, secrets },
    kernelAddress,
    role: "guardian",
    guardianPublicKeysHex: [gk.encryption.publicKeyHex],
  });

  // Determinism self-check (sec-review note #1): re-derive from a SECOND signature
  // and confirm it (a) opens the bundle to the EXACT seed AND (b) reproduces the
  // SAME SOC owner address. A non-deterministic backup signature would otherwise
  // either make the bundle un-openable or orphan the guardian SOC — caught here,
  // failing loudly at setup instead of silently at recovery time.
  const gk2 = await deriveGuardianKeysForBackup(backup);
  const check = await openRecoveryBundle({ envelope, kernelAddress, role: "guardian", guardianKeypair: gk2.encryption });
  if (check.secrets.identitySeed !== seed || gk2.socSigner.address !== gk.socSigner.address) {
    throw new Error(
      "Your backup wallet's signature isn't reproducible, so recovery couldn't be guaranteed. " +
        "Try a different backup wallet.",
    );
  }

  // Decide the on-chain write BEFORE persisting anything, so a refusal leaves no
  // trace at all (the escrow SOC below is guardian-owned and idempotent, but there
  // is no reason to write it for an add that will not happen).
  const { deriveGuardianAddress, setupRecovery, addGuardianOnChain, readRecoveryRouteNoOlderThan } =
    await import("./kernel-account.js");
  const { decideAddPath, checkAddAgainstPriorProtection, expectedGuardiansAfterAdd } = await import(
    "./guardian-hook.js"
  );
  // ONE definition of the guardian set (#161): every other path derives the
  // guardian address from the same helper, so setup and recovery cannot drift.
  // `deriveGuardianAddress` is the committing derivation — it cross-checks the
  // SDK-built account against the pure CREATE2 replay and refuses on mismatch,
  // BEFORE anything is sent, so a dependency drift can never pin an unreproducible
  // guardian. Both writes below read the registration back from the hook.
  const guardianConfig = guardianConfigForBackup(backup.address);
  const guardianAddress = await deriveGuardianAddress(guardianConfig);

  // WHICH write (#164). A route install pins the WoCo hook's set to EXACTLY this
  // guardian (replace); `addGuardian` appends to an existing WoCo-hook set. The
  // choice comes from a fresh chain read, and an unreadable route REFUSES rather
  // than guesses — guessing "install" against a WoCo-routed account would silently
  // drop every other backup. A legacy (ZeroDev-hook) route is replaced on purpose:
  // that is the upgrade, and the UI has warned that its old guardians stop working.
  // PINNED to a block no older than the last recovery write this device saw (#510),
  // and the set is read at that SAME block. Asked at "latest", this pair is exactly
  // what one lagging replica turns into a silent drop: `absent` → `install` → the
  // hook's set is REPLACED by this guardian alone. A replica behind the bound now
  // answers `unknown`, which `decideAddPath` refuses.
  const { route, set } = await readRecoveryRouteNoOlderThan(kernelAddress);
  // ... and the fresh read must also AGREE with what the panel already showed the
  // user (#505). `absent` is the dangerous answer here: it maps to `install`, which
  // pins the hook's set to exactly this guardian, and one lagging replica is enough
  // to produce it seconds after a first backup landed. A reading that retracts the
  // protection the user was just shown is a contradiction, so it refuses before any
  // write — the same stance `removeAllBackups` takes with `expectInstalled`.
  const preflight = checkAddAgainstPriorProtection({
    prior,
    routeState: route.state,
    hookKind: route.hookKind ?? "none",
    set,
  });
  if (!preflight.ok) {
    console.warn("[recovery] refusing to add a backup — chain read contradicts the panel:", preflight.detail);
    const { StaleBackupReadError } = await import("./recovery-errors.js");
    throw new StaleBackupReadError(preflight.detail);
  }

  const plan = decideAddPath({
    routeState: route.state,
    hookKind: route.hookKind ?? "none",
    set,
    guardian: guardianAddress,
  });
  if (plan.path === "refuse") throw new Error(plan.reason);
  // What the hook must hold once this lands — the value both writes read back in
  // full, so a replace that ate the other backups cannot pass as a success.
  const expectedGuardiansAfter = expectedGuardiansAfterAdd(plan, guardianAddress);

  // Persist the escrow as a GUARDIAN-owned SOC (§13) — client-signed, the platform
  // only stamps postage, so it can no longer forge or withhold it. FATAL: this IS
  // the escrow. Do it BEFORE the irreversible on-chain write so a failed write
  // aborts with nothing committed (an installed recovery route with no escrow blob
  // would leave the seed unrecoverable).
  const { uploadRecoveryEnvelopeSoc } = await import("../swarm/recovery-feed.js");
  await uploadRecoveryEnvelopeSoc({
    socSignerPrivKey: gk.socSigner.privKey,
    kernelAddress,
    envelope,
  });

  // Escrow persisted + proven recoverable → now the irreversible on-chain write.
  let txHash: string;
  if (plan.path === "append") {
    ({ txHash } = await addGuardianOnChain(_kernel, guardianAddress, { expectedGuardiansAfter }));
  } else {
    ({ txHash } = await setupRecovery(_kernel, guardianAddress, { expectedGuardiansAfter }));
    if (plan.replacesLegacy && manifestSigner) {
      // The ZeroDev hook's guardians are unreachable from now on (the route no
      // longer consults it). Retire their manifest rows so the panel stops listing
      // backups that can no longer restore this account; the new one is upserted
      // (un-retired) below. Best-effort bookkeeping — the chain already moved.
      try {
        const { retireBackupInventory } = await import("../manifest/inventory.js");
        await retireBackupInventory({
          signer: manifestSigner,
          parentAddress: kernelAddress,
        });
      } catch (err) {
        console.warn("[recovery] retiring legacy-hook backup rows failed (non-fatal):", err);
      }
      _backupInv.drop(); // whatever the upsert below does, the list has changed
    }
  }

  // Best-effort: record the user's profile name so recovery can show a
  // human-readable name ("nabil.woco.eth") instead of a hex address - the
  // profile name, never whichever name a list holds first (a site's or an
  // event's). Non-fatal: a user with no name still recovers fine (auto-find
  // shows the address).
  let label: string | undefined;
  try {
    const { ownProfileName } = await import("../sub-ens/own-names-source.js");
    const own = await ownProfileName();
    label = own.status === "ok" ? own.label ?? undefined : undefined;
  } catch {
    /* name lookup is a display nicety, never block setup on it */
  }

  // Register the platform PRESENCE hint (untrusted convenience; the guardian SOC
  // above is the source of truth). NON-FATAL — the escrow is already persisted,
  // so a hint write failing must not fail the whole protect.
  try {
    const { registerRecoveryHint } = await import("../api/recovery.js");
    const res = await registerRecoveryHint();
    if (!res.ok) console.warn("[recovery] hint registration failed (non-fatal):", res.error);
  } catch (err) {
    console.warn("[recovery] hint registration failed (non-fatal):", err);
  }

  // Auto-find: list this account in the GUARDIAN'S OWN index — a SOC owned by the
  // same guardian-derived signer as the escrow, so only the backup-wallet holder
  // can write it and nobody can compute where it lives without that wallet (#157).
  // The portal reads it back from the connected backup and confirms each listed
  // account against the chain. NON-FATAL, same as the hint: manual entry remains.
  try {
    const { upsertGuardianAccountIndex } = await import("../swarm/guardian-index-feed.js");
    const idx = await upsertGuardianAccountIndex({
      socSignerPrivKey: gk.socSigner.privKey,
      socOwnerAddress: gk.socSigner.address,
      entry: { kernelAddress, label, addedAt: Date.now() },
    });
    if (idx.status === "skipped") console.warn("[recovery] guardian index not updated (non-fatal):", idx.reason);
  } catch (err) {
    console.warn("[recovery] guardian index write failed (non-fatal):", err);
  }

  // Record this backup in the user's encrypted-to-self manifest so a signed-in
  // user can later SEE and manage their backups (Increment 3a). It holds NO
  // secrets — the sealed envelope stays in the guardian SOC; this is self-owned
  // metadata (method + provider label + guardian address + date). NON-FATAL: the
  // escrow + on-chain install already succeeded; a manifest write failing must not
  // undo a completed protect. Skipped when the feed signer is unavailable (nothing
  // to own/seal the manifest with).
  if (manifestSigner) {
    try {
      const { upsertBackupEntry } = await import("../manifest/inventory.js");
      await upsertBackupEntry({
        signer: manifestSigner,
        parentAddress: kernelAddress,
        entry: {
          method: backup.meta?.method ?? "wallet",
          providerLabel: backup.meta?.providerLabel ?? backup.meta?.method,
          guardianAddress: guardianAddress.toLowerCase(),
          addedAt: Date.now(),
          maskedEmail: backup.meta?.maskedEmail,
        },
      });
      _backupInv.drop(); // next panel read sees the new entry
    } catch (err) {
      console.warn("[recovery] backup-inventory manifest write failed (non-fatal):", err);
    }
  }

  // The guardian set is returned because it was PROVEN, not guessed: both writes
  // read the whole set back at their landing block and throw unless it matches
  // (`assertGuardianSetAfterWrite`). The panel shows this instead of re-reading a
  // chain that may still be catching up — and the next add is checked against it.
  return { guardianAddress, txHash, guardians: expectedGuardiansAfter };
}

/**
 * "Remove all backups" (#165) — thin delegation to `backup-management.ts`, which
 * owns the logic. All this does is hand over the two secrets the store holds: the
 * built Kernel that signs the sudo userOp, and the feed signer that owns the
 * encrypted-to-self manifest.
 *
 * Removal is all-or-nothing and it is NOT a replace — see backup-management.ts.
 */
async function removeAccountBackups(
  opts: { expectInstalled?: boolean } = {},
): Promise<import("./backup-management.js").RemoveBackupsOutcome> {
  _refuseUntilOwnerChanges();
  if (_kind !== "passkey" && _kind !== "web3auth") {
    throw new Error("Account recovery is only available for passkey or email/social accounts");
  }
  await _ensureKernelForKind();
  if (!_kernel) throw new Error("Account unavailable — please sign in again");

  // BEST-EFFORT, and it must stay that way. `_getContentFeedSigner` throws outright
  // for a recovered account whose escrow restore didn't happen, and for a passkey
  // with no stored seed it falls through to establishing one (a biometric prompt).
  // Letting either reach the caller would block the on-chain revoke entirely — for
  // exactly the user most likely to need it — over a cosmetic manifest update.
  const manifestSigner = await _getContentFeedSigner().then(() => _manifestSigner()).catch(() => null);

  const { removeAllAccountBackups } = await import("./backup-management.js");
  const outcome = await removeAllAccountBackups({
    kernel: _kernel,
    kernelAddress: _kernel.address,
    manifestSigner,
    expectInstalled: opts.expectInstalled,
  });
  _backupInv.drop(); // the panel must not keep listing revoked backups
  return outcome;
}

/**
 * Revoke ONE backup (#164) — thin delegation to `backup-management.ts`, handing
 * over the built Kernel (signs the sudo userOp) and the feed signer (owns the
 * manifest). Exists only for accounts whose route points at the WoCo hook; the
 * chain layer throws unless the revoke is proven by read-back.
 */
async function revokeAccountBackup(
  guardianAddress: string,
): Promise<import("./backup-management.js").RevokeBackupOutcome> {
  _refuseUntilOwnerChanges();
  if (_kind !== "passkey" && _kind !== "web3auth") {
    throw new Error("Account recovery is only available for passkey or email/social accounts");
  }
  await _ensureKernelForKind();
  if (!_kernel) throw new Error("Account unavailable — please sign in again");
  // Best-effort, same reasoning as removeAccountBackups: never let a manifest
  // signer failure block the on-chain revoke.
  const manifestSigner = await _getContentFeedSigner().then(() => _manifestSigner()).catch(() => null);
  const { revokeAccountBackup: revoke } = await import("./backup-management.js");
  const outcome = await revoke({
    kernel: _kernel,
    kernelAddress: _kernel.address,
    guardianAddress,
    manifestSigner,
  });
  _backupInv.drop(); // the panel must not keep listing the revoked backup as live
  return outcome;
}

/**
 * "Recover my account" — the irreversible portal ceremony (PASSKEY_RECOVERY_PLAN
 * §11.6). The locked-out user is on a NEW device with no session; they have only
 * their backup wallet and the lost account's address. This:
 *
 *  0. PRE-FLIGHT: decrypts the recovery escrow with the backup's derived X-Wing key
 *     BEFORE any irreversible step. Only the genuine account's envelope is sealed
 *     to this guardian (the seal key comes from an unforgeable backup signature),
 *     so a failed decrypt — wrong address typed, or a poisoned auto-find hint —
 *     aborts HERE: no passkey minted, no on-chain rotation. This decrypt is the
 *     authoritative ownership proof; the guardian-index lookup is only a hint.
 *  1. Mints a FRESH passkey on this device (its PRF-EOA = the new sudo owner).
 *  2. Has the backup-wallet guardian call `target.doRecovery` — rotating the
 *     deployed Kernel's sudo owner to the new passkey. IRREVERSIBLE; the old
 *     device's passkey is retired (proven: recovery-spike-caller-hook.ts).
 *  3. Rebuilds the Kernel at the OLD address with the NEW owner (address override)
 *     — same address ⇒ funds + on-chain identity intact.
 *  4. Re-stores the ORIGINAL identity seed (recovered in step 0) under the new
 *     identity → tickets + dashboard decryption survive (funds recovery alone
 *     cannot restore them; §11.1).
 *  5. Logs the user in as the recovered account.
 *
 * Funds-critical + irreversible: callers MUST confirm intent first. The guardian
 * config is reconstructed from the backup address (v1 = 1-of-1) and MUST match
 * what was registered at setup, or step 2 reverts at the caller hook.
 */
/** Arb Sepolia is fast, but the owner read can trail the userOp receipt by a
 *  block or two — retry briefly before declaring the rotation failed (#152). */
const ROTATION_CONFIRM_ATTEMPTS = 4;
const ROTATION_CONFIRM_DELAY_MS = 1500;

async function recoverAndRekey(args: {
  backup: import("../wallet/backup-signer.js").BackupWallet;
  targetAddress: string;
  /** Which credential becomes the new Kernel owner. "passkey" mints a fresh passkey
   *  on this device (PRF-EOA = new owner). "web3auth" runs an email/social login and
   *  its EOA becomes the new owner — the account STAYS web3auth rather than being
   *  forced to passkey (owner decision 2026-07-02). The escrow MECHANISM is
   *  credential-driven and unchanged; only the forward credential is a choice. */
  newOwnerKind?: "passkey" | "web3auth";
  /** Progress messages for the UI — emitted right before each wallet prompt so
   *  the user knows what they're approving (the guardian userOp signs an opaque
   *  hash that the wallet can't describe). */
  onProgress?: (msg: string) => void;
  /** Guardian keys the portal already derived for auto-find (#157) — ONE backup
   *  signature serves both; passing them skips a second prompt. They are
   *  re-derived here when absent (manual-entry path), exactly as before. */
  guardianKeys?: import("./recovery-escrow.js").GuardianKeys;
}): Promise<{ recoveredAddress: string; txHash: string }> {
  // Recovery is the Kernel's (guardians); Safe accounts get theirs in Phase 6.
  _refuseUntilOwnerChanges();
  const { backup, targetAddress, onProgress } = args;
  const newOwnerKind = args.newOwnerKind ?? "passkey";
  if (_busy) throw new Error("Please wait — another operation is in progress");
  // #272 — the documented premise above ("no session") is enforced, not hoped
  // for: a signed-in device recovering its own account is #245 run B, and any
  // live session would be clobbered mid-ceremony. The portal blocks with UI
  // first; this makes the invariant structural.
  if (_parent) {
    throw new Error("This device is signed in. Sign out first, then run recovery.");
  }
  if (!backup.recoveryReady || !backup.getGuardianSigner) {
    throw new Error("This backup wallet can't complete a recovery. Connect a wallet that can sign on Arbitrum.");
  }
  const target = targetAddress.toLowerCase();

  _busy = true;
  try {
    // (0) PRE-FLIGHT ownership proof: decrypt the escrow BEFORE any irreversible
    // step. ONE guardian signature derives both the SOC owner (which locates the
    // escrow) and the HPKE key (which opens it), so only the true guardian of THIS
    // account can read AND decrypt it. A wrong address or a poisoned auto-find hint
    // fails here — before a passkey is minted or the on-chain owner is rotated.
    // This is the security linchpin of recovery.
    const { deriveGuardianKeysForBackup, openRecoveryBundle } = await import("./recovery-escrow.js");
    let gk = args.guardianKeys ?? null;
    if (!gk) {
      onProgress?.("Confirm with your backup to unlock this account's data");
      gk = await deriveGuardianKeysForBackup(backup);
    }

    // Read the guardian-owned escrow SOC (owner derived LOCALLY from the backup
    // wallet — no platform signer in the loop, §13). If there is nothing to
    // restore, recovery would strand the identity seed — refuse before touching
    // the chain. What the user is told for each outcome (#228, #642, #689) lives
    // in `openEscrow`, where every branch runs under test.
    const guardianKeys = gk;
    const [{ readRecoveryEnvelopeSocResult }, { openEscrow }] = await Promise.all([
      import("../swarm/recovery-feed.js"),
      import("./escrow-read.js"),
    ]);
    const socRead = await readRecoveryEnvelopeSocResult(guardianKeys.socSigner.address, target);
    // The whole account: restored verbatim, and the feed signer, issuing key and
    // encryption key all fall back out of it — so the recovered account keeps
    // owning the feeds it wrote and the issuer identity it published under.
    const identitySeed = await openEscrow(socRead, async (envelope) => {
      const bundle = await openRecoveryBundle({
        envelope,
        kernelAddress: target,
        role: "guardian",
        guardianKeypair: guardianKeys.encryption,
      });
      if (!bundle.secrets.identitySeed) throw new Error("missing identitySeed");
      return bundle.secrets.identitySeed;
    });

    // (0b) ON-CHAIN PRE-FLIGHT: is this backup's guardian actually registered on
    // the target account? The escrow decrypt above proves the user IS the escrow
    // guardian; it says nothing about whether the on-chain install ever landed.
    // Those can diverge, because the escrow SOC is written BEFORE the irreversible
    // install in setupAccountRecovery — so a setup that failed (silently, before
    // #151) leaves an escrow that opens perfectly and a route that does not exist.
    // "Protected account found" in the portal is a SERVER hint; this is the chain.
    // Free, gasless, and it runs before a passkey is minted (#162).
    //
    // Unreadable chain is NOT a failure here: null means "could not tell", and
    // blocking a locked-out user's only way back in on an RPC blip is worse than
    // letting them proceed to the rotation, which now fails closed on its own.
    // The SAME helper setup derived the pinned address from (#161); the pure
    // derivation needs no RPC, and `recoverAccount` re-asserts that the SDK-built
    // guardian lands on this exact address before it sends anything.
    const guardianConfigForCheck = guardianConfigForBackup(backup.address);
    const { guardianAddressFor } = await import("./guardian-address.js");
    const { isGuardianRegistered } = await import("./kernel-account.js");
    const expectedGuardian = guardianAddressFor(guardianConfigForCheck);
    const registered = await isGuardianRegistered(expectedGuardian, target);
    if (registered === false) {
      throw new Error(
        "That backup isn't set up as the recovery key for this account on-chain. " +
          "Check you connected the right backup wallet and chose the right account.",
      );
    }

    // (1) New owner credential on THIS device. passkey → a fresh PRF-EOA;
    // web3auth → an email/social login whose EOA becomes the new sudo owner (the
    // account STAYS web3auth — owner decision 2026-07-02, not forced to passkey).
    // Either branch yields {newOwnerAddress, newOwnerPrivKey}; the identity seed is
    // re-homed under the new owner EOA (PRF-EOA for passkey, Web3Auth EOA otherwise).
    let newOwnerAddress: string;
    let newOwnerPrivKey: `0x${string}`;
    // Passkey branch only: the fresh credential's PRF output, which roots the
    // portability envelope this device writes after the rotation (#642).
    let newOwnerKeys: PasskeyAccountKeys | null = null;
    // #158: the minted passkey's metadata, held UNWRITTEN until the commit block.
    // Which credential this device logs in with is local state, so it is committed
    // with the other local state once the rotation is proven — not at mint time,
    // when every step between here and the commit could still abort.
    let pendingCredential: PasskeyCredentialHandle | null = null;
    // #234: set by the web3auth branch when its owner scan completed, so the
    // post-rotation tail re-scan below can pick up where the pre-scan left off.
    let ownerScanHead: bigint | undefined;
    let ownerScanIO: import("./owned-accounts-scan.js").OwnedAccountsScanIO | undefined;
    if (newOwnerKind === "web3auth") {
      onProgress?.("Log in with email or social to take ownership on this device…");
      const { loginWithWeb3Auth } = await import("./web3auth-account.js");
      const web3 = await loginWithWeb3Auth();
      newOwnerAddress = web3.address;
      newOwnerPrivKey = web3.privateKey;

      // (1b) COLLISION GUARD — a web3auth login yields ONE deterministic key per
      // identity, so this is the only path that can point an EXISTING key at a
      // DIFFERENT account. Doing so overwrites the other account's identity seed under a
      // shared AAD, which makes it both unreachable AND, later, silently openable
      // by the wrong account. See recovery-owner-collision.ts for the full chain.
      //
      // Placed here deliberately: after the login (the EOA is unknowable before it)
      // and BEFORE `recoverAccount` — the irreversible boundary. Nothing local has
      // been written at this point either, so an abort is clean and unlimited-retry.
      const { decideOwnerCollision } = await import("./recovery-owner-collision.js");
      const { readCounterfactualOwner, counterfactualKernelOf } = await import("./kernel-account.js");
      // Every local read is caught: a FAILED read must reach the predicate as
      // "could not tell", never as "clean". Only the seed read has a destructive
      // consequence if misjudged, but a raw throw from any of them would abort with
      // an unactionable error instead of the guard's own message.
      const localOrNull = async <T,>(read: () => Promise<T> | T): Promise<T | null> => {
        try {
          return await read();
        } catch {
          return null;
        }
      };
      let identitySeedPresent: boolean | null;
      try {
        identitySeedPresent = !!(await restoreIdentitySeed(newOwnerAddress));
      } catch {
        identitySeedPresent = null; // read FAILED — not evidence that the slot is free
      }
      const counterfactualAddress = await counterfactualKernelOf(newOwnerAddress);
      const evidence = {
        newOwnerEoa: newOwnerAddress,
        targetKernel: target,
        existingBinding: (await localOrNull(() => _recoveryKernelFor(newOwnerAddress))) ?? undefined,
        identitySeedPresent,
        cachedKernel: await localOrNull(() => readCachedKernelAddress("web3auth", newOwnerAddress)),
        verifiedBinding: await localOrNull(() => readVerifiedBinding("web3auth", newOwnerAddress)),
        counterfactualAddress,
        counterfactualOwner: await readCounterfactualOwner(newOwnerAddress),
      };
      let verdict = decideOwnerCollision(evidence);
      // (1c) CROSS-DEVICE (#234). Local evidence is per-device and the point-read
      // is per-counterfactual; neither can see an account this credential
      // RECOVERED on another device, which lives at a preserved address. The
      // validator's OwnerRegistered log can, so it is scanned — only once the
      // cheaper evidence has allowed (a full scan is pages of eth_getLogs), only
      // on this branch (a fresh passkey cannot pre-own anything), and it FAILS
      // CLOSED: an incomplete scan blocks with the passkey route as the way out.
      // The target and the credential's own counterfactual are excluded — the
      // repair path and rule (0b) already judge those.
      if (verdict.status !== "block") {
        onProgress?.("Checking this sign-in for other accounts on-chain — this can take a minute or two…");
        const { scanOwnedAccounts, buildOwnedAccountsScanIO } = await import("./owned-accounts-scan.js");
        const scanIO = await buildOwnedAccountsScanIO(newOwnerAddress);
        const scan = await scanOwnedAccounts({
          eoa: newOwnerAddress,
          exclude: [target, counterfactualAddress],
          io: scanIO,
          onPage: (d, n) => onProgress?.(`Checking this sign-in for other accounts on-chain… ${d}/${n}`),
        });
        verdict = decideOwnerCollision({ ...evidence, ownedAccountsScan: scan });
        if (scan.status !== "unknown") {
          ownerScanHead = scan.head;
          ownerScanIO = scanIO;
        }
      }
      if (verdict.status === "block") {
        console.warn("[auth] recovery refused — owner collision:", verdict.reason);
        // Drop the Web3Auth session, or the advice in the message is a lie: the SDK
        // silently re-adopts a rehydrated session without showing the picker, so
        // every retry would return the SAME identity and the user could never
        // actually "use a different email". Best-effort — failing to log out must
        // not replace the guard's message with a logout error.
        try {
          const { logoutWeb3Auth } = await import("./web3auth-account.js");
          await logoutWeb3Auth();
        } catch (e) {
          console.warn("[auth] could not clear the Web3Auth session after a refused recovery:", e);
        }
        throw new Error(verdict.userMessage);
      }
    } else {
      onProgress?.("Create a new passkey on this device…");
      // UNPINNED (#158). The new owner address is the PRF-EOA, so the passkey must
      // exist before the rotation; making it this device's login credential must
      // not, or a later abort strands the pin on an account nobody owns.
      const fresh = await createPasskeyAccountUnpinned();
      newOwnerAddress = fresh.address; // PRF-EOA == ECDSA sudo owner of the rebuilt Kernel
      newOwnerPrivKey = fresh.privateKey;
      newOwnerKeys = fresh.keys;
      pendingCredential = fresh.credential;
    }
    const newSeedAddress = newOwnerAddress;

    // Declared out here because the commit block below needs both, and the block
    // that produces them is now scoped by the log-and-rethrow guard.
    let txHash: string;
    let kernel: BuiltKernel;
    // Everything from here to the commit block is abortable, and on the passkey
    // branch an abort leaves ONE thing behind that no code can clean up: the
    // resident passkey now sitting in the user's authenticator. Name it in the log
    // so a support conversation can identify the stray credential, and rethrow
    // untouched — the messages below are written for the user and several of them
    // (not-effective vs unconfirmed) are deliberately not interchangeable.
    try {
      // (2) Guardian (backup wallet) calls doRecovery → rotate sudo to the new owner.
      onProgress?.("Approve in your backup wallet to move this account to your new sign-in…");
      const guardianSigner = await backup.getGuardianSigner();
      const { recoverAccount } = await import("./kernel-account.js");
      const rotated = await recoverAccount({
        targetAddress: target,
        // The SAME config object the pre-flight derived `expectedGuardian` from —
        // reconstructing it separately here is how setup-time and recovery-time
        // guardian addresses could silently diverge (#161).
        guardianConfig: guardianConfigForCheck,
        guardianSigners: [guardianSigner],
        newOwnerAddress,
      });
      txHash = rotated.txHash;
      const blockNumber = rotated.blockNumber;

      // (2b) POST-CONDITION: prove on-chain that the owner actually rotated, before
      // ANY irreversible local commit below. The old `kernel.address !== target`
      // assertion could not do this — buildKernelFromPrivateKey passes the address
      // override straight through to createKernelAccount, so it compared `target`
      // to itself and was true whatever happened on-chain (#152). A userOp that is
      // included but reverts now throws in sendSudoUserOp (#151); this catches the
      // rest (wrong validator, a rotation that landed elsewhere, chain reorg).
      //
      // Fails CLOSED, including on an unreadable chain: nothing has been committed
      // at this point, so refusing costs the user a retry, whereas proceeding
      // wrongly tells them "you're back in" and invites them to discard the old
      // device that still holds the only working credential. That claim is true of
      // local state on BOTH branches since #158 moved the credential pin into the
      // commit block; the single thing a refusal here cannot take back is the
      // resident passkey the authenticator now holds, which owns no account and
      // which the user can delete.
      // The message it fails with is NOT interchangeable (#226). `readKernelEcdsaOwner`
      // returns null for BOTH "the owner is someone else" and "the read threw", so the
      // original text — "your account has NOT been changed" — asserted a fact it had
      // never observed. Said to the one user whose old credential may have just been
      // retired on-chain, it is the worst possible advice: it tells them to keep using
      // a dead sign-in and stop retrying, when a retry is exactly what heals it (the
      // escrow, the guardian registration and doRecovery all survive).
      //
      // So the two answers are kept apart. `removeAllBackups` already does this —
      // "did not take effect" vs "couldn't confirm; it may well have worked".
      onProgress?.("Confirming the change on-chain…");
      // PINNED to the block the rotation landed in (#236) — the removeAllBackups
      // precedent, now plumbed through recoverAccount. Reaching this loop at all
      // means the userOp receipt SUCCEEDED (#151 throws on included-but-reverted),
      // so at "latest" the common way to see a non-matching owner was a replica
      // lagging the receipt — and the user was then told "this account still has
      // its previous sign-in" about a rotation that landed. A pinned replica that
      // lacks the block errors instead (→ "unconfirmed", retried below), and a
      // pinned ANSWER is immutable block state — final either way, judged by
      // rotation-confirm.ts. Only errored reads are worth the remaining attempts.
      const { readKernelEcdsaOwnerStrict } = await import("./kernel-account.js");
      const { judgeRotationRead, rotationReadIsFinal } = await import("./rotation-confirm.js");
      let verdict: import("./rotation-confirm.js").RotationReadVerdict = "unconfirmed";
      for (let attempt = 0; attempt < ROTATION_CONFIRM_ATTEMPTS; attempt++) {
        verdict = judgeRotationRead(
          await readKernelEcdsaOwnerStrict(target, blockNumber),
          newOwnerAddress,
        );
        if (rotationReadIsFinal(verdict, blockNumber !== undefined)) break;
        if (attempt < ROTATION_CONFIRM_ATTEMPTS - 1) {
          await new Promise((r) => setTimeout(r, ROTATION_CONFIRM_DELAY_MS));
        }
      }
      if (verdict !== "confirmed") {
        throw new Error(
          verdict === "not-effective"
            ? // The chain answered — at the rotation's own block, when pinned —
              // and named somebody else. The only case that justifies telling
              // the user nothing changed.
              "The recovery didn't take effect — this account still has its previous sign-in. " +
                "Keep using your existing sign-in, and try recovering again."
            : // Nobody could answer. It may have worked. Say so, and send them
              // back to the portal rather than back to a sign-in that might be dead.
              "We couldn't confirm the change on-chain — it may well have gone through. " +
                "Don't assume either way: run recovery again and it will pick up wherever it landed.",
        );
      }

      // The rotation is confirmed at `blockNumber`, and it went THROUGH the recovery
      // route — so the route provably existed at that block. This device is about to
      // become the account's own device (step 5 logs in as it), and its recovery panel
      // must not then be told "no backup" by a replica standing before this point
      // (#510). A lower bound, recorded the moment it is proven.
      if (blockNumber !== undefined) {
        const { rememberLandingBlock } = await import("./recovery-landing-block.js");
        rememberLandingBlock(target, blockNumber);
      }

      // (2c) TAIL RE-SCAN (#234). Both devices can scan clean and both rotate —
      // window = scan duration + inclusion + log-index lag, and no client-side
      // design closes it without an on-chain mutex. It is made LOUD instead: one
      // cheap page from the pre-scan head (minus a reorg margin) to now. A collision
      // found here cannot be un-rotated, but NOTHING local has been written yet
      // (structurally so on either branch since #158, not just on this one), so
      // the client refuses to commit, says so plainly, and routes the user to
      // re-recover this account onto a fresh passkey — the rotation that just landed
      // is itself the event that proves the collision. Fails closed like the pre-scan.
      if (newOwnerKind === "web3auth" && ownerScanHead !== undefined && ownerScanIO) {
        onProgress?.("Re-checking this sign-in on-chain…");
        const { scanOwnedAccounts, OWNER_SCAN_REORG_MARGIN } = await import("./owned-accounts-scan.js");
        const { counterfactualKernelOf } = await import("./kernel-account.js");
        const tail = await scanOwnedAccounts({
          eoa: newOwnerAddress,
          exclude: [target, await counterfactualKernelOf(newOwnerAddress)],
          io: ownerScanIO,
          fromBlock: ownerScanHead - OWNER_SCAN_REORG_MARGIN,
        });
        if (tail.status === "collision") {
          console.warn("[auth] post-rotation owner scan found a collision:", tail.kernels);
          throw new Error(
            "Another recovery used this same sign-in while this one was running, so it now opens " +
              "two accounts. Nothing was saved on this device. To keep the accounts apart, run " +
              "recovery for this account again and choose \"Passkey on this device\".",
          );
        }
        if (tail.status === "unknown") {
          console.warn("[auth] post-rotation owner scan did not complete:", tail.reason);
          throw new Error(
            "We couldn't re-check this sign-in on-chain after the change — it may well have gone " +
              "through. Nothing was saved on this device. Run recovery again and it will pick up " +
              "wherever it landed.",
          );
        }
      }

      // (3) Rebuild the Kernel at the OLD address with the NEW owner key.
      const { buildKernelFromPrivateKey } = await import("./kernel-account.js");
      kernel = await buildKernelFromPrivateKey(newOwnerPrivKey, { address: target });
    } catch (e) {
      if (pendingCredential) {
        console.warn(
          "[auth] recovery aborted after the passkey was created — credential",
          pendingCredential.credentialId,
          "is resident in this authenticator and owns no account; it was never pinned as this device's login.",
        );
      }
      throw e;
    }

    // (4) Establish the session as the recovered account (mirrors loginPasskey,
    // but pinned to the preserved address with the escrow-restored identity seed).
    // Clear any stale auth on this device FIRST — it drops the cached SESSION,
    // which belongs to whatever account was here before. (Same-account recovery
    // is the case it deliberately skips; `resetSession` below is what covers it.)
    onProgress?.("Restoring your tickets and history…");
    await _clearStaleAuthForSwitch(target);

    // THE BINDING GOES FIRST (#230). It is the record every other write keys off:
    // from it, `init` and the login paths rebuild at the preserved address, honour
    // the anti-divergence guards, and back-fill the portability envelope. Every
    // write below is recoverable from the binding; NOTHING recovers the binding.
    //
    // It used to be last. A tab killed between the KV writes and this line left a
    // device claiming the preserved address with no binding: HTTP auth still passed
    // (the server checks the on-chain owner), but every on-chain action threw a
    // Kernel-address mismatch, and the next full login landed in the counterfactual
    // and cached it — because the envelope back-fill requires the binding that was
    // never written. Writing it first makes a half-finished commit heal instead.
    await _putRecoveryBinding(newSeedAddress, target);
    // The escrow-restored seed re-derives the ORIGINAL feed signer, so the
    // recovered account keeps ownership of its existing content feeds rather than
    // deriving a new address from the rotated credential — by construction, with
    // no second secret to store and no way for the two to fall out of step.
    // AFTER _clearStaleAuthForSwitch, which clears it.
    if (newOwnerKind === "passkey" && newOwnerKeys) {
      await storeLockedSeed(newSeedAddress, target, identitySeed, newOwnerKeys.seedKek);
    } else {
      await storeIdentitySeed(newSeedAddress, identitySeed);
    }
    // The primary-login pin (#158), passkey branch only. It sits HERE, between the
    // seed and AUTH_KIND, because `init()` requires the pin AND the parent address
    // AND the seed address together: writing it in this order means that three-way
    // requirement can only ever become satisfiable once the binding and the seed
    // are already down. A death before this line is healed by the next sign-in,
    // which is discoverable and rewrites the pin itself.
    if (pendingCredential) await pinPasskeyCredential(pendingCredential);
    // Its record (#746), written once a session exists: without one, a sign-in with
    // this new passkey from another device - a security key always is - is refused.
    if (pendingCredential) _setPendingPasskeyRecord({ credentialId: pendingCredential.credentialId, parent: target });
    await putKV(StorageKeys.AUTH_KIND, newOwnerKind as AuthKind);
    await putKV(StorageKeys.PARENT_ADDRESS, target);
    await putKV(StorageKeys.SEED_ADDRESS, newSeedAddress);
    // Cross-device portability (passkey only): `_maybeBackfillPortabilityEnvelope`
    // writes a PRF-sealed envelope on the first `ensureSession` after this ceremony,
    // so a passkey-recovered account can be re-opened on a THIRD device. A web3auth
    // owner has no PRF channel, so its envelope is not written — re-opening a
    // web3auth-recovered account on a new device means re-running the portal (the
    // web3auth key + guardian escrow are reproducible, so that always works).
    _kind = newOwnerKind;
    _parent = target;
    if (newOwnerKind === "web3auth") {
      _web3authPrivateKey = newOwnerPrivKey;
      _web3authSeedAddress = newSeedAddress;
      _passkeyPrivateKey = null;
      _passkeyKeys = null;
    } else {
      _passkeyPrivateKey = newOwnerPrivKey;
      _passkeyKeys = newOwnerKeys;
      _web3authPrivateKey = null;
      _web3authSeedAddress = null;
    }
    _seedAddress = newSeedAddress;
    _kernel = kernel;
    // Mark the escrow-restored seed present so the dashboard decrypts immediately
    // and ensureIdentitySeed short-circuits (never re-derives a divergent seed from
    // the rotated credential).
    if (newOwnerKind === "passkey") {
      _setUnlockedSeed(newSeedAddress, target, identitySeed);
    } else {
      _identitySeedPresent = !!(await restoreIdentitySeed(newSeedAddress));
    }

    // Kill the session the rotation just invalidated — LAST, immediately before
    // the restore that would otherwise resurrect it (client-side twin of #200's
    // server-side revocation gap; left alive, `ensureSession` short-circuits on
    // it and the portability envelope is never written, #245). Placed HERE, not
    // before the commit block: clearing early makes `hasSession` false while
    // `_kind`/`_parent`/the credential fields still hold the OLD identity, and
    // `ensureSession` has no `_busy` gate — so any concurrent caller would mint
    // a delegation signed by the rotated-out owner (dead on arrival server-side,
    // and re-attached below because the parent matches), and its `finally` would
    // clear THIS ceremony's `_busy` latch. The invalidate-then-restore pair is
    // shared with the portability-apply login (#260) — see the helper's doc.
    await _restoreAuthAfterRotation();

    return { recoveredAddress: target, txHash };
  } finally {
    _busy = false;
  }
}

// ---------------------------------------------------------------------------
// Upgrading an email account to a passkey (#746). The flow lives in the lazily
// loaded upgrade-to-passkey.ts; only what needs this store's state is here.
// ---------------------------------------------------------------------------

/** This device prepared an upgrade to `passkey` for `parent`, and the account's owner is still
 *  the email key that upgrade started from - not another device's passkey, not a recovery (#746). */
function _upgradeUnfinishedFor(passkey: string, parent: string, owner: string): boolean {
  try {
    const m = parseUpgradeMarker(globalThis.localStorage?.getItem(upgradeMarkerKey(parent)));
    return !!m && m.stage === "prepared" && m.passkey === passkey.toLowerCase() && owner.toLowerCase() === m.emailKey;
  } catch {
    return false;
  }
}

/** End an email sign-in whose account opens with a passkey now (#746). */
/** Who is signed in to Web3Auth, and the guard's tag for them (#1051); null = unknown. */
async function _currentEmailIdentity(): Promise<{ tag: string; identity: Web3AuthIdentity } | null> {
  const { currentWeb3AuthIdentity } = await import("./web3auth-account.js");
  const current = await currentWeb3AuthIdentity();
  if (!current) return null;
  return { tag: await identityTag(current.identity, current.project), identity: current.identity };
}

/** Best effort, never in the way of a sign-in: give a returning device its reference. */
function _recordEmailIdentityIfAbsent(eoa: string, kernel: string): void {
  void (async () => {
    try {
      const who = await _currentEmailIdentity();
      if (who && !readIdentityRecord(who.tag)) writeIdentityRecord(who.tag, { eoa, kernel, identity: who.identity });
    } catch (e) {
      console.warn("[auth] could not record this email sign-in's identity:", e);
    }
  })();
}

/**
 * A person this device knows signed in with a DIFFERENT key (#1051). Nothing has been
 * opened or written. End the Web3Auth session (or the next tap re-adopts it silently)
 * and say what happened; the evidence goes to the console only.
 */
async function _refuseChangedEmailKey(eoa: string, known: IdentityRecord, identity: Web3AuthIdentity): Promise<Error> {
  try {
    const { logoutWeb3Auth } = await import("./web3auth-account.js");
    await logoutWeb3Auth();
  } catch (e) {
    console.warn("[auth] could not clear the Web3Auth session after a changed-key refusal:", e);
  }
  console.error("[auth] KEY CHANGED for a known email sign-in - refused before opening any account (#1051):", {
    was: known.eoa,
    now: eoa.toLowerCase(),
    account: known.kernel,
    connection: identity.authConnection,
    connectionIdThen: known.authConnectionId ?? null,
    connectionIdNow: identity.authConnectionId ?? null,
  });
  postOrphanedCredentialNotice("web3auth", undefined, KEY_CHANGED_MESSAGE);
  return new OrphanedCredentialError("web3auth", known.kernel, KEY_CHANGED_MESSAGE);
}

async function _refuseUpgradedEmailLogin(eoa: string, kernel: string, passkey: string | null): Promise<Error> {
  // The Kernel's own caches; a Safe sign-in keeps none (and touches no Kernel slot).
  if (ACCOUNT_STACK === "kernel") {
    clearCachedKernelAddress("web3auth", eoa);
    clearVerifiedBinding("web3auth", eoa);
  }
  // Drop the Web3Auth session, or the next tap re-adopts it without asking.
  try {
    const { logoutWeb3Auth } = await import("./web3auth-account.js");
    await logoutWeb3Auth();
  } catch (e) {
    console.warn("[auth] could not clear the Web3Auth session after an upgraded-account refusal:", e);
  }
  console.warn("[auth] this email key is off the account's list - it opens with a passkey now:", kernel);
  postOrphanedCredentialNotice("web3auth", undefined, UPGRADED_TO_PASSKEY_MESSAGE);
  return new OrphanedCredentialError("web3auth", passkey ?? kernel, UPGRADED_TO_PASSKEY_MESSAGE);
}

/**
 * An email key whose account was upgraded to a passkey elsewhere (#746) signs sessions
 * the server refuses. One read decides: an email key is never put on a co-owner list,
 * so "not on it" cannot be a replica behind an add. Ends this session with the words.
 */
function _verifyEmailKeyInBackground(kernel: string, eoa: string): void {
  void (async () => {
    try {
      const { readKernelSignerFor, NOT_ON_LIST } = await import("./kernel-account.js");
      if ((await readKernelSignerFor(kernel, eoa)) !== NOT_ON_LIST) return;
      clearCachedKernelAddress("web3auth", eoa);
      clearVerifiedBinding("web3auth", eoa);
      const still =
        _kind === "web3auth" &&
        _web3authSeedAddress?.toLowerCase() === eoa.toLowerCase() &&
        _parent?.toLowerCase() === kernel.toLowerCase();
      if (!still) return;
      _postAuthNotice(UPGRADED_TO_PASSKEY_MESSAGE);
      await logout({ force: true });
    } catch {
      /* transient - the next sign-in, or the next refused session, checks again */
    }
  })();
}

/** A freshly signed session was refused too (api/client.ts): for an email account
 *  that may mean it was upgraded to a passkey on another device (#746). */
function onSessionRejected(): void {
  // Under Safe either kind's key may be off its account: the check runs at once (C4).
  if (ACCOUNT_STACK === "safe") return _safeCheckSoon({ force: true });
  if (_kind === "web3auth" && _parent && _web3authSeedAddress) _verifyEmailKeyInBackground(_parent, _web3authSeedAddress);
}

/**
 * What the upgrade flow (upgrade-to-passkey.ts) borrows from this store: its state,
 * and the steps that write its private fields. Everything else is in the flow.
 */
function _upgradeHost(): import("./upgrade-to-passkey.js").UpgradeStoreHost {
  return {
    emailAccount: () =>
      _kind === "web3auth" && _parent && _web3authSeedAddress
        ? { parent: _parent.toLowerCase(), emailKey: _web3authSeedAddress.toLowerCase(), keyReady: !!_web3authPrivateKey }
        : null,
    passkeyAccount: () =>
      _kind === "passkey" && _parent && _seedAddress
        ? { parent: _parent.toLowerCase(), passkey: _seedAddress.toLowerCase(), hasSession: !!_sessionAddress }
        : null,
    keyMissing: _web3authKeyMissing,
    ensureSession,
    oldSeed: async () => (_kind === "web3auth" && (await _ensureIdentitySeed({ silent: true })) ? _seedIfPresent() : null),
    removeBackups: async () => {
      await removeAccountBackups();
    },
    putBinding: _putRecoveryBinding,
    clearBinding: _clearRecoveryBinding,
    readSignerFor: async (kernel, eoa) => (await import("./kernel-account.js")).readKernelSignerFor(kernel, eoa),
    emailKernel: async () => {
      await _ensureKernelForWeb3Auth();
      const kernel = _kernel;
      if (!kernel) throw new Error(WEB3AUTH_KEY_GONE_MESSAGE);
      const k = await import("./kernel-account.js");
      return {
        readKernelRoot: (at) => k.readKernelRoot(at),
        readKernelSignerFor: (at, eoa) => k.readKernelSignerFor(at, eoa),
        setCoOwners: (root, signers) => k.setCoOwners(kernel, root, signers),
      };
    },
    adoptPasskey: async (marker, live, confirmed) => {
      const { parent, passkey } = marker;
      await _putRecoveryBinding(passkey, parent);
      // An Undo in another tab may have dropped it; this tab still holds it (Fable sign-off).
      if (live) await storeLockedSeed(passkey, parent, live.seed, live.keys.seedKek);
      await pinPasskeyCredential(marker.credential);
      await putKV(StorageKeys.AUTH_KIND, "passkey" as AuthKind);
      await putKV(StorageKeys.PARENT_ADDRESS, parent);
      await putKV(StorageKeys.SEED_ADDRESS, passkey);
      _kind = "passkey";
      _parent = parent;
      _seedAddress = passkey;
      _deviceRole = false;
      _passkeyPrivateKey = live?.privateKey ?? null;
      _passkeyKeys = live?.keys ?? null;
      _web3authPrivateKey = null;
      _web3authSeedAddress = null;
      _web3authKeyRetrying = false;
      _kernel = null;
      _unlocked = null;
      _feedSignerCache = null;
      _feedSignerAddressMemo = null;
      if (live) _setUnlockedSeed(passkey, parent, live.seed);
      if (confirmed) writeVerifiedBinding("passkey", passkey, parent);
    },
    finalizeDeps: () => ({
      tombstoneEmailKey: (emailKey, parent, passkey) => writeOrphanTombstone("web3auth", emailKey, { kernel: parent, owner: passkey }),
      wipeOldSeed: (emailKey) => clearIdentitySeed(emailKey),
      forgetEmailLogin: async (emailKey) => {
        clearCachedKernelAddress("web3auth", emailKey);
        clearVerifiedBinding("web3auth", emailKey);
        await _clearRecoveryBinding(emailKey);
      },
      queuePasskeyRecord: (credentialId, parent) => _setPendingPasskeyRecord({ credentialId, parent }),
    }),
    endEmailSession: async () => {
      try {
        const { logoutWeb3Auth } = await import("./web3auth-account.js");
        await logoutWeb3Auth();
      } catch (e) {
        // The tombstone refuses that session here anyway; the chain refuses it everywhere.
        console.warn("[auth] could not end the Web3Auth session after the upgrade:", e);
      }
      await _restoreAuthAfterRotation();
    },
    feedKeyIfPresent: () => _getContentFeedSignerIfPresent(),
    resumeLater: () => void ensureSession().then((ok) => (ok ? _resumeUpgrade() : undefined)),
  };
}

/** The flow's two modules, registered by the main app (main.ts) - never imported here,
 *  so the deployed-site builds that share this store do not carry them. */
type UpgradeModules = [typeof import("./upgrade-to-passkey.js"), typeof import("./upgrade-to-passkey-live.js")];
let _upgradeModules: (() => Promise<UpgradeModules>) | null = null;
function registerUpgradeFlow(load: () => Promise<UpgradeModules>): void {
  _upgradeModules = load;
}

async function _upgradeFlow() {
  if (!_upgradeModules) throw new Error("Upgrading to a passkey isn't available here - open WoCo to do it.");
  const [flow, live] = await _upgradeModules();
  const host = _upgradeHost();
  return { flow, host, io: live.liveUpgradeIO(host) };
}

/**
 * Upgrade this email or Google account to a passkey, in place (#746): starts one, or
 * picks up the one this device prepared. Resolves once the account opens with the
 * passkey; throws the words to show. Irreversible once the op lands - callers confirm.
 */
let _upgradeInFlight: Promise<void> | null = null;
function upgradeToPasskey(opts: { onProgress?: (msg: string) => void } = {}): Promise<void> {
  if (!_upgradeInFlight) {
    // Under Safe: the one press (5b4b-3 PR 3b). The Kernel's swap path is unchanged until 5e.
    _upgradeInFlight = (OWNER_CHANGES ? _upgradeFlow().then(({ flow, host, io }) => flow.runUpgrade(host, io, opts.onProgress)) : _onePress(opts.onProgress))
      .finally(() => {
        _upgradeInFlight = null;
      });
  }
  return _upgradeInFlight;
}

let _onePressRunning = $state(false);
let _onePressNotice = $state<string | null>(null);

/** The one press with its state for the screen: running, and the words of a stop made after this device switched. */
async function _onePress(onProgress?: (msg: string) => void): Promise<void> {
  _onePressRunning = true;
  _onePressNotice = null;
  const account = _parent?.toLowerCase() ?? null;
  try {
    await _upgradeToPasskeySafe(onProgress);
  } catch (e) {
    // Past the switch the card that started it is gone (this sign-in is a passkey now): the gate shows the words.
    if (_kind === "passkey" && _parent?.toLowerCase() === account && e instanceof ShownError) _onePressNotice = e.message;
    throw e;
  } finally {
    // The organiser gate is held up while this runs (the switch makes the doors read "checking" for the new key): let
    // go of it only on the doors' fresh answer for the sign-in the press left (Fable 3b sign-off R2).
    if (_kind === "passkey" && _parent?.toLowerCase() === account) await _confirmDoors({ fresh: true }).catch(() => false);
    _onePressRunning = false;
  }
}

/**
 * Whether this sign-in is offered the one press (5b4b-3 PR 3b rule 6.1), read FRESH: its email sign-in alone on the
 * account, which it made, at generation 0, and the account unlocked (its add is a paid op). For the card, and again
 * by the press before anything is asked. Under the Kernel the card plans its own (`planUpgrade`).
 */
async function onePressOffer(): Promise<import("./one-press.js").OnePressOffer> {
  const [m, { isPasskeySupported }] = await Promise.all([import("./one-press.js"), import("./passkey-account.js")]);
  const who = _safeWho();
  if (ACCOUNT_STACK !== "safe" || !who) return { kind: "unavailable", reason: m.ONE_PRESS_READ_FAILED_MESSAGE };
  const boxKey = _holdsBoxSeed();
  if (boxKey) return m.onePressOffer({ boxKey, owners: [], self: who.key, selfMadeIt: false, seedVerdict: "ok", unlocked: true, passkeySupported: true });
  // The email sign-in's seed is made silently (no prompt for this kind); without it no key verdict can be read.
  await ensureAccountSetup({ identity: true }).catch(() => false);
  const [doors, seedVerdict, unlocked] = await Promise.all([
    (async () => (await _safe()).readSafeDoors(await _safeReader(), who.account, who.key, false, _ringEntries))(),
    _seedOnlyKeys({ fresh: true }),
    (async () => {
      const { getGateStatus } = await import("../api/attendee-gate.js");
      const g = await getGateStatus().catch(() => null);
      return m.unlockedByGate(g?.ok && g.data ? g.data : null);
    })(),
  ]);
  // Answered for another sign-in (signed out, or into another account meanwhile): read again, never shown for this one.
  const now = _safeWho();
  if (now?.account !== who.account || now.key !== who.key) return { kind: "unavailable", reason: m.ONE_PRESS_READ_FAILED_MESSAGE };
  return m.onePressOffer({
    boxKey,
    owners: doors === "error" ? "error" : doors.removal.owners,
    self: who.key,
    selfMadeIt: doors !== "error" && doors.removal.creator === who.key,
    seedVerdict,
    unlocked,
    passkeySupported: isPasskeySupported(),
  });
}

/**
 * "Upgrade to a passkey" under Safe - the one press (5b4b-3 PR 3b; Fable PR 3 design consult Q6): the email sign-in
 * adds a passkey, the new passkey answers once more and must give the same key, this device switches to it, and from
 * it the email sign-in is turned off. The order and the stops are `runOnePress`'s (tested there); these are its steps.
 */
async function _upgradeToPasskeySafe(onProgress?: (msg: string) => void): Promise<void> {
  const m = await import("./one-press.js");
  const who = _safeWho();
  const emailKey = who?.key ?? null;
  const outs = _signOuts;
  // Each step runs only while this account is signed in the way the last one left it: a sign-out or another account
  // stops the press there.
  const stillOn = (key: string | null) => {
    const now = _safeWho();
    return _signOuts === outs && !!who && !!key && now?.account === who.account && now.key === key.toLowerCase();
  };
  let passkey: string | null = null;
  await m.runOnePress<AddedHere & { address: string }, import("./device-link.js").LinkingPasskey>(
    {
      offer: () => onePressOffer(),
      add: async (step) => {
        const r = await _addPasskeyHere(step);
        if (!stillOn(emailKey)) throw new m.OnePressStoppedError();
        return { ...r, address: r.passkey.address.toLowerCase() };
      },
      answerAgain: async (a) => {
        // By its credential, never pinned: the pin moves only once this device has switched to it.
        const pk = await import("./passkey-account.js");
        const material = await pk
          .restorePasskeyAccount({
            retryDiscoverable: false,
            credential: pk.passkeyHandleOnThisOrigin(a.passkey.credentialId, a.passkey.provider),
          })
          .catch((e: unknown) => {
            // An answer with no usable secret proves it cannot open the account: a mismatch, taken back (Fable 3b N2).
            throw e instanceof pk.PasskeyPrfUnsupportedError || e instanceof pk.PasskeyBadPrfLengthError ? new m.OnePressNoSecretError(e) : e;
          });
        return { ...material, credentialId: a.passkey.credentialId, attachment: "platform", handleKind: "added", provider: a.passkey.provider };
      },
      takeBack: async (a) => {
        if (!stillOn(emailKey)) throw new m.OnePressStoppedError();
        try {
          await _takeBackAddedSafe(a.parent, a.address, a.grant.nonce);
        } finally {
          void _confirmDoors({ fresh: true }).catch(() => {});
        }
      },
      switchTo: async (a, login) => {
        if (!stillOn(emailKey)) throw new m.OnePressStoppedError();
        await _switchToAddedSafe(a, login, () => stillOn(emailKey));
        passkey = a.address;
        // From here the passkey holds the seed, locked: the copy under the email key, which opens without it, goes now
        // (#746; Fable 3b sign-off R3). The email sign-in itself stays until the retire holds - it derives its seed
        // again whenever it is next used.
        await (await _safe())
          .forgetSafePasskey(await _safeHost(), emailKey!)
          .catch((e) => console.warn("[auth] the email sign-in's seed copy not cleared at the switch (non-fatal):", e));
      },
      retire: async () => {
        if (!stillOn(passkey) || _kind !== "passkey" || !emailKey) throw new m.OnePressStoppedError();
        // Guard G, and the retire itself, as "Turn off email sign-in" runs them - but no second sheet: the answer the
        // switch was made with, seconds ago, is the check rule 4.3 asks for (the passkey that stays gave the key again).
        await _removalGuard([emailKey]);
        try {
          const res = await _rotateOnRemoval([emailKey], { emailSignIn: true });
          return { removed: res.removed };
        } finally {
          // The organiser gate follows the doors' answer: read again now, as "Finish removing" does.
          void _confirmDoors({ fresh: true }).catch(() => {});
        }
      },
      forgetEmail: () => _forgetEmailSignIn(emailKey!),
    },
    (s) => onProgress?.(m.ONE_PRESS_STEP_WORDS[s]),
  );
}

/**
 * The one press's switch (rule 6.2): this device signs in with the passkey the add made, by the link sign-in's own
 * rule - the chain lists it at or above the add's block, and the seed matches the ring that same read anchors - with
 * the second answer's keys. Nothing is kept before both pass. The email session goes BEFORE the kind flips (the 5b4
 * rule), and once more after it: a mint that raced the flip was the email sign-in's, and must not be re-attached.
 * `still`: whether the email sign-in is still the one here - the check can take its whole read budget, and a sign-out
 * meanwhile must not be undone by the commit (Fable 3b sign-off R4).
 */
async function _switchToAddedSafe(a: AddedHere, login: import("./device-link.js").LinkingPasskey, still: () => boolean): Promise<void> {
  if (!a.ring || a.listedAt === null) throw new Error("one press: the add left no ring or block to sign in by");
  if (_busy) throw new Error("A sign-in is already in progress.");
  _busy = true;
  try {
    const secret = { parent: a.parent, seed: a.seed, chain: a.ring.chain, listedAt: a.listedAt };
    const commit = await _safeCarriedCheck(login, secret, a.listedAt);
    const { OnePressStoppedError } = await import("./one-press.js");
    const on = () => {
      if (!still()) throw new OnePressStoppedError();
    };
    on();
    await resetSession();
    on();
    await _commitSafePasskey(login, commit, "signin", on);
    await _restoreAuthAfterRotation();
  } finally {
    _busy = false;
  }
  const { pinPasskeyCredential, passkeyHandleOnThisOrigin } = await import("./passkey-account.js");
  await pinPasskeyCredential(passkeyHandleOnThisOrigin(login.credentialId, login.provider)).catch((e) =>
    console.warn("[auth] new passkey not pinned on this device (non-fatal):", e),
  );
}

/**
 * The email sign-in's traces on this device, once the retire locked it out (rule 6.2: never before): its key in memory
 * and its Web3Auth session, so nothing signs in by email here again. What this device stores under its key (binding,
 * the email-keyed seed copy) already went at the switch (R3) and goes again here, as for any key off the account (PR 3
 * rule 9b): each a no-op where nothing is kept. The seed itself stays: the passkey holds it, locked (Fable Q4). The two
 * steps are independent: a failed clear never keeps the session.
 */
async function _forgetEmailSignIn(emailKey: string): Promise<void> {
  const key = emailKey.toLowerCase();
  if (_kind !== "passkey" || !_seedAddress || _seedAddress.toLowerCase() === key) return;
  _web3authPrivateKey = null;
  _web3authSeedAddress = null;
  _web3authKeyRetrying = false;
  await (await _safe())
    .forgetSafePasskey(await _safeHost(), key)
    .catch((e) => console.warn("[auth] the email sign-in's stored copies not cleared (non-fatal):", e));
  const { logoutWeb3Auth } = await import("./web3auth-account.js");
  await logoutWeb3Auth();
}

/** Undo the upgrade this device prepared, while its switch has not landed (#746). */
async function cancelPasskeyUpgrade(): Promise<void> {
  _refuseUntilOwnerChanges();
  const { flow, host, io } = await _upgradeFlow();
  await flow.runCancel(host, io);
}

/** A passkey account with an upgrade marker on this device: finish what is left (#746).
 *  One storage read for everyone else - nothing is loaded without a marker. */
let _resumeUpgradeInFlight: Promise<void> | null = null;
function _resumeUpgrade(): Promise<void> {
  if (_resumeUpgradeInFlight || !_upgradeModules || _kind !== "passkey" || !_parent) return _resumeUpgradeInFlight ?? Promise.resolve();
  try {
    if (!globalThis.localStorage?.getItem(upgradeMarkerKey(_parent))) return Promise.resolve();
  } catch {
    return Promise.resolve();
  }
  _resumeUpgradeInFlight = _upgradeFlow()
    .then(({ flow, host, io }) => flow.runResume(host, io))
    .catch((e) => console.warn("[auth] upgrade follow-up not finished (retried next session):", e))
    .finally(() => {
      _resumeUpgradeInFlight = null;
    });
  return _resumeUpgradeInFlight;
}

// ---------------------------------------------------------------------------
// API request signing
// ---------------------------------------------------------------------------

/**
 * Sign an authenticated request.
 *
 * Produces an EIP-191 signature over a canonical challenge string:
 *   "woco-session-v1\n{method}\n{path}\n{timestamp}\n{nonce}\n{sha256(body)}"
 *
 * The challenge binds the signature to a specific method + path + body + time,
 * so the delegation bundle alone can't be replayed against other endpoints.
 *
 * Callers pass the raw body string (the exact bytes the fetch() body will be),
 * so there's no JSON.stringify canonicalization drift between client and server.
 */
async function signRequest(
  method: string,
  path: string,
  body: string,
  opts: RequestSigningOptions = {},
): Promise<{
  signature: string;
  nonce: string;
  timestamp: string;
  sessionAddress: string;
  delegation: SessionDelegation;
} | null> {
  // Lazy session establishment - never for a background request (`establish: false`).
  if (!(await sessionForRequest({ hasSession: () => hasSession, ensureSession }, opts))) return null;
  if (!_parent) return null;

  const nonce = crypto.randomUUID();
  const timestamp = Date.now().toString();
  const challenge = requestChallenge(method, path, timestamp, nonce, await sha256Hex(body));

  // `hasSession` can be true (derived from in-memory _sessionAddress) while the
  // underlying IndexedDB blob is gone (expired, host changed, parent-mismatch,
  // or storage was cleared). `signWithSession` silently returns null in that
  // case, which the caller would see as a missing auth header. Detect and
  // re-establish — and bind to the active `_parent` so a stale delegation
  // belonging to a previous identity can never be sent.
  const result = await signWithStoredSession(
    {
      sign: () => (_parent ? signWithSession(challenge, _parent) : Promise.resolve(null)),
      forget: () => { _sessionAddress = null; },
      ensureSession,
    },
    opts,
  );
  if (!result) return null;

  const delegation = await getSessionDelegation(_parent);
  if (!delegation) return null;

  return {
    signature: result.signature,
    sessionAddress: result.sessionAddress,
    nonce,
    timestamp,
    delegation,
  };
}


// ---------------------------------------------------------------------------
// Logout / Forget Identity
// ---------------------------------------------------------------------------

/**
 * `force` is for security-refusal paths (orphan probes, envelope reprobe):
 * there, clearing the LOCAL session is the point of the call and must not be
 * blocked by an unreachable provider. The user-facing sign-out passes nothing
 * and stays honest — it fails visibly, keeping the session, rather than
 * displaying "signed out" over a provider session that survived (#182).
 */
async function logout(opts: { force?: boolean } = {}): Promise<void> {
  _signOuts++;
  _cleanupAccountListener?.();
  _cleanupAccountListener = null;
  // Disconnect WalletConnect if it was used (no injected wallet present)
  if (_kind === "web3" && typeof window !== "undefined" && !window.ethereum) {
    const { disconnectWalletConnect } = await import("../wallet/wc-provider.js");
    await disconnectWalletConnect();
  }
  // NOT gated on `_kind` (#182): a cleared or mismatched kind must not skip
  // ending Web3Auth's stored session, or the next "Continue with Email"
  // silently resumes the previous user. Cheap no-op (no SDK chunk) unless a
  // Web3Auth session was actually established on this device.
  try {
    const { logoutWeb3Auth } = await import("./web3auth-account.js");
    await logoutWeb3Auth();
  } catch (e) {
    if (!opts.force) throw e;
    console.warn("[auth] forced sign-out proceeding despite a failed Web3Auth logout:", e);
  }
  if (_kind === "coinbase") {
    const { logoutCoinbase } = await import("./coinbase-account.js");
    await logoutCoinbase();
  }
  await clearAllAuth();
  // Every sign-out - the person's, or a forced one, which is always a security decision
  // (a revoked session, this passkey removed, an orphan refused): every private receipt
  // kept on this device goes, so a shared or lost device keeps none (spec-receipt-note
  // 5.2). Not in `clearAllAuth` itself: it also runs at boot for a stale session, where a
  // Keep link opened seconds earlier must survive (Fable 3b condition 2). Opened on a
  // device that was just revoked, that link goes too; the page then says to reopen it.
  try {
    await (await import("../holding/device-store.js")).forgetAllDeviceReceipts();
  } catch (e) {
    console.warn('[auth] sign-out step "holding-device" failed (continuing):', e);
  }
  // Under Safe: the person's own payment services go too (4c). The binding, the locked seed and the
  // Safe marks stay, as the Kernel's binding and locked copy do.
  if (ACCOUNT_STACK === "safe") {
    try {
      await (await import("./safe-selfpay-hooks.js")).onSafeSignOut();
    } catch (e) {
      console.warn('[auth] sign-out step "safe-services" failed (continuing):', e);
    }
  }
}

async function clearAllAuth(): Promise<void> {
  // Capture the active account's addresses BEFORE the slot wipes below reset them —
  // needed to target this account's per-account identity-seed / feed-signer slots.
  const seedAddr = _getSeedAddress() ?? undefined;
  const parentAddr = _parent ?? undefined;
  // Before the wipes: an unlock's key writes still in flight check this, so none
  // can land after them (#746).
  _lockGen++;

  // ORDER + ISOLATION ARE LOAD-BEARING (#183). The identity keys go FIRST and
  // every step is individually guarded: this used to be a straight sequence of
  // awaits with the identity keys last, so an IndexedDB error or a failed
  // dynamic import anywhere above them left AUTH_KIND / PARENT_ADDRESS /
  // SEED_ADDRESS behind while the rest of the sign-out completed — and the next
  // sign-in on a shared device then restored as the previous person (the
  // precondition for the web3auth pairing bug, and plausibly for others). A
  // step failing is logged and the sweep continues; the in-memory state is
  // reset regardless. (NOTE: we intentionally do NOT clear the local account
  // private key, so the user can re-login with it later; same for
  // RECOVERED_KERNEL_BINDING — a recovered passkey MUST re-resolve its preserved
  // Kernel address on next login, so the binding survives logout.)
  const step = async (name: string, fn: () => Promise<unknown> | unknown): Promise<void> => {
    try {
      await fn();
    } catch (e) {
      console.warn(`[auth] sign-out step "${name}" failed (continuing):`, e);
    }
  };
  // The committed kind as stored, read before the identity keys go: `init()` clears an
  // expired or mismatched session before it sets `_kind`, and an email user back after
  // 30 days is who the sheet's "Last used" is for. Only a commit writes AUTH_KIND.
  const storedKind = await getKV<AuthKind>(StorageKeys.AUTH_KIND).catch(() => null);
  await step("identity-keys", () =>
    Promise.all([delKV(StorageKeys.AUTH_KIND), delKV(StorageKeys.PARENT_ADDRESS), delKV(StorageKeys.SEED_ADDRESS)]),
  );
  // After the identity keys, before the kind resets: only a COMMITTED sign-in sets
  // `_kind`, so this records the way in that actually opened this account (linked,
  // recovered and upgraded ones included). The sign-in sheet's hint only.
  const wayIn = wayInOf(_kind !== "none" ? _kind : storedKind);
  if (wayIn) await step("last-way-in", () => putKV(StorageKeys.LAST_WAY_IN, wayIn));
  await step("session", () => clearSession());
  // Dropping the seed drops the feed signer, the issuing key and the encryption
  // key with it — there is one secret at rest now, so there is one thing to wipe
  // and no way to wipe half an account on a shared device. A passkey account's
  // LOCKED copy stays (#746 fix 1): it opens only with the passkey, which is the
  // device's own guard, and it lets a recovered account sign back in without its
  // envelope.
  // ONE exception (#746 fix 1): a RECOVERED passkey account whose seed this build has
  // not yet locked - restored from a reload, never unlocked - holds its only copy on
  // this device under the device key. Deleting it would leave the envelope as the
  // only way back, and that can be unreachable. It stays until the next sign-in
  // locks it under the passkey and deletes it then.
  const keepUnlockedLegacy =
    _kind === "passkey" &&
    !_passkeyKeys &&
    !!seedAddr &&
    !!(await _recoveryKernelFor(seedAddr).catch(() => undefined)) &&
    !(await hasLockedSeed(seedAddr).catch(() => true));
  if (keepUnlockedLegacy) {
    console.warn("[auth] sign-out kept a recovered account's only seed copy until its next sign-in locks it");
    await step("public-keys", () => clearPublicKeys(seedAddr!));
    await step("device-unlock", () => clearDeviceUnlock(seedAddr!));
    await step("account-chain-window", () => clearChainWindow(seedAddr!));
  } else {
    await step("identity-seed", () => clearIdentitySeed(seedAddr));
  }
  // Legacy slots from builds that stored the feed signer as its OWN secret and
  // cached its address in cleartext. Nothing writes either any more; both are
  // swept so a device carrying one does not keep an orphaned key blob (and a
  // cleartext address that once leaked the previous account's signer into the
  // next login's self-reads) at rest forever.
  await step("legacy-feed-signer", () =>
    Promise.all([
      delKV(StorageKeys.CONTENT_FEED_SIGNER_KEY),
      parentAddr ? delKV(`${StorageKeys.CONTENT_FEED_SIGNER_KEY}:${parentAddr.toLowerCase()}`) : Promise.resolve(),
      delKV(StorageKeys.CONTENT_FEED_SIGNER_ADDRESS),
    ]),
  );
  // WOCO_AA_SESSION is the RETIRED sub-ENS mint key's slot (#501): nothing
  // writes it any more, but devices from before the deletion still hold one and
  // a serialized permission account is not something to leave lying in
  // IndexedDB. (The referral campaign's key had a slot beside it until #476;
  // that name is gone, so its stale blobs are simply orphaned.)
  await step("aa-sessions", () => delKV(StorageKeys.WOCO_AA_SESSION));
  // Shared-device safety: drop all user-scoped caches (creator lists, orders, collection, claim status).
  await step("user-caches", () => cacheClearByPrefix(USER_SCOPED_PREFIXES));
  // Private ticket receipts (spec-receipt-note 5.2): the feed hints that count this
  // account's saved receipts and name their chunks (Fable 3a delta), and the receipts
  // kept on this device that are already saved in an account or no longer open (Fable
  // 3b delta). Not the unsaved ones: this also runs at boot for a stale session, and a
  // Keep link opened seconds earlier must survive it. A sign-out takes those (`logout`).
  await step("holding-hints", async () => {
    const [{ forgetVersionHintsUnder }, { HOLDING_TOPIC_PREFIX }] = await Promise.all([
      import("../swarm/content-feed.js"),
      import("@woco/shared/holding/copy"),
    ]);
    forgetVersionHintsUnder(HOLDING_TOPIC_PREFIX);
  });
  await step("holding-device-saved", async () => (await import("../holding/device-store.js")).forgetSavedDeviceReceipts());
  // A pending empty-accounts logout must not fire into the NEXT sign-in (#186).
  if (_emptyAccountsTimer) {
    clearTimeout(_emptyAccountsTimer);
    _emptyAccountsTimer = null;
  }
  _kind = "none";
  _parent = null;
  _sessionAddress = null;
  _identitySeedPresent = false;
  _unlocked = null;
  _feedSignerCache = null;
  _chainLoad = null;
  _keysVerdict = "pending";
  _anchorMemo = null;
  _keyRingNotice = null;
  _linkNotice = null;
  _linkUnfinished = false;
  _passkeyMoved = null;
  _onePressNotice = null;
  _pendingRemoval = null;
  _removalDone = null;
  _removalFinishing = null;
  _removalProgress = null;
  _scheduleUnlockExpiry(null);
  _seedUnavailable = null;
  _deviceRole = false;
  _lockGen++;
  _passkeyPrivateKey = null;
  _passkeyKeys = null;
  _web3authPrivateKey = null;
  _web3authKeyRetrying = false;
  _seedAddress = null;
  _web3authSeedAddress = null;
  _kernel = null;
  _sessionInFlight = null;
  _seedInFlight = null;
  _feedSignerInFlight = null;
  _passkeyKeyInFlight = null;
  _feedSignerAddressMemo = null;
  _backupInv.drop();
}

// ---------------------------------------------------------------------------
// Account change handler (web3 only)
// ---------------------------------------------------------------------------

// WalletConnect emits accountsChanged([]) transiently during chain switches.
// Debounce empty-accounts to avoid logging out mid-chain-switch.
let _emptyAccountsTimer: ReturnType<typeof setTimeout> | null = null;

function handleAccountsChanged(accounts: string[]): void {
  if (_emptyAccountsTimer) {
    clearTimeout(_emptyAccountsTimer);
    _emptyAccountsTimer = null;
  }
  if (accounts.length === 0) {
    // Delay logout — WalletConnect emits empty accounts transiently during chain switching.
    // If accounts repopulate within 3s (chain switch), the logout is cancelled.
    _emptyAccountsTimer = setTimeout(() => {
      _emptyAccountsTimer = null;
      logout();
    }, 3000);
  } else if (accounts[0]?.toLowerCase() !== _parent) {
    logout();
  }
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export const auth = {
  get kind() { return _kind; },
  get parent() { return _parent; },
  get sessionAddress() { return _sessionAddress; },
  // PRF-EOA address for passkey (where the identity seed is keyed, invariant
  // #1); the parent address for every other kind. Seed lookups MUST use this,
  // NOT auth.parent — for passkey, parent is the Kernel address and the seed is
  // not stored there.
  get seedAddress() { return _getSeedAddress(); },
  get ready() { return _ready; },
  get busy() { return _busy; },
  // Display-only login progress for the modal's authenticating scene.
  get loginStage() { return _loginStage; },
  /** A redirect sign-in's return is being finished (the login sheet shows it). */
  get redirectSignIn() { return _redirectSignIn; },
  get hasSession() { return hasSession; },
  get hasIdentitySeed() { return hasIdentitySeed; },
  /** "recovered-no-copy": the keys cannot be unlocked on this device (not declined). */
  get seedUnavailable() { return _seedUnavailable; },
  /** False only for an ADDED passkey (#746): a device of the account, which cannot
   *  do what only its owner can (names, backups, adding or removing passkeys). */
  get isAccountOwner() { return !(_kind === "passkey" && _deviceRole); },
  /** This sign-in holds a box key, so a key ring can seal the account's keys to it (a passkey's PRF). */
  get holdsBoxSeed() { return _holdsBoxSeed(); },
  /**
   * This sign-in may add and remove passkeys from here: one with a box key, or under Safe any owner sign-in - an
   * email one too (5b4b-3 PR 2), which adds with a generation-0 ring and removes by the list change alone.
   */
  get managesPasskeys() { return _holdsBoxSeed() || (ACCOUNT_STACK === "safe" && _safeWho() !== null); },
  /**
   * Is every way into this account a door that holds its keys (5b4b-3)? "yes" / "no" / "checking". Hosting and
   * saved receipts follow it; "checking" is never shown as a refusal, and an action waits for `confirmDoors`.
   */
  get doors() { return _doorsState(); },
  /** The same answer, read for this sign-in (again after 30 s, or `fresh`): false when unread. */
  confirmDoors: (opts?: { fresh?: boolean }) => _confirmDoors(opts),
  onDeviceRemoved,
  onSessionRevoked,
  onSessionRejected,
  registerUpgradeFlow,
  registerReceiptCollector,
  upgradeToPasskey,
  onePressOffer,
  cancelPasskeyUpgrade,
  addPasskeyOnThisDevice,
  /** Whether this sign-in can put a recovery code on the account (two doors PR 3): a passkey, under Safe. */
  get canMakeRecoveryCode() { return ACCOUNT_STACK === "safe" && _holdsBoxSeed() && !_deviceRole; },
  addRecoveryCode,
  /** Which of these keys are recovery codes, for words only: a removal reads its own, fresh (`_removalVerdict`). */
  doorKinds: async (keys: string[]): Promise<Record<string, import("./door-kinds.js").DoorKind>> => {
    const account = _parent;
    if (ACCOUNT_STACK !== "safe" || !account) return {};
    return (await import("./door-kinds.js")).readDoorKinds(account, keys);
  },
  linkThisDevice,
  startCodeRecovery,
  /** This sign-in's passkey gives another secret than it did (must-do 9): what to tell the person, or null. */
  get passkeyMoved() { return _passkeyMoved; },
  approveDeviceLink,
  /** Safe: this passkey was linked but its envelope is not written yet - it signs in on this device only. */
  get linkUnfinished() { return _linkUnfinished; },
  finishLinkedPasskey,
  /** Safe: a link step that needs the signed-in person to know (a cleanup not finished, a refused envelope). */
  get linkNotice() { return _linkNotice; },
  dismissLinkNotice: () => {
    _linkNotice = null;
  },
  /** Safe: the one press is running - its card stays up while this device switches to the new passkey under it. */
  get onePressRunning() { return _onePressRunning; },
  /** Safe: where a one press stopped after this device switched to the passkey (the card is gone by then). */
  get onePressNotice() { return _onePressNotice; },
  dismissOnePressNotice: () => {
    _onePressNotice = null;
  },
  removePasskey,
  turnOffEmailSignIn,
  removePasskeys,
  // A removal under way (#186): its step for the progress sheet, and finishing one this
  // device started (a closed tab, a step that failed after the flip).
  get removalProgress() {
    return _removalProgress;
  },
  /** Bumped when this account's content-feed signer becomes known or changes on this device. */
  get feedSignerRevision() {
    return _feedSignerRevision;
  },
  get pendingRemoval() {
    return _pendingRemoval;
  },
  get removalDone() {
    return _removalDone;
  },
  /** A removal's background finish while it runs (#186): counts of websites and pages moved, steps that failed. */
  get removalFinishing() {
    return _removalFinishing;
  },
  dismissRemovalDone: () => {
    _removalDone = null;
  },
  finishRemoval: () => _finishRemoval(),
  /** Passkeys taken off whose keys were not moved yet (Safe; words and the box only, never a gate). */
  get doorsOwed(): string[] {
    return _doorsOwed();
  },
  /** Who can press "Finish removing" while something is owed: here, another passkey, or add one first. */
  get owedFinish(): OwedFinish | null {
    return _heldDoors()?.finish ?? null;
  },
  /**
   * What removing `going` would leave (`removalLeaves`), for the confirm's words, from a fresh read. Null when the
   * account could not be read, and under the Kernel (nothing checked) - the removal itself checks again before anything.
   */
  removalVerdict: (going: string[]): Promise<import("@woco/shared/keyring/doors").RemovalVerdict | null> => _removalVerdict(going).catch(() => null),
  // Passkeys a removal now would leave without the new keys - a hint for its confirm.
  passkeysWithoutKeys: async (opts?: { withRing?: boolean }) => (await _keys()).passkeysWithoutKeys(_keysHost(), opts),
  // A passkey left out of the account's keys (#186): this one asks with a code...
  requestKeys: async (opts: { onCode: (code: { typed: string; qr: string }) => void; signal?: AbortSignal }) =>
    (await _keys()).requestKeys(_keysHost(), opts),
  // ...and another, on the account, gives them - one confirm, one op.
  giveKeys: async (code: Uint8Array, offer: import("./device-link.js").KeysOffer) => {
    if (_deviceRole) throw new MainPasskeyRequiredError();
    await _freshMainPasskey();
    const [{ runGiveKeys }, { apiBase: base }] = await Promise.all([import("./device-link.js"), import("../api/http.js")]);
    await runGiveKeys(code, offer, { apiBase: base, give: async (member) => (await _keys()).giveKeysTo(_keysHost(), member) });
  },
  get isConnected() { return isConnected; },
  get isAuthenticated() { return isAuthenticated; },

  init,
  login,
  loginWeb3,
  loginPasskey,
  loginPasskeyResult,
  loginWeb3Auth,
  cancelLogin,
  loginCoinbase,
  prefetchCoinbaseSdk,
  prefetchPasskeySdk,
  prefetchWeb3AuthSdk,
  prewarmWeb3AuthSignIn,
  ensureSession,
  resetSession,
  logout,
  ensureIdentitySeed,
  // The entry point for "make this account ready to act" — call this, not
  // ensureSession/ensureIdentitySeed in sequence, and never count prompts.
  ensureAccountSetup,
  // An everyday write: silent once this device holds the feed signer (#746).
  ensureContentSigner,
  // Before every organiser action: one confirm per unlock window (#746). Throws.
  ensureOrganiserUnlock,
  ensureOwnerUnlock,
  signOrganiserKeyAsOwner,
  grantSpendPermission,
  signTypedDataAsHolder,
  setupAccountRecovery,
  removeAccountBackups,
  recoverAndRekey,
  // #245 — awaited post-recovery step: mint the session, then write + verify the
  // cross-device portability envelope. Thin delegation only (this file is frozen);
  // the logic and the reasoning live in recovery-finalize.ts.
  finalizeRecovery: async (opts?: import("./recovery-finalize.js").RecoveryFinalizeOptions) => {
    const { finalizeRecovery } = await import("./recovery-finalize.js");
    return finalizeRecovery(
      { kind: () => _kind, ensureSession, ..._backfillGatherDeps() },
      opts,
    );
  },
  signRequest,
  // The RAW identity seed, BOUND to the address it is actually keyed by, so no
  // caller has to know which that is (and none can pick wrong). For passkey it
  // is the PRF-EOA address, NOT the Kernel parent (invariant #1); reaching for
  // `restoreIdentitySeed(auth.parent)` reads a slot that is never written. Every
  // key the account owns is a KDF of this: the X25519 encryption key, the
  // secp256k1 issuing key, and — on the out-of-launch-scope credit/cert rails
  // only — the ed25519 holder key. Returns null when not logged in, and for a
  // passkey account whose seed is locked (#746): call
  // `ensureOrganiserUnlock()` first where the action needs it.
  getIdentitySeed: () => _seedIfPresent(),
  // The account's CURRENT secret and every secret this device holds (#186). Everything
  // that signs content or seals to the organiser derives from `current`; opening orders
  // tries `all` (sealed under whichever generation was current then). Generation 0 is
  // the identity seed, so for an account that never removed a passkey both are the seed.
  // The issuing key, escrow and portability stay on `getIdentitySeed`.
  getAccountSecrets: (opts: { toSeal?: boolean; silent?: boolean } = {}) => _accountSecretsIfPresent(opts),
  // Fresh anchor read, no prompt: is the ring this device seals under still the account's?
  keyRingStillCurrent: () => _keyRingStillCurrent(),
  // The account's current order PUBLIC key for a signed-in checkout to seal to, asking
  // nothing (spec-receipt-note 5.1); null = that sale goes on without a receipt.
  orderSealKey: () => _orderSealKeyIfPresent(),
  collectReceiptsAfterPurchase,
  // Why the account's keys need attention here, if they do (#186): "keyless" = this
  // passkey was left out of the account's latest keys; "changed" = another passkey moved
  // them on (a removal). Null = nothing to say.
  get keyRingNotice() {
    return _keyRingNotice;
  },
  dismissKeyRingNotice: () => {
    _keyRingNotice = null;
  },
  // Content-feed signer (Phase B) — the key the user signs their own content
  // feeds with. null = this kind/state can't own feeds (fall back to platform).
  getContentFeedSigner: () => _getContentFeedSigner(),
  // Self-read SOC owner address — no prompt (see _getContentFeedSignerAddress).
  getContentFeedSignerAddress: () => _getContentFeedSignerAddress(),
  // The SIGNER, for a write made on the user's behalf at a moment they did not
  // ask to sign anything. Never prompts; null until this device holds the seed.
  getContentFeedSignerIfPresent: () => _getContentFeedSignerIfPresent(),
  // The same, with the manifest key of the same secret: for manifest bookkeeping. Never prompts.
  getManifestSignerIfPresent: () => _manifestSigner(),
  // Configured recovery backups from the encrypted-to-self manifest — prompt-free
  // read for the "Protect your account" panel (Increment 3a).
  getBackupInventory: () => getBackupInventory(),
  // Backups retired by "Remove all backups" or a per-backup revoke — history the
  // panel can show. (Until #164 they were ALSO a live hazard: re-adding resurrected
  // them on the legacy hook. The WoCo hook's set-semantics ended that.)
  getRetiredBackups: () => getRetiredBackups(),
  // #190 repair path, for a manifest whose latest version will never open. Two
  // calls, never one: diagnose only READS, so the panel can show the user what a
  // rebuild would cost before anything is written.
  diagnoseUserManifest: () => diagnoseUserManifest(),
  repairUserManifest: (seed: import("@woco/shared").UserManifest | null) => repairUserManifest(seed),
  // Revoke ONE backup on-chain (#164) — proven by read-back, then bookkeeping.
  revokeAccountBackup: (guardianAddress: string) => revokeAccountBackup(guardianAddress),
};
