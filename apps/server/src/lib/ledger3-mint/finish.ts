/**
 * Paid orders on a ledger whose ticket keys are kept until delivery (`keysRemade`).
 *
 * FINISH. The webhook answers Stripe before the mint, so an order this process stopped in the middle
 * of, or whose mint gave no answer in time, has nobody working on it. Everything needed is on disk: what
 * was signed (`paid-orders.ts`) and the value its keys come from (`keys.ts`). So the chain is read, and the
 * same fulfilment runs again: its tickets are signed with the same keys and sent, or, when they provably
 * never existed, it is refunded. Until one of the two is certain it waits, and the signed mint is
 * handed to the node again: the same bytes can only ever make the same tickets.
 *
 * FORGET. The value goes once it has done its work: the sale is over and its tickets are at a `safe`
 * block (a mint dropped from a block before that lands again with the same bytes, for the same keys), or
 * nothing of it can ever land; for an order with no tickets a day after its record closed, whatever the
 * chain says; and in any case two days after the event. Tickets that reached neither the buyer nor the
 * copies kept for the organiser keep it until then: nothing else can make their codes.
 */

import type { OrderOnRecord, PaidOrder } from "../stripe/paid-orders.js";
import type { TicketSale } from "../stripe/ticket-sales.js";
import type { OpenMintKeys } from "./keys.js";
import { resumable, type Look } from "./look.js";

/** As the door's own copies of tickets (roster-retention.ts). */
export const FORGET_AFTER_END_MS = 2 * 24 * 60 * 60_000;
/** Longer than any reorganisation. */
export const FORGET_AFTER_CLOSED_MS = 24 * 60 * 60_000;

export interface FinishDeps {
  orders(): PaidOrder[];
  order(id: string): OrderOnRecord;
  getSale(id: string): TicketSale | undefined;
  /** Paid, not void, and fulfilment never reached an end. */
  unfinished(sale: TicketSale): boolean;
  beingFulfilled(id: string): boolean;
  takingSales(): boolean;
  /** Throws when the chain could not be read. */
  look(o: PaidOrder): Promise<Look>;
  /** Hands the node the last mint signed, if it may still land. Must not throw. */
  sendAgain(o: PaidOrder, sale: TicketSale): Promise<void>;
  /** Minor units Stripe has given back on it, or is giving back. Throws when it could not be read. */
  refundedNow(sale: TicketSale): Promise<number>;
  /** The whole fulfilment again, from the payment's own session. Throws when it could not start. */
  fulfil(sale: TicketSale, o: PaidOrder): Promise<void>;
  /** Its mark goes. */
  finished(id: string): boolean;

  keys(): OpenMintKeys[];
  /** Its tickets are still wanted, no email of them was accepted, and no copy is held. Throws when that could not be read. */
  undelivered(sale: TicketSale): boolean;
  /** At a `safe` block. Throws when it could not be read. */
  safe(o: PaidOrder, slots: readonly number[]): Promise<boolean>;
  /** The event's end on the chain, null when it has none there. Throws when it could not be read. */
  endMs(e: Pick<OpenMintKeys, "chainId" | "ledger" | "onChainEventId">): Promise<number | null>;
  forget(id: string): boolean;
  now(): number;
}

/** Null: not an order this can finish - it is the operator's, as on every other version. */
export type Finish = null | { kind: "done" } | { kind: "waiting"; why: string };

const finishing = new Set<string>();

