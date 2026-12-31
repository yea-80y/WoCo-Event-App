/**
 * Carries every resold ticket to its end (resales.ts holds the row): finds out who has the
 * ticket, then pays the other one back.
 *
 * Each step reads the truth first - the chain through the move, then Stripe - so a crash
 * anywhere is only a step repeated. The rules that carry the money:
 *  - the seller is owed once the move landed and both sale records say so; the buyer once it
 *    provably never will. Not known = nobody is paid, and it alarms;
 *  - a seller who got in with the ticket before it moved keeps what they used, not the money;
 *  - a refund carrying this resale's mark is THE refund: a second is made only after that one
 *    failed. One that stands and names this resale but does not verify stops for an operator;
 *  - never more than is left on the charge, and never less because of somebody else's refund
 *    that may still fail.
 */

import type { CheckinRecord } from "@woco/shared";
import { errorClass } from "../http/error-class.js";
import { CHARGEBACK_STATUSES } from "../stripe/dispute-status.js";
import type { TicketMove } from "../ticket-move/store.js";
import { replacedCodes } from "./eligible.js";
import type { ResaleMark, ResaleRefund } from "./refund-mark.js";
import { dueResales, getResale, openResales, updateResale, type Resale, type Side } from "./resales.js";

export interface ChargeRefund {
  id: string;
  amount: number;
  status: string | null;
  failureReason?: string | null;
  mark?: ResaleMark;
}

export interface WorkerDeps {
  /** The buyer's order is being fulfilled right now: its rows are not ours to end. */
  isBeingFulfilled(sessionId: string): boolean;
  /** The ticket move made for this resale, called off or not. Throws when moves cannot be read. */
  moveOf(r: Resale): TicketMove | null;
  /** Every move that brought a ticket to this sale. Throws when moves cannot be read. */
  movesOfSale(sessionId: string): TicketMove[];
  /** Whether the seller's sale record says this ticket went to the buyer's sale. */
  soldOn(r: Resale): boolean;
  /** The buyer's new code lets nobody in. False when that did not reach disk. */
  takeBack(r: Resale): boolean;
  /** The ticket's admissions at the door. Throws when they cannot be read. */
  checkins(r: Resale): CheckinRecord[];
  /** The payment's charge, null when it has none. Every Stripe read throws on a transport failure. */
  charge(paymentIntentId: string, account: string): Promise<{ id: string; amount: number; disputed: boolean } | null>;
  /** Every refund on the charge, all pages. */
  refunds(chargeId: string, account: string): Promise<ChargeRefund[]>;
  /** Every dispute on the charge, all pages. */
  disputes(chargeId: string, account: string): Promise<Array<{ status: string; amount?: number }>>;
  /** `kind` decides our fee: kept on a seller's refund, returned on a buyer's. Rejects with the Stripe error. */
  refund(p: { kind: ResaleRefund; resaleId: string; paymentIntentId: string; amount: number }, account: string, idempotencyKey: string): Promise<{ id: string; status: string | null }>;
  /** Our own records of that sale, from Stripe's state now. Best effort. */
  refunded(p: { sessionId: string; paymentIntentId: string; account: string }): Promise<void>;
  now(): number;
}

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
/** Refunds Stripe would not create before an operator is asked: about 20 hours at the pace below. */
export const MAX_ATTEMPTS = 24;
/** Refunds of one resale that failed after Stripe took them, before an operator is asked. */
export const MAX_FAILED = 2;
/** A card refund can still come back after it succeeded; a closed account shows within weeks. */
export const WATCH_MS = 60 * DAY;

const IN_FLIGHT = new Set(["pending", "succeeded", "requires_action"]);
/** Nothing changes these by asking again. */
const CARD_GONE = new Set(["lost_or_stolen_card", "expired_or_canceled_card", "declined"]);
const OPEN_CHARGEBACK = new Set([...CHARGEBACK_STATUSES].filter((s) => s !== "lost"));

const KIND: Record<Side, ResaleRefund> = { seller: "seller", buyer: "unwind" };
const OWED: Record<Side, "owed" | "buyer-owed"> = { seller: "owed", buyer: "buyer-owed" };
const PAID: Record<Side, "paid" | "unwound"> = { seller: "paid", buyer: "unwound" };

const message = (err: unknown) => (err instanceof Error ? err.message : String(err)).slice(0, 300);
const sum = (rs: Array<{ amount: number }>) => rs.reduce((a, r) => a + r.amount, 0);

