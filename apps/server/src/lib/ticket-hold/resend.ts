/**
 * Undelivered tickets, from the organiser's side (#983).
 *
 * A ticket whose email bounced is held: fulfilment sealed its QR to the organiser's
 * order key (`store.ts`). The buyer gets in touch, the organiser checks them against
 * the order, and resends the SAME ticket to the address the buyer gives - no refund,
 * no new mint. Three steps, each behind one gate:
 *
 *   list   - the event's sales with an unresolved undelivered-ticket row
 *   copy   - one sale's sealed copy, for the organiser's client to open
 *   resend - the opened tickets back, to email to the corrected address
 *
 * THE GATE is what keeps the organiser from opening every live ticket's QR: a copy is
 * served, and a resend accepted, only while that sale has an unresolved row in the
 * undelivered ledger (written by the mailer or the bounce webhook, never by a
 * client), and only for a sale that still holds valid tickets of a running event. The
 * organiser is the event's creator on the server's own write-once record, never the
 * client-signed feed's `creatorAddress`.
 *
 * A resend must carry exactly the tickets emailed: every held edition, each QR's
 * sha256 equal to the one kept at the sale. With the signing key discarded at mint,
 * nothing else can be a valid ticket for that edition, so no chain read is needed - and
 * a re-encoded signature, which the chain would accept, is refused.
 *
 * The server sees the QR in plaintext once more, to render and send it; it is never
 * persisted or logged here. What is recorded: the row resolved (with the address it
 * went to, so access and erasure reach it), the resend on the sale (hash only), the
 * door list's line, and the attendee index.
 */

import { MAILABLE_EMAIL_RE, ticketQrNamesEdition, type EventFeed, type SitePalette } from "@woco/shared";
import type { SealedBoxV2 } from "@woco/shared/crypto/sealed-box-shape";
import type { EmailFailure, FailureRecipient } from "../email/failure-ledger.js";
import type { EventKeys } from "../keyring/event-keys.js";
import { liveSlots, ownerIn, type TicketSale } from "../stripe/ticket-sales.js";
import type { TicketEmailOpts } from "../../routes/tickets.js";
import { SlidingWindowLimiter } from "../http/rate-limit.js";
import { errorClass } from "../http/error-class.js";
import { ticketQrHash, TicketHoldUnreadableError, type TicketHold } from "./store.js";
import type { TicketSeat } from "@woco/shared/seating/ticket-seat";
import type { CurrentSeats } from "../seating/ticket-seats.js";

/**
 * Accepted resends a sale may have, ever: how many addresses one buyer's ticket may be
 * sent to. A send the mailer refused reached nobody, so it does not count - an SES blip
 * must not strand a buyer on the night.
 */
export const RESENDS_PER_SALE = 3;

/**
 * Bounces that were about the message, not the mailbox: the same email fails again,
 * so the resend goes without attachments (its body still links every ticket).
 */
const LINK_ONLY_CODES = new Set([
  "Bounce/Transient/MessageTooLarge",
  "Bounce/Transient/ContentRejected",
  "Bounce/Transient/AttachmentRejected",
  "Reject",
]);

