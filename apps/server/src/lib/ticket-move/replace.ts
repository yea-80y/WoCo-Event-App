/**
 * Replace an order's tickets (#983 step 5): the organiser's answer to an email typed wrong,
 * whether it bounced or reached a stranger's inbox. Every ticket the order still holds gets
 * a new code, sent to the address the buyer gave the organiser; the old codes stop working.
 * No money moves. Each ticket is its own move, so each arrives in its own email.
 */

import { ledgerTraits } from "@woco/shared/ticket/ledger-traits";
import { MAILABLE_EMAIL_RE } from "@woco/shared";
import type { EventContractTarget } from "../chain/event-contract.js";
import type { EventKeys } from "../keyring/event-keys.js";
import { liveSlots, type TicketSale } from "../stripe/ticket-sales.js";
import { SlidingWindowLimiter } from "../http/rate-limit.js";
import { SETTLE_MS } from "./settle-time.js";
import { allowOrganiserSend, inFlight, RESENDS_PER_SALE } from "../ticket-hold/resend.js";
import type { MoveRequest, StartMove } from "./engine.js";
import type { TicketMove } from "./store.js";

export interface ReplaceDeps {
  eventKeys(eventId: string): Promise<EventKeys>;
  salesReadable(): boolean;
  saleHolding(eventId: string, seriesId: string, slot: number): TicketSale | undefined;
  issuedOwner(eventId: string, seriesId: string, slot: number): string | undefined;
  isSaleVoid(sale: TicketSale): boolean;
  isOrderErased(sale: TicketSale): boolean;
  cancellationGate(eventId: string): "open" | "cancelled" | "unknown";
  contractFor(eventId: string, seriesId: string): EventContractTarget | undefined;
  eventEndMs(c: EventContractTarget, onChainEventId: string): Promise<number | null>;
  /** Whether a ticket was let in under the code `owner` holds. Throws when that cannot be read. */
  isLetIn(eventId: string, seriesId: string, edition: number, owner: string): boolean;
  hashEmail(email: string): string;
  suppressionUnreadable(): boolean;
  isGloballySuppressed(hash: string): boolean;
  /** The organiser's hourly and daily allowance; taken when it answers yes. */
  allowReplacement(parent: string, tickets: number, now: number): boolean;
  hasOpenMove(sessionId: string): boolean;
  /** This ticket is not up for resale any more. False: a buyer has it, or is holding it. */
  offSale(at: { eventId: string; seriesId: string; slot: number }): Promise<boolean>;
  recordResend(sessionId: string, entry: { at: string; toHash: string; by: string; accepted: boolean }): boolean;
  /** Nothing began: it no longer counts against the order's allowance. */
  withdrawResend(sessionId: string, at: string): boolean;
  start(r: MoveRequest): Promise<StartMove>;
  run(id: string): Promise<TicketMove | null>;
  now(): number;
}

export interface Refusal {
  ok: false;
  status: 400 | 403 | 404 | 409 | 429 | 503;
  code: string;
  error: string;
}
const no = (status: Refusal["status"], code: string, error: string): Refusal => ({ ok: false, status, code, error });

export interface ReplaceResult {
  sentTo: string;
  /** Tickets with a new code, or about to have one. */
  tickets: number;
  /** Of those, how many are not finished yet; the server keeps going. */
  pending: number;
  /** Replaced, but the email failed: on the undelivered list, to be sent again from there. */
  notSent: number;
  /** Tickets of the order that could not be given one: still on their old code. */
  notStarted: number;
}

/** No further ticket is waited for after this; each wait is itself bounded (live.ts). */
const ANSWER_WITHIN_MS = 45_000;

/**
 * A new code not on the chain by then is called off, and the organiser told. Until it is, the door
 * refuses the old one: a guest must not stand outside for as long as our node or wallet is down.
 */
export const REPLACE_WITHIN_MS = 5 * 60_000;

/** Longer than minting and emailing an order takes. */
export { SETTLE_MS };

/** Every new code is a transaction WoCo pays for; far above what correcting typos needs. */
const TICKETS_PER_HOUR = 50;
const perTicket = new SlidingWindowLimiter([
  { limit: TICKETS_PER_HOUR, windowMs: 60 * 60 * 1000 },
  { limit: 150, windowMs: 24 * 60 * 60 * 1000 },
]);
export const allowReplacement = (parent: string, tickets: number, now: number): boolean =>
  perTicket.allow(parent.toLowerCase(), now, Math.min(tickets, TICKETS_PER_HOUR)) && allowOrganiserSend(parent, now);

