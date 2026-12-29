/**
 * Stripe Connect routes — organiser onboarding + attendee checkout.
 *
 * Onboarding uses Stripe's hosted flow (Account Links).
 * Payments use DIRECT charges on the organiser's connected account via Stripe
 * Checkout Sessions — session created with `{stripeAccount}` and no
 * `transfer_data`, so the organiser is merchant of record and carries
 * first-line dispute liability. Accounts are created under Managed Risk
 * (controller properties, `losses.payments = "stripe"` — lib/stripe/account-params.ts),
 * so unrecoverable negative balances fall on Stripe, not the platform.
 * See docs/legal/DATA_INVENTORY.md §5.1 and docs/PAYOUTS.md §4/§6.
 */

import { ledgerTraits } from "@woco/shared/ticket/ledger-traits";
import { Hono, type Context, type MiddlewareHandler } from "hono";
import { businessProfileForNotice } from "../lib/legal/organiser-notice.js";
import type { AppEnv } from "../types.js";
import { requireAuth, tryVerifyAuth } from "../middleware/auth.js";
import { cancellationGate, reopenRefundRow } from "../lib/event/cancellations.js";
import { kickCancellationRefunds } from "../lib/stripe/cancellation-refunds.js";
import { liveCancellationRefundDeps } from "../lib/stripe/cancellation-refunds-live.js";
import { getStripe } from "../lib/stripe/client.js";
import { stripeKeyMode } from "../lib/stripe/key-mode.js";
import {
  getStripeAccount,
  setStripeAccount,
  setDefaultCurrency,
  updateOnboardingStatus,
  getOrganiserByStripeAccount,
  deleteStripeAccount,
} from "../lib/stripe/accounts.js";
import { getEvent } from "../lib/event/service.js";
import type { EventFeed } from "@woco/shared";
import {
  acceptedCoverFeeRates,
  listKeeps,
  MARKETING_CURRENT_VERSION,
  MARKETING_MODE_CHANGED,
  MARKETING_WORDING_CHANGED,
  marketingWording,
  noticeMarketingMode,
  parseMarketingChoice,
  platformFeeMinor,
  sameMarketingWording,
} from "@woco/shared";
import { planCheckout } from "../lib/resale/checkout.js";
import { liveCheckoutDeps } from "../lib/resale/checkout-live.js";
import { resaleRefusal, returnsHeld, wantedFor } from "../lib/resale/stock.js";
import { checkSalesWindow, salesClosedMessage } from "../lib/event/sales-window.js";
import { checkSeriesSaleWindow, seriesSaleMessage } from "../lib/event/series-window.js";
import { pageExpiresAt } from "../lib/event/checkout-expiry.js";
import { checkoutHoldRefusal, clientKeyOf, holdTickets } from "../lib/event/general-hold.js";
import { chainEventEndMsAt } from "../lib/event/end-date-guard.js";
import { ledger2SaleStatus, noteChainCancelled } from "../lib/event/ledger2-sale-status.js";
import { hashEmail } from "../lib/event/claim-service.js";
import { checkObjectGate, gatePhase, gateNeedsClaimCount } from "../lib/object/gate-check.js";
import { computeCardFees, MIN_APPLICATION_FEE_MINOR } from "../lib/stripe/checkout-fees.js";
import { firstSaleAtMs } from "../lib/stripe/first-sales.js";
import { launchRateEnd, platformFeeBpAt } from "../lib/stripe/launch-rate.js";
import { CHECKOUT_PAYMENT_METHOD_TYPES } from "../lib/stripe/checkout-payment-methods.js";
import { claimerEmailRefusal } from "../lib/stripe/claimer-email.js";
import type { PayoutsResponse } from "@woco/shared";
import { canonicalOrderBox, issueOrderRefToken, acceptedClientOrderRef } from "../lib/stripe/order-ref.js";
import { checkSponsorCanMint, type SponsorMintVerdict } from "../lib/chain/sponsor-wallet.js";
import { sponsorGateRefusal } from "../lib/stripe/sponsor-gate.js";
import {
  contractKey,
  getOnChainEventAt,
  EventContractConfigError,
} from "../lib/chain/event-contract.js";
import { checkSeriesOnChainBinding, resolveManifestDigest } from "../lib/event/onchain-binding.js";
import { lookupOnChainEventId, registrationSeatingFor, saleContractFor } from "../lib/event/onchain-registry.js";
import { seatedSaleRefusal } from "../lib/seating/seated-sale.js";
import { attendeeCheckoutRefusal, orderRefOf } from "../lib/attendee-batch/writer.js";
import { getOrderRecord, isOrderErased } from "../lib/attendee-batch/ledger.js";
import { commitHold, getHeldOrder, holdPrepared } from "../lib/attendee-batch/held-orders.js";
import { authoritativeOrderKeyRef, eventKeys, isStaleOrderKey, type EventKeys } from "../lib/keyring/event-keys.js";
import { sellableKeys } from "../lib/keyring/sale-keys.js";
import { noticeRefusal, noticeVerdictOf, organiserNoticeRead } from "../lib/legal/notice-gate.js";
import { marketingMetadata, marketingWordingHash } from "../lib/marketing/checkout-choice.js";
import { checkAndConsumeSession, sessionRegistryReadable } from "../lib/stripe/session-registry.js";
import { signCheckoutTag, classifyPaidSession, noteProvenanceVerdict } from "../lib/stripe/checkout-provenance.js";
import { liveProvenanceReads, refundTamperedSession } from "../lib/stripe/checkout-provenance-live.js";
import { fulfilPaidSession } from "../lib/stripe/fulfilment.js";
import { getSale, recordSaleStub, saleUnitPrice, orderRefInOtherSale } from "../lib/stripe/ticket-sales.js";
import { alreadyApplied, noteApplied, reconcileChargeEvent } from "../lib/stripe/sale-refunds.js";
import { liveSaleRefundReads } from "../lib/stripe/sale-refunds-live.js";
import { liveFulfilmentDeps } from "../lib/stripe/fulfilment-live.js";
import { takingSales, trackFulfilment } from "../lib/stripe/in-flight.js";
import { paidOrdersWritable, testPaidOrderWrite } from "../lib/stripe/paid-orders.js";
import { settleFulfilment } from "../lib/stripe/unfinished-sales-live.js";
import { resolveSiteEventSigner } from "../lib/site/service.js";
import { endPaid, getReservation, heldBefore, heldFor, isHeld, markPaid, MAX_SESSIONS_PER_HOLD, releaseForExpiredSession, releasePayingHold, RESERVATION_TTL_MS, reservationsPersisting, SEATED_HOLD_GRACE_MS, type Reservation } from "../lib/event/reservation-store.js";
import { expireCheckoutSession } from "../lib/stripe/checkout-session-expire.js";
import { openHeldSession, seatedCheckoutLines, seatedCheckoutRefusal } from "../lib/seating/seated-checkout.js";
import { FEATURES } from "@woco/shared";
import { parseHoldingRequest } from "@woco/shared/holding/request";
import { dropExpiredHoldingRequest, recordHoldingRequest } from "../lib/holding/store.js";
import { validateReturnUrl, getFrontendUrl } from "../lib/stripe/return-url.js";
import { checkoutRedirectUrls } from "../lib/stripe/checkout-urls.js";
import { checkoutStatusView, isCheckoutSessionId } from "../lib/stripe/checkout-status.js";
import { updateOrder as updateShopOrder, getOrder as getShopOrder, getShop } from "../lib/shop/service.js";
import { sendShopOrderEmail } from "../lib/email/shop-receipt.js";
import { ensureManualPayoutSchedule } from "../lib/stripe/payout-schedule.js";
import { buildConnectedAccountParams } from "../lib/stripe/account-params.js";
import {
  buildAccountSessionParams,
  classifyAccountSessionError,
  resolvePublishableKey,
} from "../lib/stripe/account-session.js";
import {
  decideRequirementNudge,
  getNudgeState,
  setNudgeState,
} from "../lib/stripe/requirement-nudge.js";
import { sendRequirementNudge } from "../lib/email/requirement-nudge.js";
import { shopReleaseAfter } from "../lib/stripe/payout-policy.js";
import {
  recordHeld as recordHeldPayout,
  listByOrganiser as listPayoutsByOrganiser,
} from "../lib/stripe/payout-ledger.js";
import { buildPayoutsResponse } from "../lib/stripe/payout-view.js";
import { belowMinimumFor } from "../lib/stripe/payout-release.js";
import { RateWindow } from "../lib/marketing/rate-window.js";
import { SlidingWindowLimiter } from "../lib/http/rate-limit.js";
import { clientIp } from "../lib/http/client-ip.js";
import { ACCOUNT_STACK } from "@woco/shared/account/stack";
import { isAccountSession } from "../lib/auth/account-kind.js";

const stripe = new Hono<AppEnv>();

/**
 * The bound on `/create-checkout` (#463).
 *
 * The route is unauthenticated and CORS-open, and every call that gets past
 * validation spends: a Swarm event read, chain reads (registration, sales
 * window, availability) and a Checkout Session created on the ORGANISER'S
 * connected account. `/reserve` is limited, but a reservation is optional — a
 * caller that never asks for one reaches all of that with no limit in front of
 * it at all.
 *
 * Keyed on the client IP ALONE, deliberately not on (IP, eventId). What is being
 * protected is our Stripe quota and the Swarm/chain reads, and those cost the
 * same whichever event is named — so a per-event key would let one caller
 * multiply its own budget by naming more events, while still punishing the
 * shared-connection case (a venue's wi-fi, a coach party at the door) that this
 * single key is sized for.
 */
const createCheckoutLimiter = new SlidingWindowLimiter([
  { limit: 30, windowMs: 60_000 },
  { limit: 300, windowMs: 3_600_000 },
]);

/**
 * `prepare-order` is unauthenticated and stamps onto the platform batch, so it gets
 * the checkout limiter's budget (it precedes every checkout) and a size cap. A real
 * order box is ~4.5 KB (X-Wing's 1120-byte `enc` plus a form under 1 KB); 16 KB of
 * JSON is generous and bounds what one call can stamp (#642).
 */
const prepareOrderLimiter = new SlidingWindowLimiter([
  { limit: 30, windowMs: 60_000 },
  { limit: 300, windowMs: 3_600_000 },
]);

/** Refusal while order data has nowhere erasable to go (#546). Details go to the log, not the buyer. */
const SALES_PAUSED = "Ticket sales are paused for a moment. Please try again shortly.";

/** Refusal for an order box that another completed sale already carries (#661). */
const ORDER_ALREADY_USED =
  "These order details were already used for another purchase. Refresh the page and fill in the form again.";

// ---------------------------------------------------------------------------
// 1. Organiser onboarding — create Connected Account + Account Link
// ---------------------------------------------------------------------------

const ORGANISER_PASSKEY_ONLY =
  "Organising uses a passkey account. Create one to host events - this account keeps your tickets.";

/**
 * Organising needs a passkey account (#746 step 5): attendee data is sealed to the
 * organiser's seed, and only a passkey roots it outside any email or wallet key. A
 * wallet account is provably not one; passkey and email logins share the smart
 * account shape, so the app turns email accounts away before this. On every route
 * that starts or finishes Stripe onboarding (Fable sign-off: a pre-existing record
 * must not finish it either). Unset kind is refused, never assumed.
 */
const requireSmartAccountOrganiser: MiddlewareHandler<AppEnv> = async (c, next) => {
  // Exactly the stack's account kind (Phase 5): "kernel" today, "safe" after the reset.
  if (!isAccountSession(ACCOUNT_STACK, c.get("parentKind"))) {
    return c.json({ ok: false, error: ORGANISER_PASSKEY_ONLY, code: "PASSKEY_ACCOUNT_REQUIRED" }, 403);
  }
  await next();
};

/** POST /api/stripe/connect — create a Connected Account for the authenticated organiser */
stripe.post("/connect", requireAuth, requireSmartAccountOrganiser, async (c) => {
  const organiserAddress = c.get("parentAddress").toLowerCase();

  // Check if organiser already has a Stripe account
  const existing = getStripeAccount(organiserAddress);
  if (existing) {
    return c.json({
      ok: true,
      stripeAccountId: existing.stripeAccountId,
      onboardingComplete: existing.onboardingComplete,
    });
  }

  try {
    const s = getStripe();
    const account = await s.accounts.create(buildConnectedAccountParams(organiserAddress));

    setStripeAccount(organiserAddress, account.id, false);

    return c.json({
      ok: true,
      stripeAccountId: account.id,
      onboardingComplete: false,
    });
  } catch (err) {
    console.error("[stripe] Failed to create account:", err);
    const msg = err instanceof Error ? err.message : "Failed to create Stripe account";
    return c.json({ ok: false, error: msg }, 500);
  }
});

