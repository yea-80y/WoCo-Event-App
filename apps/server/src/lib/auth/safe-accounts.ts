/**
 * Durable record of what the server has read about each Safe account's OWNER SET
 * (Base + Safe move, Phase 2; ports kernel-deployed.ts). DARK until the reset: nothing
 * outside safe-signer.ts and its tests calls this.
 *
 * WHY IT EXISTS (#200, carried over). When a chain read fails, or a lagging replica says
 * "no code", the session check falls back to the counterfactual: the account address is
 * CREATE2 over its FIRST owner, so that key matches it forever, including after it was
 * removed. That is right for an account with no code (only the first key can deploy it)
 * and wrong for one that has owners on chain. This file remembers which accounts we have
 * SEEN deployed, so an unreadable chain refuses them instead.
 *
 * WHAT IT HOLDS, per account on a chain: the last owner set accepted as current with its
 * threshold, and the block that set was first seen at (the change-point every later read
 * is ordered against, safe-signer.ts); each key seen LEAVING the set and the latest block
 * it was seen gone (the evidence a session needs before it may tell a device "you were
 * removed"), with the server time of that sighting (`leftAt`, kept after a re-add); and `sponsored`, set when the sponsorship webhook (Phase 4) paid for an op
 * from the account. Memory of chain facts, never authority: nothing here can admit a key,
 * only refuse one.
 *
 * WHO GETS A RECORD (#210, carried over). Only a confirmed read creates one: the presenting
 * key is on the set it read, or it is the account's FIRST owner reading itself off the set
 * (which floors it at once). An unconfirmed read is acted on and never remembered, so a
 * caller cannot grow this file with accounts it does not hold. Updates come from any fresh
 * read of a recorded account.
 *
 * PER CHAIN, like the Kernel record (#489): "deployed" is a fact about an account ON A
 * CHAIN, and the same address exists on every chain. Only Base is read today
 * (`SAFE_ACCOUNT_CHAIN_ID`); a record from another chain is ignored for "deployed" and
 * still counts for "this key was moved off this account", which is a fact about the
 * account wherever it was seen.
 *
 * DURABILITY IS THE POINT: an in-memory record dies with every deploy and the window
 * reopens silently. Losing the file fails OPEN (the fallback resumes), so an unreadable
 * file is quarantined, never overwritten, and reported on health. It belongs on the
 * must-survive list beside kernel-deployed.json when the reset wires it in.
 */

import { readFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import { SAFE_ACCOUNT_CHAIN_ID } from "@woco/shared/safe/stack";
// Generic atomic-JSON writer (lives under marketing/ for historical reasons; see kernel-deployed.ts).
import { writeJsonAtomic } from "../marketing/persist.js";

/** Resolved on use, so a test can run in its own directory. */
const storeFile = (): string => join(process.cwd(), ".data", "safe-accounts.json");

interface SafeAccountRecord {
  chainId: number;
  /** ISO time of the first record for this account. */
  firstSeen: string;
  /** The owner set last accepted as current (lowercase, sorted), its threshold, and the
   *  block that set was FIRST seen at. Absent on a record that only says `sponsored`. */
  owners?: string[];
  threshold?: number;
  block?: number;
  setSeenAt?: string;
  /** Key (lowercase) → the latest block it was read OFF the set after being on it. */
  removed?: Record<string, number>;
  /** Key (lowercase) → server ms when its floor was last set or raised. NEVER cleared, also not
   *  when the key is added back: a session it delegated before that moment stays dead. A key with
   *  a device record has `notBefore`; the first passkey never has one (Fable 12-03, 2c). */
  leftAt?: Record<string, number>;
  /** The sponsorship webhook paid for an op from this account (Phase 4): it is deployed,
   *  or about to be. On an unreadable chain it is refused rather than given the fallback. */
  sponsored?: true;
  /** One of those ops was paid for while the account was UNLOCKED. Kept when it locks again (its ticket was
   *  replaced or sold on): WoCo still pays to let its owner back in and take a lost key off (owner 12-30). */
  unlockedOnce?: true;
}

interface StoreState {
  version: 1;
  /** `${chainId}:${account}` (lowercase) → record. */
  accounts: Record<string, SafeAccountRecord>;
}

let state: StoreState = { version: 1, accounts: {} };
let loaded = false;
let loadFailed = false;
/** account (lowercase) → its records on every chain. Derived, rebuilt on load and write, so
 *  the any-chain question stays O(1) on a caller-chosen address (#163). */
let byAddress = new Map<string, SafeAccountRecord[]>();

const recordKey = (account: string): string => `${SAFE_ACCOUNT_CHAIN_ID}:${account.toLowerCase()}`;

function current(account: string): SafeAccountRecord | undefined {
  const rec = state.accounts[recordKey(account)];
  return rec && rec.chainId === SAFE_ACCOUNT_CHAIN_ID ? rec : undefined;
}

function hasSet(rec: SafeAccountRecord | undefined): rec is SafeAccountRecord & { owners: string[]; threshold: number; block: number } {
  return rec !== undefined && Array.isArray(rec.owners) && typeof rec.threshold === "number" && typeof rec.block === "number";
}

function reindex(): void {
  byAddress = new Map();
  for (const [key, rec] of Object.entries(state.accounts)) {
    const addr = key.slice(key.lastIndexOf(":") + 1);
    const list = byAddress.get(addr);
    if (list) list.push(rec);
    else byAddress.set(addr, [rec]);
  }
}

function load(): void {
  if (loaded) return;
  loaded = true;
  const file = storeFile();
  try {
    const parsed = JSON.parse(readFileSync(file, "utf-8")) as StoreState;
    if (parsed?.version !== 1 || !parsed.accounts || typeof parsed.accounts !== "object") {
      throw new Error("file parsed but is not a version-1 account map");
    }
    state = { version: 1, accounts: parsed.accounts };
    reindex();
    console.log(`[safe-accounts] loaded ${Object.keys(state.accounts).length} observed Safe accounts`);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return;
    // Bytes we cannot use: the map stays empty, which fails OPEN (the counterfactual
    // fallback returns for every account). Loud, and preserved before any write can
    // replace it with the near-empty map.
    console.error(
      `[safe-accounts] CRITICAL: ${file} exists but could not be loaded - the counterfactual fallback ` +
        `is active again for every Safe account until this is repaired. Cause: ${(err as Error)?.message ?? err}`,
    );
    loadFailed = true;
    try {
      const quarantine = `${file}.corrupt.${Date.now()}`;
      renameSync(file, quarantine);
      console.error(`[safe-accounts] preserved the unreadable file at ${quarantine}`);
    } catch (renameErr) {
      console.error("[safe-accounts] could not quarantine the unreadable file:", renameErr);
    }
  }
}

function persist(): boolean {
  // Atomic: a torn write would parse as nothing and fail open with nothing to notice it.
  if (!writeJsonAtomic(storeFile(), state, "safe-accounts")) {
    console.error("[safe-accounts] persist failed - the record will not survive a restart");
    return false;
  }
  return true;
}

/** True when the store existed but could not be read: for /api/health. */
export function safeAccountsLoadFailed(): boolean {
  load();
  return loadFailed;
}

/** The set last accepted as current on this chain, or undefined when none is recorded. */
export function getSafeOwnerRecord(account: string): { owners: readonly string[]; threshold: number; block: number } | undefined {
  load();
  const rec = current(account);
  return hasSet(rec) ? { owners: rec.owners, threshold: rec.threshold, block: rec.block } : undefined;
}

/** Has this account been seen deployed (with an owner set) on this chain? */
export function isSafeAccountKnownDeployed(account: string): boolean {
  load();
  return hasSet(current(account));
}

/**
 * Accept `owners`/`threshold` as the account's current set, first seen at `block`, and floor
 * each key in `left` at `block` (kept at the latest block seen). A key ON the set loses any
 * floor: it was added back, so "removed" is no longer evidence about it, and the set's own
 * block already refuses any older read that still shows it off. The caller (safe-signer.ts)
 * has ordered the read and confirmed who may create a record. Writing what is already held
 * is a no-op: steady traffic costs no disk writes.
 */
export function recordSafeOwnerSet(
  account: string,
  owners: readonly string[],
  threshold: number,
  block: number,
  left: readonly string[],
): void {
  load();
  const existing = current(account);
  const set = [...owners].map((o) => o.toLowerCase()).sort();
  const removed = { ...(existing?.removed ?? {}) };
  const leftAt = { ...(existing?.leftAt ?? {}) };
  let floorMoved = false;
  for (const k of left) {
    const key = k.toLowerCase();
    if ((removed[key] ?? -1) < block) {
      removed[key] = block;
      leftAt[key] = Date.now();
      floorMoved = true;
    }
  }
  for (const key of set) {
    if (removed[key] !== undefined) {
      delete removed[key];
      floorMoved = true;
    }
  }
  // The same set keeps its change-point: only a different set moves `block`.
  const sameSet = hasSet(existing) && existing.threshold === threshold && existing.owners.join() === set.join();
  if (sameSet && !floorMoved) return;
  const now = new Date().toISOString();
  const { removed: _old, leftAt: _oldLeft, ...rest } = existing ?? ({} as Partial<SafeAccountRecord>);
  state.accounts[recordKey(account)] = {
    ...rest,
    chainId: SAFE_ACCOUNT_CHAIN_ID,
    firstSeen: existing?.firstSeen ?? now,
    owners: set,
    threshold,
    block: sameSet ? existing!.block : block,
    setSeenAt: sameSet ? existing!.setSeenAt : now,
    ...(Object.keys(removed).length ? { removed } : {}),
    ...(Object.keys(leftAt).length ? { leftAt } : {}),
  };
  reindex();
  persist();
}

/**
 * Floor `key` as read off a RECORDED account's set at `block` (kept at the latest block).
 * Only for an account with a record, so the file stays bounded by accounts we confirmed.
 */
export function recordSafeKeyRemoved(account: string, key: string, block: number): void {
  load();
  const rec = current(account);
  if (!hasSet(rec)) return;
  const k = key.toLowerCase();
  if ((rec.removed?.[k] ?? -1) >= block) return;
  rec.removed = { ...(rec.removed ?? {}), [k]: block };
  rec.leftAt = { ...(rec.leftAt ?? {}), [k]: Date.now() };
  persist();
}

/** Server ms when `key`'s floor on this account was last set or raised; kept after a re-add. */
export function safeKeyLeftAtMs(account: string, key: string): number | undefined {
  load();
  return current(account)?.leftAt?.[key.toLowerCase()];
}

/** The latest block `key` was seen removed from this account on this chain: the evidence
 *  a session needs before it tells a device it was removed. */
export function safeKeyRemovedBlock(account: string, key: string): number | undefined {
  load();
  return current(account)?.removed?.[key.toLowerCase()];
}

/**
 * Has this account, on ANY chain, been seen with a set that leaves `key` out? A fact about
 * the account, not a chain: the first key matches the counterfactual on every chain at once,
 * so a key the account moved away from anywhere is no evidence of control on a chain where
 * it reads undeployed (#489's lesson, kernel-deployed.ts). A floored key is always off its
 * record's set (adding it back clears the floor), so this covers "seen removed" too.
 */
export function safeKeyExcludedAnywhere(account: string, key: string): boolean {
  load();
  const k = key.toLowerCase();
  const records = byAddress.get(account.toLowerCase());
  if (!records) return false;
  return records.some((rec) => hasSet(rec) && !rec.owners.includes(k));
}

/**
 * WoCo's paymaster signed for an op from this account (Phase 4). Only the sponsor policy
 * (`lib/safe-gas/policy.ts`, behind a signed session) may mark one: a forged mark costs the
 * account only the outage fallback (Fable, Phase 2 consult answer 5). It calls
 * `noteSafeAccountSponsored` in safe-signer.ts, which also ends a cached "no code"
 * confirmation; never this directly.
 *
 * `unlocked`: the account was unlocked when WoCo paid. Never cleared, so an op paid while locked leaves it.
 */
export function markSafeAccountSponsored(account: string, opts: { unlocked: boolean }): boolean {
  load();
  const existing = current(account);
  if (existing?.sponsored && (existing.unlockedOnce || !opts.unlocked)) return true;
  const key = recordKey(account);
  const before = state.accounts[key];
  state.accounts[key] = {
    ...(existing ?? {}),
    chainId: SAFE_ACCOUNT_CHAIN_ID,
    firstSeen: existing?.firstSeen ?? new Date().toISOString(),
    sponsored: true,
    ...(opts.unlocked ? { unlockedOnce: true as const } : {}),
  };
  reindex();
  if (persist()) return true;
  // Not on disk: undone in memory too, so the next attempt writes again instead of reading
  // "already marked" (Phase 4 rule 23 refuses the op until the mark holds).
  if (before === undefined) delete state.accounts[key];
  else state.accounts[key] = before;
  reindex();
  return false;
}

/** Was an op from this account sponsored, on this chain? */
export function isSafeAccountSponsored(account: string): boolean {
  load();
  return current(account)?.sponsored === true;
}

/**
 * Has WoCo paid for a change to this account while it was unlocked? The server's own mark, never "it has a key ring":
 * anyone can set a ring with their own ETH, and would then have every later change paid for. Lost with the file, an
 * account that has locked again is refused until it is unlocked; an unlocked one is unaffected.
 */
export function safeAccountUnlockedOnce(account: string): boolean {
  load();
  return current(account)?.unlockedOnce === true;
}

/** Test seam: drops the in-memory map and reloads on next access. */
export function _resetSafeAccountsForTests(): void {
  state = { version: 1, accounts: {} };
  byAddress = new Map();
  loaded = false;
  loadFailed = false;
}
