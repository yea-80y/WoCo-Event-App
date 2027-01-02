import type {
  Hex0x, EventFeed, EventDirectoryEntry, SeriesSummary,
  OrderField, ClaimMode, SeriesManifestBlob,
  SignedManifestV2, EditionV1Body,
} from "@woco/shared";
import { verifyManifestV2, buildEditionTree, manifestV2Digest, bytesToHex0x, eventContentTopic, FEATURES, orderKeyRef, eventHasPlace, EVENT_PLACE_REQUIRED, type ResaleSetting } from "@woco/shared";
import { uploadToBytes } from "../swarm/bytes.js";
import { batchForDeploy, ETHERNA_URL, isEthernaGateway, isWocoGateway, PlatformBatchUnavailable, type BatchSelection } from "../etherna/batch-router.js";
import { routeSave } from "../etherna/failover.js";
import { readContentFeedJsonResult, invalidateContentFeedVersion } from "../swarm/soc-upload.js";
import { whitelistHashes } from "../swarm/whitelist.js";
import { getActiveChainId, type EventContractTarget } from "../chain/event-contract.js";
import { assertNoOrders } from "./delete-safety.js";
import { validateObjectGate } from "../object/gate-check.js";
import { upsertCreatorObject } from "../object/directory.js";
import {
  recordOnChainEventId,
  applyOnChainEventIds,
  lookupRegistration,
  noteRebindConflict,
  RegistrationRebindError,
} from "./onchain-registry.js";
import { setListed, setTombstoned } from "./listing-state.js";
import { acceptEventFeed, getRecordedFeedSigner, recordEventFeedSigner } from "./feed-signer-record.js";
import { assertCurrentKeys, eventKeys, feedSignerFor, withAuthoritativeOrderKey } from "../keyring/event-keys.js";
import { onKeyRingGeneration } from "../keyring/current-ring.js";
import { cardFromFeed, getEventsSnapshot, scheduleSnapshotRebuild } from "./directory-snapshot.js";
import {
  readFeedPage,
  readFeedPageWithRetry,
  writeFeedPage,
  encodeJsonFeed,
  decodeJsonFeed,
} from "../swarm/feeds.js";
import {
  topicCreatorDirectory,
  topicEvent,
} from "../swarm/topics.js";
import { createFirstWriteRetryQueue } from "../swarm/first-write-retry.js";
import { createDisplayReadMemo, type DisplayRead } from "../swarm/display-read-memo.js";
import {
  readPagedDirectoryForDisplay,
  readPagedDirectoryForWrite,
  writePagedDirectory,
  type PagedDirectory,
} from "../swarm/paged-feed.js";

/**
 * Batch routing for a LEGACY (platform-signed) event detail feed restamp —
 * follows the event's self-described storage gateway (#48), so the feed lives
 * and dies with the event content it describes. Cold path only; Phase B events
 * (creatorFeedSigner set) never reach the platform write at all. A dead platform
 * batch (#610) refuses unless the Etherna failover can take the page (`routeSave`,
 * #912) - see siteFeedDest. Written with `legacyEventFeedWrite`.
 */
function legacyEventFeedDest(feed: Pick<EventFeed, "creatorAddress" | "gatewayUrl">): BatchSelection | undefined {
  if (!feed.gatewayUrl) return undefined;
  try {
    const sel = routeSave(() =>
      batchForDeploy({
        ownerAddress: feed.creatorAddress.toLowerCase(),
        gatewayUrl: feed.gatewayUrl!,
        deployType: "event",
      }),
    );
    return sel.target === "etherna" ? sel : undefined;
  } catch (e) {
    if (e instanceof PlatformBatchUnavailable) throw e;
    console.warn("[event] legacy feed batch routing failed — WoCo fallback:", (e as Error).message);
    return undefined;
  }
}

/** A legacy event feed page's write options: its dest, failing over to WoCo for the organiser's batch. */
function legacyEventFeedWrite(feed: Pick<EventFeed, "creatorAddress" | "gatewayUrl">): { dest?: BatchSelection; failover?: { parent: string } } {
  const dest = legacyEventFeedDest(feed);
  return dest ? { dest, failover: { parent: feed.creatorAddress.toLowerCase() } } : {};
}

// ---------------------------------------------------------------------------
// Create event (v2 — manifest-based, on-chain)
// ---------------------------------------------------------------------------

export interface CreateProgress {
  type: "progress";
  phase: string;
  current: number;
  total: number;
  message: string;
}

/**
 * Pure per-series manifest validation for the TICKET rail's write boundary.
 * This is the only signature check that rail ever runs — the charge-time
 * binding (onchain-binding.ts) compares digests, deliberately not signatures —
 * so a regression here is caught by nothing downstream. Extracted from
 * `createEventV2`'s loop so it can be tested at the seam (the certificate
 * rail's twin lives in issuance.ts and has its own tests).
 *
 * v2 ONLY since PR 5a: `verifyManifestV2` dispatch-refuses `woco.manifest.v1`
 * whole, so a legacy payload fails here loudly — the v1 cutoff on the live
 * create rail.
 */
export function validateSeriesManifest(s: {
  seriesId: string;
  totalSupply: number;
  signedManifest: SignedManifestV2;
  editionBodies: EditionV1Body[];
}): void {
  if (s.editionBodies.length !== s.totalSupply) {
    throw new Error(`Series ${s.seriesId}: expected ${s.totalSupply} edition bodies, got ${s.editionBodies.length}`);
  }
  if (!verifyManifestV2(s.signedManifest)) {
    throw new Error(`Series ${s.seriesId}: manifest signature invalid`);
  }
  const { root } = buildEditionTree(s.editionBodies);
  if (root.toLowerCase() !== s.signedManifest.body.metadataRoot.toLowerCase()) {
    throw new Error(`Series ${s.seriesId}: Merkle root mismatch — edition bodies don't match manifest`);
  }
}

