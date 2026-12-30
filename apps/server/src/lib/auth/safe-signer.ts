/**
 * May this key sign WoCo API sessions for this Safe account? (Base + Safe move, Phase 2.)
 *
 * DARK until the reset: nothing outside its tests calls this. The reset PR points
 * verify-delegation and the device-grant owner check here and deletes the Kernel path.
 * Ports kernel-owner.ts + kernel-owner-ordering.ts under the Phase 2 consult's ten rules;
 * each rule below names the Kernel rule it carries.
 *
 * THE READ (rule 1) is the account's whole owner SET, its threshold and the L2 block, in one
 * eth_call on Base (`@woco/shared/safe/owner-read`): size-capped, time-limited, and anything
 * that is neither a Safe nor "no code" is unreadable.
 *
 * STANDING (rule 2): a key may sign iff it is on the set AND the threshold is 1. Every WoCo
 * passkey is a full owner at threshold 1; an account someone raised above 1 chose
 * multi-key control and gets no single-key API session (the Kernel's `weight >= threshold`).
 *
 * ORDERING (rule 3, kernel-owner-ordering.ts): reads arrive out of order from a
 * load-balanced RPC, and a lagging replica still shows a set from before a swap. A read is
 * stale, decides nothing and is never cached when, from no later a block, it shows another
 * set (or no code) than:
 *   - the newest answer held in memory, of any age (the cache entry, kept for ordering after
 *     it stops confirming): this is the high-water mark - same-set reads at later blocks
 *     raise it, so a replica lagging into a window when a since-removed key was an owner is
 *     refused, record or not;
 *   - the durable record (the set and the block it was FIRST seen at), which survives a restart;
 * and when it lists a key floored at or after its block (a removal we saw, kept on disk:
 * the high-water mark of a restart). The same set is fresh at any block. Because the whole
 * set is compared, a swap seen through the NEW key retires the OLD key against every later
 * read, whoever presents it.
 *
 * NOT A SAFE: an address with code that does not answer as a Safe this reader accepts (more
 * than 32 owners, another contract) refuses every key. It is never "unknown": the
 * counterfactual fallback is sound only for an address with no code.
 *
 * THE DECISION (rule 4, `decideKernelOwnership`), pure and table-tested:
 *   fresh deployed read  -> standing decides, both ways
 *   undeployed read      -> refuse if recorded deployed here, or the key was seen moved off
 *                           this account on any chain; else the counterfactual
 *   unknown (RPC error, stale, over budget)
 *                        -> the same refusals, plus refuse if an op from the account was
 *                           sponsored; else the counterfactual
 *   "recorded deployed" includes a deployed answer held in memory, record or not.
 *
 * RECORDS (rules 5-6, 8): only a confirmed read creates one (#210); a change floors every
 * key that left (safe-accounts.ts).
 *
 * BOUNDS (rule 7, #163/#273): one cache entry per account, capped at 5,000; it may CONFIRM a
 * key, never condemn one - a denial from cache re-reads the chain. Deployed reads confirm for
 * 60 s, undeployed ones for 5 min (a forced refresh ends either at once; the entry stays,
 * for ordering only, until a newer answer replaces it or the cap evicts it). Failed and stale reads
 * are never cached. Concurrent callers share one read per account; the caller's read budget
 * is drawn only when a read STARTS. Two bounds stay rejected, as in kernel-owner.ts: no
 * counterfactual short-circuit (a retired first key would never be read), no negative cache
 * for failed reads (it defeats the client's one immediate retry).
 */

import { safeAccountAddress } from "@woco/shared/safe/account";
import { readSafeOwners, SafeShapeError, type SafeOwnersRead } from "@woco/shared/safe/owner-read";
import { SAFE_ACCOUNT_CHAIN_ID } from "@woco/shared/safe/stack";
import { getChainRpcUrl } from "../chain/event-contract.js";
import {
  getSafeOwnerRecord,
  isSafeAccountKnownDeployed,
  isSafeAccountSponsored,
  markSafeAccountSponsored,
  recordSafeKeyRemoved,
  safeAccountsLoadFailed,
  recordSafeOwnerSet,
  safeKeyExcludedAnywhere,
  safeKeyRemovedBlock,
  safeKeyLeftAtMs,
} from "./safe-accounts.js";

