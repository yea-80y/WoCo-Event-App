/**
 * Frontend API client for Stripe Connect integration.
 */

import { authPost, authGet, authDelete, apiBase } from "./client.js";
import { sendCheckout } from "./checkout-request.js";
import { getClientKey } from "./reservations.js";
import { auth } from "../auth/auth-store.svelte.js";
import type { SealedBoxV2 } from "@woco/shared/crypto/sealed-box-shape";
import type { MarketingChoice } from "@woco/shared";
import type { HoldingRequestV1 } from "@woco/shared/holding/request";

export interface RequirementCategory {
  label: string;
  status: "done" | "pending" | "needed";
}

export interface StripeAccountStatus {
  ok: boolean;
  /** Envelope fields that ride through the cast in `getStripeAccountStatus` —
   *  on failure this IS an `ApiResponse` error, and `code` is what lets a
   *  consumer tell "session rejected" from "not onboarded" (#256). */
  error?: string;
  code?: string;
  connected: boolean;
  stripeAccountId?: string;
  onboardingComplete?: boolean;
  chargesEnabled?: boolean;
  payoutsEnabled?: boolean;
  /**
   * The currency Stripe pays this organiser out in, lowercase. Tickets must be
   * priced in it — anything else makes Stripe convert every sale and bill the
   * organiser the FX fee (#84). Absent until Stripe assigns one during
   * onboarding, in which case every currency stays offered.
   */
  defaultCurrency?: string;
  /**
   * Our fee rate on this account's card sales now, in basis points, and the
   * launch rate's last day (YYYY-MM-DD; null until the first paid sale starts it).
   * Organiser Terms §6. Absent from older servers: price estimates at the standard rate.
   */
  launchRate?: { bp: number; lastDay: string | null };
  /** Business details the organiser gave Stripe - pre-fills their privacy notice only. */
  businessProfile?: { name?: string; supportEmail?: string; supportAddress?: string };
  requirements?: {
    currentlyDue: string[];
    eventuallyDue: string[];
    pendingVerification: string[];
    disabledReason: string | null;
    categories: RequirementCategory[];
  };
}

/** Create a Stripe Connected Account for the authenticated organiser */
export async function connectStripe(): Promise<void> {
  const resp = await authPost("/api/stripe/connect", {});
  if (!resp.ok) throw new Error((resp as any).error || "Failed to create Stripe account");
}

/** Get a hosted onboarding URL (redirects organiser to Stripe) */
export async function getOnboardingLink(): Promise<{ url?: string; alreadyComplete?: boolean }> {
  const resp = await authPost("/api/stripe/onboarding-link", {});
  if (!resp.ok) throw new Error((resp as any).error || "Failed to get onboarding link");
  return resp as any;
}

/** Check the organiser's Stripe account status */
export async function getStripeAccountStatus(): Promise<StripeAccountStatus> {
  const resp = await authGet("/api/stripe/account-status");
  return resp as any as StripeAccountStatus;
}

/** Throws on failure, which is what its callers expect. */
export async function removeStripeAccount(): Promise<void> {
  // Was a hand-rolled fetch with no reason to be one, so it never inherited the
  // one-shot session recovery every other authenticated verb gets (#108).
  const resp = await authDelete("/api/stripe/account");
  if (!resp.ok) throw new Error(resp.error ?? "Failed to remove Stripe account");
}

/**
 * Pre-upload the encrypted order payload to Swarm and return the ref.
 *
 * Called BEFORE createCheckoutSession — the returned ref is passed in the
 * checkout body, stored in Stripe session metadata, and attached by the
 * webhook to every ticket in the batch. This eliminates the post-return
 * save-order race that was leaving multi-ticket purchases without attendee
 * data on the dashboard.
 */
/** A stored order box: its ref plus the server's token for it. Checkout accepts a
 *  pre-uploaded ref only with its token (#661), so the two travel together. */
export interface PreparedOrder {
  orderRef: string;
  orderRefToken: string;
}

/**
 * The order was sealed to a key the organiser has moved on from (#186): `current` is
 * the key the server says to re-seal to (its bytes are checked against it before use).
 */
export class OrderKeyStaleError extends Error {
  constructor(
    message: string,
    readonly current: string | null,
  ) {
    super(message);
    this.name = "OrderKeyStaleError";
  }
}

