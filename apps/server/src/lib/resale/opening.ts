/**
 * Whether resale of a ticket is open to a buyer who holds nothing yet: the organiser sells theirs first, unless they chose
 * to start before (owner, 2026-12-28). By ticket and not by wave, or a sold-out early bird would sell on at its lower
 * price beside the standard ones.
 *
 * Asked for a new buyer only. Putting a ticket up, a hold already given, a ticket coming down and the door never ask it:
 * more tickets added later pause resale, and take nothing from anybody already buying. Nor inside a hold's lock.
 */

import { readResaleSetting, wavesOf, type EventFeed, type SeriesSummary } from "@woco/shared";
import type { EventContractTarget } from "../chain/event-contract.js";
import { readSaleSupply, STALE_LIMIT_MS, type SaleSupply } from "../chain/sale-supply.js";
import { hasUnreadableRecordFor, lookupOnChainEventId, saleContractFor } from "../event/onchain-registry.js";
import { checkSeriesSaleWindow } from "../event/series-window.js";
import { getSettledEvent } from "../event/service.js";
import { errorClass } from "../http/error-class.js";

/** No real ticket has this many waves still to sell. Resale of one that does stays shut rather than read the chain for each. */
const WAVES_READ = 20;

export interface OpeningDeps {
  /** Throws when the event could not be read for certain. */
  getEvent(eventId: string): Promise<EventFeed | null>;
  recordsReadable(eventId: string): boolean;
  /** Where this server would mint a sale of it. Null = it can never sell one. */
  sellsOn(eventId: string, seriesId: string): { contract: EventContractTarget; onChainEventId: string } | null;
  supply(c: EventContractTarget, onChainEventId: string, maxAgeMs: number): Promise<SaleSupply>;
}

export const liveOpeningDeps: OpeningDeps = {
  getEvent: getSettledEvent,
  recordsReadable: (eventId) => !hasUnreadableRecordFor(eventId),
  sellsOn: (eventId, seriesId) => {
    const sale = saleContractFor(eventId, seriesId), onChainEventId = lookupOnChainEventId(eventId, seriesId);
    return sale.ok && onChainEventId ? { contract: sale.contract, onChainEventId } : null;
  },
  supply: readSaleSupply,
};

/** Never one the checkout would refuse, now or later: waiting for that would keep resale shut for good. */
function stillSells(s: SeriesSummary, now: number): boolean {
  const window = checkSeriesSaleWindow(s, now);
  return !!s.payment?.stripeEnabled && Number(s.payment.price) > 0 && (window.open || window.reason === "not-yet");
}

/**
 * The organiser's own tickets that resale of this one waits for, by name. None = it waits for nothing. Null = not known.
 * `maxAgeMs`: how old a count may be. Only what is shown, never sold on, may pass more than a hold does.
 */
export async function waitsFor(event: EventFeed, seriesId: string, maxAgeMs: number = STALE_LIMIT_MS, deps: OpeningDeps = liveOpeningDeps, now = Date.now()): Promise<string[] | null> {
  const one = event.series.find((s) => s.seriesId === seriesId), setting = readResaleSetting(event.resale);
  if (!one || !setting) return null;
  if (setting.beforeSoldOut) return [];
  if (!deps.recordsReadable(event.eventId)) return null;
  const selling = wavesOf(event.series, one).flatMap((s) => {
    const on = stillSells(s, now) ? deps.sellsOn(event.eventId, s.seriesId) : null;
    return on ? [{ name: s.name, ...on }] : [];
  });
  // An answer, not "not known": that is asked again for ever, and each time counts as a sale this server failed (saleSupply alarm).
  if (selling.length > WAVES_READ) return selling.map((s) => s.name);
  const left = await Promise.all(selling.map(async (s) => {
    const supply = await deps.supply(s.contract, s.onChainEventId, maxAgeMs).catch(() => null);
    if (!supply || supply.kind === "unknown") return null;
    return supply.kind === "found" && !supply.cancelled && supply.available > 0;
  }));
  const names = selling.filter((_, i) => left[i]).map((s) => s.name);
  return names.length === 0 && left.includes(null) ? null : names;
}

/** Whether somebody who holds nothing yet may buy one. Null = not known: ask again, and sell none meanwhile. */
export async function openToNewBuyers(eventId: string, seriesId: string, maxAgeMs?: number, deps: OpeningDeps = liveOpeningDeps): Promise<boolean | null> {
  try {
    const event = await deps.getEvent(eventId);
    if (!event) return null;
    // Switched off is an answer, not something to ask again about.
    if (!readResaleSetting(event.resale)) return false;
    const waiting = await waitsFor(event, seriesId, maxAgeMs, deps);
    return waiting && waiting.length === 0;
  } catch (err) {
    console.warn(`[resale] whether ${eventId}/${seriesId} is open to new buyers is not known:`, errorClass(err));
    return null;
  }
}
