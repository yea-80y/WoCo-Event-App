/**
 * The Safe half of the auth store (Base + Safe move, 5b3; Fable consult 2026-12-05). The store enters it
 * by stack - passkey and email sign-in, restore, the background check, a removed device, the key ring's
 * anchor read, the account env - and lends its storage and steps through {@link SafeStoreHost}. The
 * decisions are `safe-signin.ts` (pure); this module runs them and does the Safe-only writes.
 *
 * NO KERNEL HERE: nothing in this module imports `kernel-account.ts` or the Kernel's recovery envelope
 * (`apps/web/test/safe-store.test.ts` pins it), so a Safe sign-in cannot reach Arbitrum or the Kernel
 * chunk. The Kernel half of the store is left as it was.
 *
 * A REFUSED SIGN-IN LEAVES THE DEVICE AS IT FOUND IT (C12): the pin the ceremony replaced is put back on
 * every refusal before the commit, and nothing else is written - bar dropping a binding that the
 * envelope proved stale (C10, as the Kernel's `store:2838`). Only a confirmed removal forgets (C4/C5).
 */

import { StorageKeys } from "@woco/shared/auth/constants";
import { safeAccountAddress } from "@woco/shared/safe/account";
import { SAFE_ACCOUNT_CHAIN_ID } from "@woco/shared/safe/stack";
import { readSafeAccountState, type SafeAccountState } from "@woco/shared/safe/account-state";
import { SAFE_CALL_PINS } from "@woco/shared/safe/calls";
import type { PasskeyAccountKeys } from "@woco/shared";
import { hexToBytes } from "@noble/hashes/utils.js";
import { chainLogRpcs, chainReadRpcUrls } from "../chain/read-rpc.js";
import type { ContentFeedResult } from "../swarm/content-feed.js";
import { HolderSigningRefused, SAFE_HOLDER_PINS, holderTypedDataDigest, type HolderTypedData } from "@woco/shared/safe/message";
import {
  appOwnerSigner,
  readAccount,
  SafeAccountChangedError,
  SafeOpRefusedError,
  signAsHolder,
  tabSafeDeviceMarks,
  type SafeAccountEnv,
  type SafeOwnerSigner,
} from "./safe-account.js";
import { liveSafeAccountEnv } from "./safe-account-env.js";
import { safeEnvPrompts } from "./safe-selfpay-hooks.js";
import { backfillSafePortability, type SafePortabilityBackfill, type SafePortabilityRead } from "./safe-portability.js";
import {
  decideSafeEmailSignIn,
  decideSafePasskeySignIn,
  readSafeStanding,
  safeRestoreValid,
  safeStandingDecision,
  signInStanding,
  SafeBackgroundCheck,
  SafeSignInRefusedError,
  SAFE_SIGNIN_READ_PER_ENDPOINT_MS,
  SAFE_SIGNIN_REFUSALS,
  type SafeSignInRefusal,
  type SafeSignInSource,
  type SafeStandingReader,
} from "./safe-signin.js";
import { PasskeyRecordMismatchError, PasskeyRecordUnreadableError, type PendingPasskeyRecord } from "./passkey-record.js";
import { PasskeyFromAnotherDeviceError, PasskeyIsBackupError, type PasskeyLogin } from "./passkey-account.js";
import { HolderKeyLockedError, HolderSigningDeclinedError } from "./holder-key-locked.js";

const ADDRESS_RE = /^0x[0-9a-f]{40}$/;
const lower = (a: string) => a.toLowerCase();

/** What the store lends: its storage (the by-stack auth database), its steps and its words. */
export interface SafeStoreHost {
  getKV<T>(key: string): Promise<T | null>;
  putKV(key: string, value: unknown): Promise<void>;
  /** The account read every sign-in, background check and anchor read goes through ({@link safeSignInReader}). */
  readState: SafeStandingReader;
  readEnvelope(keys: PasskeyAccountKeys): Promise<SafePortabilityRead>;
  /** This credential's v2 record; `thorough` for an answer from another device. */
  readRecord(credentialId: string, thorough: boolean): Promise<ContentFeedResult<unknown>>;
  openLockedSeed(seedAddr: string, account: string, seedKek: Uint8Array): Promise<string | null>;
  storeLockedSeed(seedAddr: string, account: string, seed: string, seedKek: Uint8Array): Promise<void>;
  /** Every copy of the seed and the account's later secrets this device holds for the key (`_clearSeedEverywhere`). */
  clearSeedEverywhere(seedAddr: string): Promise<void>;
  pendingRecord(): PendingPasskeyRecord | null;
  restoreReplacedPin(pin: PasskeyLogin["replacedPin"]): Promise<void>;
  /** Before a commit: the session and the unlock of the account signed in before go (`_clearStaleAuthForSwitch`). */
  switchTo(account: string): Promise<void>;
  /** This device's read floor for `account` ({@link raiseSafeFloor}): no later read may come from before `block`. */
  raiseFloor(account: string, block: number): void;
  /** The store's own refusals, with their notices and side effects (DeviceRemovedError; the upgraded email). */
  removedError(): Error;
  upgradedError(emailKey: string, account: string): Promise<Error>;
}

