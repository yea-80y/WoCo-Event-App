/**
 * The events a website shows its visitors, kept ready.
 *
 * Reading them from Swarm took 2 to 16 s (measured 2026-12-29: the site's index, then every
 * event), and a quiet site paid it for nearly every visitor when the copy lasted 5 minutes.
 * So a copy is answered at once for a day, and one older than 5 minutes is read again behind
 * the answer. A day is safe only because everything that changes a list drops its copy here:
 *  - the site's index, which only this server writes (`siteEventsChanged`);
 *  - an event this server creates, edits, deletes or confirms on chain (`onEventChanged`);
 *  - an event its organiser signs in the browser (`onOrganiserSaved`);
 *  - the organiser's keys (#186: a passkey removed).
 * A dropped copy is read again a few seconds later, and one with something missing until it is
 * whole (`swarm/rereads.ts`), so the next visitor finds it ready.
 *
 * Display only. Never the base of a write (`events-index.ts`), and checkout never reads it.
 * Cancelled events are filtered on every answer (`withoutHidden`).
 * Tickets left are not in it: the page asks for those live.
 */
import { Topic } from "@ethersphere/bee-js";
import { SITE_SCHEMA_VERSION, siteEventsIndexTopic, siteIdOwnedBy, type EventFeed, type SiteEventsIndex } from "@woco/shared";
import { cancellationGate } from "../event/cancellations.js";
import { getRecordedFeedSigner } from "../event/feed-signer-record.js";
import { onOrganiserSaved, savedRecently } from "../event/organiser-saved.js";
import { getEventOnce, onEventChanged } from "../event/service.js";
import { onKeyRingGeneration } from "../keyring/current-ring.js";
import { publishedIds, publisherOf } from "../sub-ens/name-targets.js";
import { createDisplayReadMemo, type DisplayRead } from "../swarm/display-read-memo.js";
import { decodeJsonFeed, readFeedPageStrict } from "../swarm/feeds.js";
import { createRereads } from "../swarm/rereads.js";
import { eventVerdict } from "../takedown/gate.js";
import { freshWrittenEventsIndex } from "./events-index.js";
import { EARLIER_SITE_OWNERS } from "./site-owner-rule.js";

export interface SiteEventsList {
  index: SiteEventsIndex;
  events: EventFeed[];
}

const MIN = 60_000;
/** Websites read after a restart, the latest published first. */
const WARM_MAX = 200;

const lists = createDisplayReadMemo<SiteEventsList>({
  ttlMs: 5 * MIN,
  staleMs: 24 * 60 * MIN,
  // A site without events is an answer like any other: adding one drops it.
  emptyTtlMs: 5 * MIN,
  isEmpty: () => false,
});

const rereads = createRereads((siteId) => lists.refresh(siteId, () => load(siteId)));

const ownedBy = (siteId: string, account: string) =>
  siteIdOwnedBy(siteId, account) || EARLIER_SITE_OWNERS.get(siteId) === account;

/** The list a visitor sees. `error` = it could not be read, which is not "no events". */
export function readSiteEventsList(siteId: string): Promise<DisplayRead<SiteEventsList>> {
  return lists.read(siteId, () => load(siteId));
}

async function load(siteId: string): Promise<DisplayRead<SiteEventsList>> {
  const read = await readList(siteId).catch((): DisplayRead<SiteEventsList> => ({ status: "error" }));
  // One that could not be read at all only if it is there: in an outage every made-up id reads that way.
  rereads.ended(siteId, read.status === "error" ? publisherOf("site", siteId) !== undefined : read.keep === "briefly");
  return read;
}

async function readList(siteId: string): Promise<DisplayRead<SiteEventsList>> {
  let index = freshWrittenEventsIndex(siteId);
  if (!index) {
    const page = await readFeedPageStrict(Topic.fromString(siteEventsIndexTopic(siteId)), { forWrite: false });
    if (page.status === "error") return { status: "error" };
    // Publishing writes an index, also an empty one. Without one there is no such website (yet), and
    // keeping that would let made-up ids push out the lists of real ones. A published one has an index
    // that was not found: briefly, so it never replaces a whole list still held.
    if (page.status === "absent") {
      const data = { index: { siteId, events: [], updatedAt: 0, schemaVersion: SITE_SCHEMA_VERSION }, events: [] };
      return { status: "ok", data, keep: publisherOf("site", siteId) !== undefined ? "briefly" : false };
    }
    index = decodeJsonFeed<SiteEventsIndex>(page.data);
    if (!index || !Array.isArray(index.events)) return { status: "error" };
  }
  // The signer on the index was written by this server for the site's owner, so an event
  // resolves even when the public directory does not list it.
  const reads = await Promise.allSettled(
    index.events.map((e) => getEventOnce(e.eventId, e.creatorFeedSigner, { fresh: savedRecently(e.eventId) })),
  );
  const got = reads.map((r) => (r.status === "fulfilled" ? r.value : { feed: null, whole: false }));
  const events = got.flatMap((r) => (r.feed ? [r.feed] : []));
  return { status: "ok", data: { index, events }, ...(got.every((r) => r.whole) ? {} : { keep: "briefly" as const }) };
}

/**
 * A cancelled event leaves every site's listing (#644). Applied on each
 * response, cached or fresh, so a cancellation needs no cache bust here; the
 * Cloudflare edge copy can still be up to its stale-while-revalidate window
 * old, and the buy button behind it refuses regardless (claim-status).
 */
export function withoutHidden(data: SiteEventsList): SiteEventsList {
  // One removed by WoCo leaves the same way, and one nobody can vouch for just now is not shown.
  const open = (eventId: string) => cancellationGate(eventId) !== "cancelled" && eventVerdict(eventId) === "open";
  return {
    index: { ...data.index, events: data.index.events.filter((e) => open(e.eventId)) },
    events: data.events.filter((e) => open(e.eventId)),
  };
}

/** The site's index was just written. */
export function siteEventsChanged(siteId: string): void {
  lists.invalidate(siteId);
  rereads.soon(siteId);
}

/** A feed is whatever its organiser signed: the field may be missing or not text. */
function madeBy(event: EventFeed, account: string): boolean {
  const named: unknown = event.creatorAddress;
  return typeof named === "string" && named.toLowerCase() === account;
}

function dropSitesOf(account: string): void {
  lists.invalidateWhere(
    (list) => list.events.some((e) => madeBy(e, account)),
    (siteId) => ownedBy(siteId, account),
  ).forEach(rereads.soon);
}

function dropSitesWith(eventId: string): void {
  const creator = getRecordedFeedSigner(eventId)?.creatorAddress.toLowerCase();
  lists.invalidateWhere(
    (list) => list.index.events.some((e) => e.eventId === eventId),
    (siteId) => !creator || ownedBy(siteId, creator),
  ).forEach(rereads.soon);
}

onEventChanged(dropSitesWith);
onOrganiserSaved((account, eventId) => (eventId ? dropSitesWith(eventId) : dropSitesOf(account)));
onKeyRingGeneration(dropSitesOf);

/** Reads every published website's list again, one at a time. What is kept is answered meanwhile. */
export async function refreshSiteEventsLists(): Promise<number> {
  const siteIds = publishedIds("site").slice(0, WARM_MAX);
  for (const siteId of siteIds) await lists.refresh(siteId, () => load(siteId));
  return siteIds.length;
}
