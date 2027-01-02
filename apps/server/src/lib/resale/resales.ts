/**
 * Resold tickets: who bought which ticket from whom, and which of the two is owed money.
 *
 *   .data/resales/{eventId}.{account}.{id}.json - one file per ticket a paid order took from a listing, fsynced.
 *
 *   claimed --> moving --the buyer has it------> owed -------> paid
 *      |  \        \----it never moved, or the
 *      |   \             seller got in with it--> buyer-owed -> unwound
 *      |    \--(restart: nothing was sent)------> buyer-owed
 *      \------(live fulfilment refunds it)------> dropped
 *
 * Exactly one side is paid back: the seller for a ticket the buyer has, the buyer for one
 * they never got. `owed` or `buyer-owed` that Stripe will not refund becomes `manual`, which
 * alarms until an operator retries or resolves it. worker.ts moves the money.
 *
 * MUST SURVIVE RESTARTS: losing an open row leaves somebody unpaid and nobody knowing. A file
 * that will not parse is never overwritten; until it is restored no ticket of its event is sold
 * on, its organiser's payouts wait, and `/api/health` `resales` alarms. Nobody else is affected.
 */

import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { writeJsonAtomic } from "../marketing/persist.js";
import { moveOfResale } from "../ticket-move/store.js";
import { Damage, loadScoped, scopedName, type About } from "../util/scoped-files.js";
import { CARD_WINDOW_MS } from "./card-limit.js";
import type { ResaleRefund } from "./refund-mark.js";

const DIR = join(process.cwd(), ".data", "resales");
const TAG = "resales";

export type ResaleState = "claimed" | "moving" | "owed" | "paid" | "buyer-owed" | "unwound" | "dropped" | "manual";
export type Side = "seller" | "buyer";

export interface Party {
  sessionId: string;
  paymentIntentId: string;
  account: string;
}

export interface Resale {
  v: 1;
  id: string;
  listingId: string;
  eventId: string;
  seriesId: string;
  slot: number;
  seller: Party;
  buyer: Party;
  currency: string;
  /** Minor units, both fixed at the claim. The ticket's price: what the seller gets back. */
  refundMinor: number;
  /** The buyer's share of their order for this ticket, booking fee included: what they get back if it never reaches them. */
  unwindMinor: number;
  /** The listing's tag of the seller's card, while this sale counts against it (card-limit.ts). */
  sellerCard?: string;
  /** The seller's refund waits for this. Always the claim's own time today: a holding period would set it later. */
  refundNotBefore: string;
  state: ResaleState;
  moveId?: string;
  /** Why a `dropped` row's listing may not sell to anybody; absent = it goes back up. */
  closeAs?: string;
  /** Who a `manual` row still owes. */
  owes?: Side;
  /** The refund Stripe has. Absent on an ended row = there was nothing left to refund. */
  refund?: { id: string; to: Side; amount: number; status: string; at: string };
  /** Refunds Stripe would not create since the row last changed state. */
  attempts: number;
  /** An open chargeback decides first: Stripe refuses a refund until it closes. */
  waiting?: "dispute";
  /** When Stripe last said so. */
  waitingSeen?: string;
  /** Not looked at again before this. Absent on an ended row = finished with. */
  nextAt?: string;
  lastError?: string;
  /** An operator dealt with a `manual` row another way. */
  resolved?: { by: string; at: string; reason: string };
  createdAt: string;
  /** When it reached `state`. */
  stateAt: string;
  updatedAt: string;
}

/** Nothing else is a step: a row that owes the seller can never come to owe the buyer. */
const NEXT: Record<ResaleState, ResaleState[]> = {
  claimed: ["moving", "buyer-owed", "dropped"],
  moving: ["owed", "buyer-owed"],
  owed: ["paid", "manual"],
  // A refund can fail weeks after Stripe took it.
  paid: ["owed", "manual"],
  "buyer-owed": ["unwound", "manual"],
  unwound: ["buyer-owed", "manual"],
  manual: ["owed", "buyer-owed"],
  dropped: [],
};