export async function finishOrder(id: string, d: FinishDeps): Promise<Finish> {
  const sale = d.getSale(id), record = d.order(id);
  // Its refund was begun: whether Stripe made it is for a person to look at.
  if (!sale || !d.unfinished(sale) || !resumable(record) || sale.autoRefunded) return null;
  if (finishing.has(id) || d.beingFulfilled(id)) return { kind: "waiting", why: "it is being worked on now" };
  // Stopped after the email: the buyer has every ticket.
  if (sale.emailed) return sale.slots.length >= sale.quantity && d.finished(id) ? { kind: "done" } : null;
  if (!d.takingSales()) return { kind: "waiting", why: "the server is stopping" };
  finishing.add(id);
  try {
    const o = record.order;
    const seen = await d.look(o);
    // Money that went back without us hearing of it: no mint and no tickets for it, and no second refund.
    if ((await d.refundedNow(sale)) > 0) return { kind: "waiting", why: "some of its payment was given back in Stripe: a person has to look at it" };
    if (seen.kind === "unknown") {
      await d.sendAgain(o, sale);
      return { kind: "waiting", why: seen.why };
    }
    if (seen.kind === "minted") {
      const { contract, onChainEventId } = o.mint;
      const end = await d.endMs({ chainId: contract.chainId, ledger: contract.address, onChainEventId });
      // A ticket for an event that is over is worth nothing to its buyer: not sent as if all were well.
      if (end !== null && d.now() >= end) return { kind: "waiting", why: "its tickets were never sent and the event is over: a person has to settle it with the buyer" };
    }
    await d.fulfil(sale, o);
    const now = d.getSale(id);
    return now && d.unfinished(now) ? { kind: "waiting", why: "it was run again and did not reach an end: see the log" } : { kind: "done" };
  } catch (err) {
    // Never the message: a chain or Stripe error can carry a key or a request.
    const why = (err as { code?: unknown; name?: unknown } | null)?.code ?? (err as { name?: unknown } | null)?.name ?? "failed";
    console.warn(`[ledger3-mint] ${id}: not finished this time:`, why);
    return { kind: "waiting", why: "it could not be finished this time" };
  } finally {
    finishing.delete(id);
  }
}

async function forgetOne(k: OpenMintKeys, d: FinishDeps): Promise<void> {
  if (finishing.has(k.id) || d.beingFulfilled(k.id)) return;
  // Bought before the event's end, so no younger one can be past it.
  if (d.now() >= k.at + FORGET_AFTER_END_MS) {
    const end = await d.endMs(k).catch(() => null);
    if (end !== null && d.now() >= end + FORGET_AFTER_END_MS) return void d.forget(k.id);
  }
  const sale = d.getSale(k.id);
  if (!sale || d.unfinished(sale)) return;
  const ticketed = sale.slots.length > 0;
  if (ticketed && d.undelivered(sale)) return;
  const record = d.order(k.id);
  if (record.kind === "unreadable") return;
  // No record: nothing was signed, or its own sweep dropped it on proof.
  if (record.kind === "none" || record.order.mint.attempts.length === 0) return void d.forget(k.id);
  const o = record.order;
  if (!ticketed && o.closed && d.now() >= Date.parse(o.closed.at) + FORGET_AFTER_CLOSED_MS) return void d.forget(k.id);
  const over = ticketed ? await d.safe(o, sale.slots) : (await d.look(o)).kind === "not-minted";
  // The reads take a while: it may have been taken up meanwhile.
  if (over && !finishing.has(k.id) && !d.beingFulfilled(k.id)) d.forget(k.id);
}

let passing = false;

/** Passes each order has waited. After an hour of them it is a person's, or the chain is down: looked at every half hour. */
const waited = new Map<string, number>();
export const WAITS_AT_EVERY_PASS = 30;
export const THEN_EVERY = 15;

/** Never throws. One pass at a time, one order at a time. */
export async function finishPass(d: FinishDeps): Promise<void> {
  if (passing) return;
  passing = true;
  try {
    const orders = d.orders();
    for (const id of waited.keys()) if (!orders.some((o) => o.id === id)) waited.delete(id);
    for (const { id } of orders) {
      const n = waited.get(id) ?? 0;
      const r = n >= WAITS_AT_EVERY_PASS && n % THEN_EVERY !== 0 ? "not now" : await finishOrder(id, d).catch((err) => {
        console.error(`[ledger3-mint] ${id}: could not be looked at:`, (err as { code?: unknown } | null)?.code ?? (err as Error | null)?.name);
        return "failed" as const;
      });
      if (typeof r === "string" || r?.kind === "waiting") waited.set(id, n + 1);
      else waited.delete(id);
    }
    for (const k of d.keys()) {
      await forgetOne(k, d).catch((err) => console.warn(`[ledger3-mint] ${k.id}: its keys are kept for now:`, (err as { code?: unknown } | null)?.code ?? "read failed"));
    }
  } catch (err) {
    console.error("[ledger3-mint] this pass stopped:", (err as { code?: unknown } | null)?.code ?? (err as Error | null)?.name);
  } finally {
    passing = false;
  }
}
