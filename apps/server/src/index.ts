import "dotenv/config";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { serve } from "@hono/node-server";
import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { FEATURES, FEED_FAMILY_STORES } from "@woco/shared";
import type { AppEnv } from "./types.js";
import { buildInfo } from "./config/build-info.js";
import { requireAuthEvenIfBlocked } from "./middleware/auth.js";
import { apiNoStoreByDefault, securityHeaders, FRAME_CSP, SEATMAP_FRAME_CSP } from "./lib/http/security-headers.js";
import { CORS_ALLOW_HEADERS, CORS_ALLOW_METHODS, CORS_EXPOSE_HEADERS, corsOrigin } from "./lib/http/cors.js";
import { buildFramePage } from "./lib/embed/frame-page.js";
import { buildSeatmapPage } from "./lib/embed/seatmap-page.js";
import { revokeSession, revokeAllSessions, revocationHealth, RevocationStoreUnavailableError } from "./lib/auth/revocation.js";
import { deviceGrantHealth } from "./lib/auth/device-grants.js";
import { kernelDeployedLoadFailed } from "./lib/auth/kernel-deployed.js";
import { events } from "./routes/events.js";
import { claims } from "./routes/claims.js";
import { orders } from "./routes/orders.js";
import { replaceTicketRoutes } from "./routes/replace-ticket.js";
import { buyerContactsHealth, repairBuyerContacts } from "./lib/ticket-hold/contact-live.js";
import { resumeTicketMoves } from "./lib/ticket-move/live.js";
import { ticketMovesHealth } from "./lib/ticket-move/store.js";
import { gateBindingsHealth } from "./lib/gate/store.js";
import { resaleRoutes } from "./routes/resale.js";
import { sweepResaleListings } from "./lib/resale/live.js";
import { listingsHealth } from "./lib/resale/settle-listings.js";
import { resalesHealth } from "./lib/resale/resales.js";
import { resaleStopsHealth } from "./lib/resale/stops.js";
import { resumeResales } from "./lib/resale/worker-live.js";
import { undeliveredRoutes, undeliveredSummaryRoutes } from "./routes/undelivered.js";
import { startUndeliveredNotices } from "./lib/ticket-hold/organiser-notice-live.js";
import { admin } from "./routes/admin.js";
import { ops } from "./routes/ops.js";
import { siteRoute } from "./routes/site.js";
import { profiles } from "./routes/profiles.js";
import { privacyNotice } from "./routes/privacy-notice.js";
import { recovery } from "./routes/recovery.js";
import { deviceGrantRoutes } from "./routes/device-grants.js";
import { safeRefreshRoutes } from "./routes/safe-refresh.js";
import { assertSafeSponsorConfig, createSafeSponsorPolicy, safeOpRoutes } from "./routes/safe-op.js";
import { safeAccountsLoadFailed } from "./lib/auth/safe-accounts.js";
import { accountHealthSections } from "./lib/health/account-sections.js";
import { reportsRoutes } from "./routes/reports.js";
import { verdictRoute } from "./routes/verdict.js";
import { contentReportsHealth, sweepClosedReports } from "./lib/report/store.js";
import { leaveItsMark } from "./lib/report/opened.js";
import { ncaRecordsHealth, sweepNcaRecords } from "./lib/report/nca-record.js";
import { deskConfig, deskHealth, deskKeys } from "./lib/desk/access.js";
import { deskApp } from "./lib/desk/app.js";
import { deskTrailHealth, tellOfChanges } from "./lib/desk/trail.js";
import { eventRefusal } from "./lib/takedown/gate.js";
import { takedownsHealth } from "./lib/takedown/store.js";
import { gatewayDenyHealth } from "./lib/takedown/gateway-deny.js";
import { startTakedowns } from "./lib/takedown/actions-live.js";
import { retryUnsentReports } from "./lib/report/notify.js";
import { AccountChainProbe, RETRY_AFTER_MS as ACCOUNT_CHAIN_RETRY_AFTER_MS } from "./lib/health/account-chain.js";
import { getChainRpcUrl } from "./lib/chain/event-contract.js";
import { ACCOUNT_CHAIN_ID, ACCOUNT_STACK } from "@woco/shared/account/stack";
import { SAFE_PAYMASTER_ADDRESS, SAFE_PAYMASTER_CODE_HASH } from "@woco/shared/safe/sponsorship";
import { KEY_RING_ANCHOR_ADDRESS, KEY_RING_RUNTIME_HASH } from "@woco/shared/keyring/anchor";
import { keyring } from "./routes/keyring.js";
import { keyRingHealth } from "./lib/keyring/current-ring.js";
import { upgradeIntent } from "./routes/upgrade-intent.js";
import { zerodevPolicy, zerodevPolicyHealth } from "./routes/zerodev-policy.js";
import { pairing } from "./routes/pairing.js";
import { broadcast } from "./routes/broadcast.js";
import { broadcastJobs } from "./routes/broadcast-jobs.js";
import { domains } from "./routes/domains.js";
import { stripeRoutes } from "./routes/stripe.js";
import { sitesRouter } from "./routes/sites.js";
import { oldWebsiteRoutes, oldWebsitesHealth } from "./routes/old-website.js";
import { sentSiteRoutes } from "./routes/sent-sites.js";
import { sentSitesHealth, sweepSent } from "./lib/sent-site/store.js";
import { helpRoutes } from "./routes/help.js";
import { helpRequestsHealth, retryHelpRequests } from "./lib/help/outbox.js";
import { shopsRouter } from "./routes/shops.js";
import { objectsRouter } from "./routes/objects.js";
import { issuerRouter } from "./routes/issuer.js";
import { reservations } from "./routes/reservations.js";
import { checkin, checkinOrganiser } from "./routes/checkin.js";
import { ticketPage } from "./routes/ticket-page.js";
import { unsubscribe } from "./routes/unsubscribe.js";
import { resendWebhook } from "./routes/resend-webhook.js";
import { sesWebhook } from "./routes/ses-webhook.js";
import { marketing } from "./routes/marketing.js";
import { ethernaRoutes } from "./routes/etherna.js";
import { ethernaFetchBaseNotice } from "./lib/etherna/gateway.js";
import { ethernaReadsHealth } from "./lib/swarm/soc-read.js";
import { ethernaFailoverHealth, startRelayLedgerSweep } from "./lib/etherna/failover.js";
import { flushStoredAddresses, startStoredAddresses, storedAddressesHealth } from "./lib/swarm/stored-addresses.js";
import { startLevel1Canary } from "./lib/etherna/level1-canary.js";
import { subEnsRoutes } from "./routes/sub-ens.js";
import { ensGatewayRoutes, ensGatewayStatus } from "./routes/ens-gateway.js";
import { subEnsApexHealth } from "./lib/chain/sub-ens-apex.js";
import { sponsorKeysConflict } from "./lib/chain/sub-ens-contract.js";
import { profileNamesHealth } from "./lib/profile/name-ledger.js";
import { attendeeGate } from "./routes/attendee-gate.js";
import { socialRoutes } from "./routes/social.js";
import { campaignRoutes } from "./routes/campaign.js";
import { agentRouter } from "./routes/agent.js";
import { swarmRoutes } from "./routes/swarm.js";
import { seatingRoutes } from "./routes/seating.js";
import { socRelayHealth } from "./lib/swarm/soc-relay-limits.js";
import { firstWriteRetryHealth } from "./lib/swarm/first-write-retry.js";
import { apiBodyLimit } from "./lib/http/body-limit.js";
import { agentCard, agentOpenApi, agentBaseUrl } from "./agent/discovery.js";
import { startDomainPoller } from "./lib/domains/poller.js";
import { startDomainLiveNotices } from "./lib/domains/live-notice-live.js";
import { onchainRegistryHealth } from "./lib/event/onchain-registry.js";
import { issuerBindingHealth } from "./lib/issuer/binding.js";
import { directoryHealth, startSnapshotMaintenance } from "./lib/event/directory-snapshot.js";
import { listingStateHealth } from "./lib/event/listing-state.js";
import { startPayoutReleaseJob, payoutSweepHealth, payoutSweepRunning, takedownMoneyDue } from "./lib/stripe/payout-release.js";
import { firstSalesHealth } from "./lib/stripe/first-sales.js";
import { startPendingRefundRetryJob, pendingRefundsHealth } from "./lib/stripe/pending-refunds.js";
import { stopTakingSales, waitForFulfilments } from "./lib/stripe/in-flight.js";
import { sessionRegistryHealth } from "./lib/stripe/session-registry.js";
import { liveUnfinishedSalesHealth } from "./lib/stripe/unfinished-sales-live.js";
import { checkoutProvenanceHealth } from "./lib/stripe/checkout-provenance.js";
import { siteRuntimeReleases, SITE_RUNTIME_REFRESH_MS } from "./lib/site/runtime-release.js";
import { refreshSiteEventsLists } from "./lib/site/site-events-list.js";
import { refreshEventDetails } from "./lib/event/event-details.js";
import { missingWebhookSecrets, stripeKeyMode } from "./lib/stripe/key-mode.js";
import { ticketSalesHealth } from "./lib/stripe/ticket-sales.js";
import { reservationsHealth, tidyPages } from "./lib/event/reservation-store.js";
import { expireCheckoutSession } from "./lib/stripe/checkout-session-expire.js";
import { saleSupplyHealth } from "./lib/chain/sale-supply.js";
import { seatAssignMismatches } from "./lib/chain/mint-resolve.js";
import { paidOrdersHealth, startPaidOrders } from "./lib/stripe/paid-orders-live.js";
import { sponsorAccountHealth } from "./lib/chain/sponsor-account.js";
import { mintProofHealth } from "./lib/chain/mint-proof.js";
import { checkMintProofNode } from "./lib/chain/event-contract-ledger.js";

