import type {
  EventFeed,
  EventDirectoryEntry,
  SnapshotCard,
  CreateEventV3Request,
  UpdateEventMetaRequest,
  CreateEventResponse,
  SeriesClaimStatus,
  OrderEntry,
  OrganiserKeyBindingV1,
} from "@woco/shared";
export type { OrderEntry };
import { authPost, authGet, get, apiBase, authStream, currentSiteId } from "./client.js";
import { apiError, refusalText } from "./errors.js";
import { pagesChanged } from "./pages-changed.js";
import type { Ledger2RelayItem, Ledger2RelayResult } from "@woco/shared/ticket/ledger2-terms";
import { auth } from "../auth/auth-store.svelte.js";
import type { RequestSigningOptions } from "../auth/request-session.js";
import { eventContentTopic, orderKeyRef } from "@woco/shared";
import { assertAssembledFeedMatches, assertFeedIsOurs } from "./assembled-feed.js";
import { writeContentFeed, type ContentFeedSigner } from "../swarm/content-feed.js";
import { feedRouteFor } from "../swarm/gateways.js";
import { trashFeedOnManifest } from "../manifest/feed-log.js";

export interface PublishProgress {
  type: "progress";
  phase: string;
  current: number;
  total: number;
  message: string;
}

/**
 * Sign + upload an event detail feed as the user's client-owned SOC. The server
 * never writes this feed — the owner does, here. Used on publish and whenever a
 * server op (on-chain registration, sub-ENS stamp) hands back an updated feed.
 *
 * `knownVersion` skips the latest-version probe (a missing-chunk network search):
 * pass it ONLY within the publish flow, where the eventId was minted this request
 * (version 0) or the previous write's version is in hand (+1). Returns the version
 * written so the caller can chain the next exact write.
 */
export async function signEventFeedSoc(
  feed: EventFeed,
  signer: ContentFeedSigner,
  knownVersion?: number,
  /** A passkey removal moving the feed to the NEXT generation's signer (#186) names
   *  that generation's order key: the account's current one is still the old. */
  nextGenerationOrderKeyRef?: string,
  /** A removal's copy: wait out the relay's write budget rather than fail half way. */
  opts: { paceWhenBusy?: boolean } = {},
): Promise<number> {
  // The one guard every event-feed signature passes (#642) — see assertFeedIsOurs.
  assertFeedIsOurs(feed, {
    feedSigner: signer.address,
    parent: auth.parent ?? "",
    orderKeyRef:
      feed.encryptionKeyRef !== undefined ? (nextGenerationOrderKeyRef ?? (await ownOrderKeyRef(signer.address))) : undefined,
  });
  const version = await writeContentFeed({
    signerPrivKey: signer.privKey,
    topic: eventContentTopic(feed.eventId),
    data: feed,
    ...(knownVersion !== undefined ? { knownVersion } : {}),
    ...(opts.paceWhenBusy ? { paceWhenBusy: true } : {}),
    // Route the stamp to the batch the event content lives on. The feed carries its
    // own storage gateway (Etherna user batch vs WoCo); without this, an Etherna
    // event's detail SOC would be stamped on the WoCo batch on every edit/restamp.
    route: feedRouteFor(feed.gatewayUrl),
  });
  pagesChanged();
  return version;
}

/**
 * This organiser's order-key ref: the content address of the X-Wing key derived
 * from THEIR current account secret (#642, #186). Memoised per feed signer — the
 * signer is a KDF of the same secret, so neither another account nor another
 * generation can hit another's entry. The lattice
 * code loads here, on the first sign that needs it.
 */
