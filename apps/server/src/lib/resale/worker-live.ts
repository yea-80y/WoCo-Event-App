/** Production wiring for the resale worker, apart from its rules so their tests import no env, disk or network. */

import { readCheckins } from "../checkin/store.js";
import { errorClass } from "../http/error-class.js";
import { getStripe } from "../stripe/client.js";
import { readLatestCharge } from "../stripe/checkout-provenance-live.js";
import { noteFeeReturned } from "../stripe/first-sales.js";
import { isBeingFulfilled } from "../stripe/in-flight.js";
import { flagForRecheck } from "../stripe/payout-ledger.js";
import { reconcileChargeEvent } from "../stripe/sale-refunds.js";
import { liveSaleRefundReads } from "../stripe/sale-refunds-live.js";
import { getSale, isPersisting, takeBackTicket } from "../stripe/ticket-sales.js";
import { moveOfResale, movesOfSale } from "../ticket-move/store.js";
import { resaleMarkOn, resaleRefundMetadata } from "./refund-mark.js";
import { settleListings } from "./settle-listings.js";
import { runResales, type WorkerDeps } from "./worker.js";

export const liveWorkerDeps: WorkerDeps = {
  isBeingFulfilled,
  moveOf: (r) => moveOfResale(r.id),
  movesOfSale,
  soldOn: (r) => {
    if (!isPersisting()) throw new Error("the sale record cannot be read");
    return getSale(r.seller.sessionId)?.released?.[String(r.slot)]?.toSession === r.buyer.sessionId;
  },
  takeBack: (r) => takeBackTicket(r.buyer.sessionId, r.slot),
  checkins: (r) => readCheckins(r.eventId).filter((c) => c.seriesId === r.seriesId && c.edition === r.slot + 1),
  charge: readLatestCharge,
  async refunds(chargeId, account) {
    const out = [];
    for await (const f of getStripe().refunds.list({ charge: chargeId, limit: 100 }, { stripeAccount: account })) {
      out.push({ id: f.id, amount: f.amount, status: f.status, failureReason: f.failure_reason ?? null, mark: resaleMarkOn(f) });
    }
    return out;
  },
  async disputes(chargeId, account) {
    const out = [];
    for await (const d of getStripe().disputes.list({ charge: chargeId, limit: 100 }, { stripeAccount: account })) {
      out.push({ status: d.status, amount: d.amount });
    }
    return out;
  },
  async refund(p, account, idempotencyKey) {
    // A buyer we could not deliver to gets our fee back too. A seller had their ticket: that fee was earned.
    const returnsFee = p.kind === "unwind";
    const f = await getStripe().refunds.create(
      {
        payment_intent: p.paymentIntentId,
        amount: p.amount,
        reason: "requested_by_customer",
        refund_application_fee: returnsFee,
        metadata: resaleRefundMetadata(p),
      },
      { stripeAccount: account, idempotencyKey },
    );
    if (returnsFee) noteFeeReturned();
    return { id: f.id, status: f.status };
  },
  async refunded({ sessionId, paymentIntentId, account }) {
    flagForRecheck(sessionId);
    await reconcileChargeEvent({ paymentIntentId, account }, liveSaleRefundReads);
  },
  now: () => Date.now(),
};

/** One pass at a time: a slow Stripe must not stack passes. */
let running = false;
export async function resumeResales(): Promise<void> {
  if (running) return;
  running = true;
  try {
    await runResales(liveWorkerDeps);
    settleListings();
  } catch (err) {
    console.error("[resale] pass failed:", errorClass(err));
  } finally {
    running = false;
  }
}