const STATES = Object.keys(NEXT);
const rows = new Map<string, Resale>();
const damage = new Damage();
let loaded = false;

const isParty = (p: Partial<Party> | undefined) =>
  !!p && typeof p.sessionId === "string" && typeof p.paymentIntentId === "string" && typeof p.account === "string";

function isResale(x: unknown, id: string): x is Resale {
  const r = x as Partial<Resale> | null;
  return (
    !!r && r.v === 1 && r.id === id && typeof r.listingId === "string" && typeof r.eventId === "string" &&
    typeof r.seriesId === "string" && Number.isSafeInteger(r.slot) && isParty(r.seller) && isParty(r.buyer) &&
    typeof r.currency === "string" && Number.isSafeInteger(r.refundMinor) && Number.isSafeInteger(r.unwindMinor) &&
    Number.isSafeInteger(r.attempts) && STATES.includes(r.state as string) && !Number.isNaN(Date.parse(r.stateAt ?? "")) &&
    !Number.isNaN(Date.parse(r.createdAt ?? "")) &&
    !Number.isNaN(Date.parse(r.refundNotBefore ?? "")) && (r.state !== "manual" || r.owes === "seller" || r.owes === "buyer")
  );
}

function ensureLoaded(): void {
  if (loaded) return;
  loaded = true;
  loadScoped({ dir: DIR, tag: TAG, rows, damage, read: (x, id) => (isResale(x, id) ? x : null), aboutOf });
}

/** Seller and buyer paid the same account (`claimResale`). */
const aboutOf = (r: Pick<Resale, "eventId" | "seller">): About => ({ eventId: r.eventId, account: r.seller.account });

function save(r: Resale): boolean {
  const name = scopedName(r.id, aboutOf(r));
  return name !== null && writeJsonAtomic(join(DIR, name), r, TAG);
}

/** False while a row on disk that could be about this event, or this account, cannot be read. Asked about neither: any row. */
export function resalesReadable(about?: Partial<About>): boolean {
  ensureLoaded();
  return !damage.touches(about);
}

/** Nobody has the ticket for certain yet, or somebody is still to be refunded. */
const UNSETTLED = new Set<ResaleState>(["claimed", "moving", "owed", "buyer-owed"]);
export const isUnsettled = (r: Pick<Resale, "state">): boolean => UNSETTLED.has(r.state);

/** The ticket never left the seller: no move was made for this row, or it was called off for good. Throws when that cannot be read. */
function neverMoved(r: Resale): boolean {
  const m = moveOfResale(r);
  return m ? m.state === "aborted" : !r.moveId;
}

/**
 * What has become of a listing's ticket. `free`: nobody has it, or whoever did never got it;
 * with `why`, an order that gave it up found that it may not sell to anybody.
 */
export type ListingFate = { kind: "free"; why?: string } | { kind: "buying"; buyer: string } | { kind: "gone"; why: string };

function fateOf(r: Resale): ListingFate {
  if (r.state === "dropped") return { kind: "free", ...(r.closeAs ? { why: r.closeAs } : {}) };
  if (r.state === "claimed" || r.state === "moving") return { kind: "buying", buyer: r.buyer.sessionId };
  if (r.state === "owed" || r.state === "paid" || r.owes === "seller") return { kind: "gone", why: "SOLD" };
  // The buyer's money goes back. The ticket is the seller's to sell again, unless it moved: they had used it.
  return neverMoved(r) ? { kind: "free" } : { kind: "gone", why: "CHECKED_IN" };
}

