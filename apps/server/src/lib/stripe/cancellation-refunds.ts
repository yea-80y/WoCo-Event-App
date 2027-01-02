/**
 * Refund every sale of a cancelled event (#644).
 *
 * A pass walks every cancelled event (event-cancellations.json), re-reads which
 * sales it has — every pass, so a sale paid in the window before its checkout
 * expired is still caught — and moves each one toward "refunded" from Stripe's
 * CURRENT state, never from what the last pass recorded:
 *
 *   open chargeback            -> `disputed` (Stripe refuses a refund while it
 *                                 runs; re-checked every pass, never abandoned)
 *   lost chargeback            -> `done` (the bank already returned the money)
 *   owed      = charged - what the tickets this buyer sold on cost, fee included
 *   remaining = owed - (pending + succeeded + requires_action refunds, a resale's left out)
 *   remaining <= 0             -> done / pending-funds / requires-action / pending
 *   remaining  > 0             -> create a refund for EXACTLY `remaining`
 *
 * The amount is always explicit: what Stripe does with an omitted amount on a
 * partly refunded charge is not documented in what we have. The idempotency
 * key carries the amount and the number of refunds that already failed, so a
 * replay within 24 h returns the same refund, a changed remainder is a new
 * request, and a refund that FAILED is re-created rather than replayed.
 *
 * A ticket sold on is no longer this buyer's: they had its price back at the resale, and
 * whoever holds it now is refunded on their own sale. Without this the seller would be sent
 * its booking fee too, with an email saying a refund is coming.
 *
 * The buyer gets the whole charge back (owner decision 2026-09-26, #644). Our
 * application fee follows the cancellation's `feeReturned`, captured once.
 * `reason` is always `requested_by_customer`: `fraudulent` would add the
 * buyer's card and email to Radar block lists.
 *
 * After a refund lands the sale's tickets are voided straight away through the
 * refund reconciler (sale-refunds.ts), so the door does not depend on the
 * `charge.refunded` webhook for a cancellation.
 */

import {
  addRefundRow,
  getCancellation,
  isRowDue,
  listCancellations,
  updateRefundRow,
  type CancelRefundRow,
  type CancelRefundStatus,
} from "../event/cancellations.js";
import { CHARGEBACK_STATUSES } from "./dispute-status.js";
import { notifyRow, type CancellationNoticeDeps } from "./cancellation-notice.js";
import { ticketsShare } from "./order-counts.js";
import type { ResaleRefund } from "../resale/refund-mark.js";

export interface CancellationCharge {
  id: string;
  amount: number;
  currency: string;
  disputed: boolean;
}

export interface CancellationRefundDeps {
  /** Every sale this server knows for the event (sale record ∪ payout ledger). */
  saleSessionsFor(eventId: string): Array<{ sessionId: string; paymentIntentId: string; account: string }>;
  /** How many of the sale's tickets other buyers have now, and this one still has. Undefined = no sale record to say. */
  soldOn(sessionId: string): { quantity: number; released: number; live: number } | undefined;
  /** A ticket of this sale is changing hands, or its resale refund is about to be made: what is owed is not settled. */
  resaleHoldsRefund(sessionId: string, eventId: string): boolean;
  /** The payment intent's latest charge on `account`; null when it has none. Throws on transport. */
  latestCharge(paymentIntentId: string, account: string): Promise<CancellationCharge | null>;
  /** Every refund on the charge, all pages. Throws on transport. */
  refundsForCharge(
    chargeId: string,
    account: string,
  ): Promise<RefundView[]>;
  /** Every dispute on the charge, all pages. Throws on transport. */
  disputesForCharge(chargeId: string, account: string): Promise<Array<{ status: string; amount?: number }>>;
  /** Rejects with the Stripe error (its `code` is read). */
  createRefund(
    params: { paymentIntentId: string; amount: number; feeReturned: boolean; eventId: string; sessionId: string },
    account: string,
    idempotencyKey: string,
  ): Promise<{ id: string; status: string | null; pendingReason?: string | null }>;
  /** Void the sale's tickets from Stripe's current state. Best effort: never relied on. */
  reconcile(paymentIntentId: string, account: string): Promise<void>;
  /** WoCo's own cancellation email to each buyer (#798). Absent = none sent. */
  notice?: CancellationNoticeDeps;
}

