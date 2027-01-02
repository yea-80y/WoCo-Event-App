/**
 * An event's details as its public page shows them, kept ready.
 *
 * Reading them from Swarm takes 4 to 11 s (measured 2026-12-29), and an event page nobody had
 * opened for an hour made its next visitor wait for all of it. So a copy is answered at once for
 * a day, and one older than 5 minutes is read again behind the answer. A day is safe only because
 * everything that changes an event drops its copy here: this server (`onEventChanged`), its
 * organiser's browser (`onOrganiserSaved`), and the organiser's keys (#186: a passkey removed).
 * A dropped copy is read again a few seconds later, and until it was read for certain
 * (`swarm/rereads.ts`), so the next visitor finds it ready.
 *
 * Only for events whose organiser this server recorded at create. They are read under that
 * record, whatever signer the caller names, so one copy serves everybody and made-up ids cannot
 * push real ones out. Any other event keeps the short memo of `getEventForDisplayMemo`.
 *
 * Display only: checkout never reads it. A cancellation is put on every answer by the route.
 */
import type { EventFeed } from "@woco/shared";
import { onKeyRingGeneration } from "../keyring/current-ring.js";
import { publishedIds } from "../sub-ens/name-targets.js";
import { createDisplayReadMemo, type DisplayRead } from "../swarm/display-read-memo.js";
import { createRereads } from "../swarm/rereads.js";
import { getRecordedFeedSigner } from "./feed-signer-record.js";
import { onOrganiserSaved, savedRecently } from "./organiser-saved.js";
import { getEventForDisplayMemo, getEventOnce, onEventChanged } from "./service.js";

const MIN = 60_000;
/** Event pages read after a restart, the latest published first. */
const WARM_MAX = 200;

const details = createDisplayReadMemo<EventFeed | null>({
  ttlMs: 5 * MIN,
  staleMs: 24 * 60 * MIN,
  emptyTtlMs: 5_000,
  isEmpty: (event) => event === null,
  maxKeys: 2048,
});

/** `error` = the read threw (the route's 500); null = not found (404). */
export function readEventDetails(eventId: string, untrustedSigner?: string): Promise<DisplayRead<EventFeed | null>> {
  if (!getRecordedFeedSigner(eventId)) return getEventForDisplayMemo(eventId, untrustedSigner);
  return details.read(eventId, () => load(eventId));
}

async function load(eventId: string): Promise<DisplayRead<EventFeed | null>> {
  try {
    const { feed, whole } = await getEventOnce(eventId, undefined, { fresh: savedRecently(eventId) });
    rereads.ended(eventId, !whole);
    // Not read for certain: shown, never kept, and it never replaces a copy that was.
    return { status: "ok", data: feed, ...(whole ? {} : { keep: false as const }) };
  } catch (err) {
    console.error(`[event] ${eventId}: details read failed:`, err);
    rereads.ended(eventId, true);
    return { status: "error" };
  }
}

let queue: Promise<unknown> = Promise.resolve();
/** One at a time: an organiser with many events saves something, and all of theirs are read again. */
const rereads = createRereads((eventId) => (queue = queue.then(() => details.refresh(eventId, () => load(eventId)))));

function dropEventsOf(account: string): void {
  const theirs = (eventId: string) => getRecordedFeedSigner(eventId)?.creatorAddress.toLowerCase() === account;
  details.invalidateWhere((_event, eventId) => theirs(eventId), theirs).forEach(rereads.soon);
}

function dropEvent(eventId: string): void {
  if (!getRecordedFeedSigner(eventId)) return;
  details.invalidate(eventId);
  rereads.soon(eventId);
}

onEventChanged(dropEvent);
onOrganiserSaved((account, eventId) => (eventId ? dropEvent(eventId) : dropEventsOf(account)));
onKeyRingGeneration(dropEventsOf);

/** Reads every published event page's details again, one at a time. What is kept is answered meanwhile. */
export async function refreshEventDetails(): Promise<number> {
  const eventIds = publishedIds("event").filter((id) => getRecordedFeedSigner(id)).slice(0, WARM_MAX);
  for (const eventId of eventIds) await details.refresh(eventId, () => load(eventId));
  return eventIds.length;
}
