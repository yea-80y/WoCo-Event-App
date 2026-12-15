/**
 * Device storage by account stack (Base + Safe move, 5b3; Fable consult D7/Q7).
 *
 * The auth database (IndexedDB) is named by stack: the session, the seed copies, the device key, the
 * credential pin - everything in it belongs to one stack's accounts, and a Safe build never opens the
 * Kernel's. localStorage keys that BOTH stacks would read under the same name for different accounts
 * (keyed by a key's address or by nothing) go through {@link stackKey}. Keys named by the account's own
 * address need nothing: a Safe account and a Kernel account never share an address.
 *
 * `apps/web/test/storage-by-stack.test.ts` classes every `woco:` literal in the app and the embed, and
 * fails on one that is not classed.
 */

import { ACCOUNT_STACK, type AccountStack } from "@woco/shared/account/stack";
import { SAFE_ACCOUNT_CHAIN_ID } from "@woco/shared/safe/stack";
import { IDB_NAME } from "@woco/shared/auth/constants";

const SAFE_PREFIX = `woco:safe:${SAFE_ACCOUNT_CHAIN_ID}:`;

/**
 * The name `base` (a `woco:` key) is stored under for `stack`: unchanged for the Kernel - byte for byte
 * today's - and under `woco:safe:8453:` for Safe, beside the Safe device marks.
 */
export function stackKey(base: string, stack: AccountStack = ACCOUNT_STACK): string {
  if (!base.startsWith("woco:") || base.startsWith(SAFE_PREFIX)) throw new Error(`stackKey: ${base} is not a base key`);
  if (stack === "kernel") return base;
  if (stack === "safe") return SAFE_PREFIX + base.slice("woco:".length);
  throw new Error(`stackKey: ${String(stack)} is not an account stack`);
}

/** The auth database's name for `stack`: today's for the Kernel. */
export function authDbName(stack: AccountStack = ACCOUNT_STACK): string {
  if (stack === "kernel") return IDB_NAME;
  if (stack === "safe") return `${IDB_NAME}-safe`;
  throw new Error(`authDbName: ${String(stack)} is not an account stack`);
}
