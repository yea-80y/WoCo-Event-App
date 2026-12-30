import { Hono } from "hono";
import { streamText } from "hono/streaming";
import type { Hex0x, CreateEventV3Request, UpdateEventMetaRequest, EventDirectoryEntry } from "@woco/shared";
import { isValidXWingPublicKey } from "@woco/shared/crypto/xwing";
import { FEATURES, BUYER_FEE_FLOOR_PCT, COVER_FEE_RATES, EVENT_GONE, EVENT_TEXT_LIMITS, MIN_TICKET_PRICE, ticketPriceMeetsMinimum, geoWithinSizeLimit, eventHasPlace, EVENT_PLACE_REQUIRED } from "@woco/shared";
import type { AppEnv } from "../types.js";
import { requireAuth, requireAuthEvenIfBlocked } from "../middleware/auth.js";
import { cancellationGate, withCancellation } from "../lib/event/cancellations.js";
import { accountVerdict, eventRefusal, listRefusal, showable, withTakedown } from "../lib/takedown/gate.js";
import { canonicalId } from "../lib/takedown/store.js";
import { readEventDetails } from "../lib/event/event-details.js";
import { createEventV2, getEvent, getEventForOwner, resolveOwnEventLocally, listEvents, getCreatorEvents, isOrganiserTrusted, updateEventMetadata, deleteEventIfNoOrders, type EventMetaUpdates } from "../lib/event/service.js";
import { DeleteBlockedError } from "../lib/event/delete-safety.js";
import { AccountKeysChangedError, AccountKeysUnavailableError } from "../lib/keyring/event-keys.js";
import { setListed } from "../lib/event/listing-state.js";
import { feedSignerRecordHealth, getRecordedFeedSigner, isFeedSignerStoreError } from "../lib/event/feed-signer-record.js";
import { cardFromFeed, scheduleSnapshotRebuild } from "../lib/event/directory-snapshot.js";
import { getOrganiserNonce, getActiveChainId, getWoCoEventAddress, getDefaultEventContract } from "../lib/chain/event-contract.js";
import { OrganiserKeyRequiredError } from "../lib/chain/sponsor-wallet.js";
import { checkOrganiserKeyBinding } from "../lib/event/organiser-key.js";
import { AccountKeyRuleError, registerUnderAccountKey } from "../lib/event/account-key-rule.js";
import { registrationEnd } from "../lib/event/registration-end.js";
import { ledgerTraits } from "@woco/shared/ticket/ledger-traits";
import { registerSeriesExactlyOnce } from "../lib/event/register-once.js";
import { RegistrationRebindError, RegistryUnreadableError } from "../lib/event/onchain-registry.js";
import { downloadFromBytes, uploadToBytes } from "../lib/swarm/bytes.js";
import { whitelistHashes } from "../lib/swarm/whitelist.js";
import { batchForDeploy, PlatformBatchUnavailable } from "../lib/etherna/batch-router.js";
import { routeSave } from "../lib/etherna/failover.js";
import type { SeriesManifestBlob, SignedManifestV2 } from "@woco/shared";
import { manifestV2Digest, validateSignedManifestV2, bytesToHex0x, editionBodiesFromCommon, MAX_EDITIONS_PER_EVENT } from "@woco/shared";
import { checkSeatedSeries } from "../lib/seating/seated-series.js";
import { verifyAndPinIssuerBinding } from "../lib/issuer/binding.js";
import { deleteStripeAccount, getStripeAccount, syncStripeVerdict } from "../lib/stripe/accounts.js";
import { currencyAllowedFor } from "../lib/stripe/currency-policy.js";
import { getStripe } from "../lib/stripe/client.js";
import { isOwnPublicApiUrl, sanitisePublicApiUrl } from "../lib/url/public-api-url.js";
import { isValidSeriesId } from "../lib/swarm/topics.js";
import { issueJoinedBadge } from "../lib/campaign/badges.js";
import { clientIp } from "../lib/http/client-ip.js";
import { SWARM_READ_MAX_BYTES, readCappedJson, readPrefix } from "../lib/http/read-capped.js";
import { failureSentence } from "../lib/http/error-class.js";
import { orderFieldsRefusal } from "../lib/event/order-fields.js";
import { saleBoundsRefusal } from "../lib/event/series-window.js";
import { END_DATE_PAST_SALES_CLOSE } from "../lib/event/end-date-guard.js";
import { servesAsPage } from "../lib/swarm/page-shaped.js";
import { refuseUnlessVerifiedOrganiser } from "../lib/stripe/verification.js";
const events = new Hono<AppEnv>();

// ---------------------------------------------------------------------------
// Public read rate limiter — 200 req/min per IP.
// Preview mode fires one request per event (up to ~20 concurrent); deployed
// sites use the bundled events-full endpoint so this budget is ample.
// ---------------------------------------------------------------------------
const readRateMap = new Map<string, number[]>();
const READ_RATE_LIMIT  = 200;
const READ_RATE_WINDOW = 60_000;


function checkReadRate(ip: string): boolean {
  const now = Date.now();
  const recent = (readRateMap.get(ip) ?? []).filter((t) => now - t < READ_RATE_WINDOW);
  if (recent.length >= READ_RATE_LIMIT) return false;
  recent.push(now);
  readRateMap.set(ip, recent);
  return true;
}

/** True when an event has definitively ended. Uses endDate if present and valid, falls back to startDate. */
function isPastEntry(e: EventDirectoryEntry, now: number): boolean {
  const raw = (e.endDate && e.endDate.length > 0) ? e.endDate : e.startDate;
  const ts = new Date(raw).getTime();
  return !isNaN(ts) && ts < now;
}

// GET /api/events - public listing (served from in-memory cache, backed by Swarm directory)
// ?filter=upcoming (default) | past | all
events.get("/", async (c) => {
  if (!checkReadRate(clientIp(c))) return c.json({ ok: false, error: "Rate limit exceeded" }, 429);
  const unchecked = listRefusal();
  if (unchecked) return c.json(unchecked.body, unchecked.status);
  try {
    // Asked on every answer: the snapshot kept in memory may be from before a takedown.
    const all = (await listEvents()).filter(showable);
    const filter = c.req.query("filter") ?? "all";
    const now = Date.now();
    const data = filter === "all" ? all : all.filter((e) => isPastEntry(e, now) === (filter === "past"));
    return c.json({ ok: true, data });
  } catch (err) {
    console.error("[api] listEvents error:", err);
    return c.json({ ok: false, error: "Failed to list events" }, 500);
  }
});

// GET /api/events/organiser-nonce/:address — active chain nonce for the given address
// Must be registered before /:id to avoid "organiser-nonce" matching as an eventId.
events.get("/organiser-nonce/:address", async (c) => {
  const address = c.req.param("address").toLowerCase();
  const chainId = getActiveChainId();
  try {
    const nonce = await getOrganiserNonce(address, chainId);
    return c.json({
      ok: true,
      data: {
        address,
        nonce: nonce.toString(),
        chainId,
        contractAddress: getWoCoEventAddress(chainId),
      },
    });
  } catch (err) {
    console.error("[api] getOrganiserNonce error:", err);
    return c.json({ ok: false, error: "Failed to read organiser nonce" }, 500);
  }
});

// GET /api/events/mine — authenticated, returns caller's events from creator index.
// Unlisted events still appear because the creator index is never trimmed by
// the unlist operation — only the global directory is.
// Must be registered BEFORE /:id to prevent "mine" being treated as an eventId.
events.get("/mine", requireAuthEvenIfBlocked, async (c) => {
  const parentAddress = (c.get("parentAddress") as string).toLowerCase();
  try {
    const creatorEntries = await getCreatorEvents(parentAddress);
    const seen = new Set<string>();
    const merged = creatorEntries.filter(e => { if (seen.has(e.eventId)) return false; seen.add(e.eventId); return true; });

    const filter = c.req.query("filter") ?? "all";
    const now = Date.now();
    const data = filter === "all" ? merged : merged.filter((e) => isPastEntry(e, now) === (filter === "past"));

    return c.json({ ok: true, data: data.map((e) => withTakedown(withCancellation(e))) });
  } catch (err) {
    console.error("[api] getCreatorEvents error:", err);
    return c.json({ ok: false, error: "Failed to list events" }, 500);
  }
});

// GET /api/events/by-creator/:address — PUBLIC (unauthenticated) organiser history.
// Powers the "past + upcoming events" log on an organiser's profile page. Reads the
// per-creator index (never trimmed by unlist), so attendees see the organiser's full
// catalogue, not just what's in the global discovery snapshot. Must be registered
// BEFORE /:id so "by-creator" isn't matched as an eventId.
events.get("/by-creator/:address", async (c) => {
  if (!checkReadRate(clientIp(c))) return c.json({ ok: false, error: "Rate limit exceeded" }, 429);
  const address = c.req.param("address").toLowerCase();
  const unchecked = listRefusal();
  if (unchecked) return c.json(unchecked.body, unchecked.status);
  if (accountVerdict(address) !== "open") return c.json({ ok: true, data: [] });
  try {
    const entries = (await getCreatorEvents(address)).filter(showable);
    const seen = new Set<string>();
    const merged = entries.filter(e => { if (seen.has(e.eventId)) return false; seen.add(e.eventId); return true; });
    const filter = c.req.query("filter") ?? "all";
    const now = Date.now();
    const data = filter === "all" ? merged : merged.filter((e) => isPastEntry(e, now) === (filter === "past"));
    return c.json({ ok: true, data: data.map(withCancellation) });
  } catch (err) {
    console.error("[api] getCreatorEvents (public) error:", err);
    return c.json({ ok: false, error: "Failed to list events" }, 500);
  }
});

