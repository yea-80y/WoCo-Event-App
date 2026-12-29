/**
 * Paid sales whose fulfilment never reached an end: the buyer may have no ticket and no refund.
 *
 * The webhook answers Stripe before the mint, so a process that stops half way leaves nobody
 * to finish. Each ticket sale is marked `fulfilling` when it is recorded and unmarked at a real
 * end. A mark nobody is working on alarms, and holds that sale's payout. A death before the
 * payout row is written is also caught by unledgered-sales.ts.
 *
 * Nothing is finished automatically: a blind second mint could issue twice, and a blind refund
 * could pay back a buyer whose tickets exist. The operator reads what the chain says
 * (`mintVerdict`), then sends new codes (`redeliver`) or refunds in Stripe. A full refund
 * or a chargeback ends the alarm by itself, through the sale's void.
 */

import type { FulfilmentOutcome } from "./fulfilment.js";
import { isTicketLedger } from "@woco/shared/ticket/ledger-traits";
import { isSaleVoid, liveSlots, type TicketSale } from "./ticket-sales.js";
import type { OrderOnRecord, PaidOrder } from "./paid-orders.js";
import type { ReplaceResult, Refusal } from "../ticket-move/replace.js";

/** Above the ten minutes a slow mint may take (mint-resolve.ts), so a healthy one never alarms. */
export const RUNNING_ALARM_MS = 20 * 60_000;

/** Whether this outcome leaves the buyer with tickets, a refund, or a row that already alarms for one. */
export function isAnEnd(o: FulfilmentOutcome, refundRecorded: boolean): boolean {
  // A resold ticket has its own record, and its own alarm.
  if (o.issued + (o.resold ?? 0) >= o.quantity) return true;
  switch (o.refund.kind) {
    case "created":
    case "queued-cancellation":
      return true;
    case "failed":
      return refundRecorded;
    // Still marked: a void sale never alarms, and if that refund fails later the void is lifted and it does.
    case "refunded-elsewhere":
    case "left-open":
    default:
      return false;
  }
}

export const isUnfinished = (sale: TicketSale): boolean => sale.fulfilling === true && !isSaleVoid(sale);

/** Counts and age only: the health endpoint is public. */
export function unfinishedSalesHealth(
  marked: TicketSale[],
  beingFulfilled: (sessionId: string) => boolean,
  now = Date.now(),
): { ok: boolean; unfinished: number; oldestMinutes: number } {
  const stuck = marked.filter((s) => {
    if (!isUnfinished(s)) return false;
    return !beingFulfilled(s.sessionId) || now - Date.parse(s.recordedAt) >= RUNNING_ALARM_MS;
  });
  const oldest = Math.max(0, ...stuck.map((s) => now - Date.parse(s.recordedAt)));
  return { ok: stuck.length === 0, unfinished: stuck.length, oldestMinutes: Math.floor(oldest / 60_000) };
}

export type MintVerdict =
  /** The sale has its slots on record. */
  | { kind: "recorded"; slots: number[] }
  /** Every ticket of the order came from a resale: each has its own record and alarm (lib/resale). */
  | { kind: "nothing-to-mint" }
  /** Minted on chain, but the process stopped before the sale recorded it. */
  | { kind: "minted"; slots: number[]; order: PaidOrder }
  /** At a finalised block: it can never mint. */
  | { kind: "not-minted"; why?: string }
  /** Nothing was ever signed for it: what is not on record is not sent (paid-orders.ts). */
  | { kind: "none-sent" }
  | { kind: "unknown"; why: string };

export type ReadMint = (order: PaidOrder) => Promise<{ kind: "minted"; slots: number[] } | { kind: "not-minted"; why?: string } | { kind: "unknown"; why: string }>;

/** Which of an order's tickets came from a resale, and so were never to be minted. */
export type ResoldPart = {
  slot: number;
  state: string;
  /** What this ticket cost the buyer, in minor units: refunded on its own record if it never comes. */
  unwindMinor: number;
};
const kept = (resold: readonly ResoldPart[]) => resold.filter((r) => r.state !== "dropped");

/** What to send back when nothing was minted. A resold ticket may be in the buyer's hands: refunding it all would void that one too. */
function refundWhat(sale: TicketSale, resold: readonly ResoldPart[]): string {
  const theirs = kept(resold);
  if (theirs.length === 0) return "refund it in Stripe";
  const due = sale.amountTotal - theirs.reduce((n, r) => n + r.unwindMinor, 0);
  return `refund only ${due} (minor units) of ${sale.amountTotal} in Stripe, then resolve it: ${theirs.length} of its ${sale.quantity} tickets were resold ones, which are delivered or refunded on their own records`;
}

/** The part of the sale that was to be minted, alone: a resold ticket on the record says nothing about it. */
export async function mintVerdict(sale: TicketSale, record: OrderOnRecord, readMint: ReadMint, resold: readonly ResoldPart[] = []): Promise<MintVerdict> {
  const moved = new Set(kept(resold).map((r) => r.slot));
  if (moved.size > 0 && moved.size >= sale.quantity) return { kind: "nothing-to-mint" };
  if (sale.slots.some((s) => !moved.has(s))) return { kind: "recorded", slots: liveSlots(sale).filter((s) => !moved.has(s)) };
  if (record.kind === "unreadable") return { kind: "unknown", why: "the record of what was signed for it cannot be read" };
  if (record.kind === "none") return sale.mintSent ? { kind: "unknown", why: "it was made before mints were kept on record: look for its transaction by hand" } : { kind: "none-sent" };
  const { order } = record;
  if (!isTicketLedger(order.mint.contract.version)) return { kind: "unknown", why: "its contract is older than the ledger" };
  if (order.mint.attempts.length === 0) return { kind: "none-sent" };
  const r = await readMint(order).catch(() => ({ kind: "unknown" as const, why: "the chain could not be read" }));
  return r.kind === "minted" ? { ...r, order } : r;
}

