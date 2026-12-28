/**
 * How long a payment page lasts: Stripe's shortest, for every sale.
 *
 * A page keeps its hold on the ticket until Stripe says how it ended, and a payment that
 * lands after the event has ended is charged only to be refunded (#300), so none is kept
 * open longer than it must be. A hold's ten minutes are shorter still: past them the page
 * is closed at Stripe as soon as somebody else wants the ticket (reservation-store.ts).
 *
 * Stripe contract (API ref, `POST /v1/checkout/sessions`, verified 2026-08-17):
 * `expires_at` is epoch SECONDS and "can be anywhere from 30 minutes to 24 hours after
 * Checkout Session creation"; the default is 24 hours.
 */

/** Stripe's hard floor for `expires_at` (seconds after creation). */
export const CHECKOUT_EXPIRES_MIN_S = 30 * 60;
/**
 * Margin added above Stripe's floor. Stripe validates the floor against ITS
 * clock at API time; a server clock running ahead would make an exactly-30:00
 * value land under 30 minutes on Stripe's side and fail the whole checkout
 * call. Two minutes of slack costs the buyer nothing and removes the edge.
 */
export const CHECKOUT_EXPIRES_SKEW_S = 120;

/** `expires_at` for a payment page made now, in epoch seconds. */
export function pageExpiresAt(nowMs: number = Date.now()): number {
  return Math.floor(nowMs / 1000) + CHECKOUT_EXPIRES_MIN_S + CHECKOUT_EXPIRES_SKEW_S;
}