function seatHoldsHealth() {
  const r = reservationsHealth();
  const seatMismatches = seatAssignMismatches();
  return { ...r, seatMismatches, ok: r.ok && seatMismatches === 0 };
}
import { onStripeVerified } from "./lib/stripe/accounts.js";
import { cancellationsStoreHealth } from "./lib/event/cancellations.js";
import { cancellationJobHealth, startCancellationRefundJob } from "./lib/stripe/cancellation-refunds.js";
import { liveCancellationRefundDeps } from "./lib/stripe/cancellation-refunds-live.js";
import { eventCancel } from "./routes/event-cancel.js";
import { ledger2RelayRoutes } from "./routes/ledger2-relay.js";
import { seatMovedRoutes } from "./routes/seat-moved.js";
import { ledger2RelayHealth } from "./lib/health/ledger2-relay-health.js";
import { relayKeyConflict } from "./lib/chain/ledger2-relay-chain.js";
import { startFinishingOrders } from "./lib/ledger3-mint/finish-live.js";
import { mintSeedSecretProblem, mintSeedsHealth } from "./lib/ledger3-mint/keys.js";
import { saleRefundEventsHealth } from "./lib/stripe/sale-refunds.js";
import { alarmGate } from "./lib/health/alarm-gate.js";
import { feedSignerRecordHealth } from "./lib/event/feed-signer-record.js";
import { nameTargetsHealth } from "./lib/sub-ens/name-targets.js";
import { scannerHealth, startScannerProbe } from "./lib/scanner/health.js";
import { signInWindowHealth, startSignInWindowProbe } from "./lib/health/sign-in-window.js";
import { createAlarmLog } from "./lib/health/alarm-log.js";
import { liveRefundGateway } from "./lib/stripe/pending-refunds-live.js";
import { startEvidencePublisher, evidencePublisherHealth } from "./lib/social/publisher.js";
import { startCampaignIssuer, campaignIssuerHealth } from "./lib/campaign/issuer.js";
import { referralJournalHealth } from "./lib/campaign/earnings-journal.js";
import { confirmArmedReferral } from "./lib/campaign/referral-arm.js";
import {
  startHealthProbes,
  paymasterHealth,
  postageHealth,
  beeChequebookHealth,
  subEnsParentHealth,
  subEnsMintingHealth,
  ticketMintingHealth,
} from "./lib/health/probes.js";
import { persistHealth } from "./lib/marketing/persist.js";
import { activeEmailProvider, checkEmailProviderConfig } from "./lib/email/send.js";
import { checkMarketingSenderConfig, marketingSenderHealth } from "./lib/email/client.js";
import { failureHealth, bounceLedgerHealth } from "./lib/email/failure-ledger.js";
import { reconcileOnBoot, recordShutdown } from "./lib/email/broadcast-jobs.js";
import { flushPacing } from "./lib/sender-pacing/index.js";
import { senderPacingHealth } from "./lib/email/broadcast-pacing.js";
import {
  drainWorkerHealth,
  settleReservation,
  startDrainWorker,
  stopDrainWorker,
} from "./lib/email/drain-worker.js";
import { logSponsorReadiness } from "./lib/chain/sponsor-wallet.js";
import { assertEventContractConfig, getActiveChainId } from "./lib/chain/event-contract.js";
import { assertAccountChainConfig } from "./lib/chain/account-chain.js";
import { customDomainProxy } from "./middleware/custom-domain.js";
import { attendeeBatchHealth } from "./lib/attendee-batch/health.js";
import { refreshAttendeeBatch } from "./lib/attendee-batch/admin.js";
import { heldOrdersHealth, sweepExpired as sweepHeldOrders } from "./lib/attendee-batch/held-orders.js";
import { consentStoreHealth, sweepExpiredConsents } from "./lib/marketing/consent-store.js";
import { droppedOptInsHealth } from "./lib/marketing/consent-capture.js";
import { suppressionStoreHealth } from "./lib/marketing/suppression-store.js";
import { sweepExpiredRosters, rosterRetentionHealth } from "./lib/checkin/roster-retention.js";
import { doorEntriesHealth } from "./lib/checkin/door-entries.js";
import { doorSeatsHealth } from "./lib/checkin/pack-series.js";
import { seatStateGateHealth } from "./lib/seating/seat-state-gate.js";
import { ticketHoldsHealth } from "./lib/ticket-hold/store.js";
import { holdingReceiptsHealth, sweepHoldings } from "./lib/holding/store.js";
import { retryUnstoredHoldings } from "./lib/holding/keep.js";
import { runHoldingDueSweep } from "./lib/holding/due.js";
import { holdingsRoutes } from "./routes/holdings.js";
import { isOrderErased } from "./lib/attendee-batch/ledger.js";
import { orderRetentionHealth, runOrderRetention } from "./lib/attendee-batch/retention.js";
import { getAttendeeStamper, retryPaidHeldOrders } from "./lib/attendee-batch/writer.js";
import { tickOrderGateway } from "./lib/attendee-batch/order-gateway.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

// Node 26 kills the process on unhandledRejection by default. A single
// fire-and-forget Swarm/Bee call without a catch can take down the whole
// server, cutting every in-flight HTTP response mid-chunk
// (ERR_INCOMPLETE_CHUNKED_ENCODING in the browser). Log loudly and stay up.
process.on("unhandledRejection", (reason) => {
  console.error("[unhandledRejection]", reason);
});
process.on("uncaughtException", (err) => {
  console.error("[uncaughtException]", err);
});

// ---------------------------------------------------------------------------
// Startup safety checks
// ---------------------------------------------------------------------------
// ALLOWED_HOSTS is the primary replay-protection guard for session delegations
// (SESSION_DOMAIN has no chainId — host binding is what prevents cross-origin
// delegation reuse). Refuse to boot in production without it.
if (process.env.NODE_ENV === "production" && !process.env.ALLOWED_HOSTS) {
  console.error(
    "\n[startup] FATAL: ALLOWED_HOSTS is not set in production.\n" +
    "  Set ALLOWED_HOSTS=host1,host2 (e.g. gateway.woco-net.com,woco.eth.limo)\n" +
    "  This is required for session delegation replay protection.\n",
  );
  process.exit(1);
}
if (!process.env.ALLOWED_HOSTS) {
  console.warn(
    "[startup] ALLOWED_HOSTS not set — using dev default (localhost:5173,localhost:3001)",
  );
}
{
  // Not fatal: pointing the server's own Etherna calls elsewhere is legitimate.
  // Said at boot because routing will NOT follow it (#657).
  const notice = ethernaFetchBaseNotice();
  if (notice) console.warn(`[startup] ${notice}`);
  // Not fatal - a server can run without Etherna - but loud: /api/health
  // `ethernaReads` is red for as long as this holds.
  const reads = ethernaReadsHealth();
  if (!reads.ok) {
    console.error(
      `[startup] Families ${JSON.stringify(reads.families)} are stamped on Etherna, but ETHERNA_ENABLED/ETHERNA_API_KEY ` +
      `are not set: every read of them will be "unavailable", never an answer.`,
    );
  }
}

// A configured proxy with no UPLOAD_SECRET cannot whitelist anything, and an
// unwhitelisted chunk is not an error to a client — it reads as ABSENT, because
// the proxy tags its refusal and the client trusts that tag (#329). So this
// misconfiguration does not surface as failures; it surfaces as a platform whose
// newly written data appears not to exist. Refuse to boot instead.
if (process.env.PROXY_URL && !process.env.UPLOAD_SECRET) {
  console.error(
    "\n[startup] FATAL: PROXY_URL is set but UPLOAD_SECRET is not.\n" +
    "  Without it the gateway whitelist call is impossible, and every chunk written\n" +
    "  from here would read as ABSENT to clients rather than as an error.\n",
  );
  process.exit(1);
}

// EMAIL_HASH_SECRET is the HMAC key for hashing claimer emails before they
// land on publicly-readable Swarm feeds. Without it, hashes are unsalted
// SHA-256 and trivially reversible via rainbow tables. Refuse to boot without
// it in ANY environment — the dev fallback was removed in Round 3 (2026-04-09).
if (!process.env.EMAIL_HASH_SECRET) {
  console.error(
    "\n[startup] FATAL: EMAIL_HASH_SECRET is not set.\n" +
    "  Generate one with:\n" +
    "    node -e \"console.log(require('crypto').randomBytes(32).toString('hex'))\"\n" +
    "  and add to apps/server/.env as EMAIL_HASH_SECRET=<hex>\n" +
    "  Required for privacy-safe email hashing on public Swarm feeds.\n",
  );
  process.exit(1);
}

// PAYMENT_QUOTE_SECRET is the HMAC key that commits the server to an exact
// wei amount for every crypto claim. Without it, /api/payment/quote can't
// sign and all crypto claims fail at verify time. Refuse to boot in
// production — dev can iterate without crypto pay enabled.
if (process.env.NODE_ENV === "production" && !process.env.PAYMENT_QUOTE_SECRET) {
  console.error(
    "\n[startup] FATAL: PAYMENT_QUOTE_SECRET is not set in production.\n" +
    "  Generate one with:\n" +
    "    node -e \"console.log(require('crypto').randomBytes(32).toString('hex'))\"\n" +
    "  and add to apps/server/.env as PAYMENT_QUOTE_SECRET=<hex>\n" +
    "  Required to sign payment quotes — crypto claims fail without it.\n",
  );
  process.exit(1);
}

// Stripe webhook secrets — production rejects unsigned webhooks (route policy)
// to prevent forged free-ticket claims. If the keys aren't set, every real
// webhook fails signature verification and paid buyers receive no ticket.
// Two distinct secrets: one for the platform endpoint (account.updated etc.)
// and one for the connect-account endpoint (checkout.session.completed).
// Only enforced when Stripe is actually configured — deployments that don't
// take card payments can omit STRIPE_SECRET_KEY entirely. Owed in production OR
// with a live key, so losing NODE_ENV cannot let a live server boot without them (#1000).
{
  const missing = missingWebhookSecrets(process.env);
  if (process.env.STRIPE_SECRET_KEY && stripeKeyMode(process.env.STRIPE_SECRET_KEY) === "unknown") {
    console.warn("[startup] STRIPE_SECRET_KEY is neither a live nor a test sk_/rk_ key: the webhook's mode check is off");
  }
  if (missing.length > 0) {
    console.error(
      `\n[startup] FATAL: Stripe webhook secret(s) missing for a live or production server: ${missing.join(", ")}.\n` +
      "  Without these, Stripe webhook signature verification fails and paid\n" +
      "  buyers receive no ticket. Pull both from the Stripe dashboard:\n" +
      "    - STRIPE_WEBHOOK_SECRET           → 'Connected and v2 accounts' endpoint\n" +
      "    - STRIPE_WEBHOOK_SECRET_PLATFORM  → 'Your account' endpoint\n" +
      "  and add to apps/server/.env.\n",
    );
    process.exit(1);
  }
}

