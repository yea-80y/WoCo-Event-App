/**
 * The one session kind a WoCo account has on each stack (Phase 5; Fable consult 12-03).
 *
 * A gate that wants "a WoCo account, not a wallet" (organising, Stripe onboarding) accepts
 * EXACTLY this kind, never both: under the Safe stack a "kernel" session cannot exist, and
 * accepting it anyway would be a second authority nothing tests.
 */

import type { AccountStack } from "@woco/shared/account/stack";
import type { VerifyDelegationResult } from "@woco/shared";

export function accountKindOf(stack: AccountStack): "kernel" | "safe" {
  return stack === "safe" ? "safe" : "kernel";
}

/** Unset is refused, never assumed. */
export function isAccountSession(stack: AccountStack, parentKind: VerifyDelegationResult["parentKind"]): boolean {
  return parentKind !== undefined && parentKind === accountKindOf(stack);
}
