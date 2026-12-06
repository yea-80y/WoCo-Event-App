/**
 * The ONE read a client signs an account op against (Base + Safe move, Phase 3; Fable rule 3).
 *
 * One `eth_call` (Multicall3 `aggregate3`), so every fact is from one replica at one state:
 *   chain id, block number and timestamp; the owners IN LIST ORDER (a removal's `prev` needs it)
 *   and the threshold; `getModulesPaginated(sentinel, 10)`; the fallback-handler, guard and
 *   singleton storage slots; `EntryPoint.getNonce(account, 0)`; `ringOf(account)` on the key ring.
 *
 * The nonce is what binds an op to this read: any other op that lands first (another device, an
 * earlier tab) moves it, and ours then fails validation (AA25) - refused, and free. A change made
 * OUTSIDE the EntryPoint (an `execTransaction`) leaves the nonce alone; the owner calls then
 * fail closed on their own (`removeOwner` with a stale `prev` reverts GS205) and the ring by its
 * compare-and-swap (StaleRing).
 *
 * The chain id is read too: a Base account's twin exists on every chain the Safe contracts are on,
 * controlled there by its FIRST key, so an RPC pointed at the wrong chain must fail the read, not
 * answer for the twin.
 *
 * Undeployed is an answer (every account call succeeds with 0 bytes, nonce 0). Anything else that
 * is not a Safe this reader accepts throws {@link SafeShapeError}; a failed or inconsistent answer
 * throws a plain Error ("unknown"). Shape (modules, handler, guard, singleton) is REPORTED, not
 * refused here: {@link safeAccountShapeIssues} - an add or an upgrade refuses on it, a removal
 * proceeds (removing a key is never worse).
 */

import { bytesToHex } from "@noble/hashes/utils.js";
import { decodeAggregate3Data, encodeAggregate3, ethCall, MULTICALL3_ADDRESS, staticCall, uintAt, type BlockTag, type ViewCall } from "../chain/multicall.js";
import { anchorToRingRef } from "../keyring/anchor.js";
import { cappedFetch, decodeSafeOwnerList, SafeShapeError, SAFE_OWNER_READ_MAX_BYTES, SAFE_OWNER_READ_TIMEOUT_MS } from "./owner-read.js";
import { ENTRY_POINT_V07_ADDRESS, SAFE_4337_MODULE_ADDRESS, SAFE_ACCOUNT_CHAIN_ID, SAFE_L2_SINGLETON_ADDRESS } from "./stack.js";

export type { BlockTag as SafeBlockTag } from "../chain/multicall.js";

/** keccak256("fallback_manager.handler.address"): Safe 1.4.1's fallback-handler slot. */
export const SAFE_FALLBACK_HANDLER_SLOT = "0x6c9a6c4a39284e37ed1cf53d337577d14212a4870fb976a4366c693b939918d5";
/** keccak256("guard_manager.guard.address"): Safe 1.4.1's guard slot. */
export const SAFE_GUARD_SLOT = "0x4a204f620c8c5ccdca3fd54d003badd85ba500436a431f0cbda4f558c93c34c8";
/** Modules read per page: more than one is already a shape this client refuses to add under. */
export const SAFE_MODULE_PAGE = 10;

const SENTINEL = `0x${"0".repeat(39)}1`;
const ZERO = `0x${"0".repeat(40)}`;
const ZERO_WORD = `0x${"0".repeat(64)}`;
const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;

const SEL = {
  getChainId: "0x3408e470",
  getBlockNumber: "0x42cbb15c",
  getCurrentBlockTimestamp: "0x0f28c97d",
  getOwners: "0xa0e67e2b",
  getThreshold: "0xe75235b8",
  getModulesPaginated: "0xcc2f8452",
  getStorageAt: "0x5624b25b",
  getNonce: "0x35567e1a",
  ringOf: "0x8075257a",
  accountKey: "0xf5b46825",
} as const;

/**
 * Ledger v3's `accountKey(account)`: the organiser key every event naming the account follows (zero = never set),
 * and its epoch (each move kills every organiser signature made before it).
 */
export interface SafeAccountKeyState {
  /** Lowercase; zero when the account never set one. */
  key: string;
  epoch: bigint;
}

/** What the one read saw. Slot values are whole words (0x + 64 hex), so planted junk never reads as an address. */
export interface SafeAccountState {
  chainId: number;
  block: number;
  /** The block's timestamp (seconds): the clock an op's validity is set from. */
  timestamp: number;
  deployed: boolean;
  /** Lowercase, Safe's LIST order (head first). Empty when undeployed. */
  owners: readonly string[];
  threshold: number;
  modules: readonly string[];
  /** `getModulesPaginated`'s `next`: the sentinel when the page holds every module. */
  moduleNext: string;
  fallbackHandler: string;
  guard: string;
  singleton: string;
  /** `EntryPoint.getNonce(account, 0)`: the only nonce key WoCo signs at. */
  nonce: bigint;
  /** The account's current ring reference (64 hex), or null for none yet. */
  ring: string | null;
  /**
   * The ledger's account key, when the read was asked to include the ledger (5b4b): a rotation decides from it,
   * at this block, whether the outgoing key is recorded first. Absent or null = not read, never "zero".
   */
  accountKey?: SafeAccountKeyState | null;
}