// Two sponsor keys, one job each (Fable sponsor-key consult §4): the events key
// pays for tickets and events, the names key for sub-ENS. The split is what
// lets one be lost, rotated or drained without the other, and gives each its
// own nonce queue. The same key under both names defeats it silently.
{
  const conflict = sponsorKeysConflict();
  if (conflict) {
    console.error(`\n[startup] FATAL: ${conflict}.\n  Generate a separate key for each on the server host.\n`);
    process.exit(1);
  }
}

// The ledger2 relay key holds no role and only pays gas; sharing it with any other
// platform key would let a drained or leaked relay take that key's job down with it.
{
  const conflict = relayKeyConflict();
  if (conflict) {
    console.error(`\n[startup] FATAL: ${conflict}.\n  Generate a separate key for the ledger2 relay.\n`);
    process.exit(1);
  }
}

// Half of what makes a ticket's one-off key again (`lib/ledger3-mint/keys.ts`): a secret of its own, so
// that losing or rotating any other never touches a paid order, nor the other way round.
{
  const problem = mintSeedSecretProblem();
  if (problem) {
    console.error(`\n[startup] FATAL: ${problem}.\n  Generate one of its own on the server host.\n`);
    process.exit(1);
  }
}

const app = new Hono<AppEnv>();

// Custom domain proxy — must run before API routes so organiser domains short-circuit
app.use("*", customDomainProxy);

// CORS - allow frontend dev server
app.use(
  "*",
  cors({
    origin: corsOrigin,
    allowMethods: CORS_ALLOW_METHODS,
    allowHeaders: CORS_ALLOW_HEADERS,
    exposeHeaders: CORS_EXPOSE_HEADERS,
  }),
);
// Backstop on request-body size for every API route (#176). Per-route caps
// remain the precise answer; this stops an unbounded body from reaching a
// handler that has none. See API_MAX_BODY_BYTES for the sizing.
app.use("/api/*", apiBodyLimit());

// nosniff + referrer hygiene — scoped, NOT "*": customDomainProxy streams
// organiser-site assets through this origin, where nosniff would turn a
// mistyped content-type into a dead asset. See lib/http/security-headers.ts.
app.use("/api/*", securityHeaders());
app.use("/api/*", apiNoStoreByDefault());
app.use("/embed/*", securityHeaders());
// Ticket pages carry a working ticket in their URL, so they must never hand it
// to another site in a Referer header. Every /t response is our own HTML, PNG or
// JSON with an explicit content-type, so nosniff is safe here too.
app.use("/t/*", securityHeaders());

