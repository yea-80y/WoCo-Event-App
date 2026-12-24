/**
 * How many tickets one card may have resold at one organiser in 30 days. A resale gives a payer
 * their money back without asking the organiser, who bears the card costs of both sales: this
 * bounds undoing one's own purchases at the organiser's cost. It is no guard against a stolen card
 * buying the ticket: that is the bank check on the buyer's payment (routes/stripe.ts).
 *
 * The card is known by a keyed tag of Stripe's fingerprint for it, never the fingerprint, and
 * another organiser's tag for the same card is another tag. Kept only while it counts.
 */

import { createHmac } from "node:crypto";

/** Tickets up for resale, being bought, or sold in the window. As many as one order can hold. */
export const CARD_LIMIT = 10;
export const CARD_WINDOW_MS = 30 * 24 * 60 * 60_000;

/** `card`: Stripe's fingerprint; without one, the payment itself, which can hold no more tickets than the limit. */
export function cardTag(account: string, card: { fingerprint: string } | { paymentIntentId: string }): string {
  const secret = process.env.PAYMENT_QUOTE_SECRET;
  if (!secret || secret.length < 32) throw new Error("PAYMENT_QUOTE_SECRET is missing or too short - cards cannot be counted.");
  const key = createHmac("sha256", secret).update("woco/resale-card/v1").digest();
  return createHmac("sha256", key).update(JSON.stringify([account, "fingerprint" in card ? card.fingerprint : null, "fingerprint" in card ? null : card.paymentIntentId])).digest("hex");
}

/** The listings that count against a card: each once, whether its own record or the sale's says so. */
export function cardUse(tag: string, listings: ReadonlyArray<{ id: string; sellerCard?: string }>, sold: ReadonlyArray<{ listingId: string }>, leaveOut?: string): number {
  const ids = new Set([...listings.filter((l) => l.sellerCard === tag).map((l) => l.id), ...sold.map((r) => r.listingId)]);
  if (leaveOut) ids.delete(leaveOut);
  return ids.size;
}