export interface ResendDeps {
  eventKeys(eventId: string): Promise<EventKeys>;
  getSale(sessionId: string): TicketSale | undefined;
  isSaleVoid(sale: TicketSale): boolean;
  /** Null: whether the order was erased cannot be read. */
  isOrderErased(sale: TicketSale): boolean | null;
  unresolvedTicketFailures(eventId: string, sessionId?: string): EmailFailure[];
  unresolvedTicketEvents(): Map<string, number>;
  /** The event's creator on the server's write-once record, or null (no record). Zero I/O. */
  recordedCreator(eventId: string): string | null;
  cancellationGate(eventId: string): "open" | "cancelled" | "unknown";
  /** The series' onchain end, or null when it cannot be read (the resend then goes ahead). */
  eventEndMs(eventId: string, seriesId: string, onChainEventId: string): Promise<number | null>;
  /** Throws `TicketHoldUnreadableError` for a copy present but unreadable. */
  getTicketHold(sessionId: string): TicketHold | null;
  hashEmail(email: string): string;
  isGloballySuppressed(emailHash: string): boolean;
  /** The suppression list cannot be read: every address reads as suppressed. */
  suppressionUnreadable(): boolean;
  /** The organiser site's palette and contact address - null unless the site is this event's organiser's. */
  getSiteTheme(siteId: string, eventId: string): Promise<{ palette: SitePalette; contactEmail?: string } | null>;
  /** Display fields for the email; null keeps the defaults. */
  getEvent(eventId: string): Promise<EventFeed | null>;
  /** Allocated seating: where these slots sit now (`lib/seating/ticket-seats.ts`). */
  currentSeats(a: { eventId: string; seriesId: string; onChainEventId: string; swarmManifestRef?: string; slots: readonly number[] }): Promise<CurrentSeats>;
  sendTicketEmail(opts: TicketEmailOpts): Promise<void>;
  recordResend(sessionId: string, entry: NonNullable<TicketSale["resends"]>[number]): boolean;
  markResendAccepted(sessionId: string, at: string): boolean;
  resolveTicketFailure(id: string, by: string, sentTo: FailureRecipient): boolean;
  replaceDoorEntries(eventId: string, tickets: Array<{ seriesId: string; edition: number; owner?: string }>, who: { email?: string; buyerName?: string }): Promise<unknown>;
  recordAttendeeEmail(eventId: string, emailHash: string, at: string): void;
  /** Later messages about the order go to this address too. Never throws. */
  correctContact(sessionId: string, email: string): Promise<void>;
  /** One of the sale's tickets is getting a new code right now. */
  hasOpenMove(sessionId: string): boolean;
  now(): number;
}

export type Refusal = { ok: false; status: 400 | 403 | 404 | 409 | 429 | 502 | 503; error: string; code: string };
const refuse = (status: Refusal["status"], code: string, error: string): Refusal => ({ ok: false, status, code, error });

/** Per organiser, across every sale: a resend is typed by a person, one buyer at a time. */
const organiserLimiter = () =>
  new SlidingWindowLimiter([
    { limit: 10, windowMs: 60 * 60 * 1000 },
    { limit: 30, windowMs: 24 * 60 * 60 * 1000 },
  ]);
let perOrganiser = organiserLimiter();

/** One allowance for every way an organiser sends an order again: a resend, or new tickets (ticket-move/replace.ts). */
export const allowOrganiserSend = (parent: string, now: number): boolean => perOrganiser.allow(parent.toLowerCase(), now);

/**
 * Sales with a resend in flight. Taken in the same synchronous step as the cap check,
 * so two resends of one sale at once cannot both pass it; the second is refused, and
 * once the first lands its resolved row shuts the gate. A replacement takes its place here
 * too, so a dead ticket is never sent beside a new one.
 */
export const inFlight = new Set<string>();

export function _resetResendLimiterForTests(): void {
  perOrganiser = organiserLimiter();
}

async function organiserOf(deps: ResendDeps, eventId: string, parent: string): Promise<Refusal | null> {
  const keys = await deps.eventKeys(eventId);
  // No record = no authoritative order key, so nothing was ever held to resend.
  if (keys.kind === "legacy") return refuse(404, "NO_HELD_COPY", "This event has no held tickets.");
  if (keys.creator !== parent.toLowerCase()) return refuse(403, "NOT_ORGANISER", "Only the event's organiser can do this.");
  return null;
}

interface Opened {
  ok: true;
  sale: TicketSale;
  row: EmailFailure;
  hold: TicketHold;
}

