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
import { mapWithConcurrency } from "../util/concurrency.js";
import { ledgersAreOurs, suggestedHead } from "./event-head.js";
import { readEventsIndexForWrite } from "./events-index.js";

/** Most are kept ready (event-details.ts); one that is not takes seconds to read from Swarm. */
const READS_AT_ONCE = 8;

/** What each event says now. One that could not be read is left out: that is not "deleted". */
export async function siteEventAnswers(eventIds: string[]): Promise<SiteEventAnswer[]> {
  const answers = await mapWithConcurrency(eventIds, READS_AT_ONCE, async (eventId): Promise<SiteEventAnswer | null> => {
    const read = await readEventDetails(eventId).catch(() => null);
    if (read?.status !== "ok") return null;
    if (!read.data) return read.keep !== false && getRecordedFeedSigner(eventId) ? { eventId, gone: true } : null;
    const head = suggestedHead(withCancellation(read.data), true, true);
    return head.title && head.event ? { eventId, head: { ...head, title: head.title, event: head.event } } : null;
  });
  return answers.filter((a) => a !== null);
}

/**
 * Why `owner`'s site may not be published with these events, or null. Each is on the site's own
 * list, which only this server writes, or is a cancelled event of the owner's: those leave the
 * list, and keep the page that says so.
 */
export async function siteEventsRefusal(siteId: string, owner: string, { events }: SiteEventCopies): Promise<{ status: 409 | 503; error: string } | null> {
  if (events.length === 0) return null;
  const read = await readEventsIndexForWrite(siteId);
  if (read.status === "unavailable") return { status: 503, error: "This website's events could not be read right now - please try again" };
  const listed = new Set(read.index.events.map((e) => e.eventId));
  const theirs = (eventId: string) => getRecordedFeedSigner(eventId)?.creatorAddress.toLowerCase() === owner.toLowerCase();
  for (const { eventId, head } of events) {
    if (!listed.has(eventId) && !(cancellationGate(eventId) === "cancelled" && theirs(eventId))) {
      return { status: 409, error: "The events on this website have changed - reload the page, then publish again." };
    }
    if (!ledgersAreOurs(eventId, head)) return { status: 409, error: "An event on this website has changed - reload the page, then publish again." };
  }
  return null;
}
