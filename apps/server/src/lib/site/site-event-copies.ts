/**
 * The events a website is published with (`@woco/shared/site/site-events`). The browser asks what
 * each of them says, builds its pages from the answers and sends them back with its build. As on a
 * single-event page the words are taken as sent; which events may be there, and where their tickets
 * are said to sell, are checked against this server's own records.
 */
import type { SiteEventAnswer, SiteEventCopies } from "@woco/shared";
import { cancellationGate, withCancellation } from "../event/cancellations.js";
import { readEventDetails } from "../event/event-details.js";
import { getRecordedFeedSigner } from "../event/feed-signer-record.js";
import { eventVerdict } from "../takedown/gate.js";
import { mapWithConcurrency } from "../util/concurrency.js";
import { ledgersAreOurs, suggestedHead } from "./event-head.js";
import { readEventsIndexForWrite } from "./events-index.js";

/** Most are kept ready (event-details.ts); one that is not takes seconds to read from Swarm. */
const READS_AT_ONCE = 8;

/** A cancelled event leaves its site's list, and its organiser's site keeps the page that says so. Nobody else's does. */
const keepsPage = (eventId: string, owner: string): boolean =>
  cancellationGate(eventId) === "cancelled" && getRecordedFeedSigner(eventId)?.creatorAddress.toLowerCase() === owner.toLowerCase();

/** What each event says now, to `owner`. One left out has no page form (details too long for one, or an unknown id). */
export async function siteEventAnswers(eventIds: string[], owner: string): Promise<SiteEventAnswer[]> {
  const answers = await mapWithConcurrency(eventIds, READS_AT_ONCE, async (eventId): Promise<SiteEventAnswer | null> => {
    // One WoCo has taken down goes as a deleted one does, address and all: its words would be in the site's files.
    const verdict = eventVerdict(eventId);
    if (verdict !== "open") return verdict === "removed" ? { eventId, gone: true } : { eventId, unread: true };
    const read = await readEventDetails(eventId).catch(() => null);
    // Not read for certain is not good enough either: it can be the version before the organiser's last change, and
    // what is published stays until the next publish.
    if (read?.status !== "ok" || read.keep === false) return { eventId, unread: true };
    if (!read.data) return getRecordedFeedSigner(eventId) ? { eventId, gone: true } : null;
    const head = suggestedHead(withCancellation(read.data), true, true);
    if (!head.title || !head.event) return null;
    return { eventId, head: { ...head, title: head.title, event: head.event }, ...(keepsPage(eventId, owner) ? { keep: true as const } : {}) };
  });
  return answers.filter((a) => a !== null);
}

/**
 * Why `owner`'s site may not be published with these events, or null. Each is on the site's own
 * list, which only this server writes, or keeps its page.
 */
export async function siteEventsRefusal(siteId: string, owner: string, { events }: SiteEventCopies): Promise<{ status: 409 | 503; error: string } | null> {
  if (events.length === 0) return null;
  const read = await readEventsIndexForWrite(siteId);
  const verdicts = new Map(events.map(({ eventId }) => [eventId, eventVerdict(eventId)]));
  if (read.status === "unavailable" || [...verdicts.values()].includes("unknown")) {
    return { status: 503, error: "This website's events could not be read right now - please try again" };
  }
  const listed = new Set(read.index.events.map((e) => e.eventId));
  for (const { eventId, head } of events) {
    // Taken down since the browser asked: the site's own list still names it.
    if (verdicts.get(eventId) !== "open" || (!listed.has(eventId) && !keepsPage(eventId, owner))) {
      return { status: 409, error: "The events on this website have changed - reload the page, then publish again." };
    }
    if (!ledgersAreOurs(eventId, head)) return { status: 409, error: "An event on this website has changed - reload the page, then publish again." };
  }
  return null;
}
