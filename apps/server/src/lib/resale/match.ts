/**
 * Gives a paid resale order the tickets that people have put up. It is never minted one: what no listing fills is refunded.
 *
 *   claim()  - before the webhook answers: a listing and a row (resales.ts) for each ticket;
 *   take()   - each listing is checked, and its ticket's move started;
 *   kept()   - which of the order's tickets are settled on their rows. After `take`
 *              it is final: the order refunds all the others and none of these.
 *
 * The one thing that must hold: every ticket paid for is counted once. Before `kept`, each row
 * either has a move or was asked to be given up. A row that could not be given up - the disk
 * failed, or its move was written at the last moment - counts as kept, and the worker
 * (worker.ts) brings it to the buyer or gives them that ticket's share back.
 */

import { ledgerTraits } from "@woco/shared/ticket/ledger-traits";
import { resaleFinalAt } from "@woco/shared";
import { positionShare } from "../stripe/order-counts.js";
import type { EventContractTarget } from "../chain/event-contract.js";
import type { TicketSale } from "../stripe/ticket-sales.js";
import type { MoveRequest, StartMove } from "../ticket-move/engine.js";
import { isOver, type Refusal, type Resellable } from "./eligible.js";
import type { NewResale, Resale } from "./resales.js";
import { fits, heldBeforeWinding } from "./fits.js";
import type { ResaleListing } from "./store.js";

/** How long one order asks again about tickets that cannot be checked right now. */
export const PATIENCE_MS = 20_000;
const ASK_AGAIN_MS = 1_000;

export interface PaidOrder {
  sessionId: string;
  paymentIntentId: string;
  account: string;
  eventId: string;
  seriesId: string;
  onChainEventId: string;
  contract: EventContractTarget;
  quantity: number;
  amountTotal: number;
  currency: string;
  to: { email: string; buyerName?: string };
  /** The signed-in buyer's account, for one ticket of the order. */
  buyerAccount?: string;
  /** Its hold. */
  holdId?: string;
  /** Epoch ms. When that hold was given: it keeps its tickets whatever has happened to resale since (winding.ts). */
  heldAt: number;
  /** Epoch ms. The order's payment page could be paid only until shortly before this, however late we hear. */
  resaleBy: number;
}

export interface MatchDeps {
  on(): boolean;
  /** The sale is on record and would survive a restart. */
  isSaleOnDisk(sessionId: string): boolean;
  getSale(sessionId: string): TicketSale | undefined;
  cancellationGate(eventId: string): "open" | "cancelled" | "unknown";
  openListings(): ResaleListing[];
  claimResale(r: NewResale): Resale | null;
  matchListing(id: string, sessionId: string): boolean;
  /** Its seller was let in on it. Throws when that cannot be read. */
  isLetIn(l: ResaleListing): boolean;
  dropResale(id: string, closeAs?: string): boolean;
  /** Every row of this order. Throws when they cannot be read. */
  resalesOfBuyer(sessionId: string, eventId: string): Resale[];
  settleListings(): void;
  /** Its hold is live. */
  holdLive(o: PaidOrder): boolean;
  /** Others' holds that may need a listed ticket: when each was given (epoch ms), and how many. */
  promisedToOthers(o: PaidOrder): Array<{ at: number; seats: number }>;
  sellable(l: ResaleListing, held: boolean): Promise<Resellable | Refusal>;
  /** The order's box, on the sale: a moved ticket's erasure check reads it there. */
  recordOrderRef(o: PaidOrder, orderRef: string): boolean;
  startMove(r: MoveRequest): Promise<StartMove>;
  /** Carry a move on without waiting for it. */
  runMove(id: string): void;
  /** False once this process is stopping. */
  takingSales(): boolean;
  now(): number;
  patienceMs?: number;
  askAgainMs?: number;
}

/** One order's resold tickets. Nothing here throws. */
export interface OrderResales {
  /** `cancelled`: the event was called off meanwhile, and the order must stop. */
  take(orderRef: string): Promise<"done" | "cancelled">;
  giveUp(): void;
  /** Positions in the order (from 0) that are settled on their rows. */
  kept(): number[];
}

interface Unit {
  position: number;
  row: Resale;
  listing: ResaleListing;
}

/** Time for a payment made at the last moment to reach us and its move to begin. */
const PAID_LATE_MS = 3 * 60_000;
/** The ledger refuses a move once the event has ended. */
const BEFORE_END_MS = 5 * 60_000;

/** When this ticket's move may no longer begin. `resaleBy`: its buyer held it in time, and could pay until about then. */
export function moveBy(t: { closesAtMs: number; endMs?: number }, resaleBy: number): number {
  const final = resaleFinalAt(t.closesAtMs), by = resaleBy + PAID_LATE_MS;
  const last = Number.isNaN(final) ? by : Math.max(final, by);
  return Math.min(last, (t.endMs ?? Infinity) - BEFORE_END_MS);
}

