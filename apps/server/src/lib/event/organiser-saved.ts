/**
 * An organiser just saved something they signed in their browser: it may be one of their events.
 *
 * An edited event reaches this server only through `/api/swarm/soc`, as a signed chunk, and perhaps
 * a moment after the server's own part of the edit. So what is kept of it is dropped, and for a while
 * it is read past the caches that may hold the version before. A chunk that names the event it is
 * says which one; a longer event comes in parts that do not, and then it may be any of the account's.
 */
import { servesAsPage } from "../swarm/page-shaped.js";
import { getRecordedFeedSigner } from "./feed-signer-record.js";

/** Longer than the event cache keeps a copy read just before the organiser signed (10 min). */
const SAVED_RECENTLY_MS = 15 * 60_000;

/** By account, or by event id. */
const savedAt = new Map<string, number>();
const listeners: ((account: string, eventId?: string) => void)[] = [];
const creatorOf = (eventId: string) => getRecordedFeedSigner(eventId)?.creatorAddress.toLowerCase();

/** `eventId`: only that one, else any of the account's. */
export function onOrganiserSaved(fn: (account: string, eventId?: string) => void): void {
  listeners.push(fn);
}

/** `account` is the verified parent of the save, lowercase; `payload` the bytes they signed. */
export function organiserSaved(account: string, payload?: Uint8Array): void {
  // The step that ends a publish: the page has moved, no event has.
  if (payload && servesAsPage(payload)) return;
  const named = payload && namedIn(payload);
  const eventId = named && creatorOf(named) === account ? named : undefined;
  const now = Date.now();
  for (const [key, at] of savedAt) if (now - at >= SAVED_RECENTLY_MS) savedAt.delete(key);
  savedAt.set(eventId ?? account, now);
  for (const fn of listeners) fn(account, eventId);
}

function namedIn(payload: Uint8Array): string | undefined {
  try {
    const { eventId } = JSON.parse(new TextDecoder().decode(payload)) as { eventId?: unknown };
    return typeof eventId === "string" ? eventId : undefined;
  } catch {
    return undefined; // a part of something longer
  }
}

/** Whether this event was saved a moment ago, or something of its organiser's that did not say what it was. */
export function savedRecently(eventId: string): boolean {
  const recent = (key: string | undefined) => key !== undefined && Date.now() - (savedAt.get(key) ?? -Infinity) < SAVED_RECENTLY_MS;
  return recent(eventId) || recent(creatorOf(eventId));
}