/** POST /api/stripe/onboarding-link — generate a hosted onboarding URL */
stripe.post("/onboarding-link", requireAuth, requireSmartAccountOrganiser, async (c) => {
  const organiserAddress = c.get("parentAddress").toLowerCase();
  const record = getStripeAccount(organiserAddress);
  if (!record) {
    return c.json({ ok: false, error: "No Stripe account found. Call /connect first." }, 400);
  }

  if (record.onboardingComplete) {
    return c.json({ ok: true, alreadyComplete: true });
  }

  const frontendUrl = getFrontendUrl(c);

  try {
    const s = getStripe();
    const accountLink = await s.accountLinks.create({
      account: record.stripeAccountId,
      refresh_url: `${frontendUrl}/#/stripe/refresh`,
      return_url: `${frontendUrl}/#/stripe/return`,
      type: "account_onboarding",
      collection_options: { fields: "eventually_due" },
    });

    return c.json({ ok: true, url: accountLink.url });
  } catch (err) {
    console.error("[stripe] Failed to create account link:", err);
    const msg = err instanceof Error ? err.message : "Failed to create onboarding link";
    return c.json({ ok: false, error: msg }, 500);
  }
});

/** GET /api/stripe/account-status — check if onboarding is complete */
/**
 * The organiser's own fee rate now (Organiser Terms §6), for their payout
 * estimates. `lastDay` (YYYY-MM-DD) is the launch rate's last day, null until
 * the first paid sale starts the clock. From the local record only, so it
 * answers while Stripe is unreachable too.
 */
function launchRateView(stripeAccountId: string): { bp: number; lastDay: string | null } {
  const first = firstSaleAtMs(stripeAccountId);
  return { bp: platformFeeBpAt(first, Date.now()), lastDay: first === null ? null : launchRateEnd(first).lastDay };
}

stripe.get("/account-status", requireAuth, async (c) => {
  const organiserAddress = c.get("parentAddress").toLowerCase();
  const record = getStripeAccount(organiserAddress);
  if (!record) {
    return c.json({ ok: true, connected: false });
  }

  // Refresh status from Stripe
  try {
    const s = getStripe();
    const account = await s.accounts.retrieve(record.stripeAccountId);
    const complete = !!(account.charges_enabled && account.payouts_enabled);

    // Cache the payout currency alongside the status. This is the one place
    // that already retrieves the full Account on an organiser-initiated request,
    // so it costs no extra call — and the currency decides what they may price
    // tickets in (#84).
    const defaultCurrency = account.default_currency ?? undefined;
    if (complete !== record.onboardingComplete || defaultCurrency !== record.defaultCurrency) {
      setStripeAccount(organiserAddress, record.stripeAccountId, complete, defaultCurrency);
    }

    // Extract verification requirements for the UI
    const requirements = account.requirements;
    const currentlyDue = requirements?.currently_due ?? [];
    const eventuallyDue = requirements?.eventually_due ?? [];
    const pendingVerification = requirements?.pending_verification ?? [];
    const disabledReason = requirements?.disabled_reason ?? null;

    // Categorise requirements for human-readable display
    const requirementCategories: { label: string; status: "done" | "pending" | "needed" }[] = [];

    const hasBusinessInfo = !currentlyDue.some(r =>
      r.startsWith("business_profile") || r.startsWith("business_type") || r === "company.name"
    );
    requirementCategories.push({
      label: "Business information",
      status: hasBusinessInfo ? "done" : "needed",
    });

    const hasIdentity = !currentlyDue.some(r =>
      r.startsWith("individual") || r.startsWith("person") || r === "representative"
    );
    const identityPending = pendingVerification.some(r =>
      r.startsWith("individual") || r.startsWith("person")
    );
    requirementCategories.push({
      label: "Identity verification",
      status: identityPending ? "pending" : hasIdentity ? "done" : "needed",
    });

    const hasBankAccount = !currentlyDue.some(r =>
      r.startsWith("external_account") || r === "bank_account"
    );
    requirementCategories.push({
      label: "Bank account",
      status: hasBankAccount ? "done" : "needed",
    });

    const hasTos = !currentlyDue.includes("tos_acceptance.date");
    requirementCategories.push({
      label: "Terms of service",
      status: hasTos ? "done" : "needed",
    });

    return c.json({
      ok: true,
      connected: true,
      stripeAccountId: record.stripeAccountId,
      onboardingComplete: complete,
      chargesEnabled: account.charges_enabled,
      payoutsEnabled: account.payouts_enabled,
      // Drives the pricing-currency picker (#84). Absent while Stripe has not
      // assigned one yet — the client must then offer every currency, not none.
      defaultCurrency,
      launchRate: launchRateView(record.stripeAccountId),
      // Pre-fills the organiser's privacy notice with the business details they
      // already gave Stripe. The organiser's own data, back to them, stored nowhere.
      // Public-facing business fields ONLY - never `individual.*` (KYC data).
      businessProfile: businessProfileForNotice(account),
      requirements: {
        currentlyDue,
        eventuallyDue,
        pendingVerification,
        disabledReason,
        categories: requirementCategories,
      },
    });
  } catch (err: any) {
    if (err?.statusCode === 404 || err?.code === "resource_missing") {
      deleteStripeAccount(organiserAddress);
      console.log(`[stripe] Account ${record.stripeAccountId} not found on Stripe — removed local record`);
      return c.json({ ok: true, connected: false });
    }
    console.error("[stripe] Failed to retrieve account:", err);
    return c.json({
      ok: true,
      connected: true,
      stripeAccountId: record.stripeAccountId,
      onboardingComplete: record.onboardingComplete,
      // Stripe is unreachable, so serve the cached value rather than none: an
      // outage must not silently widen the currency picker back open.
      defaultCurrency: record.defaultCurrency,
      launchRate: launchRateView(record.stripeAccountId),
    });
  }
});

/** DELETE /api/stripe/account — remove our local record for a deleted Stripe account */
stripe.delete("/account", requireAuth, async (c) => {
  const organiserAddress = c.get("parentAddress").toLowerCase();
  const deleted = deleteStripeAccount(organiserAddress);
  if (!deleted) {
    return c.json({ ok: false, error: "No Stripe account record found" }, 404);
  }
  return c.json({ ok: true });
});

/**
 * GET /api/stripe/payouts — the organiser's own held and released takings.
 *
 * Organisers are on a manual payout schedule, so "where is my money" has to be
 * answerable in the product rather than by asking us. Our terms commit to telling
 * them when funds release; this is the endpoint that backs that promise.
 *
 * Amounts are minor units, as Stripe reports them.
 */
stripe.get("/payouts", requireAuth, async (c) => {
  const organiserAddress = c.get("parentAddress").toLowerCase();
  try {
    const data: PayoutsResponse = buildPayoutsResponse(listPayoutsByOrganiser(organiserAddress), belowMinimumFor);
    return c.json({ ok: true, data });
  } catch (err) {
    // A thrown route hands Hono's plain-text 500 to a client that is parsing
    // JSON — the payouts screen would show "unexpected token" where it should
    // say "we couldn't load this, try again".
    console.error("[stripe] Failed to build payouts response:", err);
    return c.json({ ok: false, error: "Could not read your payouts right now" }, 500);
  }
});

/**
 * POST /api/stripe/account-session — a client secret for Connect embedded components.
 *
 * The organiser's only route to their own bank details and account status.
 * This REPLACED `POST /dashboard-link`: `accounts.createLoginLink` returns
 * "does not have access to the Express Dashboard" for our controller-created
 * accounts, `none` and `full` alike - so the login-link door is not
 * deprecated, it is closed.
 *
 * The client secret is single-use and expires in minutes, and connect.js calls
 * this again whenever it needs a fresh one. So it is minted per request and
 * never stored, logged or emailed — it is a bearer credential for the
 * organiser's Stripe account.
 *
 * The account id comes from the caller's VERIFIED parentAddress — never the
 * request body — so an organiser can only ever open their own account.
 */
// Friction, not accounting: every call mints a Stripe API call, and the shared
// platform API quota shouldn't be spendable by one stuck client loop. Higher
// than the login link it replaces because connect.js re-fetches on its own
// schedule (secret expiry, component remount) rather than only on a click.
const accountSessionRate = new RateWindow(30, 5 * 60 * 1000);

stripe.post("/account-session", requireAuth, requireSmartAccountOrganiser, async (c) => {
  const organiserAddress = c.get("parentAddress").toLowerCase();
  if (accountSessionRate.isLimited(organiserAddress)) {
    return c.json({ ok: false, error: "Too many attempts — try again in a few minutes." }, 429);
  }
  accountSessionRate.record(organiserAddress);
  const record = getStripeAccount(organiserAddress);
  if (!record) {
    return c.json({ ok: false, error: "No Stripe account found. Connect Stripe first." }, 400);
  }

  // Fail here, with a log an operator can read, rather than handing the browser
  // a key that cannot work with this secret key.
  const keys = resolvePublishableKey(process.env.STRIPE_SECRET_KEY, process.env.STRIPE_PUBLISHABLE_KEY);
  if (!keys.ok) {
    console.error(`[stripe] Cannot serve account sessions: ${keys.reason}`);
    return c.json({ ok: false, error: "Stripe is unavailable right now. Try again shortly." }, 502);
  }

  try {
    const s = getStripe();
    const session = await s.accountSessions.create(buildAccountSessionParams(record.stripeAccountId));
    return c.json({
      ok: true,
      clientSecret: session.client_secret,
      expiresAt: session.expires_at,
      publishableKey: keys.publishableKey,
    });
  } catch (err) {
    console.error("[stripe] Failed to create account session:", err);
    const failure = classifyAccountSessionError(err);
    if (failure.dropRecord) {
      deleteStripeAccount(organiserAddress);
      console.log(`[stripe] Account ${record.stripeAccountId} missing — removed local record`);
    }
    return c.json({ ok: false, error: failure.message }, failure.status);
  }
});

// ---------------------------------------------------------------------------
// 1a. Pre-upload an encrypted order to Swarm and return its ref.
// ---------------------------------------------------------------------------

/**
 * POST /api/stripe/prepare-order
 *
 * Body: { encryptedOrder: SealedBoxV2 } — exactly a v2 box, ≤ 16 KB of JSON
 * Returns: { ok: true, orderRef: Hex64, orderRefToken } — the token is what lets
 * /create-checkout accept this ref (lib/stripe/order-ref.ts, #661)
 *
 * Called by the client immediately before /create-checkout. The returned
 * orderRef is passed to /create-checkout, stored in the Stripe session
 * metadata, and attached by the webhook to every ticket in the batch.
 *
 * This eliminates the post-return save-order race: by the time the webhook
 * fires, the full form data is already on Swarm, so every claim in a multi-
 * ticket batch gets the same orderRef with zero coordination.
 */
const ORDER_KEY_STALE =
  "This page is out of date - the organiser's details changed. Reload the page and try again; you have not been charged.";
const ORDER_KEY_REF_RE = /^[0-9a-f]{64}$/;

/**
 * The refusal for a box sealed to a key the event no longer sells under, or null. It
 * names the current key, so the page re-seals once without a refetch that a cache
 * could answer stale - the same server-served value the page sealed to in the first
 * place, and the key's bytes are checked against it before use.
 */
function orderKeyRefusal(keys: EventKeys, declared: string | undefined): Record<string, unknown> | null {
  if (!isStaleOrderKey(keys, declared)) return null;
  const current = authoritativeOrderKeyRef(keys);
  return { ok: false, error: ORDER_KEY_STALE, code: "ORDER_KEY_STALE", ...(current ? { encryptionKeyRef: current } : {}) };
}

