/**
 * The events a website shows its visitors, kept ready.
 *
 * Reading them from Swarm took 2 to 16 s (measured 2026-12-29: the site's index, then every
 * event), and a quiet site paid it for nearly every visitor when the copy lasted 5 minutes.
 * So a copy is answered at once for a day, and one older than 5 minutes is read again behind
 * the answer. A day is safe only because everything that changes a list drops its copy here:
 *  - the site's index, which only this server writes (`siteEventsChanged`);
 *  - an event this server creates, edits, deletes or confirms on chain (`onEventChanged`);
 *  - an event its organiser signs in the browser and sends through `/api/swarm/soc`
 *    (`organiserSaved`), which may be a moment after the server's own part of the edit;
 *  - the organiser's keys (#186: a passkey removed).
 * A dropped copy is read again a few seconds later, so the next visitor finds it ready.
 *
 * Display only. Never the base of a write (`events-index.ts`), and checkout never reads it.
 * Cancelled events are filtered on every answer (`routes/sites.ts` `withoutCancelled`).
 * Tickets left are not in it: the page asks for those live.
 */
import { Topic } from "@ethersphere/bee-js";
import { SITE_SCHEMA_VERSION, siteEventsIndexTopic, siteIdOwnedBy, type EventFeed, type SiteEventsIndex } from "@woco/shared";
import { getRecordedFeedSigner } from "../event/feed-signer-record.js";
import { getEventForSiteList, onEventChanged } from "../event/service.js";
import { onKeyRingGeneration } from "../keyring/current-ring.js";
import { publishedSiteIds } from "../sub-ens/name-targets.js";
import { createDisplayReadMemo, type DisplayRead } from "../swarm/display-read-memo.js";
import { decodeJsonFeed, readFeedPageStrict } from "../swarm/feeds.js";
import { freshWrittenEventsIndex } from "./events-index.js";
import { EARLIER_SITE_OWNERS } from "./site-owner-rule.js";

export interface SiteEventsList {
  index: SiteEventsIndex;
  events: EventFeed[];
}

const MIN = 60_000;
/** Longer than the event cache keeps a copy read just before the organiser signed (10 min). */
const SAVED_RECENTLY_MS = 15 * MIN;
/** After the last change: an edit is several saves, and the last one is the one to read. */
let rereadAfterMs = 4_000;
/** Websites read after a restart, the latest published first. */
const WARM_MAX = 200;

const lists = createDisplayReadMemo<SiteEventsList>({
  ttlMs: 5 * MIN,
  staleMs: 24 * 60 * MIN,
  // A site without events is an answer like any other: adding one drops it.
  emptyTtlMs: 5 * MIN,
  isEmpty: () => false,
});

const savedAt = new Map<string, number>();
const rereads = new Map<string, NodeJS.Timeout>();

const ownedBy = (siteId: string, account: string) =>
  siteIdOwnedBy(siteId, account) || EARLIER_SITE_OWNERS.get(siteId) === account;

/** The list a visitor sees. `error` = it could not be read, which is not "no events". */
export function readSiteEventsList(siteId: string): Promise<DisplayRead<SiteEventsList>> {
  return lists.read(siteId, () => load(siteId));
}

async function load(siteId: string): Promise<DisplayRead<SiteEventsList>> {
  let index = freshWrittenEventsIndex(siteId);
  if (!index) {
    const page = await readFeedPageStrict(Topic.fromString(siteEventsIndexTopic(siteId)), { forWrite: false });
    if (page.status === "error") return { status: "error" };
    // Publishing writes an index, also an empty one. Without one there is no such website (yet), and
    // keeping that would let made-up ids push out the lists of real ones.
    if (page.status === "absent") {
      return { status: "ok", data: { index: { siteId, events: [], updatedAt: 0, schemaVersion: SITE_SCHEMA_VERSION }, events: [] }, keep: false };
    }
    index = decodeJsonFeed<SiteEventsIndex>(page.data);
    if (!index || !Array.isArray(index.events)) return { status: "error" };
  }
  // The signer on the index was written by this server for the site's owner, so an event
  // resolves even when the public directory does not list it.
  const reads = await Promise.allSettled(
    index.events.map((e) => getEventForSiteList(e.eventId, e.creatorFeedSigner, { fresh: savedRecently(e.eventId) })),
  );
  const got = reads.map((r) => (r.status === "fulfilled" ? r.value : { feed: null, whole: false }));
  const events = got.flatMap((r) => (r.feed ? [r.feed] : []));
  return { status: "ok", data: { index, events }, ...(got.every((r) => r.whole) ? {} : { keep: "briefly" as const }) };
}

function savedRecently(eventId: string): boolean {
  const at = savedAt.get(getRecordedFeedSigner(eventId)?.creatorAddress.toLowerCase() ?? "");
  return at !== undefined && Date.now() - at < SAVED_RECENTLY_MS;
}

function rereadSoon(siteIds: string[]): void {
  for (const siteId of siteIds) {
    clearTimeout(rereads.get(siteId));
    rereads.set(siteId, setTimeout(() => {
      rereads.delete(siteId);
      void readSiteEventsList(siteId);
    }, rereadAfterMs).unref());
  }
}

/** The site's index was just written. */
export function siteEventsChanged(siteId: string): void {
  lists.invalidate(siteId);
  rereadSoon([siteId]);
}

/** `account` (verified) just saved something it signed itself: it may be one of its events. */
export function organiserSaved(account: string): void {
  const now = Date.now();
  for (const [a, at] of savedAt) if (now - at >= SAVED_RECENTLY_MS) savedAt.delete(a);
  savedAt.set(account, now);
  dropSitesOf(account);
}

/** A feed is whatever its organiser signed: the field may be missing or not text. */
function madeBy(event: EventFeed, account: string): boolean {
  const named: unknown = event.creatorAddress;
  return typeof named === "string" && named.toLowerCase() === account;
}

function dropSitesOf(account: string): void {
  rereadSoon(lists.invalidateWhere(
    (list) => list.events.some((e) => madeBy(e, account)),
    (siteId) => ownedBy(siteId, account),
  ));
}

onEventChanged((eventId) => {
  const creator = getRecordedFeedSigner(eventId)?.creatorAddress.toLowerCase();
  rereadSoon(lists.invalidateWhere(
    (list) => list.index.events.some((e) => e.eventId === eventId),
    (siteId) => !creator || ownedBy(siteId, creator),
  ));
});
onKeyRingGeneration(dropSitesOf);

/** After a restart nothing is kept: read the published websites' lists, one at a time. */
export async function warmSiteEventsLists(): Promise<number> {
  const siteIds = publishedSiteIds().slice(0, WARM_MAX);
  for (const siteId of siteIds) await readSiteEventsList(siteId);
  return siteIds.length;
}

/** Tests only: the wait before a dropped list is read again. */
export const __siteEventsListTestHooks = {
  setRereadAfterMs(ms: number): void {
    rereadAfterMs = ms;
  },
};