const _ownOrderKeyRef = new Map<string, string>();
async function ownOrderKeyRef(feedSignerAddress: string): Promise<string> {
  const key = feedSignerAddress.toLowerCase();
  const hit = _ownOrderKeyRef.get(key);
  if (hit) return hit;
  // The CURRENT generation's key (#186), the one the feed signer comes from too.
  const secrets = await auth.getAccountSecrets({ toSeal: true });
  if (!secrets) throw new Error("Your account keys are locked, so the event can't be checked before signing - confirm it's you and try again.");
  const { deriveXWingKeypairFromSeed } = await import("@woco/shared/crypto/xwing");
  const ref = orderKeyRef(deriveXWingKeypairFromSeed(secrets.current).publicKey);
  _ownOrderKeyRef.set(key, ref);
  return ref;
}

/**
 * Create event with streaming progress (v2 — manifest-based).
 * Reads NDJSON from the server and calls onProgress for each update.
 *
 * @param baseUrlOverride  Target a different API server (e.g. organiser's self-hosted backend).
 * @param feedSigner  Phase B: when provided, the event becomes a CLIENT-OWNED feed —
 *   the server stamps `feedSigner.address` into the directory (discovery carrier) and
 *   skips the platform write, returning the assembled feed for the client to sign as a
 *   SOC here. Only valid against the default server (the SOC upload targets apiBase's
 *   postage batch), so callers MUST pass null when baseUrlOverride is set.
 * @param opts.deferFeedSign  Skip the SOC write here and hand the unsigned feed back
 *   in `result.eventFeed`. For paid-series publishes the caller signs ONCE after
 *   on-chain registration (a version-0 write here would be obsolete the moment the
 *   post-registration re-sign lands — one wasted round trip + stamped chunk per
 *   publish). The caller then OWNS the write: it must sign version 0 even when
 *   registration fails, or the event is unreadable once the server cache expires.
 */