/** Who has the ticket? */
function stepTicket(r: Resale, deps: WorkerDeps): Resale {
  const move = deps.moveOf(r);
  if (r.state === "claimed") {
    if (move) return updateResale(r.id, { state: "moving", moveId: move.id }, deps.now());
    // Never moved or minted from here: whether the rest of the order was is not known.
    return deps.isBeingFulfilled(r.buyer.sessionId) ? r : updateResale(r.id, { state: "buyer-owed" }, deps.now());
  }
  if (!move) return note(r, "the ticket move is not on record", deps);
  if (move.state === "aborted") return updateResale(r.id, { state: "buyer-owed" }, deps.now());
  if (move.state === "moving" || !deps.soldOn(r)) return r;
  // Whose code was let in says who it was. A record that does not say: the new code is sent only
  // after the move is seen to land, so anyone let in before that was the seller. An admission whose
  // time cannot be read counts as before: the seller is not paid on it.
  const theirs = [move.fromOwner, ...replacedCodes(deps.movesOfSale(r.seller.sessionId), r.slot)];
  const landed = Date.parse(move.movedAt ?? move.updatedAt);
  if (deps.checkins(r).some((c) => (c.owner ? theirs.includes(c.owner) : !(Date.parse(c.at) > landed)))) {
    // First: the money goes back on a ticket that no longer works, never on one that does.
    if (!deps.takeBack(r)) return note(r, "the buyer's ticket could not be taken back", deps);
    console.warn(`[resale] ${r.id}: the seller was let in before the ticket moved - the buyer is refunded, not the seller`);
    return updateResale(r.id, { state: "buyer-owed" }, deps.now());
  }
  return updateResale(r.id, { state: "owed" }, deps.now());
}

/** Something to keep looking at, without a new write each pass for the same reason. */
function note(r: Resale, lastError: string, deps: WorkerDeps, waitMs = 0): Resale {
  const nextAt = waitMs > 0 ? new Date(deps.now() + waitMs).toISOString() : undefined;
  if (r.lastError === lastError && !nextAt && !r.nextAt) return r;
  return updateResale(r.id, { lastError, nextAt }, deps.now());
}

