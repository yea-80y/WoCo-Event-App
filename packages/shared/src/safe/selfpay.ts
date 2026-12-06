/**
 * An account op the ACCOUNT pays for in its own ETH (Base + Safe move, Phase 4c; design = woco-ops
 * `phase4c-safe-selfpay-fable-20261203.md`, rules 2 and Q1).
 *
 * No paymaster, so the EntryPoint takes the fee from the account: up to the prefund (every limit
 * times the max fee), the unused part parked as the account's EntryPoint deposit. Every number in
 * the op is signed, but a bundler or an RPC chose them before signing, and v0.7 charges the
 * preVerificationGas in full and 10% of unused call gas. So the numbers are bounded here, from the
 * op's own bytes, by ONE function the pipeline and the signer both call (and the sign-in window
 * after Phase 7): a bug before the signer cannot make it sign a self-paid op of any cost.
 *
 * Pure and dependency-free, like the rest of `safe/`.
 */

import { safeOpMaxCost, SAFE_MAX_OP_COST_WEI } from "./sponsorship.js";
import type { SafeOperation } from "./safe-op.js";

/**
 * The most a self-paid op may ask for per field (Fable 12-03, from 16 estimates on both public
 * bundlers and the Phase 4 landings: first-op VGL max 486,757; deployed 111,024; CGL 82,407; PVG
 * 57,116). Unused VGL costs nothing; CGL costs 10% of the unused part; PVG is charged in full.
 * CGL grows with the removals in one op (5b4a, Base fork, ledger v3, execution only): one removal
 * with the ring 61,904; with the organiser key 117,458, both keys of a first rotation 147,410;
 * WoCo's largest (9 removals, both keys, the ring's first write) 264,570; an account Safe let grow
 * to 32 shrunk to one 535,893. 1,000,000 keeps every removal and its rotation in ONE op as far as
 * call gas goes (a split would leave the removed passkeys holding the current secret between the
 * two), with room for a bundler's buffer. preVerificationGas has its own ceiling, which that op's
 * 6.4 KB of calldata comes nearest to and this measurement does not cover; the cost cap still
 * bounds the whole op.
 */
export const SELF_PAY_CEILINGS = Object.freeze({
  verificationGasFirstOp: 800_000n,
  verificationGasDeployed: 300_000n,
  callGas: 1_000_000n,
  preVerificationGas: 150_000n,
});

export type SelfPayRefusal = "paymaster" | "fee" | "limit" | "cost";

/** A self-paid op this client will not sign. `reason` "cost" = over the cap (fees are high), else the numbers are wrong. */
export class SelfPayRefused extends Error {
  constructor(
    readonly reason: SelfPayRefusal,
    readonly detail: string,
  ) {
    super(`self-pay: ${detail}`);
    this.name = "SelfPayRefused";
  }
}

/**
 * The op's most possible cost (its prefund), or {@link SelfPayRefused}:
 * - `paymasterAndData` exactly "0x";
 * - `0 < tip` and `3 x tip <= max fee`. The client builds max fee = 2 x base + tip with tip <= base,
 *   so a third is the most a tip can be. It is the real guard against a tip next to the max fee,
 *   where the price stops following the base fee (tip == max fee is v0.7's legacy mode: the whole
 *   max fee is charged);
 * - every limit above 0 and within {@link SELF_PAY_CEILINGS} (verification by whether the op deploys);
 * - the prefund within `cap` (the shared cap; the most a dialog may ever ask for).
 */
export function checkSelfPaidOp(
  op: Pick<SafeOperation, "initCode" | "verificationGasLimit" | "callGasLimit" | "preVerificationGas" | "maxFeePerGas" | "maxPriorityFeePerGas" | "paymasterAndData">,
  cap: bigint = SAFE_MAX_OP_COST_WEI,
): bigint {
  if (op.paymasterAndData !== "0x") throw new SelfPayRefused("paymaster", "a self-paid op names a paymaster");
  const tip = op.maxPriorityFeePerGas;
  const max = op.maxFeePerGas;
  if (typeof tip !== "bigint" || typeof max !== "bigint" || tip <= 0n || tip >= max || 3n * tip > max) {
    throw new SelfPayRefused("fee", `tip ${String(tip)} against max fee ${String(max)}`);
  }
  const deploys = op.initCode !== "0x";
  const limits: [string, bigint, bigint][] = [
    ["verificationGasLimit", op.verificationGasLimit, deploys ? SELF_PAY_CEILINGS.verificationGasFirstOp : SELF_PAY_CEILINGS.verificationGasDeployed],
    ["callGasLimit", op.callGasLimit, SELF_PAY_CEILINGS.callGas],
    ["preVerificationGas", op.preVerificationGas, SELF_PAY_CEILINGS.preVerificationGas],
  ];
  for (const [name, v, ceiling] of limits) {
    if (typeof v !== "bigint" || v <= 0n || v > ceiling) throw new SelfPayRefused("limit", `${name} ${String(v)} outside 1..${ceiling}`);
  }
  const cost = safeOpMaxCost(op);
  if (cost > cap) throw new SelfPayRefused("cost", `op could cost ${cost} wei`);
  return cost;
}

/**
 * Whether these `paymasterAndData` bytes leave the ACCOUNT paying, for a signer that must bound such
 * an op whoever built it (Fable sign-off 12-03, change 1). EntryPoint v0.7 has the account pay for
 * "0x" AND for 52+ bytes whose first 20 are zero (address zero = no paymaster; the two u128 limits
 * after it still join the prefund). Under 52 non-empty bytes the EntryPoint refuses the op (AA93).
 * Anything that is not plainly a named paymaster counts as the account paying, so its bounds apply
 * and {@link checkSelfPaidOp} then refuses every form but "0x".
 */
export function accountPays(paymasterAndData: unknown): boolean {
  if (typeof paymasterAndData !== "string") return true;
  const p = paymasterAndData.toLowerCase();
  if (!/^0x[0-9a-f]*$/.test(p) || p.length < 2 + 52 * 2) return true;
  return p.startsWith(`0x${"0".repeat(40)}`);
}

/** What the Safe itself must pay at validation: the prefund less what its EntryPoint deposit already covers. */
export function selfPayFromBalance(maxCostWei: bigint, depositWei: bigint): bigint {
  return maxCostWei > depositWei ? maxCostWei - depositWei : 0n;
}