// GET /api/events/:id - public detail
events.get("/:id", async (c) => {
  if (!checkReadRate(clientIp(c))) return c.json({ ok: false, error: "Rate limit exceeded" }, 429);
  const eventId = c.req.param("id");
  const removed = eventRefusal(eventId);
  if (removed) return c.json(removed.status === 410 ? { ...removed.body, code: EVENT_GONE } : removed.body, removed.status);
  // Phase B carrier: the caller may pass the organiser's content-feed-signer
  // (?signer=) when it navigated from a directory/site entry that already has it —
  // resolves skipAutoList events that aren't in the global directory.
  const signerHint = c.req.query("signer");
  const validHint = signerHint && /^0x[0-9a-fA-F]{40}$/.test(signerHint) ? signerHint.toLowerCase() : undefined;
  try {
    // Kept ready (event-details.ts). A client-supplied signer only ever decides a display-only
    // read of an event this server recorded no signer for, kept per (event, signer).
    const read = await readEventDetails(eventId, validHint);
    if (read.status === "error") return c.json({ ok: false, error: "Failed to get event" }, 500);
    const event = read.data;
    if (!event) return c.json({ ok: false, error: "Event not found" }, 404);
    // #644: the server's record of a cancellation wins over the feed's field.
    return c.json({ ok: true, data: withCancellation(event) });
  } catch (err) {
    console.error("[api] getEvent error:", err);
    return c.json({ ok: false, error: "Failed to get event" }, 500);
  }
});

// GET /api/events/:id/owned — authenticated organiser read of one of OWN events.
// The public GET /:id can only resolve an unlisted client-signed event from a
// client-supplied ?signer. Here the caller is authenticated, so the signer comes
// from their own creator index instead — trusted, server-resolved, no client input.
// No 403: the feed is the same public event data GET /:id serves (private order
// data lives behind /orders); the dashboard keeps its own organiser-mismatch UX.
events.get("/:id/owned", requireAuthEvenIfBlocked, async (c) => {
  const eventId = c.req.param("id");
  const parentAddress = c.get("parentAddress") as string;
  try {
    const event = await getEventForOwner(eventId, parentAddress);
    if (!event) return c.json({ ok: false, error: "Event not found" }, 404);
    return c.json({ ok: true, data: withTakedown(withCancellation(event)) });
  } catch (err) {
    console.error("[api] getOwnedEvent error:", err);
    return c.json({ ok: false, error: "Failed to get event" }, 500);
  }
});

// POST /api/events — authenticated, creates event + manifests on Swarm (v2)
// Streams NDJSON progress events; final line is the result.
events.post("/", requireAuth, async (c) => {
  const body = c.get("body") as unknown as CreateEventV3Request;
  const parentAddress = c.get("parentAddress") as string;

  const { event: ev, series, image, encryptionPublicKey, orderFields, claimMode, skipAutoList, creatorFeedSigner, gatewayUrl } = body;

  // The organiser's X-Wing order key (#642): exactly 1216 bytes of hex. The
  // server publishes it as its own chunk; it never trusts a ref from the client.
  if (encryptionPublicKey !== undefined
      && (typeof encryptionPublicKey !== "string" || !/^[0-9a-f]{2432}$/.test(encryptionPublicKey)
        || !isValidXWingPublicKey(new Uint8Array(Buffer.from(encryptionPublicKey, "hex"))))) {
    // A key buyers cannot seal to would make every sale of this event refund.
    return c.json({ ok: false, error: "encryptionPublicKey must be a valid 1216-byte X-Wing key in lowercase hex" }, 400);
  }

  if (!ev?.title || !ev?.startDate || !ev?.endDate) {
    return c.json({ ok: false, error: "Missing event title or dates" }, 400);
  }
  const fieldsRefusal = orderFieldsRefusal(orderFields);
  if (fieldsRefusal) return c.json({ ok: false, error: fieldsRefusal }, 400);
  if (!series?.length) {
    return c.json({ ok: false, error: "At least one ticket series required" }, 400);
  }
  if (!image) {
    return c.json({ ok: false, error: "Missing image" }, 400);
  }
  if (ev.tags !== undefined) {
    if (!Array.isArray(ev.tags) || ev.tags.length > 32
        || ev.tags.some((t) => !t || typeof t.type !== "string" || typeof t.value !== "string" || t.value.length > 128)) {
      return c.json({ ok: false, error: "tags must be an array (max 32) of {type, value} with value ≤ 128 chars" }, 400);
    }
  }
  if (ev.geo !== undefined) {
    if (typeof ev.geo !== "object" || ev.geo === null || Array.isArray(ev.geo)) {
      return c.json({ ok: false, error: "geo must be an object" }, 400);
    }
    if (!geoWithinSizeLimit(ev.geo)) {
      return c.json({ ok: false, error: "geo too large (max 1KB serialised)" }, 400);
    }
  }
  if (!eventHasPlace(ev.geo)) return c.json({ ok: false, error: EVENT_PLACE_REQUIRED }, 400);
  // Shape-check every series id BEFORE any message interpolates one. The id is
  // browser-invented and lands verbatim in feed topic strings whose last segment
  // is the page suffix, so a "/" in it addresses another series' page (#197).
  const seenSeriesIds = new Set<string>();
  for (const s of series) {
    if (!isValidSeriesId(s.seriesId)) {
      return c.json({
        ok: false,
        error: "Each seriesId must be 8-64 characters of lowercase letters, digits or hyphens",
      }, 400);
    }
    // Namespacing outside the event cannot separate two series that share an id
    // INSIDE it — they collide with each other on every per-series feed.
    if (seenSeriesIds.has(s.seriesId)) {
      return c.json({ ok: false, error: `Duplicate seriesId in this event: ${s.seriesId}` }, 400);
    }
    seenSeriesIds.add(s.seriesId);
    const boundsRefusal = saleBoundsRefusal(s);
    if (boundsRefusal) {
      return c.json({ ok: false, error: `Series ${s.seriesId}: ${boundsRefusal}` }, 400);
    }
  }
  // Every edition is a Merkle leaf the server hashes, whichever shape it arrives in
  // (a compact `editionCommon` is a few bytes): bounded before anything else runs.
  if (series.some((s) => !Number.isSafeInteger(s.totalSupply) || s.totalSupply < 1)) {
    return c.json({ ok: false, error: "Each ticket type needs a whole number of tickets, at least 1" }, 400);
  }
  const totalEditions = series.reduce((n, s) => n + s.totalSupply, 0);
  if (totalEditions > MAX_EDITIONS_PER_EVENT) {
    return c.json({ ok: false, error: `An event can have at most ${MAX_EDITIONS_PER_EVENT.toLocaleString("en-GB")} tickets` }, 400);
  }

  for (const s of series) {
    // The bodies the manifest commits to: listed, or one body without its number
    // that the server rebuilds (editionBodiesFromCommon) - never both.
    if (!s.signedManifest || (s.editionBodies === undefined) === (s.editionCommon === undefined)
        || (s.editionBodies !== undefined && !s.editionBodies.length)) {
      return c.json({ ok: false, error: `Series ${s.seriesId}: missing signedManifest, or not exactly one of editionBodies and editionCommon` }, 400);
    }
    // Closed-schema dispatch: a legacy `woco.manifest.v1` payload fails HERE,
    // whole, with a nameable error — the v1 cutoff on the live create rail.
    // (Full signature verification runs in createEventV2; this shape pass is
    // what lets the issuer-binding check below compare identities safely.)
    if (!validateSignedManifestV2(s.signedManifest)) {
      return c.json({ ok: false, error: `Series ${s.seriesId}: signedManifest is not a valid woco.manifest.v2` }, 400);
    }
    // The approvals feature went with the v1 claim rail. Reject rather than
    // silently drop: an organiser who set this flag expects a review queue
    // that no longer exists, and must hear that at publish time.
    if ((s as { approvalRequired?: unknown }).approvalRequired) {
      return c.json(
        { ok: false, error: `Series ${s.seriesId}: approval-required claims are no longer supported` },
        400,
      );
    }
    // Defence-in-depth — mirror FEATURES gates so an old client (or direct API
    // hit) can't bypass the UI and ship a free event. A paid series must set a
    // price and enable at least one payment rail; Stripe is no longer mandatory
    // (crypto-only events are allowed — see docs/EVENT_CREATION_ANTI_ABUSE.md).
    if (!FEATURES.freeEventsAllowed) {
      if (!s.payment || !s.payment.price || parseFloat(s.payment.price) <= 0) {
        return c.json({ ok: false, error: `Series ${s.seriesId}: free events are not allowed — set a price` }, 400);
      }
      if (!ticketPriceMeetsMinimum(s.payment.price)) {
        return c.json({ ok: false, error: `Series ${s.seriesId}: the minimum ticket price is ${MIN_TICKET_PRICE}.00` }, 400);
      }
      if (!s.payment.stripeEnabled && !s.payment.cryptoEnabled) {
        return c.json({ ok: false, error: `Series ${s.seriesId}: enable a payment method (card or crypto)` }, 400);
      }
    }
    if (!FEATURES.cryptoPaymentsAllowed && s.payment?.cryptoEnabled) {
      return c.json({ ok: false, error: `Series ${s.seriesId}: crypto payments are not allowed` }, 400);
    }
    if (s.payment?.feePassedToCustomer && typeof s.payment.buyerFeePercent === "number"
        && s.payment.buyerFeePercent < BUYER_FEE_FLOOR_PCT) {
      return c.json({ ok: false, error: `Series ${s.seriesId}: buyer fee must be ≥ ${BUYER_FEE_FLOOR_PCT}%` }, 400);
    }
    // "Cover the fees" publishes with today's rates and nothing else: checkout
    // recomputes from the stored copy, so stale or edited rates must not land.
    if (s.payment?.coverFees !== undefined) {
      const r = s.payment.coverFees;
      if (s.payment.feePassedToCustomer !== true || s.payment.buyerFeePercent !== undefined
          || r?.stripeBp !== COVER_FEE_RATES.stripeBp || r.stripeFixedMinor !== COVER_FEE_RATES.stripeFixedMinor
          || r.radarMinor !== COVER_FEE_RATES.radarMinor) {
        return c.json({ ok: false, error: `Series ${s.seriesId}: booking fee settings are out of date - reload the page and publish again` }, 400);
      }
    }
    // Pricing currency must match the organiser's Stripe payout currency, or
    // Stripe silently converts every sale and bills the organiser the FX fee
    // (#84). Server-side as well as in the picker: the UI restriction is a
    // convenience, this is the rule. Fail-open when the account's default is
    // not known yet — see lib/stripe/currency-policy.ts.
    if (s.payment?.stripeEnabled && s.payment.currency) {
      const verdict = currencyAllowedFor(parentAddress.toLowerCase(), s.payment.currency);
      if (!verdict.allowed) {
        return c.json(
          { ok: false, error: `Series ${s.seriesId}: ${verdict.reason}`, code: "CURRENCY_NOT_ALLOWED",
            data: { defaultCurrency: verdict.defaultCurrency } },
          400,
        );
      }
    }
  }

  // The issuer binding: proof of possession over the VERIFIED parent, checked
  // and pinned before anything is created (#345 class — a replayed foreign
  // manifest must not get a foreign issuer recorded against this account).
  // Pinning before the Stripe gate is deliberate: the binding is a durable,
  // idempotent fact about the account, true whether or not this create
  // proceeds. See lib/issuer/binding.ts for every rule enforced here.
  {
    const verdict = verifyAndPinIssuerBinding(
      parentAddress,
      (body as { issuerBinding?: unknown }).issuerBinding,
      series.map((s) => s.signedManifest.body.issuer),
      "event-create",
    );
    if (!verdict.ok) {
      return c.json({ ok: false, error: verdict.error }, 400);
    }
  }

  // Stripe verification gate: live-check charges_enabled directly from Stripe
  // so a stale local cache can never let an unverified account publish.
  const hasStripeSeries = series.some((s) => s.payment?.stripeEnabled);
  if (hasStripeSeries) {
    const stripeRecord = getStripeAccount(parentAddress.toLowerCase());
    if (!stripeRecord) {
      return c.json({
        ok: false,
        error: "Complete Stripe account setup before publishing paid events. Go to Dashboard → Payments to connect Stripe.",
      }, 403);
    }
    try {
      const s = getStripe();
      const account = await s.accounts.retrieve(stripeRecord.stripeAccountId);
      syncStripeVerdict(parentAddress.toLowerCase(), stripeRecord.stripeAccountId, account);
      if (!account.charges_enabled) {
        return c.json({
          ok: false,
          error: "Your Stripe account is not yet verified. Complete identity verification in Dashboard → Payments.",
        }, 403);
      }
    } catch (err: any) {
      if (err?.statusCode === 404 || err?.code === "resource_missing") {
        deleteStripeAccount(parentAddress.toLowerCase());
        return c.json({
          ok: false,
          error: "Complete Stripe account setup before publishing paid events. Go to Dashboard → Payments to connect Stripe.",
        }, 403);
      }
      console.error("[stripe-gate] Failed to verify account:", err);
      return c.json({ ok: false, error: "Could not verify Stripe account status. Please try again." }, 503);
    }
  }

  // Rebuild compact series' bodies, and check every series' seating against its
  // manifest (a plan read per seated series: after the Stripe gate, so only an
  // organiser who may sell causes one). The edition count was bounded up front.
  const fullSeries: Parameters<typeof createEventV2>[0]["series"] = [];
  for (const s of series) {
    const editionBodies = s.editionBodies ?? editionBodiesFromCommon(s.editionCommon, s.totalSupply);
    if (!editionBodies) {
      return c.json({ ok: false, error: `Series ${s.seriesId}: editionCommon is not a valid edition body` }, 400);
    }
    const seated = await checkSeatedSeries({
      totalSupply: s.totalSupply,
      manifestBody: s.signedManifest.body,
      ...(s.seating !== undefined ? { seating: s.seating } : {}),
      ...(s.payment ? { payment: s.payment } : {}),
    });
    if (seated.kind === "refused") {
      return c.json({ ok: false, error: `Series ${s.seriesId}: ${seated.error}` }, seated.status);
    }
    const { editionCommon: _common, editionBodies: _bodies, seating, ...rest } = s;
    fullSeries.push({ ...rest, editionBodies, ...(seated.kind === "seated" && seating ? { seating } : {}) });
  }

  let imageData: Uint8Array;
  try {
    const raw = image.includes(",") ? image.split(",")[1] : image;
    imageData = Uint8Array.from(atob(raw), (ch) => ch.charCodeAt(0));
  } catch {
    return c.json({ ok: false, error: "Invalid image data" }, 400);
  }

  const eventId = crypto.randomUUID();

  // Phase B: the client-owned content-feed signer (the user's, derived from their
  // root login secret). Optional — absent ⇒ legacy platform-signed event feed.
  // Normalised to lowercase 0x; only a well-formed address is accepted (a bad
  // value would just make the SOC unresolvable, but reject early for clarity).
  let feedSigner: Hex0x | undefined;
  if (creatorFeedSigner) {
    if (!/^0x[0-9a-fA-F]{40}$/.test(creatorFeedSigner)) {
      return c.json({ ok: false, error: "Invalid creatorFeedSigner address" }, 400);
    }
    feedSigner = creatorFeedSigner.toLowerCase() as Hex0x;
  }

  // Escrow enforcement: untrusted organisers must use escrow for paid series.
  const hasPaidSeries = series.some((s) => s.payment);
  if (hasPaidSeries) {
    const trusted = await isOrganiserTrusted(parentAddress);
    if (!trusted) {
      for (const s of series) {
        if (s.payment) s.payment.escrow = true;
      }
    }
  }

  return streamText(c, async (stream) => {
    try {
      const result = await createEventV2({
        eventId,
        title: ev.title,
        ...(ev.tagline ? { tagline: ev.tagline } : {}),
        description: ev.description || "",
        startDate: ev.startDate,
        endDate: ev.endDate,
        location: ev.location || "",
        ...(ev.tags?.length ? { tags: ev.tags } : {}),
        ...(ev.geo ? { geo: ev.geo } : {}),
        creatorAddress: parentAddress.toLowerCase() as Hex0x,
        issuer: body.issuerBinding.issuer,
        imageData,
        series: fullSeries,
        encryptionPublicKey,
        orderFields,
        claimMode,
        skipAutoList: !!skipAutoList,
        ...(feedSigner ? { creatorFeedSigner: feedSigner } : {}),
        ...(typeof gatewayUrl === "string" ? { gatewayUrl } : {}),
        onProgress: (p) => stream.writeln(JSON.stringify(p)),
      });

      // Client-signed events: return the assembled feed so the client signs it as
      // a SOC (the server has no key). Legacy events were already platform-written.
      stream.writeln(JSON.stringify({
        type: "done",
        ok: true,
        data: { eventId: result.eventId, ...(feedSigner ? { eventFeed: result } : {}) },
      }));

      // Publishing an event is a "first meaningful action" — cohort badge.
      void issueJoinedBadge(parentAddress);
    } catch (err) {
      console.error("[api] createEventV2 error:", err);
      // The feed-signer store names a `.data` file in its errors: that is for the
      // log (and /api/health), not the organiser.
      const message = isFeedSignerStoreError(err)
        ? "Publishing is paused while the server is repaired. Nothing was created - please try again later."
        : err instanceof Error ? err.message : "Failed to create event";
      const code =
        err instanceof PlatformBatchUnavailable || err instanceof AccountKeysChangedError || err instanceof AccountKeysUnavailableError
          ? { code: err.code }
          : {};
      stream.writeln(JSON.stringify({ type: "error", ok: false, error: message, ...code }));
    }
  });
});