/** A read as the signer uses it: an answer, "error" (unknown), or "not-safe" (code that is
 *  not a Safe we accept: refuse, never unknown). */
export type SafeFetchResult = SafeOwnersRead | "error" | "not-safe";

/** What a caller may pass down. `chainReadAllowed` is consulted only when a read would START;
 *  false = no read, reported as unknown. Absent = unrestricted (internal callers, tests). */
export interface SafeReadOptions {
  chainReadAllowed?: () => boolean;
}

const CACHE_MAX = 5_000;
const DEPLOYED_TTL_MS = 60 * 1000;
const UNDEPLOYED_TTL_MS = 5 * 60 * 1000;

// ── Pure rules ──────────────────────────────────────────────────────────────

/** A read's set as one comparable value: sorted owners and threshold; null for no code. */
export function safeOwnerState(read: Pick<SafeOwnersRead, "deployed" | "owners" | "threshold">): string | null {
  return read.deployed ? `${[...read.owners].sort().join(",")}/${read.threshold}` : null;
}

/**
 * Judge a read against the recorded set (rule 3, `judgeOwnerRead`).
 *
 *   no record                         -> fresh
 *   same set as recorded              -> fresh, any block
 *   anything else, block <= recorded  -> stale (equal blocks too: one block has one state, so
 *                                        two different answers for it cannot both be honest)
 *   no code, later block              -> fresh; the decision refuses a known-deployed account
 *   another set, later block          -> change
 */
export function judgeSafeRead(
  record: { state: string; block: number } | undefined,
  read: { state: string | null; block: number },
): "fresh" | "change" | "stale" {
  if (!record) return "fresh";
  if (read.state === record.state) return "fresh";
  if (read.block <= record.block) return "stale";
  return read.state === null ? "fresh" : "change";
}

/** Rule 2: on the set, and the set alone decides (threshold 1). */
export function safeStanding(read: SafeOwnersRead, key: string): boolean {
  return read.deployed && read.threshold === 1 && read.owners.includes(key.toLowerCase());
}

export type SafeReadOutcome = { kind: "deployed"; standing: boolean } | { kind: "undeployed" } | { kind: "unknown" };

/** Rule 4: the decision over the facts it needs. Every row is a test. */
export function decideSafeSigner(args: {
  outcome: SafeReadOutcome;
  /** The key's own counterfactual account is this one: it is the FIRST owner. */
  counterfactualMatches: boolean;
  /** Recorded with an owner set on this chain. */
  knownDeployed: boolean;
  /** Seen, on any chain, with a set leaving this key out, or seen this key leave. */
  knownExcluded: boolean;
  /** An op from this account was sponsored (Phase 4). */
  sponsored: boolean;
}): boolean {
  const { outcome, counterfactualMatches, knownDeployed, knownExcluded, sponsored } = args;
  if (outcome.kind === "deployed") return outcome.standing;
  // "No code" from a replica serving older state looks exactly like an undeployed account,
  // so neither remaining outcome may fall back for an account seen with owners, or for a key
  // seen moved off it: the counterfactual says who CREATED it, not who controls it.
  if (knownDeployed || knownExcluded) return false;
  // Unknown is also caller-steerable (a spent read budget): an account we paid an op for is
  // deployed or about to be, so its first key gets no fallback then.
  if (outcome.kind === "unknown" && sponsored) return false;
  return counterfactualMatches;
}

// ── State ───────────────────────────────────────────────────────────────────

/**
 * account -> the newest answer accepted. It CONFIRMS a key within its TTL (#273), and orders
 * every later answer at any age: its block is the high-water mark, raised by same-set reads
 * too, which the durable record (first-seen block only, no disk write per read) is not.
 */
const _cache = new Map<string, { read: SafeOwnersRead; fetchedAt: number }>();
/** account -> the chain read in flight, shared by concurrent callers. */
const _inFlight = new Map<string, Promise<SafeOwnersRead>>();

let _fetchOverride: ((account: string) => Promise<SafeFetchResult>) | null = null;
/** Test seam: replaces the chain read (RPC-free tests); null restores. */
export function _setSafeOwnersFetchForTests(f: ((account: string) => Promise<SafeFetchResult>) | null): void {
  _fetchOverride = f;
}
export function _resetSafeSignerForTests(): void {
  _cache.clear();
  _inFlight.clear();
}
export function _safeCacheSizeForTests(): number {
  return _cache.size;
}

