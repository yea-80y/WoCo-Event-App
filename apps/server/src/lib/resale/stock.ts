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
import { fits, forNewBuyers, type Wanted } from "./fits.js";
import { isClaimable, resalesReadable } from "./resales.js";
import { listingsReadable, openListingsOf, type ResaleListing } from "./store.js";

/** What an order for this ticket type would ask for, or null where its tickets cannot be resold at all. `newBuyers`: resale is open now, by the event's onchain end where that has been read. */
export function wantedFor(event: EventFeed, series: SeriesSummary, onChainEventId: string, contract: EventContractTarget, now = Date.now()): (Wanted & { newBuyers: boolean }) | null {
  if (!FEATURES.resaleAllowed || series.seating || contract.version !== "ledger2" || !series.payment) return null;
  const account = getStripeAccount(event.creatorAddress)?.stripeAccountId;
  const unitPriceMinor = Math.round(Number(series.payment.price) * 100);
  if (!account || !(unitPriceMinor > 0)) return null;
  return { eventId: event.eventId, seriesId: series.seriesId, onChainEventId, contract, account, unitPriceMinor, currency: series.payment.currency, newBuyers: now < resaleStopsAt(event, lastKnownChainEndMs(contract, onChainEventId) ?? null) };
}

/** Whether every record a listing rests on can be read. While one cannot, how many are for sale is unknown, not none. */
export const resaleReadable = (): boolean => listingsReadable() && resalesReadable() && isPersisting();

/** The listings an order may be given, in the order they sell. None while any record they rest on cannot be read. */
export function returnsFor(w: Wanted): ResaleListing[] {
  if (!resaleReadable()) return [];
  return openListingsOf(w.eventId, w.seriesId).filter((l) => fits(l, w, getSale(l.sessionId)) && isClaimable(l.id, l));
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
export const returnsInStock = (...a: Of): number => counted(a, () => 0);

/** When it began to come down. One that has not, though resale is over, is for every hold there is. */
const goneFrom = (l: ResaleListing): number => (l.winding ? Date.parse(l.winding.at) : Infinity);

/** For the holds there are: those coming down too, as many as were held before they began to. */
export const returnsHeld = (...a: Of): number => counted(a, (l) => heldFor(l.eventId, l.seriesId, "resale", goneFrom(l)));

type Of = [event: EventFeed, series: SeriesSummary, onChainEventId: string, contract: EventContractTarget];

/** A fault in the resale records reads as none for sale. */
function counted([event, series, onChainEventId, contract]: Of, heldBefore: (l: ResaleListing) => number): number {
  try {
    const w = wantedFor(event, series, onChainEventId, contract);
    if (!w) return 0;
    const all = returnsFor(w), fresh = forNewBuyers(w, all), rest = all.filter((l) => !fresh.includes(l));
    // Each to a seat that may have it, the one fewest may have first.
    rest.sort((a, b) => (goneFrom(a) < goneFrom(b) ? -1 : 1));
    let served = 0;
    for (const l of rest) if (served < heldBefore(l)) served++;
    return fresh.length + served;
  } catch (err) {
    console.error(`[resale] returns of ${event.eventId}/${series.seriesId} not counted:`, errorClass(err));
    return 0;
  }
}