// POST /api/events/:id/update-meta — authenticated, creator-only.
// Edits event-LEVEL metadata only; series/payment data is manifest-committed and
// on-chain anchored, never editable here. Phase B (client-owned feed): the server
// patches the platform directory entries and returns the merged feed for the
// client to re-sign — it never writes the client's SOC.
const MAX_EVENT_IMAGE_BYTES = 8 * 1024 * 1024;
const IMAGE_UPLOAD_FAILED = "Image upload failed";

events.post("/:id/update-meta", requireAuth, async (c) => {
  const eventId = c.req.param("id");
  const parentAddress = (c.get("parentAddress") as string).toLowerCase();
  const body = c.get("body") as UpdateEventMetaRequest;

  const updates: EventMetaUpdates = {};
  let storeImage: (() => Promise<string>) | undefined;
  for (const field of Object.keys(EVENT_TEXT_LIMITS) as (keyof typeof EVENT_TEXT_LIMITS)[]) {
    const v = body[field];
    if (v === undefined) continue;
    if (typeof v !== "string") return c.json({ ok: false, error: `${field} must be a string` }, 400);
    const trimmed = v.trim();
    if (trimmed.length > EVENT_TEXT_LIMITS[field]) {
      return c.json({ ok: false, error: `${field} too long (max ${EVENT_TEXT_LIMITS[field]} chars)` }, 400);
    }
    if (field === "title" && trimmed.length === 0) {
      return c.json({ ok: false, error: "title cannot be empty" }, 400);
    }
    updates[field] = trimmed;
  }
  for (const field of ["startDate", "endDate"] as const) {
    const v = body[field];
    if (v === undefined) continue;
    if (typeof v !== "string" || isNaN(new Date(v).getTime())) {
      return c.json({ ok: false, error: `${field} must be a valid date` }, 400);
    }
    updates[field] = v;
  }

  if (body.image !== undefined) {
    // Stored and listed on our gateway: the same verified organiser a site's pictures ask for,
    // so a caller who wrote an event feed of their own cannot store bytes through it.
    const refusal = await refuseUnlessVerifiedOrganiser(
      parentAddress,
      "Event pictures are for Stripe-verified organisers. Complete identity verification in Dashboard → Payments, then try again.",
    );
    if (refusal) return c.json(refusal, 403);
    if (typeof body.image !== "string") return c.json({ ok: false, error: "image must be a string" }, 400);
    let imageData: Uint8Array;
    try {
      const raw = body.image.includes(",") ? body.image.split(",")[1] : body.image;
      imageData = Uint8Array.from(atob(raw), (ch) => ch.charCodeAt(0));
    } catch {
      return c.json({ ok: false, error: "Invalid image data" }, 400);
    }
    if (imageData.length === 0 || imageData.length > MAX_EVENT_IMAGE_BYTES) {
      return c.json({ ok: false, error: "Image must be under 8 MB" }, 400);
    }
    // Listed on our gateway once stored, which serves a manifest root as a page.
    if (servesAsPage(imageData)) {
      return c.json({ ok: false, error: "That file isn't a picture. Choose a JPEG, PNG, WebP, GIF or SVG image." }, 400);
    }
    const bytes = imageData;
    // Run by the edit only once the caller is known to own the event and the edit is valid:
    // stored before that, anyone signed in could have bytes stored and listed on the gateway.
    storeImage = async () => {
      try {
        // Same batch routing as create — the event's batch, never a purchase trigger —
        // with the Etherna failover (#912).
        const selection = routeSave(() =>
          batchForDeploy({
            ownerAddress: parentAddress,
            gatewayUrl: typeof body.gatewayUrl === "string" ? body.gatewayUrl : "",
            deployType: "event",
          }),
        );
        const imageHash = await uploadToBytes(bytes, selection, { failover: { parent: parentAddress } });
        await whitelistHashes([imageHash]).catch((err) =>
          console.warn("[event] edit-image whitelist failed (non-critical):", err));
        return imageHash;
      } catch (err) {
        if (err instanceof PlatformBatchUnavailable) throw err;
        console.error("[api] update-meta image upload failed:", err);
        throw new Error(IMAGE_UPLOAD_FAILED);
      }
    };
  }

  if (body.tags !== undefined) {
    if (!Array.isArray(body.tags) || body.tags.some((t) => !t || typeof t.type !== "string" || typeof t.value !== "string" || t.value.length > 128)) {
      return c.json({ ok: false, error: "tags must be an array of {type, value} with value ≤ 128 chars" }, 400);
    }
    // Store as-is; the snapshot builder normalises to controlled vocab at build time.
    updates.tags = body.tags.slice(0, 32);
  }

  if (body.geo !== undefined) {
    if (typeof body.geo !== "object" || body.geo === null || Array.isArray(body.geo)) {
      return c.json({ ok: false, error: "geo must be an object" }, 400);
    }
    if (!geoWithinSizeLimit(body.geo)) {
      return c.json({ ok: false, error: "geo too large (max 1KB serialised)" }, 400);
    }
    // An event cannot lose its place, so a geo sent here must still be one. Stored
    // as-is; the snapshot builder normalises at build time.
    if (!eventHasPlace(body.geo)) return c.json({ ok: false, error: EVENT_PLACE_REQUIRED }, 400);
    updates.geo = body.geo;
  }

  // Sub-ENS name: REMOVE only. `null` clears; anything else is refused with the
  // route that can actually authorise a set, because setting one requires an
  // on-chain ownership proof this route does not perform. The organiser is the
  // only one who can clear — the PLATFORM never removes a name from an event
  // (owner, "OWNER ANSWERS 5b" item 7) and `requireAuth` + the creator check in
  // `resolveEventForOwner` are what make that true.
  if (body.subEnsLabel !== undefined) {
    if (body.subEnsLabel !== null) {
      return c.json({ ok: false, error: "use stamp-event to set a name" }, 400);
    }
    updates.subEnsLabel = null;
  }

  if (Object.keys(updates).length === 0 && !storeImage) {
    return c.json({ ok: false, error: "No editable fields provided" }, 400);
  }

  const signerHint = typeof body.signer === "string" && /^0x[0-9a-fA-F]{40}$/.test(body.signer)
    ? body.signer.toLowerCase()
    : undefined;

  try {
    const updated = await updateEventMetadata({ eventId, parentAddress, updates, signerHint, storeImage });
    // Merged feed goes back on every path: Phase B owners re-sign their SOC with
    // it; legacy callers need it for the fresh imageHash (already platform-written).
    // #644: carried into the feed the owner re-signs, so an ordinary edit after
    // a cancellation cannot drop the Cancelled banner.
    return c.json({ ok: true, data: { eventId, eventFeed: withCancellation(updated) } });
  } catch (err) {
    // A legacy (platform-written) event's feed restamp goes through the router.
    if (err instanceof PlatformBatchUnavailable) return c.json({ ok: false, error: err.message, code: err.code }, 503);
    const msg = err instanceof Error ? err.message : "Failed to update event";
    const status =
      msg === "Event not found" ? 404 :
      msg === "Not the event creator" ? 403 :
      msg === "Invalid event dates" || msg === "endDate is before startDate" ? 400 :
      msg === EVENT_PLACE_REQUIRED ? 400 :
      msg === IMAGE_UPLOAD_FAILED ? 502 :
      msg.startsWith(END_DATE_PAST_SALES_CLOSE) ? 400 :
      // The on-chain sales end, or the event's own latest version (#657).
      msg.startsWith("Could not verify") ? 503 : 500;
    if (status === 500) console.error("[api] update-meta failed:", err);
    return c.json({ ok: false, error: status === 500 ? "Failed to update event" : msg }, status);
  }
});