function capMap<K, V>(map: Map<K, V>, max: number): void {
  while (map.size > max) map.delete(map.keys().next().value as K);
}

function freshCached(account: string): SafeOwnersRead | undefined {
  const c = _cache.get(account);
  if (!c) return undefined;
  const ttl = c.read.deployed ? DEPLOYED_TTL_MS : UNDEPLOYED_TTL_MS;
  return Date.now() - c.fetchedAt < ttl ? c.read : undefined;
}

/** End the held answer's confirmation now; it stays for ordering. */
function expire(account: string): void {
  const c = _cache.get(account);
  if (c) c.fetchedAt = Number.NEGATIVE_INFINITY;
}

// ── Reads ───────────────────────────────────────────────────────────────────

function chainRead(account: string): Promise<SafeOwnersRead> {
  return (async () => {
    if (_fetchOverride) {
      const r = await _fetchOverride(account);
      if (r === "error") throw new Error("safe owners fetch override: error");
      if (r === "not-safe") throw new SafeShapeError("safe owners fetch override: not a Safe");
      return r;
    }
    return readSafeOwners(getChainRpcUrl(SAFE_ACCOUNT_CHAIN_ID), account);
  })();
}

/** One shared read per account; a forced refresh starts its own (it must postdate the call). */
function sharedRead(account: string): Promise<SafeOwnersRead> {
  const inFlight = _inFlight.get(account);
  if (inFlight) return inFlight;
  const p = chainRead(account);
  _inFlight.set(account, p);
  p.finally(() => _inFlight.delete(account)).catch(() => {});
  return p;
}

/**
 * Order a read against the record and update it (rules 3, 5, 6). `presenter` is the key whose
 * request caused the read: it decides whether a record may be CREATED, never what is decided.
 */
function observe(account: string, read: SafeOwnersRead, presenter: string | undefined): "stale" | "ok" {
  // A key we saw removed at or after this block cannot be on an honest set from it. The
  // floor is on disk, so this holds across a restart, when nothing newer is held in memory
  // (sign-off finding 1, `kernel-owner.ts:613-616`). A genuine re-add comes from a later block.
  const floored = read.deployed ? read.owners.find((k) => (safeKeyRemovedBlock(account, k) ?? -1) >= read.block) : undefined;
  if (floored !== undefined) {
    console.warn(`[safe-signer] stale owner read for ${account.slice(0, 10)}… discarded (block ${read.block} lists a key removed later)`);
    return "stale";
  }
  const rec = getSafeOwnerRecord(account);
  const recState = rec ? safeOwnerState({ deployed: true, owners: rec.owners, threshold: rec.threshold }) : null;
  const verdict = judgeSafeRead(rec && recState !== null ? { state: recState, block: rec.block } : undefined, {
    state: safeOwnerState(read),
    block: read.block,
  });
  if (verdict === "stale") {
    console.warn(`[safe-signer] stale owner read for ${account.slice(0, 10)}… discarded (block ${read.block}, set recorded at ${rec?.block})`);
    return "stale";
  }
  if (!read.deployed) return "ok";
  if (rec) {
    if (verdict === "change") {
      const left = rec.owners.filter((k) => !read.owners.includes(k));
      console.log(`[safe-signer] owner set changed for ${account.slice(0, 10)}… at block ${read.block} (${left.length} left)`);
      recordSafeOwnerSet(account, read.owners, read.threshold, read.block, left);
    }
    return "ok";
  }
  if (presenter === undefined) return "ok";
  if (read.owners.includes(presenter)) {
    recordSafeOwnerSet(account, read.owners, read.threshold, read.block, []);
  } else if (safeAccountAddress(presenter) === account) {
    // The first owner, reading itself off the set: it was on it at creation, so this is a
    // removal, and the only key whose counterfactual would readmit it is floored now.
    recordSafeOwnerSet(account, read.owners, read.threshold, read.block, [presenter]);
  }
  return "ok";
}

