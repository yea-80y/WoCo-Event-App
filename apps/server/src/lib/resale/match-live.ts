/** Production wiring for match.ts, apart from its rules so their tests import no env, disk or network. */

import { FEATURES } from "@woco/shared";
import { isLetIn } from "../checkin/store.js";
import { contractKey } from "../chain/event-contract.js";
import { cancellationGate } from "../event/cancellations.js";
import { holdsOnReturns, isHeld } from "../event/reservation-store.js";
import { errorClass } from "../http/error-class.js";
import { takingSales } from "../stripe/in-flight.js";
import { getSale, isSaleOnDisk, recordSaleSlots } from "../stripe/ticket-sales.js";
import { runMove, startMove } from "../ticket-move/engine.js";
import { liveMoveDeps } from "../ticket-move/live.js";
import { sellable } from "./eligible.js";
import { liveListDeps } from "./live.js";
import type { MatchDeps } from "./match.js";
import { claimResale, dropResale, resalesOfBuyer } from "./resales.js";
import { settleListings } from "./settle-listings.js";
import { matchListing, openListings } from "./store.js";

export const liveMatchDeps: MatchDeps = {
  on: () => FEATURES.resaleAllowed,
  isSaleOnDisk,
  getSale,
  cancellationGate,
  openListings,
  claimResale,
  matchListing,
  isLetIn: (l) => isLetIn(l.eventId, l.seriesId, l.slot + 1, l.owner),
  dropResale,
  resalesOfBuyer,
  settleListings: () => void settleListings(),
  holdLive: (o) => !!o.holdId && isHeld(o.holdId),
  promisedToOthers: (o) => holdsOnReturns(o.eventId, o.seriesId).holds,
  sellable: (l, held) => sellable(liveListDeps, l, held),
  // No slots yet: only which order, on which onchain event. On disk, or a restart would forget whose the ticket is.
  recordOrderRef: (o, orderRef) => recordSaleSlots(o.sessionId, o.onChainEventId, contractKey(o.contract), [], orderRef) && isSaleOnDisk(o.sessionId),
  startMove: (r) => startMove(r, liveMoveDeps),
  runMove: (id) => void runMove(id, liveMoveDeps).catch((err) => console.error(`[resale] move ${id}:`, errorClass(err))),
  takingSales,
  now: () => Date.now(),
};
