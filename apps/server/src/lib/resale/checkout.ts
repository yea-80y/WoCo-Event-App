/**
 * Whether a resale order can be filled, decided before a card is charged. A hold only counted
 * listings: here each ticket's owner and its seller's sale are read again, and nobody is sent to
 * pay for one that is no longer its seller's to sell.
 */

import type { EventContractTarget } from "../chain/event-contract.js";
import { isOver, type Refusal, type Resellable } from "./eligible.js";
import { forNewBuyers, goneFrom, heldBeforeWinding, type Wanted } from "./fits.js";
import type { ResaleListing } from "./store.js";

/** Bad listings looked past before giving up on finding more. */
const SPARE = 3;
/** A listing this old names an owner every node has seen. */
const SETTLED_MS = 10 * 60_000;
/** A buyer is waiting. What is not known by then was not found. */
export const CHECK_MS = 2_000;

export interface CheckoutDeps {
  /** For a buyer whose hold no longer counts as one (opening.ts). Null = not known. */
  openToNewBuyers(eventId: string, seriesId: string): Promise<boolean | null>;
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
  /** Seats of resale holds given before this buyer's. */
  heldBefore: number;
  /** Seats of resale holds given by then (epoch ms). */
  heldBy(at: number): number;
  /** When this buyer's hold was given (epoch ms), while it is fresh enough for one more payment page: it may count on tickets no new buyer can (winding.ts). */
  heldAt: number | null;
}

export type CheckoutPlan =
  | { kind: "ok" }
  /** `over`: one is left, but resale of it is not open to anybody new and this buyer's hold is too old to begin another page. */
  | { kind: "sold-out"; over?: true }
  /** Some could not be checked: nothing says they are gone. */
  | { kind: "unknown" };

type Found = "good" | "no" | "unread";

export async function planCheckout(a: CheckoutAsk, deps: CheckoutDeps): Promise<CheckoutPlan> {
  const { wanted, heldAt } = a;
  if (!wanted) return { kind: "sold-out" };
  const open = heldAt !== null || !wanted.newBuyers || (await deps.openToNewBuyers(wanted.eventId, wanted.seriesId));
  if (open === null) return { kind: "unknown" };
  const read = deps.returnsFor(wanted), all = read ?? [];
  const listed = heldAt === null ? forNewBuyers({ newBuyers: wanted.newBuyers && open }, all) : all.filter((l) => heldBeforeWinding(l, heldAt));

  // Those who came first need theirs too. What only they may have serves them first, the one fewest may have before the others (stock.ts).
  const most = a.quantity + a.heldBefore;
  const theirs = a.heldBefore > 0 ? all.filter((l) => l.winding && !listed.includes(l)).sort((x, y) => goneFrom(x) - goneFrom(y)) : [];
  const mine = listed.slice(0, most + SPARE), looked = [...mine, ...theirs];
  const found: Found[] = looked.map(() => "unread");
  let over = false;
  const look = async (l: ResaleListing, i: number): Promise<void> => {
    const [t, owner] = await Promise.all([
      deps.sellable(l, heldAt !== null).catch(() => null),
      deps.slotOwner(wanted.contract, wanted.onChainEventId, l.slot).catch(() => null),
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

  let served = 0;
  theirs.forEach((l, i) => {
    if (found[mine.length + i] === "good" && served < Math.min(a.heldBefore, a.heldBy(goneFrom(l)))) served++;
  });
  if (found.slice(0, mine.length).filter((f) => f === "good").length >= most - served) return { kind: "ok" };
  if (read === null || found.includes("unread") || listed.length > mine.length) return { kind: "unknown" };
  return heldAt === null && all.length >= most && all.length > listed.length ? { kind: "sold-out", over: true } : { kind: "sold-out" };
}