// Health check. Includes payout-sweep liveness (no amounts — this endpoint is
// public): if `payoutSweep.stale` is ever true, organiser money has stopped moving
// and funds are drifting toward Stripe's hold ceiling. See docs/PAYOUTS.md.
//
// `compliancePersistence` covers every `.data` store since #130, not just the
// marketing ones (the JSON key keeps its name so anything watching the health
// shape does not break). If one stops persisting,
// every write after that point exists only in memory and is lost on the next
// restart — for the suppression list that means mailing people who unsubscribed.
// Store names only, no subject data: this endpoint is public.
// `email` reports the live ESP and any send we abandoned. An unresolved
// TRANSACTIONAL failure means somebody paid and has no ticket, so it is an
// alarm, not a statistic. Counts and store names only — this endpoint is public.
function healthReport() {
  return {
    ok: true,
    // Which commit is answering (#125). Before this, "is production running what
    // I think?" could only be inferred — from a log line, a container creation
    // time, or by curling a behaviour and reasoning backwards. It is also the
    // prerequisite for any real rollback story: you cannot roll back to a
    // known-good commit without being able to say which one is live.
    // `clean: false` beside a real SHA means the deploying tree carried
    // uncommitted changes, so the commit names roughly what shipped rather than
    // exactly what shipped — a distinction worth publishing, because a
    // half-truth on an endpoint an operator acts on is worse than no claim.
    build: buildInfo(),
    // Which accounts this build runs (Phase 5): a compile-time selector, never env, so the
    // build above decides it. The chain is derived from it.
    accountStack: ACCOUNT_STACK,
    accountChainId: ACCOUNT_CHAIN_ID,
    payoutSweep: payoutSweepHealth(),
    // The launch-rate clock (Organiser Terms §6): each account's first paid sale,
    // read from our Stripe fees. Red = no scan for a day, no full rebuild for 8
    // days, or a ledgered sale the scan has not found (`uncovered`). Every one of
    // these errs towards the launch rate: income lost, never an organiser
    // overcharged. Flags and times only: no count of selling organisers.
    launchRate: firstSalesHealth(payoutSweepRunning()),
    // Auto-refunds that could not be created (#367). `pending` or `abandoned`
    // non-zero is an alarm: a buyer paid, got no ticket, and has no money back
    // yet — and until it lands the organiser is still scheduled to be paid for
    // it. Counts only; the ops route has the entries.
    pendingRefunds: pendingRefundsHealth(),
    // Paid sales nobody is finishing: the process stopped between the payment and the ticket,
    // so the buyer may have neither ticket nor refund. The ops route has the sales.
    unfinishedSales: liveUnfinishedSalesHealth(),
    // One payment, one set of tickets. Alarm: a key owns two slots, or the chain node cannot
    // support the proof a second mint needs (orders then wait, and refund at the bound).
    mintProof: mintProofHealth(),
    sponsorAccount: sponsorAccountHealth(),
    // What was signed for each paid order. Alarm: it cannot be written or read (sales are paused),
    // or an order that had ended minted after all (`/api/ops/unfinished-sales` `ended`).
    paidOrders: paidOrdersHealth(),
    // Which paid sessions were already taken. Alarm: the file is present but unreadable (checkout
    // refuses, and Stripe redelivers paid sessions until it is restored).
    stripeSessions: sessionRegistryHealth(),
    // #645: a tampered session (ours, altered after creation) is an alarm, and so
    // is a sale left unverifiable for 10 minutes (#666, `stuck`); foreign sessions
    // are an organiser's own sales and are only counted.
    checkoutProvenance: checkoutProvenanceHealth(),
    // #645 part C: the sale record refunds and chargebacks void tickets through.
    // Alarms: a partial refund above our own that no operator has acknowledged
    // (tickets left valid), a dispute or inquiry waiting for evidence
    // (`disputesNeedingResponse` — a deadline is running in Stripe), the record
    // file present but unreadable (voids off),
    // and `refundEvents.stuck` — a refund on one of our sales that has waited an
    // hour for its record. After launch `stuck` is also what catches a LOST
    // record file: a refund on a sale the file no longer knows. Counts only; the
    // ops route has the sales.
    ticketSales: { ...ticketSalesHealth(), refundEvents: saleRefundEventsHealth() },
    // Tickets being given a new code (lib/ticket-move). Alarms: one still open after ten
    // minutes (somebody is waiting for a ticket), or a row present but unreadable.
    ticketMoves: ticketMovesHealth(),
    // Buyers' addresses the organiser corrected (lib/ticket-hold/contact.ts). Alarm: half an
    // hour on, one still not on its Stripe payment (that buyer hears nothing from us) or not sealed
    // for the organiser (they see no address).
    buyerContacts: buyerContactsHealth(),
    // Which account each ticket is saved to. Alarm: the file is present but unreadable (nothing can be saved).
    gateBindings: gateBindingsHealth(),
    // Reading organisers' old websites. No alarm: `turnedAway` climbing means every place is being held.
    oldWebsites: oldWebsitesHealth(),
    // Finished websites sent to somebody as a link (lib/sent-site). Alarms: one cannot be read, one past its
    // time was not deleted, or the room for them is nearly gone.
    sentSites: sentSitesHealth(),
    // Requests for a hand with a website (lib/help). Alarm: one could not be emailed to us for half an
    // hour, or cannot be read: the form promised an answer within a day.
    helpRequests: helpRequestsHealth(),
    // Tickets put up for resale. Alarm: a listing present but unreadable (no ticket can be listed),
    // or one marked as being bought whose resale record is lost.
    resaleListings: listingsHealth(),
    // Resold tickets (lib/resale/resales.ts). Alarms: a ticket between two people for ten minutes,
    // somebody owed a refund for an hour, one Stripe has held for three days (the organiser's balance
    // is short), one that needs an operator, or a row present but unreadable (payouts wait).
    resales: resalesHealth(),
    // Events whose resale has stopped for good (lib/resale/stops.ts). Alarm: one present but unreadable
    // (that event's door phones need a signal for every ticket, and nothing new is put up or sold on).
    resaleStops: resaleStopsHealth(),
    // Seat holds (docs/SEATING.md). Alarms: a hold directory or a seated hold file
    // present but unreadable (seated sales paused), seated holds running out by time
    // with no checkout.session.expired seen (the webhook endpoint is not sent that
    // event), and a seat the ledger recorded differently from the one asked
    // (`seatMismatches`, since boot).
    reservations: seatHoldsHealth(),
    // The shared ticket-supply read (lib/chain/sale-supply.ts). Alarms while 3 holds
    // were refused within 5 minutes because the supply could not be read: ticket sales
    // were paused for those buyers (an RPC outage or throttling). Page views never count.
    saleSupply: saleSupplyHealth(),
    // #644: cancelled events and the refund of their sales. Alarms: a refund
    // abandoned after its retries (a buyer paid and is not refunded), a refund
    // Stripe holds because the organiser's balance is short (`waitingForFunds`),
    // the file present but unreadable (every sale refused), and a refund job
    // that has stopped passing (`job.stale`). Counts only; /api/ops/cancellations
    // has the rows.
    eventCancellations: {
      ...cancellationsStoreHealth(),
      job: { ok: !cancellationJobHealth().stale, ...cancellationJobHealth() },
    },
    compliancePersistence: persistHealth(),
    // #882: each file present but unreadable. Never written over; while the
    // suppression list is unreadable every marketing send is refused, and while
    // the consent file is, a missing record means unknown, not absent.
    marketingSuppression: suppressionStoreHealth(),
    marketingConsent: consentStoreHealth(),
    // A yes at checkout that fulfilment could not record: the wording it rebuilt
    // no longer matched what the buyer read, or the event was unreadable. That
    // buyer is never mailed. Since boot, with the last time; reported, never paged.
    marketingOptInsDropped: droppedOptInsHealth(),
    // Reports of illegal content and complaints. Red = one waits past its time, its email to us never
    // left, the store is filling up, or it cannot be read. Counts only: what is reported is never public.
    contentReports: contentReportsHealth(),
    ncaReports: ncaRecordsHealth(),
    desk: ((h, trail) => ({ ...h, ok: h.ok && trail.ok, trail }))(deskHealth(), deskTrailHealth()),
    // What WoCo has taken down. Red = a record cannot be read (what it names stays down; the whole
    // folder unreadable = events are neither shown nor sold), or a follow-up step keeps failing.
    // `down` is how many, never what: after restoring `.data` from a backup, compare it.
    // `moneyDue` = sales held by a takedown that Stripe will release within two weeks unless somebody decides.
    // `gateway.extra` = files our gateway refuses that nothing here denies: a "put back" that did not
    // reach it, or a takedown record lost from `.data`. `/api/ops/takedowns` lists them.
    takedowns: ((h, moneyDue, gateway) => ({ ...h, ok: h.ok && moneyDue === 0 && gateway.ok, moneyDue, gateway }))(
      takedownsHealth(), takedownMoneyDue(), gatewayDenyHealth()),
    // The sections that follow the account stack (Phase 5, lib/health/account-sections.ts):
    // a section exists only on the stack it watches.
    // Kernel:
    //  - kernelDeployedStore `false` is an alarm, not a statistic: the Kernel known-deployed
    //    record exists on disk but would not load, so the counterfactual fallback is live
    //    again for every account (#200). Fails open deliberately, hence visible.
    //  - paymaster: the self-funded ZeroDev paymaster's EntryPoint deposit (#522). Empty means
    //    every Kernel userOp fails with "temporarily unavailable", and the server never sees
    //    those ops. The monthly policy caps are a SECOND ceiling this cannot see (see `note`).
    //  - zerodevPolicy: ZeroDev asks the policy route before paying (#758). Red when the secret
    //    or project id is unset - every sponsorship is then refused. Counts since boot.
    // Safe:
    //  - safeSponsor: the Pimlico sponsorship behind our policy (lib/safe-gas/policy.ts health()).
    //  - safeAccountsStore `false`: safe-accounts.json is present but unreadable, so the
    //    counterfactual fallback is live again for every Safe account.
    //  - accountChain: the accounts' chain RPC, reachable and current - sign-in reads it.
    ...accountHealthSections(ACCOUNT_STACK, {
      kernelDeployedStore: () => ({ ok: !kernelDeployedLoadFailed() }),
      paymaster: () => paymasterHealth(),
      zerodevPolicy: () => zerodevPolicyHealth(),
      safeSponsor: () => safeSponsor?.health() ?? { ok: null, configured: false },
      safeAccountsStore: () => ({ ok: !safeAccountsLoadFailed() }),
      accountChain: () => accountChainProbe?.health() ?? { ok: null },
    }),
    // Evidence publishing (#312). The alarm shape is `dirty` climbing while
    // `lastPublishedAt` stands still: counts are still served, but nothing is
    // being written to Swarm any more, so the durability the plan claims is
    // quietly absent. `batchTTL` falling toward zero is the usual cause — a
    // bee behind on the postage contract stamps against a dead batch and the
    // uploads still look successful.
    evidencePublisher: evidencePublisherHealth(),
    // The campaign issuer (#476). `failed` or `indexFailed` climbing is the
    // alarm: writes are reporting success and not landing, which on this rail
    // means a merchant is owed a revenue share nothing records. `configured:
    // false` while the key IS set means the key derives an address clients do
    // not read — the boot log names both.
    campaignIssuer: campaignIssuerHealth(),
    // #12: red when the referral payout journal exists but cannot be read -
    // payouts are refused until it is restored, or the next would repay them all.
    referralEarnings: referralJournalHealth(),
    // Where each content-feed family is stamped, as THIS build reads and writes
    // it (#657) - the shared table the frontend is built from too. It is the gate
    // for moving a family: deploy the server, see the row here, then deploy the
    // frontend. A frontend that moves a family first writes where this server
    // does not yet look.
    feedRoutes: FEED_FAMILY_STORES,
    // RED when a family above is on Etherna and this server cannot ask Etherna
    // (flag or key missing): those reads can never conclude anything. The
    // breaker (reads paused after Etherna hung) is reported, not alarmed on.
    ethernaReads: ethernaReadsHealth(),
    // The Etherna failover (#912). `mode` off|auto|force. RED when its ledger
    // cannot be trusted (unreadable file, a write that did not land) or the mode is
    // not understood. `ledger.failover` counts saves stamped on WoCo still to move
    // back to Etherna; `ledger.pending` counts sends not yet seen on our bee.
    // `push` RED: a send still not on our bee 15 min on - Etherna is not pushing.
    ethernaFailover: ethernaFailoverHealth(),
    // The list of addresses stored on the Etherna platform batch (addresses only,
    // no accounts, sealed to a key this server does not hold). RED while a file of
    // it has not reached the disk, or with no key to seal it to (nothing listed):
    // the next batch change could not trust the list to be complete.
    storedAddresses: storedAddressesHealth(),
    // The latest site runtime release (#1032): version, commit and when it was
    // read. RED when none is held after a read: every website publish builds on it.
    siteRuntime: siteRuntimeReleases.health(),
    // The client-SOC relay's limiter (#301). `globalTrippedAt` non-null is the
    // alarm: the per-process ceiling that legitimate traffic never reaches has
    // refused writes with 503 — either an attack on the postage batch or a
    // client stuck in a write loop. Per-bucket refusal counts are statistics.
    swarmRelay: socRelayHealth(),
    // Creator directory writes held back by bee's skip list (#942): the site
    // directory, the event index and the object directory, each retried past
    // the one-minute window. `pending`/`retrying` are statistics - a first write
    // usually needs one retry. `dropped` above 0 is the alarm, and it stays red
    // until the server restarts: each dropped change is an entry missing from a
    // creator's index until replayed by hand from its "DROPPED ... replay by
    // hand" log line. A restart also kills in-flight broadcasts, so check
    // `email.broadcasts.pendingRecipients` is 0 before restarting to clear it.
    directoryWrites: firstWriteRetryHealth(),
    // Postage (#421). Three batches died or nearly died in five weeks and every
    // one was found by hand: a dead batch does not fail an upload, it accepts it
    // and never pays for the chunks. `bee.checks.ttl` false is "top up now";
    // `bee.checks.utilization` false is "dilute now" — the batch is mutable, so a
    // full bucket overwrites older chunks silently. `chain` is the confidence
    // interval on the other two: a bee behind the postage contract answers every
    // question from stale state. `null` anywhere means the probe could not read,
    // which is deliberately NOT the same as healthy. Batch ids are truncated.
    postage: postageHealth(),
    // Our bee's chequebook (#1073): what it pays other Swarm nodes with for
    // bandwidth. Red below BEE_CHEQUEBOOK_MIN_XBZZ (default 0.1). It ran dry
    // unnoticed twice, and then peers stop serving our bee: chunk reads 500,
    // publishes wait on STORAGE_BUSY, gateway reads slow down. `availableXbzz` is
    // the spendable part; `totalXbzz` also counts cheques peers have not cashed.
    beeChequebook: beeChequebookHealth(),
    // The self-hosted CCIP-Read gateway (#419). `signer` must equal
    // L1Resolver.signer() on L1 — if this address changes and the resolver is
    // not updated, every *.woco.eth name stops resolving.
    ensGateway: ensGatewayStatus(),
    // Sub-ENS names. `apexConfigured: false` means a bound PROFILE name is no
    // longer being pointed at the app, so the name resolves to nothing for
    // anyone who types it — a silent loss of a feature, which is why it is
    // reported rather than left to a log line. An `apexError` alongside it is
    // worse than unset: someone configured a value and it is being ignored.
    subEns: {
      ...subEnsApexHealth(),
      // `woco.eth`'s own L1 registration (#420). Silent until it isn't: renewal
      // is one manual transaction a year from the Safe, nothing else on this
      // server reads mainnet, and the day the registration lapses past its
      // 90-day grace every *.woco.eth name — the app's own frontend included —
      // stops resolving at once. WATCH ONLY; nothing here renews anything.
      parent: subEnsParentHealth(),
      // Whether new names can be minted at all (#598): the registrar enrolled
      // in the registry it mints into, the sponsor still authorised on it and
      // able to pay, and — on registrar v2.2 — the registrar-wide cap's
      // headroom, which is also the leaked-key detector. All fail silently —
      // existing names keep resolving. Registry v2.2 drops every registrar at
      // an admin handover, so a handover batch that forgot
      // `addRegistrar(WoCoRegistrar)` lands here. Public on-chain data only.
      minting: subEnsMintingHealth(),
    },
    // Wedged on-chain registrations (#434). Since #433 a registration whose
    // on-chain event is already bound to another series can NEVER complete: the
    // confirm throws on every retry, the pending marker never clears, and the fix
    // is an operator restoring `onchain-events.json` and restarting. Refusing is
    // right — the alternative was silent theft of another organiser's supply — but
    // the failure was invisible: an organiser saw a button that did not work and
    // the server logged an exception among thousands. `rebindConflicts` counts
    // DISTINCT series stuck this way since boot, so a retry loop is one alarm.
    // `unreadableRecords` counts entries in `onchain-events.json` this build
    // cannot parse (#563): kept on disk untouched, never served, so each is a
    // series that cannot sell until an operator repairs it. `fileUnreadable`
    // is the whole file: nothing sells or registers, and it is never written.
    onchainRegistry: onchainRegistryHealth(),
    // The public events directory. `publishing` false is an alarm here: only a
    // dev server runs with DIRECTORY_PUBLISH=off, and a production one that does
    // has stopped updating the directory. `failedRebuilds` at 3 or more in a row
    // is one too: new and edited events are not reaching it. So is `cards` null
    // once boot is over: nothing is being served.
    directory: directoryHealth(),
    // The listing overlay (event-listing-state.json): which events WoCo lists.
    // `unreadable` is an alarm: the file is left as it is for repair, and what
    // people change meanwhile (`pending`) waits in a side file. `pending` above 0
    // with no alarm: the file is missing, or was put back, and its changes wait
    // the same way until the builder's next rebuild has restored it (which a
    // server that never rebuilds, or cannot read the last snapshot, never does).
    listingState: listingStateHealth(),
    // Each event's feed signer + verified creator, pinned at create (#670): the
    // money path's only carrier for an UNLISTED event. `unreadable` true, or
    // `unreadableRecords` above 0, is an alarm: those events cannot sell, and no
    // event can be created with a signer, until an operator restores the file.
    eventFeedSigners: feedSignerRecordHealth(),
    // What each WoCo-built feed last published (name-targets.json): the only content a
    // site or event-page name may show (the CCIP gateway's WoCo-built rule). `unreadable`
    // is an alarm: every such name shows the app, and nothing is recorded, until restored.
    nameTargets: nameTargetsHealth(),
    // The door scanner at scan.<parent>: red when its feed cannot be read
    // or the build the name is answered with no longer serves index.html, sw.js,
    // the workbox runtime, the QR worker or the entry script from our bee - the
    // batch-death failure that once left every door phone unable to update.
    scanner: scannerHealth(),
    // The passkey sign-in window (auth.woco.eth.limo, opened from woco.eth.limo): red when
    // either host sends a Cross-Origin-Opener-Policy that severs the window's opener, its
    // X-Frame-Options moves off SAMEORIGIN, or it does not answer 2xx - no passkey sign-in.
    signInWindow: signInWindowHealth(),
    // Added passkeys (#746). `unreadable` is an alarm: every added device is
    // signed out and no device can be added or removed until the file is restored.
    deviceGrants: deviceGrantHealth(),
    // The key-ring anchor (#186): red when no contract answers at its address. Every
    // organiser-signed event read asks it for the organiser's current keys and refuses
    // when it cannot tell, so a server running ahead of the contract reads no events.
    keyRing: keyRingHealth(),
    // Revoked sessions (#186). `ok: false`: the file is present but unreadable, so
    // revoked sessions are not refused and nothing can be revoked until it is restored.
    revocation: revocationHealth(),
    // The attendee order batch (#546): red when checkout would refuse sales,
    // the batch is under the postage TTL floor or its fullest bucket over the
    // utilization ceiling, or a burn was left unfinished.
    attendeeBatch: attendeeBatchHealth(),
    // Orders held until paid (#546). Red when a PAID order has waited over 15
    // minutes to reach Swarm (the retry worker keeps failing: bee down, bucket
    // full - activate a fresh batch) or the hold file is unreadable.
    heldOrders: heldOrdersHealth(),
    // Ticket receipts held for collection (woco-ops/spec-receipt-note-20261123.md 5.3).
    // Red when a record is unreadable (never overwritten: restore it) or a sealed box has
    // waited over an hour to reach the attendee batch (the retry worker keeps failing).
    holdingReceipts: holdingReceiptsHealth(),
    // Door rosters deleted after their event (#883). Reported, not alarmed, like
    // the consent sweep: `lastError` says a roster waits for the next pass;
    // `undated` counts rosters with no onchain end to go by, kept until one exists.
    rosterRetention: rosterRetentionHealth(),
    // Door entries: each sale's email and card name sealed for the event's door phones.
    // Red while an event's file is present but unreadable - new buyers then stop
    // reaching the door list (scanning is unaffected), and nothing overwrites the file
    // until the organiser makes a new door pass. `failed` counts seals and removals
    // that did not land since boot.
    doorEntries: doorEntriesHealth(),
    // Allocated seating at the door: red while a ticket type's last door list found the
    // ledger and the registration record disagreeing on whether it is seated. The door
    // refuses that type's tickets until the record is repaired (docs/SEATING.md).
    doorSeats: doorSeatsHealth(),
    // Allocated seating holds: red while a ticket type's announced seat-state save has
    // stayed unreadable 2+ minutes - its holds are refused until the organiser saves
    // again (or a restart). The log names the event (docs/SEATING.md "Dashboard (S6)").
    seatState: seatStateGateHealth(),
    // Order answers erased N months after the event's onchain end (#547).
    // Red when the ledger or held orders are unreadable, no run in 48 h, the
    // mode is not understood, or - live only - an order someone can act on is a
    // week past due, the `backlog` the per-run limit holds back is two weeks past
    // due, or bee has not listed a batch of due orders in 3 runs in a row.
    // `undeterminable` (no onchain end to go by) and a dead batch are counted, never red.
    orderRetention: orderRetentionHealth(),
    // Whether paid checkouts can mint on the events contract (#662): the ticket
    // sponsor still authorised, and on the ledger its hourly mint cap's headroom
    // (`TICKET_MINT_ALLOWANCE_MIN`, default one maximum order). The checkout
    // refuses a sale the cap cannot mint, so a spent or stopped cap reads from
    // outside as "not on sale"; this says why. `mintable` falling with no sales
    // to account for it is the leaked-key signal. Public on-chain data only.
    ticketMinting: ticketMintingHealth(),
    // The values an order's one-off ticket keys can be made again from, on a ledger where a lost key
    // could not be replaced by us (version 3). Red when card sales need the secret and it is unset, or
    // when an open order's keys can no longer be made. `secretFp` names the secret in use: check it
    // after every env change. `open` is the orders still being delivered.
    ticketKeys: mintSeedsHealth(),
    // Organisers' signed ledger2 changes (capacity, sales cutoff, seat moves, cancel),
    // submitted by WoCo's relay key. Green and `active: false` until ledger2 is
    // deployed on the active chain. Then red when the relay key is unset or shared,
    // its gas is under `LEDGER2_RELAY_MIN_ETH`, Multicall3 or the ledger is not the
    // code expected, or an event cancelled ON CHAIN is still open in the server's
    // record (`chainCancelledUnrecorded`: its sales are refused; the organiser
    // confirms from the dashboard).
    ledger2Relay: ledger2RelayHealth(),
    // Cross-account issuer claims (#457). One issuing address belongs to one
    // account, but the server sees only addresses and cannot tell a squatter
    // from a client deriving the wrong key — so it refuses the second claimant
    // and reports it here. `crossClaimRefusals` climbing means a real account
    // may be locked out of its own issuer identity, which from the organiser's
    // side is indistinguishable from a create that mysteriously stopped working.
    issuerBindings: issuerBindingHealth(),
    // The profile-name ledger (#464). `loadFailed` means the file on
    // disk would not parse: the ledger is EMPTY, so every rename cooldown has
    // reset and the profile-name refusal at the binding points is off until each
    // account re-binds. It fails open deliberately — the alternative locks every
    // organiser out of stamping any name — which is exactly why the condition
    // has to be visible rather than inferred from one boot log line.
    profileNames: profileNamesHealth(),
    email: {
      provider: activeEmailProvider(),
      undelivered: failureHealth(),
      // Held tickets (#983): each emailed ticket's QR sealed to its organiser, the copy
      // a bounced ticket is resent from. Red while a copy is present but unreadable;
      // `failed` counts sales emailed without one since boot (they can only be reissued).
      ticketHolds: ticketHoldsHealth(),
      broadcasts: drainWorkerHealth(),
      // Sender pacing (#619). `ok: false` means a sender has been STOPPED for
      // bounces or complaints (an operator must look: /api/ops/sender-pacing),
      // or the platform's own 7-day rate is over a hold line — the early
      // warning before SES's review line — or `tagging` is false (no SES
      // configuration set, so nothing can be counted). Holds alone are
      // reported, not alarmed: they lift on their own. Counts only; public.
      senderPacing: senderPacingHealth(),
      // `ok: false` means the PLATFORM marketing lane is refusing sends because
      // no marketing from-address is configured (#96). Organisers with their own
      // verified sending domain are unaffected, and so is transactional email.
      marketingSender: marketingSenderHealth(),
      // Only the SES path ledgers a bounce that arrives AFTER the provider
      // accepted the message. Resend is the rollback lever, and pulling it
      // reopens that hole — reported, not left to be discovered.
      bounceLedger:
        activeEmailProvider() === "ses"
          ? bounceLedgerHealth()
          : { ok: false, unsupported: activeEmailProvider() },
    },
  };
}