/**
 * The single `eth_call` (to Multicall3) for `account`, with the key ring at `keyRing` and, when given, ledger
 * v3's `accountKey(account)` at `ledger` as a twelfth call.
 */
export function safeAccountStateCall(account: string, keyRing: string, ledger: string | null = null): ViewCall {
  if (!ADDRESS_RE.test(account) || !ADDRESS_RE.test(keyRing) || (ledger !== null && !ADDRESS_RE.test(ledger))) {
    throw new Error("safe account read: addresses only");
  }
  const a = account.toLowerCase();
  const calls: ViewCall[] = [
    { target: MULTICALL3_ADDRESS, data: SEL.getChainId },
    { target: MULTICALL3_ADDRESS, data: SEL.getBlockNumber },
    { target: MULTICALL3_ADDRESS, data: SEL.getCurrentBlockTimestamp },
    { target: a, data: SEL.getOwners },
    { target: a, data: SEL.getThreshold },
    { target: a, data: staticCall(SEL.getModulesPaginated, SENTINEL, SAFE_MODULE_PAGE) },
    { target: a, data: staticCall(SEL.getStorageAt, SAFE_FALLBACK_HANDLER_SLOT, 1) },
    { target: a, data: staticCall(SEL.getStorageAt, SAFE_GUARD_SLOT, 1) },
    { target: a, data: staticCall(SEL.getStorageAt, 0, 1) },
    { target: ENTRY_POINT_V07_ADDRESS.toLowerCase(), data: staticCall(SEL.getNonce, a, 0) },
    { target: keyRing.toLowerCase(), data: staticCall(SEL.ringOf, a) },
  ];
  if (ledger !== null) calls.push({ target: ledger.toLowerCase(), data: staticCall(SEL.accountKey, a) });
  return { target: MULTICALL3_ADDRESS, data: encodeAggregate3(calls) };
}

/**
 * `accountKey`'s `(address key, uint64 epoch)`, exactly. Anything else - a pin with no code answers an empty
 * success - fails the whole read: unknown, so nothing is signed against a ledger that is not there.
 */
function accountKeyAnswer(d: Answer): SafeAccountKeyState {
  if (!d || d.length !== 64) throw new Error("safe account read: the ledger did not answer accountKey (no ledger at the pin?)");
  for (let k = 0; k < 12; k++) if (d[k] !== 0) throw new Error("safe account read: the ledger's account key is not an address");
  const epoch = uintAt(d, 1);
  if (epoch >= 1n << 64n) throw new Error("safe account read: the ledger's epoch is out of range");
  return { key: `0x${bytesToHex(d.slice(12, 32))}`, epoch };
}

const wordHex = (d: Uint8Array, i: number) => `0x${bytesToHex(d.slice(i * 32, i * 32 + 32))}`;

type Answer = Uint8Array | null | undefined;

function uintWord(d: Answer, what: string): bigint {
  if (!d || d.length !== 32) throw new Error(`safe account read: no ${what}`);
  return uintAt(d, 0);
}

