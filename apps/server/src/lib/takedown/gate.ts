/**
 * The question every route that shows or sells an event asks before it answers.
 *
 * Asked at the edges, never inside `getEvent`: the door, a ticket holder's own page, resends,
 * refunds and the organiser's own screens read through that too, and must go on working for an
 * event that is down. `test/takedown-edges.test.ts` lists every reader as one that asks or one
 * that must not, and fails on any it does not know.
 */

import { CONTENT_REMOVED, CONTENT_UNCHECKED, CONTENT_UNCHECKED_TEXT, EVENT_REMOVED_TEXT, SALES_UNCHECKED_TEXT, SITE_REMOVED_TEXT, type ContentVerdict } from "@woco/shared";
import { cancellationGate } from "../event/cancellations.js";
import { feedSignerRecordHealth, getRecordedFeedSigner } from "../event/feed-signer-record.js";
import { getListingSeed } from "../event/listing-state.js";
import { accountEventVerdict, anyAccountDown, takedownsUnreadable, verdictOf } from "./store.js";

export function accountVerdict(address: string): ContentVerdict {
  return verdictOf("account", address);
}

/**
 * Down itself, or made by an account that is. Who made it comes from the server's own records, never
 * from the feed: the organiser signs that and could name anyone. An event created without a key of its
 * own has no feed-signer record, so the account's row lists its events too.
 */
export function eventVerdict(eventId: string): ContentVerdict {
  const own = verdictOf("event", eventId);
  if (own !== "open" || !anyAccountDown()) return own;
  const recorded = getRecordedFeedSigner(eventId);
  if (recorded) return accountVerdict(recorded.creatorAddress);
  // Written here when it was made, so it also answers for one the account's own list never got. Only ever a reason
  // to refuse: an event listed from elsewhere names its own maker.
  const seeded = getListingSeed(eventId)?.creatorAddress;
  if (seeded && accountVerdict(seeded) === "removed") return "removed";
  const listed = accountEventVerdict(eventId);
  if (listed !== "open") return listed;
  // An account is down and who made this event cannot be read.
  return feedSignerRecordHealth().unreadable ? "unknown" : "open";
}

/** A website, by its id and whoever published it: the server's own records, both. */
export function siteVerdict(siteId: string, owner?: string): ContentVerdict {
  const own = verdictOf("site", siteId);
  return own !== "open" || !owner ? own : accountVerdict(owner);
}

/** What a name or a custom domain would show: the page behind it, and the account that published it. */
export function buildVerdict(t: { kind: "site" | "event"; id: string; owner: string }): ContentVerdict {
  if (t.kind === "site") return siteVerdict(t.id, t.owner);
  const event = eventVerdict(t.id);
  return event !== "open" ? event : accountVerdict(t.owner);
}

/**
 * Null = go on. Unlike an event, a website stays up while the list cannot be read: one broken folder
 * here would otherwise black out every organiser's site, and our gateway refuses by a list of its own.
 */
export function siteRefusal(siteId: string, owner?: string): Refusal | null {
  if (siteVerdict(siteId, owner) !== "removed") return null;
  return { status: 410, body: { ok: false, error: SITE_REMOVED_TEXT, code: CONTENT_REMOVED } };
}

/** For a list whose entries say who made them (our own index and cards): both answers must be open. */
export function showable(entry: { eventId: string; creatorAddress?: string }): boolean {
  return eventVerdict(entry.eventId) === "open" && (!entry.creatorAddress || accountVerdict(entry.creatorAddress) === "open");
}

export interface Refusal {
  status: 410 | 503;
  body: { ok: false; error: string; code: string };
}

const UNCHECKED = (selling: boolean): Refusal =>
  ({ status: 503, body: { ok: false, error: selling ? SALES_UNCHECKED_TEXT : CONTENT_UNCHECKED_TEXT, code: CONTENT_UNCHECKED } });

/** For a list: an empty one would say there are no events when nobody can tell. */
export function listRefusal(): Refusal | null {
  return takedownsUnreadable() ? UNCHECKED(false) : null;
}

/** The organiser's own copy says so: their screens go on working. */
export function withTakedown<T extends { eventId: string }>(entry: T): T & { removed?: true } {
  return eventVerdict(entry.eventId) === "removed" ? { ...entry, removed: true } : entry;
}

/** Null = go on. `selling` only changes the words while the list cannot be read. */
export function eventRefusal(eventId: string, selling = false): Refusal | null {
  const verdict = eventVerdict(eventId);
  if (verdict === "open") return null;
  if (verdict === "removed") return { status: 410, body: { ok: false, error: EVENT_REMOVED_TEXT, code: CONTENT_REMOVED } };
  return UNCHECKED(selling);
}

/**
 * Its takings are not paid out while it is down, or while nobody can say. Once it is cancelled the
 * cancellation owns the money: refunds come first, and two holds would only argue.
 */
export function takedownHoldsPayout(eventId: string): boolean {
  return eventVerdict(eventId) !== "open" && cancellationGate(eventId) !== "cancelled";
}
