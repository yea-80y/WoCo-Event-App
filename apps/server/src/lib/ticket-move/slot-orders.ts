/**
 * Whose order a slot's is, for every reader of orders by slot: `movedSlots`, and the tickets on their way to another buyer.
 * The ledger has the new code before our sale record does. In between, the seller's order read with the buyer's code would
 * put the seller's name on a door list for good, under a code that gets in.
 */

import { contractKey } from "../chain/event-contract.js";
import { getSale, movedSlots } from "../stripe/ticket-sales.js";
import { openMoves } from "./store.js";

/** Read it AFTER the slots: a move that lands between the two is then open or on record here. */
export function slotOrders(onChainEventId: string, contract: string): Map<number, { owner: string; root: string | null }> {
  const id = onChainEventId.toLowerCase(), key = contract.toLowerCase(), out = movedSlots(id, key);
  for (const m of openMoves()) {
    if (m.fromSession === m.toSession || out.has(m.slot) || m.onChainEventId.toLowerCase() !== id || contractKey(m.contract).toLowerCase() !== key) continue;
    out.set(m.slot, { owner: m.fromOwner.toLowerCase(), root: getSale(m.fromSession)?.orderRef ?? null });
  }
  return out;
}
