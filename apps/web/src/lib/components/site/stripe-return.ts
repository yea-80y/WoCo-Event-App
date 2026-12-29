import type { CheckoutStatus } from "../../api/stripe.js";

/** The Stripe Checkout Session id a success link carries, when it is shaped like one. */
export function checkoutSessionIdIn(params: string): string | null {
  return /[?&]session_id=(cs_[A-Za-z0-9_]+)/.exec(params)?.[1] ?? null;
}

/**
 * The paid message, from the server's answer about that checkout; null = say nothing. Anyone
 * can write a success link, so only a checkout Stripe reports paid for this event is announced.
 */
export function paidBanner(status: CheckoutStatus | null): { email: string | null; qty: number } | null {
  return status?.status === "paid" ? { email: status.emailMasked, qty: status.quantity } : null;
}