function smallUint(d: Answer, what: string): number {
  const v = uintWord(d, what);
  if (v > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error(`safe account read: ${what} out of range`);
  return Number(v);
}

/** `getStorageAt(slot, 1)`: `bytes` holding one word. */
function storageWord(d: Answer): string {
  if (!d || d.length !== 96 || uintAt(d, 0) !== 32n || uintAt(d, 1) !== 32n) throw new SafeShapeError("safe account read: a storage read is not one word");
  return wordHex(d, 2);
}

/** `getModulesPaginated`: `(address[] array, address next)`. */
function modulesPage(d: Answer): { modules: string[]; next: string } {
  if (!d || d.length < 96 || uintAt(d, 0) !== 64n) throw new SafeShapeError("safe account read: modules are not a page");
  const n = uintAt(d, 2);
  if (n > BigInt(SAFE_MODULE_PAGE) || d.length !== 96 + 32 * Number(n)) throw new SafeShapeError("safe account read: modules are not a page");
  const asAddress = (i: number) => {
    for (let k = i * 32; k < i * 32 + 12; k++) if (d[k] !== 0) throw new SafeShapeError("safe account read: a module is not an address");
    return `0x${bytesToHex(d.slice(i * 32 + 12, i * 32 + 32))}`;
  };
  return { modules: Array.from({ length: Number(n) }, (_, i) => asAddress(3 + i)), next: asAddress(1) };
}

/** Decode the answer to {@link safeAccountStateCall}; `withLedger` when it was asked with a ledger (twelve calls). */
export function decodeSafeAccountState(hex: string, withLedger = false): SafeAccountState {
  const [chain, blk, time, owners, threshold, modules, handler, guard, singleton, nonceD, ringD, keyD] = decodeAggregate3Data(hex, withLedger ? 12 : 11);
  const chainId = smallUint(chain, "chain id");
  if (chainId !== SAFE_ACCOUNT_CHAIN_ID) throw new Error(`safe account read: the RPC answered for chain ${chainId}, not Base`);
  const block = smallUint(blk, "block");
  const timestamp = smallUint(time, "timestamp");
  if (block <= 0 || timestamp <= 0) throw new Error("safe account read: no block");
  const nonce = uintWord(nonceD, "nonce");
  if (!ringD || ringD.length !== 32) throw new Error("safe account read: the key ring did not answer (no anchor on this chain?)");
  const ring = anchorToRingRef(wordHex(ringD, 0));
  const accountKey = { accountKey: withLedger ? accountKeyAnswer(keyD) : null };

  const accountAnswers = [owners, threshold, modules, handler, guard, singleton];
  if (accountAnswers.every((d) => d !== null && d.length === 0)) {
    // No code. An op that landed would have deployed it, so a moved nonce here is a replica
    // contradicting itself: unknown, never "undeployed".
    if (nonce !== 0n) throw new Error("safe account read: no code but a used nonce");
    return {
      chainId, block, timestamp, deployed: false, owners: [], threshold: 0, modules: [], moduleNext: ZERO,
      fallbackHandler: ZERO_WORD, guard: ZERO_WORD, singleton: ZERO_WORD, nonce, ring, ...accountKey,
    };
  }
  if (!owners || !threshold || threshold.length !== 32) throw new SafeShapeError("safe account read: answered neither as a Safe nor as undeployed");
  const list = decodeSafeOwnerList(owners);
  const t = uintAt(threshold, 0);
  if (t < 1n || t > BigInt(list.length)) throw new SafeShapeError("safe account read: threshold out of range");
  const page = modulesPage(modules);
  return {
    chainId, block, timestamp, deployed: true, owners: list, threshold: Number(t), modules: page.modules, moduleNext: page.next,
    fallbackHandler: storageWord(handler), guard: storageWord(guard), singleton: storageWord(singleton), nonce, ring, ...accountKey,
  };
}

const asWord = (address: string) => `0x${address.slice(2).toLowerCase().padStart(64, "0")}`;

/**
 * How a deployed account differs from the one shape WoCo creates (rule 6): exactly the 4337
 * module enabled, the module as fallback handler, no guard, the SafeL2 singleton. Empty = ours.
 * An undeployed account has no shape to differ in.
 */
export function safeAccountShapeIssues(s: SafeAccountState): string[] {
  if (!s.deployed) return [];
  const issues: string[] = [];
  if (s.modules.length !== 1 || s.modules[0] !== SAFE_4337_MODULE_ADDRESS || s.moduleNext !== SENTINEL) issues.push("modules");
  if (s.fallbackHandler !== asWord(SAFE_4337_MODULE_ADDRESS)) issues.push("fallback handler");
  if (s.guard !== ZERO_WORD) issues.push("guard");
  if (s.singleton !== asWord(SAFE_L2_SINGLETON_ADDRESS)) issues.push("singleton");
  return issues;
}

/**
 * Read `account`'s state at latest, or at `blockTag`. Throws {@link SafeShapeError} for code that is not a Safe this
 * reader accepts; any other throw means "unknown". Size-capped and time-limited like the owner read.
 * `ledger`: also read ledger v3's account key there, in the same call. `safe` (5b4b-1b): `block` is then the safe
 * head's own number, from the same call as the ring and key - so a removal's wait needs no second request.
 */
export async function readSafeAccountState(
  rpcUrl: string,
  account: string,
  keyRing: string,
  doFetch: typeof fetch = fetch,
  signal?: AbortSignal,
  timeoutMs: number = SAFE_OWNER_READ_TIMEOUT_MS,
  ledger: string | null = null,
  blockTag: BlockTag = "latest",
): Promise<SafeAccountState> {
  const call = safeAccountStateCall(account, keyRing, ledger);
  const limit = AbortSignal.timeout(timeoutMs);
  let oversized = false;
  let hex: string;
  try {
    hex = await ethCall(rpcUrl, call, cappedFetch(doFetch, () => (oversized = true), SAFE_OWNER_READ_MAX_BYTES), signal ? AbortSignal.any([signal, limit]) : limit, blockTag);
  } catch (err) {
    if (oversized) throw new SafeShapeError("safe account read: the answer is larger than any account state");
    throw err;
  }
  return decodeSafeAccountState(hex, ledger !== null);
}
