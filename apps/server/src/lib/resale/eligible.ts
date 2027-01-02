/**
 * May this ticket be resold now, and by whom? One answer for putting a ticket up, for
 * keeping it up (`closeStaleListings`), and for selling it: a listing is only ever a wish.
 *
 * WHO. Whoever holds the ticket. Saved to a WoCo account: that account only, so a friend
 * who was given a ticket can sell it and nobody can sell it from under them. Not saved to
 * one: the payer, confirmed through the purchase inbox (confirm.ts). Whoever sells, the
 * money goes back to the card that paid.
 *
 * WHEN. Any time, sold out or not, until the organiser's closing time (@woco/shared event/resale.ts).
 * One that was itself bought as a resale too: resales.ts sells it again only once that sale has settled.
 *
 * PRICE. What the seller paid for the ticket. Prices are locked once published, so that is
 * the ticket type's price now; if the organiser's signed event ever says otherwise, no.
 *
 * `status` 503 = could not be checked now: nothing about the ticket has been decided.
 */

import { ledgerTraits } from "@woco/shared/ticket/ledger-traits";
import { resaleStopsAt, type ContentVerdict, type EventFeed, type SeriesSummary } from "@woco/shared";
import type { EventContractTarget } from "../chain/event-contract.js";
import type { GateBinding } from "../gate/store.js";
import type { TicketSale } from "../stripe/ticket-sales.js";
import type { TicketMove } from "../ticket-move/store.js";
import { SETTLE_MS } from "../ticket-move/settle-time.js";
import type { ListedBy, ResaleListing } from "./store.js";

export interface EligibleDeps {
  /** Every record this reads: sales, erasures, the accounts tickets are saved to. */
  salesReadable(): boolean;
  saleHolding(eventId: string, seriesId: string, slot: number): TicketSale | undefined;
  issuedOwner(eventId: string, seriesId: string, slot: number): string | undefined;
  isSaleVoid(sale: TicketSale): boolean;
  isOrderErased(sale: TicketSale): boolean;
  cancellationGate(eventId: string): "open" | "cancelled" | "unknown";
  /** Whether WoCo has taken the event down (`lib/takedown/gate.ts`). */
  contentVerdict(eventId: string): ContentVerdict;
  /** Whether the event's resale has stopped for good (stops.ts). Null = cannot be read. */
  resaleStopped(eventId: string): boolean | null;
  /** Throws, or null, when it cannot be read FOR CERTAIN: an older version can say resale is off. */
  getEvent(eventId: string): Promise<EventFeed | null>;
  contractFor(eventId: string, seriesId: string): EventContractTarget | undefined;
  eventEndMs(c: EventContractTarget, onChainEventId: string): Promise<number | null>;
  /** Whether the ticket was let in under the code `owner` holds. Throws when it cannot be read. */
  isLetIn(eventId: string, seriesId: string, edition: number, owner: string): boolean;
  bindingOf(eventId: string, seriesId: string, edition: number): GateBinding | undefined;
  /** This ticket is getting a new holder or code, or its order new codes. Another ticket of the order being sold is no matter. */
  ticketMoving(sessionId: string, slot: number): boolean;
  /** Every move that brought a ticket to this sale. */
  movesOfSale(sessionId: string): TicketMove[];
  now(): number;
}

export interface Refusal {
  ok: false;
  status: 400 | 403 | 404 | 409 | 410 | 429 | 502 | 503;
  code: string;
  error: string;
}
export const no = (status: Refusal["status"], code: string, error: string): Refusal => ({ ok: false, status, code, error });

export interface Resellable {
  ok: true;
  eventId: string;
  seriesId: string;
  slot: number;
  event: EventFeed;
  seriesName: string;
  sale: TicketSale;
  owner: string;
  unitPriceMinor: number;
  /** The account the ticket is saved to; absent = the payer decides. */
  account?: string;
  closesAtMs: number;
  /** Whether the event's onchain end was read: without it a ticket may be put up, and not sold. */
  endKnown: boolean;
  endMs?: number;
}