/** A read this caller may start or join, ordered and recorded. Never throws. */
async function fetchOwners(
  account: string,
  presenter: string | undefined,
  opts: SafeReadOptions,
  forced = false,
  minBlock?: number,
): Promise<SafeFetchResult | "behind"> {
  // Joining a read in flight costs nothing; starting one draws the caller's budget.
  if ((forced || !_inFlight.has(account)) && opts.chainReadAllowed && !opts.chainReadAllowed()) {
    console.warn(`[safe-signer] owner read for ${account.slice(0, 10)}… refused: read budget exhausted`);
    return "error";
  }
  try {
    const read = await (forced ? chainRead(account) : sharedRead(account));
    // Older than a change the caller saw land: it decides nothing, is not recorded and is not
    // cached, so the expired answer keeps re-reading instead of a lagging replica confirming a
    // key that change removed. `minBlock` can only make a read count for less.
    if (minBlock !== undefined && read.block < minBlock) return "behind";
    // Ordered against the newest answer held, record or not (sign-off finding 2): with no
    // record yet, a late answer for a removed key would otherwise be accepted and recorded.
    const held = _cache.get(account);
    if (held && read.block <= held.read.block && safeOwnerState(read) !== safeOwnerState(held.read)) {
      console.warn(`[safe-signer] stale owner read for ${account.slice(0, 10)}… discarded (block ${read.block}, newer answer at ${held.read.block})`);
      return "error";
    }
    if (observe(account, read, presenter) === "stale") return "error";
    if (!held || held.read.block <= read.block) {
      _cache.delete(account);
      _cache.set(account, { read, fetchedAt: Date.now() });
      capMap(_cache, CACHE_MAX);
    }
    return read;
  } catch (err) {
    if (err instanceof SafeShapeError) {
      console.warn(`[safe-signer] ${account.slice(0, 10)}… has code that is not a Safe we accept - refusing (${err.message})`);
      return "not-safe";
    }
    return "error";
  }
}

function decideFrom(read: SafeFetchResult, key: string, account: string): boolean {
  if (read === "not-safe") return false;
  if (read !== "error" && read.deployed) {
    return decideSafeSigner({
      outcome: { kind: "deployed", standing: safeStanding(read, key) },
      counterfactualMatches: false,
      knownDeployed: false,
      knownExcluded: false,
      sponsored: false,
    });
  }
  const outcome: SafeReadOutcome = read === "error" ? { kind: "unknown" } : { kind: "undeployed" };
  // A deployed answer held in memory counts as known deployed, record or not (finding 2):
  // over budget, the first key of an account we just read deployed gets no fallback.
  const knownDeployed = isSafeAccountKnownDeployed(account) || _cache.get(account)?.read.deployed === true;
  const knownExcluded = safeKeyExcludedAnywhere(account, key);
  const sponsored = isSafeAccountSponsored(account);
  if (knownDeployed || knownExcluded || (outcome.kind === "unknown" && sponsored)) {
    console.warn(
      `[safe-signer] owner read ${outcome.kind === "unknown" ? "failed" : "found no code"} for ` +
        `${knownDeployed ? "known-deployed" : knownExcluded ? "key-moved-off" : "sponsored"} ${account.slice(0, 10)}… - refusing`,
    );
  }
  return decideSafeSigner({
    outcome,
    counterfactualMatches: safeAccountAddress(key) === account,
    knownDeployed,
    knownExcluded,
    sponsored,
  });
}

// ── API ─────────────────────────────────────────────────────────────────────

/** May `key` (an OWNER key: the one that signed the session delegation) sign API sessions
 *  for the Safe account `account`? */
export async function isSafeSigner(key: string, account: string, opts: SafeReadOptions = {}): Promise<boolean> {
  const k = key.toLowerCase();
  const a = account.toLowerCase();
  const held = freshCached(a);
  // A held set listing a key floored at or after its block predates that removal: a cache
  // miss, never a refusal ("never condemns" holds). No writer today leaves such a cache, the
  // floor writers replace or agree with it; Phase 6 adds writers (Fable 12-03, 2d).
  const floor = safeKeyRemovedBlock(a, k);
  const cached = held?.deployed && held.owners.includes(k) && floor !== undefined && floor >= held.block ? undefined : held;
  if (cached && decideFrom(cached, k, a)) {
    // A cache-hit confirmation is a confirmed read: the read that filled the cache may have
    // been someone else's unconfirmed one, which created no record (#210).
    if (cached.deployed && !getSafeOwnerRecord(a)) recordSafeOwnerSet(a, cached.owners, cached.threshold, cached.block, []);
    return true;
  }
  // No cache, or a cached denial: a cache may confirm, never condemn (#273).
  const read = await fetchOwners(a, k, opts);
  return decideFrom(read === "behind" ? "error" : read, k, a);
}

