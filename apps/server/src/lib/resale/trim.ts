/**
 * A ticket put up for resale came down while buyers were paying for it. Holds given in the
 * order they came: the newest that no longer fit have their payment page closed at Stripe,
 * so nobody is charged for a ticket that is gone. Best effort: a page that cannot be closed,
 * or was paid first, ends in a full refund (match.ts).
 */

import { registrationContractFor, lookupOnChainEventId } from "../event/onchain-registry.js";
import { heldFor, trimHolds } from "../event/reservation-store.js";
import { checkSeriesSaleWindow } from "../event/series-window.js";
import { getEvent } from "../event/service.js";
import { readSaleSupply, STALE_LIMIT_MS } from "../chain/sale-supply.js";
import { errorClass } from "../http/error-class.js";
import { expireCheckoutSession } from "../stripe/checkout-session-expire.js";
import { returnsInStock } from "./stock.js";

export async function trimAfterTakeDown(eventId: string, seriesId: string): Promise<void> {
  try {
    if (heldFor(eventId, seriesId) === 0) return;
    const contract = registrationContractFor(eventId, seriesId), onChainEventId = lookupOnChainEventId(eventId, seriesId);
    const event = await getEvent(eventId);
    const series = event?.series.find((s) => s.seriesId === seriesId);
    if (!event || !series || !contract || !onChainEventId) return;
    const supply = await readSaleSupply(contract, onChainEventId, STALE_LIMIT_MS);
    if (supply.kind !== "found") return;
    const closed = await trimHolds(eventId, seriesId, () => (checkSeriesSaleWindow(series).open ? supply.available : 0) + returnsInStock(event, series, onChainEventId, contract), expireCheckoutSession);
    if (closed) console.log(`[resale] ${closed} open payment(s) of ${eventId}/${seriesId} closed: the ticket was taken down`);
  } catch (err) {
    console.error(`[resale] holds of ${eventId}/${seriesId} not trimmed:`, errorClass(err));
  }
}
