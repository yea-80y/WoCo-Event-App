/**
 * How a refund says it belongs to a resale: a metadata key on the refund itself, holding the
 * resale's id. Stripe is the record - it is there from the moment the refund exists, whatever
 * our own files say - so every reader of a charge's refunds can tell them apart:
 *
 *   seller - the price of a ticket that moved to another buyer. The rest of that order is
 *            still owed to this buyer if the event is cancelled, and its other tickets stand.
 *   unwind - a buyer's share of a resold ticket that could not be moved to them: ours, like
 *            the refund of an unfilled ticket.
 *
 * Never put `sessionId` in this metadata: the unfilled-ticket retry (pending-refunds.ts)
 * takes a refund carrying it for its own.
 */

export const RESALE_SELLER_MARK = "woco_resale_seller";
export const RESALE_UNWIND_MARK = "woco_resale_unwind";

export type ResaleRefund = "seller" | "unwind";

export function resaleRefundOf(metadata: Record<string, string> | null | undefined): ResaleRefund | undefined {
  if (metadata?.[RESALE_SELLER_MARK]) return "seller";
  if (metadata?.[RESALE_UNWIND_MARK]) return "unwind";
  return undefined;
}