// POST /api/events/:id/delete — authenticated, creator-only, ONLY with zero
// orders (on-chain claims + legacy claim feeds + pending approvals + live buyer
// holds — server-verified, fail-closed). Tombstones the feed and removes both
// directory entries. Phase B: the owner overwrites their SOC with the returned
// tombstoned feed, exactly like update-meta.
events.post("/:id/delete", requireAuthEvenIfBlocked, async (c) => {
  const eventId = c.req.param("id");
  const parentAddress = (c.get("parentAddress") as string).toLowerCase();
  const body = c.get("body") as { signer?: unknown };

  const signerHint = typeof body.signer === "string" && /^0x[0-9a-fA-F]{40}$/.test(body.signer)
    ? body.signer.toLowerCase()
    : undefined;

  try {
    const tombstoned = await deleteEventIfNoOrders({ eventId, parentAddress, signerHint });
    return c.json({ ok: true, data: { eventId, eventFeed: tombstoned } });
  } catch (err) {
    if (err instanceof DeleteBlockedError) {
      return c.json({ ok: false, error: err.message, blockers: err.blockers }, 409);
    }
    if (err instanceof PlatformBatchUnavailable) return c.json({ ok: false, error: err.message, code: err.code }, 503);
    const msg = err instanceof Error ? err.message : "Failed to delete event";
    const status =
      msg === "Event not found" ? 404 :
      msg === "Not the event creator" ? 403 :
      msg.startsWith("Could not verify") ? 503 : 500;
    if (status === 500) console.error("[api] delete event failed:", err);
    return c.json({ ok: false, error: status === 500 ? "Failed to delete event" : msg }, status);
  }
});

// POST /api/events/discover — authenticated
// Fetches events from an external server, filters by caller address,
// cross-references WoCo directory to show listed/unlisted status.
// Does NOT add anything to the directory — that's an explicit action via /list.
events.post("/discover", requireAuth, async (c) => {
  const parentAddress = (c.get("parentAddress") as string).toLowerCase();
  const body = c.get("body") as { sourceApiUrl?: string };

  const rawUrl = (body.sourceApiUrl ?? "").trim().replace(/\/$/, "");
  if (!rawUrl) return c.json({ ok: false, error: "sourceApiUrl is required" }, 400);

  // A public https source only, and no redirects: a caller's URL must not point
  // this server at its own network (#186). Anything else discovers from here.
  const apiBase = sanitisePublicApiUrl(rawUrl.startsWith("http") ? rawUrl : "https://" + rawUrl);
  if (!apiBase) return c.json({ ok: false, error: "sourceApiUrl must be a public https address" }, 400);

  // Cross-server delegation forwarding is no longer supported (auth v2 signs each
  // request against a specific method+path+body, so an incoming sig can't be
  // replayed against a different server). Discover now always uses the public
  // directory — external unlisted events won't appear until the caller lists them.
  let remoteEntries: import("@woco/shared").EventDirectoryEntry[];
  const usedMine = false;

  if (!usedMine) {
    try {
      const resp = await fetch(`${apiBase}/api/events`, { redirect: "error", signal: AbortSignal.timeout(15000) });
      if (!resp.ok) return c.json({ ok: false, error: `Source server returned HTTP ${resp.status}` }, 400);
      // The host is the organiser's choice: read a bounded body, like any Swarm read.
      const json = await readCappedJson<{ ok: boolean; data?: import("@woco/shared").EventDirectoryEntry[]; error?: string }>(
        resp, SWARM_READ_MAX_BYTES, "source event list",
      );
      if (!json.ok) return c.json({ ok: false, error: json.error || "Failed to list events from source" }, 400);
      remoteEntries = json.data ?? [];
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Unknown error";
      return c.json({ ok: false, error: `Could not reach source server: ${msg}` }, 400);
    }
  }

  // Filter to caller's events only (when using public directory fallback)
  const mine = usedMine
    ? remoteEntries!
    : remoteEntries!.filter((e) => e.creatorAddress.toLowerCase() === parentAddress);

  // Cross-reference WoCo directory for listed status
  const wocoEntries = await listEvents();
  const listedIds = new Set(wocoEntries.map((e) => e.eventId));

  const data = mine.map((e) => ({
    ...e,
    listed: listedIds.has(e.eventId),
    sourceApiUrl: apiBase,
  }));

  return c.json({ ok: true, data });
});

/**
 * An event created here has its creator on record (#670): only that creator may
 * list or unlist it, and no remote server is asked to vouch otherwise (#186).
 * An unreadable record file refuses rather than fall back to a remote vouch.
 */
function recordedCreatorRefusal(eventId: string, parentAddress: string): { status: 403 | 503; error: string } | null {
  if (feedSignerRecordHealth().unreadable) {
    return { status: 503, error: "Event records are unavailable - try again later" };
  }
  const recorded = getRecordedFeedSigner(eventId);
  if (recorded && recorded.creatorAddress !== parentAddress) {
    return { status: 403, error: "You are not the creator of this event" };
  }
  return null;
}

