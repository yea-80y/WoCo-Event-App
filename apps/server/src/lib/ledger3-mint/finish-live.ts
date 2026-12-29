/** Production wiring for `finish.ts`, apart from it so its tests import no env or network. */

import { getOnChainEventEndLedger, ledgerRpc } from "../chain/event-contract-ledger.js";
import { isOrderErased, ledgerReadable } from "../attendee-batch/ledger.js";
import { cancellationGate } from "../event/cancellations.js";
import { classifyPaidSession, noteProvenanceVerdict } from "../stripe/checkout-provenance.js";
import { liveProvenanceReads } from "../stripe/checkout-provenance-live.js";
import { getStripe } from "../stripe/client.js";
import { isBeingFulfilled, takingSales } from "../stripe/in-flight.js";
import { paidOrder, paidOrdersOnRecord } from "../stripe/paid-orders.js";
import { runFulfilment } from "../stripe/run-fulfilment.js";
import { getSale, isSaleVoid, markFulfilled } from "../stripe/ticket-sales.js";
import { isUnfinished } from "../stripe/unfinished-sales.js";
import { refundedNow } from "../stripe/unfinished-sales-live.js";
import { getTicketHold } from "../ticket-hold/store.js";
import { finishOrder, finishPass, type Finish, type FinishDeps } from "./finish.js";
import { forgetHalfWritten, forgetMintKeys, makeMintKeyFolder, openMintKeys } from "./keys.js";
import { mintedForOrder, whatBecameOf } from "./look.js";

const live: FinishDeps = {
  orders: paidOrdersOnRecord,
  order: paidOrder,
  getSale,
  unfinished: isUnfinished,
  beingFulfilled: isBeingFulfilled,
  takingSales,
  look: (o) => whatBecameOf(o, getSale(o.id)?.slots ?? []),
  sendAgain: async ({ mint }, sale) => {
    const last = mint.attempts.at(-1);
    if (!last || last.dead) return;
    try {
      if (!sale.eventId || cancellationGate(sale.eventId) !== "open") return;
      await ledgerRpc(mint.contract.chainId)("eth_sendRawTransaction", [last.raw]);
    } catch {
      // "Already known" and "nonce too low" are the usual answers; the next look reads what is true.
    }
  },
  refundedNow,
  fulfil: async (sale, o) => {
    // As the webhook had it, and checked as the webhook checked it: an organiser can edit a session's metadata.
    const session = await getStripe().checkout.sessions.retrieve(sale.sessionId, {}, { stripeAccount: sale.connectedAccountId });
    const verdict = await classifyPaidSession(session, sale.connectedAccountId, liveProvenanceReads);
    noteProvenanceVerdict(sale.sessionId, verdict);
    if (verdict.kind !== "ours" || session.payment_status !== "paid") {
      throw Object.assign(new Error("its payment session is not the one that was paid"), { code: `session-${verdict.kind}` });
    }
    if (!ledgerReadable() || isOrderErased(o.mint.orderRef)) throw Object.assign(new Error("its buyer's data was erased"), { code: "order-erased" });
    // The reads above take a while.
    const now = getSale(sale.sessionId);
    if (!now || !isUnfinished(now) || isBeingFulfilled(sale.sessionId) || !takingSales()) return;
    await runFulfilment(session, Math.floor(Date.parse(sale.paidAt ?? sale.recordedAt) / 1000), verdict.feeId);
  },
  finished: (id) => markFulfilled(id),
  keys: openMintKeys,
  undelivered: (sale) => !sale.emailed && !isSaleVoid(sale) && !(sale.eventId && cancellationGate(sale.eventId) === "cancelled") && !getTicketHold(sale.sessionId),
  safe: (o, slots) => mintedForOrder(o, slots, "safe"),
  endMs: async (k) => {
    const secs = await getOnChainEventEndLedger(k.onChainEventId, k.ledger, k.chainId);
    return secs === null ? null : secs * 1000;
  },
  forget: forgetMintKeys,
  now: () => Date.now(),
};

/** The operator's button, for an order this can finish; null = it cannot. */
export const finishNow = (id: string): Promise<Finish> => finishOrder(id, live);

export function startFinishingOrders(): void {
  makeMintKeyFolder();
  const pass = () => {
    forgetHalfWritten();
    void finishPass(live);
  };
  setTimeout(pass, 25_000).unref();
  setInterval(pass, 2 * 60_000).unref();
}
