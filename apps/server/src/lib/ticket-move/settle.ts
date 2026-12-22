/**
 * What a landed move changes on this server, before the new ticket is sent: everything
 * that would still act on the old holder. Each part is safe to repeat; a throw is retried.
 *
 *  - the sale record: refunds, chargebacks, erasure and resends of the old sale stop
 *    reaching this ticket, and the new sale's reach it;
 *  - the account it had unlocked lets go, and the old "Add to WoCo" link stops working;
 *  - the door's owner cache forgets the old holder.
 *
 * Not here: the door list and the held copy, which carry the new holder's details (deliver.ts).
 */

import { contractKey } from "../chain/event-contract.js";
import { slotCacheKey } from "../checkin/slot-state.js";
import type { TicketMove } from "./store.js";

export interface SettleDeps {
  moveSaleSlot(m: { onChainEventId: string; contract: string; slot: number; fromSession: string; toSession: string; toOwner: string }): boolean;
  releaseMovedTicket(eventId: string, seriesId: string, edition: number, newOwner: string): boolean;
  forgetMovedSlot(eventKey: string, slot: number, block: bigint): void;
  /** A block at which the chain says the new key owns the slot, owner and block from one read. Throws otherwise. */
  blockAfter(m: TicketMove): Promise<bigint>;
}

export async function settleMove(m: TicketMove, deps: SettleDeps): Promise<void> {
  const after = await deps.blockAfter(m);
  deps.forgetMovedSlot(slotCacheKey(m.contract, m.onChainEventId), m.slot, after);
  const { onChainEventId, slot, fromSession, toSession, toOwner } = m;
  if (!deps.moveSaleSlot({ onChainEventId, contract: contractKey(m.contract), slot, fromSession, toSession, toOwner })) {
    throw new Error("the sale record did not take the move");
  }
  deps.releaseMovedTicket(m.eventId, m.seriesId, slot + 1, toOwner);
}