/** A seat that comes back is one particular seat, and selling that needs its own hold. */
export const resellableKind = (series: Pick<SeriesSummary, "seating">, contract: EventContractTarget): boolean =>
  !series.seating && ledgerTraits(contract.version).replacedBy === "sponsor";

/** Resale is over for this event and cannot open again, or nobody can say. Nothing that waits may come between asking and putting a ticket up. */
export function stoppedForGood(deps: Pick<EligibleDeps, "resaleStopped">, eventId: string): Refusal | null {
  const stopped = deps.resaleStopped(eventId);
  return stopped === null ? later("this event") : stopped ? no(409, "RESALE_CLOSED", "Resale has closed for this event.") : null;
}

const later = (what: string) => no(503, "UNREADABLE", `Can't check ${what} right now. Try again shortly.`);

/** `held`: for a buyer who held it in time. That resale has closed or been switched off since is then no matter, and `closesAtMs` may be past or NaN. */
export async function resellable(deps: EligibleDeps, eventId: string, seriesId: string, slot: number, held = false): Promise<Resellable | Refusal> {
  if (!deps.salesReadable()) return later("this ticket");
  const cancelled = deps.cancellationGate(eventId);
  if (cancelled === "cancelled") return no(409, "EVENT_CANCELLED", "This event is cancelled.");
  if (cancelled === "unknown") return later("this event");
  // A 503 for both: the sweep closes a listing for good on any other refusal, and a takedown can be
  // undone. A buyer who held in time has paid, so theirs is finished.
  if (!held && deps.contentVerdict(eventId) !== "open") return no(503, "EVENT_REMOVED", "Tickets for this event can't be resold right now.");

  const event = await deps.getEvent(eventId).catch(() => null);
  if (!event) return later("this event");
  if (!held && !event.resale) return no(409, "RESALE_OFF", "The organiser doesn't allow resale for this event.");
  const series = event.series.find((s) => s.seriesId === seriesId);
  if (!series) return no(404, "NO_TICKET", "We can't find this ticket.");
  const contract = deps.contractFor(eventId, seriesId);
  if (!contract) return later("this ticket");
  if (!resellableKind(series, contract)) return no(409, "NOT_RESELLABLE", "Tickets of this type can't be resold.");

  const found = deps.saleHolding(eventId, seriesId, slot);
  if (!found?.onChainEventId) return no(404, "NO_TICKET", "We can't find this ticket.");
  let endMs: number | null;
  try {
    endMs = await deps.eventEndMs(contract, found.onChainEventId);
  } catch {
    return later("this event");
  }
  const closesAtMs = resaleStopsAt(event, endMs);
  const over = held ? null : stoppedForGood(deps, eventId);
  if (over) return over;
  if (!held && !(deps.now() < closesAtMs)) return no(409, "RESALE_CLOSED", "Resale has closed for this event.");

  const t = ticketNow(deps, series, eventId, slot);
  if (!t.ok) return t;
  return { ...t, eventId, seriesId, slot, event, seriesName: series.name, closesAtMs, endKnown: endMs !== null, ...(endMs !== null ? { endMs } : {}) };
}

type TicketNow = Pick<Resellable, "ok" | "sale" | "owner" | "unitPriceMinor" | "account">;