app.get("/api/health", (c) => c.json(healthReport()));

// The same report as ONE status code, for an uptime monitor (#672): 503 when a
// watched section is red. `/api/health` itself always answers 200, so without
// this no alarm above reached anyone. `?sections=` picks what to watch.
app.get("/api/health/alarms", (c) => {
  const { status, body } = alarmGate(healthReport(), c.req.query("sections"), c.req.query("except"));
  c.header("Cache-Control", "no-store");
  return c.json(body, status);
});

// ETH price proxy — frontend can't call CoinGecko directly (CORS + rate limits)
app.get("/api/eth-price", async (c) => {
  try {
    const { getETHPriceUSD } = await import("./lib/payment/eth-price.js");
    const price = await getETHPriceUSD();
    return c.json({ ok: true, price });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Failed to fetch ETH price";
    return c.json({ ok: false, error: msg });
  }
});

// Escrow contract addresses per chain — frontend needs these to send payment to the right contract
app.get("/api/payment/escrow-addresses", async (c) => {
  const { getEscrowAddress } = await import("./lib/payment/constants.js");
  const chainIds = [1, 8453, 10, 42161, 11155111, 421614] as const;
  const addresses: Record<number, string> = {};
  for (const chainId of chainIds) {
    const addr = getEscrowAddress(chainId);
    if (addr) addresses[chainId] = addr;
  }
  return c.json({ ok: true, addresses });
});

/**
 * Signed payment quote — server commits to an EXACT wei amount the user must
 * pay. Eliminates the dual-source price race between client and server reading
 * a moving oracle. Quote is HMAC-signed, short-TTL, and one-shot.
 *
 * Request body: { eventId, seriesId, chainId, currency, claimerAddress? }
 * Response: { ok: true, quote: PaymentQuote }
 */