/** Everything the copy and the resend both require. The caller has checked the organiser. */
async function gate(deps: ResendDeps, eventId: string, sessionId: string): Promise<Opened | Refusal> {
  const sale = deps.getSale(sessionId);
  if (!sale || sale.eventId !== eventId) return refuse(404, "NO_UNDELIVERED", "No undelivered ticket for this order.");
  const [row] = deps.unresolvedTicketFailures(eventId, sessionId);
  if (!row) return refuse(404, "NO_UNDELIVERED", "No undelivered ticket for this order.");
  if (deps.isSaleVoid(sale)) return refuse(409, "SALE_VOID", "This order was refunded or charged back - its tickets are void.");
  // The held copy is of the whole order, the dead ticket with it.
  if (sale.takenBack?.length) return refuse(409, "PART_REFUNDED", "A ticket of this order was refunded - send new tickets instead.");
  // Erasing takes the held copy too, but a copy it could not delete must still go nowhere.
  const erased = deps.isOrderErased(sale);
  if (erased === null) return refuse(503, "UNREADABLE", "Can't check this order right now - try again shortly.");
  if (erased) return refuse(409, "ORDER_ERASED", "This order's details were erased on request.");
  const cancelled = deps.cancellationGate(eventId);
  if (cancelled === "cancelled") return refuse(409, "EVENT_CANCELLED", "This event is cancelled.");
  if (cancelled === "unknown") return refuse(503, "CANCELLATIONS_UNREADABLE", "Can't check this event right now - try again shortly.");
  if (sale.seriesId && sale.onChainEventId) {
    const endMs = await deps.eventEndMs(eventId, sale.seriesId, sale.onChainEventId);
    if (endMs !== null && deps.now() > endMs) return refuse(409, "EVENT_ENDED", "This event has ended.");
  }
  if (deps.hasOpenMove(sessionId)) return refuse(409, "BEING_REPLACED", "New tickets are being made for this order. Try again in a few minutes.");
  let hold: TicketHold | null;
  try {
    hold = deps.getTicketHold(sessionId);
  } catch (err) {
    if (err instanceof TicketHoldUnreadableError) return refuse(503, "COPY_UNREADABLE", "This order's held tickets can't be read right now.");
    throw err;
  }
  if (!hold || hold.eventId !== eventId) {
    return refuse(404, "NO_HELD_COPY", "There is no held copy of these tickets to resend.");
  }
  // A ticket that moved to another sale: this copy's QR is dead, and the ticket is someone else's.
  const live = new Set(liveSlots(sale).map((s) => s + 1));
  const tickets = sale.released ? hold.tickets.filter((t) => live.has(t.edition)) : hold.tickets;
  if (tickets.length === 0) return refuse(409, "TICKETS_MOVED", "These tickets have moved to another order.");
  // A replaced ticket whose copy could not be kept: sending the others would close the row with one missing.
  if (sale.reissued && Object.keys(sale.reissued).some((s) => live.has(Number(s) + 1) && !tickets.some((t) => t.edition === Number(s) + 1))) {
    return refuse(404, "NO_HELD_COPY", "There is no held copy of one of these tickets to resend.");
  }
  return { ok: true, sale, row, hold: { ...hold, tickets } };
}

export interface UndeliveredRow {
  sessionId: string;
  failedAt: string;
  /** e.g. `Bounce/Permanent/General`, `Bounce/Transient/MailboxFull`. */
  reason: string;
  /** What the buyer typed at checkout - the organiser checks the buyer against it. */
  typedAddress: string | null;
  editions: number[];
  /** With an edition, the ticket a replacement is asked for by (lib/ticket-move/replace.ts). */
  seriesId: string | null;
  /** Allocated seating: each edition's seat now, aligned with `editions`; null where it has
   *  none or it could not be read. Absent for general admission. */
  seats?: (TicketSeat | null)[];
  resendsLeft: number;
  /** Why it cannot be resent here, when it cannot. */
  blocked: string | null;
}

/** Where a sale's tickets sit now, by edition; "unseated" for general admission. */
async function seatsOfSale(
  deps: ResendDeps,
  eventId: string,
  seriesId: string,
  sale: TicketSale,
  editions: readonly number[],
  ev: EventFeed | null,
): Promise<CurrentSeats> {
  if (!sale.onChainEventId) return { kind: "unseated" };
  return deps.currentSeats({
    eventId,
    seriesId,
    onChainEventId: sale.onChainEventId,
    swarmManifestRef: ev?.series.find((s) => s.seriesId === seriesId)?.swarmManifestRef,
    slots: editions.map((e) => e - 1),
  });
}

