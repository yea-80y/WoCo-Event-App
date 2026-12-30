/** Production wiring for door.ts, apart from its rules so their tests import no env, disk or network. */

import { FEATURES } from "@woco/shared";
import { letInOf } from "../checkin/store.js";
import { freeForDoor, heldFor } from "../event/reservation-store.js";
import { expireCheckoutSession } from "../stripe/checkout-session-expire.js";
import { getSale, liveSlots, ownerIn, reissuedOwner } from "../stripe/ticket-sales.js";
import { movesBySale, openMoveOf, openMoves, ticketMoving } from "../ticket-move/store.js";
import type { DoorDeps, DoorTicket } from "./door.js";
import { sellableNow, type EligibleDeps } from "./eligible.js";
import { liveListDeps } from "./live.js";
import { isBeingBought } from "./resales.js";
import { noteAtDoor, resaleReadable, returnsWithout } from "./stock.js";
import { listingFor, type ResaleListing } from "./store.js";
import { readSale } from "./trim.js";

/**
 * The selling rules for every ticket listed at one event, each record walked once: asked one by one, a scan would
 * walk every sale and every check-in for each of thousands of listings. Used within one step, then thrown away.
 * Throws when the check-ins cannot be read.
 */
function rulesFor(eventId: string): (l: ResaleListing) => EligibleDeps {
  const letIn = letInOf(eventId), moves = movesBySale(), open = openMoves();
  return (l) => {
    const s = getSale(l.sessionId);
    const sale = s && s.eventId === l.eventId && s.seriesId === l.seriesId && liveSlots(s).includes(l.slot) ? s : undefined;
    return {
      ...liveListDeps,
      saleHolding: () => sale,
      issuedOwner: () => ownerIn(sale, l.slot),
      isLetIn: (_e, seriesId, edition, owner) => letIn(seriesId, edition, owner),
      movesOfSale: (sessionId) => moves.get(sessionId) ?? [],
      ticketMoving: (sessionId, slot) => ticketMoving(sessionId, slot, open),
    };
  };
}

/** The code a ticket has now, where it is not the one it was minted with; the new one from the moment it starts to change. */
export const codeNow = ({ eventId, seriesId, slot }: DoorTicket): string | undefined =>
  openMoveOf(eventId, seriesId, slot)?.toOwner ?? reissuedOwner(eventId, seriesId, slot);

export const liveDoorDeps: DoorDeps = {
  on: () => FEATURES.resaleAllowed,
  listingFor,
  isBeingBought,
  codeNow,
  held: (eventId, seriesId) => heldFor(eventId, seriesId, "resale"),
  readable: resaleReadable,
  readSale,
  stockWithout: (l, s) => {
    // Unreadable is not "cannot be sold": a page would be closed for a check-in that cannot be written either.
    if (!liveListDeps.salesReadable()) return null;
    let rules: ReturnType<typeof rulesFor>;
    try {
      rules = rulesFor(l.eventId);
    } catch {
      return null;
    }
    return returnsWithout(l.id, [s.event, s.series, s.onChainEventId, s.contract], (c) => sellableNow(rules(c), c, s.series));
  },
  noteAtDoor,
  free: (eventId, seriesId, stock) => freeForDoor(eventId, seriesId, stock, expireCheckoutSession),
  closeListing: (id, why) => liveListDeps.closeListing(id, why, Date.now()),
};