// POST /api/events/:id/list — authenticated
// Fetches the event from sourceApiUrl (or WoCo's own server), verifies creator,
// and adds to WoCo directory. No-op if already listed.
events.post("/:id/list", requireAuth, async (c) => {
  const eventId = c.req.param("id");
  // #644: a cancelled event stays out of every listing.
  if (cancellationGate(eventId) !== "open") {
    return c.json({ ok: false, error: "This event has been cancelled" }, 409);
  }
  const removed = eventRefusal(eventId);
  if (removed) return c.json(removed.body, removed.status);
  const parentAddress = (c.get("parentAddress") as string).toLowerCase();
  const body = c.get("body") as { sourceApiUrl?: string; signer?: string };

  const refused = recordedCreatorRefusal(eventId, parentAddress);
  if (refused) return c.json({ ok: false, error: refused.error }, refused.status);

  // SECURITY: the creatorAddress==parent gate below is only meaningful when the
  // feed comes from a source the caller cannot author. A client-supplied `signer`
  // hint fails that test — anyone can sign a SOC naming any eventId/creator under
  // their own key, so honouring it would let the first caller squat an UNLISTED
  // event's directory slot (first-writer-wins) and, via the stamped
  // creatorFeedSigner carrier, hijack its money path. The hint is therefore
  // IGNORED here. Unlisted client-owned events resolve through the caller's OWN
  // creator index instead: eventIds are server-minted and index entries are
  // platform-written from the verified parent at create time, so membership IS
  // the ownership proof.
  let eventFeed: import("@woco/shared").EventFeed | null = null;
  let localBasis = false;

  // Trusted local resolution first (SiteBuilder passes our OWN URL as
  // sourceApiUrl, so this must not be gated on that field). getEvent's full
  // resolution (with its ~13s missing-feed retry ladder) runs LAST, only for
  // legacy events listed without a source URL.
  eventFeed = await resolveOwnEventLocally(eventId, parentAddress);
  if (eventFeed) localBasis = true;

  // Same rule as /discover: a public https source only, no redirects (#186).
  const apiBase = sanitisePublicApiUrl(body.sourceApiUrl);
  if (!eventFeed && body.sourceApiUrl && apiBase) {
    // Our own organisers prove who they are to Stripe before they can publish; an event hosted
    // elsewhere reaches the same public list, and its host can change it afterwards.
    const unverified = isOwnPublicApiUrl(apiBase) ? null
      : await refuseUnlessVerifiedOrganiser(parentAddress, "Connect and verify Stripe before listing an event on WoCo.");
    if (unverified) return c.json(unverified, 403);
    // Its id is the other host's choice, and one that cannot be filed could never be taken down.
    if (!canonicalId("event", eventId)) return c.json({ ok: false, error: "This event's id is malformed" }, 400);
    try {
      const resp = await fetch(`${apiBase}/api/events/${encodeURIComponent(eventId)}`, {
        redirect: "error",
        signal: AbortSignal.timeout(15000),
      });
      if (!resp.ok) return c.json({ ok: false, error: `Source server returned HTTP ${resp.status}` }, 400);
      const json = await readCappedJson<{ ok: boolean; data?: import("@woco/shared").EventFeed; error?: string }>(
        resp, SWARM_READ_MAX_BYTES, "source event",
      );
      if (!json.ok || !json.data) return c.json({ ok: false, error: json.error || "Event not found on source server" }, 404);
      // A card is taken down by the id it shows, so it must show the one it is listed under.
      if (json.data.eventId !== eventId) return c.json({ ok: false, error: "The source server answered with another event" }, 400);
      eventFeed = json.data;
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Unknown error";
      return c.json({ ok: false, error: `Could not reach source server: ${msg}` }, 400);
    }
  }

  if (!eventFeed && !body.sourceApiUrl) {
    eventFeed = await getEvent(eventId);
    if (eventFeed) localBasis = true;
  }

  if (!eventFeed) return c.json({ ok: false, error: "Event not found" }, 404);
  if (eventFeed.creatorAddress.toLowerCase() !== parentAddress) {
    return c.json({ ok: false, error: "You are not the creator of this event" }, 403);
  }

  try {
    // Substitute the server's own PUBLIC_API_BASE for any localhost / private /
    // non-https value the client supplied. Federated public URLs pass through.
    // One of our own events never opens from another host, whatever address the caller names.
    const publicApiUrl = sanitisePublicApiUrl(body.sourceApiUrl);
    const directoryApiUrl = localBasis && publicApiUrl && !isOwnPublicApiUrl(publicApiUrl) ? null : publicApiUrl;
    // #37: listing is now a small overlay flag + a snapshot rebuild, not an O(n)
    // directory rewrite. The card seed (built from the resolved feed) is the
    // builder's fallback — essential for FEDERATED events (apiUrl set), which the
    // builder cannot resolve via our own getEvent. SECURITY unchanged: the
    // creatorFeedSigner carrier is stamped LOCAL-basis only (a remote-attested
    // signer must never seed the money path); federated events carry apiUrl instead.
    const seedFeed = (localBasis || !eventFeed.creatorFeedSigner)
      ? eventFeed
      : { ...eventFeed, creatorFeedSigner: undefined };
    // explicitlyListed: a deliberate /list surfaces even an UNREGISTERED event
    // (federated, or a re-listed legacy event) — see directory-snapshot enumeration.
    setListed(eventId, true, cardFromFeed(seedFeed, directoryApiUrl ? { apiUrl: directoryApiUrl } : undefined), { explicitlyListed: true });
    scheduleSnapshotRebuild(eventId);
  } catch (err) {
    console.error("[api] list event error:", err);
    return c.json({ ok: false, error: "Failed to add event to directory" }, 500);
  }

  return c.json({ ok: true, eventId });
});

// POST /api/events/:id/unlist — authenticated
// Removes the event from WoCo directory. Verifies the caller is the creator
// by checking the WoCo directory entry or fetching from sourceApiUrl.
events.post("/:id/unlist", requireAuthEvenIfBlocked, async (c) => {
  const eventId = c.req.param("id");
  const parentAddress = (c.get("parentAddress") as string).toLowerCase();
  const body = c.get("body") as { sourceApiUrl?: string };

  const refused = recordedCreatorRefusal(eventId, parentAddress);
  if (refused) return c.json({ ok: false, error: refused.error }, refused.status);

  // Verify creator — check directory first, then optional sourceApiUrl
  const wocoEntries = await listEvents();
  const dirEntry = wocoEntries.find((e) => e.eventId === eventId);

  if (dirEntry) {
    if (dirEntry.creatorAddress.toLowerCase() !== parentAddress) {
      return c.json({ ok: false, error: "You are not the creator of this event" }, 403);
    }
  } else if (body.sourceApiUrl) {
    // Event may not be in directory yet — verify via source. Same rule as /list:
    // a public https source only, no redirects (#186).
    const apiBase = sanitisePublicApiUrl(body.sourceApiUrl);
    if (!apiBase) return c.json({ ok: false, error: "Could not verify event creator" }, 400);
    try {
      const resp = await fetch(`${apiBase}/api/events/${encodeURIComponent(eventId)}`, {
        redirect: "error",
        signal: AbortSignal.timeout(15000),
      });
      const json = await readCappedJson<{ ok: boolean; data?: import("@woco/shared").EventFeed }>(
        resp, SWARM_READ_MAX_BYTES, "source event",
      );
      if (!json.ok || !json.data) return c.json({ ok: false, error: "Event not found" }, 404);
      if (json.data.creatorAddress.toLowerCase() !== parentAddress) {
        return c.json({ ok: false, error: "You are not the creator of this event" }, 403);
      }
    } catch {
      return c.json({ ok: false, error: "Could not verify event creator" }, 400);
    }
  } else {
    // Event not in directory and no source to check — nothing to unlist
    return c.json({ ok: true, eventId, message: "Event was not listed" });
  }

  try {
    // #37: unlist = clear the listing overlay flag + rebuild the snapshot (the
    // card drops). Not a tombstone — the event can be re-listed later.
    setListed(eventId, false);
    scheduleSnapshotRebuild(eventId);
  } catch (err) {
    console.error("[api] unlist event error:", err);
    return c.json({ ok: false, error: "Failed to remove event from directory" }, 500);
  }

  return c.json({ ok: true, eventId });
});

/**
 * Every sentence `register-on-chain` can show an organiser (#937). The publish
 * screen prints a refusal's `message` when it has one, else its `error`, after
 * `Couldn't finish setting up "<name>" tickets:`, so none of these may name an
 * internal (chain, manifest, registry, storage): each says what happened and
 * what to do. Machine codes stay in `error` for programs.
 */