/** Create errors on one sale before it is abandoned (and alarmed). */
export const MAX_ATTEMPTS = 24;
/** Refunds created for one sale before a failing one is abandoned (and alarmed). */
export const MAX_CREATES = 3;

const WAITS_FOR_RESALE = "waiting for a ticket of this sale that is being resold";

const IN_FLIGHT = new Set(["pending", "succeeded", "requires_action"]);
const GONE = new Set(["failed", "canceled"]);
// Inquiries (warning_*) are NOT parked: Stripe accepts a refund during one, and
// the refund is usually what closes it.
const OPEN_CHARGEBACK = new Set([...CHARGEBACK_STATUSES].filter((s) => s !== "lost"));

export function cancellationIdempotencyKey(sessionId: string, amount: number, failedBefore: number): string {
  return `woco-cancel-${sessionId}-${amount}-${failedBefore}`;
}

type RefundView = { amount: number; status: string | null; pendingReason?: string | null; resale?: ResaleRefund };

/** What a sale's refunds say, when nothing is left to create. */
function settledStatus(refunds: RefundView[]): CancelRefundStatus {
  if (refunds.some((r) => r.status === "pending" && r.pendingReason === "insufficient_funds")) return "pending-funds";
  if (refunds.some((r) => r.status === "requires_action")) return "requires-action";
  if (refunds.some((r) => r.status === "pending")) return "pending";
  return "done";
}

function createdStatus(r: { status: string | null; pendingReason?: string | null }): CancelRefundStatus {
  if (r.status === "succeeded") return "done";
  if (r.status === "requires_action") return "requires-action";
  if (r.status === "pending") return r.pendingReason === "insufficient_funds" ? "pending-funds" : "pending";
  return "failed";
}

function errCode(err: unknown): string | undefined {
  const e = err as { code?: unknown; raw?: { code?: unknown } } | null;
  const code = e?.code ?? e?.raw?.code;
  return typeof code === "string" ? code : undefined;
}

function errMessage(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).slice(0, 300);
}