/** The rows' word on a listing, which is final: the listing's own state follows it. Undefined: no row. Null: cannot be read. One walk of the rows for any number of listings. */
export function listingFates(): (l: { id: string; eventId: string }) => ListingFate | null | undefined {
  ensureLoaded();
  const out = new Map<string, ListingFate | null>();
  for (const r of rows.values()) {
    const was = out.get(r.listingId);
    let f: ListingFate | null;
    try {
      f = fateOf(r);
    } catch {
      f = null;
    }
    // Several orders may have given it up: one reason among them is enough. Only one can have it, and that settles it.
    if (was === undefined || (f !== null && f.kind !== "free") || (was !== null && was.kind === "free" && (f === null || !was.why))) out.set(r.listingId, f);
  }
  return (l) => (resalesReadable({ eventId: l.eventId }) ? out.get(l.id) : null);
}

export function fateOfListing(l: { id: string; eventId: string }): ListingFate | null {
  if (!resalesReadable({ eventId: l.eventId })) return null;
  try {
    for (const r of rows.values()) {
      const f = r.listingId === l.id ? fateOf(r) : null;
      if (f && f.kind !== "free") return f;
    }
  } catch {
    return null;
  }
  return { kind: "free" };
}

/** The tickets this order took from listings, `dropped` ones included. Throws while a row of its event cannot be read; with no event on record, any row. */
export function resalesOfBuyer(sessionId: string, eventId: string | undefined): Resale[] {
  if (!resalesReadable({ eventId })) throw new Error("resales cannot be read");
  return [...rows.values()].filter((r) => r.buyer.sessionId === sessionId).sort(oldestFirst).map((r) => ({ ...r }));
}

export type NewResale = Pick<
  Resale,
  "listingId" | "eventId" | "seriesId" | "slot" | "seller" | "buyer" | "currency" | "refundMinor" | "unwindMinor" | "sellerCard"
>;

/** The seller has been, or may yet be, paid for this one. */
const sellersMoney = (r: Resale): boolean => r.state !== "dropped" && r.state !== "buyer-owed" && r.state !== "unwound" && r.owes !== "buyer";
const ENDED = new Set<ResaleState>(["paid", "unwound", "dropped"]);

/** Tickets of this card that sold inside the window, or are being bought. Null while a row of its event cannot be read. */
export function soldForCard(tag: string, eventId: string, now = Date.now()): Resale[] | null {
  if (!resalesReadable({ eventId })) return null;
  return [...rows.values()].filter((r) => r.sellerCard === tag && sellersMoney(r) && (!ENDED.has(r.state) || now - Date.parse(r.stateAt) < CARD_WINDOW_MS)).map((r) => ({ ...r }));
}

/** Take the card's tag off every row it no longer counts on. One whose refund can still come back keeps it until then. */
export function dropCardTags(now = Date.now()): number {
  ensureLoaded();
  let n = 0;
  for (const r of [...rows.values()]) {
    const over = ENDED.has(r.state) || (r.state === "manual" && !!r.resolved);
    if (!r.sellerCard || !over || (sellersMoney(r) && now - Date.parse(r.stateAt) < CARD_WINDOW_MS)) continue;
    const { sellerCard: _done, ...next } = r;
    if (!save(next)) continue;
    rows.set(r.id, next);
    n++;
  }
  return n;
}

/** A paid order has this ticket and it has not changed hands yet. */
export function isBeingBought(at: { eventId: string; seriesId: string; slot: number }): boolean {
  ensureLoaded();
  for (const r of rows.values()) {
    if ((r.state === "claimed" || r.state === "moving") && r.eventId === at.eventId && r.seriesId === at.seriesId && r.slot === at.slot) return true;
  }
  return false;
}

/** Every ticket a paid order has that has not changed hands yet. */
export function beingBought(): Array<{ eventId: string; seriesId: string; slot: number }> {
  ensureLoaded();
  return [...rows.values()].filter((r) => r.state === "claimed" || r.state === "moving").map(({ eventId, seriesId, slot }) => ({ eventId, seriesId, slot }));
}

/** Nobody has this listing's ticket or is being given it. False when the rows cannot be read. */
export function isClaimable(listingId: string, at: { eventId: string; seriesId: string; slot: number }): boolean {
  return fateOfListing({ id: listingId, eventId: at.eventId })?.kind === "free" && !isBeingBought(at);
}