stripe.post("/prepare-order", async (c) => {
  let body: Record<string, unknown>;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ ok: false, error: "Invalid JSON" }, 400);
  }

  const orderJson = canonicalOrderBox(body.encryptedOrder);
  if (!orderJson) {
    return c.json({ ok: false, error: "encryptedOrder must be a v2 sealed box of at most 16 KB" }, 400);
  }
  // Order data is only ever stored where it can be erased (#546). The client
  // falls back to the inline upload at Pay, which create-checkout refuses too.
  const storeRefusal = attendeeCheckoutRefusal();
  if (storeRefusal) {
    console.error(`[stripe/prepare-order] refused: ${storeRefusal}`);
    return c.json({ ok: false, error: SALES_PAUSED }, 503);
  }
  // Validated first, so a refusal does not spend the caller's budget.
  const ip = clientIp(c);
  if (!prepareOrderLimiter.peek(ip)) {
    c.header("Retry-After", "60");
    return c.json({ ok: false, error: "Too many requests from your connection. Wait a minute and try again." }, 429);
  }
  prepareOrderLimiter.record(ip);

  // The key it was sealed to (#186), when the client says - checked again at checkout.
  const declaredKey = typeof body.encryptionKeyRef === "string" && ORDER_KEY_REF_RE.test(body.encryptionKeyRef)
    ? body.encryptionKeyRef
    : undefined;
  // A client that names no event is checked at create-checkout, before anything is stored.
  if (typeof body.eventId === "string" && body.eventId) {
    const keyVerdict = sellableKeys(await eventKeys(body.eventId));
    if (!keyVerdict.ok) return c.json(keyVerdict.body, keyVerdict.status);
    const refusal = orderKeyRefusal(keyVerdict.keys, declaredKey);
    if (refusal) return c.json(refusal, 409);
  }

  try {
    // Paid-only storage (#546): nothing goes to Swarm here. The box is held in
    // memory under the root it WILL have, and stored once its sale is paid.
    const orderRef = await orderRefOf(orderJson);
    // A copy of a box another sale already carries lands on that sale's ref
    // (canonical bytes) — refuse to issue it.
    if (orderRefInOtherSale(orderRef, null)) return c.json({ ok: false, error: ORDER_ALREADY_USED }, 409);
    holdPrepared(orderRef, orderJson, Date.now(), declaredKey ? { orderKeyRef: declaredKey } : {});
    return c.json({ ok: true, orderRef, orderRefToken: issueOrderRefToken(orderRef) });
  } catch (err) {
    console.error("[stripe/prepare-order] Hold failed:", err);
    return c.json({ ok: false, error: "Could not save your order details. Please try again." }, 500);
  }
});

// ---------------------------------------------------------------------------
// 2. Attendee checkout — create a Stripe Checkout Session
// ---------------------------------------------------------------------------

/**
 * POST /api/stripe/create-checkout
 *
 * Body: { eventId, seriesId, claimerEmail }
 *
 * Creates a Checkout Session as a direct charge on the organiser's
 * connected account. Every order requires claimerEmail, signed in or not: the
 * ticket's QR reaches the buyer only by email (owner, 2026-12-02). Two auth flows:
 *
 *   1. A buyer whose device already holds a session key — sends session
 *      delegation headers. Server verifies, sets metadata.claimerAddress from
 *      the VERIFIED parentAddress (body claimerAddress is ignored). The client
 *      never mints a session to pay by card, so a signed-in buyer without one
 *      arrives here as case 2.
 *   2. Anonymous user — no auth headers. metadata.claimerAddress is empty.
 *
 * Never trust claimerAddress from the body. A front-runner could submit an
 * arbitrary address and bind a charge to a wallet they don't control.
 */
stripe.post("/create-checkout", async (c) => {
  const made: MadeHold = {};
  try {
    return await createCheckout(c, made);
  } finally {
    // Refused after all: the hold was only for this payment page. One on it now is another request's, from the same browser.
    if (made.holdId && !getReservation(made.holdId)?.checkout) {
      void releasePayingHold(made.holdId, expireCheckoutSession).catch((err) =>
        console.error("[stripe/create-checkout] a hold made here was not let go:", err instanceof Error ? err.message : String(err)));
    }
  }
});

/** The hold checkout itself made for a buyer who came without one, until a payment page has it. */
type MadeHold = { holdId?: string };

