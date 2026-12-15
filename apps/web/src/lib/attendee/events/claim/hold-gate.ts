/**
 * What Pay reads before it may go to checkout without a seat map's hold (#hold-path, 12-07).
 * Plain functions, so the rules are testable outside the Svelte hook that wires them
 * (`useReservation.svelte.ts`, `ClaimButton.svelte`).
 *
 * When the server cannot count the tickets (SUPPLY_UNKNOWN) Pay must not go to Stripe
 * without a hold. Two ways it used to: a click while the next hold request was still
 * in flight (the pause was cleared before the answer came), and a click before the
 * first answer came at all. So the pause moves only on an ANSWER, and Pay waits for a
 * request in flight before it reads it.
 */
import { SUPPLY_UNKNOWN } from "@woco/shared/event/reservation";

/** Pay waits at most this long for a hold request in flight (the server answers within its 3 s supply read). */
export const HOLD_WAIT_MS = 8_000;

/** The pause after a reserve answer. Nothing else moves it: not a click, not a network error. */
export function pausedAfter(res: { ok: boolean; code?: unknown }): boolean {
  return !res.ok && res.code === SUPPLY_UNKNOWN;
}

/**
 * Resolve once no hold request is in flight - one started meanwhile is waited for too -
 * or after `ms`, so a request that never answers cannot hold Pay for good.
 * True = settled; false = gave up waiting.
 */
export async function settleWithin(current: () => Promise<unknown> | null, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  let last: Promise<unknown> | null = null;
  for (let p = current(); p && p !== last; p = current()) {
    last = p;
    const left = deadline - Date.now();
    if (left <= 0) return false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = await Promise.race([
      p.then(() => false, () => false),
      new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(true), left); }),
    ]);
    clearTimeout(timer);
    if (timedOut) return false;
  }
  return true;
}