/** The event's sales whose tickets did not arrive, newest first. */
export async function listUndelivered(deps: ResendDeps, eventId: string, parent: string): Promise<{ ok: true; data: UndeliveredRow[] } | Refusal> {
  const who = await organiserOf(deps, eventId, parent);
  if (who) return who;
  const seen = new Set<string>();
  const rows: UndeliveredRow[] = [];
  let ev: EventFeed | null | undefined;
  for (const row of deps.unresolvedTicketFailures(eventId)) {
    const sessionId = row.context!.stripeSessionId!;
    if (seen.has(sessionId)) continue;
    seen.add(sessionId);
    const g = await gate(deps, eventId, sessionId);
    const sale = deps.getSale(sessionId);
    const editions = g.ok ? g.hold.tickets.map((t) => t.edition) : (sale ? liveSlots(sale) : []).map((s) => s + 1);
    // The seat is shown so the organiser can check the buyer against it; never a reason to fail the list.
    let seats: UndeliveredRow["seats"];
    const seriesId = g.ok ? g.hold.seriesId : sale?.seriesId;
    if (sale && seriesId) {
      ev ??= await deps.getEvent(eventId).catch(() => null);
      const now = await seatsOfSale(deps, eventId, seriesId, sale, editions, ev).catch((): CurrentSeats => ({ kind: "unreadable" }));
      if (now.kind === "seats") seats = editions.map((e) => { const s = now.seats.get(e - 1); return s && s !== "none" ? s : null; });
      else if (now.kind === "unreadable") seats = editions.map(() => null);
    }
    rows.push({
      sessionId,
      failedAt: row.ts,
      reason: row.code ?? "undelivered",
      typedAddress: row.recipients.find((r) => r.address)?.address ?? null,
      editions,
      seriesId: seriesId ?? null,
      ...(seats ? { seats } : {}),
      resendsLeft: sale ? Math.max(0, RESENDS_PER_SALE - acceptedResends(sale)) : 0,
      blocked: g.ok ? null : g.code,
    });
  }
  return { ok: true, data: rows };
}

export interface HeldCopy {
  eventId: string;
  seriesId: string;
  orderKeyRef: string;
  tickets: Array<{ edition: number; box: SealedBoxV2 }>;
}

/** One sale's sealed tickets, for its organiser's client to open. */
export async function heldCopy(deps: ResendDeps, eventId: string, sessionId: string, parent: string): Promise<{ ok: true; data: HeldCopy } | Refusal> {
  const who = await organiserOf(deps, eventId, parent);
  if (who) return who;
  const g = await gate(deps, eventId, sessionId);
  if (!g.ok) return g;
  return {
    ok: true,
    data: {
      eventId,
      seriesId: g.hold.seriesId,
      orderKeyRef: g.hold.orderKeyRef,
      tickets: g.hold.tickets.map(({ edition, box }) => ({ edition, box })),
    },
  };
}

export interface ResendBody {
  to: unknown;
  tickets: unknown;
  /** Optional, typed by the organiser: the name the door list shows for these tickets. */
  buyerName?: unknown;
}

/** How many sales of each of this organiser's events have tickets that did not arrive - the dashboard's badge. */
export function undeliveredSummary(deps: ResendDeps, parent: string): Array<{ eventId: string; sales: number }> {
  const me = parent.toLowerCase();
  return [...deps.unresolvedTicketEvents()]
    .filter(([eventId]) => deps.recordedCreator(eventId) === me)
    .map(([eventId, sales]) => ({ eventId, sales }));
}

