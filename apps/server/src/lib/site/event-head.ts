/** An event projected to the display values a published page is built with (`EventPageHead`). */
import {
  eventLdFacts,
  eventMetaDescription,
  eventPageDetails,
  parseEventPageHead,
  EVENT_DESCRIPTION_MAX,
  EVENT_PAGE_TITLE_MAX,
  type EventFeed,
  type EventPageHead,
  type EventPageLedger,
} from "@woco/shared";
import { ledgerTraits } from "@woco/shared/ticket/ledger-traits";
import { lookupRegistration } from "../event/onchain-registry.js";

/**
 * The head this server suggests to the builder: the event's own title and image,
 * shaped to pass `parseEventPageHead`. Only a suggestion - a deploy is admitted
 * on the head the browser sends, never on a read of the event.
 *
 * With `facts` (#55: an app that renders them asks `?head=2`) it adds the event's
 * description and schema.org facts as final display values. Only then: an app from
 * before them passes the head through but renders without them, so every publish it
 * made would be refused. A head the parser would refuse is never suggested - an
 * event's odd data costs its page the extra tags, never its publish.
 *
 * With `details` (`&details=1`, for the same reason) it adds what the page shows by itself
 * (`site/event-page-details.ts`). Where each ticket type sells is this server's own record,
 * never the event's word; the caller has put its record of a cancellation on the event.
 */
export function suggestedHead(event: EventFeed | null, facts = false, details = false): EventPageHead {
  let title = (event?.title?.trim() || "Event").slice(0, EVENT_PAGE_TITLE_MAX);
  // Never end on half of a surrogate pair (an emoji cut at the limit).
  if (/[\uD800-\uDBFF]$/.test(title)) title = title.slice(0, -1);
  const ref = (event?.imageHash ?? "").toLowerCase();
  const base: EventPageHead = /^[0-9a-f]{64}$/.test(ref) && !/^0+$/.test(ref) ? { title, imageHash: ref } : { title };
  if (!facts || !event) return base;
  // The feed is the organiser's own signed data with no shape check on read, and fee
  // arithmetic throws on an absurd price: any throw here means the plain head.
  try {
    const head: EventPageHead = { ...base };
    const description = eventMetaDescription(event, EVENT_DESCRIPTION_MAX - 1);
    if (description) head.description = description;
    const ld = eventLdFacts(event);
    if (ld) head.ld = ld;
    if (!parseEventPageHead(head)) return base;
    // A title the head had to cut would be the page's own heading: then no details.
    if (details && event.title?.trim() === title) {
      const shown = shownDetails(event);
      if (shown && parseEventPageHead({ ...head, event: shown })) head.event = shown;
    }
    return head;
  } catch {
    return base;
  }
}

/** Never at the cost of the rest of the head. */
function shownDetails(event: EventFeed) {
  try {
    return eventPageDetails(event, {
      cancelled: !!event.cancelledAt,
      ledger: (seriesId) => registeredLedger(event.eventId, seriesId),
    });
  } catch {
    return null;
  }
}

/**
 * Where a ticket type sells, for a browser to read its sold count: only a record that names its
 * contract, and only a version whose `getEvent` starts with the supply and the seats sold.
 */
export function registeredLedger(eventId: string, seriesId: string): EventPageLedger | null {
  const r = lookupRegistration(eventId, seriesId);
  if (!r?.contract || !ledgerTraits(r.contract.version).ledger) return null;
  return { chainId: r.contract.chainId, contract: r.contract.address.toLowerCase(), onChainEventId: r.onChainEventId.toLowerCase() };
}

/** Every place a page says its tickets sell is the one this server recorded. */
export function ledgersAreOurs(eventId: string, head: EventPageHead): boolean {
  return (head.event?.series ?? []).every(({ seriesId, ledger }) => {
    if (!ledger) return true;
    const ours = registeredLedger(eventId, seriesId);
    return !!ours && ours.chainId === ledger.chainId && ours.contract === ledger.contract && ours.onChainEventId === ledger.onChainEventId;
  });
}
