/**
 * Taking a hold on general tickets, the one way: the hold route when a buyer opens the form, and
 * checkout for a buyer who comes without one (their page never got an answer, or an older page).
 */

import type { EventFeed, SeriesSummary } from "@woco/shared";
import { SUPPLY_UNKNOWN } from "@woco/shared/event/reservation";
import type { EventContractTarget } from "../chain/event-contract.js";
import { noteHoldRefused, readSaleSupply, STALE_LIMIT_MS } from "../chain/sale-supply.js";
import { openToNewBuyers } from "../resale/opening.js";
import { resaleReadable, returnsInStock } from "../resale/stock.js";
import { expireCheckoutSession } from "../stripe/checkout-session-expire.js";
import { noteChainCancelled } from "./ledger2-sale-status.js";
import { reserve, type Pool, type ReserveError, type ReserveResult } from "./reservation-store.js";
import { seatCapForReserve } from "./seat-cap.js";

/** The ticket supply could not be read in time: the buyer tries again, it is not a sell-out. */
const SALES_PAUSED = "Ticket sales are paused for a moment. Please try again shortly.";

export const NETWORK_AT_LIMIT =
  "Too many seats are already being held from your network. Complete a pending purchase, or try again in a few minutes.";

/** A browser's own key, so its earlier holds are its own. Bounded: anybody may send one. */
export const clientKeyOf = (v: unknown): string | undefined =>
  typeof v === "string" && /^[A-Za-z0-9_-]{8,64}$/.test(v) ? v : undefined;

export async function holdTickets(a: {
  /** The REQUEST's ids, which every other step of the sale is keyed on: a feed can mislabel its own (#426). */
  eventId: string;
  seriesId: string;
  event: EventFeed;
  series: SeriesSummary;
  contract: EventContractTarget;
  onChainEventId: string;
  /** What the buyer asked for, the organiser's own or tickets up for resale. Never worked out here. */
  pool: Pool;
  quantity: number;
  replaceReservationId?: string;
  clientKey?: string;
  ip?: string;
}): Promise<ReserveResult | ReserveError> {
  const { eventId, seriesId, event, series, contract, onChainEventId } = a;
  // Before the lock. A buyer who has a hold gets it back whatever this says: nothing below is asked for them.
  const open = a.pool === "own" || (await openToNewBuyers(eventId, seriesId));
  // Asking for another number gives the hold up first: not while the answer would be no, or they end with nothing.
  if (open !== true && a.replaceReservationId) return open === null ? { ok: false, error: "SupplyUnknown" } : { ok: false, error: "InsufficientSeats", available: 0, physicalAvailable: 0 };
  // How many seats one network may hold unpaid at THIS event (#223), sized from the declared
  // supply, with this series at no more than the live supply the read below sees (a ledger2 cut).
  const seatCap = seatCapForReserve(event.series, seriesId);
  // "What is available right now?", asked inside the series lock - the contract is the only supply
  // ledger. Through the shared read (`lib/chain/sale-supply.ts`): one chain read per event for every
  // buyer, our own mints counted the moment they land. No value young enough and no read = null:
  // refused as paused, never as sold out, and never a hold against seats we can't count.
  // An event the contract does not know holds nothing. On ledger2 the organiser can
  // cancel through any relay: the status comes in the same read, fails open (the
  // server's cancellation record is the closed gate), and a cancellation holds nothing.
  const available = async (): Promise<number | null | (() => number)> => {
    const supply = await readSaleSupply(contract, onChainEventId, STALE_LIMIT_MS);
    if (supply.kind === "unknown") return null;
    if (supply.kind === "not-found") return 0;
    seatCap.sawLiveSupply(supply.totalSupply);
    if (supply.cancelled) {
      noteChainCancelled(eventId, onChainEventId);
      return 0;
    }
    if (a.pool === "own") return supply.available;
    if (open === null || !resaleReadable(eventId)) return null;
    return open ? () => returnsInStock(event, series, onChainEventId, contract) : 0;
  };
  return reserve(eventId, seriesId, a.quantity, available, seatCap.cap, a.replaceReservationId, a.clientKey, a.ip, {
    pool: a.pool,
    expireSession: expireCheckoutSession,
  });
}

export interface HoldRefusal {
  status: 400 | 409 | 429 | 503;
  body: { ok: false; error: string; code?: string; available?: number; physicalAvailable?: number };
}

/** The refusal every client already knows how to read ("Insufficient seats" and SUPPLY_UNKNOWN are stable API literals). */
export function holdRefusal(e: ReserveError): HoldRefusal {
  if (e.error === "InsufficientSeats") {
    return { status: 409, body: { ok: false, error: "Insufficient seats", available: e.available ?? 0, physicalAvailable: e.physicalAvailable ?? 0 } };
  }
  if (e.error === "SupplyUnknown") {
    noteHoldRefused();
    return { status: 503, body: { ok: false, code: SUPPLY_UNKNOWN, error: SALES_PAUSED } };
  }
  if (e.error === "IpCapExceeded") return { status: 429, body: { ok: false, error: NETWORK_AT_LIMIT } };
  return { status: 400, body: { ok: false, error: "Invalid request" } };
}

/** The same, as checkout shows it to a buyer: its words go on the page as they are. */
export function checkoutHoldRefusal(e: ReserveError, quantity: number): HoldRefusal {
  if (e.error !== "InsufficientSeats") return holdRefusal(e);
  const held = (e.physicalAvailable ?? 0) >= quantity;
  return { status: 409, body: { ok: false, error: held ? "Other buyers are holding the last tickets. Please try again in a few minutes." : "Sold out" } };
}
