import { Hono } from "hono";
import { eventVerdict } from "../lib/takedown/gate.js";
import type { AppEnv } from "../types.js";
import { cancellationGate } from "../lib/event/cancellations.js";
import { getEvent } from "../lib/event/service.js";
import { resolveSiteEventSigner } from "../lib/site/service.js";
import { readSaleSupply } from "../lib/chain/sale-supply.js";
import { registrationContractFor } from "../lib/event/onchain-registry.js";
import { heldFor } from "../lib/event/reservation-store.js";
import { checkSeriesSaleWindow } from "../lib/event/series-window.js";
import { openToNewBuyers } from "../lib/resale/opening.js";
import { resaleRefusal, returnsInStock } from "../lib/resale/stock.js";
import { eventKeys } from "../lib/keyring/event-keys.js";
import { organiserNoticeRead } from "../lib/legal/notice-gate.js";
import { CONTENT_UNCHECKED, noticeMarketingMode, SALES_UNCHECKED_TEXT, type MarketingMode } from "@woco/shared";

// The v1 claim rail lived here: POST /claim allocated an edition by scanning
// the Swarm editions feed and writing the claims feed. Deleted 2026-08-08 —
// f951652 had already retired the editions feed, so the route could not mint
// for anything created since. The WoCoEventV2 contract is the only ticket
// ledger; purchases go through Stripe checkout → webhook → batchClaimFor.
// Consequence, accepted: there is no free-ticket path until a v2 mint path
// exists (freeEventsAllowed is false, so nothing live changes).

const claims = new Hono<AppEnv>();

/**
 * The marketing control this event's checkout shows (2026-10-14): the mode the
 * organiser's CONFIRMED notice sets, read under the same keys and cache as the
 * sale gate. Omitted when there is no confirmed notice to read - nothing sells
 * then - and never fails the availability answer. create-checkout re-checks it.
 */
async function marketingFor(eventId: string): Promise<{ marketingMode: MarketingMode; marketingOrganiser: string } | null> {
  try {
    const keys = await eventKeys(eventId);
    if (keys.kind !== "ring" && keys.kind !== "record") return null;
    const r = await organiserNoticeRead(keys.creator, keys.feedSigner);
    if (r.status !== "found") return null;
    return { marketingMode: noticeMarketingMode(r.notice), marketingOrganiser: r.notice.organiserName };
  } catch {
    return null;
  }
}

// GET /api/events/:eventId/series/:seriesId/claim-status - check availability
claims.get("/:eventId/series/:seriesId/claim-status", async (c) => {
  const eventId = c.req.param("eventId");
  const seriesId = c.req.param("seriesId");
  // Site carrier — lets a client-signed, not-WoCo-listed event resolve so the
  // UI can read its availability. siteId is only a pointer; trust comes from
  // the server-written site index, never from this request value.
  const siteId = c.req.query("siteId");
  // A buy button already published reads "nothing available" as sold out, as it does for a cancelled
  // event; one that knows `removed` says so. Nothing else about the event is given out.
  const verdict = eventVerdict(eventId);
  if (verdict === "removed") {
    return c.json({ ok: true, data: { seriesId, totalSupply: 0, claimed: 0, available: 0, held: 0, removed: true } });
  }
  if (verdict === "unknown") return c.json({ ok: false, error: SALES_UNCHECKED_TEXT, code: CONTENT_UNCHECKED }, 503);
  // Beside the event and chain reads, so a cold notice read costs no extra round trip.
  const marketing = marketingFor(eventId);

  try {
    const siteSigner = siteId ? await resolveSiteEventSigner(siteId, eventId) : null;
    const event = await getEvent(eventId, siteSigner ?? undefined).catch(() => null);
    if (!event) return c.json({ ok: false, error: "Event not found" }, 404);
    const series = event.series.find((s) => s.seriesId === seriesId);
    if (!series) return c.json({ ok: false, error: "Series not found" }, 404);
    if (!series.onChainEventId) {
      // Registration never completed — nothing can be minted, so there is no
      // availability to report. Same refusal create-checkout gives.
      return c.json({ ok: false, error: "Tickets for this event are not currently on sale" }, 409);
    }

    // On the contract the registration lives on (#563), not today's env contract.
    // Through the shared read every hold uses (`sale-supply.ts`), at any age: this is
    // display only (a hold re-checks), and a page view per buyer must not be an RPC call
    // per buyer during an on-sale. Only no value at all, and no read, is an error.
    const contract = registrationContractFor(eventId, seriesId);
    const supply = contract ? await readSaleSupply(contract, series.onChainEventId, Infinity) : null;
    if (supply?.kind === "unknown") throw new Error("ticket supply unreadable");
    const found = supply?.kind === "found" ? supply : null;
    const totalSupply = found ? found.totalSupply : series.totalSupply;
    const claimed = found ? found.sold : 0;
    const physicalAvailable = Math.max(0, totalSupply - claimed);
    // Tickets put up for resale are sold on their own line; `claimed` still counts them as sold.
    const up = found && !found.cancelled && contract && !resaleRefusal(series, checkSeriesSaleWindow(series))
      ? returnsInStock(event, series, series.onChainEventId, contract) : 0;
    const resale = up > 0 && (await openToNewBuyers(eventId, seriesId, Infinity)) ? up : 0;
    const held = heldFor(eventId, seriesId, "own");
    // #644: a cancelled event reads as nothing available, so every buy button
    // already published — including bundles baked into organiser sites before
    // this field existed — shows "sold out"; new ones read `cancelled`.
    const cancelled = cancellationGate(eventId) === "cancelled";
    return c.json({
      ok: true,
      data: {
        seriesId,
        totalSupply,
        claimed,
        // available is physical remaining. /reserve subtracts held seats
        // atomically when allocating a checkout hold.
        available: cancelled ? 0 : physicalAvailable,
        held,
        onChainEventId: series.onChainEventId,
        ...(cancelled ? { cancelled: true } : resale > 0 ? { resale: { available: resale } } : {}),
        ...((await marketing) ?? {}),
      },
    });
  } catch (err) {
    console.error("[api] claim-status error:", err);
    // Never the error's own message: an RPC failure's carries the RPC URL, keyed (ethers `info.requestUrl`).
    return c.json({ ok: false, error: "Failed to get claim status" }, 500);
  }
});

export { claims };