/** `isClaimable` for many listings, in one walk of the rows: they are kept for good, and this is asked on every page view and scan. */
export function claimableNow(): typeof isClaimable {
  ensureLoaded();
  const taken = new Set<string>(), buying = new Set<string>();
  const key = (t: { eventId: string; seriesId: string; slot: number }): string => JSON.stringify([t.eventId, t.seriesId, t.slot]);
  for (const r of rows.values()) {
    if (r.state === "claimed" || r.state === "moving") buying.add(key(r));
    try {
      if (fateOf(r).kind !== "free") taken.add(r.listingId);
    } catch {
      taken.add(r.listingId);
    }
  }
  return (listingId, at) => resalesReadable({ eventId: at.eventId }) && !taken.has(listingId) && !buying.has(key(at));
}

/**
 * Give a listed ticket to a paid order. Synchronous and on disk before it returns, so it can
 * run before the webhook answers. Null = it must not be sold: another order has the listing or
 * the ticket, a row cannot be read, the amounts make no sense, or it did not reach disk.
 */
export function claimResale(input: NewResale, now = Date.now()): Resale | null {
  const { refundMinor, unwindMinor } = input;
  // Never more back to the seller than the buyer paid for it.
  if (!Number.isSafeInteger(refundMinor) || !Number.isSafeInteger(unwindMinor) || refundMinor <= 0 || unwindMinor < refundMinor) return null;
  if (input.seller.sessionId === input.buyer.sessionId) return null;
  // The seller is paid from what the buyer paid in: another account never had it.
  if (input.seller.account !== input.buyer.account) return null;
  if (!isClaimable(input.listingId, input)) return null;
  const at = new Date(now).toISOString();
  const r: Resale = {
    v: 1,
    id: randomUUID(),
    listingId: input.listingId,
    eventId: input.eventId,
    seriesId: input.seriesId,
    slot: input.slot,
    seller: { ...input.seller },
    buyer: { ...input.buyer },
    currency: input.currency.toLowerCase(),
    refundMinor,
    unwindMinor,
    ...(input.sellerCard ? { sellerCard: input.sellerCard } : {}),
    refundNotBefore: at,
    state: "claimed",
    attempts: 0,
    createdAt: at,
    stateAt: at,
    updatedAt: at,
  };
  if (!save(r)) return null;
  rows.set(r.id, r);
  return { ...r };
}

type Patch = Partial<Pick<Resale, "state" | "moveId" | "closeAs" | "owes" | "refund" | "attempts" | "waiting" | "waitingSeen" | "nextAt" | "lastError" | "resolved">>;

/**
 * Change a row. Entering a state clears what the last one was waiting for. Throws on a step
 * that is not one, and when it did not reach disk (memory then still says what disk says).
 */
export function updateResale(id: string, patch: Patch, now = Date.now()): Resale {
  ensureLoaded();
  const r = rows.get(id);
  if (!r) throw new Error(`no resale ${id}`);
  const at = new Date(now).toISOString();
  const entering = patch.state !== undefined && patch.state !== r.state;
  if (entering && !NEXT[r.state].includes(patch.state!)) throw new Error(`resale ${id} cannot go from ${r.state} to ${patch.state}`);
  // Its order pays for the ticket another way from here: a ticket on the move is past that.
  if (entering && patch.state === "dropped" && moveOfResale(r)) throw new Error(`resale ${id} has a move and cannot be dropped`);
  const next: Resale = {
    ...r,
    ...(entering ? { attempts: 0, waiting: undefined, waitingSeen: undefined, nextAt: undefined, lastError: undefined, owes: undefined, stateAt: at } : {}),
    ...patch,
    updatedAt: at,
  };
  if (next.state === "manual" && !next.owes) throw new Error(`resale ${id}: a manual row must say who it owes`);
  if (!save(next)) throw new Error("resale could not be persisted");
  rows.set(id, next);
  return { ...next };
}

/**
 * Give a ticket up before anything was sent for it: its order takes another or refunds that one itself.
 * False = NOT given up (it has a move, somebody else ended it, or it did not reach disk): it is
 * then never minted or refunded by the order.
 */