async function createCheckout(c: Context<AppEnv>, made: MadeHold): Promise<Response> {
  // Phase A instrumentation — log span durations so we can see exactly where
  // the 3-5s perceived latency sits (Swarm event read vs Stripe API roundtrip).
  const t0 = performance.now();
  const span = (label: string, since: number) =>
    `${label}=${(performance.now() - since).toFixed(0)}ms`;

  // Read raw body once — we need the exact bytes for canonical sig verification.
  const rawBody = await c.req.text();
  let body: Record<string, unknown>;
  try {
    body = rawBody.length > 0 ? JSON.parse(rawBody) : {};
  } catch {
    return c.json({ ok: false, error: "Invalid JSON" }, 400);
  }

  const { eventId, seriesId, claimerEmail, returnUrl, cancelUrl, pageUrl, quantity: rawQty, orderRef, orderRefToken, encryptedOrder, reservationId: rawReservationId, siteId: rawSiteId, marketing: rawMarketing, holding: rawHolding, clientKey: rawClientKey, resale: rawResale } = body as {
    /** `true`: tickets people put up for resale. Absent: the organiser's own, always; never worked out here. */
    resale?: unknown;
    /** This browser's own key, as the hold route takes in `X-Client-Key`: a hold whose answer it never got is still its own. */
    clientKey?: unknown;
    eventId: string;
    seriesId: string;
    claimerEmail?: string;
    returnUrl?: string;
    /** Full current-page URL (including hash) for the Stripe cancel redirect.
     *  Accepted as-is (any HTTPS URL) — it's just a back-navigation, not a
     *  security gate. Separate from returnUrl so success and cancel can differ. */
    cancelUrl?: string;
    /** The organiser page hosting the embed widget (#567). Success and cancel
     *  both return there; lib/stripe/checkout-urls.ts says what is accepted. */
    pageUrl?: string;
    quantity?: number;
    orderRef?: string;
    /** The token prepare-order issued with `orderRef` (#661). */
    orderRefToken?: string;
    encryptedOrder?: unknown;
    reservationId?: string;
    /** Deployed site id — passed when checkout originates from an organiser's
     *  site-builder page so the webhook can theme the ticket email + PNG. */
    siteId?: string;
    /** The marketing control as the page showed it: mode, wording version and
     *  exact text, surface, and whether the buyer ticked the box. Absent = no
     *  control was shown, so nothing is recorded. The mode is checked against the
     *  organiser's notice below (an untouched box is a yes in one mode and a no
     *  in the other), and the text against the wording rebuilt here. */
    marketing?: unknown;
    /**
     * A signed-in buyer's ticket-receipt request (`@woco/shared/holding/request`): the
     * order's public values and its secret sealed to the buyer's own key. Read only for a
     * verified session, behind `FEATURES.holdingReceiptsAllowed`; anything malformed is
     * ignored (that sale gets no receipt, never a refusal).
     */
    holding?: unknown;
  };
  const siteId = typeof rawSiteId === "string" && /^[0-9a-z_-]{10,}$/i.test(rawSiteId) ? rawSiteId : undefined;
  const marketing = parseMarketingChoice(rawMarketing);
  if (marketing === null) return c.json({ ok: false, error: "Invalid marketing choice" }, 400);
  const quantity = Math.max(1, Math.min(10, Number.isInteger(rawQty) ? rawQty as number : 1));

  // #644: a cancelled event sells nothing, before any other work is done for it.
  // "unknown" = the cancellations file is unreadable: refuse, never guess.
  if (typeof eventId === "string" && eventId) {
    const gate = cancellationGate(eventId);
    if (gate === "cancelled") return c.json({ ok: false, error: "This event has been cancelled" }, 409);
    if (gate === "unknown") return c.json({ ok: false, error: "Ticket sales are temporarily unavailable" }, 503);
  }

  // Validate reservation if one was supplied. The reservation is expected to
  // match this event + series + quantity; mismatches mean a stale/wrong client
  // state and we'd rather fail loudly than silently let the user pay against the
  // wrong hold.
  //
  // The EVENT is part of that match (#377). This compared the series alone,
  // which is only sound while series ids are globally unique — a convention, not
  // an enforced invariant. A hold taken at another event declaring the same id
  // therefore passed as a seat lock here: it could not oversell (the contract
  // re-checks supply at mint) but it turned a sold-out series into a
  // charge-then-auto-refund cycle on demand, and let fulfilment consume a
  // reservation belonging to a different event.
  let reservationId: string | undefined;
  const resale = rawResale === true;
  /** When the hold was given. Kept from here on: it can lapse while this request reads the chain. */
  let heldAt = NaN;
  if (typeof rawReservationId === "string" && rawReservationId) {
    const r = getReservation(rawReservationId);
    if (!r) {
      return c.json({ ok: false, error: "Reservation not found or expired" }, 410);
    }
    if (r.seriesId !== seriesId || r.eventId !== eventId) {
      return c.json({ ok: false, error: "Reservation series mismatch" }, 400);
    }
    if (r.quantity !== quantity) {
      return c.json({ ok: false, error: "Reservation quantity mismatch" }, 400);
    }
    if (r.consumedAt) {
      return c.json({ ok: false, error: "Reservation already consumed" }, 410);
    }
    // A general hold on a payment page outlasts its own time until somebody else wants the ticket.
    if (r.seats ? new Date(r.expiresAt).getTime() < Date.now() : !isHeld(r.id)) {
      return c.json({ ok: false, error: "Reservation expired" }, 410);
    }
    // Tickets of one kind, held, never pay for the other.
    if ((r.pool === "resale") !== resale) {
      return c.json({ ok: false, error: "Choose your tickets again to continue.", code: "HOLD_AGAIN" }, 409);
    }
    reservationId = r.id;
    heldAt = Date.parse(r.createdAt);
  }

  if (!eventId || !seriesId) {
    return c.json({ ok: false, error: "eventId and seriesId are required" }, 400);
  }

  // A pre-uploaded order ref is taken only with the token prepare-order issued for
  // it, so every ref that reaches a mint is one this server stored (#661). Anything
  // else is silently ignored; never echoed to Stripe metadata as-is.
  // ...and only if its box is held here or already on the attendee batch (#546):
  // a token issued before paid-only storage names a blob that can never be erased.
  const tokenRef = acceptedClientOrderRef(orderRef, orderRefToken);
  const preparedRef =
    tokenRef && (getHeldOrder(tokenRef) || (getOrderRecord(tokenRef) && !isOrderErased(tokenRef))) ? tokenRef : null;

  // Inline encrypted order (when the client did not prepare one, or its hold is
  // gone). Same acceptance rule as prepare-order; anything else is ignored
  // exactly as a malformed orderRef is, and the webhook seals the minimal order.
  const inlineOrderJson = canonicalOrderBox(encryptedOrder);

  // Soft auth: if session headers are present, verify them. Malformed auth
  // headers are rejected — never silently fall through to anonymous path.
  const authResult = await tryVerifyAuth(c, rawBody);
  let verifiedAddress: string | undefined;
  if (authResult) {
    if (!authResult.ok) {
      return c.json({ ok: false, error: authResult.error, code: authResult.code }, 401);
    }
    verifiedAddress = authResult.parentAddress.toLowerCase();
  }

  const emailRefusal = claimerEmailRefusal(claimerEmail);
  if (emailRefusal) return c.json({ ok: false, error: emailRefusal }, 400);
  // A card order always carries the buyer's email, signed in or not (owner, 2026-12-02):
  // a ticket's QR exists only in its email and the organiser's held copy (#983), which is
  // kept only with an address. A ticket bound to the account carries no QR.
  if (!claimerEmail) {
    return c.json({ ok: false, error: "Please enter an email address - your tickets are sent there." }, 400);
  }

  // Every order write goes to the attendee batch, the fulfilment fallback seal
  // included, and never to the platform batch (#546). If that storage is not
  // available, a paid sale would end in "no orderRef" and a refund, so refuse
  // before the card is charged - the same rule as the keyless check below.
  const storeRefusal = attendeeCheckoutRefusal();
  if (storeRefusal) {
    console.error(`[stripe/create-checkout] refused: ${storeRefusal}`);
    return c.json({ ok: false, error: SALES_PAUSED }, 503);
  }
  // The webhook could not fulfil it: do not take the money.
  if (!sessionRegistryReadable()) {
    console.error("[stripe/create-checkout] refused: the consumed-session record is unreadable");
    return c.json({ ok: false, error: SALES_PAUSED }, 503);
  }

  // Nor could it be sent: no mint leaves without its record on disk.
  if (!paidOrdersWritable()) {
    console.error("[stripe/create-checkout] refused: the paid-order record cannot be written");
    return c.json({ ok: false, error: SALES_PAUSED }, 503);
  }

  // Validation first: everything above this line is a field check, a local
  // reservation lookup or a signature check on bytes already in hand, and is
  // answered without spending anything — so it must not spend the caller's
  // budget either. Everything below it does spend (#463). Peek-then-record so a
  // refusal is not itself charged.
  const ip = clientIp(c);
  if (!createCheckoutLimiter.peek(ip)) {
    c.header("Retry-After", "60");
    return c.json(
      { ok: false, error: "Too many checkout attempts from your connection. Wait a minute and try again." },
      429,
    );
  }
  createCheckoutLimiter.record(ip);

  // Load event + (optionally) upload encrypted order in parallel. Swarm upload
  // is the slowest link (~3–10s cold); running it alongside the event read
  // hides its latency behind work we'd be doing anyway. Availability is read
  // from the contract AFTER the series resolves (it needs onChainEventId).
  const tSwarm = performance.now();
  // Phase B money path: when claiming from a deployed site, resolve the event's
  // signer from that site's server-written SiteEventsIndex (trusted carrier) so a
  // client-signed, not-WoCo-listed event reads its authentic SOC — this read feeds
  // the Stripe destination (creatorAddress→Connect) + amount. siteId is only a
  // pointer; trust is the server-written index, never the request.
  const siteSigner = siteId ? await resolveSiteEventSigner(siteId, eventId) : null;
  // The organiser's keys first (#186): they decide WHICH feed may be sold, and the
  // order key buyers seal to. An event with no record of who signs it (made before
  // #670: owner 10-09, Fable sign-off S5) or with no order key on record (issue 896)
  // has only its own feed to say which key that is, and the feed can be re-signed:
  // not sold. Publishing it again records both. Unreadable keys pause the sale.
  const keyVerdict = sellableKeys(await eventKeys(eventId));
  if (!keyVerdict.ok) {
    if (keyVerdict.status === 409 && !(await getEvent(eventId, siteSigner ?? undefined))) {
      return c.json({ ok: false, error: "Event not found" }, 404);
    }
    return c.json(keyVerdict.body, keyVerdict.status);
  }
  const keys = keyVerdict.keys;
  // No sale until the organiser has confirmed their privacy notice (2026-10-11), read
  // under the same keys as the notice page shows. Usually a memory hit; started
  // beside the event read so a cold one costs no extra round trip.
  const noticeRead = organiserNoticeRead(keys.creator, keys.feedSigner);
  const event: EventFeed | null = await getEvent(eventId, siteSigner ?? undefined);
  if (!event) return c.json({ ok: false, error: "Event not found" }, 404);

  const series = event.series.find((s) => s.seriesId === seriesId);
  if (!series) return c.json({ ok: false, error: "Series not found" }, 404);

  // Before anything is held or charged; an unreadable notice refuses too.
  const notice = await noticeRead;
  const noticeBlock = noticeRefusal(noticeVerdictOf(notice));
  if (noticeBlock) return c.json(noticeBlock.body, noticeBlock.status);
  // The page must have shown the control the organiser's notice sets NOW. An
  // untouched box means yes in own-events mode and no in consent mode, so taking
  // a choice made under the other mode would record the opposite of what the
  // buyer chose. Refused before anything is held or charged; the page re-reads
  // claim-status, shows the current control and the buyer continues.
  const organiserName = notice.status === "found" ? notice.notice.organiserName : "";
  if (marketing && notice.status === "found" && marketing.mode !== noticeMarketingMode(notice.notice)) {
    return c.json(
      { ok: false, error: "The organiser's email options have changed. Check them below and continue.", code: MARKETING_MODE_CHANGED },
      409,
    );
  }
  // ...and the very words it showed, rebuilt here from the event's own questions
  // (2026-10-15): they name what the mailing list keeps, and the record must hold
  // what the buyer read. A page with older questions, an older organiser name or
  // an older version is refused before anything is held or charged.
  let marketingHash: string | undefined;
  if (marketing) {
    const current = MARKETING_CURRENT_VERSION[marketing.mode];
    const rebuilt = marketingWording(marketing.mode, current, organiserName, listKeeps(event.orderFields));
    if (!rebuilt || marketing.version !== current || !marketing.wording || !sameMarketingWording(marketing.wording, rebuilt)) {
      return c.json(
        { ok: false, error: "This event's details have changed. Reload the page and try again.", code: MARKETING_WORDING_CHANGED },
        409,
      );
    }
    marketingHash = marketingWordingHash(rebuilt);
  }
  // The period the notice promised THIS buyer, fixed now: the retention sweep
  // erases by it and reads no notice, so a later edit never reaches past sales (#547).
  const retainMonths = notice.status === "found" ? notice.notice.orderRetentionMonths : undefined;

  // The box must be sealed to the key this event sells under NOW (#186): a rotation
  // between prepare-order and here is caught too. Keys that cannot be read stop the
  // sale rather than guess. Only a box the buyer sent is checked: none means the
  // fulfilment fallback seals one to the event's key, which is the current one.
  if (preparedRef || inlineOrderJson) {
    const bodyKey = typeof (body as { encryptionKeyRef?: unknown }).encryptionKeyRef === "string"
      ? (body as { encryptionKeyRef: string }).encryptionKeyRef
      : undefined;
    const declared = (preparedRef ? getHeldOrder(preparedRef)?.orderKeyRef : undefined) ?? (bodyKey && ORDER_KEY_REF_RE.test(bodyKey) ? bodyKey : undefined);
    const refusal = orderKeyRefusal(keys, declared);
    if (refusal) return c.json(refusal, 409);
  }

  // Paid-only storage (#546): the buyer is on the way to pay, so the box is
  // HELD on disk (surviving a restart before the webhook) and stored on the
  // attendee batch by fulfilment once paid. Done only once the event and series
  // are real. A hold that cannot be made is non-fatal: the webhook seals the
  // minimal server-built order so the attendee still gets a ticket.
  let finalOrderRef: string | undefined;
  if (preparedRef) {
    if (getOrderRecord(preparedRef)) {
      finalOrderRef = preparedRef; // already on the attendee batch
    } else {
      try {
        commitHold(preparedRef, null, { eventId, seriesId });
        finalOrderRef = preparedRef;
      } catch (err) {
        console.warn("[stripe/create-checkout] Could not hold the prepared order (continuing):", err);
      }
    }
  }
  if (!finalOrderRef && inlineOrderJson) {
    try {
      const inlineRef = await orderRefOf(inlineOrderJson);
      commitHold(inlineRef, inlineOrderJson, { eventId, seriesId });
      finalOrderRef = inlineRef;
    } catch (err) {
      console.warn("[stripe/create-checkout] Could not hold the inline order (continuing):", err);
    }
  }
  const swarmMs = performance.now() - tSwarm;
  // One sale per order ref (#661): before anything is charged, refuse a box that
  // another completed sale already carries. Fulfilment re-checks as a backstop.
  if (finalOrderRef && orderRefInOtherSale(finalOrderRef, null)) {
    return c.json({ ok: false, error: ORDER_ALREADY_USED }, 409);
  }

  // No order box from the buyer AND no organiser key to seal one with: fulfilment
  // would reach "no orderRef" and refund. Refuse before the card is charged
  // (#642 sign-off F3) — only events published without an order key get here.
  if (!finalOrderRef && !event.encryptionKeyRef) {
    return c.json(
      { ok: false, error: "This event isn't set up to take orders yet. Please contact the organiser." },
      409,
    );
  }

  if (!series.payment?.stripeEnabled) {
    return c.json({ ok: false, error: "Series does not have Stripe payments enabled" }, 400);
  }

  const priceFloat = parseFloat(series.payment.price);
  if (isNaN(priceFloat) || priceFloat <= 0) {
    return c.json({ ok: false, error: "Invalid price" }, 400);
  }

  // Registration gate. Publish is two phases and the second can fail: the event
  // feed is written first, then `registerAndFinalise()` registers the series on
  // chain. In between, the series has no `onChainEventId`. Such an event never
  // reaches the public directory (the snapshot is rebuilt on register-success),
  // but it IS reachable by direct link and from a builder site — and the mint is
  // on-chain only, so there is nothing to allocate against. Refuse rather than
  // charge-then-refund, the same trade the sponsor gate below makes. Fails
  // CLOSED: this is a property of the series, not a transient chain condition.
  // (Re-landed from 59795f1 — premature only while the v1 webhook fallback
  // still existed to absorb these sessions.)
  if (!series.onChainEventId || !series.swarmManifestRef) {
    console.error(
      `[stripe/create-checkout] BLOCKED — series is not registered on chain; refusing to charge ` +
      `(eventId=${eventId.slice(0, 8)} series=${seriesId.slice(0, 8)})`,
    );
    return c.json(
      { ok: false, error: "Tickets for this event are not currently on sale. Please contact the organiser." },
      409,
    );
  }

  // WHICH CONTRACT (#563). Every chain read below and the mint the webhook makes
  // go to the contract this series was registered on, from the server's own
  // record — never the feed, which the organiser signs (#424/#426). A successor
  // contract runs beside the old one, and today's env contract is where NEW
  // registrations go, not where this one necessarily lives. Fails CLOSED when
  // no contract can be named (a mint target is not something to guess) and
  // when the record is on another chain than the active one (a live charge
  // mints only on the active chain) — before any read of that other chain.
  const sale = saleContractFor(eventId, seriesId);
  if (!sale.ok) {
    console.error(
      `[stripe/create-checkout] BLOCKED — ` +
      (sale.reason === "other-chain"
        ? `registration is on ${contractKey(sale.contract)}, the active chain is ${sale.activeChainId}`
        : `no events contract resolvable for this registration`) +
      `; refusing to charge (eventId=${eventId.slice(0, 8)} series=${seriesId.slice(0, 8)})`,
    );
    return c.json(
      { ok: false, error: "Tickets for this event are not currently on sale. Please contact the organiser." },
      409,
    );
  }
  const mintTarget = sale.contract;
  // Allocated seating (docs/SEATING.md "Selling a seat"): a series registered seated
  // sells only from a seat hold on its pinned plan, at the prices that hold showed; the
  // mint takes its seats from that hold and nowhere else.
  const seating = registrationSeatingFor(eventId, seriesId);
  let seatedHold: Reservation | null = null;
  if (seating) {
    const flagOff = FEATURES.seatedEventsAllowed ? null : seatedSaleRefusal(eventId, seriesId);
    if (flagOff) return c.json(flagOff.body, flagOff.status);
    const held = reservationId ? getReservation(reservationId) : null;
    const refused = seatedCheckoutRefusal({
      held, pin: seating, seats: ledgerTraits(mintTarget.version).seats, persisting: reservationsPersisting(),
      feedSeating: series.seating, feedPayment: series.payment,
    });
    if (refused) return c.json(refused.body, refused.status);
    seatedHold = held;
  }

  // Past-event gate (#241). The "This event has ended" banner is client-side
  // only — a stale tab, deep link, or direct API call otherwise reaches a
  // live Checkout Session for an event that is over, and the mint behind it
  // reverts SalesClosed, i.e. charge-then-auto-refund. Refuse before charging,
  // the same trade as the registration gate above. Fails CLOSED on a feed
  // whose dates don't parse (see lib/event/sales-window.ts).
  const salesWindow = checkSalesWindow(event);
  if (!salesWindow.open) {
    console.warn(
      `[stripe/create-checkout] BLOCKED — sales window ${salesWindow.reason}; refusing to charge ` +
      `(eventId=${eventId.slice(0, 8)} series=${seriesId.slice(0, 8)} ` +
      `end=${event.endDate || event.startDate || "<none>"})`,
    );
    return c.json({ ok: false, error: salesClosedMessage(salesWindow.reason) }, 409);
  }

  // Series sale-window gate (#295). saleStart/saleEnd were documented
  // "(server-enforced)" while nothing read them on any money path, so an
  // imported tier with a lapsed saleEnd stayed purchasable — while the event's
  // own JSON-LD (offers.validFrom/validThrough) told search engines it wasn't.
  const seriesWindow = checkSeriesSaleWindow(series);
  const noResale = resale ? resaleRefusal(series, seriesWindow, !!seating) : null;
  if (noResale) return c.json({ ok: false, error: noResale }, 409);
  if (!resale && !seriesWindow.open) {
    console.warn(
      `[stripe/create-checkout] BLOCKED — series window ${seriesWindow.reason}; refusing to charge ` +
      `(eventId=${eventId.slice(0, 8)} series=${seriesId.slice(0, 8)} ` +
      `saleStart=${series.saleStart || "<none>"} saleEnd=${series.saleEnd || "<none>"})`,
    );
    return c.json({ ok: false, error: seriesSaleMessage(seriesWindow.reason) }, 409);
  }

  // Chain-end backstop (#294). The feed gates above read `endDate`, which is
  // editable; the contract's eventEndTs is not, and past it EVERY mint reverts
  // SalesClosed — charge-then-auto-refund on 100% of sales. The chain end is
  // immutable, so after the first read this is a memo hit (zero RPC). Fails
  // OPEN on a transport error: the #241 feed gate still applies and the
  // contract itself is the final refusal, exactly like the availability read.
  //
  // On ledger2 the organiser can extend the cutoff and cancel by signature through
  // any relay, so both are read FRESH there, never from the memo (#995). Same
  // fail-open on a transport error; the server's cancellation record above stays
  // the fail-closed authority. The availability read below starts now, so the
  // fresh status costs no extra round trip.
  const onChainRead = getOnChainEventAt(mintTarget, series.onChainEventId).then(
    (value) => ({ value, error: null as unknown }),
    (error: unknown) => ({ value: null, error }),
  );
  let chainEndMs: number | null = null;
  try {
    if (ledgerTraits(mintTarget.version).termsMove) {
      const status = await ledger2SaleStatus(mintTarget, series.onChainEventId);
      if (status?.cancelled) {
        noteChainCancelled(eventId, series.onChainEventId);
        return c.json(
          { ok: false, error: "Tickets for this event are not currently on sale. Please contact the organiser." },
          409,
        );
      }
      chainEndMs = status?.endMs ?? null;
    } else {
      chainEndMs = await chainEventEndMsAt(mintTarget, series.onChainEventId);
    }
  } catch (err) {
    console.warn("[stripe/create-checkout] chain-end read failed (continuing):", err);
  }
  if (chainEndMs !== null && Date.now() >= chainEndMs) {
    console.warn(
      `[stripe/create-checkout] BLOCKED — on-chain sales end passed; refusing to charge ` +
      `(eventId=${eventId.slice(0, 8)} series=${seriesId.slice(0, 8)} ` +
      `chainEnd=${new Date(chainEndMs).toISOString()} feedEnd=${event.endDate || event.startDate || "<none>"})`,
    );
    return c.json({ ok: false, error: salesClosedMessage("ended") }, 409);
  }

  // One contract read serves the sold-out pre-check and the firstN tier count.
  // The pre-check fails OPEN on a transport error (the contract re-checks
  // supply at mint and the webhook auto-refund is the backstop); the tier
  // count stays undefined on failure, which computeGatePhase fail-safes to
  // holders-only — never a definite 0 that could hold a window open.
  const availability = await onChainRead;
  const onChain: Awaited<ReturnType<typeof getOnChainEventAt>> = availability.value;
  if (availability.error) {
    console.warn("[stripe/create-checkout] availability chain read failed (continuing):", availability.error);
  }

  // #424 — bind the id to THIS series before charging.
  //
  // `series.onChainEventId` comes from the creator's own client-signed feed, so
  // it is untrusted input. Left unchecked, a creator can point their series at
  // another organiser's on-chain event: an authorised sponsor may append slots
  // to any event, so every sale would mint out of the VICTIM's supply while the
  // payment lands in the attacker's account, and the buyer receives a genuine
  // ticket to the victim's event.
  //
  // Decision logic lives in `checkSeriesOnChainBinding` so it is testable
  // directly. Definitive verdicts fail CLOSED; an unavailable chain value fails
  // OPEN — the same trade the sponsor gate makes, and safe because the no-I/O
  // guard in `applyOnChainEventIds` has already run on this feed.
  // The id this server's own registration record holds for this series — the
  // #424 anchor, and the value carried to fulfilment below. Deliberately NOT
  // `series.onChainEventId`: the feed's copy is creator-cased and the binding
  // check only requires it to match case-INSENSITIVELY, so stamping the feed's
  // spelling would turn a mere case difference into a refused mint and a
  // refund on every sale of that series.
  const validatedOnChainEventId = lookupOnChainEventId(eventId, seriesId);

  {
    // THE ANCHOR: this server must have registered this series itself.
    //
    // The blob digest below is consistency enforcement, NOT the anti-theft
    // anchor: `swarmManifestRef` is creator-controlled, so an attacker can
    // point it at the VICTIM's public, content-addressed blob and the
    // recomputed digest matches the victim's event exactly. No forgery needed.
    // `verifyManifestV2` does not help — it verifies against the `issuer`
    // address embedded in the blob, which the blob itself supplies.
    //
    // `byEventSeries` is different in kind: written by `recordOnChainEventId`
    // at registration, before the feed merge, and every legitimate setter
    // funnels through `confirmSeriesOnChain`. Keyed on the REQUEST's eventId —
    // the same key registration wrote — so a feed mislabelling its own
    // `eventId` (#426) cannot slip past this the way it can past the
    // feed-keyed strip in `applyOnChainEventIds`. That is load-bearing.
    //
    // FAILS CLOSED, AND DOES NOT SELF-HEAL. `.data/onchain-events.json` is no
    // longer a pure cache: `walkChainRegistrations` rebuilds only
    // `byManifestRef`, never `byEventSeries` (the chain carries no feed keys),
    // and a registered series never re-enters the tier-3 fill because its feed
    // already carries an id. So losing that file stops ALL sales until it is
    // restored. It is on the must-survive list in CLAUDE.md for that reason.
    // One Swarm read per manifest ref EVER — the ref is content-addressed, so
    // the digest is memoised for the process lifetime. Steady state is a Map hit.
    const blobManifestDigest = series.swarmManifestRef
      ? await resolveManifestDigest(series.swarmManifestRef)
      : null;
    const binding = checkSeriesOnChainBinding({
      claimedOnChainEventId: series.onChainEventId,
      recordedOnChainEventId: validatedOnChainEventId,
      seriesManifestRef: series.manifestRef,
      blobManifestDigest,
      onChainManifestRef: onChain?.manifestRef,
    });
    if (!binding.ok) {
      console.error(
        `[stripe/create-checkout] BLOCKED — ${binding.reason}: ${binding.detail} ` +
        `(eventId=${eventId.slice(0, 8)} series=${seriesId.slice(0, 8)} ` +
        `claimed=${series.onChainEventId.slice(0, 10)}…) — refusing to charge (see #424)`,
      );
      return c.json(
        { ok: false, error: "Tickets for this event are not currently on sale. Please contact the organiser." },
        409,
      );
    }
  }

  // Nobody pays without a hold: two buyers of the last ticket would both be charged. One who came
  // without (their page never got its answer, or is an older page) is given one here, by the same rules.
  if (!reservationId) {
    const got = await holdTickets({
      eventId, seriesId, event, series, contract: mintTarget, onChainEventId: series.onChainEventId, pool: resale ? "resale" : "own", quantity, clientKey: clientKeyOf(rawClientKey), ip,
    });
    if (!got.ok) {
      const refused = checkoutHoldRefusal(got, quantity);
      return c.json(refused.body, refused.status);
    }
    const r = got.reservation;
    reservationId = r.id;
    if (!got.reused) made.holdId = r.id;
    heldAt = Date.parse(r.createdAt);
  }

  if (resale) {
    const plan = await planCheckout({
      wanted: validatedOnChainEventId && !seating ? wantedFor(event, series, validatedOnChainEventId, mintTarget) : null,
      quantity,
      heldBefore: heldBefore(eventId, seriesId, "resale", reservationId),
      heldBy: (at) => heldFor(eventId, seriesId, "resale", at),
      heldAt: isHeld(reservationId) && Date.now() < heldAt + RESERVATION_TTL_MS ? heldAt : null,
    }, liveCheckoutDeps);
    if (plan.kind === "unknown") {
      return c.json({ ok: false, error: "We couldn't check the last tickets just now. Please try again in a moment." }, 503);
    }
    if (plan.kind === "sold-out") {
      return c.json({ ok: false, error: plan.over ? "Resale has closed for these tickets. You haven't been charged." : "Sold out" }, 409);
    }
  } else if (onChain && Number(onChain.totalSupply) - Number(onChain.nextSlot) < quantity) {
    // Not what others hold: this buyer's hold was given with those counted, and a mint in flight would count twice.
    return c.json({ ok: false, error: "Sold out" }, 409);
  }
  const payingHold = seatedHold ?? (isHeld(reservationId) ? getReservation(reservationId) : null);
  if (!payingHold) return c.json({ ok: false, error: "Reservation expired" }, 410);
  if (!seatedHold && (payingHold.checkout?.sessions ?? 0) >= MAX_SESSIONS_PER_HOLD) {
    return c.json({ ok: false, error: "Choose your tickets again to continue.", code: "HOLD_AGAIN" }, 409);
  }

  // object-holdings gate on the CARD rail. The gate is a property of the buyer's
  // ACCOUNT (the verified wallet's on-chain holdings), NOT the payment method —
  // so a gated series is still payable by card, provided the authenticated
  // account passes the gate. We bind the resulting claim to `verifiedAddress`
  // (stamped into metadata.claimerAddress → the webhook claims to that wallet),
  // keeping "server uses the VERIFIED holder address only". Enforce BEFORE any
  // Stripe session is created so a gated-out buyer is never charged.
  if (series.gate) {
    const tierClaimed =
      gateNeedsClaimCount(series.gate) && onChain ? Number(onChain.nextSlot) : undefined;
    const phase = gatePhase(series.gate, { tierClaimed });
    if (phase === "closed") {
      return c.json({ ok: false, gated: true, error: "This ticket is not currently available." }, 403);
    }
    if (phase === "holders-only") {
      if (!verifiedAddress) {
        return c.json(
          { ok: false, gated: true, error: "This ticket is gated — sign in with the wallet that holds the required object, then pay by card." },
          401,
        );
      }
      const decision = await checkObjectGate(series.gate, verifiedAddress, { tierClaimed });
      if (!decision.ok) {
        return c.json({ ok: false, gated: true, error: decision.reason }, 403);
      }
    }
    // phase === "open": no holdings requirement — card/email buyer proceeds.
  }

  const stripeCurrency = series.payment.currency.toLowerCase(); // "usd", "gbp", "eur"

  // A "cover the fees" series carries the rates it was published with; charge
  // only rates we still accept, so the price it advertises is the price charged.
  if (series.payment.coverFees !== undefined && !acceptedCoverFeeRates(series.payment.coverFees)) {
    return c.json({ ok: false, error: "This ticket's booking fee is out of date - the organiser needs to republish the event" }, 409);
  }
  // A seated order is priced seat by seat from its hold (one Stripe line per band).
  const seatedLines = seatedHold
    ? seatedCheckoutLines(seatedHold.seatInfo!, series.payment, stripeCurrency, { series: series.name, event: event.title })
    : null;
  const { chargeAmount, orderFeeAmount, sessionAmount, subtotalAmount } = seatedLines
    ? {
        chargeAmount: 0,
        orderFeeAmount: seatedLines.amounts.orderFeeMinor,
        sessionAmount: seatedLines.amounts.totalMinor,
        subtotalAmount: seatedLines.amounts.subtotalMinor,
      }
    : computeCardFees(series.payment, priceFloat, quantity);

  // Find the organiser's connected account
  const organiserRecord = getStripeAccount(event.creatorAddress.toLowerCase());
  if (!organiserRecord?.onboardingComplete) {
    return c.json({ ok: false, error: "Event organiser has not completed Stripe onboarding" }, 400);
  }

  // Our fee, at the launch rate while this account is within three months of
  // its first paid sale (Organiser Terms §6, lib/stripe/launch-rate.ts). The
  // buyer's amounts above never depend on it. Decided here, once: the fee goes
  // into the integrity tag and the PaymentIntent below.
  const feeBp = platformFeeBpAt(firstSaleAtMs(organiserRecord.stripeAccountId), Date.now());
  const totalApplicationFee = platformFeeMinor(subtotalAmount, feeBp);
  if (totalApplicationFee < MIN_APPLICATION_FEE_MINOR) {
    return c.json({ ok: false, error: "This ticket's price is too low to sell by card" }, 400);
  }

  // Sponsor-readiness gate. The webhook mints via the sponsor wallet's
  // `batchClaimFor`, which reverts `NotAuthorised` if the sponsor isn't on the
  // contract allow-list, and — on the ledger — `MintCapExceeded` once the
  // sponsor's hourly cap is spent (#662). Either would charge the buyer then
  // auto-refund. Refuse the checkout up front instead. Fail-OPEN on an RPC
  // error (transient) since the webhook's auto-refund remains the backstop;
  // only a definitive answer blocks the sale.
  //
  // The cap read is UNCACHED (authorisation is cached): it moves with every
  // mint on every event, and the owner's stop lever, cap 0, has to bite on the
  // very next checkout.
  {
    let verdict: SponsorMintVerdict | "config-error" = { ok: true };
    try {
      verdict = await checkSponsorCanMint(mintTarget, quantity);
    } catch (err) {
      // Transient RPC failures fail OPEN — a flaky node must not stop sales,
      // and the webhook auto-refund is the backstop. A CONFIG error is the
      // opposite case: it will not heal, it applies to every buyer, and
      // continuing here charges all of them for tickets that can never mint.
      if (err instanceof EventContractConfigError) {
        console.error("[stripe/create-checkout] BLOCKED — event contract misconfigured:", err.message);
        verdict = "config-error";
      } else {
        console.warn("[stripe/create-checkout] sponsor readiness check errored (continuing):", err);
      }
    }
    const refusal = sponsorGateRefusal(verdict, quantity, Date.now());
    if (refusal) {
      console.error(
        `[stripe/create-checkout] BLOCKED — ${refusal.log} on ${contractKey(mintTarget)}; ` +
        `refusing to charge (eventId=${eventId.slice(0, 8)} series=${seriesId.slice(0, 8)})`,
      );
      if (refusal.retryAfterSeconds !== undefined) c.header("Retry-After", String(refusal.retryAfterSeconds));
      return c.json({ ok: false, error: refusal.error }, refusal.status);
    }
  }

  // Embed buyers return to the organiser page, site buyers to their site's event
  // route, platform buyers to the purchased page (#567, lib/stripe/checkout-urls.ts).
  const { successUrl: stripeSuccessUrl, cancelUrl: stripeCancelUrl } = checkoutRedirectUrls({
    eventId,
    siteId,
    returnUrl,
    cancelUrl,
    pageUrl,
    frontendUrl: () => validateReturnUrl(returnUrl) ?? getFrontendUrl(c),
  });

  const expiresAt = pageExpiresAt();

  try {
    const s = getStripe();
    const tStripe = performance.now();
    // Direct charge on the connected account: Stripe Checkout shows the
    // organiser's business name (set during Express onboarding) rather than
    // the platform name. The platform still collects application_fee_amount.
    const sessionMetadata: Record<string, string> = {
      eventId,
      seriesId,
      claimerEmail: claimerEmail || "",
      // Server-vouched: only set from a verified session, never from the body.
      // The webhook trusts this field because we wrote it.
      claimerAddress: verifiedAddress || "",
      quantity: String(quantity),
      // One ticket's price without the booking fee, for the sale record: the total
      // cannot give it back. Seats can differ in price, so a seated order carries none.
      ...(seatedLines ? {} : { unitPriceMinor: String(subtotalAmount / quantity) }),
      // The on-chain event this sale was VALIDATED against, carried to
      // fulfilment (#426).
      //
      // Fulfilment used to re-read `onChainEventId` from the event feed at
      // mint time, so everything the checks above establish held at CHARGE
      // time and not at mint: for a Phase B event the feed is the creator's
      // own client-signed SOC, and re-signing it between the two re-pointed
      // the mint. Carrying the decision forward is what makes the guarantee
      // end to end.
      //
      // Session metadata is a sound carrier because fulfilment only acts on
      // a session whose integrity tag (client_reference_id, below) verifies and
      // whose application fee is ours (#645, lib/stripe/checkout-provenance.ts).
      // That holds whatever the organiser can do in their own Stripe account.
      //
      // Empty string when this server has no record. `create-checkout`
      // refuses those sales outright, so it should be unreachable. Stripe may
      // drop an empty value, and fulfilment treats absent and "" alike (both
      // fall back to the record), as does the integrity tag.
      onChainEventId: validatedOnChainEventId ?? "",
      // The contract the checks above read, carried the same way (#563): if the
      // record's contract ever differs at mint time, fulfilment refunds rather
      // than mint into a contract nobody validated this sale against.
      onChainContract: contractKey(mintTarget),
      // Stored so the webhook can issue refunds through the connected account.
      connectedAccountId: organiserRecord.stripeAccountId,
      // Pre-uploaded encrypted-order ref (Swarm /bytes). Either:
      //  - client pre-uploaded during form typing and passed `orderRef`, or
      //  - we just uploaded it inline (above) in parallel with the other reads.
      // Either way, the webhook attaches this ref to every ticket in the batch,
      // so multi-ticket orders never end up with empty attendee data.
      ...(finalOrderRef ? { orderRef: finalOrderRef } : {}),
      // Slot reservation id, consumed by the webhook on successful claim.
      reservationId,
      // Site id — present when checkout comes from a deployed organiser site.
      // Webhook uses it to fetch the site theme for branded email + ticket PNG.
      ...(siteId ? { siteId } : {}),
      // The buyer's marketing choice, carried to the webhook - it is the
      // webhook, not this request, that knows the claim succeeded, and a record
      // for a sale that never completed is worthless. Mode, box, wording
      // version, surface and the hash of the wording matched above; absent
      // means no control was shown.
      ...marketingMetadata(marketing, organiserName, marketingHash),
      // Months after the event this order's answers are kept (#547), carried
      // fulfilment -> hold -> ledger. Under the integrity tag like every key here.
      ...(retainMonths !== undefined ? { retainMonths: String(retainMonths) } : {}),
      // Only a session carrying this is given a ticket from a seller, and it is never minted one (fulfilment.ts steps 0b
      // and 3e). Held in time, the ticket is this buyer's whatever happens to resale (lib/resale/winding.ts).
      ...(resale ? {
        resale: "1",
        resaleHeldAt: new Date(heldAt).toISOString(),
        resaleBy: new Date(expiresAt * 1000 + SEATED_HOLD_GRACE_MS).toISOString(),
      } : {}),
    };
    // #645: fulfilment acts on this metadata, and under a full Stripe Dashboard
    // the organiser can create sessions and edit metadata on their own account.
    // The tag commits to everything fulfilment acts on; it lives in
    // client_reference_id, which a session update cannot change, and the webhook
    // checks it together with our application fee (lib/stripe/checkout-provenance.ts).
    const clientReferenceId = signCheckoutTag({
      account: organiserRecord.stripeAccountId,
      currency: stripeCurrency,
      amountSubtotal: sessionAmount,
      amountTotal: sessionAmount,
      applicationFee: totalApplicationFee,
      metadata: sessionMetadata,
    });
    const createSession = () => s.checkout.sessions.create(
      {
        mode: "payment",
        allowed_payment_method_types: CHECKOUT_PAYMENT_METHOD_TYPES,
        expires_at: expiresAt,
        line_items: seatedLines ? seatedLines.lineItems : [
          {
            price_data: {
              currency: stripeCurrency,
              product_data: {
                name: `${series.name} — ${event.title}`,
                description: series.description || undefined,
              },
              unit_amount: chargeAmount,
            },
            quantity,
          },
          // "Cover the fees" is per order (Stripe's fixed fee is per payment),
          // so it cannot fold into the per-ticket amount.
          ...(orderFeeAmount > 0
            ? [{
                price_data: {
                  currency: stripeCurrency,
                  product_data: { name: "Booking fee" },
                  unit_amount: orderFeeAmount,
                },
                quantity: 1,
              }]
            : []),
        ],
        // The seller is refunded in cash for what this card pays: ask the cardholder's bank to
        // confirm it. The bank decides whether the buyer sees a step; not every wallet has one.
        ...(resale ? { payment_method_options: { card: { request_three_d_secure: "any" as const } } } : {}),
        payment_intent_data: {
          application_fee_amount: totalApplicationFee,
          // No transfer_data — direct charge settles on the connected account.
          // #644: lets a charge be matched to its event from Stripe's side alone
          // (an audit of a cancellation's refunds). Not trusted for anything:
          // the session metadata under the integrity tag is.
          metadata: { woco_event: eventId, woco_series: seriesId },
        },
        metadata: sessionMetadata,
        client_reference_id: clientReferenceId,
        success_url: stripeSuccessUrl,
        cancel_url: stripeCancelUrl,
        // Prefills the email field at checkout. Side effect: on a direct charge
        // the connected account may also send Stripe's own payment receipt to
        // this address, so the buyer can receive two emails — Stripe's receipt
        // plus our ticket email. Receipts are the ORGANISER's dashboard setting
        // (Settings → Business → Customer emails), not ours to suppress per
        // session, so this is documented for organisers rather than fixed here.
        // Removing customer_email would cost the prefill and not stop receipts.
        ...(claimerEmail ? { customer_email: claimerEmail } : {}),
      },
      { stripeAccount: organiserRecord.stripeAccountId },
    );
    // The hold lives as long as its session, one payable at a time (seated-checkout.ts).
    const opened = await openHeldSession(payingHold.id, organiserRecord.stripeAccountId, expiresAt, createSession);
    if (!opened.ok) return c.json(opened.body, opened.status);
    const session = opened.session;
    // Taken down while Stripe was making the page: nothing was bound for the take-down to close.
    const left = resale ? returnsHeld(event, series, series.onChainEventId, mintTarget) : 0;
    // Its page is never shown, and the next try closes it: the hold is kept.
    if (left === null) return c.json({ ok: false, error: "We couldn't check the last tickets just now. Please try again in a moment." }, 503);
    if (resale && left - heldBefore(eventId, seriesId, "resale", payingHold.id) < quantity) {
      await releasePayingHold(payingHold.id, expireCheckoutSession);
      return c.json({ ok: false, error: "Sold out" }, 409);
    }
    const stripeMs = performance.now() - tStripe;

    // Ticket receipts (woco-ops/spec-receipt-note-20261123.md 5.1): a signed-in buyer's
    // public values, kept for fulfilment under this session. Never in Stripe metadata (too
    // large), never able to fail the checkout. A guest sends none: fulfilment makes theirs.
    if (FEATURES.holdingReceiptsAllowed && verifiedAddress && rawHolding !== undefined) {
      const request = parseHoldingRequest(rawHolding, quantity);
      if (!request || !recordHoldingRequest({ sessionId: session.id, eventId, seriesId, account: verifiedAddress, request })) {
        console.warn(`[stripe/create-checkout] ${session.id}: receipt request not kept - this sale gets no receipt`);
      }
    }

    console.log(
      `[stripe/create-checkout] timings — swarm=${swarmMs.toFixed(0)}ms ` +
      `stripe-api=${stripeMs.toFixed(0)}ms ${span("total", t0)} ` +
      `(eventId=${eventId.slice(0, 8)} qty=${quantity})`,
    );

    return c.json({ ok: true, url: session.url });
  } catch (err) {
    console.error("[stripe] Failed to create checkout session:", err);
    // A fixed string: this catch also sees configuration and Stripe errors,
    // whose text is not the buyer's to read (#540).
    return c.json({ ok: false, error: "Failed to create checkout" }, 500);
  }
}