async function processRow(
  eventId: string,
  feeReturned: boolean,
  row: CancelRefundRow,
  deps: CancellationRefundDeps,
  now: Date,
): Promise<CancelRefundStatus> {
  const set = (patch: Parameters<typeof updateRefundRow>[2]) => updateRefundRow(eventId, row.sessionId, patch, now);
  if (deps.resaleHoldsRefund(row.sessionId, eventId)) {
    // Its own alarm covers one that never settles (resale/resales.ts).
    if (row.status !== "done" && row.lastError !== WAITS_FOR_RESALE) set({ lastError: WAITS_FOR_RESALE });
    return row.status;
  }
  const voidNow = () => deps.reconcile(row.paymentIntentId, row.account).catch((err) => {
    console.warn(`[cancel-refunds] void of ${row.sessionId} deferred to the webhook:`, errMessage(err));
  });

  let charge: CancellationCharge | null;
  let refunds: RefundView[];
  /** What LOST chargebacks already returned through the bank (all of it when no amount is known). */
  let lostAmount = 0;
  /** What the tickets still this buyer's cost. */
  const stillTheirs = (sold: ReturnType<typeof deps.soldOn>, amount: number) => amount - ticketsShare(amount, sold?.quantity ?? 0, sold?.released ?? 0);
  try {
    charge = await deps.latestCharge(row.paymentIntentId, row.account);
    if (!charge) {
      set({ status: "failed", attempts: row.attempts + 1, lastError: "payment intent has no charge" });
      return "failed";
    }
    if (charge.disputed) {
      const disputes = await deps.disputesForCharge(charge.id, row.account);
      if (disputes.some((d) => OPEN_CHARGEBACK.has(d.status))) {
        set({ status: "disputed", charged: stillTheirs(deps.soldOn(row.sessionId), charge.amount), currency: charge.currency, lastError: undefined });
        return "disputed";
      }
      for (const d of disputes) if (d.status === "lost") lostAmount += d.amount ?? charge.amount;
    }
    refunds = await deps.refundsForCharge(charge.id, row.account);
  } catch (err) {
    // A read that failed decides nothing and is not an attempt at the money.
    set({ lastError: errMessage(err) });
    return row.status;
  }

  // Read after Stripe: a ticket sold on meanwhile is then in our record by the time its refund shows.
  const soldOn = deps.soldOn(row.sessionId);
  const owed = stillTheirs(soldOn, charge.amount);
  const going = refunds.filter((r) => r.status && IN_FLIGHT.has(r.status));
  const total = (rs: RefundView[]) => rs.reduce((a, r) => a + r.amount, 0);
  const forResale = going.filter((r) => r.resale === "seller");
  if (forResale.length > (soldOn?.released ?? 0)) {
    // Stripe shows a ticket sold on that our record does not (lost, or unreadable): what is
    // left to refund is not known, and a guess pays for a ticket this buyer sold.
    const attempts = row.attempts + 1;
    const status: CancelRefundStatus = attempts >= MAX_ATTEMPTS ? "abandoned" : "failed";
    set({ status, attempts, lastError: "a ticket of this sale was resold and the sale record does not show it" });
    return status;
  }
  const theirs = refunds.filter((r) => r.resale !== "seller");
  const inFlight = total(going) - total(forResale);
  const failedBefore = theirs.filter((r) => r.status && GONE.has(r.status)).length;
  // A chargeback on PART of an order returned only its amount: the rest is
  // still the buyer's to get back.
  // Never more than is left on the charge, which Stripe would refuse.
  const remaining = Math.min(owed, charge.amount - total(forResale)) - inFlight - lostAmount;
  const wasDone = row.status === "done";

  if (remaining <= 0) {
    const status = settledStatus(theirs);
    // Sold every ticket they got, and the unfilled part went back at the purchase: this
    // cancellation owes them nothing, and no email may say it does.
    const nothing = !!soldOn && soldOn.released > 0 && soldOn.live === 0 && row.created === 0;
    set({ status, charged: nothing ? 0 : owed, refunded: nothing ? 0 : Math.min(owed, inFlight + lostAmount), currency: charge.currency, lastError: undefined });
    // Voided on arrival at done, not again on each daily re-read of a done row.
    if (status === "done" && !wasDone) await voidNow();
    return status;
  }

  if (row.created >= MAX_CREATES) {
    set({ status: "abandoned", charged: owed, refunded: inFlight, currency: charge.currency, lastError: `${row.created} refunds created and ${remaining} still not refunded` });
    return "abandoned";
  }

  try {
    const refund = await deps.createRefund(
      { paymentIntentId: row.paymentIntentId, amount: remaining, feeReturned, eventId, sessionId: row.sessionId },
      row.account,
      cancellationIdempotencyKey(row.sessionId, remaining, failedBefore),
    );
    const status = createdStatus(refund);
    set({
      status,
      created: row.created + 1,
      refundId: refund.id,
      charged: owed,
      refunded: inFlight + remaining,
      currency: charge.currency,
      lastError: undefined,
    });
    if (status === "done") await voidNow();
    return status;
  } catch (err) {
    const code = errCode(err);
    if (code === "charge_already_refunded") {
      // Refunded some other way (the organiser's Dashboard) since the read: the
      // next pass re-reads and settles it. Not an attempt.
      set({ status: "pending", lastError: code });
      return "pending";
    }
    if (code === "charge_disputed" || code === "refund_disputed_payment") {
      // A dispute opened between the read and the create: the next read sees it
      // and parks the row without an attempt. If the read shows NO open dispute
      // and Stripe still refuses, this is stuck — the attempts it costs lead to
      // `abandoned` and the alarm rather than a silent loop.
      const attempts = row.attempts + 1;
      const status: CancelRefundStatus = attempts >= MAX_ATTEMPTS ? "abandoned" : "disputed";
      set({ status, attempts, charged: owed, currency: charge.currency, lastError: code });
      return status;
    }
    const attempts = row.attempts + 1;
    const status: CancelRefundStatus = attempts >= MAX_ATTEMPTS ? "abandoned" : "failed";
    set({ status, attempts, lastError: code ? `${code}: ${errMessage(err)}` : errMessage(err) });
    console.error(`[cancel-refunds] refund of ${row.sessionId} (${eventId}) failed — ${status}:`, errMessage(err));
    return status;
  }
}

