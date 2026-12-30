/** Production wiring for door.ts, apart from its rules so their tests import no env, disk or network. */

import { FEATURES } from "@woco/shared";
import { freeForDoor, heldFor } from "../event/reservation-store.js";
import { expireCheckoutSession } from "../stripe/checkout-session-expire.js";
import type { DoorDeps } from "./door.js";
import { sellableNow } from "./eligible.js";
import { liveListDeps } from "./live.js";
import { isBeingBought } from "./resales.js";
import { noteAtDoor, resaleReadable, returnsWithout } from "./stock.js";
import { listingFor } from "./store.js";
import { readSale } from "./trim.js";

export const liveDoorDeps: DoorDeps = {
  on: () => FEATURES.resaleAllowed,
  listingFor,
  isBeingBought,
  held: (eventId, seriesId) => heldFor(eventId, seriesId, "resale"),
  readable: resaleReadable,
  readSale,
  stockWithout: (l, s) => returnsWithout(l.id, [s.event, s.series, s.onChainEventId, s.contract], (c) => sellableNow(liveListDeps, c, s.series)),
  noteAtDoor,
  free: (eventId, seriesId, stock) => freeForDoor(eventId, seriesId, stock, expireCheckoutSession),
  closeListing: (id, why) => liveListDeps.closeListing(id, why, Date.now()),
};
