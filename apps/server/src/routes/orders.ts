import { Hono, type Context, type Next } from "hono";
import { FEATURES, type OrderEntry } from "@woco/shared";
import type { SealedBoxV2 } from "@woco/shared/crypto/sealed-box-shape";
import type { AppEnv } from "../types.js";
import { requireAuth, requireAuthEvenIfBlocked } from "../middleware/auth.js";
import { getEventForOwner } from "../lib/event/service.js";
import { getBindingsForEvent, toAttendeeKeyRows } from "../lib/gate/store.js";
import { downloadFromBytes } from "../lib/swarm/bytes.js";
import { ledgerReadable } from "../lib/attendee-batch/ledger.js";
import { erasureStarted } from "../lib/attendee-batch/order-gateway.js";
import { getHeldOrder } from "../lib/attendee-batch/held-orders.js";
import { getOnChainEventAt, getSlotDataAt } from "../lib/chain/event-contract.js";
import { registrationContractFor } from "../lib/event/onchain-registry.js";
import { contractKey } from "../lib/chain/event-contract.js";
import { moveCount, slotContacts, slotPaidTimes, slotRefundStates } from "../lib/stripe/ticket-sales.js";
import { slotOrders } from "../lib/ticket-move/slot-orders.js";
import { mapWithConcurrency, SLOT_READ_CONCURRENCY } from "../lib/util/concurrency.js";
import { MAX_STATUS_ROOTS, ordersStatus, parseStatusRoots } from "../lib/event/orders-status.js";

/** Maximum concurrent Swarm downloads when fetching v2 order blobs */
const V2_DOWNLOAD_CONCURRENCY = 8;

/**
 * Validate and convert a bytes32 on-chain orderRef to a Swarm Hex64 ref.
 * The contract stores "0x" + 64 hex chars. Returns null for zero refs or
 * anything that doesn't match the expected format.
 */
function orderRefToSwarmHex(bytes32: string): string | null {
  if (!bytes32 || typeof bytes32 !== "string") return null;
  // Strip 0x prefix
  const hex = bytes32.startsWith("0x") ? bytes32.slice(2) : bytes32;
  // Must be exactly 64 hex chars
  if (!/^[0-9a-f]{64}$/i.test(hex)) return null;
  // Reject zero ref (bytes32(0)) — slot has no order data
  if (/^0+$/.test(hex)) return null;
  return hex.toLowerCase();
}

const orders = new Hono<AppEnv>();

const ATTENDEE_LEDGER_UNAVAILABLE = "Attendee details are unavailable right now - try again shortly";

type OwnedEvent = NonNullable<Awaited<ReturnType<typeof getEventForOwner>>>;

/**
 * How many slots one series has sold, and on which contract - null when it never
 * finished registering (no slots, so no orders). The contract is the only order
 * ledger. Shared by `/orders` and `/orders/count`, so the count is exactly the
 * number of slots `/orders` reads.
 */
async function soldSlots(eventId: string, series: OwnedEvent["series"][number]) {
  if (!series.swarmManifestRef || !series.onChainEventId) return null;
  // On the contract the registration lives on (#563).
  const contract = registrationContractFor(eventId, series.seriesId);
  if (!contract) return null;
  const onChainData = await getOnChainEventAt(contract, series.onChainEventId);
  if (!onChainData || onChainData.nextSlot === 0n) return null;
  return { contract, onChainEventId: series.onChainEventId, slotCount: Number(onChainData.nextSlot) };
}

// GET /api/events/:id/orders/count — authenticated, organiser-only. `count`: sold
// slots across the event's series. `moves`: how often a ticket of it changed hands, which
// gives it another buyer without selling a slot. Cheap: one ledger read per series, no slot reads,
// no Swarm downloads. The audience sync asks this first and reads `/orders` only
// when the count moved (Fable sign-off 2026-10-14).
orders.get("/:id/orders/count", requireAuthEvenIfBlocked, async (c) => {
  const eventId = c.req.param("id");
  const parentAddress = c.get("parentAddress");
  try {
    const event = await getEventForOwner(eventId, parentAddress);
    if (!event) return c.json({ ok: false, error: "Event not found" }, 404);
    if (event.creatorAddress.toLowerCase() !== parentAddress.toLowerCase()) {
      return c.json({ ok: false, error: "Only the event organizer can view orders" }, 403);
    }
    let count = 0;
    let moves = 0;
    for (const series of event.series) {
      const sold = await soldSlots(eventId, series);
      if (!sold) continue;
      count += sold.slotCount;
      moves += moveCount(sold.onChainEventId, contractKey(sold.contract));
    }
    return c.json({ ok: true, data: { eventId, count, moves } });
  } catch (err) {
    console.error("[api] getOrderCount error:", err);
    return c.json({ ok: false, error: "Failed to count orders" }, 500);
  }
});

