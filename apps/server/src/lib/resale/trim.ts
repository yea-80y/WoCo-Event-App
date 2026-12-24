/**
 * Fewer tickets are left than buyers were given: one put up for resale came down, or an order took
 * one whose hold had run out. Holds are kept in the order they came: the newest that no longer fit have their payment page closed at Stripe,
 * so nobody is charged for a ticket that is gone. Best effort: a page that cannot be closed,
 * or was paid first, ends in a full refund (match.ts).
 */

import { registrationContractFor, registrationSeatingFor, lookupOnChainEventId } from "../event/onchain-registry.js";
import { anyPaying, trimHolds } from "../event/reservation-store.js";
import { checkSeriesSaleWindow } from "../event/series-window.js";
import { getEvent } from "../event/service.js";
import { readSaleSupply, STALE_LIMIT_MS } from "../chain/sale-supply.js";
import { errorClass } from "../http/error-class.js";
import { expireCheckoutSession } from "../stripe/checkout-session-expire.js";
import { returnsInStock } from "./stock.js";

/** The ticket type, and how many of the organiser's own are left to sell now. Null when any of it cannot be read. */
export async function readOwnStock(eventId: string, seriesId: string) {
  const contract = registrationContractFor(eventId, seriesId), onChainEventId = lookupOnChainEventId(eventId, seriesId);
  const event = await getEvent(eventId);
  const series = event?.series.find((s) => s.seriesId === seriesId);
  if (!event || !series || !contract || !onChainEventId) return null;
  const supply = await readSaleSupply(contract, onChainEventId, STALE_LIMIT_MS);
  return supply.kind === "found" ? { event, series, contract, onChainEventId, own: () => (checkSeriesSaleWindow(series).open ? supply.available : 0) } : null;
}

export async function trimToStock(eventId: string, seriesId: string): Promise<void> {
  try {
    if (!anyPaying(eventId, seriesId) || registrationSeatingFor(eventId, seriesId)) return;
    const s = await readOwnStock(eventId, seriesId);
    if (!s) return;
    const closed = await trimHolds(eventId, seriesId, () => s.own() + returnsInStock(s.event, s.series, s.onChainEventId, s.contract), expireCheckoutSession);
    if (closed) console.log(`[resale] ${closed} open payment(s) of ${eventId}/${seriesId} closed: no ticket is left for them`);
  } catch (err) {
    console.error(`[resale] holds of ${eventId}/${seriesId} not trimmed:`, errorClass(err));
  }
}