export const REGISTER_REFUSALS = {
  cancelled: "This event has been cancelled",
  missingSeries: "We couldn't tell which tickets to set up - please reload the page and try again.",
  eventNotFound: "We couldn't find this event - please reload the page and try again.",
  notCreator: "Only the account that created this event can set up its tickets - sign in with that account and try again.",
  seriesNotFound: "We couldn't find these tickets on this event - please reload the page and try again.",
  olderFormat: "These tickets were made with an older version of WoCo and can't be set up - please create the event again.",
  unsupportedFormat: "These tickets were saved in a format we no longer support - please create the event again.",
  didNotLoad: "This event's tickets didn't load - please try again",
  inFlight: "Your tickets are still being set up - please try again in a moment.",
  // When sales end, judged on the chain's clock (ledger v3).
  endMissing: "We couldn't read when this event ends - please set its end date and try again.",
  endOver: "This event has already ended, so its tickets can't go on sale - please change its end date.",
  endTooFar: "This event ends more than two years from now, which is too far ahead to sell tickets for - please choose an earlier end date.",
  endUnavailable: "We couldn't check this event's end date just now - please try again in a moment.",
  // The organiser key: proof the event's terms key is this account's, at its current keys.
  organiserKeyMissing: "We couldn't get your account's signing key on this device - please reload the page and try again.",
  organiserKeyInvalid: "We couldn't confirm your account's signing key - please reload the page and try again.",
  organiserKeyStale: "Your account's keys changed on another device - please reload the page and try again.",
  organiserKeyUnavailable: "We couldn't check your account's keys just now - please try again in a moment.",
  organiserKeyMoving: "Your account's keys are changing right now - please try again in a minute.",
  organiserKeyMismatch: "Your account's signing key isn't the one your other events use - please reload the page, and contact support if this keeps happening.",
  organiserKeyOwner: "We couldn't confirm it's you setting up these tickets - please reload the page, confirm it's you and try again.",
  organiserNotAccount: "This sign-in can't set up tickets - please sign in with your passkey or email and try again.",
  // An operator must repair the store and restart: a retry cannot succeed, so
  // neither of these two may invite one.
  unavailable: "We can't set up tickets right now because of a problem on our side - please contact support.",
  conflict: "We hit a problem with our records for these tickets, so we can't finish setting them up - please contact support.",
  /** Leads `failureSentence`, which adds the failure class and "Please try again." */
  failed: "We couldn't set up your tickets just now",
} as const;

/**
 * How `register-on-chain` answers a failed registration.
 *
 * A `RegistrationRebindError` is not a transport failure and never succeeds on
 * retry (#434): this series' on-chain event is already bound to another series,
 * so the confirm throws on every attempt, the pending marker never clears, and
 * the fix is an operator's, not the organiser's. It used to come back as the
 * generic 500 below, which reads as "try again" — exactly the loop nobody
 * escalates. It is now a definitive 409 carrying a code the client can branch on,
 * the same shape as the in-flight 409 the handler already returns.
 *
 * A `RegistryUnreadableError` is the same kind of failure from the other side:
 * `onchain-events.json` exists and could not be loaded, so no registration can
 * be recorded until an operator repairs or restores it and restarts. A 503 with
 * a code, never the retry-shaped 500.
 *
 * The message is deliberately plain and carries no internal detail. The operator
 * signal is `/api/health` `onchainRegistry` plus the error logged at the call
 * site.
 *
 * Exported because the refusal is worth a test and the handler around it is not
 * reachable in one: getting there needs a session delegation, a Swarm feed read
 * and a chain broadcast.
 */
export function registerOnChainErrorResponse(err: unknown): {
  status: 409 | 500 | 503;
  body: { ok: false; error: string; message?: string };
} {
  if (err instanceof RegistryUnreadableError) {
    return {
      status: 503,
      body: {
        ok: false,
        error: "registry_unavailable",
        message: REGISTER_REFUSALS.unavailable,
      },
    };
  }
  if (err instanceof RegistrationRebindError) {
    return {
      status: 409,
      body: {
        ok: false,
        error: "registration_conflict",
        message: REGISTER_REFUSALS.conflict,
      },
    };
  }
  if (err instanceof AccountKeyRuleError) {
    const [status, error, message] = {
      not_account: [409, "organiser_not_account", REGISTER_REFUSALS.organiserNotAccount],
      not_a_key: [409, "organiser_key_invalid", REGISTER_REFUSALS.organiserKeyInvalid],
      moving: [409, "organiser_key_moving", REGISTER_REFUSALS.organiserKeyMoving],
      mismatch: [409, "organiser_key_mismatch", REGISTER_REFUSALS.organiserKeyMismatch],
      owner_unproven: [409, "organiser_key_owner_required", REGISTER_REFUSALS.organiserKeyOwner],
      rotated_without_key: [409, "organiser_key_not_moved", REGISTER_REFUSALS.unavailable],
      unavailable: [503, "organiser_key_unavailable", REGISTER_REFUSALS.organiserKeyUnavailable],
    }[err.reason] as [409 | 503, string, string];
    return { status, body: { ok: false, error, message } };
  }
  // The live contract changed to one with organiser keys between the route's check and the send.
  if (err instanceof OrganiserKeyRequiredError) {
    return {
      status: 409,
      body: { ok: false, error: "organiser_key_required", message: REGISTER_REFUSALS.organiserKeyMissing },
    };
  }
  // The class, never the text: this path talks to the chain through a keyed
  // RPC URL, and ethers puts that URL in its error messages (#540).
  return {
    status: 500,
    body: { ok: false, error: failureSentence(REGISTER_REFUSALS.failed, err) },
  };
}

// POST /api/events/:id/register-on-chain — authenticated, organiser-only
// Calls registerEvent via the sponsor wallet (no EOA needed for the organiser).
// Verifies ownership, sends the tx, then writes onChainEventId back to the Swarm feed.
events.post("/:id/register-on-chain", requireAuth, async (c) => {
  const tStart = Date.now();
  const eventId = c.req.param("id");
  // #644: nothing new goes on sale for a cancelled event.
  if (cancellationGate(eventId) !== "open") {
    return c.json({ ok: false, error: REGISTER_REFUSALS.cancelled }, 409);
  }
  const removed = eventRefusal(eventId);
  if (removed) return c.json(removed.body, removed.status);
  const parentAddress = (c.get("parentAddress") as string).toLowerCase();
  const body = c.get("body") as { seriesId: string; signer?: string; organiserKeyBinding?: unknown };
  const { seriesId } = body;

  if (!seriesId) {
    return c.json({ ok: false, error: REGISTER_REFUSALS.missingSeries }, 400);
  }

  // SECURITY: same trust rule as /list — the creator gate below trusts
  // feed.creatorAddress, so the feed must come from a source the caller cannot
  // author. A client-supplied signer hint would let anyone register (sponsor-gas
  // tx!) against an eventId they don't own and poison the on-chain registry via
  // recordOnChainEventId (which applyOnChainEventIds then merges into every
  // read; since #433 it refuses to rebind, so the damage would be a fail-loud
  // wedge rather than a silent redirect — still not something to allow). getEventForOwner resolves only trusted bases (cache peek → the
  // caller's own platform-written creator index → the trusted global carrier).
  const feed = await getEventForOwner(eventId, parentAddress);
  if (!feed) return c.json({ ok: false, error: REGISTER_REFUSALS.eventNotFound }, 404);
  if (feed.creatorAddress.toLowerCase() !== parentAddress) {
    return c.json({ ok: false, error: REGISTER_REFUSALS.notCreator }, 403);
  }

  const series = feed.series.find((s) => s.seriesId === seriesId);
  if (!series) return c.json({ ok: false, error: REGISTER_REFUSALS.seriesNotFound }, 404);
  // Only an event made before the current ticket format lacks this, and no retry
  // can add it: a fresh event is the organiser's way out.
  if (!series.swarmManifestRef) {
    return c.json({ ok: false, error: REGISTER_REFUSALS.olderFormat }, 400);
  }
  if (series.onChainEventId) {
    return c.json({ ok: true, onChainEventId: series.onChainEventId, alreadyRegistered: true });
  }

  // The on-chain manifestRef is the manifest digest, which createEventV2 already
  // stamped into the feed as `series.manifestRef` — no need to re-download the
  // SeriesManifestBlob from Swarm just to recompute it (that was ~1.3s of feedRead).
  // Fall back to the blob only if a legacy feed lacks the field.
  //
  // This value is NOT re-derived from the blob here, so a creator can register a
  // digest their own manifest does not produce. What catches that is the binding
  // check on the money path (`lib/event/onchain-binding.ts`), which recomputes the
  // digest from `swarmManifestRef` and refuses the sale on a mismatch — one Swarm
  // read per ref, memoised. It used to say `confirm-chain` re-verified this; that
  // route is gone (#433), and the checkout check is what the guarantee rests on.
  let manifestRef = series.manifestRef as Hex0x | undefined;
  if (!manifestRef) {
    try {
      const raw = await downloadFromBytes(series.swarmManifestRef);
      const blob = JSON.parse(raw) as SeriesManifestBlob;
      // Closed validation before the digest: a legacy v1 blob (or garbage) is
      // refused here rather than silently digested — v2 is the only live rail.
      if (!validateSignedManifestV2(blob.signedManifest)) {
        return c.json({ ok: false, error: REGISTER_REFUSALS.unsupportedFormat }, 500);
      }
      const digestBytes = manifestV2Digest(blob.signedManifest.body);
      manifestRef = `0x${bytesToHex0x(digestBytes).replace(/^0x/, "")}` as Hex0x;
    } catch {
      return c.json({ ok: false, error: REGISTER_REFUSALS.didNotLoad }, 500);
    }
  }

  // On-chain register params. `organiser` is the field the LEDGER stamps as the
  // event's owner of record — it must be the creator, never the sponsor wallet
  // that submits the tx. The V2-only fields below are inert on the live flow
  // (Stripe card, or direct-USDC verify, both settle outside the escrow), so
  // priceBaseUnits=0 keeps V2's escrow dormant and dropGate is open FIFO.
  // eventEndTs is the event's real end (`registrationEnd`): the onchain sales
  // cutoff. Ignored on V1 chains (registerEventOnChain dispatches on contract version).
  const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";
  const target = getDefaultEventContract();
  if (!target) return c.json({ ok: false, error: REGISTER_REFUSALS.unavailable }, 503);
  const does = ledgerTraits(target.version);
  const end = await registrationEnd(target, feed.endDate);
  if (!end.ok) {
    const [status, error, message] = {
      invalid: [400, "event_end_missing", REGISTER_REFUSALS.endMissing],
      over: [409, "event_ended", REGISTER_REFUSALS.endOver],
      too_far: [409, "event_end_too_far", REGISTER_REFUSALS.endTooFar],
      unavailable: [503, "event_end_unavailable", REGISTER_REFUSALS.endUnavailable],
    }[end.reason] as [400 | 409 | 503, string, string];
    return c.json({ ok: false, error, message }, status);
  }

  // Allocated seating (docs/SEATING.md). A series whose feed carries seat prices is
  // checked against its MANIFEST, re-read here and held to the digest that goes on
  // chain: the plan it names must load, match and carry those prices, and the series
  // registers seated with that plan recorded. A feed without seat prices registers as
  // general admission whatever its manifest says (the organiser's own feed is the
  // only way to drop them); nothing downstream reads seatedness from the manifest -
  // the registry record and the ledger decide.
  let seating: { planDigest: string } | undefined;
  if (series.seating !== undefined) {
    let manifestBody: SignedManifestV2["body"];
    try {
      const blob = JSON.parse(await downloadFromBytes(series.swarmManifestRef)) as SeriesManifestBlob;
      if (!validateSignedManifestV2(blob.signedManifest)
          || bytesToHex0x(manifestV2Digest(blob.signedManifest.body)).toLowerCase() !== manifestRef.toLowerCase()) {
        return c.json({ ok: false, error: REGISTER_REFUSALS.unsupportedFormat }, 400);
      }
      manifestBody = blob.signedManifest.body;
    } catch {
      return c.json({ ok: false, error: REGISTER_REFUSALS.didNotLoad }, 503);
    }
    const verdict = await checkSeatedSeries({
      totalSupply: series.totalSupply,
      manifestBody,
      seating: series.seating,
      ...(series.payment ? { payment: series.payment } : {}),
    });
    if (verdict.kind === "refused") return c.json({ ok: false, error: verdict.error }, verdict.status);
    if (verdict.kind !== "seated") return c.json({ ok: false, error: "Seat prices were sent without a seating plan" }, 400);
    if (!does.seats) {
      return c.json({ ok: false, error: "Seated events are not available on this network yet" }, 409);
    }
    seating = { planDigest: verdict.template.digest };
  }

  // The organiser KEY goes beside the organiser: the key that signs the event's terms from
  // then on. Our sponsor wallet names it on chain only once it has signed for this account
  // at its current keys; the key itself never leaves the browser.
  let organiserKey: { key: string; gen: number; ring: string | null; ownerSig: unknown } | undefined;
  if (does.organiserKey !== "none") {
    const check = await checkOrganiserKeyBinding(body.organiserKeyBinding, parentAddress);
    if (!check.ok) {
      const refusal = {
        missing: { status: 409, error: "organiser_key_required", message: REGISTER_REFUSALS.organiserKeyMissing },
        invalid: { status: 400, error: "organiser_key_invalid", message: REGISTER_REFUSALS.organiserKeyInvalid },
        stale: { status: 409, error: "organiser_key_stale", message: REGISTER_REFUSALS.organiserKeyStale },
        unavailable: { status: 503, error: "organiser_key_unavailable", message: REGISTER_REFUSALS.organiserKeyUnavailable },
      }[check.reason];
      return c.json({ ok: false, error: refusal.error, message: refusal.message }, refusal.status as 400 | 409 | 503);
    }
    organiserKey = {
      key: check.key,
      gen: check.gen,
      ring: check.ring,
      ownerSig: (body.organiserKeyBinding as { ownerSig?: unknown }).ownerSig,
    };
  }

  const tReg = Date.now();
  // Exactly-once: registerEvent is NOT idempotent (the contract keys the event id off
  // a sponsor-nonce counter, not the manifest), and publish RETRIES this endpoint after
  // a phase-2 failure. The guard therefore cannot live in the feed we just resolved —
  // the cache/SOC tiers above carry no on-chain id — so it lives in the persisted
  // registry + pending-tx marker. See lib/event/register-once.ts.
  let result: Awaited<ReturnType<typeof registerSeriesExactlyOnce>>;
  const send = () =>
    registerSeriesExactlyOnce({
      eventId,
      seriesId,
      supply: series.totalSupply,
      manifestRef,
      v2Params: {
        organiser: feed.creatorAddress,
        eventEndTs: end.endTs,
        priceBaseUnits: 0n,
        payoutRecipient: feed.creatorAddress,
        dropGate: ZERO_ADDRESS,
        ...(organiserKey ? { organiserKey: organiserKey.key } : {}),
      },
      ...(feed.creatorFeedSigner ? { signerHint: feed.creatorFeedSigner } : {}),
      ...(series.onChainEventId ? { feedOnChainEventId: series.onChainEventId } : {}),
      ...(seating ? { seating } : {}),
    });
  try {
    result = does.organiserKey === "per-account" && organiserKey
      ? await registerUnderAccountKey({ target, organiser: parentAddress, parentKind: c.get("parentKind"), ...organiserKey }, send)
      : await send();
  } catch (err) {
    console.error("[api] register-on-chain error:", err);
    const refusal = registerOnChainErrorResponse(err);
    return c.json(refusal.body, refusal.status);
  }

  if (result.status === "pending") {
    // The earlier tx may still mine. Re-sending would mint a second on-chain event,
    // so the only safe answer is "come back" — the next call adopts that tx's id.
    return c.json(
      { ok: false, error: REGISTER_REFUSALS.inFlight, txHash: result.txHash, retryable: true },
      409,
    );
  }

  console.log(
    `[api] register-on-chain timing: feedRead=${tReg - tStart}ms chain=${Date.now() - tReg}ms total=${Date.now() - tStart}ms status=${result.status}`,
  );
  return c.json({
    ok: true,
    onChainEventId: result.onChainEventId,
    ...(result.status === "registered" && result.txHash ? { txHash: result.txHash } : {}),
    ...(result.status === "already" ? { alreadyRegistered: true } : {}),
    ...(feed.creatorFeedSigner && result.feed ? { eventFeed: result.feed } : {}),
  });
});

