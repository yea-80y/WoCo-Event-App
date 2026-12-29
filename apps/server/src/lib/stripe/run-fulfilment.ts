/**
 * One paid session taken to its end: by the webhook, and again for an order the process stopped in the
 * middle of (lib/ledger3-mint/finish.ts). Call it in the same step that decided to, before any await:
 * from here the sale is being fulfilled (in-flight.ts), so nobody else starts it.
 */

import type Stripe from "stripe";
import { endPaid, markPaid } from "../event/reservation-store.js";
import { fulfilPaidSession } from "./fulfilment.js";
import { liveFulfilmentDeps } from "./fulfilment-live.js";
import { trackFulfilment } from "./in-flight.js";
import { settleFulfilment } from "./unfinished-sales-live.js";

/** Never rejects. */
export function runFulfilment(session: Stripe.Checkout.Session, paidAtSecs: number, feeId: string): Promise<void> {
  markPaid(session.id, true);
  const work = fulfilPaidSession(session, paidAtSecs, liveFulfilmentDeps, feeId)
    .then((outcome) => {
      settleFulfilment(outcome);
      if (outcome.kind === "processed" && (outcome.stoppedReason || outcome.email === "failed")) {
        console.warn(
          `[fulfilment] ${session.id}: issued=${outcome.issued}/${outcome.quantity} ` +
            `refund=${outcome.refund.kind} email=${outcome.email}` +
            (outcome.stoppedReason ? ` — ${outcome.stoppedReason}` : ""),
        );
      }
    })
    .catch((err) => {
      // Cannot happen by contract; if it ever does, the log is the only trace.
      console.error(`[fulfilment] ${session.id}: fulfilPaidSession rejected — INVARIANT BROKEN:`, err);
    })
    // It used its hold up, unless it ended before it came to that.
    .finally(() => endPaid(session.id));
  trackFulfilment(session.id, work);
  return work;
}
