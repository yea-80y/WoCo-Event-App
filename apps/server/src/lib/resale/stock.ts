/**
 * How many tickets put up for resale an order could be given now: what a paid order would
 * claim (match.ts), by the same tests, so what is shown as stock is what can be sold.
 *
 * A buyer who already holds one keeps it whatever happens to resale meanwhile (winding.ts): then,
 * and for a ticket its seller is taking down, only the holds there are may count on it.
 *
 * No I/O: it runs on every page view and inside the hold's series lock. What needs the chain
 * or the seller's event to be read again is checked at checkout and before the ticket moves.
 */

import { FEATURES, resaleStopsAt, type EventFeed, type SeriesSummary } from "@woco/shared";
import type { EventContractTarget } from "../chain/event-contract.js";
import { lookupOnChainEventId, registrationContractFor } from "../event/onchain-registry.js";
import { heldFor } from "../event/reservation-store.js";
import type { SeriesSaleVerdict } from "../event/series-window.js";
import { errorClass } from "../http/error-class.js";
import { getStripeAccount } from "../stripe/accounts.js";
import { getSale, isPersisting } from "../stripe/ticket-sales.js";
import { fits, forNewBuyers, type Wanted } from "./fits.js";
import { isClaimable } from "./resales.js";
import { listingsReadable, openListingsOf, type ResaleListing } from "./store.js";

/** What an order for this ticket type would ask for, or null where its tickets cannot be resold at all. `newBuyers`: resale is open now. */
export function wantedFor(event: EventFeed, series: SeriesSummary, onChainEventId: string, contract: EventContractTarget, now = Date.now()): (Wanted & { newBuyers: boolean }) | null {
  if (!FEATURES.resaleAllowed || series.seating || contract.version !== "ledger2" || !series.payment) return null;
  const account = getStripeAccount(event.creatorAddress)?.stripeAccountId;
  const unitPriceMinor = Math.round(Number(series.payment.price) * 100);
  if (!account || !(unitPriceMinor > 0)) return null;
  return { eventId: event.eventId, seriesId: series.seriesId, onChainEventId, contract, account, unitPriceMinor, currency: series.payment.currency, newBuyers: now < resaleStopsAt(event, null) };
}

/** The listings an order may be given, in the order they sell. None while any record they rest on cannot be read. */
export function returnsFor(w: Wanted): ResaleListing[] {
  if (!listingsReadable() || !isPersisting()) return [];
  return openListingsOf(w.eventId, w.seriesId).filter((l) => fits(l, w, getSale(l.sessionId)) && isClaimable(l.id, l));
}

/**
 * The organiser's own sales of this ticket type have closed, and somebody has one for sale: only
 * those may be bought, and an order for them never mints (fulfilment.ts step 3e). Every other
 * reason a ticket type is not on sale stands, and so does a holders-only one.
 */
export function onlyReturnsOnSale(event: EventFeed, series: SeriesSummary, window: SeriesSaleVerdict): boolean {
  if (!FEATURES.resaleAllowed || window.open || window.reason !== "closed" || series.gate) return false;
  const contract = registrationContractFor(event.eventId, series.seriesId), id = lookupOnChainEventId(event.eventId, series.seriesId);
  return !!contract && !!id && returnsInStock(event, series, id, contract) > 0;
}

/**
 * For a page or a hold: those a new buyer may count on, and of the rest only as many as there are
 * seats held. Whoever takes the held seats off is then left with none of the rest. A fault in the resale records costs the returns, never a sale of the organiser's own tickets. */
export function returnsInStock(event: EventFeed, series: SeriesSummary, onChainEventId: string, contract: EventContractTarget): number {
  try {
    const w = wantedFor(event, series, onChainEventId, contract);
    if (!w) return 0;
    const all = returnsFor(w), fresh = forNewBuyers(w, all).length;
    return all.length === fresh ? fresh : fresh + Math.min(all.length - fresh, heldFor(event.eventId, series.seriesId));
  } catch (err) {
    console.error(`[resale] returns of ${event.eventId}/${series.seriesId} not counted:`, errorClass(err));
    return 0;
  }
}