/**
 * The bound on `/checkout-status` (#567). Unauthenticated like create-checkout,
 * and every call past validation spends a Swarm event read and a Stripe API read
 * on the organiser's connected account, so it is sized the same way.
 */
const checkoutStatusLimiter = new SlidingWindowLimiter([
  { limit: 30, windowMs: 60_000 },
  { limit: 300, windowMs: 3_600_000 },
]);

/**
 * GET /api/stripe/checkout-status?eventId=&session_id=
 *
 * What a buyer returning from Stripe is shown (#567). The embed widget on an
 * organiser page and the platform purchased page both render from this, because
 * the pre-redirect sessionStorage stash does not cross origins. The answer is
 * deliberately narrow — see lib/stripe/checkout-status.ts.
 */
stripe.get("/checkout-status", async (c) => {
  const eventId = c.req.query("eventId") ?? "";
  const sessionId = c.req.query("session_id");
  if (!eventId || !isCheckoutSessionId(sessionId)) {
    return c.json({ ok: false, error: "eventId and a checkout session_id are required" }, 400);
  }

  // Peek-then-record after validation, as create-checkout does, so a malformed
  // request is refused without spending the caller's budget.
  const ip = clientIp(c);
  if (!checkoutStatusLimiter.peek(ip)) {
    c.header("Retry-After", "60");
    return c.json({ ok: false, error: "Too many requests from your connection. Wait a minute and try again." }, 429);
  }
  checkoutStatusLimiter.record(ip);

  // No site hint: getEvent already does directory-carrier discovery, so this
  // resolves the same event the checkout did. An optional `siteId` was removed
  // here as unreachable — no caller sends one, and nothing pinned it — rather
  // than leave a parameter that decides which account a session is read on.
  // Reintroduce it only alongside a caller and a test.
  const event = await getEvent(eventId).catch(() => null);
  const account = event ? getStripeAccount(event.creatorAddress.toLowerCase()) : null;
  if (!account) return c.json({ ok: false, error: "Not found" }, 404);

  let session;
  try {
    session = await getStripe().checkout.sessions.retrieve(sessionId, {}, { stripeAccount: account.stripeAccountId });
  } catch (err) {
    if ((err as { statusCode?: number }).statusCode === 404) {
      return c.json({ ok: false, error: "Not found" }, 404);
    }
    // The error class only: Stripe's message text is not for a public route.
    console.error("[stripe/checkout-status] session read failed:", (err as { type?: string }).type ?? "unknown");
    return c.json({ ok: false, error: "Could not check this payment right now" }, 502);
  }

  const view = checkoutStatusView(session, eventId, { cancelled: cancellationGate(eventId) === "cancelled" });
  if (!view) return c.json({ ok: false, error: "Not found" }, 404);
  return c.json({ ok: true, data: view });
});