export async function createEventStreaming(
  req: CreateEventV3Request,
  onProgress?: (p: PublishProgress) => void,
  baseUrlOverride?: string,
  feedSigner?: ContentFeedSigner | null,
  opts: { deferFeedSign?: boolean } = {},
): Promise<CreateEventResponse> {
  const base = baseUrlOverride ?? apiBase;
  // Stamp the signer address into the request so the server carries it into the
  // directory entry and returns the feed for SOC signing instead of platform-writing.
  if (feedSigner) {
    req = { ...req, creatorFeedSigner: feedSigner.address as `0x${string}` };
  }
  const bodyText = JSON.stringify(req);
  const path = "/api/events";
  // Through authStream, not a hand-rolled fetch: publish is a path passkey
  // organisers hit routinely, and building headers here kept the pre-#107
  // behaviour where a rejected delegation wedged the user until they signed out
  // and back in (#108). authStream recovers once and replays, which is safe
  // because requireAuth rejects before the handler runs.
  const resp = await authStream("POST", path, bodyText, base);

  if (!resp.ok) {
    try {
      const json = await resp.json();
      return { ok: false, error: json.error || "Request failed" };
    } catch {
      return { ok: false, error: `Request failed (${resp.status})` };
    }
  }

  const reader = resp.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let result: CreateEventResponse = { ok: false, error: "No response" };
  // Phase B: the client-signed event feed the server hands back in `done`.
  let pendingFeed: EventFeed | null = null;

  const handleEvent = (ev: any) => {
    if (ev.type === "progress") onProgress?.(ev as PublishProgress);
    else if (ev.type === "done") {
      result = { ok: true, eventId: ev.data?.eventId };
      if (ev.data?.eventFeed) pendingFeed = ev.data.eventFeed as EventFeed;
    } else if (ev.type === "error") result = { ok: false, error: ev.error };
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop()!;
    for (const line of lines) {
      if (!line.trim()) continue;
      try { handleEvent(JSON.parse(line)); } catch { /* skip unparseable lines */ }
    }
  }
  if (buffer.trim()) {
    try { handleEvent(JSON.parse(buffer)); } catch { /* ignore */ }
  }

  // Phase B: sign + upload the event detail feed as a client-owned SOC. The server
  // only stamped the directory carrier; the feed itself is unreadable until this
  // lands, so a failure here fails the publish (the organiser retries).
  // The eventId was minted by the server THIS request, so the topic is fresh —
  // version 0 is exact and the latest-version probe (missing-chunk searches) is
  // skipped. A retried publish gets a NEW eventId, so 0 can never collide.
  if (result.ok && feedSigner && pendingFeed) {
    try {
      assertAssembledFeedMatches(req, pendingFeed, { feedSigner: feedSigner.address, parent: auth.parent ?? "" });
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
    if (opts.deferFeedSign) {
      // Caller signs after registration (see @param deferFeedSign).
      result = { ...result, eventFeed: pendingFeed };
    } else {
      try {
        onProgress?.({ type: "progress", phase: "finalize", current: 0, total: 1, message: "Publishing your event page…" });
        await signEventFeedSoc(pendingFeed, feedSigner, 0);
        onProgress?.({ type: "progress", phase: "finalize", current: 1, total: 1, message: "Event page published" });
        result = { ...result, eventFeed: pendingFeed };
      } catch (e) {
        return { ok: false, error: `Couldn't publish your event page: ${e instanceof Error ? e.message : String(e)}` };
      }
    }
  }

  return result;
}

/**
 * Edit event-level metadata (title/tagline/description/dates/location/image).
 * Series data is manifest-committed + on-chain anchored — not editable.
 *
 * Phase B: the server only patches the platform directory entries and returns
 * the merged feed; the feed OWNER re-signs the event SOC here. Legacy events
 * are platform-rewritten server-side (merged feed still returned for the UI).
 *
 * @param opts.image       base64/data-URL replacement image (server uploads + whitelists).
 * @param opts.gatewayUrl  the event's storage gateway — routes the image stamp to its batch.
 * @param opts.feedSigner  the organiser's content-feed signer (Phase B). Its address is
 *   sent as the carrier hint so UNLISTED client-owned events resolve server-side.
 */
export async function updateEventMeta(
  eventId: string,
  updates: Pick<UpdateEventMetaRequest, "title" | "tagline" | "description" | "startDate" | "endDate" | "location" | "tags" | "geo" | "subEnsLabel">,
  opts: { image?: string; gatewayUrl?: string; feedSigner?: ContentFeedSigner | null } = {},
): Promise<EventFeed | null> {
  const resp = await authPost<{ eventId: string; eventFeed?: EventFeed }>(
    `/api/events/${eventId}/update-meta`,
    {
      ...updates,
      ...(opts.image ? { image: opts.image } : {}),
      ...(opts.gatewayUrl ? { gatewayUrl: opts.gatewayUrl } : {}),
      ...(opts.feedSigner ? { signer: opts.feedSigner.address } : {}),
    } satisfies UpdateEventMetaRequest,
  );
  if (!resp.ok) throw new Error(resp.error || "Failed to update event");

  // Phase B: re-sign the client-owned SOC with the merged feed. Only when the
  // returned feed is OURS — the SOC key must never sign a feed it doesn't own.
  const feed = resp.data?.eventFeed;
  if (feed?.creatorFeedSigner && opts.feedSigner
      && feed.creatorFeedSigner.toLowerCase() === opts.feedSigner.address.toLowerCase()) {
    await signEventFeedSoc(feed, opts.feedSigner);
    return feed;
  }
  return feed ?? null;
}

/**
 * Delete an event — only possible while it has ZERO orders (the server verifies
 * on-chain claims and live buyer holds, fail-closed). Feeds can't be erased from Swarm, so "delete" = tombstone: the
 * server removes both directory entries and, for Phase B events, hands back the
 * tombstoned feed for the OWNER to overwrite their SOC with here. The manifest
 * entry moves to trash so a future batch migration drops the feed.
 */
export async function deleteEvent(
  eventId: string,
  opts: { feedSigner?: ContentFeedSigner | null } = {},
): Promise<void> {
  const resp = await authPost<{ eventId: string; eventFeed?: EventFeed }>(
    `/api/events/${eventId}/delete`,
    { ...(opts.feedSigner ? { signer: opts.feedSigner.address } : {}) },
  );
  if (!resp.ok) throw new Error(resp.error || "Failed to delete event");

  const feed = resp.data?.eventFeed;
  if (feed?.creatorFeedSigner && opts.feedSigner
      && feed.creatorFeedSigner.toLowerCase() === opts.feedSigner.address.toLowerCase()) {
    await signEventFeedSoc(feed, opts.feedSigner);
  }
  // Manifest bookkeeping (best-effort): the feed is deletion-by-omission on the
  // next batch migration once its entry sits in trash.
  void trashFeedOnManifest("event", eventContentTopic(eventId));
}

/** Refund progress of a cancelled event (#644): counts and totals only, no buyer data. */
export interface CancellationProgress {
  cancelled: boolean;
  cancelledAt?: string;
  /** Whether our platform fee goes back to the organiser with each refund. */
  feeReturned?: boolean;
  sales?: number;
  done?: number;
  inProgress?: number;
  /** Refunds Stripe is holding until the organiser's Stripe balance can cover them. */
  waitingForFunds?: number;
  waitingForBuyer?: number;
  disputed?: number;
  needsAttention?: number;
  settled?: boolean;
  /** Minor units per currency. */
  totals?: Record<string, { charged: number; refunded: number }>;
  /** Buyers WoCo itself emailed about the cancellation and their refund (#798), and those it could not reach. */
  notified?: number;
  unreachable?: number;
}

/**
 * Cancel an event and refund every buyer (#644). One-way. The server refuses
 * unless `confirmTitle` is the event's exact name, stops sales at once and
 * refunds in the background. For a Phase B event the returned feed carries
 * `cancelledAt` and is re-signed here so the organiser's own page shows the
 * banner; a re-sign that fails does NOT undo anything (`feedUpdated: false`) —
 * sales are already stopped server-side and every API read shows it.
 */
export async function cancelEvent(
  eventId: string,
  confirmTitle: string,
  opts: {
    feedSigner?: ContentFeedSigner | null;
    /** A ledger2 event's signed cancels, one per ticket type (`lib/ledger2/organiser-changes.ts`). */
    chainCancels?: Ledger2RelayItem[];
  } = {},
): Promise<{ progress: CancellationProgress | null; eventFeed: EventFeed | null; feedUpdated: boolean; chain: ChainCancelOutcome | null }> {
  const resp = await authPost<{ progress?: CancellationProgress; eventFeed?: EventFeed; chain?: ChainCancelOutcome }>(
    `/api/events/${eventId}/cancel`,
    { confirmTitle, ...(opts.chainCancels?.length ? { chainCancels: opts.chainCancels } : {}) },
  );
  if (!resp.ok) throw apiError(resp, "Could not cancel the event");
  // Cancelled from here on, whether or not its feed can be signed below.
  pagesChanged();

  const chain = resp.data?.chain ?? null;
  const feed = resp.data?.eventFeed ?? null;
  const progress = resp.data?.progress ? { ...resp.data.progress, cancelled: true } : null;
  if (!feed) return { progress, eventFeed: null, feedUpdated: false, chain };
  // A platform-owned feed has nothing for the organiser to sign: the server's
  // overlay is what readers see.
  if (!feed.creatorFeedSigner) return { progress, eventFeed: feed, feedUpdated: true, chain };
  // Sign only a feed that names THIS event and this signer.
  if (!opts.feedSigner || feed.eventId !== eventId
      || feed.creatorFeedSigner.toLowerCase() !== opts.feedSigner.address.toLowerCase()) {
    return { progress, eventFeed: feed, feedUpdated: false, chain };
  }
  try {
    await signEventFeedSoc(feed, opts.feedSigner);
  } catch (err) {
    console.warn("[cancel] the event is cancelled but its page feed could not be re-signed:", err);
    return { progress, eventFeed: feed, feedUpdated: false, chain };
  }
  return { progress, eventFeed: feed, feedUpdated: true, chain };
}

/** The ledger2 half of a cancel, as the server reports it. */
export type ChainCancelOutcome = Ledger2RelayResult | { status: "failed"; error: string };

/** Refund progress for the organiser's cancelled event, or `{ cancelled: false }`. */
export async function getCancellation(eventId: string): Promise<CancellationProgress | null> {
  const resp = await authGet<CancellationProgress>(`/api/events/${eventId}/cancellation`);
  return resp.ok ? (resp.data ?? null) : null;
}

/** Fetch the organiser's current nonce on the active chain (used to predict on-chain eventId). */
export async function getOrganiserNonce(address: string): Promise<{
  nonce: bigint;
  chainId: number;
  contractAddress: string;
}> {
  const resp = await get<{ address: string; nonce: string; chainId: number; contractAddress: string }>(
    `/api/events/organiser-nonce/${address.toLowerCase()}`,
  );
  if (!resp.data) throw new Error("Failed to fetch organiser nonce");
  return {
    nonce: BigInt(resp.data.nonce),
    chainId: resp.data.chainId,
    contractAddress: resp.data.contractAddress,
  };
}

/**
 * Register a series on-chain via the server's sponsor wallet.
 * No EOA or wallet connection needed — works for passkey/email organisers.
 */
export async function registerSeriesOnChain(
  eventId: string,
  seriesId: string,
  organiserKeyBinding?: OrganiserKeyBindingV1,
): Promise<{ onChainEventId: string; txHash?: string; eventFeed?: EventFeed }> {
  // The route returns onChainEventId/txHash at the TOP level (not under .data),
  // so read the raw envelope rather than ApiResponse<T>'s data field.
  // The server resolves the event from trusted sources only (its cache, primed at
  // create, or the caller's platform-written creator index) — a client-supplied
  // signer carrier is deliberately not accepted. The organiser key's binding is a
  // proof, not a carrier: the server checks it against this session's account.
  const resp = (await authPost<unknown>(
    `/api/events/${eventId}/register-on-chain`,
    { seriesId, ...(organiserKeyBinding ? { organiserKeyBinding } : {}) },
  )) as { ok: boolean; error?: string; message?: string; onChainEventId?: string; txHash?: string; eventFeed?: EventFeed };
  if (!resp.ok || !resp.onChainEventId) {
    throw new Error(refusalText(resp, "please try again"));
  }
  return { onChainEventId: resp.onChainEventId, txHash: resp.txHash, eventFeed: resp.eventFeed };
}

/**
 * The global directory. Cards are SnapshotCard (a superset of EventDirectoryEntry —
 * see service.ts `listEvents`), so this is typed as SnapshotCard[] to expose
 * `tags`/`geo` for client-side discovery filtering (#37 facet filter).
 */
export async function listEvents(): Promise<SnapshotCard[]> {
  const resp = await get<SnapshotCard[]>("/api/events");
  return resp.data ?? [];
}

/**
 * An organiser's full public event catalogue (incl. past events) — powers the
 * events log on a profile page. Unauthenticated; reads the per-creator index
 * (never trimmed by unlist), unlike the global directory scan it replaces.
 */
export async function getEventsByCreator(address: string): Promise<EventDirectoryEntry[]> {
  return (await getEventsByCreatorResult(address)).data ?? [];
}

/**
 * Envelope form of the same read, for callers that must tell an organiser with
 * no events from a read that did not answer (#291).
 *
 * The `?? []` above cannot: a 500 and an empty catalogue both arrive as `[]`,
 * which a profile page renders as "No events yet". The lossy form is kept
 * because its other callers genuinely do not care — they are populating a
 * picker, and an empty picker is the right answer either way.
 */
export async function getEventsByCreatorResult(address: string, opts: { timeoutMs?: number } = {}) {
  return get<EventDirectoryEntry[]>(`/api/events/by-creator/${address.toLowerCase()}`, undefined, opts);
}

/**
 * @param signer  Phase B discovery carrier — the organiser's content-feed-signer
 *   address, when the caller already holds it (e.g. from the directory entry or a
 *   cached feed). Lets the server read the client SOC as a pure relay, avoiding a
 *   directory scan. Omit it and the server resolves the carrier itself (cold load).
 */
export async function getEvent(eventId: string, apiUrl?: string, signer?: string): Promise<EventFeed | null> {
  return (await getEventOrGone(eventId, apiUrl, signer)).event;
}

/** As `getEvent`, and `gone` when the server says for certain that the event was deleted. */
export async function getEventOrGone(eventId: string, apiUrl?: string, signer?: string, opts: { timeoutMs?: number } = {}): Promise<{ event: EventFeed | null; gone: boolean }> {
  const q = signer ? `?signer=${encodeURIComponent(signer)}` : "";
  const resp = await get<EventFeed>(`/api/events/${eventId}${q}`, apiUrl, opts);
  return { event: resp.data ?? null, gone: resp.code === "EVENT_GONE" };
}

export async function getClaimStatus(
  eventId: string,
  seriesId: string,
  userAddress?: string,
  userEmailHash?: string,
  apiUrl?: string,
): Promise<SeriesClaimStatus | null> {
  const params = new URLSearchParams();
  if (userAddress) params.set("address", userAddress);
  if (userEmailHash) params.set("emailHash", userEmailHash);
  const siteId = currentSiteId();
  if (siteId) params.set("siteId", siteId);
  const query = params.toString() ? `?${params}` : "";
  const resp = await get<SeriesClaimStatus>(
    `/api/events/${eventId}/series/${seriesId}/claim-status${query}`,
    apiUrl,
  );
  return resp.data ?? null;
}

// ---------------------------------------------------------------------------
// Organizer Dashboard
// ---------------------------------------------------------------------------

export interface EventOrdersResponse {
  eventId: string;
  eventTitle: string;
  orders: OrderEntry[];
}

export async function getEventOrders(eventId: string, opts?: RequestSigningOptions): Promise<EventOrdersResponse> {
  const resp = await authGet<EventOrdersResponse>(`/api/events/${eventId}/orders`, undefined, opts);
  if (!resp.data) throw new Error(resp.error || "Failed to load orders");
  return resp.data;
}

/** Sold slots across the event's series - one ledger read per series, no order downloads. */
export async function getEventOrderCount(eventId: string, opts?: RequestSigningOptions): Promise<{ count: number; moves: number }> {
  const resp = await authGet<{ eventId: string; count: number; moves?: number }>(`/api/events/${eventId}/orders/count`, undefined, opts);
  if (!resp.data || typeof resp.data.count !== "number") throw new Error(resp.error || "Failed to count orders");
  return { count: resp.data.count, moves: resp.data.moves ?? 0 };
}

export interface WebhookRelayResponse {
  status: number;
  body: string;
}

export async function webhookRelay(
  eventId: string,
  webhookUrl: string,
  webhookHeaders: Record<string, string>,
  payload: Record<string, unknown>,
): Promise<WebhookRelayResponse> {
  const resp = await authPost<WebhookRelayResponse>(
    `/api/events/${eventId}/webhook-relay`,
    { webhookUrl, webhookHeaders, payload },
  );
  if (!resp.data) throw new Error(resp.error || "Webhook relay failed");
  return resp.data;
}

// ---------------------------------------------------------------------------
// Email broadcast
// ---------------------------------------------------------------------------

// Attendee broadcasts moved to the background queue — see `broadcasts.ts`,
// `kind: "event"`. The inline endpoint now returns 410.

// ---------------------------------------------------------------------------
// Organizer approval flow
// ---------------------------------------------------------------------------

