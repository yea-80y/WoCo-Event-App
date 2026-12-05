/**
 * What a Safe account's changes ask the PERSON (Base + Safe move): the self-pay ask, the offer to pay
 * from the account when WoCo cannot, and the unlock sheet when WoCo pays only after one. The auth
 * store builds every Safe env with these (`safe-store.ts` `safeOpsEnv`) and calls `onSafeSignOut` at
 * every sign-out under Safe.
 *
 * 5b3 ships this with NO prompts: no ask means no self-pay env can be built and no offer is made, so
 * every change goes the sponsored way or is refused. 5b5 (the self-pay UI) fills these in - this file
 * and its screens are 5b5's, and the store does not change for it.
 */

import type { LiveSafeEnvOptions } from "./safe-account-env.js";
import { clearCustomSafeBundlers } from "./safe-bundlers.js";

export type SafeEnvPrompts = Pick<LiveSafeEnvOptions, "confirmSelfPay" | "offerSelfPay" | "unlock">;

/** The prompts every Safe env is built with. None yet (5b5). */
export function safeEnvPrompts(): SafeEnvPrompts {
  return {};
}

/** At every sign-out under Safe: the person's own payment services go with the session (4c). */
export async function onSafeSignOut(): Promise<void> {
  clearCustomSafeBundlers();
}