// ── The binding (C10) ───────────────────────────────────────────────────────

type SafeBindings = Record<string, string>;

async function bindings(h: SafeStoreHost): Promise<SafeBindings> {
  const raw = await h.getKV<SafeBindings>(StorageKeys.SAFE_ACCOUNT_BINDING);
  return raw && typeof raw === "object" ? { ...raw } : {};
}

/** The account this device bound `seedAddr` to, or null. A malformed entry is no binding. */
export async function safeBindingFor(h: SafeStoreHost, seedAddr: string): Promise<string | null> {
  const v = (await bindings(h))[lower(seedAddr)];
  return typeof v === "string" && ADDRESS_RE.test(v) ? v : null;
}

/** Written only on an "owner" answer for a carried passkey: the caller is the verdict (`storeBinding`). */
export async function putSafeBinding(h: SafeStoreHost, seedAddr: string, account: string): Promise<void> {
  const a = lower(account);
  if (!ADDRESS_RE.test(a)) throw new Error("safe binding: not an account address");
  const all = await bindings(h);
  all[lower(seedAddr)] = a;
  await h.putKV(StorageKeys.SAFE_ACCOUNT_BINDING, all);
}

export async function clearSafeBinding(h: SafeStoreHost, seedAddr: string): Promise<void> {
  const all = await bindings(h);
  if (!(lower(seedAddr) in all)) return;
  delete all[lower(seedAddr)];
  await h.putKV(StorageKeys.SAFE_ACCOUNT_BINDING, all);
}

// ── Refusals ────────────────────────────────────────────────────────────────

const RECORD_ERRORS: Readonly<Record<string, () => Error>> = {
  "record-mismatch": () => new PasskeyRecordMismatchError(),
  "record-backup": () => new PasskeyIsBackupError(),
  "record-other-device": () => new PasskeyFromAnotherDeviceError(),
  "record-unreadable": () => new PasskeyRecordUnreadableError(),
};

/**
 * The error a refusal reaches the person as: the store's own for a removed passkey and an upgraded
 * email key (their notices and the Web3Auth sign-out go with them), the record guard's for the record
 * refusals (the sign-in screen already matches on those), this module's words for the rest.
 */
export async function safeRefusalError(h: SafeStoreHost, refusal: SafeSignInRefusal, who: { key: string; account: string }): Promise<Error> {
  if (refusal === "removed") return h.removedError();
  if (refusal === "upgraded") return h.upgradedError(who.key, who.account);
  const record = RECORD_ERRORS[refusal];
  if (record) return record();
  if ((SAFE_SIGNIN_REFUSALS as readonly string[]).includes(refusal)) return new SafeSignInRefusedError(refusal as (typeof SAFE_SIGNIN_REFUSALS)[number]);
  return new Error(`safe sign-in: unknown refusal ${String(refusal)}`);
}

// ── Passkey sign-in ─────────────────────────────────────────────────────────

/** What the store commits: the account, and the seed to open now (null = the passkey's own, derived after). */
export interface SafePasskeyCommit {
  account: string;
  source: SafeSignInSource;
  identitySeed: string | null;
  /** No standing yet (unread, or no code at a foreign address): the background check decides soon. */
  checkSoon: boolean;
}

async function putBack(h: SafeStoreHost, login: PasskeyLogin): Promise<void> {
  if (login.replacedPin === undefined) return;
  await h.restoreReplacedPin(login.replacedPin).catch((e) => console.warn("[auth] could not put this device's passkey back:", e));
}

