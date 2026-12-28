/**
 * What a checkout may count on from the tickets put up for resale, decided before a card is
 * charged. Two answers: whether the paid order may take them (`resale`, under the session's
 * integrity tag), and whether the order cannot be filled at all.
 *
 * It runs when something is listed, and ALSO when the buyer's hold counted a return that has
 * gone since: a hold is otherwise a promise of the organiser's own tickets, and that buyer
 * would pay for one that nobody has.
 */

import type { EventContractTarget } from "../chain/event-contract.js";
import { isOver, type Refusal, type Resellable } from "./eligible.js";
import { forHold, forNewBuyers, type Hold, type Wanted } from "./fits.js";
import type { ResaleListing } from "./store.js";

/** Bad listings looked past before giving up on finding more. */
const SPARE = 3;
/** A listing this old names an owner every node has seen. */
const SETTLED_MS = 10 * 60_000;
/** A buyer is waiting. What is not known by then was not found. */
export const CHECK_MS = 2_000;

export interface CheckoutDeps {
  /** Null = the records cannot be read. */
  returnsFor(w: Wanted): ResaleListing[] | null;
  sellable(l: ResaleListing, held: boolean): Promise<Resellable | Refusal>;
  slotOwner(c: EventContractTarget, onChainEventId: string, slot: number): Promise<string>;
  /** Off sale for this reason, unless an order took it meanwhile. */
  takeDown(l: ResaleListing, code: string): void;
  checkMs?: number;
}

export interface CheckoutAsk {
  /** Null = resale does not apply to this ticket type now. */
  wanted: (Wanted & { newBuyers: boolean }) | null;
  quantity: number;
  /** Unsold on chain. Null = could not be read. */
  unsold: number | null;
  /** Seats held by others who came first. */
  heldBefore: number;
  hasHold: boolean;
  /** The buyer's hold, while it is fresh enough for one more payment page: it may count on tickets no new buyer can (winding.ts). */
  hold: Hold | null;
  /** The buyer's hold counted returns when it was given. */
  holdCountedReturns: boolean;
}

export type CheckoutPlan =
  /** Nothing to do with resale: exactly the checkout there was before it. */
  | { kind: "ordinary" }
  /**
   * `resale`: at least one ticket may come from a seller, so the bank is asked to confirm the payment.
   * `short`: the organiser's own unsold tickets do not cover the order, so the session must not outlive the reason for it.
   */
  | { kind: "checked"; resale: boolean; short: boolean }
  /** `over`: one is left, but resale of it has ended and this buyer's hold is too old to begin another page. */
  | { kind: "sold-out"; over?: true }
  /** It needs a ticket somebody put up, and only a hold keeps two buyers from paying for the same one. */
  | { kind: "needs-hold" }
  /** Some could not be checked: nothing says they are gone. */
  | { kind: "unknown" };

type Found = "good" | "no" | "unread";

export async function planCheckout(a: CheckoutAsk, deps: CheckoutDeps): Promise<CheckoutPlan> {
  const read = a.wanted ? deps.returnsFor(a.wanted) : [];
  const all = read ?? [], hold = a.hasHold ? a.hold : null;
  const listed = !a.wanted ? all : hold ? forHold(a.wanted, all, hold) : forNewBuyers(a.wanted, all);
  if (listed.length === 0 && !a.holdCountedReturns) return { kind: "ordinary" };

  // Those who came first may need listed tickets too: enough for them and for this order.
  const need = Math.max(a.quantity, a.quantity + a.heldBefore - (a.unsold ?? a.heldBefore));
  const looked = listed.slice(0, need + SPARE);
  const found: Found[] = looked.map(() => "unread");
  let over = false;
  const look = async (l: ResaleListing, i: number): Promise<void> => {
    const [t, owner] = await Promise.all([
      deps.sellable(l, !!hold?.onReturns).catch(() => null),
      deps.slotOwner(a.wanted!.contract, a.wanted!.onChainEventId, l.slot).catch(() => null),
    ]);
    if (over) return;
    if (t && !t.ok && t.status !== 503) {
      found[i] = "no";
      if (!isOver(t.code)) deps.takeDown(l, t.code);
    } else if (t?.ok && t.endKnown && owner !== null) {
      const same = owner.toLowerCase() === l.owner.toLowerCase();
      found[i] = same ? "good" : "no";
      // Left up it would be shown as stock for good. A new one may only be ahead of the node we asked.
      if (!same && Date.now() - Date.parse(l.createdAt) > SETTLED_MS) deps.takeDown(l, "TICKET_CHANGED");
    }
  };
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([
    Promise.all(looked.map((l, i) => look(l, i).catch(() => {}))),
    new Promise((r) => (timer = setTimeout(r, deps.checkMs ?? CHECK_MS))),
  ]);
  clearTimeout(timer);
  over = true;

  const good = found.filter((f) => f === "good").length;
  // Unreadable supply stops no sale, as without resale: the mint is the last word.
  if (a.unsold === null) return { kind: "checked", resale: good > 0, short: true };
  const own = a.unsold - a.heldBefore;
  if (own + good < a.quantity) {
    if (read === null || found.includes("unread") || listed.length > looked.length) return { kind: "unknown" };
    return a.hasHold && own + all.length >= a.quantity && all.length > listed.length ? { kind: "sold-out", over: true } : { kind: "sold-out" };
  }
  if (own < a.quantity && !a.hasHold) return { kind: "needs-hold" };
  return { kind: "checked", resale: good > 0, short: own < a.quantity };
}