export async function replaceTickets(
  deps: ReplaceDeps,
  eventId: string,
  parent: string,
  body: { seriesId?: unknown; edition?: unknown; to?: unknown; buyerName?: unknown },
): Promise<{ ok: true; data: ReplaceResult } | Refusal> {
  const keys = await deps.eventKeys(eventId);
  if (keys.kind === "legacy" || keys.creator !== parent.toLowerCase()) return no(403, "NOT_ORGANISER", "Only the event's organiser can do this.");
  const { seriesId, edition } = body;
  if (typeof seriesId !== "string" || !Number.isSafeInteger(edition) || (edition as number) < 1) return no(400, "BAD_TICKET", "Which ticket?");
  const to = typeof body.to === "string" ? body.to.trim() : "";
  if (to.length > 254 || !MAILABLE_EMAIL_RE.test(to)) return no(400, "BAD_ADDRESS", "Enter the buyer's email address.");
  const buyerName = typeof body.buyerName === "string" ? body.buyerName.trim().slice(0, 100) : "";

  if (!deps.salesReadable()) return no(503, "SALES_UNREADABLE", "Can't check this order right now - try again shortly.");
  const sale = deps.saleHolding(eventId, seriesId, (edition as number) - 1);
  if (!sale) return no(404, "NO_SALE", "There is no order on record for this ticket.");
  return replaceOrder(deps, sale, { email: to, ...(buyerName ? { buyerName } : {}) }, { organiser: parent.toLowerCase() });
}

/**
 * The order's part of the above. An operator (an unfinished sale, `stripe/unfinished-sales.ts`)
 * is not held to the organiser's allowances; every other rule is the same.
 */