// POST /api/events/:id/orders/status — authenticated, organiser-only. What only the
// server knows about the event's orders, with no chain or Swarm read per ticket:
// the browser reads slots and sealed orders itself, and sends the order roots it
// read so erasure is answered for each by root (#965, lib/event/orders-status.ts).
orders.post("/:id/orders/status", requireAuthEvenIfBlocked, async (c) => {
  const eventId = c.req.param("id");
  const parentAddress = c.get("parentAddress");
  const roots = parseStatusRoots((c.get("body") as { roots?: unknown } | undefined)?.roots);
  if (!roots) return c.json({ ok: false, error: `roots must be up to ${MAX_STATUS_ROOTS} order references` }, 400);
  // An unreadable ledger reads as "nothing erased": no answer rather than that one.
  if (!ledgerReadable()) return c.json({ ok: false, error: ATTENDEE_LEDGER_UNAVAILABLE }, 503);
  try {
    const event = await getEventForOwner(eventId, parentAddress);
    if (!event) return c.json({ ok: false, error: "Event not found" }, 404);
    if (event.creatorAddress.toLowerCase() !== parentAddress.toLowerCase()) {
      return c.json({ ok: false, error: "Only the event organizer can view orders" }, 403);
    }
    return c.json({ ok: true, data: ordersStatus({ eventId, title: event.title, series: event.series }, roots) });
  } catch (err) {
    console.error("[api] getOrdersStatus error:", err);
    return c.json({ ok: false, error: "Failed to read orders" }, 500);
  }
});

// GET /api/events/:id/orders — authenticated, organizer-only
orders.get("/:id/orders", requireAuthEvenIfBlocked, async (c) => {
  const eventId = c.req.param("id");
  const parentAddress = c.get("parentAddress");
  // As /orders/status: an unreadable ledger would serve every box, erased ones included.
  if (!ledgerReadable()) return c.json({ ok: false, error: ATTENDEE_LEDGER_UNAVAILABLE }, 503);

  try {
    // 1. Load event and verify ownership
    const event = await getEventForOwner(eventId, parentAddress);
    if (!event) {
      return c.json({ ok: false, error: "Event not found" }, 404);
    }

    if (event.creatorAddress.toLowerCase() !== parentAddress.toLowerCase()) {
      return c.json({ ok: false, error: "Only the event organizer can view orders" }, 403);
    }

    // 2. Collect encrypted orders — v2 series read from chain, v1 from Swarm claimers feed
    const orderEntries: OrderEntry[] = [];

    for (const series of event.series) {
      // A series that never finished registering has no slots and therefore no
      // orders — skip rather than reaching for a Swarm feed that is no longer written.
      const sold = await soldSlots(eventId, series);
      if (!sold) continue;

      {
        const { contract, onChainEventId, slotCount } = sold;
        const refunds = slotRefundStates(onChainEventId, contractKey(contract));
        const paidTimes = slotPaidTimes(onChainEventId, contractKey(contract));
        const contacts = slotContacts(onChainEventId, contractKey(contract));

        // Slot reads are public view calls, but they are still one RPC round trip
        // EACH, and `slotCount` is however many tickets this series has sold. An
        // unbounded burst here meant a sold-out event rate-limited its own
        // organiser's dashboard — the fan-out grew with success (#201). Bounded
        // to the same ceiling the door scanner has used for this read all along.
        const slotResults = await mapWithConcurrency(
          Array.from({ length: slotCount }, (_, slot) => slot),
          SLOT_READ_CONCURRENCY,
          (slot) =>
            getSlotDataAt(contract, onChainEventId, slot).catch((err) => {
              console.warn(`[orders/v2] getSlotData failed for slot ${slot}:`, err);
              return null;
            }),
        );

        const moved = slotOrders(onChainEventId, contractKey(contract), eventId);

        // Download encrypted order blobs from Swarm with bounded concurrency.
        // Each blob is a v2 sealed box (X-Wing, #642) — only the organiser can
        // open it. We fetch the ciphertext server-side and return it; opening
        // happens exclusively in the client, which holds the key and binds the
        // box to this event and the SLOT's series.
        const downloadSlot = async (slot: number): Promise<OrderEntry | null> => {
          const slotData = slotResults[slot];
          if (!slotData) return null;

          // The ledger keeps the first buyer's orderRef. A moved ticket's order is shown
          // only while its owner is the one it moved to: never the wrong person's.
          const now = moved.get(slot);
          const swarmHex = !now ? orderRefToSwarmHex(slotData.orderRef) : now.owner === slotData.owner.toLowerCase() ? now.root : null;
          let encryptedOrder: SealedBoxV2 | undefined;
          // Erased on request (#546): never fetched, even though our own bee may
          // still hold it in its cache.
          // The gateway's rule: erased, or an erasure has started (#965).
          const erased = swarmHex ? erasureStarted(swarmHex) : false;

          // A paid order whose store is still pending is served from its hold
          // (#546): the same ciphertext, before it reaches Swarm.
          const held = swarmHex && !erased ? getHeldOrder(swarmHex) : null;
          if (held) {
            try {
              encryptedOrder = JSON.parse(held.json) as SealedBoxV2;
            } catch (err) {
              console.warn(`[orders/v2] Held order for slot ${slot} is not JSON:`, err);
            }
          } else if (swarmHex && !erased) {
            try {
              const json = await downloadFromBytes(swarmHex);
              encryptedOrder = JSON.parse(json) as SealedBoxV2;
            } catch (err) {
              console.warn(`[orders/v2] Failed to download orderRef for slot ${slot}:`, err);
            }
          }

          const refund = refunds.get(slot);
          const contact = contacts.get(slot);
          return {
            seriesId: series.seriesId,
            seriesName: series.name,
            edition: slot + 1,
            ...(refund ? { refund } : {}),
            ...(erased ? { erased: true as const } : {}),
            // Burner address — unique per ticket, proves on-chain slot ownership.
            // The actual claimer identity is inside the encrypted order blob.
            claimerAddress: slotData.owner,
            // When the buyer paid, from the sale record: neither the chain nor the
            // sealed order carries a time. "" = no sale record names this slot.
            claimedAt: paidTimes.get(slot) ?? "",
            via: "stripe" as const,
            ...(encryptedOrder ? { encryptedOrder } : {}),
            ...(encryptedOrder && contact && contact.root === swarmHex?.toLowerCase() ? { contact } : {}),
          };
        };

        // Same ceiling as before, but as a sliding window rather than lock-step
        // batches: the old loop waited for all eight of a batch before starting
        // the next, so one slow Bee read idled seven workers. Order is preserved
        // either way — `mapWithConcurrency` returns results in input order.
        const downloaded = await mapWithConcurrency(
          Array.from({ length: slotCount }, (_, slot) => slot),
          V2_DOWNLOAD_CONCURRENCY,
          downloadSlot,
        );
        for (const entry of downloaded) {
          if (entry) orderEntries.push(entry);
        }
      }
    }

    return c.json({
      ok: true,
      data: {
        eventId,
        eventTitle: event.title,
        orders: orderEntries,
      },
    });
  } catch (err) {
    console.error("[api] getOrders error:", err);
    const message = err instanceof Error ? err.message : "Failed to get orders";
    return c.json({ ok: false, error: message }, 500);
  }
});