// ---------------------------------------------------------------------------
// 3. Webhook — handle payment completion + onboarding updates
// ---------------------------------------------------------------------------

/**
 * POST /api/stripe/webhook
 *
 * Stripe sends events here. Once a signing secret is configured, every event
 * must carry a valid signature. Unsigned events are accepted only when no
 * secret is set, the server is not in production, AND its Stripe key is a
 * test-mode key (local dev and tests): a positive dev marker, not merely the
 * absence of a production one (#1000). An event whose livemode disagrees with
 * the key's mode is refused.
 */
stripe.post("/webhook", async (c) => {
  const rawBody = await c.req.text();
  const sig = c.req.header("stripe-signature");

  let event: import("stripe").Stripe.Event;

  try {
    const s = getStripe();
    // Two endpoints exist: "Connected accounts" (delivers checkout.session.completed
    // from direct-charge sessions + account.updated for onboarding) and "Your account"
    // (platform-level events; kept for any legacy destination-charge sessions still
    // in flight). Each has its own signing secret — try both before rejecting.
    const secrets = [
      process.env.STRIPE_WEBHOOK_SECRET_PLATFORM,
      process.env.STRIPE_WEBHOOK_SECRET,
    ].filter((s): s is string => !!s);

    if (secrets.length > 0) {
      // A configured secret decides on its own, whatever NODE_ENV says: the
      // unsigned branch below must not be one lost env var away from a server
      // that holds live webhook secrets.
      if (!sig) {
        console.error("[stripe-webhook] REJECTED: no Stripe-Signature header");
        return c.text("Webhook signature required", 400);
      }
      let verified: import("stripe").Stripe.Event | null = null;
      let lastErr: unknown = null;
      for (const secret of secrets) {
        try {
          // The SDK's default 5-minute tolerance. Stripe signs every delivery
          // attempt afresh, retries included, so a wider window only lengthens
          // how long a captured request stays replayable.
          verified = s.webhooks.constructEvent(rawBody, sig, secret);
          break;
        } catch (err) {
          lastErr = err;
        }
      }
      if (!verified) throw lastErr ?? new Error("No matching signing secret");
      event = verified;
    } else if (process.env.NODE_ENV === "production" || stripeKeyMode(process.env.STRIPE_SECRET_KEY) !== "test") {
      // SECURITY: Without signature verification, anyone who can reach this
      // endpoint can forge a checkout.session.completed event with arbitrary
      // metadata and claim free tickets. A live (or unrecognised) key never
      // takes an unsigned event, even if NODE_ENV was lost (#1000).
      console.error("[stripe-webhook] REJECTED: no webhook signing secret set, and this is not a test-mode dev server");
      return c.text("Webhook signature required", 400);
    } else {
      // Dev/test only — accept unsigned events
      console.warn("[stripe-webhook] Accepting unsigned webhook (dev mode, test key — set STRIPE_WEBHOOK_SECRET to enforce)");
      event = JSON.parse(rawBody) as import("stripe").Stripe.Event;
    }
  } catch (err) {
    // The message only: the SDK's error carries the whole request body, and
    // this endpoint is open to anyone, so logging the object writes whatever
    // they send (up to the 16 MiB API cap) into the journal on every refusal.
    console.error("[stripe-webhook] Signature verification failed:", err instanceof Error ? err.message : String(err));
    return c.text("Webhook signature verification failed", 400);
  }

  // Belt-and-braces (#1000): a test event cannot verify against live secrets,
  // but a test secret pasted into a live env would let one through. Only a key
  // whose mode is known is enforced: unknown must never refuse production.
  const keyMode = stripeKeyMode(process.env.STRIPE_SECRET_KEY);
  if (keyMode !== "unknown" && typeof event.livemode === "boolean" && event.livemode !== (keyMode === "live")) {
    console.error(
      `[stripe-webhook] REJECTED: ${event.livemode ? "live" : "test"}-mode event ${event.id} (${event.type}) for a ${keyMode}-mode key`,
    );
    return c.text("Webhook mode does not match this server", 400);
  }

  switch (event.type as string) {
    case "checkout.session.completed": {
      const session = event.data.object as import("stripe").Stripe.Checkout.Session;
      if (session.payment_status === "paid") {
        // Before anything that waits: from here its ticket is nobody else's, whatever this delivery comes to.
        markPaid(session.id);
        // #645: is this a session we created, unaltered? Decided BEFORE the
        // session is consumed, so a failure to ask Stripe leaves it retryable.
        // This endpoint delivers every session on every connected account, and
        // an organiser with their own Stripe Dashboard can create sessions and
        // edit metadata there (lib/stripe/checkout-provenance.ts).
        const verdict = await classifyPaidSession(session, event.account, liveProvenanceReads);
        noteProvenanceVerdict(session.id, verdict);
        if (verdict.kind === "unverifiable") {
          console.error(
            `[stripe-webhook] Session ${session.id}: provenance could not be checked (${verdict.reason}) — asking Stripe to retry`,
          );
          return c.text("Provenance check unavailable", 500);
        }
        if (verdict.kind === "foreign") {
          // The organiser's own sale, not ours: never fulfilled, never refunded.
          console.warn(
            `[stripe-webhook] Session ${session.id} on ${event.account ?? "no account"} was not created by WoCo (${verdict.reason}) — ignored`,
          );
          endPaid(session.id);
          break;
        }

        // Deduplicate before doing any work. Both the platform and connected-accounts
        // webhooks can deliver the same event; Stripe also retries on any non-2xx.
        // Consuming the session ID here (synchronously, before returning 200) ensures
        // we process each confirmed payment exactly once.
        //
        // Not while this process is stopping: a sale taken now would die with it. Left
        // unconsumed, so Stripe's next delivery reaches the process that replaces it.
        if (!takingSales()) {
          console.warn(`[stripe-webhook] Session ${session.id}: the server is stopping - asking Stripe to retry`);
          return c.text("Server is restarting", 503);
        }
        if (!sessionRegistryReadable()) {
          console.error(`[stripe-webhook] Session ${session.id}: cannot tell whether it was processed already - asking Stripe to retry`);
          return c.text("Session record unavailable", 503);
        }
        // Not taken while its record could not be written: it would be refunded. Stripe asks again for days.
        if (!testPaidOrderWrite()) {
          console.error(`[stripe-webhook] Session ${session.id}: the paid-order record cannot be written - asking Stripe to retry`);
          return c.text("Order record unavailable", 503);
        }
        if (!checkAndConsumeSession(session.id)) {
          console.log(`[stripe-webhook] Session ${session.id} already processed — skipping duplicate delivery`);
          break;
        }

        const paymentIntentId =
          typeof session.payment_intent === "string" ? session.payment_intent : session.payment_intent?.id;

        // #645 part C: the sale record, written the moment the session is ours
        // to act on, so a refund or dispute on it can find its tickets. Before
        // the tampered refund and before fulfilment, both of which record into
        // it. Fenced: the session is consumed now, so a throw here would turn
        // into a 500 whose redelivery the registry then skips.
        // Every sale of ours gets one, shop orders included, so a refund on it is
        // recognised as ours rather than retried as "our fee, no record". A
        // tampered session's metadata is exactly what failed its check, so it
        // records none.
        const md = verdict.kind === "ours" ? (session.metadata ?? {}) : {};
        // Parsed as fulfilment parses it; a tampered session's is unknown.
        const saleQuantity = verdict.kind === "ours" ? Math.max(1, Math.min(10, parseInt(md.quantity ?? "1", 10) || 1)) : 0;
        if (paymentIntentId && event.account) {
          try {
            recordSaleStub({
              sessionId: session.id,
              paymentIntentId,
              connectedAccountId: event.account,
              eventId: md.eventId,
              seriesId: md.seriesId,
              quantity: saleQuantity,
              amountTotal: session.amount_total ?? 0,
              unitPriceMinor: saleUnitPrice(md.unitPriceMinor, saleQuantity, session.amount_total ?? 0),
              currency: session.currency ?? "",
              // The payment time fulfilment stamps as `claimedAt` too.
              paidAt: new Date(event.created * 1000).toISOString(),
              ...(verdict.kind === "tampered" ? { tampered: true, autoRefunded: session.amount_total ?? 0 } : {}),
              // Every session of ours that reaches fulfilment below; it is unmarked at a real end.
              fulfilling: verdict.kind === "ours" && !(md.shopId && md.orderId),
            });
          } catch (err) {
            console.error(`[stripe-webhook] Session ${session.id}: sale record not written — refunds will not void its tickets:`, err);
          }
        }

        if (verdict.kind === "tampered") {
          // Ours, but altered after creation: the buyer paid for something we
          // will not issue. Refund through the account the event came from.
          console.error(
            `[stripe-webhook] Session ${session.id} on ${event.account} was ALTERED after creation (${verdict.reason}) — refunding, not fulfilling`,
          );
          if (paymentIntentId && event.account) {
            trackFulfilment(session.id, refundTamperedSession({
              sessionId: session.id,
              paymentIntentId,
              account: event.account,
              reason: verdict.reason,
              metadata: session.metadata ?? {},
            }));
          }
          endPaid(session.id);
          break;
        }

        // Shop orders and event tickets share this one webhook endpoint (and its
        // two signing secrets) but are distinct flows. A shop order already
        // exists as "pending" — the webhook only flips it to "paid". Branch on
        // metadata: shopId+orderId ⇒ shop; eventId+seriesId ⇒ event tickets.
        if (session.metadata?.shopId && session.metadata?.orderId) {
          void handleShopOrderPaid(session).catch((err) => {
            console.error("[stripe-webhook] Background shop-order update failed:", err);
          });
          break;
        }

        // Return 200 to Stripe immediately — Stripe best practice.
        // Stripe publishes no delivery timeout, and the buyer's redirect to
        // success_url waits on this 2xx (up to 10 s); the mint + email take longer.
        // The payment is already confirmed (payment_status === "paid") — the
        // mint is the result of that confirmation, not a prerequisite.
        // Fulfilment never rejects: every failure is a refund reason, a
        // degraded accessory, or a ledgered email failure (lib/stripe/fulfilment.ts).
        markPaid(session.id, true);
        const work = fulfilPaidSession(session, event.created, liveFulfilmentDeps, verdict.feeId)
          .then((outcome) => {
            settleFulfilment(outcome);
            if (outcome.kind === "processed" && (outcome.stoppedReason || outcome.email === "failed")) {
              console.warn(
                `[stripe-webhook] fulfilment ${session.id}: issued=${outcome.issued}/${outcome.quantity} ` +
                  `refund=${outcome.refund.kind} email=${outcome.email}` +
                  (outcome.stoppedReason ? ` — ${outcome.stoppedReason}` : ""),
              );
            }
          })
          .catch((err) => {
            // Cannot happen by contract; if it ever does, the log is the only trace.
            console.error("[stripe-webhook] fulfilPaidSession rejected — INVARIANT BROKEN:", err);
          })
          // It used its hold up, unless it ended before it came to that.
          .finally(() => endPaid(session.id));
        trackFulfilment(session.id, work);
      }
      break;
    }

    case "checkout.session.expired": {
      // A hold waits on its session: once Stripe says the session can never be
      // paid, its tickets go back on sale at once rather than at the hold's own time. The
      // authority is the session id the hold recorded when it was bound, never this
      // event's metadata, so no provenance read is needed; any other session (a shop
      // order, an organiser's own) changes nothing.
      const session = event.data.object as import("stripe").Stripe.Checkout.Session;
      if (releaseForExpiredSession(session.id)) {
        console.log(`[stripe-webhook] ${session.id} expired - its hold is released`);
      }
      // A signed-in buyer's receipt request for it: never payable now (spec-receipt-note 5.3).
      if (FEATURES.holdingReceiptsAllowed && dropExpiredHoldingRequest(session.id)) {
        console.log(`[stripe-webhook] ${session.id} expired - its receipt request is dropped`);
      }
      break;
    }

    case "charge.refunded":
    case "refund.updated":
    case "refund.failed":
    case "charge.dispute.created":
    case "charge.dispute.updated":
    case "charge.dispute.closed":
    case "charge.dispute.funds_withdrawn":
    case "charge.dispute.funds_reinstated": {
      // #645 part C: a refund we did not make (the organiser's own Dashboard, a
      // cancellation) voids the sale's tickets; a refund that FAILED or was
      // CANCELLED lifts that void again, and one that moves from requires_action
      // to succeeded lands it (`refund.updated` is the only event carrying those
      // two). A chargeback voids the same way and a won dispute lifts it; an
      // inquiry voids nothing. All are applied from Stripe's current state,
      // never from this event's body (lib/stripe/sale-refunds.ts). Only a direct
      // charge on a connected account can be one of our sales.
      if (!event.account || alreadyApplied(event.id)) break;
      const obj = event.data.object as { payment_intent?: string | { id: string } | null };
      const piId = typeof obj.payment_intent === "string" ? obj.payment_intent : obj.payment_intent?.id;
      if (!piId) break;
      const outcome = await reconcileChargeEvent(
        { paymentIntentId: piId, account: event.account, dispute: event.type.startsWith("charge.dispute.") },
        liveSaleRefundReads,
      );
      if (outcome.kind === "retry") {
        console.warn(`[stripe-webhook] ${event.type} ${event.id} for ${piId}: ${outcome.reason} — asking Stripe to retry`);
        return c.text("Refund could not be applied yet", 500);
      }
      noteApplied(event.id);
      // #644: anything moving on a cancelled event's sale (a refund that failed,
      // a dispute) sends it back to the cancellation's refund job at once,
      // rather than waiting for its daily re-check.
      if (outcome.kind === "applied") {
        const saleEventId = getSale(outcome.sessionId)?.eventId;
        if (saleEventId && reopenRefundRow(saleEventId, outcome.sessionId)) {
          void kickCancellationRefunds(liveCancellationRefundDeps).catch(() => undefined);
        }
      }
      if (outcome.kind === "applied") {
        const { change, dispute } = outcome;
        if (change.voided || change.unvoided || change.partialAlarm || dispute?.change.voided || dispute?.change.unvoided || dispute?.reading.needsResponse) {
          console.warn(
            `[stripe-webhook] ${event.type} on sale ${outcome.sessionId}: refunded ${outcome.refunded}/${outcome.charged}` +
              (change.voided ? (outcome.slots > 0 ? " — tickets VOIDED" : " — refunded in full (no tickets)") : "") +
              (change.unvoided ? " — refund failed, tickets valid again" : "") +
              (change.partialAlarm ? " — PARTIAL refund above our own, tickets left valid (alarm)" : "") +
              (dispute?.change.voided ? " — CHARGEBACK, tickets VOIDED" : "") +
              (dispute?.change.unvoided ? " — dispute won, tickets valid again" : "") +
              (dispute?.reading.needsResponse ? " — dispute needs a response in Stripe (alarm)" : ""),
          );
        }
      }
      break;
    }

    case "account.updated": {
      const account = event.data.object as import("stripe").Stripe.Account;
      const complete = !!(account.charges_enabled && account.payouts_enabled);
      updateOnboardingStatus(account.id, complete);
      // Stripe assigns default_currency during onboarding and can change it if
      // the organiser changes their payout bank account. Keeping the cache fresh
      // here is what stops #84's restriction going stale against reality.
      if (account.default_currency) setDefaultCurrency(account.id, account.default_currency);
      console.log(`[stripe-webhook] Account ${account.id} updated: charges=${account.charges_enabled}, payouts=${account.payouts_enabled}`);

      // Self-healing backfill for accounts created before manual payouts existed,
      // and for any account whose schedule drifted back to automatic. The webhook
      // payload already carries settings, so the check costs no API call and only
      // the correction does. Without this, an older organiser's funds are paid out
      // on Stripe's fast schedule and never held for their event.
      if (account.settings?.payouts?.schedule?.interval !== "manual") {
        console.warn(
          `[stripe-webhook] Account ${account.id} is NOT on a manual payout schedule — correcting`,
        );
        void ensureManualPayoutSchedule(account.id);
      }

      // Stripe can raise new requirements long after onboarding, and the
      // organiser's payouts stop the moment it does. They have no reason to
      // open a Stripe UI unprompted, so we chase them — deduplicated, and
      // recorded so a stuck account is visible rather than merely emailed.
      void handleRequirementNudge(account, getFrontendUrl(c)).catch((err) => {
        // Never fail the webhook for an email: Stripe would retry the whole
        // event, re-running the payout-schedule correction above.
        console.error("[stripe-webhook] Requirement nudge failed:", err);
      });
      break;
    }

    case "account.deleted": {
      const account = event.data.object as { id: string };
      const organiser = getOrganiserByStripeAccount(account.id);
      if (organiser) {
        deleteStripeAccount(organiser);
        console.log(`[stripe-webhook] Account ${account.id} deleted — removed record for ${organiser}`);
      }
      break;
    }

    default:
      // Ignore other event types
      break;
  }

  return c.json({ received: true });
});

