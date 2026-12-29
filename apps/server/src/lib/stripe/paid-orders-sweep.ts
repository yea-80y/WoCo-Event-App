/**
 * When a paid order's record may go. Hourly.
 *
 * Deleting is what needs care: with the record gone, "nothing was signed" is all anyone can say. So
 * only on proof at a FINALISED block - nothing of it can ever land, or it landed once and the sale
 * has the slots. A closed order that turns out otherwise (tickets after its refund, two sets for one
 * payment) stays, and alarms until an operator resolves it.
 */

import type { MintProof } from "../chain/mint-proof.js";
import type { MintEnd, PaidOrder } from "./paid-orders.js";
import type { TicketSale } from "./ticket-sales.js";

/** For reading, not for safety: the proof is what makes deleting safe. */
export const KEEP_CLOSED_MS = 24 * 60 * 60_000;
/** Past the longest a healthy order runs (fulfilment.ts). */
const RUN_OVER_MS = 60 * 60_000;

export interface SweepDeps {
  orders(): PaidOrder[];
  getSale(id: string): TicketSale | undefined;
  unfinished(sale: TicketSale): boolean;
  beingFulfilled(id: string): boolean;
  /** Whether the contract is one this proof can read. */
  provable(o: PaidOrder): boolean;
  finalMint(o: PaidOrder): Promise<MintProof>;
  /** Whether all of `slots` were minted for this order, whoever holds them now, at a finalised block. */
  mintedFor(o: PaidOrder, slots: readonly number[]): Promise<boolean>;
  close(id: string, how: MintEnd): boolean;
  drop(id: string): boolean;
  now(): number;
}

/** Order id -> what is wrong with it. Found again by the next sweep after a restart. */
const problems = new Map<string, string>();
export const paidOrderProblems = (): Array<{ sessionId: string; why: string }> => [...problems].map(([sessionId, why]) => ({ sessionId, why }));
export const clearPaidOrderProblem = (id: string): boolean => problems.delete(id);

/** What its record says became of the mint. */
export function endOf(o: PaidOrder): MintEnd {
  if (o.mint.landed) return "minted";
  return o.mint.attempts.every((a) => a.dead) ? "not-minted" : "unresolved";
}

/**
 * One of its tickets has a new key since (a replacement, or a resale), so asking for the first keys no
 * longer finds it. The chain took that change: the ticket was there. An organiser can replace one without
 * this server hearing of it; the ticket still carries the order it was minted for.
 */
async function movedOn(o: PaidOrder, sale: TicketSale | undefined, d: SweepDeps): Promise<boolean> {
  if (!sale) return false;
  const slots = o.mint.landed?.slots ?? sale.slots;
  if (slots.length === 0 || !slots.every((s) => sale.slots.includes(s))) return false;
  return slots.some((s) => sale.reissued?.[String(s)] !== undefined || sale.released?.[String(s)] !== undefined) || (await d.mintedFor(o, slots));
}

function note(id: string, why: string): void {
  if (problems.get(id) !== why) console.error(`[paid-orders] ${id}: ${why}`);
  problems.set(id, why);
}

async function sweepOne(o: PaidOrder, d: SweepDeps): Promise<void> {
  const sale = d.getSale(o.id);
  if (d.beingFulfilled(o.id) || (sale && d.unfinished(sale))) return;
  if (!o.closed) {
    if (d.now() >= Date.parse(o.sendBy) + RUN_OVER_MS) d.close(o.id, endOf(o));
    return;
  }
  if (d.now() < Date.parse(o.closed.at) + KEEP_CLOSED_MS) return;
  if (o.mint.attempts.length > 0 && d.provable(o)) {
    const p = await d.finalMint(o);
    const notWhereMinted = p.kind === "dead" || (p.kind === "unknown" && p.partly === true);
    const moved = notWhereMinted && (await movedOn(o, sale, d));
    if (p.kind === "unknown" && !(moved && p.partly)) return;
    if (o.closed.how !== "operator") {
      if (p.kind === "dead" && o.mint.landed && !moved) return note(o.id, "its tickets were seen on the chain, and a final block does not have them");
      if (p.kind === "minted" && p.twice) return note(o.id, "one payment got two sets of tickets");
      if (p.kind === "minted" && !p.slots.every((s) => sale?.slots.includes(s))) return note(o.id, `minted slots ${p.slots.join(",")}, which its sale does not have: it may have been refunded`);
    }
  }
  if (d.drop(o.id)) problems.delete(o.id);
}

let sweeping = false;

/** Never throws. One at a time: each proof reads every slot of its event. */
export async function sweepPaidOrders(d: SweepDeps): Promise<void> {
  if (sweeping) return;
  sweeping = true;
  try {
    for (const o of d.orders()) {
      await sweepOne(o, d).catch((err) => console.warn(`[paid-orders] ${o.id}: not swept this time:`, (err as { code?: unknown } | null)?.code ?? "read failed"));
    }
  } catch {
    // The store alarms for itself.
  } finally {
    sweeping = false;
  }
}
