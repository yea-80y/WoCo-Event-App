/**
 * One atomic read of a Safe account's OWNER SET: the block it was read at, whether the account
 * is deployed, its owners and its threshold.
 *
 * THE SET, NOT ONE KEY. A reader that asked only "is this key an owner?" would learn nothing
 * about the others: after a swap seen only through the new key, the removed key's own read on
 * a lagging replica says "owner" with nothing to contradict it. With the whole set, every read
 * is comparable to every other read of the same account, whoever presented it, and an older
 * set can be refused by its block (Fable, Phase 2 consult 2026-12-02).
 *
 * ONE eth_call (Multicall3 `aggregate3`), so every fact comes from one replica at one state:
 * a load-balanced RPC answers out of order, and the block is what lets a reader discard an
 * answer older than one it already acted on. On Base (OP Stack) `block.number` is the L2
 * block, so Multicall3's `getBlockNumber` orders reads (no precompile, unlike Arbitrum).
 *
 * UNDEPLOYED IS AN ANSWER, NOT A FAILURE. A call to an address with no code succeeds and
 * returns nothing, so `getOwners` and `getThreshold` both answer "success, 0 bytes" for an
 * account that is still counterfactual - a different shape from a failed call and from a
 * deployed Safe. Anything else is unreadable and the decoder throws, never a default: a
 * deployed account must name 1 to {@link SAFE_MAX_OWNERS} distinct owners (none zero or
 * Safe's sentinel) and a threshold from 1 to the owner count, as Safe itself enforces.
 * Checked on Base 2026-12-02 (`test/safe/owner-read.test.ts`).
 *
 * The answer is size-capped and time-limited: the account is caller-chosen, and a contract
 * there may answer `getOwners` with as much as the call's gas allows.
 *
 * Shared, hand-encoded: the server decides sessions from it, and a page that must not carry
 * viem can ask the same question.
 */

import { bytesToHex, concatBytes } from "@noble/hashes/utils.js";
import { decodeAggregate3Data, encodeAggregate3, ethCall, MULTICALL3_ADDRESS, RpcError, uintAt, type ViewCall } from "../chain/multicall.js";

/** `getBlockNumber()` on Multicall3. */
const GET_BLOCK_NUMBER = "0x42cbb15c";
/** `getOwners()` on Safe. */
const GET_OWNERS = "0xa0e67e2b";
/** `getThreshold()` on Safe. */
const GET_THRESHOLD = "0xe75235b8";

/** The most owners a WoCo account is read as having; more is unreadable (each one costs the reader). */
export const SAFE_MAX_OWNERS = 32;
/** The largest RPC answer accepted, in bytes. A 32-owner answer is under 4 KiB of JSON. */
export const SAFE_OWNER_READ_MAX_BYTES = 16 * 1024;
/** How long one read may take. viem's http default, which the Kernel owner read ran under. */
export const SAFE_OWNER_READ_TIMEOUT_MS = 10_000;

const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const ZERO = `0x${"0".repeat(40)}`;
const SENTINEL = `0x${"0".repeat(39)}1`;

/** What one read saw. An undeployed account has no owners and threshold 0. */
export interface SafeOwnersRead {
  /** The L2 block the read executed at. */
  block: number;
  deployed: boolean;
  /** Lowercase, sorted ascending: the SET (Safe's own list order carries no meaning). */
  owners: readonly string[];
  threshold: number;
}

/** The single `eth_call` (to Multicall3) that reads `account`'s owner set. */
export function safeOwnersReadCall(account: string): ViewCall {
  if (typeof account !== "string" || !ADDRESS_RE.test(account)) throw new Error("safe owner read: the account is a 20-byte address");
  const a = account.toLowerCase();
  const calls: ViewCall[] = [
    { target: MULTICALL3_ADDRESS, data: GET_BLOCK_NUMBER },
    { target: a, data: GET_OWNERS },
    { target: a, data: GET_THRESHOLD },
  ];
  return { target: MULTICALL3_ADDRESS, data: encodeAggregate3(calls) };
}

/**
 * The chain answered and the address HAS CODE, but not as a Safe this reader accepts: not a
 * Safe at all, more than {@link SAFE_MAX_OWNERS} owners, an owner list or threshold Safe itself
 * would refuse, or an answer too large to be an owner set. Distinct from a failed read on
 * purpose: a caller must treat it as deployed with no standing, never as "unknown", because
 * the counterfactual fallback is sound only for an address with no code (Fable, Phase 2
 * sign-off finding 3).
 */
export class SafeShapeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SafeShapeError";
  }
}

/**
 * `address[]` as Safe returns it: offset 0x20, a count, then one left-padded address per word.
 * In Safe's LIST order (an add inserts at the head), which a removal's `prev` needs; the set
 * readers below sort a copy.
 */
