/**
 * The store's remembered answer to "is every way into this account a door holding its keys" (5b4b-3, `auth.doors`):
 * which answer is kept after a read, and when a kept one answers without a read. Pure, so the suite can pin it
 * (Fable PR 1 sign-off change 3). Dependency-free: the store is in the eager shell.
 */

/** An answer for one sign-in (`who` = `account:key`), dated by when its READ BEGAN. */
export interface DoorsAnswer {
  who: string;
  sealed: boolean;
  at: number;
  /**
   * Passkeys off the account whose keys were not moved yet (5b4b-3 PR 3, `doorsReason`): for the words and the
   * "Finish removing" box only, never a gate. Absent = none.
   */
  owed?: string[];
  /** Who can press "Finish removing" while something is owed ({@link owedFinish}). Absent with nothing owed. */
  finish?: OwedFinish;
}

/**
 * Where a removal that is owed can be finished (5b4b-3 PR 3 rule 1.3). The runner seals the new keys onwards, so it
 * needs the current ones: "here" - this sign-in holds a box key and the ring has its entry; "passkey" - another listed
 * passkey has an entry; "add" - none does, but this sign-in made the account and the ring is still generation 0 (the
 * email sign-in, whose seed is the keys): a passkey it adds gets an entry and finishes; "none" - no key left holds
 * them (only after Guard G's last-opener warning), and nothing can.
 */
export type OwedFinish = "here" | "passkey" | "add" | "none";

export function owedFinish(
  read: { owners: readonly string[]; ringEntries: readonly string[] | null; ringGen: number; creator: string | null },
  self: string,
  holdsBoxSeed: boolean,
): OwedFinish {
  const entries = new Set((read.ringEntries ?? []).map((a) => a.toLowerCase()));
  const me = self.toLowerCase();
  // A sign-in off the list is refused by the move itself: never offered it (Fable PR 3a sign-off N3).
  if (holdsBoxSeed && entries.has(me) && read.owners.some((o) => o.toLowerCase() === me)) return "here";
  if (read.owners.some((o) => o.toLowerCase() !== me && entries.has(o.toLowerCase()))) return "passkey";
  return read.ringGen === 0 && read.creator?.toLowerCase() === me ? "add" : "none";
}

/** A kept answer is reused without a read for this long (from its read's start). */
export const DOORS_FRESH_MS = 30_000;

/**
 * The answer to keep once a read finished. Never another sign-in's: `signedIn` is who is signed in NOW, and a read
 * for anyone else changes nothing. Never an older read over a newer one: a slow read that began first and finished
 * last would otherwise stand as the newest answer for another 30 s.
 */
export function nextDoorsAnswer(held: DoorsAnswer | null, signedIn: string | null, read: DoorsAnswer): DoorsAnswer | null {
  if (signedIn !== read.who) return held;
  if (held?.who === read.who && held.at > read.at) return held;
  return read;
}

/** The kept answer for `who` while it is under `DOORS_FRESH_MS` old, else null (read again). */
export function reusableDoorsAnswer(held: DoorsAnswer | null, who: string, now: number): boolean | null {
  return held?.who === who && now - held.at < DOORS_FRESH_MS ? held.sealed : null;
}