// ── RA.co GraphQL bypass ─────────────────────────────────────────────────────
// ra.co serves a DataDome captcha to non-browser clients, so the HTML route is
// unreachable. The public GraphQL endpoint is unprotected and returns the same
// event data. Called for hostnames matching ra.co/events/{id}.
type ImportTier = { name: string; price?: string; currency?: string; saleStart?: string; saleEnd?: string; status?: string };
type ImportPreview = {
  name: string; tagline: string; description: string; imageUrl: string;
  startDate: string; endDate: string; location: string;
  price: string | null; currency: string; tiers: ImportTier[];
  organiser: string; sourceUrl: string;
};

async function fetchRaEvent(eventId: string, sourceUrl: string): Promise<{ ok: true; preview: ImportPreview } | { ok: false; error: string }> {
  const query = `query GET_EVENT_DETAIL($id: ID!) {
    event(id: $id) {
      id title startTime endTime contentUrl flyerFront date cost
      venue { name address }
      artists { name }
      promoters { name }
    }
  }`;
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 8000);
    const resp = await fetch("https://ra.co/graphql", {
      method: "POST",
      signal: controller.signal,
      headers: {
        "Content-Type": "application/json",
        "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
        "Referer": "https://ra.co/",
        "Accept": "application/json",
      },
      body: JSON.stringify({ operationName: "GET_EVENT_DETAIL", variables: { id: eventId }, query }),
    });
    clearTimeout(timeout);
    if (!resp.ok) return { ok: false, error: `RA GraphQL failed: ${resp.status}` };
    const body = (await resp.json()) as { data?: { event?: Record<string, unknown> | null } };
    const ev = body?.data?.event;
    if (!ev) return { ok: false, error: "RA event not found" };

    const title = String(ev.title ?? "");
    const start = String(ev.startTime ?? ev.date ?? "");
    const end   = String(ev.endTime ?? "");
    // RA returns "2026-06-11T21:00:00.000" (no zone, local wall-clock) — keep as-is.
    const toLocal = (s: string) => {
      const w = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})/.exec(s);
      return w ? `${w[1]}T${w[2]}` : (/^(\d{4}-\d{2}-\d{2})/.exec(s)?.[1] ?? "");
    };

    const venue = (ev.venue ?? null) as { name?: string; address?: string } | null;
    const location = [venue?.name, venue?.address].filter(Boolean).join(", ");
    const artistList = Array.isArray(ev.artists) ? (ev.artists as { name?: string }[]).map((a) => a.name).filter(Boolean) : [];
    const promoters = Array.isArray(ev.promoters) ? (ev.promoters as { name?: string }[]).map((p) => p.name).filter(Boolean) : [];

    // Cost like "£5" or "£10 - £15". Pull first numeric and currency symbol.
    let price: string | null = null;
    let currency = "";
    const cost = typeof ev.cost === "string" ? ev.cost : "";
    if (cost) {
      const pm = /([£$€])\s*(\d+(?:\.\d+)?)/.exec(cost);
      if (pm) {
        price = pm[2];
        currency = pm[1] === "£" ? "GBP" : pm[1] === "$" ? "USD" : "EUR";
      }
    }

    const tiers: ImportTier[] = price
      ? [{ name: "General Admission", price, currency }]
      : [];

    return {
      ok: true,
      preview: {
        name: title.slice(0, 200),
        tagline: artistList.length ? `Featuring ${artistList.slice(0, 5).join(", ")}` : "",
        description: "",
        imageUrl: String(ev.flyerFront ?? "").slice(0, 500),
        startDate: toLocal(start),
        endDate: toLocal(end),
        location: location.slice(0, 300),
        price,
        currency,
        tiers,
        organiser: promoters[0] ?? "",
        sourceUrl,
      },
    };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, error: `RA fetch failed: ${msg}` };
  }
}