/**
 * A passkey sign-in (or creation) under Safe, up to the commit: decides, and on a refusal puts the pin
 * back and throws the refusal's error; on a commit switches the device to the account, writes the
 * binding and the locked seed when the verdict says to (only after an "owner" answer), and hands the
 * store what to commit. Anything thrown before the switch puts the pin back too.
 */
export async function runSafePasskeySignIn(h: SafeStoreHost, login: PasskeyLogin, mode: "create" | "sign-in"): Promise<SafePasskeyCommit> {
  const seedAddr = lower(login.address);
  let verdict: Awaited<ReturnType<typeof decideSafePasskeySignIn>>;
  try {
    verdict = await decideSafePasskeySignIn(
      {
        mode,
        key: seedAddr,
        handleKind: login.handleKind,
        credentialId: login.credentialId,
        attachment: login.attachment,
        pendingRecord: h.pendingRecord(),
      },
      {
        binding: () => safeBindingFor(h, seedAddr),
        readEnvelope: () => h.readEnvelope(login.keys),
        readStanding: (account, key) => signInStanding(h.readState, account, key),
        readRecord: () => h.readRecord(login.credentialId, login.attachment === "cross-platform"),
        openLockedSeed: (account) => h.openLockedSeed(seedAddr, account, login.keys.seedKek),
      },
    );
    if (!verdict.commit) {
      if (verdict.dropBinding) await clearSafeBinding(h, seedAddr);
      throw await safeRefusalError(h, verdict.refusal, { key: seedAddr, account: "" });
    }
    await h.switchTo(verdict.account);
  } catch (e) {
    await putBack(h, login);
    throw e;
  }

  // A carried passkey the chain listed at this block: before the binding, so a replica from before the add
  // can never read as its removal (Fable sign-off 2). An own key is listed from the deploy: nothing to do.
  if (verdict.source !== "own" && verdict.ownerBlock !== null) h.raiseFloor(verdict.account, verdict.ownerBlock);
  const identitySeed = verdict.seed.from === "own" ? null : verdict.seed.identitySeed;
  if (verdict.storeLockedSeed && identitySeed) await h.storeLockedSeed(seedAddr, verdict.account, identitySeed, login.keys.seedKek);
  if (verdict.storeBinding) await putSafeBinding(h, seedAddr, verdict.account);
  return { account: verdict.account, source: verdict.source, identitySeed, checkSoon: verdict.checkSoon };
}

/**
 * A passkey carried to `account` by a flow that hands it the seed directly (5b4's link: the new device
 * has no envelope yet). The account is a candidate until the chain lists the key, as an envelope's.
 */
export async function runSafeCarriedSignIn(
  h: SafeStoreHost,
  login: PasskeyLogin,
  carried: { account: string; identitySeed: string },
): Promise<SafePasskeyCommit> {
  const seedAddr = lower(login.address);
  const account = lower(carried.account);
  let listedAt: number;
  try {
    if (!ADDRESS_RE.test(account)) throw new Error("safe sign-in: not an account address");
    const { standing, state } = await signInStanding(h.readState, account, seedAddr);
    const d = safeStandingDecision("envelope", "passkey", standing);
    if (!d.commit) throw await safeRefusalError(h, d.refusal, { key: seedAddr, account });
    // An envelope-named account commits only on "owner", which always comes with its read.
    if (!state) throw new Error("safe sign-in: an owner answer without its read");
    listedAt = state.block;
    await h.switchTo(account);
  } catch (e) {
    await putBack(h, login);
    throw e;
  }
  h.raiseFloor(account, listedAt);
  await h.storeLockedSeed(seedAddr, account, carried.identitySeed, login.keys.seedKek);
  await putSafeBinding(h, seedAddr, account);
  return { account, source: "envelope", identitySeed: carried.identitySeed, checkSoon: false };
}

// ── Email sign-in ───────────────────────────────────────────────────────────

/** An email key under Safe, up to the commit: its own account, refused if the key is off it (upgraded). */
export async function runSafeEmailSignIn(h: SafeStoreHost, emailKey: string): Promise<{ account: string; checkSoon: boolean }> {
  const key = lower(emailKey);
  const v = await decideSafeEmailSignIn({ key }, { readStanding: (account, k) => signInStanding(h.readState, account, k) });
  if (!v.commit) throw await safeRefusalError(h, v.refusal, { key, account: safeAccountAddress(key) });
  await h.switchTo(v.account);
  return { account: v.account, checkSoon: v.checkSoon };
}

// ── Restore, forget, back-fill ──────────────────────────────────────────────

