/**
 * Is a ring the one a removal's flip put on the anchor, or built on it?
 *
 * Each stored ring names the ring it replaced. After a flip, a passkey given keys or a device that adds itself
 * (same generation) or another removal (the next) builds on the flip's ring, so the anchor can move past it before
 * the device that flipped has finished. Every reader of "did our flip land, and is it still the account's" asks
 * this, on both stacks: the resume of an interrupted removal, the server step after it, and under Safe the wait for
 * the safe head (`safe-keys.ts`).
 */

/** A stored ring's generation and the ring it replaced (bare hex; null: none before it). */
export interface RingLink {
  gen: number;
  prev: string | null;
}

/** Rings followed back from an anchor before the history counts as unread (a loop, or far more than minutes make). */
export const RING_LINEAGE_MAX_LINKS = 16;

const sameRing = (a: string | null, b: string | null) => (a?.toLowerCase() ?? null) === (b?.toLowerCase() ?? null);

/**
 * True when `ring` is `flip.next` or leads back to it. Stops at the old ring and below the flip's generation:
 * another flip from the same old ring - only one of the two can land - or a later ring on that one never holds
 * ours, whatever its generation. A failed read throws (never an answer).
 */
export async function builtOnFlip(
  readRing: (ref: string) => Promise<RingLink>,
  ring: string | null,
  flip: { prev: string | null; next: string; gen: number },
): Promise<boolean> {
  let r = ring;
  for (let links = 0; links < RING_LINEAGE_MAX_LINKS; links++) {
    if (r === null || sameRing(r, flip.prev)) return false;
    if (sameRing(r, flip.next)) return true;
    const stored = await readRing(r);
    if (stored.gen < flip.gen) return false;
    r = stored.prev;
  }
  throw new Error("the account's key ring history is longer than a removal can follow");
}

/** {@link RingLink} from a stored ring, whose `prev` is the anchor value it replaced. */
export function ringLinkReader(fetchRing: (ref: string) => Promise<{ gen: number; prev: string }>): (ref: string) => Promise<RingLink> {
  return async (ref) => {
    const [r, { anchorToRingRef }] = await Promise.all([fetchRing(ref), import("@woco/shared/keyring/anchor")]);
    return { gen: r.gen, prev: anchorToRingRef(r.prev) };
  };
}
