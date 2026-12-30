/**
 * The Safe stack's sign-in, restore and background decisions (Base + Safe move, 5b3; Fable consult
 * 2026-12-05, C1-C4, C6, C10-C11). PURE: every read is injected and nothing here writes. The auth store
 * runs these and acts on the verdict - it commits, stores the binding or the locked seed, or refuses
 * and puts the device back as it found it.
 *
 * WHO DECIDES WHICH ACCOUNT: the chain. A Safe account's owners are its keys; this module only works
 * out WHICH account to ask about (the resolver), asks once within a time bound, and refuses before
 * the commit when the answer says the key does not open it.
 *
 *   Resolver (C1). In this order: a binding this device wrote for this key (after the chain listed
 *   it) -> that account. Else an "added" user handle -> the account its envelope names, which is
 *   then REQUIRED (an added passkey's own counterfactual is somebody else's empty account). Else
 *   (a main handle) -> the key's own counterfactual; the envelope is never read. Under Safe only
 *   "Create" mints a main handle; every flow that carries a passkey to an existing account mints it
 *   "added" (5b4, Phase 6).
 *
 *   Standing (C3). One state read, bounded, classified here rather than through `safeSignerFor`
 *   (which folds a threshold into "not on the list" and "undeployed, not own" into "error"). A
 *   "not an owner" answer is read again at a higher block before anyone is told "removed": a replica
 *   behind an add must not tell a just-added passkey it was removed.
 *
 *   Record (C2). The v2 record commits the ACCOUNT, so a right key resolved to the wrong account
 *   reads "mismatch" - the QR-code PRF fault's signature - and that wins over every other refusal.
 *
 *   Background (C4). Removal is evidenced only by a deployed account that does not list the key,
 *   read twice at rising blocks with fresh timestamps. A false positive costs a sign-out and a
 *   re-fetch from the envelope and the ring, never data - which is why the forget is acceptable at all.
 */

import type { SafeAccountState } from "@woco/shared/safe/account-state";
import { safeAccountAddress } from "@woco/shared/safe/account";
import { parsePasskeyRecord, passkeyRecordCommit, PASSKEY_RECORD_V2 } from "@woco/shared/auth/passkey-record";
import type { ContentFeedResult } from "../swarm/content-feed.js";
import type { PasskeyAttachment } from "./passkey-account.js";
import {
  credentialIdBytes,
  pendingRecordMatches,
  signInRecordOutcome,
  type PasskeyRecordReading,
  type PendingPasskeyRecord,
} from "./passkey-record.js";
import { SafeOpRefusedError, SafeReadError } from "./safe-account.js";
import type { SafePortabilityRead } from "./safe-portability.js";

// ── Standing ────────────────────────────────────────────────────────────────

/**
 * What the one read says about (account, key):
 *   owner              deployed, the key listed, threshold 1
 *   counterfactual     no code, and the account is the key's own (CREATE2 from it)
 *   not-owner          deployed, the key not listed (whatever the threshold)
 *   threshold          deployed, the key listed, threshold != 1 - never "removed"
 *   undeployed-foreign no code, and the account is not the key's own
 *   not-ours           code that is not a Safe WoCo accepts
 *   unread             no answer in time, an answer behind this device's floor, or a failed one
 */
export type SafeKeyStanding = "owner" | "counterfactual" | "not-owner" | "threshold" | "undeployed-foreign" | "not-ours" | "unread";

export interface SafeStanding {
  standing: SafeKeyStanding;
  /** The state read, when there was one. */
  state: SafeAccountState | null;
}

/** `readAccount` bound to an env: the read with the device's floor and marks. */
export type SafeStandingReader = (account: string, minBlock?: number) => Promise<SafeAccountState>;

/** Per endpoint, then in all (Fable C3b): a hanging public endpoint must not hold the sign-in sheet. */
export const SAFE_SIGNIN_READ_PER_ENDPOINT_MS = 3_000;
export const SAFE_SIGNIN_READ_BUDGET_MS = 6_000;
/** The confirming read of a "not an owner" answer: about three Base blocks. */
export const SAFE_SIGNIN_CONFIRM_BUDGET_MS = 6_000;
export const SAFE_SIGNIN_CONFIRM_POLL_MS = 1_000;