/** Send a sale's held tickets to the address its buyer gave the organiser. */
export async function resendTickets(
  deps: ResendDeps,
  eventId: string,
  sessionId: string,
  parent: string,
  body: ResendBody,
): Promise<{ ok: true; data: { sentTo: string; resendsLeft: number } } | Refusal> {
  const who = await organiserOf(deps, eventId, parent);
  if (who) return who;
  const g = await gate(deps, eventId, sessionId);
  if (!g.ok) return g;
  const { sale, row, hold } = g;

  const to = typeof body.to === "string" ? body.to.trim() : "";
  if (to.length > 254 || !MAILABLE_EMAIL_RE.test(to)) return refuse(400, "BAD_ADDRESS", "Enter the buyer's email address.");
  const toHash = deps.hashEmail(to);
  if (deps.suppressionUnreadable()) return refuse(503, "SUPPRESSION_UNREADABLE", "Can't check that address right now - try again shortly.");
  if (deps.isGloballySuppressed(toHash)) {
    return refuse(409, "ADDRESS_SUPPRESSED", "That address has bounced or complained before. Ask the buyer for another one.");
  }

  const buyerName = typeof body.buyerName === "string" ? body.buyerName.trim().slice(0, 100) : "";
  const tickets = parseTickets(body.tickets);
  if (!tickets || !sameTickets(tickets, hold, eventId)) {
    return refuse(400, "TICKETS_MISMATCH", "These are not this order's tickets. Reload and try again.");
  }
  // The seat each ticket has NOW: a resend after a seat move must not print the old one.
  const ev = await deps.getEvent(eventId).catch(() => null);
  const now = await seatsOfSale(deps, eventId, hold.seriesId, sale, tickets.map((t) => t.edition), ev);
  if (now.kind === "unreadable") {
    return refuse(503, "SEATS_UNREADABLE", "Can't read these tickets' seats right now - nothing was sent. Try again shortly.");
  }
  const seats = new Map<number, TicketSeat>();
  if (now.kind === "seats") {
    for (const t of tickets) {
      const s = now.seats.get(t.edition - 1);
      if (!s || s === "none") return refuse(409, "TICKET_HAS_NO_SEAT", "A ticket in this order has no seat right now. Seat it first, then resend.");
      seats.set(t.edition, s);
    }
  }

  if (acceptedResends(sale) >= RESENDS_PER_SALE) {
    return refuse(429, "RESEND_LIMIT", `This order has been resent ${RESENDS_PER_SALE} times. Contact WoCo support.`);
  }
  if (inFlight.has(sessionId)) return refuse(409, "RESEND_IN_PROGRESS", "This order is being resent already.");
  // Again, with no await before the place is taken: a replacement may have run since the gate.
  let current: TicketHold | null = null;
  try {
    current = deps.getTicketHold(sessionId);
  } catch {
    // unreadable now: refused below
  }
  const same = hold.tickets.every((t) => current?.tickets.some((x) => x.edition === t.edition && x.qrHash === t.qrHash));
  if (deps.hasOpenMove(sessionId) || !same) return refuse(409, "BEING_REPLACED", "This order's tickets have changed. Reload and look again.");
  const key = parent.toLowerCase();
  if (!allowOrganiserSend(key, deps.now())) return refuse(429, "RATE_LIMITED", "Too many resends - try again later.");
  inFlight.add(sessionId);
  try {
    return await sendAndRecord(deps, { eventId, sessionId, key, to, toHash, buyerName, tickets, seats, ev, sale, row, hold });
  } finally {
    inFlight.delete(sessionId);
  }
}

