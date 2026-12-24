/**
 * How a refund says it belongs to a resale: a metadata key on the refund itself. Stripe is the
 * record - the mark is there from the moment the refund exists, whatever our own files say - so
 * every reader of a charge's refunds can tell them apart:
 *
 *   seller - the price of a ticket that moved to another buyer. The rest of that order is
 *            still owed to this buyer if the event is cancelled, and its other tickets stand.
 *   unwind - a buyer's share of a resold ticket that could not be moved to them: ours, like
 *            the refund of an unfilled ticket.
 *
 * SIGNED, because an organiser can edit metadata on their own account. Unsigned, a mark on
 * their own refund would hide it from the part-refund alarm, or block a buyer's cancellation
 * refund. The tag covers the resale, the payment and the amount, and one resale counts once
 * per payment, so a mark copied to another refund says nothing. A mark that does not verify
 * is read as an ordinary refund.
 *
 * That is NOT harmless for a real one: taken off by the organiser, or signed under a
 * `PAYMENT_QUOTE_SECRET` since rotated, a seller's refund counts against the tickets they still
 * hold - voiding one, or underpaying them at a cancellation. So resales.ts keeps the id of each
 * refund made, and the live readers take either as proof.
 *
 * Never put `sessionId` in this metadata: the unfilled-ticket retry (pending-refunds.ts)
 * takes a refund carrying it for its own.
 */

import { createHmac, timingSafeEqual } from "node:crypto";

export type ResaleRefund = "seller" | "unwind";

const KEYS: Record<ResaleRefund, string> = { seller: "woco_resale_seller", unwind: "woco_resale_unwind" };

interface MarkedRefund {
  kind: ResaleRefund;
  resaleId: string;
  paymentIntentId: string;
  /** Minor units. */
  amount: number;
}

function tag(m: MarkedRefund): string {
  const secret = process.env.PAYMENT_QUOTE_SECRET;
  if (!secret || secret.length < 32) throw new Error("PAYMENT_QUOTE_SECRET is missing or too short - resale refunds cannot be marked.");
  const key = createHmac("sha256", secret).update("woco/resale-refund-mark/v1").digest();
  return createHmac("sha256", key).update(JSON.stringify([m.kind, m.resaleId, m.paymentIntentId, m.amount])).digest("hex");
}

/** The metadata for a resale's refund. */
export function resaleRefundMetadata(m: MarkedRefund): Record<string, string> {
  return { [KEYS[m.kind]]: `${m.resaleId}.${tag(m)}` };
}

export interface StripeRefundView {
  id?: string;
  amount: number;
  status: string | null;
  payment_intent?: string | { id: string } | null;
  metadata?: Record<string, string> | null;
}

/** What a refund says it is. Only a `verified` one is to be believed. */
export interface ResaleMark {
  kind: ResaleRefund;
  resaleId: string;
  verified: boolean;
}

export function resaleMarkOn(r: StripeRefundView): ResaleMark | undefined {
  const paymentIntentId = typeof r.payment_intent === "string" ? r.payment_intent : r.payment_intent?.id;
  let unproved: ResaleMark | undefined;
  for (const kind of ["seller", "unwind"] as const) {
    const value = r.metadata?.[KEYS[kind]];
    const cut = value?.lastIndexOf(".") ?? -1;
    if (!value || cut < 1) continue;
    const resaleId = value.slice(0, cut);
    const got = Buffer.from(value.slice(cut + 1));
    const expected = Buffer.from(paymentIntentId ? tag({ kind, resaleId, paymentIntentId, amount: r.amount }) : "");
    const verified = expected.length > 0 && got.length === expected.length && timingSafeEqual(got, expected);
    if (verified) return { kind, resaleId, verified };
    unproved ??= { kind, resaleId, verified };
  }
  return unproved;
}

const ENDED = new Set(["failed", "canceled"]);

/**
 * Which refunds of ONE charge are a resale's, in the order given. A retry after a failed refund
 * carries the same resale, so a refund that ended does not use up its resale's one place.
 * `onRecord`: the resale a refund id was recorded for. It needs no mark, and beats a copy of one.
 */
export function resaleRefunds(
  refunds: StripeRefundView[],
  onRecord: (refundId: string) => { kind: ResaleRefund; resaleId: string } | undefined,
): Array<ResaleRefund | undefined> {
  const place = (m: { kind: ResaleRefund; resaleId: string }) => `${m.kind}|${m.resaleId}`;
  const ended = (r: StripeRefundView) => !!r.status && ENDED.has(r.status);
  const recorded = refunds.map((r) => (r.id ? onRecord(r.id) : undefined));
  const seen = new Set<string>();
  recorded.forEach((m, i) => m && !ended(refunds[i]!) && seen.add(place(m)));
  return refunds.map((r, i) => {
    if (recorded[i]) return recorded[i]!.kind;
    const m = resaleMarkOn(r);
    if (!m?.verified) return undefined;
    if (ended(r)) return m.kind;
    const id = place(m);
    if (seen.has(id)) return undefined;
    seen.add(id);
    return m.kind;
  });
}
