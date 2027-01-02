/** Production wiring for door-list.ts, apart from its rules so their tests import no env, disk or network. */

import type { TicketRef } from "@woco/shared";
import { ticketKey } from "../checkin/store.js";
import { getSettledEvent } from "../event/service.js";
import { isPersisting, reissuedOwners } from "../stripe/ticket-sales.js";
import { movesReadable, openMoves } from "../ticket-move/store.js";
import type { DoorListDeps } from "./door-list.js";
import { beingBought, resalesReadable } from "./resales.js";
import { resaleStopped, stopResale } from "./stops.js";
import { listingsReadable, liveListings } from "./store.js";

function changing(eventId: string): TicketRef[] | null {
  if (!listingsReadable(eventId) || !resalesReadable({ eventId }) || !movesReadable(eventId) || !isPersisting()) return null;
  return [...liveListings(), ...beingBought(), ...openMoves()].filter((t) => t.eventId === eventId).map((t) => ({ seriesId: t.seriesId, edition: t.slot + 1 }));
}

export const liveDoorListDeps: DoorListDeps = {
  stopped: resaleStopped,
  stop: (eventId) => stopResale(eventId, "door"),
  getEvent: getSettledEvent,
  changing,
  newCodes: (eventId) => reissuedOwners(eventId, ticketKey),
  now: () => Date.now(),
};