/**
 * Decide whether this `account.updated` deserves an email, send it, and record
 * the outcome.
 *
 * The decision is deliberately somewhere else and pure (requirement-nudge.ts);
 * this only performs it. The state is written even when nothing is sent — that
 * record is what makes "who has been blocked, and for how long" answerable.
 */
async function handleRequirementNudge(
  account: import("stripe").Stripe.Account,
  frontendUrl: string,
): Promise<void> {
  const decision = decideRequirementNudge(account, getNudgeState(account.id), new Date());

  if (decision.send && account.email) {
    await sendRequirementNudge({
      to: account.email,
      due: decision.due,
      disabledReason: decision.disabledReason,
      payoutsUrl: `${frontendUrl}/#/creator/payouts`,
    });
    console.log(
      `[stripe-nudge] Emailed ${account.id} (${decision.reason}): ${decision.due.length} outstanding`,
    );
  } else if (decision.reason === "no-email") {
    // Unreachable by email and blocked by Stripe — the worst combination, and
    // the one case that needs a human.
    console.warn(
      `[stripe-nudge] Account ${account.id} has ${decision.due.length} outstanding requirements and NO email on file`,
    );
  }

  // Written last: a failed send must not record a nudge that never went out,
  // or the cooldown would suppress the retry.
  setNudgeState(account.id, decision.nextState);
}