app.post("/api/payment/quote", async (c) => {
  try {
    const body = (await c.req.json().catch(() => null)) as {
      eventId?: string;
      seriesId?: string;
      chainId?: number;
      currency?: "ETH" | "USDC";
      claimerAddress?: string;
    } | null;

    // Closed platform-wide for launch (#41). Checked before the Swarm read: a series
    // published before the flag flipped still carries cryptoEnabled, and there is no
    // point paying for a feed lookup to sign a quote the claim route would reject.
    if (!FEATURES.cryptoPaymentsAllowed) {
      return c.json({ ok: false, error: "Crypto payments are not available" }, 403);
    }

    if (!body?.eventId || !body.seriesId || !body.chainId || !body.currency) {
      return c.json({ ok: false, error: "Missing eventId, seriesId, chainId, or currency" }, 400);
    }

    const removed = eventRefusal(body.eventId, true);
    if (removed) return c.json(removed.body, removed.status);

    const { getEvent } = await import("./lib/event/service.js");
    const event = await getEvent(body.eventId);
    if (!event) return c.json({ ok: false, error: "Event not found" }, 404);

    const series = event.series.find((s) => s.seriesId === body.seriesId);
    if (!series) return c.json({ ok: false, error: "Series not found" }, 404);
    if (!series.payment) return c.json({ ok: false, error: "Series has no payment config" }, 400);
    if (!series.payment.cryptoEnabled) {
      return c.json({ ok: false, error: "Crypto payments not enabled for this series" }, 400);
    }

    const chainId = body.chainId as import("@woco/shared").PaymentChainId;
    if (!series.payment.acceptedChains.includes(chainId)) {
      return c.json({ ok: false, error: `Chain ${chainId} not accepted for this series` }, 400);
    }

    const { getEscrowAddress } = await import("./lib/payment/constants.js");
    const recipient = (series.payment.escrow
      ? getEscrowAddress(chainId)
      : series.payment.recipientAddress) as import("@woco/shared").Hex0x | undefined;
    if (!recipient) return c.json({ ok: false, error: "Recipient not configured for this chain" }, 500);

    const { parseUnits } = await import("ethers");
    const { fiatToETH } = await import("./lib/payment/eth-price.js");
    const { signQuote } = await import("./lib/payment/quote.js");

    let amountWei: string;
    if (body.currency === "ETH") {
      const ethStr = await fiatToETH(series.payment.price, series.payment.currency);
      amountWei = parseUnits(ethStr, 18).toString();
    } else if (body.currency === "USDC") {
      // USDC is dollar-pegged 1:1 — convert fiat→USD then to 6-dec atomic units.
      const { fiatToUSD } = await import("./lib/payment/eth-price.js");
      const usd = await fiatToUSD(series.payment.price, series.payment.currency);
      amountWei = parseUnits(usd.toFixed(6), 6).toString();
    } else {
      return c.json({ ok: false, error: "Unsupported currency" }, 400);
    }

    const quote = signQuote({
      seriesId: series.seriesId,
      chainId,
      currency: body.currency,
      recipient,
      amountWei,
      fiatPrice: series.payment.price,
      fiatCurrency: series.payment.currency,
      ...(body.claimerAddress ? { boundTo: body.claimerAddress } : {}),
    });

    return c.json({ ok: true, quote });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Quote failed";
    console.error("[quote] error:", err);
    return c.json({ ok: false, error: msg }, 500);
  }
});

// Serve embed iframe frame page
app.get("/embed/frame/:eventId", (c) => {
  const html = buildFramePage({
    eventId: c.req.param("eventId"),
    theme: c.req.query("theme"),
    showImage: c.req.query("show-image"),
    showDescription: c.req.query("show-description"),
    page: c.req.query("page"),
  });

  c.header("Content-Type", "text/html");
  // frame-ancestors * in the CSP is the valid spelling of what the old
  // `X-Frame-Options: ALLOWALL` (an invalid value) was trying to say.
  c.header("Content-Security-Policy", FRAME_CSP);
  c.header("Cache-Control", "no-store");
  return c.body(html);
});

// Serve embed widget JS. Every script here names its charset: without it a host page
// that is not UTF-8 decodes the bundle in its own encoding, and "£" renders "Â£" (#1099).
app.get("/embed/woco-embed.js", (c) => {
  try {
    const embedPath = resolve(__dirname, "../../../packages/embed/dist/woco-embed.js");
    const js = readFileSync(embedPath, "utf-8");
    c.header("Content-Type", "application/javascript; charset=utf-8");
    c.header("Cache-Control", "public, max-age=3600");
    c.header("Access-Control-Allow-Origin", "*");
    return c.body(js);
  } catch {
    return c.text("Embed widget not built. Run: npm run build:embed", 404);
  }
});

// The widget's seat map for a seated ticket type (docs/SEATING.md): a full-screen
// frame on this origin, its own CSP, the shared map bundle. The widget opens it.
app.get("/embed/seatmap/:eventId/:seriesId", (c) => {
  const html = buildSeatmapPage({
    eventId: c.req.param("eventId"),
    seriesId: c.req.param("seriesId"),
    host: c.req.query("host"),
    theme: c.req.query("theme"),
  });
  c.header("Content-Type", "text/html; charset=utf-8");
  c.header("Content-Security-Policy", SEATMAP_FRAME_CSP);
  c.header("Cache-Control", "no-store");
  return c.body(html);
});

app.get("/embed/woco-seatmap.js", (c) => {
  try {
    const js = readFileSync(resolve(__dirname, "../../../packages/embed/dist/woco-seatmap.js"), "utf-8");
    c.header("Content-Type", "application/javascript; charset=utf-8");
    c.header("Cache-Control", "public, max-age=3600");
    return c.body(js);
  } catch {
    return c.text("Seat map not built. Run: npm run build:embed", 404);
  }
});

// The seat map's plan-parsing Worker (content-hashed name, so cached for good). Only that file.
app.get("/embed/assets/:file", (c) => {
  const file = c.req.param("file");
  if (!/^parse-worker-[A-Za-z0-9_-]{4,32}\.js$/.test(file)) return c.text("Not found", 404);
  try {
    const js = readFileSync(resolve(__dirname, "../../../packages/embed/dist/assets", file), "utf-8");
    c.header("Content-Type", "application/javascript; charset=utf-8");
    c.header("Cache-Control", "public, max-age=31536000, immutable");
    return c.body(js);
  } catch {
    return c.text("Not found", 404);
  }
});

// Authenticated: returns the verified parent address
app.post("/api/auth/whoami", requireAuthEvenIfBlocked, (c) => {
  return c.json({
    ok: true,
    data: {
      parentAddress: c.get("parentAddress"),
      sessionAddress: c.get("sessionAddress"),
      sessionRank: c.get("sessionRank"),
    },
  });
});

// Revoke current session (requires valid delegation to prove ownership)
app.post("/api/auth/revoke-session", requireAuthEvenIfBlocked, (c) => {
  // requireAuth already verified the delegation — read its nonce from the header.
  const header = c.req.header("x-session-delegation");
  if (!header) {
    return c.json({ ok: false, error: "Missing X-Session-Delegation" }, 400);
  }
  try {
    const delegation = JSON.parse(Buffer.from(header, "base64").toString("utf-8"));
    const nonce = delegation?.message?.nonce;
    const expiresAt = delegation?.message?.expiresAt;
    if (!nonce || !expiresAt) {
      return c.json({ ok: false, error: "Could not extract session nonce/expiry" }, 400);
    }
    revokeSession(nonce, expiresAt);
    return c.json({ ok: true, message: "Session revoked" });
  } catch (err) {
    if (err instanceof RevocationStoreUnavailableError) return c.json({ ok: false, error: err.message }, 503);
    return c.json({ ok: false, error: "Invalid delegation header" }, 400);
  }
});

// Revoke all sessions for the authenticated parent address
app.post("/api/auth/revoke-all", requireAuthEvenIfBlocked, (c) => {
  const parentAddress = c.get("parentAddress") as string;
  try {
    revokeAllSessions(parentAddress);
  } catch (err) {
    if (err instanceof RevocationStoreUnavailableError) return c.json({ ok: false, error: err.message }, 503);
    throw err;
  }
  return c.json({ ok: true, message: "All sessions revoked" });
});

// Safe sponsorship (Phases 4-5). Rule 30 (a Pimlico key needs our sponsorship policy id) is
// checked on EITHER stack and refuses to start; the policy and the accounts' chain probe exist
// only under the Safe stack.
// A production server (not dev) with missing config is red, never unknown (Fable 5a sign-off 3).
assertSafeSponsorConfig(ACCOUNT_STACK);
const accountsProduction = process.env.DIRECTORY_PUBLISH !== "off";
const safeSponsor = ACCOUNT_STACK === "safe" ? createSafeSponsorPolicy({ requireConfigured: accountsProduction }) : null;
const accountChainProbe =
  ACCOUNT_STACK === "safe"
    ? new AccountChainProbe({
        chainId: ACCOUNT_CHAIN_ID,
        rpcUrl: getChainRpcUrl(ACCOUNT_CHAIN_ID),
        defaultEndpoint: accountsProduction && !process.env[`RPC_URL_${ACCOUNT_CHAIN_ID}`]?.trim(),
      })
    : null;

// An account's added passkeys (#746). revoke-all above also ends their sessions:
// each signs out on its next request (SESSION_REVOKED) and, while its grant is
// live, can sign in again.
app.route("/api/auth/device-grants", deviceGrantRoutes(ACCOUNT_STACK));
app.route("/api/keyring", keyring);
// An email account about to upgrade to a passkey (#746): the per-network limit on
// the one sponsored op a locked account may have.
app.route("/api/auth/upgrade-intent", upgradeIntent);
// Each account stack mounts its own gas routes (Phase 5). Kernel: ZeroDev's custom gas
// policy asks here before sponsoring a userOp (#758). Safe: our own sponsorship behind
// Pimlico (lib/safe-gas/policy.ts), and the fresh owner read a client asks for after a change.
if (ACCOUNT_STACK === "kernel") app.route("/api/zerodev/policy", zerodevPolicy);
if (safeSponsor) {
  app.route("/api/safe-op", safeOpRoutes(safeSponsor));
  app.route("/api/auth/safe-refresh", safeRefreshRoutes());
}
// Linking another device (#746 step 4): a sealed mailbox, no session.
app.route("/api/pairing", pairing);

// Event routes
app.route("/api/events", events);
app.route("/api/events", claims);
app.route("/api/events", orders);
app.route("/api/events", undeliveredRoutes());
app.route("/api/events", replaceTicketRoutes());
app.route("/api/undelivered", undeliveredSummaryRoutes());
app.route("/api/events", broadcast);
app.route("/api/events", reservations);
app.route("/api/events", checkinOrganiser);
app.route("/api/events", eventCancel);
app.route("/api/events", ledger2RelayRoutes());
app.route("/api/events", seatMovedRoutes());
// Private ticket receipts: collect, erase our copy, a signed-in buyer's own (behind holdingReceiptsAllowed).
app.route("/api/holdings", holdingsRoutes());