export async function createEventV2(opts: {
  eventId: string;
  title: string;
  tagline?: string;
  description: string;
  startDate: string;
  endDate: string;
  location: string;
  /** Discovery facet tags — stamped into the signed EventFeed (creator-signed truth). */
  tags?: import("@woco/shared").EventTag[];
  /** Structured location — stamped into the signed EventFeed (creator-signed truth). */
  geo?: import("@woco/shared").EventGeo;
  /** Whether ticket holders may resell, read through `readResaleSetting`. */
  resale?: ResaleSetting;
  creatorAddress: Hex0x;
  /** The creator's VERIFIED v2 issuing address (PoP-checked by the route via
   *  `verifyAndPinIssuerBinding` before this runs) — stamped into the feed as
   *  a discovery mirror. Never read back for verification. */
  issuer?: string;
  imageData: Uint8Array;
  series: Array<{
    seriesId: string;
    name: string;
    description: string;
    totalSupply: number;
    signedManifest: SignedManifestV2;
    editionBodies: EditionV1Body[];
    wave?: string;
    tierId?: string;
    saleStart?: string;
    saleEnd?: string;
    payment?: import("@woco/shared").PaymentConfig;
    gate?: import("@woco/shared").ObjectGate | import("@woco/shared").ObjectGateGroup;
    /** Seated series only, already checked against the manifest's plan (checkSeatedSeries). */
    seating?: import("@woco/shared").SeriesSeating;
  }>;
  /** The organiser's X-Wing order key, 1216 bytes as lowercase hex (#642). */
  encryptionPublicKey?: string;
  orderFields?: OrderField[];
  claimMode?: ClaimMode;
  skipAutoList?: boolean;
  /** Phase B: organiser's content-feed-signer address (lowercased 0x). Present ⇒
   *  the detail feed is a client-signed SOC (this fn skips the platform write and
   *  returns the assembled feed for the client to sign); stamped into the directory
   *  entries as the discovery carrier. Absent ⇒ legacy platform-signed write. */
  creatorFeedSigner?: Hex0x;
  /** Builder's selected gateway (the builder IS the event creator). Etherna ⇒
   *  event content (image, objects, manifests) is stamped on the organiser's Etherna
   *  batch; otherwise the WoCo bee. The global directory always stays on WoCo. */
  gatewayUrl?: string;
  onProgress?: (p: CreateProgress) => void;
}): Promise<EventFeed> {
  const {
    eventId, title, tagline, description, startDate, endDate, location, tags, geo, resale,
    creatorAddress, issuer, imageData, series,
    encryptionPublicKey, orderFields, claimMode, skipAutoList, creatorFeedSigner, gatewayUrl, onProgress,
  } = opts;

  // Here rather than in the route: every create passes this boundary, and it
  // throws before any batch is chosen, any gate is chain-read or anything is written.
  if (!FEATURES.badgesAllowed) {
    const gated = series.find((s) => s.gate);
    if (gated) throw new Error(`Series ${gated.seriesId}: gated ticket sales are not available yet`);
  }

  // New events are stored on Etherna (owner decision 2026-09-22): no gateway means
  // Etherna, the WoCo gateway is still accepted (API testing), anything else is
  // refused - the stored gatewayUrl steers readers' image fetches, so it is only
  // ever one of ours. batchForDeploy falls back to the platform Etherna batch when
  // the organiser has none; events never trigger a purchase.
  if (gatewayUrl && !isEthernaGateway(gatewayUrl) && !isWocoGateway(gatewayUrl)) {
    throw new Error("gatewayUrl must be the Etherna or WoCo gateway");
  }
  const onEtherna = !gatewayUrl || isEthernaGateway(gatewayUrl);
  const chooseBatch = () =>
    batchForDeploy({ ownerAddress: creatorAddress, gatewayUrl: onEtherna ? ETHERNA_URL : gatewayUrl, deployType: "event" });
  // Every write here can fail over (#912): the /bytes saves, and without a feed
  // signer the event feed the server signs onto this batch itself (below), so a
  // batch the chain refuses still takes the event when the failover can.
  const batchSelection = routeSave(chooseBatch);
  const saveOpts = { failover: { parent: creatorAddress } };

  const emit = (phase: string, current: number, total: number, message: string) =>
    onProgress?.({ type: "progress", phase, current, total, message });

  const tStart = Date.now();
  const createdAt = new Date().toISOString();
  const totalObjects = series.reduce((n, s) => n + s.totalSupply, 0);

  // The account's CURRENT keys (#186): after a passkey is removed the account signs
  // and seals under a new generation, and an event made under the old one would be
  // read from a signer nobody follows. Before anything is written.
  const requestedOrderKeyRef = encryptionPublicKey ? orderKeyRef(hexBytes(encryptionPublicKey)) : undefined;
  if (creatorFeedSigner) await assertCurrentKeys(creatorAddress, creatorFeedSigner, requestedOrderKeyRef);

  // ── Validate all manifests before touching Swarm ─────────────────────
  for (const s of series) {
    validateSeriesManifest(s);
    // Chain-validate any gate at the write boundary so enforcement can trust
    // the stored gate (manifestRef↔eventId binding verified on-chain). See
    // validateObjectGate — closes the silent wrong-badge gap.
    if (s.gate) {
      const v = await validateObjectGate(s.gate);
      if (!v.ok) throw new Error(`Series ${s.seriesId}: invalid object gate — ${v.error}`);
    }
  }

  // ── Phase 1: Upload image (start immediately) ─────────────────────────
  emit("image", 0, 1, "Uploading event image...");
  const imagePromise = uploadToBytes(imageData, batchSelection, saveOpts);
  // The order key in parallel (#642). Awaited below, and FATAL: an event whose key
  // chunk is missing or unwhitelisted shows no order form and cannot seal an order.
  const orderKeyPromise = encryptionPublicKey
    ? publishOrderKey(encryptionPublicKey, batchSelection, creatorAddress)
    : Promise.resolve(undefined);
  orderKeyPromise.catch(() => {});
  // Real rejection is re-thrown at the awaited consumer below; the noop
  // catch only prevents Node from crashing as unhandledRejection if an
  // earlier phase throws before we reach the await.
  imagePromise.catch(() => {});

  // ── Phase 2: image upload (object bodies are NOT uploaded) ───────────────
  // The per-edition bodies are never fetched by the claim/payment/order
  // paths — those read `blob.signedManifest` and recompute the on-chain digest
  // from `signedManifest.body` (events.ts, stripe.ts, orders.ts); none read
  // `objectRefs`. The on-chain anchor is the manifest digest (over the Merkle
  // `metadataRoot`, already validated in-memory above via buildEditionTree), so
  // uploading N copies of near-identical bodies was pure cost (the dominant
  // create-step latency, ~N serialised /bytes writes). objectRefs is left empty;
  // a future Merkle-inclusion claim path (B2) can rebuild refs from the bodies
  // the client already holds. See EDITIONS_PUBLISH_SPEED handover.
  emit("objects", totalObjects, totalObjects, "Tickets prepared");
  const imageHash = await imagePromise;
  emit("image", 1, 1, "Image uploaded");
  const encryptionKeyRef = await orderKeyPromise;
  void whitelistHashes([imageHash]).catch((err) =>
    console.warn("[event] image whitelist failed (non-critical):", err),
  );

  // ── Phase 3: Upload SeriesManifestBlob per series ─────────────────────
  emit("manifests", 0, series.length, "Uploading manifests...");

  const seriesSummaries: SeriesSummary[] = await Promise.all(
    series.map(async (s, i) => {
      const digestBytes = manifestV2Digest(s.signedManifest.body);
      const manifestDigestHex = bytesToHex0x(digestBytes);

      const blob: SeriesManifestBlob = {
        v: 2,
        signedManifest: s.signedManifest,
        objectRefs: [],
        manifestDigestHex,
      };
      const swarmManifestRef = await uploadToBytes(JSON.stringify(blob), batchSelection, saveOpts);
      emit("manifests", i + 1, series.length, `Manifests: ${i + 1}/${series.length}`);

      return {
        seriesId: s.seriesId,
        name: s.name,
        description: s.description,
        totalSupply: s.totalSupply,
        price: s.payment ? parseFloat(s.payment.price) : 0,
        swarmManifestRef,
        manifestRef: manifestDigestHex,
        ...(s.wave ? { wave: s.wave } : {}),
        ...(s.tierId ? { tierId: s.tierId } : {}),
        ...(s.saleStart ? { saleStart: s.saleStart } : {}),
        ...(s.saleEnd ? { saleEnd: s.saleEnd } : {}),
        ...(s.payment ? { payment: s.payment } : {}),
        ...(s.gate ? { gate: s.gate } : {}),
        ...(s.seating ? { seating: s.seating } : {}),
      } as SeriesSummary;
    }),
  );

  // ── Phase 4: Write event feed ─────────────────────────────────────────
  const eventFeed: EventFeed = {
    v: 1,
    eventId,
    title,
    ...(tagline ? { tagline } : {}),
    description,
    imageHash,
    startDate,
    endDate,
    location,
    ...(tags?.length ? { tags } : {}),
    ...(geo ? { geo } : {}),
    ...(resale ? { resale } : {}),
    creatorAddress,
    ...(issuer ? { issuer } : {}),
    series: seriesSummaries,
    createdAt,
    ...(encryptionKeyRef ? { encryptionKeyRef } : {}),
    ...(orderFields?.length ? { orderFields } : {}),
    ...(claimMode && claimMode !== "wallet" ? { claimMode } : {}),
    ...(creatorFeedSigner ? { creatorFeedSigner } : {}),
    // Self-describe the storage gateway so the edit/delete rail restamps on the same
    // batch. Only Etherna is recorded, and only as the canonical URL; absent = WoCo.
    ...(onEtherna ? { gatewayUrl: ETHERNA_URL } : {}),
  };

  // Phase B: when the organiser owns a content-feed signer, the detail feed is a
  // client-signed SOC. The server has no key to sign it — it returns the assembled
  // feed (the route streams it in `done`) for the client to sign + upload via
  // /api/swarm/soc. Legacy (no signer): platform-signed write as before.
  if (!creatorFeedSigner) {
    emit("finalize", 0, 1, "Writing event feed...");
    await writeFeedPage(topicEvent(eventId), encodeJsonFeed(eventFeed), {
      fresh: true,
      // Same batch as the event content itself (#48).
      ...(batchSelection.target === "etherna" ? { dest: batchSelection, failover: { parent: creatorAddress } } : {}),
    });
  } else {
    emit("finalize", 0, 1, "Preparing event feed for signing...");
  }
  // The money path's signer for this event from now on, listed or not (#670).
  // Before the cache and the `done` stream: a record that cannot be written fails
  // the create while the organiser has signed nothing.
  if (creatorFeedSigner) recordEventFeedSigner(eventId, creatorFeedSigner, creatorAddress, encryptionKeyRef);
  // Seed the money-path cache with the just-built feed so an immediate reserve/claim
  // resolves it before the fire-and-forget directory carrier below has propagated
  // (Phase B events have no platform feed to fall back to). See primeEventCache.
  primeEventCache(eventId, eventFeed);

  // ── Directory (#37) ───────────────────────────────────────────────────
  // Global directory membership is now a small listing overlay, not an O(n) Swarm
  // rewrite: record listed/unlisted (skipAutoList ⇒ site-builder-only ⇒ not listed)
  // + a card seed (the builder's federated/transient-miss fallback). The public
  // snapshot is (re)built on register-success — so an unregistered event never
  // surfaces — hence no rebuild scheduled here.
  const totalTickets = series.reduce((n, s) => n + s.totalSupply, 0);
  setListed(eventId, !skipAutoList, cardFromFeed(eventFeed));

  // Per-creator index (organiser dashboard view) — retained on Swarm: O(few) per
  // creator, keeps unlisted events, and is the trusted carrier for owner reads. The
  // ONLY directory Swarm-write on publish. creatorFeedSigner rides as discovery carrier.
  addToEventDirectory(
    { eventId, title, ...(tagline ? { tagline } : {}), imageHash, startDate, endDate, location, creatorAddress, seriesCount: series.length, totalTickets, createdAt, ...(creatorFeedSigner ? { creatorFeedSigner } : {}) },
  ).catch((err) => console.error("[event] Creator index update failed (non-critical):", err));

  emit("finalize", 1, 1, "Event published!");
  console.log(`[event] v2 event created — ${eventId} (${series.length} series, ${totalObjects} objects, ${Date.now() - tStart}ms)`);
  return eventFeed;
}

/**
 * Publish the organiser's X-Wing order key as its own chunk and return its ref
 * (#642). One 1216-byte chunk, so the ref IS its content address, and it is
 * checked to be exactly that — the server never names a ref that is not the key
 * it was given, and the client checks the same before signing the feed.
 *
 * Stamped on the event's batch AND on the WoCo batch when the event lives on
 * Etherna: browsers read it from our gateway (Etherna sends no CORS), and a chunk
 * stamped only on Etherna reaches our bee minutes later — long enough for a buyer
 * to find no order form. Whitelisted synchronously: an unwhitelisted chunk reads
 * as ABSENT to clients, and for this chunk absent means "no form".
 */