// ── POST /api/events/import-url ──────────────────────────────────────────────
// Server-side fetch of a third-party event URL (Skiddle, Fatsoma, Eventbrite, RA, etc.)
// Parses OG meta tags and schema.org/Event structured data and returns structured fields.
// ra.co is captcha-blocked so we route through its public GraphQL endpoint.
// Auth required — creators only, not publicly accessible to prevent abuse.
// Must be registered BEFORE /:id.
events.post("/import-url", requireAuth, async (c) => {
  let body: { url?: string };
  try { body = await c.req.json(); } catch {
    return c.json({ ok: false, error: "Invalid JSON" }, 400);
  }

  const rawUrl = body?.url?.trim() ?? "";
  if (!rawUrl) return c.json({ ok: false, error: "url is required" }, 400);

  // Basic SSRF protection — allow only public http/https URLs
  let parsed: URL;
  try { parsed = new URL(rawUrl); } catch {
    return c.json({ ok: false, error: "Invalid URL" }, 400);
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return c.json({ ok: false, error: "Only http/https URLs allowed" }, 400);
  }
  const h = parsed.hostname.toLowerCase();
  if (h === "localhost" || h === "127.0.0.1" || /^192\.168\./.test(h) || /^10\./.test(h) || /^172\.(1[6-9]|2\d|3[01])\./.test(h) || h.endsWith(".local") || h.endsWith(".internal")) {
    return c.json({ ok: false, error: "Private addresses not allowed" }, 400);
  }

  // ── ra.co special case: page is DataDome-protected, GraphQL is public ─────
  // The HTML response is a captcha challenge; bypass by querying ra.co/graphql
  // directly for the event ID encoded in the URL path.
  const raMatch = h === "ra.co" || h === "www.ra.co"
    ? /^\/events\/(\d+)/.exec(parsed.pathname)
    : null;
  if (raMatch) {
    const data = await fetchRaEvent(raMatch[1], rawUrl);
    if (data.ok) return c.json({ ok: true, data: data.preview });
    return c.json({ ok: false, error: data.error }, 422);
  }

  let html: string;
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 8000);
    const resp = await fetch(rawUrl, {
      signal: controller.signal,
      // Browser-like UA — some hosts (Eventbrite, Fatsoma) gate JSON-LD on this.
      headers: {
        "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "en-GB,en;q=0.9",
      },
    });
    // The timer stays armed through the body read below: a slow body is a
    // timeout too. On an early return it fires later and aborts the unread body.
    if (!resp.ok) return c.json({ ok: false, error: `Fetch failed: ${resp.status}` }, 422);
    const ct = resp.headers.get("content-type") ?? "";
    if (!ct.includes("text/html") && !ct.includes("text/plain")) {
      return c.json({ ok: false, error: "URL does not appear to be an HTML page" }, 422);
    }
    // The first 512 KB only; the rest of a huge page is never downloaded.
    html = new TextDecoder().decode(await readPrefix(resp, 512 * 1024));
    clearTimeout(timeout);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes("abort") || msg.includes("Abort")) {
      return c.json({ ok: false, error: "Request timed out — the page took too long to respond" }, 422);
    }
    return c.json({ ok: false, error: `Could not fetch URL: ${msg}` }, 422);
  }

  // ── Parse helpers ────────────────────────────────────────────────────────
  function getMeta(name: string): string {
    // <meta name="..."> or <meta property="...">
    const re = new RegExp(`<meta[^>]+(?:name|property)=["']${name}["'][^>]+content=["']([^"']+)["']`, "i");
    const m = re.exec(html) ?? new RegExp(`<meta[^>]+content=["']([^"']+)["'][^>]+(?:name|property)=["']${name}["']`, "i").exec(html);
    return m ? decodeHtmlEntities(m[1].trim()) : "";
  }

  // Schema.org Event subtypes — Eventbrite uses "Festival", music sites use
  // "MusicEvent", etc. Match anything inheriting from Event.
  const EVENT_TYPES = new Set([
    "Event", "BusinessEvent", "ChildrensEvent", "ComedyEvent", "DanceEvent",
    "DeliveryEvent", "EducationEvent", "EventSeries", "ExhibitionEvent",
    "Festival", "FoodEvent", "Hackathon", "LiteraryEvent", "MusicEvent",
    "PublicationEvent", "SaleEvent", "ScreeningEvent", "SocialEvent",
    "SportsEvent", "TheaterEvent", "VisualArtsEvent",
  ]);

  function isEventType(t: unknown): boolean {
    if (typeof t === "string") return EVENT_TYPES.has(t);
    if (Array.isArray(t)) return t.some((x) => typeof x === "string" && EVENT_TYPES.has(x));
    return false;
  }

  function getSchemaEvent(): Record<string, unknown> | null {
    const ldRe = /<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
    let m: RegExpExecArray | null;
    while ((m = ldRe.exec(html)) !== null) {
      try {
        const raw: unknown = JSON.parse(m[1]);
        const candidates: unknown[] = [];
        if (Array.isArray(raw)) {
          candidates.push(...raw);
        } else if (raw && typeof raw === "object") {
          const obj = raw as Record<string, unknown>;
          if (obj["@graph"] && Array.isArray(obj["@graph"])) candidates.push(...(obj["@graph"] as unknown[]));
          else candidates.push(raw);
        }
        for (const node of candidates) {
          if (node && typeof node === "object" && isEventType((node as Record<string, unknown>)["@type"])) {
            return node as Record<string, unknown>;
          }
        }
      } catch { /* malformed JSON-LD — skip */ }
    }
    return null;
  }

  function decodeHtmlEntities(s: string): string {
    return s.replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&nbsp;/g, " ");
  }

  // ── Extract fields ───────────────────────────────────────────────────────
  const schema = getSchemaEvent();

  const name =
    getMeta("og:title") ||
    getMeta("twitter:title") ||
    (schema?.name as string | undefined) ||
    (() => { const m = /<title[^>]*>([^<]+)<\/title>/i.exec(html); return m ? decodeHtmlEntities(m[1].trim()) : ""; })() ||
    "";

  // Split tagline (short subtitle) from description (long body).
  // og:description is typically a one-line teaser; schema.description is the full body.
  // If only one source is present, fall through so we don't lose information.
  const ogDescription = getMeta("og:description") || getMeta("twitter:description") || getMeta("description") || "";
  const schemaDescription = (schema?.description as string | undefined) ?? "";

  let tagline = "";
  let description = "";
  if (ogDescription && schemaDescription && ogDescription.trim() !== schemaDescription.trim()) {
    tagline = ogDescription;
    description = schemaDescription;
  } else if (schemaDescription) {
    description = schemaDescription;
  } else {
    description = ogDescription;
  }

  const image =
    getMeta("og:image") ||
    getMeta("twitter:image") ||
    (() => {
      const img = (schema?.image as string | { url?: string } | undefined);
      return typeof img === "string" ? img : (img?.url ?? "");
    })() ||
    "";

  // Parse start/end date — return datetime-local format when a time is present, else date-only.
  // Avoid `new Date(...).toISOString()` because it shifts to UTC and can roll the date back/forward.
  function toLocalIso(val: unknown): string {
    if (typeof val !== "string" || !val) return "";
    const s = val.trim();
    // Date-only: YYYY-MM-DD
    const dateOnly = /^(\d{4}-\d{2}-\d{2})$/.exec(s);
    if (dateOnly) return dateOnly[1];
    // ISO with time (with or without zone): keep the wall-clock components.
    const withTime = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})/.exec(s);
    if (withTime) return `${withTime[1]}T${withTime[2]}`;
    return "";
  }

  const startDate = toLocalIso(schema?.startDate);
  const endDate   = toLocalIso(schema?.endDate);

  // Location
  let location = "";
  if (schema?.location) {
    const loc = schema.location as Record<string, unknown>;
    if (typeof loc === "string") location = loc;
    else location = [loc.name, (loc.address as Record<string, unknown>)?.streetAddress, (loc.address as Record<string, unknown>)?.addressLocality].filter(Boolean).join(", ");
  }

  // ── Ticket tiers (offers[]) ──────────────────────────────────────────────
  // Skiddle / Eventbrite expose multiple tiers as `offers: Offer[]`.
  // We pass the full list through so the client can render a series-per-tier.
  function parseOffer(raw: unknown): ImportTier | null {
    if (!raw || typeof raw !== "object") return null;
    const o = raw as Record<string, unknown>;
    const t: ImportTier = {
      name: (typeof o.name === "string" && o.name)
        || (typeof o.description === "string" && o.description)
        || (typeof o.category === "string" && o.category)
        || "Ticket",
    };
    // Single Offer: `price`. AggregateOffer (Eventbrite): `lowPrice`/`highPrice`.
    const rawPrice = o.price ?? o.lowPrice;
    if (rawPrice !== undefined && rawPrice !== null) {
      const p = String(rawPrice);
      if (p && !isNaN(parseFloat(p))) t.price = p;
    }
    if (typeof o.priceCurrency === "string") t.currency = o.priceCurrency;
    const start = toLocalIso(o.availabilityStarts ?? o.validFrom);
    const end   = toLocalIso(o.availabilityEnds   ?? o.validThrough);
    if (start) t.saleStart = start;
    if (end)   t.saleEnd   = end;
    if (typeof o.availability === "string") {
      // schema.org enums: InStock, SoldOut, PreOrder, etc. Normalise to short tags.
      const a = o.availability.toLowerCase();
      if (a.includes("soldout"))  t.status = "soldout";
      else if (a.includes("preorder")) t.status = "preorder";
      else if (a.includes("instock"))  t.status = "available";
    }
    return t;
  }

  const tiers: ImportTier[] = [];
  if (schema?.offers) {
    const offerList = Array.isArray(schema.offers) ? schema.offers : [schema.offers];
    for (const o of offerList) {
      const tier = parseOffer(o);
      if (tier) tiers.push(tier);
    }
  }

  // Legacy single-price fields (kept for callers that read them)
  const price = tiers.find(t => t.price)?.price ?? null;
  const currency = tiers.find(t => t.currency)?.currency ?? "";

  // Organiser
  let organiser = "";
  if (schema?.organizer) {
    const org = schema.organizer as Record<string, unknown>;
    organiser = typeof org === "string" ? org : (org.name as string) ?? "";
  }

  const data = {
    name:        name.slice(0, 200),
    tagline:     tagline.slice(0, 200),
    description: description.slice(0, 2000),
    imageUrl:    image.slice(0, 500),
    startDate,
    endDate,
    location:    location.slice(0, 300),
    price,
    currency,
    tiers,
    organiser:   organiser.slice(0, 200),
    sourceUrl:   rawUrl,
  };

  return c.json({ ok: true, data });
});

export { events };