/** C11: a stored sign-in a reload may keep - the key's own account, or the one this device bound it to. */
export async function safeRestoreAllowed(
  h: SafeStoreHost,
  kind: "passkey" | "email",
  parent: string | null,
  seedAddr: string | null,
): Promise<boolean> {
  if (!parent || !seedAddr) return false;
  const binding = kind === "passkey" ? await safeBindingFor(h, seedAddr) : null;
  return safeRestoreValid({ kind, parent, seedAddr, binding });
}

/**
 * A passkey off its account (the background evidence, or the server's DEVICE_REMOVED): the binding and
 * every copy of the seed and the later secrets go. The Safe marks and the pin stay. A false positive
 * costs a sign-out and a re-fetch from the envelope and the ring, never data.
 */
export async function forgetSafePasskey(h: SafeStoreHost, seedAddr: string): Promise<void> {
  await clearSafeBinding(h, seedAddr);
  await h.clearSeedEverywhere(seedAddr);
}

/**
 * Heal a carried passkey's envelope (a link whose envelope write failed): only for a passkey this
 * device bound to `account`, and only while the chain lists its key there - never on an unread answer.
 */
export async function backfillSafeEnvelope(
  h: SafeStoreHost,
  a: { seedAddr: string; account: string; keys: PasskeyAccountKeys; identitySeed: string },
  write: typeof backfillSafePortability = backfillSafePortability,
): Promise<SafePortabilityBackfill | null> {
  if ((await safeBindingFor(h, a.seedAddr)) !== lower(a.account)) return null;
  const { standing } = await readSafeStanding(h.readState, lower(a.account), lower(a.seedAddr));
  if (standing !== "owner") return null;
  return write({ portability: a.keys, account: a.account, identitySeed: a.identitySeed });
}

// ── Reads ───────────────────────────────────────────────────────────────────