const lower = (a: string) => a.toLowerCase();

/** Classify one read (or what it threw) for (account, key). Pure. */
export function classifySafeStanding(
  result: { state: SafeAccountState } | { error: unknown },
  account: string,
  key: string,
): SafeStanding {
  if ("error" in result) {
    // `readAccount` turns a SafeShapeError into this refusal; every other throw is "unknown".
    return { standing: result.error instanceof SafeOpRefusedError ? "not-ours" : "unread", state: null };
  }
  const s = result.state;
  const k = lower(key);
  if (!s.deployed) {
    return { standing: safeAccountAddress(k) === lower(account) ? "counterfactual" : "undeployed-foreign", state: s };
  }
  if (!s.owners.some((o) => lower(o) === k)) return { standing: "not-owner", state: s };
  return { standing: s.threshold === 1 ? "owner" : "threshold", state: s };
}

/** One read within `budgetMs`, classified; past the budget it is "unread". */
export async function readSafeStanding(
  read: SafeStandingReader,
  account: string,
  key: string,
  opts: { budgetMs?: number; minBlock?: number } = {},
): Promise<SafeStanding> {
  const budgetMs = opts.budgetMs ?? SAFE_SIGNIN_READ_BUDGET_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<{ error: unknown }>((resolve) => {
    timer = setTimeout(() => resolve({ error: new SafeReadError(`no answer within ${budgetMs} ms`) }), budgetMs);
  });
  const attempt = (opts.minBlock === undefined ? read(account) : read(account, opts.minBlock)).then(
    (state) => ({ state }),
    (error: unknown) => ({ error }),
  );
  try {
    return classifySafeStanding(await Promise.race([attempt, late]), account, key);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The read a sign-in decides on: one bounded read, and a "not an owner" answer confirmed by a read at
 * a strictly higher block (retried within its own budget while every endpoint is still at the first
 * block). An unconfirmed "not an owner" is "unread", never a removal.
 */
export async function signInStanding(
  read: SafeStandingReader,
  account: string,
  key: string,
  opts: { budgetMs?: number; confirmBudgetMs?: number; pollMs?: number; sleep?: (ms: number) => Promise<void>; nowMs?: () => number } = {},
): Promise<SafeStanding> {
  const first = await readSafeStanding(read, account, key, { budgetMs: opts.budgetMs });
  if (first.standing !== "not-owner" || !first.state) return first;
  const nowMs = opts.nowMs ?? Date.now;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const deadline = nowMs() + (opts.confirmBudgetMs ?? SAFE_SIGNIN_CONFIRM_BUDGET_MS);
  for (;;) {
    const remaining = deadline - nowMs();
    if (remaining <= 0) return { standing: "unread", state: null };
    const again = await readSafeStanding(read, account, key, { budgetMs: remaining, minBlock: first.state.block + 1 });
    if (again.standing !== "unread") return again;
    await sleep(opts.pollMs ?? SAFE_SIGNIN_CONFIRM_POLL_MS);
  }
}

// ── The table ───────────────────────────────────────────────────────────────

/** Where the account a sign-in asks about came from. */
export type SafeSignInSource = "own" | "bound" | "envelope";

/** Refusals this module words. The store words the rest with its existing errors. */
export const SAFE_SIGNIN_REFUSALS = Object.freeze([
  "removed-or-unfinished",
  "threshold",
  "not-ours",
  "not-set-up",
  "not-ready",
  "couldnt-check",
  "couldnt-fetch",
] as const);

/**
 * Every refusal. `removed` (a key the account no longer lists, whatever kind) is the store's own refusal, with its
 * one sentence; the `record-*` ones are the record guard's own errors, which the login already matches on.
 */
export type SafeSignInRefusal =
  | (typeof SAFE_SIGNIN_REFUSALS)[number]
  | "removed"
  | "record-mismatch"
  | "record-backup"
  | "record-other-device"
  | "record-unreadable";

const MESSAGES: Readonly<Record<(typeof SAFE_SIGNIN_REFUSALS)[number], string>> = Object.freeze({
  // An envelope-named account: a removal and an add that never landed look the same from here.
  "removed-or-unfinished":
    "This passkey isn't on your account - it was removed, or adding it didn't finish. Add it again from one of your other passkeys.",
  threshold: "This account needs more than one key to approve a change, which WoCo can't do - so it can't be opened here.",
  "not-ours": "This isn't an account WoCo can open.",
  "not-set-up": "This passkey wasn't fully set up. Add it again from one of your other passkeys.",
  "not-ready": "This passkey isn't ready on your account yet - try again in a moment.",
  "couldnt-check": "Couldn't check this passkey just now - try again in a moment.",
  "couldnt-fetch": "Couldn't fetch your account keys right now - try again.",
});

export function safeSignInRefusalMessage(refusal: (typeof SAFE_SIGNIN_REFUSALS)[number]): string {
  return MESSAGES[refusal];
}

/** A Safe sign-in refused by this module's own rules. */
export class SafeSignInRefusedError extends Error {
  constructor(readonly reason: (typeof SAFE_SIGNIN_REFUSALS)[number]) {
    super(MESSAGES[reason]);
    this.name = "SafeSignInRefusedError";
  }
}

export type SafeStandingDecision = { commit: true; checkSoon: boolean } | { commit: false; refusal: SafeSignInRefusal };

/**
 * The sign-in table (Fable C3). Pure. `checkSoon`: committed without the chain's word, so the
 * background check runs at once rather than on its throttle. The same for every kind of sign-in: a key
 * the account does not list was taken off it, passkey or email alike (5b4b-3 PR 3 rule 9b).
 */
export function safeStandingDecision(source: SafeSignInSource, standing: SafeKeyStanding): SafeStandingDecision {
  const envelope = source === "envelope";
  switch (standing) {
    case "owner":
      return { commit: true, checkSoon: false };
    case "counterfactual":
      // Only an account's own key can find it without code; an envelope naming one is not set up.
      return envelope ? { commit: false, refusal: "not-ready" } : { commit: true, checkSoon: false };
    case "not-owner":
      // An envelope-named account cannot tell a removal from an add that never landed (by where it was found, never by kind).
      return { commit: false, refusal: envelope ? "removed-or-unfinished" : "removed" };
    case "threshold":
      return { commit: false, refusal: "threshold" };
    case "not-ours":
      return { commit: false, refusal: "not-ours" };
    case "undeployed-foreign":
      // Bound: the binding was written on an "owner" answer, so no code is a replica behind.
      return envelope ? { commit: false, refusal: "not-ready" } : { commit: true, checkSoon: true };
    case "unread":
      // Bound or own: the device already holds the seed, the server still checks every request,
      // and nothing is signed or sealed until the ring read answers. An envelope has never been
      // confirmed for this key: refuse.
      return envelope ? { commit: false, refusal: "couldnt-check" } : { commit: true, checkSoon: true };
  }
}

// ── Records under Safe ──────────────────────────────────────────────────────

/**
 * A v2 record read for one credential. With an account to compare, as the Kernel's guard reads it.
 * With NONE (an added passkey whose envelope this PRF cannot find), any valid record means the
 * credential belongs to some account this sign-in did not reach: "mismatch". The sign-in takes that as
 * the reason only where a wrong PRF answer is the likely one (an absent envelope, an answer over QR).
 */
export function safeRecordReading(read: ContentFeedResult<unknown>, credentialId: string, account: string | null): PasskeyRecordReading {
  if (read.status === "absent") return "absent";
  if (read.status !== "found") return "unreadable";
  const record = parsePasskeyRecord(read.value, PASSKEY_RECORD_V2);
  if (!record) return "unknown-format";
  if (record.kind === "backup") return "backup";
  if (!account) return "mismatch";
  return record.commit === passkeyRecordCommit(account, credentialIdBytes(credentialId), PASSKEY_RECORD_V2) ? "match" : "mismatch";
}

// ── The passkey sign-in ─────────────────────────────────────────────────────

export interface SafePasskeySignInInput {
  /** "create": the account was made by this ceremony - its own counterfactual, nothing to read. */
  mode: "create" | "sign-in";
  /** The PRF-EOA (`seedAddr`). */
  key: string;
  handleKind: "added" | null;
  credentialId: string;
  attachment: PasskeyAttachment;
  /** This device's unwritten record from a create, if any. */
  pendingRecord: PendingPasskeyRecord | null;
}

/** Every read a sign-in may make. None writes. */
export interface SafePasskeySignInDeps {
  /** This device's binding for the key (by-stack storage), or null. */
  binding(): Promise<string | null>;
  readEnvelope(): Promise<SafePortabilityRead>;
  /** `signInStanding`, bounded. */
  readStanding(account: string, key: string): Promise<SafeStanding>;
  /** The credential's v2 record. `thorough`: past the gateway's first answer (always so for an answer from another device). */
  readRecord(thorough?: boolean): Promise<ContentFeedResult<unknown>>;
  /** The seed copy locked under this passkey for `account`, or null. */
  openLockedSeed(account: string): Promise<string | null>;
}

export type SafeSeedSource = { from: "own" } | { from: "locked" | "envelope"; identitySeed: string };

export type SafeSignInVerdict =
  | {
      commit: true;
      account: string;
      source: SafeSignInSource;
      standing: SafeKeyStanding;
      /** "own": the passkey's own seed (allowed: the account is the key's own). */
      seed: SafeSeedSource;
      /** Write `{ key -> account }`: only for an envelope-named account the chain listed the key on. */
      storeBinding: boolean;
      /** Lock `seed` under the passkey for `account`: only on an "owner" answer. */
      storeLockedSeed: boolean;
      /** The block the chain listed the key at ("owner" answers only): the device's read floor for a carried passkey. */
      ownerBlock: number | null;
      checkSoon: boolean;
    }
  | {
      commit: false;
      refusal: SafeSignInRefusal;
      /** Only when the locked copy is gone and the envelope names another account (as `store:2838`). */
      dropBinding: boolean;
    };

const refuse = (refusal: SafeSignInRefusal, dropBinding = false): SafeSignInVerdict => ({ commit: false, refusal, dropBinding });

/** A passkey sign-in under Safe. Read-only; the store acts on the verdict. */
export async function decideSafePasskeySignIn(input: SafePasskeySignInInput, deps: SafePasskeySignInDeps): Promise<SafeSignInVerdict> {
  const key = lower(input.key);
  if (input.mode === "create") {
    // A key minted a second ago has no chain history and no record yet (Fable C3b).
    return {
      commit: true,
      account: safeAccountAddress(key),
      source: "own",
      standing: "counterfactual",
      ownerBlock: null,
      seed: { from: "own" },
      storeBinding: false,
      storeLockedSeed: false,
      checkSoon: false,
    };
  }

  // Keyed by the credential, so it can start before the account is known (Fable Q5).
  const recordRead: Promise<ContentFeedResult<unknown>> = deps.readRecord().catch((e: unknown) => ({ status: "unavailable", reason: String(e) }));

  // The resolver (C1).
  let source: SafeSignInSource | null = null;
  let account: string | null = null;
  let envelope: SafePortabilityRead | null = null;
  let unresolved: SafeSignInRefusal = "not-set-up";
  const binding = await deps.binding();
  if (binding) {
    source = "bound";
    account = lower(binding);
  } else if (input.handleKind === "added") {
    envelope = await deps.readEnvelope();
    if (envelope.status === "found") {
      source = "envelope";
      account = envelope.value.account;
    } else {
      unresolved = envelope.status === "absent" ? "not-set-up" : "couldnt-fetch";
    }
  } else {
    source = "own";
    account = safeAccountAddress(key);
  }

  const standing = source && account ? await deps.readStanding(account, key) : null;
  const pendingMatches = account !== null && pendingRecordMatches(input.pendingRecord, input.credentialId, account);
  let reading = safeRecordReading(await recordRead, input.credentialId, account);
  // "No record" from the quick read, for an account the chain does not name this key on either: a passkey whose secret
  // has changed looks exactly like this, and would open a new, empty account. The full read decides (two doors T5.4).
  if (reading === "absent" && source === "own" && standing?.standing !== "owner" && input.attachment !== "cross-platform" && !pendingMatches) {
    const again: ContentFeedResult<unknown> = await deps.readRecord(true).catch((e: unknown) => ({ status: "unavailable", reason: String(e) }));
    // Unread: the quick "no record" was the answer this asks about, so nothing has confirmed it. Tried again later.
    if (again.status !== "found" && again.status !== "absent") return refuse("record-unreadable");
    reading = safeRecordReading(again, input.credentialId, account);
  }

  // A backup or a record naming another account explains the rest: it wins (C2). With no account
  // resolved, a record explains only a wrong PRF answer: an envelope this answer cannot find, given over
  // QR. Otherwise the envelope's own state is the true reason (Fable sign-off 1).
  if (reading === "backup") return refuse("record-backup");
  if (reading === "mismatch" && (account || (envelope?.status === "absent" && input.attachment === "cross-platform"))) {
    return refuse("record-mismatch");
  }
  if (!source || !account || !standing) return refuse(unresolved);

  const decision = safeStandingDecision(source, standing.standing);
  if (!decision.commit) return refuse(decision.refusal);

  const outcome = signInRecordOutcome(reading, input.attachment, pendingMatches);
  if (outcome === "other-device") return refuse("record-other-device");
  if (outcome === "unreadable") return refuse("record-unreadable");

  const owner = standing.standing === "owner";
  const committed = {
    commit: true as const,
    account,
    source,
    standing: standing.standing,
    ownerBlock: owner ? (standing.state?.block ?? null) : null,
    checkSoon: decision.checkSoon,
  };
  if (source === "own") return { ...committed, seed: { from: "own" }, storeBinding: false, storeLockedSeed: false };
  if (source === "envelope" && envelope?.status === "found") {
    return { ...committed, seed: { from: "envelope", identitySeed: envelope.value.identitySeed }, storeBinding: owner, storeLockedSeed: owner };
  }

  // Bound: the locked copy, else the envelope - and only one naming this same account.
  const locked = await deps.openLockedSeed(account);
  if (locked) return { ...committed, seed: { from: "locked", identitySeed: locked }, storeBinding: false, storeLockedSeed: false };
  const fetched = await deps.readEnvelope();
  if (fetched.status === "found") {
    if (fetched.value.account !== account) return refuse("couldnt-fetch", true);
    return { ...committed, seed: { from: "envelope", identitySeed: fetched.value.identitySeed }, storeBinding: false, storeLockedSeed: owner };
  }
  return refuse(fetched.status === "absent" ? "not-set-up" : "couldnt-fetch");
}

// ── The email sign-in ───────────────────────────────────────────────────────

export type SafeEmailVerdict =
  | { commit: true; account: string; standing: SafeKeyStanding; checkSoon: boolean }
  | { commit: false; refusal: SafeSignInRefusal };

/** An email (Web3Auth) key under Safe: always its own counterfactual; not an owner = taken off it, as any key. */
export async function decideSafeEmailSignIn(
  input: { key: string },
  deps: { readStanding(account: string, key: string): Promise<SafeStanding> },
): Promise<SafeEmailVerdict> {
  const key = lower(input.key);
  const account = safeAccountAddress(key);
  const { standing } = await deps.readStanding(account, key);
  const d = safeStandingDecision("own", standing);
  return d.commit ? { commit: true, account, standing, checkSoon: d.checkSoon } : { commit: false, refusal: d.refusal };
}

// ── Seeds and restore ───────────────────────────────────────────────────────

/**
 * Whether a passkey's own seed may be used for `parent` (C6): only for the account it made. A carried
 * passkey's own seed belongs to its own empty account; deriving it for the carried one would open a
 * different identity. Email seeds are not passkey seeds and always derive.
 */
export function maySafeDerivePasskeySeed(seedAddr: string, parent: string): boolean {
  return safeAccountAddress(lower(seedAddr)) === lower(parent);
}

/** A stored sign-in a restore may keep (C11): the key's own account, or the one it is bound to. */
export function safeRestoreValid(input: { kind: "passkey" | "email"; parent: string; seedAddr: string | null; binding: string | null }): boolean {
  if (!input.seedAddr) return false;
  const parent = lower(input.parent);
  if (safeAccountAddress(lower(input.seedAddr)) === parent) return true;
  return input.kind === "passkey" && !!input.binding && lower(input.binding) === parent;
}

// ── Background ──────────────────────────────────────────────────────────────

export const SAFE_BACKGROUND_THROTTLE_MS = 10 * 60_000;
/** A read whose block is further than this from the device clock proves nothing about now. */
export const SAFE_BACKGROUND_FRESH_SECS = 120;
const SECOND_READ_ATTEMPTS = 5;
const SECOND_READ_WAIT_MS = 2_000;

/** Two reads that evidence a removal of `key` (C4). Pure. */
export function safeRemovalEvidence(first: SafeAccountState, second: SafeAccountState, key: string, nowSecs: number): boolean {
  const k = lower(key);
  const removedIn = (s: SafeAccountState) => s.deployed && !s.owners.some((o) => lower(o) === k);
  const fresh = (s: SafeAccountState) => Math.abs(s.timestamp - nowSecs) <= SAFE_BACKGROUND_FRESH_SECS;
  return removedIn(first) && removedIn(second) && second.block > first.block && fresh(first) && fresh(second);
}

export interface SafeBackgroundDeps {
  /** `readAccount` bound to the account's env (the device floor applies). */
  read: SafeStandingReader;
  nowMs(): number;
  nowSecs(): number;
  /** Still signed in as this account and key? Checked after every await. */
  stillSame(account: string, key: string): boolean;
  /** Forget what this device holds for the key and sign out, with one sentence for every kind (PR 3 rule 9b). */
  onRemoved(account: string, key: string): Promise<void>;
  sleep(ms: number): Promise<void>;
}

export type SafeBackgroundOutcome = "removed" | "none" | "throttled" | "cancelled";

/**
 * The check after a commit: once per account per throttle window, at once when forced (a session the
 * server rejected). Anything but the evidence does nothing - threshold, not ours, unread, no code.
 */
export class SafeBackgroundCheck {
  private readonly last = new Map<string, number>();
  constructor(private readonly deps: SafeBackgroundDeps) {}

  async run(account: string, key: string, opts: { force?: boolean } = {}): Promise<SafeBackgroundOutcome> {
    const a = lower(account);
    const now = this.deps.nowMs();
    const prev = this.last.get(a);
    if (!opts.force && prev !== undefined && now - prev < SAFE_BACKGROUND_THROTTLE_MS) return "throttled";
    this.last.set(a, now);

    let first: SafeAccountState;
    try {
      first = await this.deps.read(a);
    } catch {
      // A read that did not answer does not use the window: the next trigger runs it again.
      if (prev === undefined) this.last.delete(a);
      else this.last.set(a, prev);
      return this.deps.stillSame(a, key) ? "none" : "cancelled";
    }
    if (!this.deps.stillSame(a, key)) return "cancelled";
    // No second read unless the first already looks like the evidence.
    if (!(first.deployed && this.notListed(first, key) && this.fresh(first))) return "none";

    let second: SafeAccountState | null = null;
    for (let i = 0; i < SECOND_READ_ATTEMPTS && !second; i++) {
      try {
        second = await this.deps.read(a, first.block + 1);
      } catch {
        if (!this.deps.stillSame(a, key)) return "cancelled";
        await this.deps.sleep(SECOND_READ_WAIT_MS);
      }
    }
    if (!this.deps.stillSame(a, key)) return "cancelled";
    if (!second || !safeRemovalEvidence(first, second, key, this.deps.nowSecs())) return "none";
    await this.deps.onRemoved(a, key);
    return "removed";
  }

  private notListed(s: SafeAccountState, key: string): boolean {
    const k = lower(key);
    return !s.owners.some((o) => lower(o) === k);
  }

  private fresh(s: SafeAccountState): boolean {
    return Math.abs(s.timestamp - this.deps.nowSecs()) <= SAFE_BACKGROUND_FRESH_SECS;
  }
}