// Door scanner endpoints — authed by X-Door-Pass token, not session delegation
app.route("/api/checkin", checkin);

// Admin / setup routes (unauthenticated — no private data exposed)
app.route("/api/admin", admin);
app.route("/api/site", siteRoute);

// Operator surface — bearer token, NOT wallet auth, and refuses when OPS_TOKEN
// is unset. Reaches the one store holding buyer plaintext addresses.
app.route("/api/ops", ops);

// Multi-page site builder: config + events index CRUD
app.route("/api/sites", sitesRouter);
app.route("/api/old-website", oldWebsiteRoutes());
app.route("/api/sent-sites", sentSiteRoutes());

// Shop: catalog + order CRUD
app.route("/api/shops", shopsRouter);

// object layer: creator object manager + public holdings read
app.route("/api/objects", objectsRouter);
app.route("/api/issuer", issuerRouter);

// Custom domain routes
app.route("/api/domains", domains);

// Stripe Connect routes (organiser onboarding + attendee checkout)
app.route("/api/stripe", stripeRoutes);

// Etherna per-user batch registry + provisioning
app.route("/api/etherna", ethernaRoutes);

// Sub-ENS on Arbitrum — check/claim/update label.woco.eth names
app.route("/api/sub-ens", subEnsRoutes);

// EIP-3668 CCIP-Read gateway — what the L1 resolver calls to resolve *.woco.eth
app.route("/api/ens-gateway", ensGatewayRoutes);

// Attendee gate — ticket-purchase-gated account unlock (docs/ATTENDEE_GATE_RESALE_PLAN.md)
app.route("/api/attendee-gate", attendeeGate);
app.route("/api/resale", resaleRoutes());

// Swarm-native social + credits (#172) — likes and follows are statements on the
// user's own feed, counted by an indexer. The superseded /api/likes EAS projection
// was deleted with its rail (#475); do not add a second counting surface here, or
// which one answers a question becomes a matter of routing order.
app.route("/api/social", socialRoutes);

// Onboarding campaign — referral attribution/relay + cohort badges
app.route("/api/campaign", campaignRoutes);

// Client-signed Single-Owner-Chunk write rail (client signs, server stamps).
// Phase A of the client feed signer / cross-device recovery work.
app.route("/api/swarm", swarmRoutes);
// Allocated seating: store a plan before publishing (docs/SEATING.md).
app.route("/api/seating", seatingRoutes);

// Agent commerce surface (#Tier-2) — discover events + buy tickets from a bounded
// non-custodial spend permission. Unauthenticated by design (on-chain draw is the
// authorization). Discovery docs served at the well-known path + OpenAPI.
app.route("/api/agent", agentRouter);
app.get("/.well-known/agent.json", (c) => c.json(agentCard(agentBaseUrl())));
app.get("/api/agent/openapi.json", (c) => c.json(agentOpenApi(agentBaseUrl())));

// Profile routes
app.route("/api/profile", profiles);

// The organiser's privacy notice, read for the public pages (unauthenticated)
app.route("/api/privacy-notice", privacyNotice);

// "Report this": illegal content and complaints (unauthenticated)
app.route("/api/reports", reportsRoutes());

// "Need a hand?" with a website (unauthenticated)
app.route("/api/help", helpRoutes());
app.route("/api/verdict", verdictRoute);

// Passkey-account recovery escrow (sealed identity-seed bundle) — see
// docs/PASSKEY_RECOVERY_PLAN.md §11.6.
app.route("/api/recovery", recovery);

// Resend delivery webhooks (bounce/complaint → global suppression)
app.route("/api/resend", resendWebhook);

// SES bounce/complaint events, delivered via SNS. Signature-verified inside;
// no auth middleware, because SNS cannot present our session credentials.
app.route("/api/ses", sesWebhook);

// Organiser marketing audience (sealed contact lists + broadcasts)
app.route("/api/marketing", marketing);

// Background broadcast queue — the only path that sends a bulk email.
app.route("/api/broadcasts", broadcastJobs);

// Public ticket page + composite PNG — replaces the slow woco.eth.limo/#/verify
// link in confirmation emails. Mounted at /t (not /api/t) since these are
// user-facing URLs that ship in emails.
app.route("/t", ticketPage);

// Public unsubscribe page (RFC 8058 one-click target) — same no-/api rationale
// as /t: these URLs ship inside marketing emails.
app.route("/u", unsubscribe);

// Serve embed bundle so venue site previews can load it directly from the API
// instead of requiring a deployed BZZ collection.
app.get("/woco-embed.js", (c) => {
  try {
    const embedPath = resolve(__dirname, "../../../packages/embed/dist/woco-embed.js");
    const js = readFileSync(embedPath);
    c.header("Content-Type", "application/javascript; charset=utf-8");
    c.header("Cache-Control", "public, max-age=3600");
    return c.body(js);
  } catch {
    return c.text("// embed not built", 404);
  }
});

const port = Number(process.env.PORT) || 3001;
console.log(`WoCo server listening on :${port}`);
const server = serve({ fetch: app.fetch, port });

// The safety desk, on its own port and only when it is set up (lib/desk/app.ts). In production the container's port is
// published to the host alone, and only Cloudflare's tunnel is pointed at it.
{
  const { config, problem } = deskConfig();
  if (problem) console.error(`[desk] not started: ${problem}`);
  if (config) {
    const deskPort = Number(process.env.DESK_PORT) || 3002;
    serve({ fetch: deskApp(config, deskKeys(config)).fetch, port: deskPort });
    console.log(`[desk] listening on :${deskPort}`);
    setInterval(() => void tellOfChanges(), 60_000).unref();
  }
}

// #546: follow the attendee batch's chain TTL. A top-up extends it and the price
// oracle moves it; checkout refuses an hour before the recorded expiry.
const refreshAttendeeTtl = () =>
  refreshAttendeeBatch().catch((err) => console.warn("[attendee-batch] TTL refresh failed:", (err as Error).message));