export function decodeSafeOwnerList(data: Uint8Array): string[] {
  if (data.length < 64 || uintAt(data, 0) !== 32n) throw new SafeShapeError("safe owner read: owners are not an address array");
  const n = uintAt(data, 1);
  if (n < 1n || n > BigInt(SAFE_MAX_OWNERS)) throw new SafeShapeError("safe owner read: owner count out of range");
  if (data.length !== 64 + 32 * Number(n)) throw new SafeShapeError("safe owner read: owners are not an address array");
  const owners: string[] = [];
  for (let i = 0; i < Number(n); i++) {
    const at = 64 + 32 * i;
    for (let k = at; k < at + 12; k++) if (data[k] !== 0) throw new SafeShapeError("safe owner read: an owner is not an address");
    const owner = `0x${bytesToHex(data.slice(at + 12, at + 32))}`;
    if (owner === ZERO || owner === SENTINEL) throw new SafeShapeError("safe owner read: an owner is the zero or sentinel address");
    owners.push(owner);
  }
  if (new Set(owners).size !== owners.length) throw new SafeShapeError("safe owner read: an owner is listed twice");
  return owners;
}

/**
 * Decode the answer to {@link safeOwnersReadCall}. Throws a plain Error when the answer is not
 * a readable aggregate3 with a block (the read failed), and {@link SafeShapeError} when it is
 * but the account answered neither as a Safe nor as "no code".
 */
export function decodeSafeOwnersRead(hex: string): SafeOwnersRead {
  const [blockData, ownersData, thresholdData] = decodeAggregate3Data(hex, 3);
  if (!blockData || blockData.length !== 32) throw new Error("safe owner read: no block");
  const block = uintAt(blockData, 0);
  if (block <= 0n || block > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("safe owner read: block out of range");

  if (ownersData && thresholdData && ownersData.length === 0 && thresholdData.length === 0) {
    return { block: Number(block), deployed: false, owners: [], threshold: 0 };
  }
  if (!ownersData || !thresholdData || thresholdData.length !== 32) {
    throw new SafeShapeError("safe owner read: account answered neither as a Safe nor as undeployed");
  }
  const owners = decodeSafeOwnerList(ownersData).sort();
  const threshold = uintAt(thresholdData, 0);
  if (threshold < 1n || threshold > BigInt(owners.length)) throw new SafeShapeError("safe owner read: threshold out of range");
  return { block: Number(block), deployed: true, owners, threshold: Number(threshold) };
}

/** `doFetch`, refusing an answer over `maxBytes` before it is parsed. Shared with `account-state.ts`. */
export function cappedFetch(doFetch: typeof fetch, onOversize: () => void, maxBytes: number = SAFE_OWNER_READ_MAX_BYTES): typeof fetch {
  return (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const resp = await doFetch(input, init);
    // A failed status is an outage, never an answer: hand it back unread so ethCall reports it
    // as one (429 keeps its rateLimited flag). Capping it first turned a large gateway error
    // page into "not a Safe" and refused every never-seen account (Fable, sign-off follow-up).
    if (!resp.ok) {
      await resp.body?.cancel().catch(() => {});
      return new Response(null, { status: resp.status, statusText: resp.statusText, headers: resp.headers });
    }
    const tooMuch = () => {
      onOversize();
      return new RpcError("chain read answered more than an owner set");
    };
    if (Number(resp.headers.get("content-length") ?? 0) > maxBytes) {
      await resp.body?.cancel().catch(() => {});
      throw tooMuch();
    }
    if (!resp.body) return resp;
    const reader = resp.body.getReader();
    const parts: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw tooMuch();
      }
      parts.push(value);
    }
    return new Response(concatBytes(...parts), { status: resp.status, statusText: resp.statusText, headers: resp.headers });
  }) as typeof fetch;
}

/**
 * Read `account`'s owner set at latest. Throws {@link SafeShapeError} when the account has code
 * that is not a Safe this reader accepts (an oversized answer included: an owner set never is
 * one); any other throw (RpcError, a timeout, an unreadable answer) means "unknown".
 */
export async function readSafeOwners(
  rpcUrl: string,
  account: string,
  doFetch: typeof fetch = fetch,
  signal?: AbortSignal,
  timeoutMs: number = SAFE_OWNER_READ_TIMEOUT_MS,
): Promise<SafeOwnersRead> {
  const call = safeOwnersReadCall(account);
  const limit = AbortSignal.timeout(timeoutMs);
  let oversized = false;
  let hex: string;
  try {
    hex = await ethCall(rpcUrl, call, cappedFetch(doFetch, () => (oversized = true)), signal ? AbortSignal.any([signal, limit]) : limit);
  } catch (err) {
    if (oversized) throw new SafeShapeError("safe owner read: the answer is larger than any owner set");
    throw err;
  }
  return decodeSafeOwnersRead(hex);
}