function staleRefusal(data: { code?: unknown; error?: unknown; encryptionKeyRef?: unknown }): OrderKeyStaleError | null {
  if (data.code !== "ORDER_KEY_STALE") return null;
  const ref = typeof data.encryptionKeyRef === "string" && /^[0-9a-f]{64}$/.test(data.encryptionKeyRef) ? data.encryptionKeyRef : null;
  return new OrderKeyStaleError(typeof data.error === "string" ? data.error : "This page is out of date - reload it and try again.", ref);
}

/** `sealedTo`: the event and the order key the box was sealed to, checked by the server (#186). */
export async function prepareStripeOrder(
  encryptedOrder: SealedBoxV2,
  sealedTo?: { eventId: string; encryptionKeyRef?: string },
): Promise<PreparedOrder> {
  const resp = await fetch(`${apiBase}/api/stripe/prepare-order`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      encryptedOrder,
      ...(sealedTo ? { eventId: sealedTo.eventId } : {}),
      ...(sealedTo?.encryptionKeyRef ? { encryptionKeyRef: sealedTo.encryptionKeyRef } : {}),
    }),
  });
  const data = await resp.json() as { ok: boolean; orderRef?: string; orderRefToken?: string; error?: string; code?: string; encryptionKeyRef?: string };
  const stale = staleRefusal(data);
  if (stale) throw stale;
  if (!data.ok || !data.orderRef || !data.orderRefToken) throw new Error(data.error || "Failed to prepare order");
  return { orderRef: data.orderRef, orderRefToken: data.orderRefToken };
}

/** What the server confirms about a returning buyer's checkout (#567) — never the full email. */
export interface CheckoutStatus {
  /** `cancelled` (#644): the event was cancelled — any payment is refunded, no ticket follows. */
  status: "paid" | "open" | "expired" | "cancelled";
  quantity: number;
  seriesId: string;
  emailMasked: string | null;
}

/** Null when the order cannot be checked; callers keep whatever they already show. */
export async function getCheckoutStatus(eventId: string, sessionId: string): Promise<CheckoutStatus | null> {
  try {
    const params = new URLSearchParams({ eventId, session_id: sessionId });
    const resp = await fetch(`${apiBase}/api/stripe/checkout-status?${params}`);
    const data = await resp.json() as { ok: boolean; data?: CheckoutStatus };
    return data.ok && data.data ? data.data : null;
  } catch {
    return null;
  }
}

/**
 * Create a Stripe Checkout Session for an attendee to pay for a ticket.
 *
 * `linkAccount` (the caller decides, once per click): the request is signed so
 * the server binds the claim to the VERIFIED parent wallet and records both
 * wallet and email. The body never carries the claimer address; the server
 * reads it from the session. Only ever true when a session key is already on
 * the device — paying by card must not open a wallet (checkout-request.ts).
 *
 * Otherwise the guest flow: email only, `claimerEmail` required.
 */