async function sendAndRecord(
  deps: ResendDeps,
  a: {
    eventId: string;
    sessionId: string;
    key: string;
    to: string;
    toHash: string;
    buyerName: string;
    tickets: Array<{ edition: number; qrContent: string }>;
    /** Allocated seating: each edition's seat now. Empty for general admission. */
    seats: Map<number, TicketSeat>;
    ev: EventFeed | null;
    sale: TicketSale;
    row: EmailFailure;
    hold: TicketHold;
  },
): Promise<{ ok: true; data: { sentTo: string; resendsLeft: number } } | Refusal> {
  const { eventId, sessionId, key, to, toHash, buyerName, tickets, seats, ev, sale, row, hold } = a;
  const at = new Date(deps.now()).toISOString();
  // Read before anything is waited for: by the time the email is out, one of these may be somebody else's.
  const forDoor = tickets.map((t) => {
    const owner = ownerIn(sale, t.edition - 1);
    return { seriesId: hold.seriesId, edition: t.edition, ...(owner ? { owner } : {}) };
  });
  // Recorded before the send, so a crash mid-send still leaves the attempt; a cap that
  // lived only in memory would reset on restart.
  if (!deps.recordResend(sessionId, { at, toHash, by: key, accepted: false })) {
    return refuse(503, "RESEND_NOT_RECORDED", "Can't record the resend right now - nothing was sent. Try again shortly.");
  }
  const siteId = row.context?.siteId;
  const theme = siteId ? await deps.getSiteTheme(siteId, eventId).catch(() => null) : null;
  const series = ev?.series.find((s) => s.seriesId === hold.seriesId);
  const title = ev?.title || "Your tickets";
  let accepted = true;
  try {
    await deps.sendTicketEmail({
      to,
      eventId,
      eventTitle: title,
      eventDate: ev?.startDate ?? "",
      eventEndDate: ev?.endDate || undefined,
      eventLocation: ev?.location ?? "",
      seriesName: series?.name ?? "",
      totalSupply: series?.totalSupply ?? 0,
      tickets: tickets.map(({ edition, qrContent }) => {
        const seat = seats.get(edition);
        return { edition, qrContent, ...(seat ? { seat } : {}) };
      }),
      imageHash: ev?.imageHash || undefined,
      imageGateway: ev?.gatewayUrl || undefined,
      palette: theme?.palette,
      replyTo: theme?.contactEmail,
      // The organiser checked this buyer against the order: this IS the ticket's address now.
      profileCta: true,
      linkOnly: LINK_ONLY_CODES.has(row.code ?? ""),
      // A second bounce writes a fresh row, which reopens the gate (bounded by the cap).
      failureContext: { stripeSessionId: sessionId, eventId, resentBy: key },
    });
  } catch (err) {
    accepted = false;
    // The class only: a provider's message can quote the address back.
    console.error(`[ticket-hold] resend of ${sessionId} failed:`, errorClass(err));
  }
  if (!accepted) return refuse(502, "SEND_FAILED", "The email could not be sent. Check the address and try again.");
  // Sent: it counts against the cap now. A failed write here costs at most one more
  // resend than the cap allows, never a lost ticket.
  if (!deps.markResendAccepted(sessionId, at)) console.error(`[ticket-hold] resend of ${sessionId} sent but not marked accepted`);
  // Started here: the address is on record before anything else can stop. Finished below.
  const corrected = deps.correctContact(sessionId, to);

  deps.resolveTicketFailure(row.id, key, { hash: toHash, address: to });
  for (const other of deps.unresolvedTicketFailures(eventId, sessionId)) {
    deps.resolveTicketFailure(other.id, key, { hash: toHash, address: to });
  }
  try {
    await deps.replaceDoorEntries(eventId, forDoor, {
      email: to,
      ...(buyerName ? { buyerName } : {}),
    });
  } catch (err) {
    console.error("[ticket-hold] door list not updated (the resend stands):", errorClass(err));
  }
  try {
    deps.recordAttendeeEmail(eventId, toHash, at);
  } catch (err) {
    console.error("[ticket-hold] attendee index not updated (the resend stands):", errorClass(err));
  }
  await corrected;
  return { ok: true, data: { sentTo: to, resendsLeft: Math.max(0, RESENDS_PER_SALE - acceptedResends(sale)) } };
}

const acceptedResends = (sale: TicketSale) => (sale.resends ?? []).filter((r) => r.accepted).length;

function parseTickets(raw: unknown): Array<{ edition: number; qrContent: string }> | null {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 100) return null;
  const out: Array<{ edition: number; qrContent: string }> = [];
  for (const t of raw) {
    const edition = (t as { edition?: unknown })?.edition;
    const qrContent = (t as { qrContent?: unknown })?.qrContent;
    if (!Number.isInteger(edition) || typeof qrContent !== "string" || qrContent.length > 512) return null;
    out.push({ edition: edition as number, qrContent });
  }
  return out;
}

/** Every held edition exactly once, each QR naming its edition and hashing to what was emailed. */
function sameTickets(tickets: Array<{ edition: number; qrContent: string }>, hold: TicketHold, eventId: string): boolean {
  if (tickets.length !== hold.tickets.length) return false;
  const want = new Map(hold.tickets.map((t) => [t.edition, t.qrHash]));
  const seen = new Set<number>();
  for (const t of tickets) {
    if (seen.has(t.edition)) return false;
    seen.add(t.edition);
    const hash = want.get(t.edition);
    if (!hash || ticketQrHash(t.qrContent) !== hash) return false;
    if (!ticketQrNamesEdition(t.qrContent, eventId, hold.seriesId, t.edition)) return false;
  }
  return true;
}