function hexBytes(keyHex: string): Uint8Array {
  const bytes = new Uint8Array(keyHex.length / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(keyHex.slice(i * 2, i * 2 + 2), 16);
  return bytes;
}

async function publishOrderKey(keyHex: string, selection: BatchSelection, parent: string): Promise<string> {
  const bytes = hexBytes(keyHex);
  const expected = orderKeyRef(bytes);
  // The event's batch, with the failover (#912): during an Etherna outage this
  // leg lands on WoCo too and moves back, rather than failing the create.
  const refs = await Promise.all([
    uploadToBytes(bytes, selection, { failover: { parent } }),
    ...(selection.target === "etherna" ? [uploadToBytes(bytes)] : []),
  ]);
  for (const ref of refs) {
    if (ref.toLowerCase().replace(/^0x/, "") !== expected) {
      throw new Error("Order key upload returned a reference that is not the key's content address");
    }
  }
  await whitelistHashes([expected]);
  return expected;
}

// ---------------------------------------------------------------------------
// Update on-chain registration for a series (called after registerEvent tx)
// ---------------------------------------------------------------------------

/**
 * @param contract Where the registration was made (#563). Omit ONLY to replay a
 *   registration already on record — the record keeps the contract it has.
 */
export async function confirmSeriesOnChain(
  eventId: string,
  seriesId: string,
  onChainEventId: string,
  signerHint?: string,
  contract?: EventContractTarget,
  /** A seated registration's plan (docs/SEATING.md), recorded with the id. */
  seating?: { planDigest: string },
): Promise<{ feed: EventFeed; resignable: boolean }> {
  // Persist the chain receipt FIRST — independent of whether the client re-signs its
  // SOC with onChainEventId. This is what makes the money path's v2 detection robust:
  // getEvent() merges this in, so reserve/claim-status/Stripe see the on-chain id even
  // if the organiser's SOC re-sign never lands. The chain stays authoritative.
  //
  // A rebind refusal here is the WEDGE shape from #434: this registration's tx has
  // landed and its on-chain event is already bound to another series, so no retry
  // can ever get past this line. Counted before rethrowing so `/api/health` can say
  // an operator has work to do — the error itself stays exactly as it was.
  try {
    recordOnChainEventId(eventId, seriesId, onChainEventId, contract, seating);
  } catch (err) {
    if (err instanceof RegistrationRebindError) noteRebindConflict(eventId, seriesId);
    throw err;
  }

  // The client's event SOC is uploaded AFTER registration completes, so a signerHint
  // read here stalls on a not-yet-existent chunk (Bee network retrieval) — a hidden
  // cost in the on-chain step. createEventV2 primed the cache moments ago, so resolve
  // from it first (recordOnChainEventId above keeps the chain authoritative regardless).
  // The signerHint SOC read stays as the cold-cache fallback (e.g. a retried confirm
  // after a restart, once the client SOC does exist).
  // Fresh: `updated` goes back to the organiser to sign (#657).
  let { feed, cacheable } = await getEventRead(eventId, undefined, { fresh: true });
  // Same creator check as getEvent: this feed primes the money-path cache below.
  if (!feed && signerHint) {
    const soc = await readEventFeedSocResult(eventId, signerHint, { fresh: true });
    if (soc.status === "found") {
      feed = acceptEventFeed(eventId, soc.feed);
      cacheable = soc.scanClean;
    }
  }
  if (!feed) throw new Error("Event not found");

  const updated: EventFeed = {
    ...feed,
    series: feed.series.map((s) =>
      s.seriesId === seriesId ? { ...s, onChainEventId } : s,
    ),
  };

  // Phase B: the event detail feed is the USER's client-signed SOC — the server has
  // no key for it and must never write it. The client merges onChainEventId into the
  // feed it owns and re-signs the SOC (see PublishButton). Legacy events: platform write.
  if (!feed.creatorFeedSigner) {
    await writeFeedPage(topicEvent(eventId), encodeJsonFeed(updated), legacyEventFeedWrite(feed));
  }
  // Re-seed (not just invalidate) with the onChainEventId-merged feed so the test
  // purchase's reserve/claim immediately after registration reads the v2 event from
  // cache instead of racing the still-propagating directory carrier (Problem 2).
  // Not off an inconclusive read (#657): `updated` is built on it, and the next
  // read merges the on-chain id from the record anyway.
  if (cacheable) primeEventCache(eventId, updated);
  else invalidateEventCache(eventId);

  // #37: register-success is the directory-snapshot trigger. The on-chain
  // `Registered` log is the enumerator, but its `manifestRef` is a digest (not a
  // Swarm address), so we hand the builder the onChainEventId→content resolution
  // entry it can't derive from chain. Debounced, so a multi-series publish coalesces
  // into one rebuild; durability is covered by onchain-registry's persisted map
  // (the periodic full reconcile rebuilds from it if this in-memory trigger is lost).
  // The entry names its contract only when the RECORD does — a legacy record's
  // contract is a rule's answer, not a fact to publish.
  const recorded = lookupRegistration(eventId, seriesId)?.contract;
  const feedSigner = resolutionSigner(eventId, updated);
  scheduleSnapshotRebuild(eventId, [{
    onChainEventId,
    wocoEventId: eventId,
    seriesId,
    ...(recorded ? { chainId: recorded.chainId, contract: recorded.address as Hex0x } : {}),
    ...(feedSigner ? { creatorFeedSigner: feedSigner } : {}),
  }]);

  // Surface this series as a `ticket` object type in the creator's object directory
  // (powers the #/creator/objects manager + <ObjectPicker>). Fire-and-forget: the
  // on-chain confirmation must not fail if the directory write hiccups. Keyed
  // by manifestRef, so the upsert also patches onChainEventId on re-confirm.
  const series = updated.series.find((s) => s.seriesId === seriesId);
  if (series?.manifestRef) {
    void upsertCreatorObject(updated.creatorAddress, {
      manifestRef: series.manifestRef,
      kind: "ticket",
      name: series.name,
      ...(updated.imageHash ? { image: updated.imageHash } : {}),
      ...(series.description ? { description: series.description } : {}),
      supply: series.totalSupply,
      eventId: onChainEventId,
      chainId: recorded?.chainId ?? getActiveChainId(),
      createdAt: updated.createdAt,
      updatedAt: new Date().toISOString(),
    }).written.catch((err) =>
      console.error("[event] object directory upsert failed (non-critical):", err),
    );
  }

  // `resignable`: whether the organiser's client may sign `updated` as the next
  // version. Not when it was built on a read that could not show it is the head -
  // the client then merges the on-chain id into the feed it already holds.
  return { feed: updated, resignable: cacheable };
}

/**
 * Stamp a sub-ENS label onto an event feed as a display hint. The label's
 * on-chain ownership MUST be verified by the caller (route) before this runs —
 * the feed field is presentation only; chain stays authoritative.
 */
export async function stampEventSubEns(
  eventId: string,
  label: string,
  parentAddress: string,
): Promise<EventFeed> {
  const { feed, cacheable } = await getEventRead(eventId, undefined, { fresh: true });
  if (!feed) throw new Error("Event not found");
  if (feed.creatorAddress.toLowerCase() !== parentAddress.toLowerCase()) {
    throw new Error("Not the event creator");
  }
  // The client re-signs what this returns at the next version, so, as for an
  // owner edit, not off a read that could not show it is the head (#657).
  if (feed.creatorFeedSigner && !cacheable) throw new Error(EVENT_BASIS_UNVERIFIED);
  if (feed.subEnsLabel === label) return feed; // idempotent

  const updated: EventFeed = { ...feed, subEnsLabel: label };
  // Phase B: client-owned feed — the client re-signs the SOC with the label (the
  // route returns `updated` for that). Legacy events: platform write here.
  if (!feed.creatorFeedSigner) {
    await writeFeedPage(topicEvent(eventId), encodeJsonFeed(updated), legacyEventFeedWrite(feed));
  }
  invalidateEventCache(eventId);
  return updated;
}

// ---------------------------------------------------------------------------
// Update event metadata (edit — event-level fields only)
// ---------------------------------------------------------------------------

/** Event-LEVEL fields an organiser may edit after publish. Series data (supply,
 *  manifest names, prices) is committed by the signed manifest digest anchored
 *  on-chain and is deliberately not represented here. */
export interface EventMetaUpdates {
  title?: string;
  /** Empty string clears the tagline. */
  tagline?: string;
  description?: string;
  startDate?: string;
  endDate?: string;
  location?: string;
  /** Swarm ref of an already-uploaded replacement image. */
  imageHash?: string;
  /** Replacement discovery tags — present (even empty) ⇒ overwrite; absent ⇒ leave. */
  tags?: import("@woco/shared").EventTag[];
  /** Replacement structured location — present ⇒ overwrite (empty object clears);
   *  absent ⇒ leave. */
  geo?: import("@woco/shared").EventGeo;
  /**
   * CLEAR-ONLY. `null` removes the event's sub-ENS name; a string is REFUSED.
   *
   * Setting one stays with `POST /api/sub-ens/stamp-event`, which verifies
   * on-chain that the caller owns the label — the check that stops an event
   * advertising a name it does not control. Accepting a string here would be a
   * second way in without that check, on a route whose whole shape is "patch
   * whitelisted display fields". Removing needs no such proof: it can only ever
   * make the event claim LESS.
   */
  subEnsLabel?: null;
  /** `null` switches ticket resale off. */
  resale?: ResaleSetting | null;
}

/**
 * Apply a whitelisted metadata patch to an event.
 *
 * SECURITY (trust boundary): the basis feed is read with explicit source
 * tracking. A `signerHint`-derived read is UNTRUSTED — an attacker can sign a
 * SOC naming ANY eventId under their own key — so on that path this function
 * (a) requires the feed's self-described `creatorFeedSigner` to equal the hint
 * (a forged feed posing as a legacy event can never reach the platform write),
 * (b) never writes the platform feed, and (c) only invalidates — never primes —
 * the money-path cache. The verified `parentAddress` == `feed.creatorAddress`
 * check gates every path, and directory entries are additionally re-checked
 * against their own platform-written `creatorAddress` at the write boundary.
 */
/** Starts "Could not verify", which both owner routes answer with 503. */
export const EVENT_BASIS_UNVERIFIED = "Could not verify the event's latest version - please try again in a moment";

/**
 * Resolve an event feed for an OWNER mutation (edit/delete), tracking WHERE the
 * basis came from. The trust rules in the {@link updateEventMetadata} doc apply:
 * a `signerHint` read must self-describe as owned by that exact signer, and
 * callers must never platform-write or prime the cache off a "hint" source.
 * Throws "Event not found" / "Not the event creator".
 */
async function resolveEventForOwner(
  eventId: string,
  parentAddress: string,
  signerHint?: string,
): Promise<{ feed: EventFeed; source: "trusted-soc" | "platform" | "hint" }> {
  let source: "trusted-soc" | "platform" | "hint" | null = null;
  let feed: EventFeed | null = null;

  // The basis of an owner edit is a read-modify-write: the client re-signs what
  // this returns at the NEXT version, so a base older than the head would erase
  // the version in between - a cancellation banner, the re-sign carrying the
  // on-chain id (#651's shape, #657). A read that could not reach the head, or
  // could not answer, refuses with "try again" rather than falling through.
  const readBasis = async (signer: string): Promise<EventFeed | null> => {
    const res = await readEventFeedSocResult(eventId, signer, { fresh: true });
    if (res.status === "absent") return null;
    if (res.status === "unavailable" || !res.scanClean) {
      console.warn(`[event] ${eventId}: owner edit refused - ${res.status === "unavailable" ? res.reason : "version scan inconclusive"}`);
      throw new Error(EVENT_BASIS_UNVERIFIED);
    }
    return res.feed;
  };

  const trustedSigner = await resolveCreatorFeedSigner(eventId);
  if (trustedSigner) {
    feed = await readBasis(trustedSigner);
    if (feed) source = "trusted-soc";
  }
  // The caller's own creator index is the second TRUSTED carrier: it is
  // platform-written, keyed by the verified parentAddress, and — unlike the global
  // directory — retains unlisted (skipAutoList) events. It is what lets an owner
  // edit/delete an unlisted client-signed event without the untrusted `signerHint`.
  if (!feed) {
    const own = (await getCreatorEvents(parentAddress)).find((e) => e.eventId === eventId);
    if (own?.creatorFeedSigner) {
      feed = await readBasis(own.creatorFeedSigner);
      if (feed) source = "trusted-soc";
    }
  }
  if (!feed) {
    const page = await readFeedPageWithRetry(topicEvent(eventId));
    feed = page ? decodeEventFeed(page, eventId) : null;
    if (feed) source = "platform";
  }
  if (!feed && signerHint) {
    feed = await readBasis(signerHint);
    if (feed) {
      // A hint-read feed MUST self-describe as owned by that exact signer.
      if (feed.creatorFeedSigner?.toLowerCase() !== signerHint.toLowerCase()) {
        throw new Error("Event not found");
      }
      source = "hint";
    }
  }
  if (!feed || !source) throw new Error("Event not found");
  if (feed.creatorAddress.toLowerCase() !== parentAddress.toLowerCase()) {
    throw new Error("Not the event creator");
  }
  return { feed, source };
}

export async function updateEventMetadata(opts: {
  eventId: string;
  /** VERIFIED parent address from auth middleware — never from the request body. */
  parentAddress: string;
  updates: EventMetaUpdates;
  /** Untrusted Phase B carrier hint (resolves unlisted client-owned events). */
  signerHint?: string;
  /** Stores a new image and returns its hash; run only once the owner and the edit check out. */
  storeImage?: () => Promise<string>;
}): Promise<EventFeed> {
  const { eventId, parentAddress, updates, signerHint, storeImage } = opts;
  const addr = parentAddress.toLowerCase();

  const { feed, source } = await resolveEventForOwner(eventId, addr, signerHint);
  // A tombstoned event is gone — editing it would resurrect a deleted feed.
  if (feed.deleted) throw new Error("Event not found");

  const updated: EventFeed = { ...feed };
  if (updates.title !== undefined) updated.title = updates.title;
  if (updates.tagline !== undefined) {
    if (updates.tagline) updated.tagline = updates.tagline;
    else delete updated.tagline;
  }
  if (updates.description !== undefined) updated.description = updates.description;
  if (updates.startDate !== undefined) updated.startDate = updates.startDate;
  if (updates.endDate !== undefined) updated.endDate = updates.endDate;
  if (updates.location !== undefined) updated.location = updates.location;
  if (updates.imageHash !== undefined) updated.imageHash = updates.imageHash as EventFeed["imageHash"];
  if (updates.tags !== undefined) {
    if (updates.tags.length) updated.tags = updates.tags;
    else delete updated.tags;
  }
  // The route has checked it is a place; stored raw (the snapshot normalises).
  if (updates.geo !== undefined) updated.geo = updates.geo;
  if (updates.subEnsLabel !== undefined) {
    // Typed `null`-only, so this branch cannot set. See EventMetaUpdates.
    delete updated.subEnsLabel;
  }
  if (updates.resale !== undefined) {
    if (updates.resale) updated.resale = updates.resale;
    else delete updated.resale;
  }

  // The MERGED feed, so an event made before places were required gains one on its
  // next edit rather than being re-signed without one.
  if (!eventHasPlace(updated.geo)) throw new Error(EVENT_PLACE_REQUIRED);

  // Validate the MERGED dates — a single-field update must not invert the range.
  const start = new Date(updated.startDate).getTime();
  const end = new Date(updated.endDate).getTime();
  if (isNaN(start) || isNaN(end)) throw new Error("Invalid event dates");
  if (end < start) throw new Error("endDate is before startDate");

  // #294: the contract's eventEndTs has no setter, so an endDate EXTENDED past
  // it sells tickets every mint refuses. Only an extension consults the chain —
  // shortening tightens the feed gate under the chain end and needs no read.
  if (updates.endDate !== undefined && updated.endDate !== feed.endDate) {
    const prevEnd = new Date(feed.endDate).getTime();
    if (!(end <= prevEnd)) {
      const { checkEndDateExtension } = await import("./end-date-guard.js");
      const verdict = await checkEndDateExtension({ series: updated.series, newEndMs: end });
      if (!verdict.ok) throw new Error(verdict.error);
    }
  }

  // Only now, with the caller the event's creator and the edit valid: stored any earlier,
  // anyone signed in could have bytes stored and listed on the gateway under any event id.
  if (storeImage) updated.imageHash = (await storeImage()) as EventFeed["imageHash"];

  // Legacy platform feed: server rewrites it — but ONLY when the basis came from
  // the platform feed itself (see the trust-boundary note above). Phase B: the
  // server has no key for the client-owned SOC; the route returns `updated` for
  // the client to re-sign (same contract as confirmSeriesOnChain).
  if (source === "platform" && !feed.creatorFeedSigner) {
    await writeFeedPage(topicEvent(eventId), encodeJsonFeed(updated), legacyEventFeedWrite(feed));
  }

  // Invalidate — never prime. On the hint path a forged-but-self-consistent feed
  // must not be able to seed the money-path cache; trusted paths simply re-resolve.
  invalidateEventCache(eventId);
  // The owner is about to sign the NEXT SOC version — drop the resolved-version
  // cache too, or the next read would serve the pre-edit version for its TTL.
  if (feed.creatorFeedSigner) {
    invalidateContentFeedVersion(feed.creatorFeedSigner, eventContentTopic(eventId));
  }

  // Mirror the edit into the per-creator index OFF the request path (the detail
  // feed the client re-signs is the source of truth; the index is discovery, and
  // the patch is non-fatal, so fire-and-forget is safe).
  void updateDirectoryEntriesMeta(updated, addr).catch((err) =>
    console.error("[event] directory meta mirror failed (non-critical):", err));
  // #37: the GLOBAL directory card is refreshed by rebuilding the snapshot — the
  // builder re-resolves this event's content into a fresh card (picking up the edit,
  // incl. tags), which also normalises + re-copies the tag facets.
  scheduleSnapshotRebuild(updated.eventId);
  return updated;
}

/**
 * Mirror edited metadata into the per-creator index (organiser view). Non-fatal:
 * the feed is the source of truth for the detail page; the index is discovery. The
 * entry is patched ONLY if its own platform-written `creatorAddress` matches the
 * verified caller. Through the creator's index queue, so it lands after the add it
 * may be racing and never builds on the same read as a delete (#942).
 *
 * #37: the GLOBAL directory is no longer patched here — its cards are rebuilt from
 * content by the snapshot builder (see the scheduleSnapshotRebuild call in the caller).
 */
function updateDirectoryEntriesMeta(updated: EventFeed, parentAddress: string): Promise<void> {
  const fields: Partial<EventDirectoryEntry> = {
    title: updated.title,
    tagline: updated.tagline ?? "",
    imageHash: updated.imageHash,
    startDate: updated.startDate,
    endDate: updated.endDate,
    location: updated.location,
  };
  return creatorIndexQueue.enqueue(updated.creatorAddress.toLowerCase(), {
    kind: "patch",
    eventId: updated.eventId,
    owner: parentAddress.toLowerCase(),
    fields,
  }).written;
}

// ---------------------------------------------------------------------------
// Delete event (only when zero orders exist)
// ---------------------------------------------------------------------------

/**
 * Delete an event iff NO tickets exist anywhere: on-chain claims (v2 series),
 * Swarm claim feeds (legacy series), pending approval requests, and live buyer
 * reservations must ALL be zero. Fail-closed: if any count cannot be verified,
 * the delete is refused rather than risking orphaned paid tickets. The gate
 * itself lives in delete-safety.ts (throws DeleteBlockedError → HTTP 409).
 *
 * "Delete" = tombstone the feed (Swarm feeds can't be erased; every read path
 * treats `deleted: true` as not-found) + remove the entry from BOTH directories.
 * On-chain registrations remain — harmless with zero claims. Phase B feeds are
 * client-owned: the server returns the tombstoned feed and the OWNER overwrites
 * their SOC with it (same contract as update-meta).
 */
export async function deleteEventIfNoOrders(opts: {
  eventId: string;
  /** VERIFIED parent address from auth middleware — never from the request body. */
  parentAddress: string;
  /** Untrusted Phase B carrier hint (resolves unlisted client-owned events). */
  signerHint?: string;
}): Promise<EventFeed> {
  const { eventId, parentAddress, signerHint } = opts;
  const addr = parentAddress.toLowerCase();

  const { feed, source } = await resolveEventForOwner(eventId, addr, signerHint);

  if (!feed.deleted) {
    await assertNoOrders(eventId, feed.series);
  }

  // Directory removals FIRST (the publicly visible effect), tombstone last —
  // a failure part-way leaves the event unlisted but alive, and the delete is
  // simply retried. All idempotent.
  // #37: global removal = tombstone the listing overlay (terminal, never re-lists)
  // + rebuild the snapshot so the card drops. The per-creator index is still a feed.
  setTombstoned(eventId);
  scheduleSnapshotRebuild(eventId);
  await removeEventFromCreatorDirectory(feed.creatorAddress, eventId, addr);

  const tombstoned: EventFeed = { ...feed, deleted: true, deletedAt: new Date().toISOString() };
  // Same trust rule as update-meta: only a platform-sourced basis may be
  // platform-written. Phase B: the owner overwrites their SOC client-side.
  if (source === "platform" && !feed.creatorFeedSigner) {
    await writeFeedPage(topicEvent(eventId), encodeJsonFeed(tombstoned), legacyEventFeedWrite(feed));
  }
  invalidateEventCache(eventId);
  if (feed.creatorFeedSigner) {
    invalidateContentFeedVersion(feed.creatorFeedSigner, eventContentTopic(eventId));
  }

  console.log(`[event] deleted ${eventId} (zero orders, source=${source})`);
  return tombstoned;
}

/** Remove an event's entry from its creator's index (delete is the ONE operation
 *  that trims this otherwise append-only directory). Ownership re-checked against
 *  the entry itself at the write boundary.
 *
 *  Through the creator's index queue (#942), so it applies after an add still
 *  retrying and the event ends removed. Answers after ONE attempt: when that
 *  attempt fails the removal is retried without the request, and the delete goes
 *  ahead - it is already terminal (`setTombstoned` ran first), so refusing now
 *  would leave the retry to trim an event the organiser was told is not deleted.
 *  Throws only when the removal is given up on before it was ever queued for retry. */
async function removeEventFromCreatorDirectory(
  creatorAddress: string,
  eventId: string,
  parentAddress: string,
): Promise<void> {
  await creatorIndexQueue.enqueue(creatorAddress.toLowerCase(), {
    kind: "remove",
    eventId,
    owner: parentAddress.toLowerCase(),
  }).firstAttempt;
}

// ---------------------------------------------------------------------------
// Read events
// ---------------------------------------------------------------------------

// 2-minute TTL cache — avoids repeat Swarm reads when multiple attendees
// hit create-checkout for the same event in a short window. Cache is
// explicitly invalidated on publish/update (see invalidateEventCache), so a
// longer TTL is safe and significantly reduces Swarm read pressure under
// bursty buy traffic.
/** `authored`: the server built this feed (create, chain-confirm) and handed it
 *  to the organiser to sign, rather than read it back from Swarm. */
/** `signer`: the feed signer the entry was read under, so a key-ring change (#186)
 *  turns it into a miss instead of serving the old generation's feed for the TTL. */
const _eventCache = new Map<string, { feed: EventFeed; expiresAt: number; authored: boolean; signer?: string }>();
const EVENT_CACHE_TTL_MS = 10 * 60_000;

/**
 * Decode an event feed and require it to be the feed that was ASKED for.
 *
 * A feed is fetched at a topic derived from `eventId`, but nothing checked that
 * the decoded body's own `eventId` field agreed — and for a Phase B event that
 * body is the CREATOR's client-signed SOC, so the field is untrusted input.
 *
 * That mattered because `applyOnChainEventIds` keys BOTH its "strip an id the
 * server's record contradicts" check and its tier-3 record write on
 * `feed.eventId` (lib/event/onchain-registry.ts). A feed mislabelling itself
 * misses the strip, so an id the server knows to be wrong survives into every
 * consumer that is not the checkout — the order counter behind delete-safety,
 * the door scanner's pack, the reservation and orders views.
 *
 * THE COMPARISON IS EXACT, and that is load-bearing rather than fussy: the
 * record lookup is a `Map.get` on `${eventId}|${seriesId}`, which is
 * case-SENSITIVE. A feed self-describing as `ABC…` fetched under `abc…` would
 * pass a case-insensitive check here and STILL miss the strip, leaving the
 * defect open. Nothing legitimate can differ even in case: ids are
 * `crypto.randomUUID()` (lowercase), and `topicEvent`'s component gate rejects
 * uppercase outright, so a case-varied id addresses a different feed anyway.
 *
 * A feed that does not know its own id is malformed whatever the intent, so
 * this returns null — "not found" — and every caller already degrades
 * correctly from that.
 *
 * Exported so the rule can be tested directly, the same way
 * `checkSeriesOnChainBinding` and `checkSalesWindow` are.
 */
export function decodeEventFeed(payload: Uint8Array, expectedEventId: string): EventFeed | null {
  const feed = decodeJsonFeed<EventFeed>(payload);
  if (!feed) return null;
  if (feed.eventId !== expectedEventId) {
    console.error(
      `[event] REJECTED a feed that does not identify as the event it was read under: ` +
      `asked for ${expectedEventId}, feed says ${JSON.stringify(feed.eventId)} — treating as not found`,
    );
    return null;
  }
  return feed;
}

/**
 * A client-owned event feed read, without collapsing its answers (#657).
 * `absent` also covers a feed that does not decode as this event (see
 * {@link decodeEventFeed}) - every caller treats that as not found.
 * `scanClean: false` means the version scan could not ask every question, so
 * the feed may be one the organiser has since replaced: fine to show, never to
 * keep in the money-path cache or to build the next version on.
 */
export type EventFeedSocRead =
  | { status: "found"; feed: EventFeed; scanClean: boolean }
  | { status: "absent" }
  | { status: "unavailable"; reason: string };

/**
 * Read a client-owned event detail feed (Phase B) as a SOC owned by `signer`.
 * The payload is the raw EventFeed JSON the client signed (≤4096 bytes); decode
 * with the null-tolerant feed decoder.
 *
 * Through the `event` DISCOVERY family: new events are stamped on Etherna and
 * older ones on WoCo, and which one is recorded only inside the payload, so the
 * scan asks both. The price: a scan-ending miss asks Etherna for every event,
 * so an Etherna outage makes these reads dirty (served, not cached) rather than
 * silently stale.
 */
export async function readEventFeedSocResult(
  eventId: string,
  signer: string,
  /** `fresh`: the result becomes a base someone signs - see readContentFeedJsonResult. */
  opts: { fresh?: boolean } = {},
): Promise<EventFeedSocRead> {
  // The organiser's CURRENT keys (#186) override any signer a caller brings: once the
  // account has a key ring, the feed lives under the ring's signer, and the signer
  // recorded at create is one a removed passkey may still hold. Keys that cannot be
  // read mean no read at all: falling back to the old signer is exactly that hole.
  const keys = await eventKeys(eventId);
  if (keys.kind === "unavailable") return { status: "unavailable", reason: `organiser keys unreadable: ${keys.reason}` };
  let res: Awaited<ReturnType<typeof readContentFeedJsonResult>>;
  try {
    res = await readContentFeedJsonResult(feedSignerFor(keys, signer).replace(/^0x/, ""), eventContentTopic(eventId), "event", {
      fresh: opts.fresh,
    });
  } catch (err) {
    return { status: "unavailable", reason: err instanceof Error ? err.message : String(err) };
  }
  if (res.status === "absent") return res;
  if (res.status === "unavailable") return { status: "unavailable", reason: res.reason ?? "unavailable" };
  const feed = decodeEventFeed(res.bytes, eventId);
  if (!feed) return { status: "absent" };
  // Keys that could not be read: served, never cached or built on.
  return { status: "found", feed: withAuthoritativeOrderKey(eventId, feed, keys), scanClean: res.scanClean };
}

/**
 * The same read for DISPLAY and other non-caching paths: the feed, or null for
 * anything else (so callers fall back to legacy). Never the basis of a cache
 * entry or an owner edit - those use {@link readEventFeedSocResult}.
 */
export async function readEventFeedSoc(eventId: string, signer: string): Promise<EventFeed | null> {
  const res = await readEventFeedSocResult(eventId, signer);
  return res.status === "found" ? res.feed : null;
}

/**
 * The directory's signer for a registered event is born here: the record pinned
 * at create (#670), not the organiser's own feed's description of itself. A
 * disagreement is the organiser's client naming a signer other than the one it
 * signs under - self-harm, so a log line, not an alarm.
 */
function resolutionSigner(eventId: string, feed: EventFeed): Hex0x | undefined {
  const recorded = getRecordedFeedSigner(eventId)?.signer;
  const claimed = feed.creatorFeedSigner?.toLowerCase() as Hex0x | undefined;
  if (recorded && claimed && recorded !== claimed) {
    console.error(
      `[event] ${eventId}: feed names signer ${claimed} but ${recorded} was recorded at create - the directory carries the record`,
    );
  }
  return recorded ?? feed.creatorFeedSigner;
}

/**
 * The organiser's content-feed signer, from a server-held source only - never a
 * request. First the record pinned at create (#670): zero I/O, and the only
 * source for an UNLISTED event. Then the public directory, for events created
 * before the record existed. Null for legacy (platform-signed) events and events
 * created without a signer: those read the platform feed.
 */
async function resolveCreatorFeedSigner(eventId: string): Promise<string | null> {
  const recorded = getRecordedFeedSigner(eventId);
  if (recorded) return recorded.signer;
  try {
    const entries = await listEvents();
    return entries.find((e) => e.eventId === eventId)?.creatorFeedSigner ?? null;
  } catch {
    return null;
  }
}

/**
 * Money-path-safe event read. The result is CACHED by eventId and shared with the
 * claim/payment path, so `signerHint` MUST be a TRUSTED, server-resolved carrier
 * (the global directory, or a server-written `SiteEventsIndex` entry) — NEVER a
 * signer supplied in a client request. A client-supplied address must go through
 * {@link getEventForDisplayMemo} instead, which never writes this cache. Passing an
 * untrusted hint here would let an attacker sign a fake event SOC under their own
 * key, prime this cache via the hint, and have a no-hint claim read serve the
 * forged price/recipient.
 *
 * @param signerHint  TRUSTED Phase B discovery carrier (directory / SiteEventsIndex).
 */
export async function getEvent(eventId: string, signerHint?: string): Promise<EventFeed | null> {
  return (await getEventRead(eventId, signerHint)).feed;
}

/**
 * {@link getEvent} for a caller that acts on what the event does NOT say (resale off, no such
 * ticket type, another price): throws when the read leaned on a fallback, which can be an
 * older version.
 */
export async function getSettledEvent(eventId: string): Promise<EventFeed | null> {
  const { feed, settled } = await getEventRead(eventId);
  if (!settled) throw new Error("the event could not be read for certain");
  return feed;
}

/**
 * {@link getEvent}, and whether its answer came from a clean read. `cacheable:
 * false` means the SOC's version scan could not ask every question: the feed is
 * served but was NOT cached, and a caller must not prime the cache with anything
 * built on it either (#657). `settled: false` adds the answers that leaned on a
 * fallback - the organiser's keys unreadable, or their feed unreadable so the
 * platform feed answered - for a display memo that must not keep them.
 */
async function getEventRead(
  eventId: string,
  signerHint?: string,
  /**
   * `fresh`: the answer becomes a base the organiser's client signs as the next
   * version (#657). A cache entry READ from Swarm can then be one version behind
   * - a re-sign relayed since does not invalidate it - so only an entry the
   * server authored itself is used, and the SOC read skips the version cache.
   */
  opts: { fresh?: boolean; /** One try at the platform feed, not {@link readFeedPageWithRetry}'s 13 s of them. */ once?: boolean } = {},
): Promise<{ feed: EventFeed | null; cacheable: boolean; settled: boolean; deleted?: true }> {
  const now = Date.now();
  const cached = _eventCache.get(eventId);
  const keys = await eventKeys(eventId);
  // An entry read under a signer the organiser's account has moved on from is a miss.
  const sameKeys = !cached || keys.kind !== "ring" || cached.signer === keys.feedSigner;
  // applyOnChainEventIds fills a series' onChainEventId from the server's chain
  // receipt when the signed feed lacks it (client SOC not re-signed). Applied on the
  // cache hit too so a feed cached BEFORE registration still flips to v2.
  if (cached && sameKeys && cached.expiresAt > now && (!opts.fresh || cached.authored)) {
    return {
      feed: await applyOnChainEventIds(withAuthoritativeOrderKey(eventId, cached.feed, keys)),
      cacheable: true,
      settled: keys.kind !== "unavailable",
    };
  }
  // Not the platform feed either: a Phase B event has none, and its keys are unknown.
  if (keys.kind === "unavailable") {
    console.warn(`[event] ${eventId}: organiser keys unreadable (${keys.reason}) - not served`);
    return { feed: null, cacheable: false, settled: false };
  }

  // Phase B: if the event has a known content-feed signer (hint or directory
  // carrier), read its client-signed SOC. Fall back to the legacy platform feed
  // when there is no signer (legacy event) or the SOC hasn't propagated yet.
  const signer = signerHint ?? (await resolveCreatorFeedSigner(eventId)) ?? undefined;
  let feed: EventFeed | null = null;
  let cacheable = true;
  let socUnavailable = false;
  if (signer) {
    const soc = await readEventFeedSocResult(eventId, signer, { fresh: opts.fresh });
    if (soc.status === "found") {
      feed = soc.feed;
      // A dirty scan's version is a lower bound: an organiser's newer version
      // may sit where the scan could not ask. Good enough to answer with - it is
      // what the server would have served anyway, and refusing would stop every
      // sale for the length of an Etherna outage - but not to keep for the
      // cache's ten minutes.
      cacheable = soc.scanClean;
    } else if (soc.status === "unavailable") socUnavailable = true;
  }
  if (!feed) {
    const page = await (opts.once ? readFeedPage(topicEvent(eventId)) : readFeedPageWithRetry(topicEvent(eventId)));
    feed = page ? decodeEventFeed(page, eventId) : null;
  }
  // A recorded event whose feed names another creator is not found (#670): the
  // feed's creator is who gets paid, and the organiser signs the feed.
  feed = acceptEventFeed(eventId, feed);
  // Tombstoned (deleted) events read as not-found on every path — money included.
  if (feed?.deleted) return { feed: null, cacheable, settled: cacheable && !socUnavailable, deleted: true };
  if (feed) {
    if (cacheable) {
      _eventCache.set(eventId, {
        feed,
        expiresAt: now + EVENT_CACHE_TTL_MS,
        authored: false,
        ...(signer ? { signer: feedSignerFor(keys, signer).toLowerCase() } : {}),
      });
    }
    else console.warn(`[event] ${eventId}: served from an inconclusive version scan - not cached`);
    await applyOnChainEventIds(feed);
    for (const s of feed.series) {
      console.log(`[event] Read series "${s.name}" payment:`, s.payment ? JSON.stringify(s.payment) : "FREE");
    }
  }
  return { feed, cacheable, settled: cacheable && !socUnavailable };
}

/** Max time to wait for the (slow, cold) global-directory carrier lookup before
 *  falling back to the client hint. Bounds latency for unlisted/cold reads while
 *  keeping the trusted carrier authoritative whenever the directory is responsive. */
const TRUSTED_CARRIER_TIMEOUT_MS = 4000;
const CARRIER_TIMED_OUT = Symbol("carrier timed out");

/**
 * Display-only event read that MAY use an UNTRUSTED, client-supplied signer.
 *
 * SECURITY (trust boundary): the TRUSTED global-directory carrier ALWAYS takes
 * precedence over the client hint — a forged `?signer=` must not spoof the
 * displayed content of a LISTED event. We resolve that carrier but BOUND the read
 * (the global directory can be slow/cold), and read the SOC with the trusted
 * carrier when present. The client hint is used ONLY when the event has no trusted
 * carrier (a skipAutoList/unlisted client event — the hint is then the sole way to
 * read it) or the directory lookup times out. It never feeds the money-path cache,
 * so a forged hint can never reach the money path — every money read uses the
 * trusted {@link getEvent}, never this. Its own display memo is keyed by the hint
 * ({@link getEventForDisplayMemo}).
 *
 * `degraded`: the answer leaned on a fallback - the hint used because the trusted
 * carrier lookup timed out or threw, a version scan that could not ask everywhere,
 * or the organiser's keys or feed unreadable. A degraded answer is shown, never
 * memoized: it is what the read could do this time, not what the event is.
 */
async function readEventForDisplay(
  eventId: string,
  untrustedSigner?: string,
): Promise<{ event: EventFeed | null; degraded: boolean }> {
  if (untrustedSigner) {
    let trustedCarrier: string | null = null;
    let carrierFailed = false;
    try {
      const found = await Promise.race([
        resolveCreatorFeedSigner(eventId),
        new Promise<typeof CARRIER_TIMED_OUT>((resolve) => setTimeout(() => resolve(CARRIER_TIMED_OUT), TRUSTED_CARRIER_TIMEOUT_MS)),
      ]);
      if (found === CARRIER_TIMED_OUT) carrierFailed = true;
      else trustedCarrier = found;
    } catch {
      carrierFailed = true;
    }
    // Trusted carrier wins; the hint is the fallback only when there is none. The
    // creator check too, so the page and the checkout give one answer (#670).
    const res = await readEventFeedSocResult(eventId, trustedCarrier ?? untrustedSigner);
    const soc = acceptEventFeed(eventId, res.status === "found" ? res.feed : null);
    if (soc) return { event: soc.deleted ? null : soc, degraded: carrierFailed || (res.status === "found" && !res.scanClean) };
    if (res.status === "unavailable") return { event: (await getEventRead(eventId)).feed, degraded: true };
  }
  const read = await getEventRead(eventId);
  return { event: read.feed, degraded: !read.settled };
}

// The public event page reads this on every visit, and its two inputs (the key ring
// anchor and the feed's latest version) are each cached for only 30 s, so a page seen a
// few times an hour paid a chain read and a feed scan each time: 2-3 s before its title
// showed (measured 2026-11-24). Display only - the money path never reads it.
// Keyed by event AND the caller's signer hint: a hint is client input, and a key of the
// event alone would let one caller's hint decide what every visitor sees. An event with a
// signer recorded at create never comes here: `event-details.ts` keeps one copy for all.
// A found event is answered for 30 s, then answered stale for up to an hour while one
// read refreshes it behind; "not found" for 5 s and never stale (a new event would hide).
// invalidateEventCache clears every key of an event, so a server-side edit shows at once.
// A degraded read (readEventForDisplay) is answered but never memoized. A new key-ring
// generation for an organiser (#186: a passkey removed) drops every entry of their
// events, so nothing read under keys they have left outlives the moment this server
// learns of it. The order key a memoized entry carries can still trail a ring change
// this server has not seen yet: checkout's ORDER_KEY_STALE names the current key and
// the buyer's client retries with it.
const eventDisplayMemo = createDisplayReadMemo<EventFeed | null>({
  ttlMs: 30_000,
  emptyTtlMs: 5_000,
  staleMs: 60 * 60_000,
  isEmpty: (event) => event === null,
  maxKeys: 2048,
});

// invalidateWhere detaches every read in flight too, including the one whose ring read
// found the new generation: that answer is not memoized, one extra cold read per generation.
onKeyRingGeneration((account) =>
  eventDisplayMemo.invalidateWhere((event) => event?.creatorAddress?.toLowerCase() === account),
);

const eventDisplayKeyPrefix = (eventId: string) => `${eventId}|`;

/**
 * The public event read ({@link readEventForDisplay}) through the display memo.
 * `error` = the read threw (the route's 500); null = not found (404).
 */
export async function getEventForDisplayMemo(eventId: string, untrustedSigner?: string): Promise<DisplayRead<EventFeed | null>> {
  return eventDisplayMemo.read(`${eventDisplayKeyPrefix(eventId)}${untrustedSigner ?? ""}`, async () => {
    try {
      const r = await readEventForDisplay(eventId, untrustedSigner);
      return r.degraded ? { status: "ok", data: r.event, keep: false } : { status: "ok", data: r.event };
    } catch (err) {
      console.error(`[event] ${eventId}: display read failed:`, err);
      return { status: "error" };
    }
  });
}

/**
 * Event read for an AUTHENTICATED route acting on the caller's own event.
 *
 * `getEvent`'s only discovery carrier is the GLOBAL directory, which a
 * `skipAutoList` (unlisted) event is never added to — and a Phase B client-signed
 * event writes no platform feed either — so every organiser route reading such an
 * event with `getEvent(eventId)` 404s on its own creator's request.
 *
 * The caller's OWN creator index closes that gap and is TRUSTED, not client input:
 * the server mints `eventId` and stamps `creatorAddress` from the verified
 * `parentAddress` at create time, and the index is platform-written and never pruned
 * when an event is unlisted. So an entry for `eventId` under `parentAddress` can only
 * exist because this caller really did create that event.
 *
 * Resolution order: zero-I/O cache peek (a just-published event is already primed) →
 * the caller's own creator index → `getEvent`'s full trusted resolution (listed and
 * legacy platform-signed events).
 *
 * NON-CACHING on the creator-index path by design: an organiser read must never
 * decide what a later claim/payment read sees (see {@link getEvent}). Ownership is
 * still the caller's to enforce — this returns any event it can resolve, so routes
 * keep their own `creatorAddress === parentAddress` 403 check.
 */
export async function getEventForOwner(
  eventId: string,
  parentAddress: string,
): Promise<EventFeed | null> {
  return (await getEventForOwnerRead(eventId, parentAddress)).feed;
}

/**
 * {@link getEventForOwner}, and whether the feed may be handed back for the
 * organiser to re-sign (#657): only off a read that showed it is the head. The
 * cache holds only such reads; a dirty SOC scan is served, never re-signed.
 */
export async function getEventForOwnerRead(
  eventId: string,
  parentAddress: string,
  /** `fresh` when the feed may be handed back for re-signing - see getEventRead. */
  opts: { fresh?: boolean } = {},
): Promise<{ feed: EventFeed | null; resignable: boolean }> {
  const local = await resolveOwnEventLocallyRead(eventId, parentAddress, opts);
  if (local) return local;
  const { feed, cacheable } = await getEventRead(eventId, undefined, opts);
  return { feed, resignable: cacheable };
}

/**
 * The TRUSTED, fast half of {@link getEventForOwner}: cache peek → caller's own
 * creator index. Never falls back to {@link getEvent}, whose missing-feed retry
 * ladder costs ~13s — callers that have a cheaper next step (a remote source
 * server, say) resolve locally first and choose their own fallback.
 */
export async function resolveOwnEventLocally(
  eventId: string,
  parentAddress: string,
): Promise<EventFeed | null> {
  return (await resolveOwnEventLocallyRead(eventId, parentAddress))?.feed ?? null;
}

async function resolveOwnEventLocallyRead(
  eventId: string,
  parentAddress: string,
  opts: { fresh?: boolean } = {},
): Promise<{ feed: EventFeed; resignable: boolean } | null> {
  const cached = await cachedUnderCurrentKeys(eventId, { authoredOnly: opts.fresh });
  if (cached) return { feed: await applyOnChainEventIds(cached), resignable: true };

  const own = (await getCreatorEvents(parentAddress)).find((e) => e.eventId === eventId);
  if (!own?.creatorFeedSigner) return null;
  const res = await readEventFeedSocResult(eventId, own.creatorFeedSigner, opts);
  if (res.status !== "found" || res.feed.deleted) return null;
  return { feed: await applyOnChainEventIds(res.feed), resignable: res.scanClean };
}

/**
 * Read a client-signed event SOC by a signer the SERVER resolved and vouches for
 * (creator index, directory carrier, or a value it stamped into its own
 * HMAC-authenticated door-pass record). NEVER pass a signer taken from a client
 * request — that is {@link getEventForDisplayMemo}'s job.
 *
 * `applyOnChainEventIds` is not optional here: `/pack` and the dashboard branch
 * v2-vs-v1 on `series.onChainEventId`, which a raw SOC read does not carry when the
 * client never re-signed the feed after registration. Skip it and a v2 series
 * silently degrades to the v1 branch with no `slotOwners` — the door scanner would
 * be unable to verify tickets offline.
 *
 * Non-caching: never primes the shared money-path cache (see {@link getEvent}).
 */
export async function getEventBySigner(eventId: string, signer: string): Promise<EventFeed | null> {
  const feed = await readEventFeedSoc(eventId, signer);
  if (!feed || feed.deleted) return null;
  return applyOnChainEventIds(feed);
}

/** Told each event this server creates, changes or confirms on chain: for anything kept that is built from it. */
const eventChangedListeners: ((eventId: string) => void)[] = [];
export function onEventChanged(fn: (eventId: string) => void): void {
  eventChangedListeners.push(fn);
}
function eventChanged(eventId: string): void {
  for (const fn of eventChangedListeners) fn(eventId);
}

/** Invalidate the event cache after a publish/update so the next read is fresh. */
export function invalidateEventCache(eventId: string): void {
  _eventCache.delete(eventId);
  eventDisplayMemo.invalidatePrefix(eventDisplayKeyPrefix(eventId));
  eventChanged(eventId);
}

/**
 * {@link getEvent}'s read, tried once, for a copy that is kept and shown (`event-details.ts`,
 * `site-events-list.ts`). `whole: false` = it could not be read for certain, or is missing with
 * nothing to say it was deleted: it may be shown but not kept. `fresh`: its organiser signed
 * something a moment ago, so a copy read before that may be one version behind.
 */
export async function getEventOnce(
  eventId: string,
  signerHint: string | undefined,
  opts: { fresh: boolean },
): Promise<{ feed: EventFeed | null; whole: boolean }> {
  const { feed, settled, deleted } = await getEventRead(eventId, signerHint, { ...opts, once: true });
  return { feed, whole: settled && (feed !== null || deleted === true) };
}

/**
 * TRUSTED, zero-I/O peek at the event cache (server-authored or trusted-source
 * entries only — see getEvent/primeEventCache). Lets infrequent routes (/list)
 * cover the just-published window without getEvent's slow missing-feed retry
 * ladder when the event doesn't exist locally.
 */
/**
 * {@link peekEventCache} with the money path's key rule (#186): an entry read under a
 * signer the organiser's account has left is not served, and the feed carries the
 * current order key. For callers that can afford one cached ring lookup.
 */
async function cachedUnderCurrentKeys(eventId: string, opts: { authoredOnly?: boolean } = {}): Promise<EventFeed | null> {
  const feed = peekEventCache(eventId, opts);
  if (!feed) return null;
  const keys = await eventKeys(eventId);
  if (keys.kind === "unavailable") return feed;
  if (keys.kind === "ring" && _eventCache.get(eventId)?.signer !== keys.feedSigner) return null;
  return withAuthoritativeOrderKey(eventId, feed, keys);
}

export function peekEventCache(eventId: string, opts: { authoredOnly?: boolean } = {}): EventFeed | null {
  const cached = _eventCache.get(eventId);
  if (!cached || cached.expiresAt <= Date.now()) return null;
  if (opts.authoredOnly && !cached.authored) return null;
  return cached.feed.deleted ? null : cached.feed;
}

/**
 * Prime the event cache with a server-AUTHORED feed (create / chain-confirm). The
 * server built this feed, so it is the most-trusted source possible — safe to seed
 * the money-path cache directly. This bridges the discovery-carrier propagation gap:
 * right after publish the global-directory entry that resolveCreatorFeedSigner needs
 * hasn't propagated, and a Phase B event has no platform feed to fall back to, so an
 * immediate reserve/claim would 404 "Event not found" until a refresh. Seeding the
 * cache lets that first read succeed; the carrier is authoritative again after TTL.
 */
export function primeEventCache(eventId: string, feed: EventFeed): void {
  _eventCache.set(eventId, {
    feed,
    expiresAt: Date.now() + EVENT_CACHE_TTL_MS,
    authored: true,
    ...(feed.creatorFeedSigner ? { signer: feed.creatorFeedSigner.toLowerCase() } : {}),
  });
  // Create and chain-confirm come here, not through invalidateEventCache: a display entry
  // from before them would lack the series' onChainEventId.
  eventDisplayMemo.invalidatePrefix(eventDisplayKeyPrefix(eventId));
  eventChanged(eventId);
}

export async function listEvents(): Promise<EventDirectoryEntry[]> {
  // #37: the global directory is now the immutable chain-log snapshot — a read is
  // 1 pointer-feed read + 1 blob fetch (SWR-cached in getEventsSnapshot), regardless
  // of event count. SnapshotCard is a superset of EventDirectoryEntry (it also carries
  // `tags` for client-side discovery filtering), so the cards satisfy the return type
  // directly. Empty before the first snapshot exists (fresh cutover) → empty directory.
  const snap = await getEventsSnapshot();
  return snap?.cards ?? [];
}

// ---------------------------------------------------------------------------
// Directory helpers
// ---------------------------------------------------------------------------

export { addToEventDirectory as addEventToDirectory };

/** Strip empty/default fields to keep directory entries small (more fit on page 0). */
function compactEntry(e: EventDirectoryEntry): EventDirectoryEntry {
  const compact: Record<string, unknown> = {
    eventId: e.eventId,
    title: e.title,
    imageHash: e.imageHash,
    startDate: e.startDate,
    creatorAddress: e.creatorAddress,
    seriesCount: e.seriesCount,
    totalTickets: e.totalTickets,
    createdAt: e.createdAt,
  };
  if (e.endDate) compact.endDate = e.endDate;
  if (e.location) compact.location = e.location;
  if (e.apiUrl) compact.apiUrl = e.apiUrl;
  if (e.tagline) compact.tagline = e.tagline;
  // Discovery carrier — must survive compaction so readers can resolve the SOC.
  if (e.creatorFeedSigner) compact.creatorFeedSigner = e.creatorFeedSigner;
  return compact as unknown as EventDirectoryEntry;
}

/**
 * Returns true if the organiser has at least one event that has demonstrably
 * completed (endDate, or startDate as fallback, + 24 hours is in the past).
 * Used to decide whether to force escrow on new paid events.
 */
export async function isOrganiserTrusted(creatorAddress: string): Promise<boolean> {
  const events = await getCreatorEvents(creatorAddress);
  const now = Date.now();
  const twentyFourHoursMs = 24 * 60 * 60 * 1000;
  return events.some((e) => {
    const completionDate = e.endDate ?? e.startDate;
    const completionTime = new Date(completionDate).getTime();
    return completionTime + twentyFourHoursMs < now;
  });
}

/**
 * A creator's index as a paged directory (`swarm/paged-feed.ts`, #950): page 0
 * holds the newest entries, one immutable blob the rest, and page 0 is the commit.
 * Read strictly before every write - an entry a failed read missed would be
 * deleted by the rewrite - and for display through `creatorEventsMemo`.
 */
const creatorIndex = (creator: string): PagedDirectory<EventDirectoryEntry> => ({
  topic: (p) => topicCreatorDirectory(creator, p),
  envelope: ({ items, updatedAt }) => ({ v: 1, entries: items, updatedAt }),
  items: (env) => (env as { entries?: EventDirectoryEntry[] }).entries,
});

/**
 * Add an event to its creator's per-creator index (organiser dashboard view).
 *
 * #37: the GLOBAL public directory is no longer written here — membership moved to
 * the listing overlay + chain-log snapshot (see listing-state.ts / directory-snapshot.ts).
 * This function now maintains ONLY the per-creator Swarm index, which stays a feed
 * (O(few) per creator, retains unlisted events, trusted carrier for owner reads).
 *
 * Through the creator's index queue (#942). A new organiser's index has never been
 * written, and the display reads before their first event (the gate, the trust
 * check, the dashboard) can put its index-0 chunk on bee 2.8's one-minute skip
 * list, so the strict read errors. That used to drop the first event from the
 * index for good. Now it is retried past the window, and a change given up on is
 * logged whole for replay. Event creation never waits for it.
 */
async function addToEventDirectory(
  entry: EventDirectoryEntry,
): Promise<void> {
  return creatorIndexQueue.enqueue(entry.creatorAddress.toLowerCase(), { kind: "add", entry }).written;
}

/**
 * One change to a creator's index. Every kind is a pure transform of the strictly
 * read index, applied in arrival order by the creator's queue, so an add, a
 * metadata patch and a delete of one event never build on one read and undo each
 * other. Never merged (no `idOf`): an add then a remove must end removed, a remove
 * then an add present, and a patch must not move its entry - "the later change
 * wins" composes none of them.
 */
type CreatorIndexChange =
  | { kind: "add"; entry: EventDirectoryEntry }
  | { kind: "patch"; eventId: string; owner: string; fields: Partial<EventDirectoryEntry> }
  | { kind: "remove"; eventId: string; owner: string };

/** The same array back when the change does nothing, so a round of no-ops writes nothing. */
function applyCreatorIndexChange(entries: EventDirectoryEntry[], change: CreatorIndexChange): EventDirectoryEntry[] {
  const eventId = change.kind === "add" ? change.entry.eventId : change.eventId;
  const i = entries.findIndex((e) => e.eventId === eventId);
  if (change.kind === "add") return i === -1 ? [change.entry, ...entries] : entries;
  // Ownership re-checked against the entry's own platform-written creatorAddress.
  if (i === -1 || entries[i]!.creatorAddress.toLowerCase() !== change.owner) return entries;
  if (change.kind === "remove") return entries.filter((_, j) => j !== i);
  const next = [...entries];
  next[i] = { ...entries[i]!, ...change.fields };
  return next;
}

const creatorIndexQueue = createFirstWriteRetryQueue<EventDirectoryEntry[], CreatorIndexChange>({
  label: "[event] Creator index",
  healthKey: "eventIndex",
  read: async (creator) => (await readPagedDirectoryForWrite(creatorIndex(creator))).items,
  write: async (creator, existing, changes) => {
    const updated = changes.reduce(applyCreatorIndexChange, existing);
    if (updated === existing) return;
    await writePagedDirectory(creatorIndex(creator), updated.map(compactEntry));
    invalidateCreatorEventsCache(creator);
    console.log(`[event] Creator index updated for ${creator}: ${updated.length} events`);
  },
  replayPayload: (creator, change) => ({ creator, ...change }),
});

/** Tests only — the index's remove and patch paths, which sit behind owner checks that need a chain. */
export const __creatorIndexTestHooks = {
  remove: removeEventFromCreatorDirectory,
  patch: updateDirectoryEntriesMeta,
};

// Memo for getCreatorEvents — collapses repeated reads across page loads, tabs,
// and the burst when CreatorHome + DashboardIndex + EventsTab all fetch the same
// address in parallel. 5 minutes matches the SITE_EVENTS_FULL_TTL pattern used
// on the public bundled endpoint. Every index write clears it, so a freshly
// published event appears immediately for its author.
//
// A definite "no index yet" is memoized too, for 60 s (#942): a new organiser's
// gate checks, trust check and dashboard read it before their first event, and
// those misses put its index-0 chunk on bee's skip list just before the write
// (display-read-memo.ts). An unreadable index is never memoized.
const creatorEventsMemo = createDisplayReadMemo<EventDirectoryEntry[]>({
  ttlMs: 5 * 60_000,
  emptyTtlMs: 60_000,
  isEmpty: (entries) => entries.length === 0,
});

export function invalidateCreatorEventsCache(ethAddress: string): void {
  creatorEventsMemo.invalidate(ethAddress.toLowerCase());
}

/**
 * The creator's index for display and for the callers that look an event up in
 * it: [] when it is absent and also when it cannot be read. Every caller reads
 * [] as the restrictive answer (gate locked, organiser not trusted, no trusted
 * carrier), so the memoized absent can only keep a door shut for its 60 s, never
 * open one - and it is only memoized when bee says the feed was never written and
 * this server has no newer write of it (`readFeedPageStrict`, `forWrite: false`).
 * An overflow that cannot be read is an error too, never page 0 alone.
 * Never the base of an index write: that is `readPagedDirectoryForWrite`.
 */
export async function getCreatorEvents(ethAddress: string): Promise<EventDirectoryEntry[]> {
  return (await readCreatorEvents(ethAddress)) ?? [];
}

/** The same list, null when it cannot be read: for a caller to whom "none" is not the safe answer. */
export async function readCreatorEvents(ethAddress: string): Promise<EventDirectoryEntry[] | null> {
  const key = ethAddress.toLowerCase();
  const res = await creatorEventsMemo.read(key, () => loadCreatorEvents(key));
  return res.status === "ok" ? res.data : null;
}

async function loadCreatorEvents(creator: string): Promise<DisplayRead<EventDirectoryEntry[]>> {
  const res = await readPagedDirectoryForDisplay(creatorIndex(creator));
  return res.status === "ok" ? { status: "ok", data: res.data.items } : res;
}