export function dropResale(id: string, closeAs?: string, now = Date.now()): boolean {
  ensureLoaded();
  if (rows.get(id)?.state === "dropped") return true;
  try {
    updateResale(id, { state: "dropped", ...(closeAs ? { closeAs } : {}) }, now);
    return true;
  } catch (err) {
    console.warn(`[resales] ${id} not dropped:`, (err as Error).message);
    return false;
  }
}

/** Whether a move may be made for it NOW. Asked with no await before the move is written: a dropped ticket must never move. */
export function mayMove(id: string): boolean {
  ensureLoaded();
  try {
    const r = rows.get(id);
    return r?.state === "claimed" && !moveOfResale(r);
  } catch {
    return false;
  }
}

/** Its move is on disk. A failed write here is found by the worker, from the move. */
export function moveMade(id: string, moveId: string, now = Date.now()): void {
  try {
    updateResale(id, { state: "moving", moveId }, now);
  } catch (err) {
    console.error(`[resales] ${id}: its move ${moveId} is not on the row yet:`, (err as Error).message);
  }
}

export function getResale(id: string): Resale | null {
  ensureLoaded();
  const r = rows.get(id);
  return r ? { ...r } : null;
}

/** The resale a refund from this Stripe account was made for. Throws while a row of that account cannot be read: "none" would be a guess about money. */
export function resaleOfRefund(refundId: string, account: string): { kind: ResaleRefund; resaleId: string } | undefined {
  if (!resalesReadable({ account })) throw new Error("resales cannot be read");
  for (const r of rows.values()) {
    if (r.refund?.id === refundId) return { kind: r.refund.to === "seller" ? "seller" : "unwind", resaleId: r.id };
  }
  return undefined;
}

/**
 * Whether money went back on this sale for a resale since `sinceIso`: a payout whose sum was
 * fixed then would pay it again. True while a row of its account cannot be read.
 */
export function resaleRefundedSince(sessionId: string, sinceIso: string, account: string): boolean {
  if (!resalesReadable({ account })) return true;
  for (const r of rows.values()) {
    if (r.refund && r[r.refund.to].sessionId === sessionId && r.refund.at >= sinceIso) return true;
  }
  return false;
}

const oldestFirst = (a: Resale, b: Resale) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id);

/** Rows with something to do now: unsettled ones, and refunds still being watched. */
export function dueResales(now = Date.now()): Resale[] {
  ensureLoaded();
  return [...rows.values()]
    .filter((r) => (isUnsettled(r) ? !r.nextAt || Date.parse(r.nextAt) <= now : (r.state === "paid" || r.state === "unwound") && !!r.nextAt && Date.parse(r.nextAt) <= now))
    .sort(oldestFirst)
    .map((r) => ({ ...r }));
}

/**
 * Whether a cancelled event's refund of this sale must wait: how much of the order is still
 * theirs is not known, or a refund of ours is about to land on the same payment. A seller
 * waiting to be paid does not hold up the buyer, nor the other way round.
 */
export function resaleHoldsRefund(sessionId: string, eventId: string): boolean {
  if (!resalesReadable({ eventId })) return true;
  for (const r of rows.values()) {
    if (r.state === "claimed" || r.state === "moving") {
      if (r.seller.sessionId === sessionId || r.buyer.sessionId === sessionId) return true;
    } else if (r.state === "owed" ? r.seller.sessionId === sessionId : r.state === "buyer-owed" && r.buyer.sessionId === sessionId) return true;
  }
  return false;
}

const onItsWay = (r: Resale) => (r.state === "paid" || r.state === "unwound") && !!r.refund && r.refund.status !== "succeeded";

/**
 * Resale refunds that have not left an account's balance yet, by the payment each will come
 * from: money a payout must not take. Null while a row of this account cannot be read. Until it is known
 * whether the ticket moved, the buyer's larger share is counted.
 */