/**
 * Mark a shop order paid after a confirmed Checkout Session.
 *
 * Unlike event tickets (minted on payment), a shop order already exists as
 * "pending" — this only transitions it to "paid" and attaches the Stripe
 * session as proof. Idempotent: a late or duplicate webhook that finds the
 * order already past "pending" is a no-op (the session registry already
 * dedupes per session id; this guards a cancelled order from being revived).
 */
async function handleShopOrderPaid(
  session: import("stripe").Stripe.Checkout.Session,
): Promise<void> {
  const { shopId, orderId } = session.metadata ?? {};
  if (!shopId || !orderId) {
    console.error("[stripe-webhook] Shop order missing shopId/orderId in metadata");
    return;
  }

  const order = await getShopOrder(shopId, orderId);
  if (!order) {
    console.error(`[stripe-webhook] Shop order not found: shop=${shopId.slice(0, 8)} order=${orderId.slice(0, 8)}`);
    return;
  }
  if (order.status !== "pending") {
    console.log(`[stripe-webhook] Shop order ${orderId.slice(0, 8)} already ${order.status} — skipping`);
    return;
  }

  const buyerEmail = session.customer_details?.email ?? undefined;
  const updated = await updateShopOrder(shopId, orderId, {
    status: "paid",
    payment: { rail: "card", stripeSessionId: session.id },
    // Privacy: store the buyer's email as an HMAC hash, same as ticket claims.
    ...(buyerEmail && !order.buyerRef ? { buyerRef: hashEmail(buyerEmail) } : {}),
  });
  console.log(
    `[stripe-webhook] Shop order ${updated ? "paid" : "update-failed"}: ` +
    `shop=${shopId.slice(0, 8)} order=${orderId.slice(0, 8)} total=${order.total} ${order.currency}`,
  );

  // Shop takings need their own release rule. Merchants share ONE connected-account
  // balance with their ticketing, and the manual schedule that holds ticket money
  // until an event freezes shop money too — which would be wrong, since shop goods
  // are delivered immediately and have no event to wait for. Without an entry here
  // a merchant's shop revenue would never be released at all.
  const shopAccountId = session.metadata?.connectedAccountId;
  if (shopAccountId && session.amount_total && session.currency) {
    const recordedAt = new Date().toISOString();
    // The accounts map is keyed by Stripe account id and can miss — a merchant
    // whose record was rebuilt, or an account connected outside the normal
    // onboarding path. The event path already falls back to the event's creator;
    // the shop path had no fallback and recorded "". The entry still RELEASED
    // correctly (the sweep is keyed by Stripe account, not by us), but it was
    // invisible in GET /api/stripe/payouts, which is keyed by organiser — so the
    // merchant could not see their own money.
    // Strictly best-effort: this is a reporting nicety, and a Swarm read that
    // throws here must never stop the entry being recorded. An unrecorded sale
    // is money in a frozen balance with nothing scheduled to release it.
    let shopOwner: string | undefined;
    try {
      shopOwner = (await getShop(shopId))?.ownerAddress?.toLowerCase();
    } catch (err) {
      console.warn("[stripe-webhook] Could not read shop owner for payout attribution:", err);
    }

    try {
      recordHeldPayout({
        sessionId: session.id,
        stripeAccountId: shopAccountId,
        organiserAddress: getOrganiserByStripeAccount(shopAccountId) ?? shopOwner ?? "",
        kind: "shop",
        shopId,
        orderId,
        currency: session.currency,
        grossAmount: session.amount_total,
        paymentIntentId:
          typeof session.payment_intent === "string"
            ? session.payment_intent
            : session.payment_intent?.id,
        recordedAt,
        releaseAfter: shopReleaseAfter(recordedAt),
      });
    } catch (err) {
      console.error("[stripe-webhook] FAILED to record shop payout ledger entry:", err);
    }
  }

  if (buyerEmail && updated) {
    void (async () => {
      try {
        const shop = await getShop(shopId);
        if (!shop) return;
        await sendShopOrderEmail({ to: buyerEmail, shopName: shop.name, order: updated });
        console.log(`[stripe-webhook] Shop receipt sent: order=${orderId.slice(0, 8)} to=${buyerEmail.slice(0, 8)}…`);
      } catch (err) {
        console.error("[stripe-webhook] Shop receipt email failed (non-fatal):", err);
      }
    })();
  }
}

export { stripe as stripeRoutes };