setTimeout(refreshAttendeeTtl, 60_000).unref();
setInterval(refreshAttendeeTtl, 60 * 60 * 1000).unref();
// #547: consent evidence is kept six months past the end of its basis, no longer.
const sweepConsents = () => {
  try {
    const n = sweepExpiredConsents();
    if (n) console.log(`[consent] dropped ${n} records whose basis ended over six months ago`);
  } catch (err) {
    console.warn("[consent] sweep failed:", (err as Error).message);
  }
};
setTimeout(sweepConsents, 5 * 60_000).unref();
setInterval(sweepConsents, 24 * 60 * 60 * 1000).unref();
setTimeout(() => void retryUnsentReports(), 30_000).unref();
setInterval(() => void retryUnsentReports(), 5 * 60_000).unref();
setTimeout(() => void retryHelpRequests(), 40_000).unref();
setInterval(() => void retryHelpRequests(), 5 * 60_000).unref();
setTimeout(sweepSent, 10 * 60_000).unref();
setInterval(sweepSent, 6 * 60 * 60 * 1000).unref();
setTimeout(() => sweepClosedReports(leaveItsMark), 9 * 60_000).unref();
setInterval(() => sweepClosedReports(leaveItsMark), 24 * 60 * 60 * 1000).unref();
setInterval(sweepNcaRecords, 24 * 60 * 60 * 1000).unref();
startTakedowns();
// #983: the organiser hears when a ticket for their event bounced, not only WoCo.
startUndeliveredNotices();
// A ticket move cut short by a restart, or waiting on the chain, is carried on from its row.
setTimeout(() => void resumeTicketMoves(), 15_000).unref();
setInterval(() => void resumeTicketMoves(), 60_000).unref();
const checkProofNode = () => void checkMintProofNode(getActiveChainId()).catch(() => {});
setTimeout(checkProofNode, 20_000).unref();
setInterval(checkProofNode, 10 * 60_000).unref();
startPaidOrders();
startFinishingOrders();
// Whoever is owed for a resold ticket is paid back, whatever the resale switch says by then.
setTimeout(() => void resumeResales(), 45_000).unref();
setInterval(() => void resumeResales(), 60_000).unref();
// A payment page that ran out with no word from Stripe keeps its ticket off sale until Stripe is asked.
let tidyingPages = false;
setInterval(() => {
  if (tidyingPages) return;
  tidyingPages = true;
  void tidyPages(expireCheckoutSession)
    .catch((err) => console.error("[reservations] open pages not checked:", err instanceof Error ? err.message : String(err)))
    .finally(() => { tidyingPages = false; });
}, 60_000).unref();
// A corrected address whose copy could not be made at the time.
setInterval(() => void repairBuyerContacts(), 10 * 60_000).unref();
// A listing that may no longer sell (used at the door, refunded, too late) comes down. The
// sale itself checks again, so this only keeps what sellers are shown right. Also what deletes
// old listings and card tags, so it runs with resale switched off too.
setInterval(() => void sweepResaleListings(), 10 * 60_000).unref();
// #883: each event's door roster and door entries go 2 days after its onchain end.
const sweepRosters = () => {
  sweepExpiredRosters().catch((err) => console.warn("[checkin] roster sweep failed:", (err as Error).message));
};
setTimeout(sweepRosters, 6 * 60_000).unref();
// Hourly, so a 2-day period is not stretched by up to a day; the ends are memoised.
setInterval(sweepRosters, 60 * 60 * 1000).unref();
// #547: order answers go N months after the event's onchain end. ORDER_RETENTION_SWEEP
// = off | dry-run (default) | live; a dry run decides and logs, erasing nothing.
const sweepOrderRetention = () => {
  runOrderRetention().catch((err) => console.warn("[retention] sweep failed:", (err as Error).message));
};
setTimeout(sweepOrderRetention, 7 * 60_000).unref();
setInterval(sweepOrderRetention, 24 * 60 * 60 * 1000).unref();
// Ticket receipts: each record on its own clock (12 months after the event's onchain end,
// or the end itself once the buyer erased it), whatever became of its attendee batch.
// No records = no chain read. Never throws.
const sweepHoldingDue = () => void runHoldingDueSweep();
setTimeout(sweepHoldingDue, 8 * 60_000).unref();
setInterval(sweepHoldingDue, 24 * 60 * 60 * 1000).unref();
// Safe stack only (Phase 5; Fable 12-03 4c). Sponsorship timers only when mounted and configured:
// the sweep always (memory only, one chain read per op that never landed), the bundler's chain
// check and the code/deposit probe never on a dev server. A failed check is red health, never a
// refusal. The accounts' chain probe likewise.
if (safeSponsor && safeSponsor.health().configured) {
  setInterval(() => void safeSponsor.sweep().catch(() => {}), 60_000).unref();
  if (process.env.DIRECTORY_PUBLISH !== "off") {
    const pins = {
      paymaster: SAFE_PAYMASTER_ADDRESS,
      paymasterCodeHash: SAFE_PAYMASTER_CODE_HASH,
      keyRing: KEY_RING_ANCHOR_ADDRESS,
      keyRingCodeHash: KEY_RING_RUNTIME_HASH,
    };
    const checkBundler = () => void safeSponsor.checkBundlerChain();
    const probeCode = () => void safeSponsor.probe(pins).catch(() => {});
    checkBundler();
    probeCode();
    setInterval(checkBundler, 10 * 60_000).unref();
    setInterval(probeCode, 60 * 60_000).unref();
  }
}
if (accountChainProbe && accountsProduction) {
  // A first failed read is followed by another 30 s later; only two in a row page.
  const probeAccountChain = (): void =>
    void accountChainProbe.probe().then((again) => {
      if (again) setTimeout(probeAccountChain, ACCOUNT_CHAIN_RETRY_AFTER_MS).unref();
    });
  probeAccountChain();
  setInterval(probeAccountChain, 5 * 60_000).unref();
}
// #965: our gateway serves every stored attendee order and no erased one. Only a
// server that owns an attendee batch edits the list: a dev server's key is blank.
const tickGateway = () => {
  if (!getAttendeeStamper()) return;
  tickOrderGateway().catch((err) => console.warn("[order-gateway] reconcile failed:", (err as Error).message));
};
setTimeout(tickGateway, 3 * 60_000).unref();
setInterval(tickGateway, 5 * 60_000).unref();
// #1032: keep the latest site runtime release in memory for the route and health.
const refreshSiteRuntime = () => { void siteRuntimeReleases.get(0); };
setTimeout(refreshSiteRuntime, 30_000).unref();
// Published websites' events and event pages' details are kept a day. Read soon after a start and twice a
// day after, so no page is ever so quiet that its next visitor waits for Swarm. Not on a dev server.
const keepPagesReady = async () => {
  try {
    console.log(`[pages] kept ready: events of ${await refreshSiteEventsLists()} website(s), details of ${await refreshEventDetails()} event page(s)`);
  } catch (err) {
    console.warn("[pages] keeping pages ready failed:", (err as Error).message);
  }
};
if (process.env.DIRECTORY_PUBLISH !== "off") {
  setTimeout(() => void keepPagesReady(), 60_000).unref();
  setInterval(() => void keepPagesReady(), 12 * 60 * 60_000).unref();
}
setInterval(refreshSiteRuntime, SITE_RUNTIME_REFRESH_MS).unref();
// #546: store paid orders whose store failed at fulfilment, and delete unpaid
// holds past their day.
setInterval(() => {
  sweepHeldOrders();
  retryPaidHeldOrders().catch((err) => console.warn("[attendee-batch] held-order retry failed:", (err as Error).message));
  // Ticket receipts: store boxes whose first upload failed, and drop records no longer
  // owed (unpaid requests, boxes the attendee batch has erased). The sweep first, so a
  // box erased before it was stored is dropped rather than retried.
  try {
    sweepHoldings(isOrderErased);
  } catch (err) {
    console.warn("[holding] sweep failed:", (err as Error).message);
  }
  retryUnstoredHoldings().catch((err) => console.warn("[holding] retry failed:", (err as Error).message));
}, 60_000).unref();
// A line in the journal each time a health check turns red or green, so a page
// from the uptime monitor can be traced after the alarm has cleared. Two minutes
// in, so the boot probes (every 60 s from start) have answered once.
const noteAlarms = createAlarmLog();
const watchAlarms = () => {
  try {
    noteAlarms(healthReport());
  } catch (err) {
    console.warn("[alarm] health report failed:", (err as Error).message);
  }
};
setTimeout(() => {
  watchAlarms();
  setInterval(watchAlarms, 60_000).unref();
}, 2 * 60_000).unref();

/**
 * Graceful shutdown.
 *
 * `docker compose up -d server` sends SIGTERM and waits before killing. Without
 * a handler the process vanishes mid-broadcast and the only record of it is
 * reconstructed at the NEXT boot — fine when the container comes straight back,
 * wrong when it does not: an organiser is left looking at "Sending" forever,
 * `/api/health` says nothing, and there is no resume button, because nothing has
 * run to say the job died.
 *
 * So the truth is written at the moment of death, and `reconcileOnBoot` remains
 * as the belt to this braces — it has to produce the same outcome for a kill -9,
 * an OOM or a power cut, where no handler ever runs.
 */
const SHUTDOWN_SALES_MS = 45_000;
let shuttingDown = false;
function shutdown(signal: string): void {
  if (shuttingDown) return;
  shuttingDown = true;
  stopTakingSales();
  console.log(`[shutdown] ${signal} — stopping the broadcast worker`);
  // First: no new chunks, and abort whatever is in flight. `finishJob` fires
  // each job's AbortController, so a send stops at its next group rather than
  // being cut off mid-request.
  stopDrainWorker();
  for (const job of recordShutdown()) settleReservation(job);
  flushPacing();
  // Before the wait too: the container may be killed during it.
  void flushStoredAddresses();
  // A paid sale is finished before the exit: Stripe has its 200 and nothing would run it again.
  // The container's grace period must be longer than this for the whole wait to happen
  // (`stop_grace_period`); cut short, the sale is on the `unfinishedSales` alarm.
  void waitForFulfilments(SHUTDOWN_SALES_MS).then((left) => {
    if (left) console.error(`[shutdown] ${left} paid sale(s) still not finished - see /api/ops/unfinished-sales`);
    // The requests still in flight note what they stored as they finish; the list's
    // last write is sealed after them, so the exit waits for it (the backstop bounds it).
    server.close(() => void flushStoredAddresses().finally(() => process.exit(0)));
    // Backstop: never hang past the container's grace period holding open a
    // keep-alive connection. The records above are already on disk by here.
    setTimeout(() => process.exit(0), 5_000).unref();
  });
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
// Surfaces a missing SES credential at boot rather than leaving it to be found
// by the first buyer whose ticket never arrived. Non-fatal by design.
checkEmailProviderConfig();
checkMarketingSenderConfig();
startDomainLiveNotices();
startDomainPoller();
// Fail fast on a bad event-contract config. Deliberately NOT inside a catch:
// every runtime reader of this config sits behind a handler that fails open or
// logs-and-continues (correct for a flaky RPC, wrong for a typo), so this is
// the only place a misconfiguration can still stop the process.
assertEventContractConfig();
assertAccountChainConfig();

void logSponsorReadiness();
// The directory. Now: one strict read of its pointer feed, which the display
// then serves from, and the first snapshot of a feed generation nobody has
// written. Every 30 minutes: a full reconcile, which heals snapshot drift (edits,
// expired events, a lost incremental trigger) from the server's registrations
// and, after this process's first one, writes only when something changed. Under DIRECTORY_PUBLISH=off (dev)
// neither runs: the process reads the directory and never rebuilds it.
startSnapshotMaintenance();
// Organiser takings sit on a manual payout schedule and are released after each
// event by this sweep. If it stops running, no organiser gets paid — and funds
// eventually breach Stripe's hold ceiling — so its absence is a production alarm,
// not a degraded feature. See docs/PAYOUTS.md.
startPayoutReleaseJob();
startPendingRefundRetryJob(liveRefundGateway);
startCancellationRefundJob(liveCancellationRefundDeps);
// Postage batches and the paymaster deposit both fail SILENTLY and both are
// readable from here, so they are polled in the background and served from cache
// — /api/health must stay instant even when the bee or the RPC is the thing that
// is broken (#421, #522).
startHealthProbes();
// Every 10 min, and once now so `scan.<parent>` has a build before eth.limo asks.
startScannerProbe();
startSignInWindowProbe();
// Broadcast recipients are encrypted at rest under a key held only in the
// process that wrote them, so a restart leaves ciphertext nobody can open. Wipe
// it, mark the jobs that were in flight `died`, and hand back their daily-cap
// reservations — a reservation left standing for a job that will never finish
// locks the organiser out of resuming it for 24 hours.
for (const job of reconcileOnBoot()) settleReservation(job);
startDrainWorker();
// Social counts are computed on demand and, from here, also PUBLISHED to feeds
// the indexer owns (#312) — so a count survives this server being unreachable
// and the participant registry becomes rebuildable by someone who is not us.
// Inert without SOCIAL_INDEXER_PRIVATE_KEY; the served tally is unaffected.
startEvidencePublisher();
// Referral confirmations and cohort badges are signed Swarm records, not server
// state (#476) — this only checks that the campaign key derives the address
// clients read, and refuses to write anywhere else if it does not.
// Inert without CAMPAIGN_ISSUER_PRIVATE_KEY: confirmations answer 503.
startCampaignIssuer();
// A referee's armed referral is confirmed the moment Stripe verifies them.
onStripeVerified((address) => void confirmArmedReferral(address));
// Load the name-targets ledger now, not on the first name lookup, so an unreadable
// file alarms in the boot log and on /api/health from the first second.
{
  const names = nameTargetsHealth();
  console.log(`[startup] name targets: ${names.count} built${names.ok ? "" : " - ALARM, see /api/health nameTargets"}`);
}
// The Etherna relay ledger (#912): loaded now so its warm-up runs from boot and an
// unreadable file alarms at once; the sweep settles and moves entries in every mode.
startRelayLedgerSweep();
// The stored-address list retries any file that did not reach the disk.
startStoredAddresses();
// Does Etherna still build the level-1 trees our bee builds? Asked once, a minute in.
startLevel1Canary();
{
  const f = ethernaFailoverHealth();
  console.log(`[startup] etherna failover: ${f.mode}${f.ok ? "" : " - ALARM, see /api/health ethernaFailover"}`);
}