// ---------------------------------------------------------------------------
// Attendee badge keys — the certificate rail's holder picker (#172)
// ---------------------------------------------------------------------------

/**
 * GET /api/events/:id/attendee-keys — organiser-only.
 *
 * Which editions of this event are bound to an account, so the certificate
 * issuance surface can show real attendees instead of asking the organiser to
 * paste keys by hand.
 *
 * THERE IS NO HOLDER KEY TO SERVE (#518). The ed25519 key these rows carried was
 * self-declared by the claiming client and never verified against anything
 * (#345), so it was never a holder identity and is gone along with the rest of
 * the ed25519 rail. The certificate surface therefore has nobody it can certify
 * until the cert rail's own secp256k1 migration lands, and it says so — which is
 * the honest answer, and a better one than issuing a permanent, unrevocable
 * certificate over a key nobody checked.
 *
 * DELIBERATELY MINIMAL. Rows carry only `(seriesId, edition, route)` — no
 * parentAddress, no emailHash. The caller already renders the attendee list
 * from `/orders` and joins on (seriesId, edition), so returning identity here
 * would hand over a second copy of who-is-who for no new capability.
 *
 * EVERY edition with a binding is returned. A picker that received a short list
 * could not tell "nobody qualifies" from "the read came back truncated".
 */
orders.get("/:id/attendee-keys", requireAuthEvenIfBlocked, async (c) => {
  const eventId = c.req.param("id");
  const parentAddress = c.get("parentAddress");

  try {
    const event = await getEventForOwner(eventId, parentAddress);
    if (!event) return c.json({ ok: false, error: "Event not found" }, 404);
    if (event.creatorAddress.toLowerCase() !== parentAddress.toLowerCase()) {
      return c.json({ ok: false, error: "Only the event organizer can view attendee keys" }, 403);
    }

    const rows = toAttendeeKeyRows(getBindingsForEvent(eventId));
    return c.json({ ok: true, data: { eventId, attendees: rows } });
  } catch (err) {
    console.error("[api] attendee-keys error:", err);
    return c.json({ ok: false, error: "Failed to read attendee keys" }, 500);
  }
});

