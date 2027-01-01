/** Production wiring for unfinished sales, apart from `unfinished-sales.ts` so its tests import no env or network. */

import { readSentMint } from "../chain/event-contract-ledger.js";
import { resumable, whatBecameOf } from "../ledger3-mint/look.js";
import { liveReplaceDeps } from "../ticket-move/live.js";
import { replaceOrder } from "../ticket-move/replace.js";
import { buyerEmailNow } from "../ticket-hold/contact-live.js";
import { resaleRefunds } from "../resale/refund-mark.js";
import { resaleOfRefund, resalesOfBuyer } from "../resale/resales.js";
import { getStripe } from "./client.js";
import { isBeingFulfilled } from "./in-flight.js";
import { getPendingRefund } from "./pending-refunds.js";
import { getSale, isPersisting, markFulfilled, recordSaleSlots, salesBeingFulfilled, type TicketSale } from "./ticket-sales.js";
import { contractKey } from "../chain/event-contract.js";
import { paidOrder, type PaidOrder } from "./paid-orders.js";
import { mintQuery, paidOrderProblems, resolvePaidOrder } from "./paid-orders-live.js";
import type { FulfilmentOutcome } from "./fulfilment.js";
import { isAnEnd, isUnfinished, mintVerdict, redeliver, unfinishedSalesHealth, type Redelivery } from "./unfinished-sales.js";

// Where an organiser can replace a ticket on their own, "not with its first key" is not "never minted".
const readMint = (order: PaidOrder) => (resumable({ kind: "record", order }) ? whatBecameOf(order, getSale(order.id)?.slots ?? []) : readSentMint(mintQuery(order)));

/** Fulfilment returned: the mark goes only at a real end. */
export function settleFulfilment(outcome: FulfilmentOutcome): void {
  if (!getSale(outcome.sessionId)?.fulfilling) return;
  if (!isAnEnd(outcome, !!getPendingRefund(outcome.sessionId))) {
    console.error(`[unfinished-sales] ${outcome.sessionId}: paid, and fulfilment ended with neither a ticket for each nor a refund`);
    return;
  }
  if (!markFulfilled(outcome.sessionId)) console.error(`[unfinished-sales] ${outcome.sessionId}: finished, but that could not be recorded`);
}

export function liveUnfinishedSalesHealth() {
  const h = unfinishedSalesHealth(salesBeingFulfilled(), isBeingFulfilled);
  // With the sale file unreadable, none found is not none.
  return isPersisting() ? h : { ...h, ok: false };
}

function resoldParts({ sessionId, eventId }: TicketSale) {
  try {
    return resalesOfBuyer(sessionId, eventId).map((r) => ({ id: r.id, slot: r.slot, state: r.state, unwindMinor: r.unwindMinor }));
  } catch {
    return null;
  }
}

/** For the operator. Stripe ids, amounts and slots only; no buyer data lives in the sale record. */
export async function listUnfinishedSales() {
  const sales = salesBeingFulfilled().filter(isUnfinished).sort((a, b) => a.recordedAt.localeCompare(b.recordedAt));
  return Promise.all(
    sales.map(async (s) => {
      // Null = could not be read: the mint cannot be judged without it.
      const resold = resoldParts(s);
      const record = paidOrder(s.sessionId);
      const v = resold ? await mintVerdict(s, record, readMint, resold) : ({ kind: "unknown", why: "resales could not be read" } as const);
      return {
        sessionId: s.sessionId,
        paymentIntentId: s.paymentIntentId,
        connectedAccountId: s.connectedAccountId,
        eventId: s.eventId,
        seriesId: s.seriesId,
        quantity: s.quantity,
        amountTotal: s.amountTotal,
        currency: s.currency,
        recordedAt: s.recordedAt,
        beingFulfilled: isBeingFulfilled(s.sessionId),
        refundBegun: s.autoRefunded ?? 0,
        emailed: s.emailed === true,
        ...(resold?.length ? { resold } : {}),
        mint: v.kind,
        ...("slots" in v ? { slots: v.slots } : {}),
        ...("why" in v && v.why ? { why: v.why } : {}),
        ...(record.kind === "record" ? { mintTxs: record.order.mint.attempts.map((a) => a.hash) } : {}),
      };
    }),
  );
}

/** Minor units Stripe has refunded or is refunding on this sale's payment. Throws when unread: a missed webhook must not send tickets for money that went back. */
export async function refundedNow(sale: TicketSale): Promise<number> {
  const all = [];
  for await (const r of getStripe().refunds.list({ payment_intent: sale.paymentIntentId, limit: 100 }, { stripeAccount: sale.connectedAccountId })) {
    all.push(r);
  }
  const kinds = resaleRefunds(all, (id) => resaleOfRefund(id, sale.connectedAccountId));
  return all.reduce((n, r, i) => (r.status === "failed" || r.status === "canceled" || kinds[i] === "unwind" ? n : n + r.amount), 0);
}

export const redeliverSale = (sessionId: string, by: string): Promise<Redelivery> =>
  redeliver(sessionId, by, {
    getSale,
    beingFulfilled: isBeingFulfilled,
    paidOrder,
    readMint,
    resold: (sale) => resalesOfBuyer(sale.sessionId, sale.eventId),
    refundedNow,
    buyerEmail: (sale) => buyerEmailNow(sale.sessionId, sale.connectedAccountId),
    recordSlots: (sale, slots, { mint }) =>
      recordSaleSlots(sale.sessionId, mint.onChainEventId, contractKey(mint.contract), slots, mint.orderRef, mint.seats, mint.owners),
    replaceOrder: (sale, to, operator, only) => replaceOrder(liveReplaceDeps, sale, { email: to }, { operator }, only),
    finished: (id) => markFulfilled(id),
  });

/** Orders whose record says something is wrong though the sale itself has ended: `resolve` clears one. */
export { paidOrderProblems };

/** An operator dealt with it another way. Moves no money. */
export function resolveUnfinishedSale(sessionId: string, by: string, reason: string): "resolved" | "none" | "running" | "not-persisted" {
  if (isBeingFulfilled(sessionId)) return "running";
  if (!getSale(sessionId)?.fulfilling) return resolvePaidOrder(sessionId) ? "resolved" : "none";
  if (!markFulfilled(sessionId, { by, reason })) return "not-persisted";
  resolvePaidOrder(sessionId);
  return "resolved";
}
