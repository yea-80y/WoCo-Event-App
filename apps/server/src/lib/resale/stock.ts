/**
 * How many tickets put up for resale an order could be given now: what a paid order would
 * claim (match.ts), by the same tests, so what is shown as stock is what can be sold.
 *
 * No I/O: it runs on every page view and inside the hold's series lock. What needs the chain
 * or the seller's event to be read again is checked at checkout and before the ticket moves.
 */

import { FEATURES, type EventFeed, type SeriesSummary } from "@woco/shared";
import type { EventContractTarget } from "../chain/event-contract.js";
import { lookupOnChainEventId, registrationContractFor } from "../event/onchain-registry.js";
import type { SeriesSaleVerdict } from "../event/series-window.js";
import { errorClass } from "../http/error-class.js";
import { getStripeAccount } from "../stripe/accounts.js";
import { getSale, isPersisting } from "../stripe/ticket-sales.js";
import { resaleClosesAt } from "./eligible.js";
import { fits, type Wanted } from "./fits.js";
import { isClaimable } from "./resales.js";
import { listingsReadable, openListingsOf, type ResaleListing } from "./store.js";

/** What an order for this ticket type would ask for, or null where resale does not apply. */
export function wantedFor(event: EventFeed, series: SeriesSummary, onChainEventId: string, contract: EventContractTarget, now = Date.now()): Wanted | null {
  if (!FEATURES.resaleAllowed || !event.resale || series.seating || contract.version !== "ledger2" || !series.payment) return null;
  if (!(now < resaleClosesAt(event, null))) return null;
  const account = getStripeAccount(event.creatorAddress)?.stripeAccountId;
  const unitPriceMinor = Math.round(Number(series.payment.price) * 100);
  if (!account || !(unitPriceMinor > 0)) return null;
  return { eventId: event.eventId, seriesId: series.seriesId, onChainEventId, contract, account, unitPriceMinor, currency: series.payment.currency };
}

/** The listings an order would be given, oldest first. None while any record they rest on cannot be read. */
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

/** For a page or a hold. A fault in the resale records costs the returns, never a sale of the organiser's own tickets. */
export function returnsInStock(event: EventFeed, series: SeriesSummary, onChainEventId: string, contract: EventContractTarget): number {
  try {
    const w = wantedFor(event, series, onChainEventId, contract);
    return w ? returnsFor(w).length : 0;
  } catch (err) {
    console.error(`[resale] returns of ${event.eventId}/${series.seriesId} not counted:`, errorClass(err));
    return 0;
  }
}