export function resaleReserve(account: string): Array<{ sessionId: string; currency: string; amount: number }> | null {
  if (!resalesReadable({ account })) return null;
  const out: Array<{ sessionId: string; currency: string; amount: number }> = [];
  for (const r of rows.values()) {
    if (!(isUnsettled(r) || (r.state === "manual" && !r.resolved) || onItsWay(r))) continue;
    const side: Side = r.state === "owed" || r.state === "paid" || r.owes === "seller" ? "seller" : "buyer";
    if (r[side].account !== account) continue;
    const amount = onItsWay(r) ? r.refund!.amount : side === "seller" ? r.refundMinor : r.unwindMinor;
    out.push({ sessionId: r[side].sessionId, currency: r.currency, amount });
  }
  return out;
}

/** A ticket still between two people this long after it was bought. */
export const MOVE_ALARM_MS = 10 * 60_000;
/** Somebody owed money this long, with no chargeback to wait for. */
export const OWED_ALARM_MS = 60 * 60_000;
/** Stripe gives up on a refund the balance cannot cover after 45 days: ask for money well before. */
export const PENDING_ALARM_MS = 3 * 24 * 60 * 60_000;
/** An open chargeback keeps a row quiet only while Stripe can still be asked about it. */
export const DISPUTE_SEEN_MS = 24 * 60 * 60_000;

function needsOperator(r: Resale, now: number): boolean {
  const age = now - Date.parse(r.stateAt);
  if (r.state === "manual") return !r.resolved;
  if (r.state === "claimed" || r.state === "moving") return now - Date.parse(r.createdAt) >= MOVE_ALARM_MS;
  const waiting = !!r.waiting && now - Date.parse(r.waitingSeen ?? "") < DISPUTE_SEEN_MS;
  if (isUnsettled(r)) return !waiting && Math.min(age, now - Date.parse(r.refundNotBefore)) >= OWED_ALARM_MS;
  return onItsWay(r) && now - Date.parse(r.refund!.at) >= PENDING_ALARM_MS;
}

/** Every row somebody is still owed on, and every one that needs a person. */
export function openResales(now = Date.now()): Array<Resale & { needsOperator: boolean }> {
  ensureLoaded();
  return [...rows.values()]
    .filter((r) => isUnsettled(r) || onItsWay(r) || needsOperator(r, now))
    .sort(oldestFirst)
    .map((r) => ({ ...r, needsOperator: needsOperator(r, now) }));
}

/** Counts only: this endpoint is public. The ops route has the rows. */
export function resalesHealth(now = Date.now()) {
  const open = openResales(now);
  const alarmed = open.filter((r) => r.needsOperator).length;
  return { ok: resalesReadable() && alarmed === 0, open: open.length, needsOperator: alarmed, unreadable: damage.files, dirUnreadable: damage.dir };
}

/**
 * An operator's word on a `manual` row: try Stripe again, or it was dealt with another way. With
 * the id of a refund they made in Stripe, that refund reads as the resale's, not the organiser's.
 */
export function decideManual(id: string, d: { retry: true } | { by: string; reason: string; refundId?: string }, now = Date.now()): "ok" | "none" | "not-persisted" {
  ensureLoaded();
  const r = rows.get(id);
  if (!r || r.state !== "manual" || r.resolved) return "none";
  const at = new Date(now).toISOString();
  try {
    if ("retry" in d) updateResale(id, { state: r.owes === "seller" ? "owed" : "buyer-owed" }, now);
    else {
      const refund = d.refundId ? { refund: { id: d.refundId, to: r.owes!, amount: r.owes === "seller" ? r.refundMinor : r.unwindMinor, status: "succeeded", at } } : {};
      updateResale(id, { resolved: { by: d.by, reason: d.reason, at }, ...refund }, now);
    }
    return "ok";
  } catch {
    return "not-persisted";
  }
}

/** Tests only: forget memory, as a restart would. */
export function __restartForTests(): void {
  rows.clear();
  damage.clear();
  loaded = false;
}