const LATE: unique symbol = Symbol("late");
type Late = typeof LATE;

/** `filled` hears how many of the order's tickets a listing covers, each time it changes: that many of its hold are out of the stock already. */
export function claimForOrder(o: PaidOrder, deps: MatchDeps, filled: (tickets: number) => void = () => {}): OrderResales | null {
  if (!deps.on() || ledgerTraits(o.contract.version).replacedBy !== "sponsor" || deps.cancellationGate(o.eventId) !== "open" || !deps.isSaleOnDisk(o.sessionId)) return null;
  const mine = deps.getSale(o.sessionId);
  const unit = mine?.unitPriceMinor;
  if (!mine || !unit || mine.paymentIntentId !== o.paymentIntentId || mine.connectedAccountId !== o.account) return null;

  const live = deps.holdLive(o);
  const mayHave = (l: ResaleListing): boolean => heldBeforeWinding(l, o.heldAt);
  /** Every row claimed, on the list the moment it exists: one left off would be refunded as well. */
  const units: Unit[] = [];
  /** Which place in the order each row stands for, given up or not. */
  const positions = new Map<string, number>();
  /** Asked once each: a listing just refused is open again a moment later. */
  const tried = new Set<string>();
  const given = new Set<string>();
  const count = (): void => {
    try {
      filled(units.filter((u) => !given.has(u.row.id)).length);
    } catch (err) {
      console.error(`[resale] ${o.sessionId}: the hold's count was not updated:`, err);
    }
  };
  /** Not known is not "used": `sellable` asks again before the ticket moves, and waits for an answer. */
  const usedAtDoor = (l: ResaleListing): boolean => {
    try {
      return deps.isLetIn(l);
    } catch {
      return false;
    }
  };
  const claimNext = (position: number): Unit | null => {
    const saleOf = (l: ResaleListing): TicketSale | null => {
      if (tried.has(l.id) || l.eventId !== o.eventId || l.seriesId !== o.seriesId) return null;
      const theirs = deps.getSale(l.sessionId);
      return theirs && fits(l, { ...o, unitPriceMinor: unit }, theirs) ? theirs : null;
    };
    const listed = deps.openListings().filter(mayHave);
    // Paid with no hold left: never the ticket somebody else holds now.
    const others = live ? [] : deps.promisedToOthers(o);
    // Every one there is, those this order came too late for too: they serve the others.
    const free = others.length > 0 ? deps.openListings().filter(saleOf) : [];
    const seatsSince = (at: number): number => others.reduce((n, h) => n + (h.at >= at ? h.seats : 0), 0);
    /** Without it, too few are left for those who may have it, or for them and whoever came after them. */
    const needed = (l: ResaleListing): boolean =>
      others.some((h) => heldBeforeWinding(l, h.at) && seatsSince(h.at) > free.filter((f) => heldBeforeWinding(f, h.at)).length - 1);
    // One coming down is up only for buyers like this one, the first of them for the fewest; the others serve those who came after.
    const down = listed.filter((l) => l.winding).sort((a, b) => a.winding!.at.localeCompare(b.winding!.at));
    for (const listing of [...down, ...listed.filter((l) => !l.winding)]) {
      const theirs = saleOf(listing);
      if (!theirs || needed(listing)) continue;
      tried.add(listing.id);
      if (usedAtDoor(listing)) continue;
      const row = deps.claimResale({
        listingId: listing.id,
        eventId: o.eventId,
        seriesId: o.seriesId,
        slot: listing.slot,
        seller: { sessionId: theirs.sessionId, paymentIntentId: theirs.paymentIntentId, account: theirs.connectedAccountId },
        buyer: { sessionId: o.sessionId, paymentIntentId: o.paymentIntentId, account: o.account },
        currency: o.currency,
        ...(listing.sellerCard ? { sellerCard: listing.sellerCard } : {}),
        refundMinor: listing.unitPriceMinor,
        unwindMinor: positionShare(o.amountTotal, o.quantity, position),
      });
      if (!row) continue;
      const u: Unit = { position, row, listing };
      units.push(u);
      positions.set(row.id, position);
      count();
      // A failed write is put right by settle-listings.ts: the row decides.
      deps.matchListing(listing.id, o.sessionId);
      return u;
    }
    return null;
  };

  try {
    for (let i = 0; i < o.quantity; i++) if (!claimNext(i)) break;
  } catch (err) {
    console.error(`[resale] ${o.sessionId}: claimed ${units.length} of ${o.quantity}, then:`, err);
  }
  if (units.length === 0) return null;

  const drop = (u: Unit, closeAs?: string): void => {
    if (!deps.dropResale(u.row.id, closeAs)) return;
    given.add(u.row.id);
    count();
  };
  const tidy = (): void => {
    try {
      deps.settleListings();
    } catch (err) {
      console.error(`[resale] ${o.sessionId}: listings not settled, the worker will:`, err);
    }
  };
  const giveUp = (): void => {
    for (const u of units) if (!given.has(u.row.id)) drop(u);
    tidy();
  };
  // Unreadable is no answer, as in the order itself (fulfilment.ts 3b).
  const cancelled = (): boolean => {
    try {
      return deps.cancellationGate(o.eventId) === "cancelled";
    } catch {
      return false;
    }
  };
  const moves: string[] = [];
  /** The place in the order whose ticket is saved to the buyer's account: the first to get as far as its move. */
  let accountAt: number | null = null;

  const recorded = (orderRef: string): boolean => {
    try {
      return deps.recordOrderRef(o, orderRef);
    } catch {
      return false;
    }
  };

  /** Bring one ticket as far as its move, or give it up. */
  async function bring(first: Unit, late: Promise<Late>, isLate: () => boolean): Promise<void> {
    let u: Unit | null = first;
    const next = (closeAs: string): void => {
      drop(u!, closeAs);
      // Not given up = still this ticket's place in the order: nothing may take it as well.
      u = given.has(u!.row.id) ? claimNext(u!.position) : null;
    };
    while (u) {
      const { row, listing, position }: Unit = u;
      const t = await Promise.race([deps.sellable(listing, true).catch(() => null), late]);
      if (t === LATE || cancelled()) return drop(u);
      if (t && !t.ok && t.status !== 503) {
        // Resale is over for this order, and so for every other listing: they stay for those it is not over for.
        if (t.code === "EVENT_CANCELLED" || isOver(t.code)) return drop(u);
        next(t.code);
        continue;
      }
      // Without the onchain end nobody can say when it is too late to change hands.
      if (t?.ok && t.endKnown) {
        accountAt ??= position;
        const s = await Promise.race([
          deps.startMove({
            eventId: o.eventId,
            seriesId: o.seriesId,
            onChainEventId: o.onChainEventId,
            contract: o.contract,
            slot: listing.slot,
            expectedOwner: listing.owner,
            fromSession: listing.sessionId,
            toSession: o.sessionId,
            to: o.to,
            ...(o.buyerAccount && accountAt === position ? { account: o.buyerAccount } : {}),
            resaleId: row.id,
            notAfter: new Date(moveBy(t, Math.max(o.resaleBy, deps.now()))).toISOString(),
          }).catch(() => null),
          late,
        ]);
        // Its move may be a moment from being written. Whichever of the two is on record first stands.
        if (s === LATE) return drop(u);
        if (s?.ok) {
          moves.push(s.move.id);
          return;
        }
        // Refused for certain, so no ticket has the account yet: the next may.
        if (s && s.reason !== "busy" && accountAt === position) accountAt = null;
        if (s?.reason === "too-late") return drop(u);
        if (s && s.reason !== "busy") {
          next(s.reason === "owner-changed" ? "TICKET_CHANGED" : s.reason === "checked-in" ? "CHECKED_IN" : "NOT_RESELLABLE");
          continue;
        }
      }
      if (isLate()) return drop(u);
      await Promise.race([new Promise((r) => setTimeout(r, deps.askAgainMs ?? ASK_AGAIN_MS)), late]);
    }
  }

  return {
    async take(orderRef) {
      if (cancelled()) {
        giveUp();
        return "cancelled";
      }
      if (!recorded(orderRef)) {
        console.error(`[resale] ${o.sessionId}: the order could not be recorded - no resold ticket for it`);
        giveUp();
        return "done";
      }
      const until = deps.now() + (deps.patienceMs ?? PATIENCE_MS);
      const isLate = () => deps.now() >= until || !deps.takingSales();
      let watch: ReturnType<typeof setInterval> | undefined;
      const late = new Promise<Late>((r) => (watch = setInterval(() => isLate() && r(LATE), Math.min(100, deps.askAgainMs ?? 100))));
      await Promise.all(
        [...units].map((u) =>
          bring(u, late, isLate).catch((err) => {
            console.error(`[resale] ${o.sessionId}: a resold ticket could not be brought:`, err);
            for (const x of units) if (x.position === u.position) drop(x);
          }),
        ),
      );
      clearInterval(watch);
      tidy();
      for (const id of moves) deps.runMove(id);
      return cancelled() ? "cancelled" : "done";
    },
    giveUp,
    kept() {
      try {
        return deps.resalesOfBuyer(o.sessionId, o.eventId).filter((r) => r.state !== "dropped").map((r) => positions.get(r.id)!).sort((a, b) => a - b);
      } catch (err) {
        console.error(`[resale] ${o.sessionId}: rows unreadable, going by what this order did:`, err);
        return units.filter((u) => !given.has(u.row.id)).map((u) => u.position).sort((a, b) => a - b);
      }
    },
  };
}
