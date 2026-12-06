/**
 * What a Safe account's changes ask the PERSON (Base + Safe move). The auth store builds every Safe env
 * with these (`safe-store.ts` `safeOpsEnv`) and calls `onSafeSignOut` at every sign-out under Safe.
 *
 * The ticket-unlock sheet only (5b5): WoCo pays for changes to an unlocked account, so a "locked" refusal
 * opens the sheet once and the change is planned again. Nothing asks about paying: the self-pay screens
 * (the offer, the ask, the services list) are parked until after Phase 7 (owner 12-05), so a change is paid
 * by WoCo or refused with the plain sponsor copy.
 *
 * A change the person did not start (the unlock's own background writes) must be made on an env with NO
 * sponsorHooks (`{ ...env, sponsorHooks: undefined }`), or a refusal would open the sheet out of nowhere.
 */

import type { LiveSafeEnvOptions } from "./safe-account-env.js";
import { clearCustomSafeBundlers } from "./safe-bundlers.js";

export type SafeEnvPrompts = Pick<LiveSafeEnvOptions, "unlock">;

/** The prompts every Safe env is built with. `openUnlock`: the sheet (tests pass their own). */
export function safeEnvPrompts(o: { openUnlock?: () => Promise<boolean> } = {}): SafeEnvPrompts {
  const open = o.openUnlock ?? openTicketUnlock;
  return {
    // True only for a true answer; a sheet that cannot open is a no, so the pipeline refuses with the locked copy.
    unlock: async () => {
      try {
        return (await open()) === true;
      } catch (e) {
        console.warn("[safe] the unlock sheet could not open:", e);
        return false;
      }
    },
  };
}

/** The app's ticket-unlock sheet (`TicketGateModal`, mounted in App.svelte), loaded only when asked for. */
async function openTicketUnlock(): Promise<boolean> {
  const { gate } = await import("../attendee/gate/gate.svelte.js");
  return gate.request();
}

/** At every sign-out under Safe: the person's own payment services go with the session (4c). */
export async function onSafeSignOut(): Promise<void> {
  clearCustomSafeBundlers();
}
