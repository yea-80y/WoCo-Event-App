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