export interface RedeliverDeps {
  getSale(sessionId: string): TicketSale | undefined;
  beingFulfilled(sessionId: string): boolean;
  paidOrder(sessionId: string): OrderOnRecord;
  readMint: ReadMint;
  /** The tickets this order took from resale listings. Throws when unread. */
  resold(sessionId: string): ResoldPart[];
  /** Minor units Stripe has refunded or is refunding on this sale's payment, our own for a resold ticket that never came left out. Throws when unread. */
  refundedNow(sale: TicketSale): Promise<number>;
  buyerEmail(sale: TicketSale): Promise<string | null>;
  recordSlots(sale: TicketSale, slots: number[], order: PaidOrder): boolean;
  replaceOrder(sale: TicketSale, to: string, by: string, only?: readonly number[]): Promise<{ ok: true; data: ReplaceResult } | Refusal>;
  finished(sessionId: string): boolean;
}

/** `sentTo` stays out: an operator's answer and its log carry no address. */
export type Redelivery = { ok: true; data: Omit<ReplaceResult, "sentTo"> & { finished: boolean } } | Refusal;

const no = (status: Refusal["status"], code: string, error: string): Refusal => ({ ok: false, status, code, error });

/** Sales being redelivered now: a second press would kill the codes the first one is sending. */
const redelivering = new Set<string>();

/** New codes for every ticket of an unfinished sale, to the address the buyer paid with. The first codes died unsent. */
export async function redeliver(sessionId: string, by: string, deps: RedeliverDeps): Promise<Redelivery> {
  if (redelivering.has(sessionId)) return no(409, "IN_PROGRESS", "New codes for this sale are being made now");
  redelivering.add(sessionId);
  try {
    return await redeliverOnce(sessionId, by, deps);
  } finally {
    redelivering.delete(sessionId);
  }
}

async function redeliverOnce(sessionId: string, by: string, deps: RedeliverDeps): Promise<Redelivery> {
  const sale = deps.getSale(sessionId);
  if (!sale || !isUnfinished(sale)) return no(404, "NOT_UNFINISHED", "No unfinished sale for that session");
  if (deps.beingFulfilled(sessionId)) return no(409, "STILL_RUNNING", "This sale is still being fulfilled");
  // Stopped between the email and the end: new codes would kill the ones the buyer holds.
  if (sale.emailed) return no(409, "ALREADY_SENT", "These tickets were emailed to the buyer: check the rest of the order, then resolve it");
  // Fulfilment had decided to refund: whether that landed is for Stripe to say, not for a second ticket.
  if (sale.autoRefunded) return no(409, "REFUND_BEGUN", "A refund was begun for this sale: check it in Stripe");
  let refunded: number;
  try {
    refunded = await deps.refundedNow(sale);
  } catch {
    return no(503, "STRIPE_UNREAD", "Whether this sale was refunded could not be read");
  }
  if (refunded > 0) return no(409, "REFUNDED", "Money has gone back on this sale: check it in Stripe");

  let resold: ResoldPart[];
  try {
    resold = deps.resold(sessionId);
  } catch {
    return no(503, "RESALES_UNREAD", "Which of these tickets were resold ones could not be read");
  }
  const v = await mintVerdict(sale, deps.paidOrder(sessionId), deps.readMint, resold);
  if (v.kind === "nothing-to-mint") return { ok: true, data: { tickets: 0, pending: 0, notSent: 0, notStarted: 0, finished: deps.finished(sessionId) } };
  if (v.kind === "unknown") return no(503, "MINT_UNKNOWN", `Whether this sale minted is not known yet: ${v.why}`);
  if (v.kind === "not-minted") return no(409, "NOTHING_MINTED", `No ticket was made for this sale: ${refundWhat(sale, resold)}${v.why ? ` (${v.why})` : ""}`);
  if (v.kind === "none-sent") return no(409, "NOTHING_MINTED", `Nothing was signed for this sale: ${refundWhat(sale, resold)}`);
  if (v.kind === "minted" && !deps.recordSlots(sale, v.slots, v.order)) return no(503, "NOT_RECORDED", "The minted tickets could not be recorded");

  const to = await deps.buyerEmail(sale).catch(() => null);
  if (!to) return no(503, "NO_ADDRESS", "The buyer's address could not be read from Stripe");
  // A resold ticket is sent by its own move: a second code would kill the one on its way.
  const r = kept(resold).length > 0 ? await deps.replaceOrder(sale, to, by, v.slots) : await deps.replaceOrder(sale, to, by);
  if (!r.ok) return r;
  // A ticket on its way has its own row and alarm from here on (lib/ticket-move).
  const finished = r.data.notStarted === 0 && deps.finished(sessionId);
  const { sentTo: _address, ...counts } = r.data;
  return { ok: true, data: { ...counts, finished } };
}
