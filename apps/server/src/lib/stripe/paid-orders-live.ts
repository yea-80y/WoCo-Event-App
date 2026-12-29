/** Production wiring for the paid-order record, apart from it so its tests import no env or network. */

import { isTicketLedger } from "@woco/shared/ticket/ledger-traits";
import { accountCount, finalMint, type MintJournal } from "../chain/event-contract-ledger.js";
import { checkSponsorAccounts, noteSponsorSent } from "../chain/sponsor-account.js";
import { mintedForOrder } from "../ledger3-mint/look.js";
import { isBeingFulfilled } from "./in-flight.js";
import { closePaidOrder, dropPaidOrder, paidOrder, paidOrdersOnRecord, paidOrdersStoreHealth, recordAttempt, recordDead, recordLanded, testPaidOrderWrite, tryWritingAgain, type PaidOrder } from "./paid-orders.js";
export { paidOrderProblems } from "./paid-orders-sweep.js";
import { clearPaidOrderProblem, endOf, paidOrderProblems, sweepPaidOrders } from "./paid-orders-sweep.js";
import { getSale } from "./ticket-sales.js";
import { isUnfinished } from "./unfinished-sales.js";

export const mintJournal = (id: string): MintJournal => ({
  signed: (tx) => recordAttempt(id, tx),
  dead: (hash, count, at) => void recordDead(id, hash, { count, ...at }),
  landed: (slots, at) => void recordLanded(id, slots, at),
});

/** Something was signed for this order before, or that cannot be known. */
export function orderTaken(id: string): boolean {
  const r = paidOrder(id);
  return r.kind === "unreadable" || (r.kind === "record" && (r.order.mint.attempts.length > 0 || !!r.order.closed));
}

export const mintQuery = ({ mint }: PaidOrder) => ({ txs: mint.attempts, eventId: mint.onChainEventId, contract: mint.contract.address, owners: mint.owners, chainId: mint.contract.chainId });

const sweep = () =>
  void sweepPaidOrders({
    orders: paidOrdersOnRecord,
    getSale,
    unfinished: isUnfinished,
    beingFulfilled: isBeingFulfilled,
    provable: (o) => isTicketLedger(o.mint.contract.version),
    finalMint: (o) => finalMint(mintQuery(o)),
    mintedFor: (o, slots) => mintedForOrder(o, slots, "finalized"),
    close: closePaidOrder,
    drop: dropPaidOrder,
    now: () => Date.now(),
  });

export function startPaidOrders(): void {
  // Makes the folder too, long before an order needs it.
  testPaidOrderWrite();
  // What was sent before a restart can still be what the wallet waits for.
  for (const { mint } of paidOrdersOnRecord()) {
    if (!mint.landed) for (const a of mint.attempts) if (!a.dead) noteSponsorSent(mint.contract.chainId, a.from, a.nonce);
  }
  setInterval(() => void checkSponsorAccounts(accountCount), 30_000).unref();
  setTimeout(sweep, 4 * 60_000).unref();
  setInterval(sweep, 60 * 60_000).unref();
  setInterval(() => tryWritingAgain(), 30_000).unref();
}

export function paidOrdersHealth() {
  const store = paidOrdersStoreHealth();
  const problems = paidOrderProblems().length;
  return { ...store, ok: store.ok && problems === 0, problems };
}

/**
 * The operator has dealt with it. False when there was nothing wrong on record: "operator" silences the
 * sweep, so an order whose mint may still land is closed as what it is, and alarms if it does.
 */
export function resolvePaidOrder(id: string): boolean {
  const r = paidOrder(id);
  if (r.kind !== "record") return false;
  if (!paidOrderProblems().some((p) => p.sessionId === id)) {
    if (!r.order.closed) closePaidOrder(id, endOf(r.order));
    return false;
  }
  if (!closePaidOrder(id, "operator")) return false;
  clearPaidOrderProblem(id);
  return true;
}
