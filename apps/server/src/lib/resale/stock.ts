/**
 * How many tickets put up for resale an order could be given now: what a paid order would
 * claim (match.ts), by the same tests, so what is shown as stock is what can be sold. Sold on their
 * own line, never with the organiser's: only resale holds count against them.
 *
 * A buyer who already holds one keeps it whatever happens to resale meanwhile (winding.ts). Nobody
 * else counts on a ticket coming down.
 *
 * No I/O: it runs on every page view and inside the hold's series lock. What needs the chain
 * or the seller's event to be read again is checked at checkout and before the ticket moves.
 */

import { FEATURES, resaleStopsAt, type EventFeed, type SeriesSummary } from "@woco/shared";
import type { EventContractTarget } from "../chain/event-contract.js";
import { lastKnownChainEndMs } from "../event/end-date-guard.js";
import { heldFor } from "../event/reservation-store.js";
import { seriesSaleMessage, type SeriesSaleVerdict } from "../event/series-window.js";
import { errorClass } from "../http/error-class.js";
import { getStripeAccount } from "../stripe/accounts.js";
import { getSale, isPersisting } from "../stripe/ticket-sales.js";
import { resellableKind } from "./eligible.js";
import { fits, forNewBuyers, goneFrom, type Wanted } from "./fits.js";
import { claimableNow, resalesReadable } from "./resales.js";
import { resaleStopped } from "./stops.js";
import { listingsReadable, openListingsOf, type ResaleListing } from "./store.js";

/** What an order for this ticket type would ask for, or null where its tickets cannot be resold at all. `newBuyers`: resale is open now, by the event's onchain end where that has been read. */
export function wantedFor(event: EventFeed, series: SeriesSummary, onChainEventId: string, contract: EventContractTarget, now = Date.now()): (Wanted & { newBuyers: boolean }) | null {
  if (!FEATURES.resaleAllowed || !resellableKind(series, contract) || !series.payment) return null;
  const account = getStripeAccount(event.creatorAddress)?.stripeAccountId;
  const unitPriceMinor = Math.round(Number(series.payment.price) * 100);
  if (!account || !(unitPriceMinor > 0)) return null;
  const newBuyers = resaleStopped(event.eventId) === false && now < resaleStopsAt(event, lastKnownChainEndMs(contract, onChainEventId) ?? null);
  return { eventId: event.eventId, seriesId: series.seriesId, onChainEventId, contract, account, unitPriceMinor, currency: series.payment.currency, newBuyers };
}

/** Whether every record this event's listings rest on can be read. While one cannot, how many are for sale is unknown, not none. */
export const resaleReadable = (eventId: string): boolean => listingsReadable(eventId) && resalesReadable({ eventId }) && isPersisting();

/** The listings an order may be given, in the order they sell. None while any record they rest on cannot be read. */
export function returnsFor(w: Wanted): ResaleListing[] {
  if (!resaleReadable(w.eventId)) return [];
  const free = claimableNow();
  return openListingsOf(w.eventId, w.seriesId).filter((l) => fits(l, w, getSale(l.sessionId)) && free(l.id, l));
}

/**
 * Why a resale order for this ticket type is refused outright, or null. The organiser's own sales having
 * closed does not stop it; every other reason a ticket type is not on sale does, and so does a holders-only one.
 */
export function resaleRefusal(series: SeriesSummary, window: SeriesSaleVerdict, seated = false): string | null {
  if (!FEATURES.resaleAllowed || seated || series.seating || series.gate) return "Resale isn't available for these tickets.";
  return window.open || window.reason === "closed" ? null : seriesSaleMessage(window.reason);
}

/** For a page or a new hold: those a new buyer may count on. */
export const returnsInStock = (...a: Of): number => counted(a, () => 0, (l) => !isAtDoor(l.id)) ?? 0;

/** For the holds there are: those coming down too, as many as were held before they began to. Null = not known. */
export const returnsHeld = (...a: Of): number | null => counted(a, heldBeforeGone);
const heldBeforeGone = (l: ResaleListing): number => heldFor(l.eventId, l.seriesId, "resale", goneFrom(l));

/** The same if `without` were gone, of those `covers` still lets sell. Infinity = no order could be given that one anyway. */
export function returnsWithout(without: string, a: Of, covers: (l: ResaleListing) => boolean): number | null {
  let there = false;
  const n = counted(a, heldBeforeGone, (l) => {
    if (l.id !== without) return covers(l);
    there = true;
    return false;
  });
  return n === null || there ? n : Infinity;
}

/** Listings whose seller is at the door: until then (performance.now()) no new buyer counts on them. Longer than a second scan takes. */
const AT_DOOR_MS = 60_000;
const doorUntil = new Map<string, number>();
export const noteAtDoor = (id: string): void => void doorUntil.set(id, performance.now() + AT_DOOR_MS);
function isAtDoor(id: string): boolean {
  const until = doorUntil.get(id);
  if (until === undefined) return false;
  if (performance.now() < until) return true;
  doorUntil.delete(id);
  return false;
}

export type Of = [event: EventFeed, series: SeriesSummary, onChainEventId: string, contract: EventContractTarget];

function counted([event, series, onChainEventId, contract]: Of, heldBefore: (l: ResaleListing) => number, only: (l: ResaleListing) => boolean = () => true): number | null {
  try {
    if (!resaleReadable(event.eventId)) return null;
    const w = wantedFor(event, series, onChainEventId, contract);
    if (!w) return 0;
    const all = returnsFor(w).filter(only), fresh = forNewBuyers(w, all), rest = all.filter((l) => !fresh.includes(l));
    // Each to a seat that may have it, the one fewest may have first.
    rest.sort((a, b) => (goneFrom(a) < goneFrom(b) ? -1 : 1));
    let served = 0;
    for (const l of rest) if (served < heldBefore(l)) served++;
    return fresh.length + served;
  } catch (err) {
    console.error(`[resale] returns of ${event.eventId}/${series.seriesId} not counted:`, errorClass(err));
    return null;
  }
}