export async function createCheckoutSession(params: {
  eventId: string;
  seriesId: string;
  claimerEmail?: string;
  quantity?: number;
  /** A pre-uploaded order box — used only with its token. */
  preparedOrder?: PreparedOrder;
  /** Raw encrypted order — server uploads in parallel with Stripe session
   *  creation when no pre-uploaded ref is available. */
  encryptedOrder?: SealedBoxV2;
  /** The order key `encryptedOrder` was sealed to (#186) - checked by the server. */
  encryptionKeyRef?: string;
  /** Slot reservation id from POST /reserve. Server validates + stamps into
   *  Stripe session metadata; webhook consumes on successful claim. */
  reservationId?: string;
  /** The marketing control as shown and as the buyer left it: mode, box, wording
   *  version and text, surface. Undefined only when no control was shown, and then
   *  nothing is recorded. */
  marketing?: MarketingChoice;
  /** Sign the request and bind the purchase to the account. */
  linkAccount: boolean;
  /** A signed-in buyer's receipt request (`holding/checkout-holding.ts`); read only on a signed request. */
  holding?: HoldingRequestV1;
}): Promise<{ url: string }> {
  // Browsers strip the Referer path cross-origin (strict-origin-when-cross-origin),
  // so the server can't derive our full base. Pass it explicitly; server validates
  // the host against ALLOWED_HOSTS before using it as the redirect base.
  const returnUrl =
    typeof window !== "undefined"
      ? window.location.href.split("#")[0].split("?")[0]
      : undefined;
  // Full current URL (including hash) so Stripe's cancel button returns the
  // buyer to exactly this page — including standalone ENS event sites.
  const cancelUrl =
    typeof window !== "undefined" ? window.location.href : undefined;

  // If we're on a deployed organiser site, pass the siteId so the server can
  // theme the ticket email + PNG card with the organiser's brand palette.
  const siteId = typeof window !== "undefined"
    ? (window as typeof window & { SITE_CONFIG?: { site?: { siteId?: string } } }).SITE_CONFIG?.site?.siteId
    : undefined;

  const clientKey = getClientKey();
  const body = {
    eventId: params.eventId,
    seriesId: params.seriesId,
    ...(params.claimerEmail ? { claimerEmail: params.claimerEmail } : {}),
    ...(params.quantity && params.quantity > 1 ? { quantity: params.quantity } : {}),
    ...(params.preparedOrder
      ? { orderRef: params.preparedOrder.orderRef, orderRefToken: params.preparedOrder.orderRefToken }
      : {}),
    ...(params.encryptedOrder ? { encryptedOrder: params.encryptedOrder } : {}),
    ...(params.encryptedOrder && params.encryptionKeyRef ? { encryptionKeyRef: params.encryptionKeyRef } : {}),
    ...(params.reservationId ? { reservationId: params.reservationId } : {}),
    // A hold whose answer this page never got is still this buyer's.
    ...(clientKey ? { clientKey } : {}),
    ...(params.marketing ? { marketing: params.marketing } : {}),
    ...(params.holding && params.linkAccount ? { holding: params.holding } : {}),
    ...(siteId ? { siteId } : {}),
    ...(returnUrl ? { returnUrl } : {}),
    ...(cancelUrl ? { cancelUrl } : {}),
  };

  const data = await sendCheckout("/api/stripe/create-checkout", body, params.linkAccount, {
    authPost: (path, b) => authPost<{ url: string }>(path, b),
    fetch: (input, init) => fetch(input, init),
    apiBase,
  });
  const stale = data.ok ? null : staleRefusal(data);
  if (stale) throw stale;
  if (!data.ok || !data.url) throw new CheckoutError(data.error || "Failed to create checkout session", !!data.gated, data.code);
  return { url: data.url };
}

/**
 * Checkout failure that preserves the server's `gated` flag (object-holdings gate).
 * Lets the caller distinguish "must sign in / hold an object" from a generic error so
 * the shared sign-in-to-act prompt (built with the like button) can hook it —
 * the gate binds to the ACCOUNT, the payment rail is independent.
 */
export class CheckoutError extends Error {
  gated: boolean;
  /** The server's refusal code, e.g. MARKETING_MODE_CHANGED. */
  code?: string;
  constructor(message: string, gated: boolean, code?: string) {
    super(message);
    this.name = "CheckoutError";
    this.gated = gated;
    if (code) this.code = code;
  }
}

/** Stripe card checkout for a shop order. The order must already exist (pending). */
export async function createShopCheckout(
  shopId: string,
  orderId: string,
  returnUrl?: string,
): Promise<{ url: string }> {
  const cancelUrl = typeof window !== "undefined" ? window.location.href : undefined;
  const body = {
    ...(returnUrl ? { returnUrl } : {}),
    ...(cancelUrl ? { cancelUrl } : {}),
  };
  if (auth.isConnected) {
    const resp = await authPost<{ url: string }>(
      `/api/shops/${shopId}/orders/${orderId}/checkout`,
      body,
    );
    const data = resp as { ok: boolean; url?: string; error?: string };
    if (!data.ok || !data.url) throw new Error(data.error || "Failed to create shop checkout");
    return { url: data.url };
  }
  const resp = await fetch(`${apiBase}/api/shops/${shopId}/orders/${orderId}/checkout`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = (await resp.json()) as { ok: boolean; url?: string; error?: string };
  if (!data.ok || !data.url) throw new Error(data.error || "Failed to create shop checkout");
  return { url: data.url };
}