export async function replaceOrder(
  deps: ReplaceDeps,
  sale: TicketSale,
  { email: to, buyerName }: { email: string; buyerName?: string },
  who: { organiser: string } | { operator: string },
  /** These tickets of the order and no others. */
  only?: readonly number[],
): Promise<{ ok: true; data: ReplaceResult } | Refusal> {
  const { eventId, seriesId, onChainEventId } = sale;
  if (!eventId || !seriesId || !onChainEventId) return no(404, "NO_SALE", "There is no order on record for this ticket.");
  if (!deps.salesReadable()) return no(503, "SALES_UNREADABLE", "Can't check this order right now - try again shortly.");
  if (deps.isSaleVoid(sale)) return no(409, "SALE_VOID", "This order was refunded or charged back - its tickets are void.");
  if (deps.isOrderErased(sale)) return no(409, "ORDER_ERASED", "This order was erased on request.");
  // Its own tickets may still be on their way out, with the codes this would kill.
  if (deps.now() - Date.parse(sale.recordedAt) < SETTLE_MS) return no(409, "TOO_NEW", "This order was only just made. Try again in a few minutes.");
  // A receipt is signed by the ticket's own key, and dies with it.
  if (sale.receipts && Object.keys(sale.receipts).length > 0) return no(409, "HAS_RECEIPT", "This order's tickets can't be replaced.");
  const cancelled = deps.cancellationGate(eventId);
  if (cancelled === "cancelled") return no(409, "EVENT_CANCELLED", "This event is cancelled.");
  if (cancelled === "unknown") return no(503, "CANCELLATIONS_UNREADABLE", "Can't check this event right now - try again shortly.");
  const contract = deps.contractFor(eventId, seriesId);
  if (!contract || ledgerTraits(contract.version).replacedBy !== "sponsor") return no(409, "NOT_REPLACEABLE", "Tickets for this event can't be replaced.");
  const endMs = await deps.eventEndMs(contract, onChainEventId);
  if (endMs !== null && deps.now() > endMs) return no(409, "EVENT_ENDED", "It's too late to replace tickets for this event.");

  const slots = liveSlots(sale).filter((s) => (!only || only.includes(s)) && !sale.takenBack?.includes(s));
  if (slots.length === 0) return no(409, "SALE_VOID", "This order was refunded or charged back - its tickets are void.");
  const owners = slots.map((s) => deps.issuedOwner(eventId, seriesId, s));
  if (owners.some((o) => !o)) return no(409, "NOT_REPLACEABLE", "This order is too old to replace. Contact WoCo support.");
  if (slots.some((s, i) => deps.isLetIn(eventId, seriesId, s + 1, owners[i]!))) return no(409, "CHECKED_IN", "A ticket in this order has already been let in.");

  const toHash = deps.hashEmail(to);
  if (deps.suppressionUnreadable()) return no(503, "SUPPRESSION_UNREADABLE", "Can't check that address right now - try again shortly.");
  if (deps.isGloballySuppressed(toHash)) return no(409, "ADDRESS_SUPPRESSED", "That address has bounced or complained before. Ask the buyer for another one.");

  // One allowance with resends: how many addresses one buyer's tickets may be sent to.
  if ("organiser" in who && (sale.resends ?? []).filter((r) => r.accepted).length >= RESENDS_PER_SALE) {
    return no(429, "RESEND_LIMIT", `This order has been sent again ${RESENDS_PER_SALE} times. Contact WoCo support.`);
  }
  // Before any listing is touched, and again after: an order that cannot be replaced now keeps its tickets on sale.
  if (inFlight.has(sale.sessionId)) return no(409, "IN_PROGRESS", "This order is being replaced already.");
  if (deps.hasOpenMove(sale.sessionId)) return no(409, "IN_PROGRESS", "New tickets are already being made for this order. Check again in a few minutes.");
  for (const slot of slots) {
    if (!(await deps.offSale({ eventId, seriesId, slot }))) return no(409, "BEING_BOUGHT", "A ticket in this order is up for resale and someone is buying it right now. Try again within the hour.");
  }
  if (inFlight.has(sale.sessionId)) return no(409, "IN_PROGRESS", "This order is being replaced already.");
  if (deps.hasOpenMove(sale.sessionId)) return no(409, "IN_PROGRESS", "New tickets are already being made for this order. Check again in a few minutes.");
  // Again, with no await before the place is taken: an erasure holds the same place (attendee-batch/erase.ts).
  if (deps.isOrderErased(sale)) return no(409, "ORDER_ERASED", "This order was erased on request.");
  if ("organiser" in who && !deps.allowReplacement(who.organiser, slots.length, deps.now())) return no(429, "RATE_LIMITED", "Too many orders sent again - try again later.");
  inFlight.add(sale.sessionId);
  try {
    // Accepted before anything starts: from then on an erasure request must find the order by this address.
    const at = new Date(deps.now()).toISOString();
    if (!deps.recordResend(sale.sessionId, { at, toHash, by: "organiser" in who ? who.organiser : `ops:${who.operator}`, accepted: true })) {
      return no(503, "NOT_RECORDED", "Can't record this right now - nothing was changed. Try again shortly.");
    }
    const started: string[] = [];
    let refused: Extract<StartMove, { ok: false }>["reason"] | "unread" | null = null;
    for (const [i, slot] of slots.entries()) {
      const s = await deps.start({
        eventId, seriesId, onChainEventId, contract, slot, expectedOwner: owners[i]!,
        fromSession: sale.sessionId, toSession: sale.sessionId, to: { email: to, ...(buyerName ? { buyerName } : {}) },
        notAfter: new Date(deps.now() + REPLACE_WITHIN_MS).toISOString(),
      }).catch(() => ({ ok: false as const, reason: "unread" as const }));
      if (s.ok) started.push(s.move.id);
      else refused ??= s.reason;
    }
    if (started.length === 0) {
      deps.withdrawResend(sale.sessionId, at);
      return refused === "owner-changed"
        ? no(409, "OWNER_CHANGED", "This ticket has changed hands since this list was made. Reload and look again.")
        : refused === "checked-in"
        ? no(409, "CHECKED_IN", "A ticket in this order has already been let in.")
        : no(503, "NOT_STARTED", "Can't replace these tickets right now - nothing was changed. Try again shortly.");
    }
    let pending = 0;
    let notSent = 0;
    let calledOff = 0;
    const answerBy = deps.now() + ANSWER_WITHIN_MS;
    for (const id of started) {
      // The worker carries on with the rest: the organiser's request must not time out.
      const m = deps.now() < answerBy ? await deps.run(id) : null;
      if (m?.state === "aborted") calledOff++;
      else if (m?.state !== "delivered") pending++;
      else if (m.undelivered) notSent++;
    }
    // Nothing went out, and the old tickets still have to: that send must stay available.
    if (calledOff === started.length) deps.withdrawResend(sale.sessionId, at);
    return { ok: true, data: { sentTo: to, tickets: started.length - calledOff, pending, notSent, notStarted: slots.length - started.length + calledOff } };
  } finally {
    inFlight.delete(sale.sessionId);
  }
}