// ---------------------------------------------------------------------------
// Webhook relay — forwards decrypted order data to organizer's endpoint
// ---------------------------------------------------------------------------

/** In-memory rate limiter: parentAddress → timestamps of recent calls */
const relayRateMap = new Map<string, number[]>();
const RELAY_RATE_LIMIT = 30;   // max requests
const RELAY_RATE_WINDOW = 60_000; // per 60 seconds

/** Returns true if the URL targets a private/loopback IP range */
function isPrivateUrl(url: URL): boolean {
  const host = url.hostname;
  // Loopback
  if (host === "localhost" || host === "127.0.0.1" || host === "::1") return true;
  if (host.startsWith("127.")) return true;
  // Private ranges
  if (host.startsWith("10.")) return true;
  if (host.startsWith("192.168.")) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(host)) return true;
  // Link-local
  if (host.startsWith("169.254.")) return true;
  if (host === "0.0.0.0") return true;
  return false;
}

/** FEATURES.webhooksAllowed. Ahead of requireAuth, so a caller learns "off" rather
 *  than "unauthorised", and no order payload is read. */
async function webhookGate(c: Context<AppEnv>, next: Next) {
  if (!FEATURES.webhooksAllowed) {
    return c.json({ ok: false, error: "Webhooks are not available" }, 403);
  }
  await next();
}

orders.post("/:id/webhook-relay", webhookGate, requireAuth, async (c) => {
  const eventId = c.req.param("id");
  const parentAddress = c.get("parentAddress");
  const body = c.get("body") as Record<string, unknown>;

  try {
    // 1. Verify organizer ownership
    const event = await getEventForOwner(eventId, parentAddress);
    if (!event) {
      return c.json({ ok: false, error: "Event not found" }, 404);
    }
    if (event.creatorAddress.toLowerCase() !== parentAddress.toLowerCase()) {
      return c.json({ ok: false, error: "Only the event organizer can relay webhooks" }, 403);
    }

    // 2. Validate webhook URL
    const webhookUrl = body.webhookUrl as string;
    if (!webhookUrl || typeof webhookUrl !== "string") {
      return c.json({ ok: false, error: "Missing webhookUrl" }, 400);
    }

    let parsed: URL;
    try {
      parsed = new URL(webhookUrl);
    } catch {
      return c.json({ ok: false, error: "Invalid webhookUrl" }, 400);
    }

    if (parsed.protocol !== "https:") {
      return c.json({ ok: false, error: "Only HTTPS URLs are allowed" }, 400);
    }

    if (isPrivateUrl(parsed)) {
      return c.json({ ok: false, error: "Private/loopback addresses are not allowed" }, 400);
    }

    // 3. Validate payload size
    const payload = body.payload;
    if (!payload || typeof payload !== "object") {
      return c.json({ ok: false, error: "Missing payload object" }, 400);
    }
    const payloadStr = JSON.stringify(payload);
    if (payloadStr.length > 65536) {
      return c.json({ ok: false, error: "Payload exceeds 64KB limit" }, 400);
    }

    // 4. Rate limiting
    const now = Date.now();
    const timestamps = relayRateMap.get(parentAddress) ?? [];
    const recent = timestamps.filter((t) => now - t < RELAY_RATE_WINDOW);
    if (recent.length >= RELAY_RATE_LIMIT) {
      return c.json({ ok: false, error: "Rate limit exceeded (30 req/min)" }, 429);
    }
    recent.push(now);
    relayRateMap.set(parentAddress, recent);

    // 5. Build outgoing headers
    const webhookHeaders: Record<string, string> = { "Content-Type": "application/json" };
    if (body.webhookHeaders && typeof body.webhookHeaders === "object") {
      for (const [k, v] of Object.entries(body.webhookHeaders as Record<string, string>)) {
        if (typeof k === "string" && typeof v === "string") {
          webhookHeaders[k] = v;
        }
      }
    }

    // 6. Forward request
    const resp = await fetch(webhookUrl, {
      method: "POST",
      headers: webhookHeaders,
      body: payloadStr,
      signal: AbortSignal.timeout(10_000),
    });

    const respBody = await resp.text();
    const truncated = respBody.slice(0, 4096);

    console.log(
      `[webhook-relay] eventId=${eventId} target=${parsed.hostname} status=${resp.status}`,
    );

    return c.json({
      ok: true,
      data: { status: resp.status, body: truncated },
    });
  } catch (err) {
    console.error("[webhook-relay] error:", err);
    const message = err instanceof Error ? err.message : "Webhook relay failed";
    return c.json({ ok: false, error: message }, 502);
  }
});

export { orders };
