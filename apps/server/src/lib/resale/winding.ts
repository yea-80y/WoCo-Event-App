/**
 * Takes a ticket off sale without costing a buyer who is already paying (owner, 2026-12-24: a
 * ticket held in time is decided by the hold, and must never end in a refund).
 *
 * Its seller changed their mind, the organiser switched resale off, or its time came. From then no
 * new buyer counts on it (stock.ts) or is given it (match.ts); those who held before may still be, and
 * it comes down once they are done, or others put up cover them. The organiser's own unsold tickets do
 * not: a payment page can outlive its hold, and take one of those from under them.
 */

import { askUnanswered, holdsOnReturns } from "../event/reservation-store.js";
import { errorClass } from "../http/error-class.js";
import { expireCheckoutSession } from "../stripe/checkout-session-expire.js";
import { isPersisting } from "../stripe/ticket-sales.js";
import { fateOfListing } from "./resales.js";
import { returnsFor, wantedFor } from "./stock.js";
import { closeListing, listingsReadable, openListingsOf } from "./store.js";
import { readSale } from "./trim.js";

/** Close those coming down that no hold needs. What cannot be read keeps them: the sweep asks again. */
export async function settleWinding(eventId: string, seriesId: string): Promise<void> {
  try {
    // First the one the fewest holds may have: whoever may have it may have any that is left.
    const coming = () => openListingsOf(eventId, seriesId).filter((l) => l.winding).sort((a, b) => a.winding!.at.localeCompare(b.winding!.at));
    if (coming().length === 0) return;
    await askUnanswered(expireCheckoutSession, { eventId, seriesId });
    const s = holdsOnReturns(eventId, seriesId).seats > 0 ? await readSale(eventId, seriesId).catch(() => null) : null;
    // Counted and closed with no await between: nobody is given one of them meanwhile.
    const w = s && listingsReadable() && isPersisting() ? wantedFor(s.event, s.series, s.onChainEventId, s.contract) : null;
    const left = w && new Set(returnsFor(w).map((l) => l.id));
    const all = holdsOnReturns(eventId, seriesId).seats;
    for (const l of coming()) {
      // An order has it: that order's record decides (settle-listings.ts).
      if (fateOfListing(l.id)?.kind !== "free") continue;
      const need = holdsOnReturns(eventId, seriesId, { givenBy: Date.parse(l.winding!.at) }).seats;
      if (need > 0) {
        if (!left) continue;
        // Against every hold, not only those who may have this one: later ones may need the rest.
        if (left.has(l.id) && left.size - 1 < all) continue;
      }
      closeListing(l.id, l.winding!.why);
      // Written or not: nobody is told to count on it.
      left?.delete(l.id);
    }
  } catch (err) {
    console.error(`[resale] listings of ${eventId}/${seriesId} not taken down yet:`, errorClass(err));
  }
}