/**
 * Rule 10: after an owner-changing op (a passkey removed, the email-to-passkey swap, a
 * recovery finished), read the account fresh - never a cached or already-running read -
 * so the change binds at once rather than at a TTL. `presenter` is the OWNER key that signed
 * the caller's session delegation (recovered by verify-delegation), never the session key:
 * a session key is never on the set, so it could not create the record. Returns the read,
 * "error" or "not-safe".
 *
 * `minBlock` (Phase 3 consult rule 14): the block the caller's op landed in. A read below it
 * answers "behind" and is used for nothing; the client retries until a read at or above it shows
 * the change, and only then removes device records and says "done". Only an owner's session
 * reaches this (the route), and the value can only refuse reads, never admit a key.
 */
export async function refreshSafeAccount(
  account: string,
  presenter: string | undefined,
  opts: SafeReadOptions & { minBlock?: number } = {},
): Promise<SafeFetchResult | "behind"> {
  const a = account.toLowerCase();
  const { minBlock } = opts;
  if (minBlock !== undefined && (!Number.isSafeInteger(minBlock) || minBlock < 0)) return "error";
  expire(a);
  return fetchOwners(a, presenter?.toLowerCase(), opts, true, minBlock);
}

/**
 * A signer of the account asked to remove `removedKey` (the device-record removal route).
 * Read fresh; if the key is off the set and there is EVIDENCE it was on it - a device
 * record (`knownDevice`), our own record of it on the set (floored by the read itself), or
 * it is the first owner - floor it durably. Returns whether the floor is in place. Only a
 * recorded account takes a floor, so this cannot grow the store. Never admits anything.
 * `presenter`: the caller's OWNER key, as for {@link refreshSafeAccount}.
 */
export async function noteSafeOwnerRemoved(
  removedKey: string,
  account: string,
  opts: SafeReadOptions & { presenter?: string; knownDevice?: boolean } = {},
): Promise<boolean> {
  const k = removedKey.toLowerCase();
  const a = account.toLowerCase();
  const read = await refreshSafeAccount(a, opts.presenter, opts);
  if (typeof read === "string" || !read.deployed || read.owners.includes(k)) return false;
  if (!getSafeOwnerRecord(a)) return false;
  if (safeKeyRemovedBlock(a, k) !== undefined) return true;
  if (opts.knownDevice !== true && safeAccountAddress(k) !== a) return false;
  recordSafeKeyRemoved(a, k, read.block);
  return true;
}

/**
 * Phase 4, the sponsorship webhook: an op from `account` is being paid for. Call THIS, not the
 * store's mark: the account may be deployed and its first key swapped within a cached "no
 * code" answer's 5 minutes, so that answer stops confirming now (sign-off, Phase 4 note).
 */
export function noteSafeAccountSponsored(account: string, opts: { unlocked: boolean }): boolean {
  const a = account.toLowerCase();
  // Rule 23: the op is paid for only when the mark holds. A store that failed to load is
  // failing open already (the fallback is back for every account): no new sponsorship on it.
  if (safeAccountsLoadFailed()) return false;
  const held = markSafeAccountSponsored(a, opts);
  if (_cache.get(a)?.read.deployed === false) expire(a);
  return held;
}

/** The latest block `key` was seen removed from `account`: evidence for DEVICE_REMOVED (rule 9). */
export function safeKeyRemovedAt(account: string, key: string): number | undefined {
  return safeKeyRemovedBlock(account.toLowerCase(), key.toLowerCase());
}

/** Server ms `key` was last seen leaving `account`'s set, kept after a re-add: a session it
 *  delegated at or before then is refused, with no code (Fable 12-03, 2c). */
export function safeKeyLeftAt(account: string, key: string): number | undefined {
  return safeKeyLeftAtMs(account.toLowerCase(), key.toLowerCase());
}
