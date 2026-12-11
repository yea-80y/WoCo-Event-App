/**
 * A passkey removal's write hold kept past its run (Safe; Fable 12-08 gap 1 consult): its flip may have landed and
 * this device has not taken the new keys, so an edit signed under the keys being left would be lost once the flip is
 * confirmed. One per account, in this tab. A later run, or the quiet resume (`account-keys.ts`), learns which way it
 * went and releases it. In memory only: after a reload the unlock checks this device's keys against the chain instead.
 */

const carried = new Map<string, { release: () => void; at: number }>();

/**
 * Carry `release` for `parent`, stamped `at` - the quiet resume's "not landed" waits from it, so a run that sent no
 * flip passes the stamp it took back rather than now. One carried before it is released (one per account).
 */
export function keepCarriedHold(parent: string, release: () => void, at = Date.now()): void {
  const k = parent.toLowerCase();
  const was = carried.get(k);
  carried.set(k, { release, at });
  if (was && was.release !== release) was.release();
}

/** Hand the hold carried for `parent`, and its stamp, to the caller, which now releases or carries it; null for none. */
export function takeCarriedHold(parent: string): { release: () => void; at: number } | null {
  const k = parent.toLowerCase();
  const c = carried.get(k);
  if (!c) return null;
  carried.delete(k);
  return c;
}

/** When the hold for `parent` was carried; null for none (released, or taken by a run). */
export function carriedHoldAt(parent: string): number | null {
  return carried.get(parent.toLowerCase())?.at ?? null;
}

/** Release the hold carried for `parent`, if any. */
export function dropCarriedHold(parent: string): void {
  takeCarriedHold(parent)?.release();
}
