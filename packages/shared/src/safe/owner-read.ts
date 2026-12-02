/**
 * One atomic read of a key's standing on a Safe account: the block it was read at, whether
 * the account is deployed, whether the key is an owner, and the account's threshold.
 *
 * ONE eth_call (Multicall3 `aggregate3`), so every fact comes from one replica at one state:
 * a load-balanced RPC answers out of order, and the block is what lets a reader discard an
 * answer older than one it already acted on. On Base (OP Stack) `block.number` is the L2
 * block, so Multicall3's `getBlockNumber` orders reads (no precompile, unlike Arbitrum).
 *
 * UNDEPLOYED IS AN ANSWER, NOT A FAILURE. A call to an address with no code succeeds and
 * returns nothing, so `isOwner` and `getThreshold` both answer "success, 0 bytes" for an
 * account that is still counterfactual - a different shape from a failed call (success = 0)
 * and from a deployed Safe (32-byte words). Anything else is unreadable, and the decoder
 * throws: never a default value. Checked on Base 2026-12-02 (`test/safe/owner-read.test.ts`).
 *
 * Shared, hand-encoded: the server decides sessions from it, and a page that must not carry
 * viem can ask the same question.
 */

import { boolAt, decodeAggregate3, ethCall, MULTICALL3_ADDRESS, encodeAggregate3, staticCall, uintAt, type ViewCall } from "../chain/multicall.js";

/** `getBlockNumber()` on Multicall3. */
const GET_BLOCK_NUMBER = "0x42cbb15c";
/** `isOwner(address)` on Safe. */
const IS_OWNER = "0x2f54bf6e";
/** `getThreshold()` on Safe. */
const GET_THRESHOLD = "0xe75235b8";

const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;

/** What one read saw. For an undeployed account `isOwner` is false and `threshold` 0. */
export interface SafeOwnerRead {
  /** The L2 block the read executed at. */
  block: number;
  deployed: boolean;
  isOwner: boolean;
  threshold: number;
}

/** The single `eth_call` (to Multicall3) that reads `key`'s standing on `account`. */
export function safeOwnerReadCall(account: string, key: string): ViewCall {
  if (!ADDRESS_RE.test(account) || !ADDRESS_RE.test(key)) throw new Error("safe owner read: account and key are 20-byte addresses");
  const calls: ViewCall[] = [
    { target: MULTICALL3_ADDRESS, data: GET_BLOCK_NUMBER },
    { target: account.toLowerCase(), data: staticCall(IS_OWNER, key.toLowerCase()) },
    { target: account.toLowerCase(), data: GET_THRESHOLD },
  ];
  return { target: MULTICALL3_ADDRESS, data: encodeAggregate3(calls) };
}

/** Decode the answer to {@link safeOwnerReadCall}. Throws when the answer is not one of the three shapes. */
export function decodeSafeOwnerRead(hex: string): SafeOwnerRead {
  const [blockWord, ownerWord, thresholdWord] = decodeAggregate3(hex, [32, 32, 32]);
  if (!blockWord) throw new Error("safe owner read: no block");
  const block = uintAt(blockWord, 0);
  if (block <= 0n || block > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("safe owner read: block out of range");

  if (ownerWord && thresholdWord) {
    const isOwner = boolAt(ownerWord, 0);
    const threshold = uintAt(thresholdWord, 0);
    if (isOwner === null) throw new Error("safe owner read: isOwner is not a bool");
    if (threshold > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("safe owner read: threshold out of range");
    return { block: Number(block), deployed: true, isOwner, threshold: Number(threshold) };
  }
  // Not both deployed-shaped: the only other acceptable answer is "no code at all".
  const [, ownerEmpty, thresholdEmpty] = decodeAggregate3(hex, [32, 0, 0]);
  if (ownerEmpty && thresholdEmpty) return { block: Number(block), deployed: false, isOwner: false, threshold: 0 };
  throw new Error("safe owner read: account answered neither as a Safe nor as undeployed");
}

/** Read `key`'s standing on `account` at latest. Throws RpcError or a decode error: the caller treats both as unknown. */
export async function readSafeOwner(
  rpcUrl: string,
  account: string,
  key: string,
  doFetch: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<SafeOwnerRead> {
  return decodeSafeOwnerRead(await ethCall(rpcUrl, safeOwnerReadCall(account, key), doFetch, signal));
}
