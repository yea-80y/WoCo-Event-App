/**
 * An organiser just saved something they signed in their browser: it may be one of their events.
 *
 * An edited event reaches this server only through `/api/swarm/soc`, as a signed chunk it does
 * not look inside, and perhaps a moment after the server's own part of the edit. So everything
 * kept for that account's events is dropped, and for a while they are read past the caches that
 * may hold the version before.
 */
import { getRecordedFeedSigner } from "./feed-signer-record.js";

/** Longer than the event cache keeps a copy read just before the organiser signed (10 min). */
const SAVED_RECENTLY_MS = 15 * 60_000;

const savedAt = new Map<string, number>();
const listeners: ((account: string) => void)[] = [];

export function onOrganiserSaved(fn: (account: string) => void): void {
  listeners.push(fn);
}

/** `account` is the verified parent of the save, lowercase. */
export function organiserSaved(account: string): void {
  const now = Date.now();
  for (const [a, at] of savedAt) if (now - at >= SAVED_RECENTLY_MS) savedAt.delete(a);
  savedAt.set(account, now);
  for (const fn of listeners) fn(account);
}

/** Whether this event's organiser saved something a moment ago. */
export function savedRecently(eventId: string): boolean {
  const at = savedAt.get(getRecordedFeedSigner(eventId)?.creatorAddress.toLowerCase() ?? "");
  return at !== undefined && Date.now() - at < SAVED_RECENTLY_MS;
}