/** What the records say of the ticket itself, whoever may buy it and when. Read with no await: it cannot change under the caller. */
export function ticketNow(deps: EligibleDeps, series: SeriesSummary, eventId: string, slot: number): TicketNow | Refusal {
  const { seriesId } = series;
  const sale = deps.saleHolding(eventId, seriesId, slot);
  const owner = deps.issuedOwner(eventId, seriesId, slot);
  if (!sale || !owner) return no(404, "NO_TICKET", "We can't find this ticket.");
  if (deps.isSaleVoid(sale) || sale.takenBack?.includes(slot)) return no(409, "SALE_VOID", "This order was refunded or charged back.");
  if (sale.dispute && sale.dispute.state !== "closed") return no(409, "DISPUTED", "There is an open question with the bank about this payment.");
  // What is left of the payment no longer says what each ticket is worth.
  if (sale.partialRefund) return no(409, "PART_REFUNDED", "Part of this order was already refunded. Ask the organiser.");
  if (deps.isOrderErased(sale)) return no(409, "ORDER_ERASED", "This order's details were erased on request.");
  // A receipt is signed by the ticket's own key, and dies with it.
  if (sale.receipts && Object.keys(sale.receipts).length > 0) return no(409, "NOT_RESELLABLE", "This ticket can't be resold.");
  const unit = sale.unitPriceMinor;
  if (!unit || !Number.isSafeInteger(unit)) return no(409, "NOT_RESELLABLE", "This ticket can't be resold.");
  if (Math.round(Number(series.payment?.price) * 100) !== unit || series.payment?.currency?.toLowerCase() !== sale.currency.toLowerCase()) {
    return no(409, "PRICE_CHANGED", "This ticket's price has changed since it was bought.");
  }
  const now = deps.now();
  if (deps.ticketMoving(sale.sessionId, slot) || now - Date.parse(sale.recordedAt) < SETTLE_MS) {
    return no(503, "TOO_NEW", "This ticket is still being delivered. Try again in a few minutes.");
  }
  const moves = deps.movesOfSale(sale.sessionId);
  let inside: boolean;
  try {
    inside = [owner, ...replacedCodes(moves, slot)].some((code) => deps.isLetIn(eventId, seriesId, slot + 1, code));
  } catch {
    return later("this ticket");
  }
  if (inside) return no(409, "CHECKED_IN", "This ticket has already been used to get in.");

  const account = deps.bindingOf(eventId, seriesId, slot + 1)?.parentAddress.toLowerCase();
  return { ok: true, sale, owner: owner.toLowerCase(), unitPriceMinor: unit, ...(account ? { account } : {}) };
}

/** Codes this ticket had before in the same order: somebody let in on one of them came with the order that holds it. */
export const replacedCodes = (moves: TicketMove[], slot: number): string[] =>
  moves.filter((m) => m.slot === slot && m.fromSession === m.toSession && m.state !== "aborted").map((m) => m.fromOwner);

/** Resale is over for everybody but those who held a ticket in time: the sweep takes its listing down when they are done (winding.ts). */
export const isOver = (code: string): boolean => code === "RESALE_OFF" || code === "RESALE_CLOSED";

/** Whether `by` is the one who decides about this ticket. */
export function maySell(t: Pick<Resellable, "account">, by: ListedBy): Refusal | null {
  if (by.kind === "account") return t.account === by.account.toLowerCase() ? null : no(403, "NOT_YOURS", "This ticket isn't saved to your account.");
  return t.account ? no(409, "SAVED_TO_ACCOUNT", "This ticket is saved to a WoCo account. Only that account can resell it.") : null;
}

/** A listing's ticket as it may be sold now, or why not. The seller must still be the one who decides, and the ticket the same one. */
export async function sellable(deps: EligibleDeps, l: ResaleListing, held = false): Promise<Resellable | Refusal> {
  const t = await resellable(deps, l.eventId, l.seriesId, l.slot, held);
  return t.ok ? ofListing(t, l) ?? t : t;
}

/** Whether the ticket is still the one that was put up, by whoever may. */
function ofListing(t: TicketNow, l: ResaleListing): Refusal | null {
  if (t.owner !== l.owner || t.sale.sessionId !== l.sessionId || t.unitPriceMinor !== l.unitPriceMinor) {
    return no(409, "TICKET_CHANGED", "This ticket has changed since it was put up.");
  }
  return maySell(t, l.by);
}

/** The half of `sellable` that waits for nothing: whether this one could be another buyer's, asked at the door. */
export function sellableNow(deps: EligibleDeps, l: ResaleListing, series: SeriesSummary): boolean {
  if (!deps.salesReadable()) return false;
  const t = ticketNow(deps, series, l.eventId, l.slot);
  return t.ok && !ofListing(t, l);
}

/** Why an open listing may not sell now, or null. */
export async function listingRefusal(deps: EligibleDeps, l: ResaleListing): Promise<Refusal | null> {
  const t = await sellable(deps, l);
  return t.ok ? null : t;
}
