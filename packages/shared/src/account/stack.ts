/**
 * Which accounts WoCo runs on, and the chain they live on (Phase 5, the Base reset).
 *
 *   "kernel": ZeroDev Kernel v3.1 on Arbitrum One (KERNEL_CHAIN_ID) - what is live.
 *   "safe":   Safe 1.4.1 + Safe4337Module on Base (SAFE_ACCOUNT_CHAIN_ID).
 *
 * ONE COMPILE-TIME SELECTOR, NOT A FEATURE FLAG (Fable consult 12-03, answer 1). Its off side is
 * not "the rail is closed" but "the other accounts are the accounts", so it is never per account
 * (two authorities) and never server env (a STEP 2 change would decide who may sign in). Client
 * and server read this same constant. The server binds it once, at the mount (`verifyDelegation`,
 * the route factories), and no request can choose a stack.
 *
 * `ACCOUNT_CHAIN_ID` is DERIVED, never set: the accounts, their key ring, device grants, box keys
 * and the ledger an account signs for are one chain by definition (plan, Phase 1). Env-side chains
 * (`WOCO_EVENT_CHAIN_ID`, `SUB_ENS_CHAIN_ID`) are checked against it at boot.
 *
 * The flip to "safe" is its own one-line PR (5d), run with the owner from the runbook.
 */

import { KERNEL_CHAIN_ID } from "../kernel/chain.js";
import { SAFE_ACCOUNT_CHAIN_ID } from "../safe/stack.js";

export type AccountStack = "kernel" | "safe";

/** Typed as the union so every branch on it type-checks while one side is dark. */
export const ACCOUNT_STACK: AccountStack = "kernel";

export const ACCOUNT_CHAIN_IDS = { kernel: KERNEL_CHAIN_ID, safe: SAFE_ACCOUNT_CHAIN_ID } as const;

export type AccountChainId = (typeof ACCOUNT_CHAIN_IDS)[AccountStack];

export function accountChainIdOf(stack: AccountStack): AccountChainId {
  if (stack !== "kernel" && stack !== "safe") throw new Error(`${String(stack)} is not an account stack`);
  return ACCOUNT_CHAIN_IDS[stack];
}

export const ACCOUNT_CHAIN_ID: AccountChainId = accountChainIdOf(ACCOUNT_STACK);

/** For a format builder: a chain no account stack lives on is a bug, never a domain. */
export function assertAccountChainId(chainId: number): AccountChainId {
  if (chainId !== ACCOUNT_CHAIN_IDS.kernel && chainId !== ACCOUNT_CHAIN_IDS.safe) {
    throw new Error(`${chainId} is not an accounts' chain`);
  }
  return chainId;
}