/** Pay a side back, or see how its refund is getting on. */
async function stepMoney(r: Resale, side: Side, deps: WorkerDeps): Promise<Resale> {
  const at = (ms: number) => new Date(deps.now() + ms).toISOString();
  const manual = (why: string) => {
    console.error(`[resale] ${r.id}: the ${side} is owed a refund that needs an operator: ${why}`);
    return updateResale(r.id, { state: "manual", owes: side, lastError: why }, deps.now());
  };
  const early = Date.parse(r.refundNotBefore) - deps.now();
  if (r.state === "owed" && early > 0) return updateResale(r.id, { nextAt: r.refundNotBefore }, deps.now());

  const { paymentIntentId, account } = r[side];
  let charge: Awaited<ReturnType<WorkerDeps["charge"]>>;
  let refunds: ChargeRefund[];
  let disputes: Array<{ status: string; amount?: number }>;
  try {
    charge = await deps.charge(paymentIntentId, account);
    if (!charge) return manual("the payment has no charge");
    refunds = await deps.refunds(charge.id, account);
    disputes = charge.disputed ? await deps.disputes(charge.id, account) : [];
  } catch (err) {
    // A read that failed decides nothing. Not `lastError` from Stripe's side, and not an attempt.
    return note(r, `Stripe could not be read: ${message(err)}`, deps, 5 * MIN);
  }

  const standing = (f: ChargeRefund) => !!f.status && IN_FLIGHT.has(f.status);
  const mine = refunds.filter((f) => f.id === r.refund?.id || (f.mark?.kind === KIND[side] && f.mark.resaleId === r.id));
  // Another refund with this mark could be a copy, or ours from before a key change. Either way
  // a second refund would be a guess. One that failed holds no money and decides nothing.
  if (mine.some((f) => standing(f) && !f.mark?.verified && f.id !== r.refund?.id)) return manual("a refund names this resale but its mark does not verify");
  const live = mine.find(standing);
  if (live) {
    const settled = live.status === "succeeded";
    const since = r.refund?.id === live.id ? r.refund.at : at(0);
    const watch = settled && deps.now() - Date.parse(since) >= WATCH_MS ? undefined : at(settled ? DAY : 60 * MIN);
    return updateResale(r.id, { state: PAID[side], refund: { id: live.id, to: side, amount: live.amount, status: live.status!, at: since }, nextAt: watch, lastError: undefined }, deps.now());
  }
  if (r.refund && r.state === PAID[side] && !mine.length) return manual(`refund ${r.refund.id} is not on the charge`);

  // Nothing of ours stands. A watched refund that failed owes them again.
  if (r.state === PAID[side]) r = updateResale(r.id, { state: OWED[side] }, deps.now());
  if (disputes.some((d) => OPEN_CHARGEBACK.has(d.status))) {
    return updateResale(r.id, { waiting: "dispute", waitingSeen: at(0), nextAt: at(60 * MIN), lastError: undefined }, deps.now());
  }

  const lost = disputes.filter((d) => d.status === "lost").reduce((a, d) => a + (d.amount ?? charge.amount), 0);
  const left = charge.amount - sum(refunds.filter(standing)) - lost;
  const due = side === "seller" ? r.refundMinor : r.unwindMinor;
  // Short because of a refund that has not gone through: if it fails, they are owed the rest.
  if (left < due && refunds.some((f) => standing(f) && f.status !== "succeeded")) {
    return updateResale(r.id, { waiting: undefined, lastError: "another refund on this payment has not gone through yet", nextAt: at(60 * MIN) }, deps.now());
  }
  // Short, or nothing at all, only when the payer has the rest back already.
  const amount = Math.min(due, left);
  if (amount <= 0) return updateResale(r.id, { state: PAID[side], refund: undefined }, deps.now());

  const gone = mine.find((f) => CARD_GONE.has(f.failureReason ?? ""));
  if (gone) return manual(`the refund came back: ${gone.failureReason}`);
  if (mine.length >= MAX_FAILED) return manual(`${mine.length} refunds failed: ${mine.map((f) => f.failureReason ?? f.status).join(", ")}`);

  let made: { id: string; status: string | null };
  try {
    made = await deps.refund({ kind: KIND[side], resaleId: r.id, paymentIntentId, amount }, account, `woco-resale-${KIND[side]}-${r.id}-${amount}-${mine.length}`);
  } catch (err) {
    // Refused, or never answered. The next pass looks for it before it asks again.
    const attempts = r.attempts + 1;
    if (attempts >= MAX_ATTEMPTS) return manual(message(err));
    return updateResale(r.id, { attempts, waiting: undefined, lastError: message(err), nextAt: at(Math.min(60, 2 ** (attempts - 1)) * MIN) }, deps.now());
  }
  // Taken, whatever its status: the next look says how it went, a failed one included.
  const done = updateResale(r.id, {
    state: PAID[side],
    refund: { id: made.id, to: side, amount, status: made.status ?? "pending", at: at(0) },
    nextAt: at(made.status === "succeeded" ? DAY : MIN),
  }, deps.now());
  await deps.refunded(r[side]).catch((err) => console.warn(`[resale] ${r.id}: the sale is brought up to date by the webhook instead:`, errorClass(err)));
  return done;
}

const running = new Set<string>();

/** Take a row as far as it goes now. Never throws: what failed is noted, and tried again. */
export async function stepResale(id: string, deps: WorkerDeps): Promise<Resale | null> {
  let r = getResale(id);
  if (!r || running.has(id)) return r;
  running.add(id);
  try {
    for (let from: string | undefined; (r.state === "claimed" || r.state === "moving") && r.state !== from; ) {
      from = r.state;
      r = stepTicket(r, deps);
    }
    if (r.state === "owed" || r.state === "paid") return await stepMoney(r, "seller", deps);
    if (r.state === "buyer-owed" || r.state === "unwound") return await stepMoney(r, "buyer", deps);
    return r;
  } catch (err) {
    try {
      const now = getResale(id);
      return now && note(now, message(err), deps);
    } catch {
      // the disk is what failed: persistHealth alarms
      return getResale(id);
    }
  } finally {
    running.delete(id);
  }
}

/**
 * An operator takes over a refund we keep failing to make (their Stripe account was disconnected,
 * say). Only one that alarms, and never while a pass may be asking Stripe for it.
 */
export function handOver(id: string, by: string, now = Date.now()): "ok" | "none" | "running" | "not-persisted" {
  const r = openResales(now).find((x) => x.id === id);
  if (!r?.needsOperator || (r.state !== "owed" && r.state !== "buyer-owed")) return "none";
  if (running.has(id)) return "running";
  try {
    updateResale(id, { state: "manual", owes: r.state === "owed" ? "seller" : "buyer", lastError: `taken over by ${by}: ${r.lastError ?? "no error on record"}`.slice(0, 400) }, now);
    return "ok";
  } catch {
    return "not-persisted";
  }
}

/** The worker's pass: every row that is due, one after another. */
export async function runResales(deps: WorkerDeps): Promise<void> {
  for (const r of dueResales(deps.now())) await stepResale(r.id, deps);
}
