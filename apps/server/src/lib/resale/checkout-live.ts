/** Production wiring for checkout.ts, apart from its rules so their tests import no env, disk or network. */

import { getSlotDataAt } from "../chain/event-contract.js";
import { errorClass } from "../http/error-class.js";
import type { CheckoutDeps } from "./checkout.js";
import { sellable } from "./eligible.js";
import { liveListDeps } from "./live.js";
import { openToNewBuyers } from "./opening.js";
import { fateOfListing } from "./resales.js";
import { resaleReadable, returnsFor } from "./stock.js";
import { getListing } from "./store.js";

export const liveCheckoutDeps: CheckoutDeps = {
  openToNewBuyers: (eventId, seriesId) => openToNewBuyers(eventId, seriesId),
  returnsFor: (w) => {
    try {
      return resaleReadable(w.eventId) ? returnsFor(w) : null;
    } catch (err) {
      console.error(`[resale] returns of ${w.eventId}/${w.seriesId} not read:`, errorClass(err));
      return null;
    }
  },
  sellable: (l, held) => sellable(liveListDeps, l, held),
  slotOwner: async (c, onChainEventId, slot) => (await getSlotDataAt(c, onChainEventId, slot)).owner,
  takeDown: (l, code) => {
    // A cancelled event's listings come down with it, in the sweep.
    if (getListing(l.id)?.state === "open" && fateOfListing(l)?.kind === "free") liveListDeps.closeListing(l.id, code, Date.now());
  },
};