export interface CancellationPassOutcome {
  events: number;
  processed: number;
  byStatus: Partial<Record<CancelRefundStatus, number>>;
}

/** One pass over every cancelled event. Exported for tests and the ops route. */
export async function runCancellationPass(
  deps: CancellationRefundDeps,
  now: Date = new Date(),
): Promise<CancellationPassOutcome> {
  const outcome: CancellationPassOutcome = { events: 0, processed: 0, byStatus: {} };
  for (const cancellation of listCancellations()) {
    outcome.events++;
    for (const sale of deps.saleSessionsFor(cancellation.eventId)) addRefundRow(cancellation.eventId, sale, now);
    for (const row of Object.values(cancellation.refunds)) {
      if (!isRowDue(row, now)) continue;
      const status = await processRow(cancellation.eventId, cancellation.feeReturned, row, deps, now);
      outcome.processed++;
      outcome.byStatus[status] = (outcome.byStatus[status] ?? 0) + 1;
    }
    // Every row, not only the due ones: an `abandoned` row is never processed
    // again, and its buyer is still owed word of it (#798).
    if (deps.notice) {
      const fresh = getCancellation(cancellation.eventId);
      for (const row of Object.values(fresh?.refunds ?? {})) {
        try {
          await notifyRow(cancellation.eventId, fresh?.title, row, deps.notice);
        } catch (err) {
          console.error(`[cancel-refunds] notice for ${row.sessionId} (${cancellation.eventId}) failed:`, errMessage(err));
        }
      }
    }
  }
  return outcome;
}

// ---------------------------------------------------------------------------
// Job
// ---------------------------------------------------------------------------

/** Pending refunds and new late sales are picked up at this cadence. */
export const PASS_INTERVAL_MS = 10 * 60 * 1000;
const FIRST_RUN_DELAY_MS = 60 * 1000;

let running: Promise<CancellationPassOutcome> | null = null;
let again = false;
let timer: ReturnType<typeof setInterval> | null = null;
const health = { startedAt: new Date().toISOString(), lastRunAt: null as string | null, lastError: null as string | null };

/**
 * Run a pass now. Passes never overlap: a call while one runs asks for one more
 * pass after it, so a cancellation made mid-pass is not left for the timer.
 */
export function kickCancellationRefunds(deps: CancellationRefundDeps): Promise<CancellationPassOutcome> {
  if (running) {
    again = true;
    return running;
  }
  running = (async () => {
    try {
      let result: CancellationPassOutcome;
      do {
        again = false;
        result = await runCancellationPass(deps);
      } while (again);
      health.lastRunAt = new Date().toISOString();
      health.lastError = null;
      return result;
    } catch (err) {
      health.lastError = errMessage(err);
      console.error("[cancel-refunds] pass threw:", err);
      throw err;
    } finally {
      running = null;
    }
  })();
  return running;
}

export function startCancellationRefundJob(deps: CancellationRefundDeps): void {
  if (timer) return;
  const tick = () => {
    void kickCancellationRefunds(deps).catch(() => undefined);
  };
  setTimeout(tick, FIRST_RUN_DELAY_MS).unref?.();
  timer = setInterval(tick, PASS_INTERVAL_MS);
  timer.unref?.();
}

/** `stale` = the job is running but has not completed a pass for 2.5 intervals. */
export function cancellationJobHealth(): { running: boolean; lastRunAt: string | null; stale: boolean; lastError: string | null } {
  const since = health.lastRunAt ?? health.startedAt;
  const stale = timer !== null && Date.now() - new Date(since).getTime() > PASS_INTERVAL_MS * 2.5;
  return { running: timer !== null, lastRunAt: health.lastRunAt, stale, lastError: health.lastError };
}

/** Tests only. */
export function _resetCancellationJobForTest(): void {
  running = null;
  again = false;
}
