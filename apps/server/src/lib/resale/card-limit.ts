/**
 * How many tickets for one event one card may have resold. OFF (owner, 2027-01-01): whoever has a
 * ticket may resell it, and the next buyer pays the booking fee (@woco/shared `resalePayment`), so
 * it costs the organiser nothing they did not accept on the first sale: a low percent fee can fall
 * short of the card fees on each. Kept for a law that would cap it per person and event.
 *
 * While it is off no card is read and no tag is kept. On, the card is known by a keyed tag of
 * Stripe's fingerprint for it, never the fingerprint, and its tag at another event is another tag.
 */

import { createHmac } from "node:crypto";

/** Tickets up for resale, being bought, or sold. Null = no limit. */
export const CARD_LIMIT: number | null = null;
/** How long a sold one counts: no event sells further ahead. */
export const CARD_WINDOW_MS = 400 * 24 * 60 * 60_000;

/** `card`: Stripe's fingerprint; without one, the payment itself, which can hold no more tickets than the limit. */
export function cardTag(eventId: string, card: { fingerprint: string } | { paymentIntentId: string }): string {
  const secret = process.env.PAYMENT_QUOTE_SECRET;
  if (!secret || secret.length < 32) throw new Error("PAYMENT_QUOTE_SECRET is missing or too short - cards cannot be counted.");
  const key = createHmac("sha256", secret).update("woco/resale-card/v2").digest();
  return createHmac("sha256", key).update(JSON.stringify([eventId, "fingerprint" in card ? card.fingerprint : null, "fingerprint" in card ? null : card.paymentIntentId])).digest("hex");
}

/** The listings that count against a card: each once, whether its own record or the sale's says so. */
export function cardUse(tag: string, listings: ReadonlyArray<{ id: string; sellerCard?: string }>, sold: ReadonlyArray<{ listingId: string }>, leaveOut?: string): number {
  const ids = new Set([...listings.filter((l) => l.sellerCard === tag).map((l) => l.id), ...sold.map((r) => r.listingId)]);
  if (leaveOut) ids.delete(leaveOut);
  return ids.size;
}
