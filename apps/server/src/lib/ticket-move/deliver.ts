/**
 * Send a moved ticket to its new holder, and put them on the door list. Runs again after
 * a crash: the same ticket may then arrive twice, which harms nobody.
 *
 * The held copy is made before the email, as at a sale, so a bounce can be resent. An
 * email that fails is done with once that copy exists (the organiser's undelivered list
 * has it); without one this move holds the only copy, so it stays open and is tried again.
 */

import type { EventFeed } from "@woco/shared";
import type { TicketSeat } from "@woco/shared/seating/ticket-seat";
import type { TicketEmailOpts } from "../../routes/tickets.js";
import type { CurrentSeats } from "../seating/ticket-seats.js";
import { errorClass } from "../http/error-class.js";
import type { EmailFailure } from "../email/failure-ledger.js";
import type { Delivery } from "./engine.js";
import type { TicketMove } from "./store.js";

export interface DeliverDeps {
  /** The order key this organiser's sales seal to now; null when there is none on record. */
  orderKeyRef(eventId: string): Promise<string | null>;
  holdMovedTicket(input: { sessionId: string; eventId: string; seriesId: string; orderKeyRef: string; ticket: { edition: number; qrContent: string } }): Promise<boolean>;
  getEvent(eventId: string): Promise<EventFeed | null>;
  currentSeats(a: { eventId: string; seriesId: string; onChainEventId: string; swarmManifestRef: string | undefined; slots: number[] }): Promise<CurrentSeats>;
  sendTicketEmail(opts: TicketEmailOpts): Promise<unknown>;
  /** Whether the mailer recorded this failure itself. */
  alreadyLedgered(err: unknown): boolean;
  recordUndelivered(m: TicketMove, to: string, title: string, err: unknown): void;
  /** Close the failed emails this ticket's arrival remedies (`remediedRows`). */
  resolveFailures(m: TicketMove, to: string): void;
  replaceDoorEntries(eventId: string, tickets: Array<{ seriesId: string; edition: number; owner: string }>, who: { email?: string; buyerName?: string }): Promise<unknown>;
  /** Save the ticket to the account it was bought with. Whether it is saved there now; never throws. */
  saveToAccount(m: TicketMove): boolean;
  recordAttendeeEmail(eventId: string, email: string): void;
  /** Later messages about the order go to this address too. Never throws. */
  correctContact(sessionId: string, email: string): Promise<void>;
  now(): number;
}

/**
 * Which of a sale's open failure rows are answered once `m` has been sent. A row about one
 * replaced ticket: when this is that ticket. A row about the whole order: only when every
 * ticket it still holds has been replaced since, or it would hide the ones still missing.
 */
export function remediedRows(
  m: TicketMove,
  rows: ReadonlyArray<Pick<EmailFailure, "id" | "ts" | "context">>,
  moves: readonly TicketMove[],
  liveSlots: readonly number[],
): string[] {
  const done = moves.filter((x) => x.id === m.id || x.state === "delivered");
  return rows.filter((r) => {
    const about = r.context?.ticketMove;
    if (about) return moves.some((x) => x.id === about && x.slot === m.slot);
    return liveSlots.every((s) => done.some((x) => x.slot === s && Date.parse(x.createdAt) >= Date.parse(r.ts)));
  }).map((r) => r.id);
}

/** A failed send with no held copy is not tried again sooner than this: each try is a row in the failure list. */
export const RETRY_EMAIL_MS = 15 * 60_000;
const failedAt = new Map<string, number>();

export async function deliverMove(m: TicketMove, deps: DeliverDeps): Promise<Delivery> {
  if (m.erased) return true;
  if (!m.to || !m.qr) throw new Error("this move has nobody to send its ticket to");
  if (deps.now() - (failedAt.get(m.id) ?? -Infinity) < RETRY_EMAIL_MS) return false;
  const { email, buyerName } = m.to;
  const edition = m.slot + 1;

  const ref = await deps.orderKeyRef(m.eventId).catch(() => null);
  const held = ref !== null && (await deps.holdMovedTicket({
    sessionId: m.toSession, eventId: m.eventId, seriesId: m.seriesId, orderKeyRef: ref, ticket: { edition, qrContent: m.qr },
  }));
  await deps.replaceDoorEntries(m.eventId, [{ seriesId: m.seriesId, edition, owner: m.toOwner }], { email, ...(buyerName ? { buyerName } : {}) });

  // The page is display only; the seat is not: a seated ticket never goes out with a wrong or missing one.
  const ev = await deps.getEvent(m.eventId).catch(() => null);
  const series = ev?.series.find((s) => s.seriesId === m.seriesId);
  const seats = await deps.currentSeats({
    eventId: m.eventId, seriesId: m.seriesId, onChainEventId: m.onChainEventId, swarmManifestRef: series?.swarmManifestRef, slots: [m.slot],
  });
  let seat: TicketSeat | undefined;
  if (seats.kind === "unreadable") return false;
  if (seats.kind === "seats") {
    const s = seats.seats.get(m.slot);
    if (!s || s === "none") return false;
    seat = s;
  }

  const title = ev?.title || "Your ticket";
  // After settling, which made the seller's account let go of it.
  const saved = !!m.account && deps.saveToAccount(m);
  let sent = true;
  try {
    await deps.sendTicketEmail({
      to: email,
      eventId: m.eventId,
      eventTitle: title,
      eventDate: ev?.startDate ?? "",
      eventEndDate: ev?.endDate || undefined,
      eventLocation: ev?.location ?? "",
      seriesName: series?.name ?? "",
      totalSupply: series?.totalSupply ?? 0,
      tickets: [{ edition, qrContent: m.qr, ...(seat ? { seat } : {}) }],
      ...(buyerName ? { buyerName } : {}),
      imageHash: ev?.imageHash || undefined,
      imageGateway: ev?.gatewayUrl || undefined,
      profileCta: !saved,
      failureContext: { stripeSessionId: m.toSession, eventId: m.eventId, ticketMove: m.id },
    });
  } catch (err) {
    sent = false;
    // The class only: a provider's message can quote the address back.
    console.error(`[ticket-move] ${m.id}: the new ticket's email failed:`, errorClass(err));
    if (!deps.alreadyLedgered(err)) deps.recordUndelivered(m, email, title, err);
    if (!held) {
      failedAt.set(m.id, deps.now());
      return false;
    }
  }
  failedAt.delete(m.id);
  // Only an address a ticket went out to: one that refused it may be the wrong one again.
  // Started first, so it is on record before anything else can stop.
  const corrected = sent && m.fromSession === m.toSession ? deps.correctContact(m.toSession, email) : undefined;
  if (sent && m.fromSession === m.toSession) deps.resolveFailures(m, email);
  deps.recordAttendeeEmail(m.eventId, email);
  await corrected;
  return sent ? true : "undelivered";
}
