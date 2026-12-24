/**
 * Takes a ticket off sale without costing a buyer who is already paying (owner, 2026-12-24: a
 * ticket held in time is decided by the hold, and must never end in a refund).
 *
 * Its seller changed their mind, the organiser switched resale off, or its time came: no new
 * buyer counts on it from then (stock.ts), and it comes down as soon as the holds there are can
 * do without it. None lasts longer than HELD_ORDER_MS, because no new one is given on it.
 */

import { heldFor, holdsOnReturns } from "../event/reservation-store.js";
import { errorClass } from "../http/error-class.js";
import { fateOfListing } from "./resales.js";
import { returnsFor, wantedFor } from "./stock.js";
import { closeListing, openListingsOf } from "./store.js";
import { readOwnStock } from "./trim.js";

/** Close those coming down that no hold needs. What cannot be read keeps them: the sweep asks again. */
export async function settleWinding(eventId: string, seriesId: string): Promise<void> {
  try {
    const coming = () => openListingsOf(eventId, seriesId).filter((l) => l.winding).reverse();
    if (coming().length === 0) return;
    const s = holdsOnReturns(eventId, seriesId).seats > 0 ? await readOwnStock(eventId, seriesId).catch(() => null) : null;
    // Counted and closed with no await between: nobody is given one of them meanwhile.
    const onReturns = holdsOnReturns(eventId, seriesId).seats;
    const need = onReturns === 0 ? 0 : s ? Math.max(0, heldFor(eventId, seriesId) - s.own()) : Infinity;
    const w = s && wantedFor(s.event, s.series, s.onChainEventId, s.contract);
    const claimable = new Set((w ? returnsFor(w) : []).map((l) => l.id));
    for (const l of coming()) {
      // An order has it: that order's record decides (settle-listings.ts).
      if (fateOfListing(l.id)?.kind !== "free") continue;
      if (need > 0 && (!w || (claimable.has(l.id) && claimable.size <= need))) continue;
      if (closeListing(l.id, l.winding!.why)) claimable.delete(l.id);
    }
  } catch (err) {
    console.error(`[resale] listings of ${eventId}/${seriesId} not taken down yet:`, errorClass(err));
  }
}