/** A promise that gives up after `ms`. */
function within<T>(ms: number, p: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    p,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`safe read: no answer in ${ms} ms`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

/** The Base RPCs for account reads, in order (the env override first). */
export function safeReadRpcs(): string[] {
  return chainReadRpcUrls(SAFE_ACCOUNT_CHAIN_ID);
}

/**
 * The account read for sign-in, the background check and the ring anchor: each endpoint gets about 3 s
 * (Fable C3b) - a hung one must not hold the sign-in sheet - and the read goes through `readAccount`,
 * so the device's floor, the seen-deployed mark and the shape check all apply.
 */
export function safeSignInReader(
  o: { readRpcs?: readonly string[]; readStateAt?: (url: string, account: string) => Promise<SafeAccountState>; perEndpointMs?: number } = {},
): SafeStandingReader {
  const readStateAt = o.readStateAt ?? ((url: string, account: string) => readSafeAccountState(url, account, SAFE_CALL_PINS.keyRing));
  const perEndpointMs = o.perEndpointMs ?? SAFE_SIGNIN_READ_PER_ENDPOINT_MS;
  const env = liveSafeAccountEnv({
    readRpcs: o.readRpcs ?? safeReadRpcs(),
    logRpcs: [],
    payer: "sponsor",
    readStateAt: (url, account) => within(perEndpointMs, readStateAt(url, account)),
  });
  return (account, minBlock = 0) => readAccount(env, account, minBlock);
}

/** The key ring's anchor for `account` on Base (C9), from the same read; "error" when nothing answered usably. */
export async function readSafeRingAnchor(read: SafeStandingReader, account: string): Promise<string | null | "error"> {
  try {
    return (await read(lower(account))).ring;
  } catch {
    return "error";
  }
}

/**
 * The account's passkeys on Base (5b4b: Your passkeys, the new-passkey alert): every owner once deployed; undeployed,
 * the key that made it - which is this device's, the only key a sign-in admits on an account not yet deployed.
 * "error" when nothing answered usably, never an empty list.
 */
export async function readSafePasskeyList(read: SafeStandingReader, account: string, self: string): Promise<string[] | "error"> {
  try {
    const s = await read(lower(account));
    return s.deployed ? s.owners.map(lower) : [lower(self)];
  } catch {
    return "error";
  }
}

/** The env a change to the account is made with (5b4), with the person's prompts (5b5). One per signed-in account. */
export function safeOpsEnv(): SafeAccountEnv {
  return liveSafeAccountEnv({
    readRpcs: safeReadRpcs(),
    logRpcs: chainLogRpcs(SAFE_ACCOUNT_CHAIN_ID)?.urls ?? [],
    payer: "sponsor",
    ...safeEnvPrompts(),
  });
}

/** This device's read floor for `account`, on the marks every Safe read of this tab honours. */
export function raiseSafeFloor(account: string, block: number): void {
  tabSafeDeviceMarks().raiseFloor(account, block);
}

/** The store holds owner keys as hex: the signer takes bytes, and nothing that is not a 32-byte key. */
export function safeKeyBytes(hexKey: string): Uint8Array {
  const h = hexKey.startsWith("0x") ? hexKey.slice(2) : hexKey;
  if (!/^[0-9a-fA-F]{64}$/.test(h)) throw new Error("safe signer: not a private key");
  return hexToBytes(h);
}

/**
 * The owner signer for one unlock: bound to the signed-in account (never derived from the key - a carried
 * passkey did not create its account), and dead once the keys relock (`stillUnlocked`).
 */
export function safeUnlockSigner(privateKey: Uint8Array, account: string, stillUnlocked: () => boolean): SafeOwnerSigner {
  const inner = appOwnerSigner(privateKey, account, SAFE_CALL_PINS, () => Math.floor(Date.now() / 1000));
  return {
    address: inner.address,
    async signSafeOp(op) {
      if (!stillUnlocked()) throw new HolderKeyLockedError();
      return inner.signSafeOp(op);
    },
  };
}

/** What a person sees for typed data the account never signs as a name's holder. */
export const HOLDER_STATEMENT_REFUSED = "This account can't sign that for a name. Nothing was signed.";

/**
 * Refuses anything but the registry's two statements on Base (rule 16), before any passkey sheet: a Safe signs
 * whatever it is handed as the account, so the check comes first, as the Kernel's chain check did.
 */
export function checkSafeHolderStatement(typed: HolderTypedData): void {
  try {
    holderTypedDataDigest(typed, SAFE_HOLDER_PINS);
  } catch (e) {
    if (!(e instanceof HolderSigningRefused)) throw e;
    console.warn("[auth] holder statement refused:", e.message);
    throw new HolderSigningDeclinedError(HOLDER_STATEMENT_REFUSED);
  }
}

/** A key the account does not list (or, undeployed, did not create it with) signing for its names. */
export const HOLDER_KEY_NOT_ON_ACCOUNT = "This key isn't on the account, so it can't sign for its names. Nothing was signed.";

/**
 * The account's signature over a name statement for one unlock: the key the app holds, for the signed-in account
 * (never derived from the key), refused once the keys relock - checked before the account read and again before
 * the signature is handed back, as a relock can land while the read waits on the network.
 */
export async function signSafeHolder(
  env: SafeAccountEnv,
  privateKey: Uint8Array,
  account: string,
  typed: HolderTypedData,
  stillUnlocked: () => boolean,
): Promise<string> {
  checkSafeHolderStatement(typed);
  if (!stillUnlocked()) throw new HolderKeyLockedError();
  let signature: string;
  try {
    signature = await signAsHolder(env, account, typed, privateKey, SAFE_HOLDER_PINS);
  } catch (e) {
    // What the account itself refuses is final; a read that failed (SafeReadError) is not, and passes through.
    // Not an owner, or not the key an undeployed account was made with: one sentence for every login kind
    // (the op flows' own words say "passkey" and "changed").
    if (e instanceof HolderSigningRefused || e instanceof SafeAccountChangedError) {
      console.warn("[auth] holder signature refused:", e.message);
      throw new HolderSigningDeclinedError(HOLDER_KEY_NOT_ON_ACCOUNT);
    }
    if (e instanceof SafeOpRefusedError) throw new HolderSigningDeclinedError(e.message);
    throw e;
  }
  if (!stillUnlocked()) throw new HolderKeyLockedError();
  return signature;
}

// ── Background ──────────────────────────────────────────────────────────────

/** The store's one background check (C4): reads through `read`, acts through `onRemoved`. */
export function safeBackgroundCheck(
  read: SafeStandingReader,
  stillSame: (account: string, key: string) => boolean,
  onRemoved: (account: string, key: string) => Promise<void>,
): SafeBackgroundCheck {
  return new SafeBackgroundCheck({
    read,
    nowMs: () => Date.now(),
    nowSecs: () => Math.floor(Date.now() / 1000),
    stillSame,
    onRemoved,
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  });
}
