/**
 * Tickets put up for resale.
 *
 *   .data/resale-listings/{id}.json - one file per listing, fsynced.
 *
 * A listing is an offer, not a hold: the seller keeps a working ticket until a buyer has
 * paid and the ticket has moved. It names the ticket's address at the time, so one whose
 * code has since changed can never sell under an old listing.
 *
 * Whether somebody is buying it is for resales.ts to say; `matched` only follows (settle-listings.ts).
 *
 * MUST SURVIVE RESTARTS: losing one takes a ticket off sale without its seller knowing. A
 * file that will not parse is never overwritten; no ticket can be listed until it is
 * restored (it could be that ticket's), and `/api/health` `resaleListings` alarms.
 */

import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { writeJsonAtomic } from "../marketing/persist.js";

const DIR = join(process.cwd(), ".data", "resale-listings");
const TAG = "resale-listings";
const FILE_RE = /^[0-9a-f-]{36}\.json$/;

/** Who put it up: the account the ticket is saved to, or the payer through the purchase inbox. */
export type ListedBy = { kind: "account"; account: string } | { kind: "payer" };

export interface ResaleListing {
  v: 1;
  id: string;
  eventId: string;
  seriesId: string;
  slot: number;
  /** The ticket's address when it was listed (lowercase). */
  owner: string;
  /** The sale it belongs to: the payment that is refunded. */
  sessionId: string;
  /** What that sale paid for this ticket, without its booking fee: what the seller gets back. */
  unitPriceMinor: number;
  currency: string;
  by: ListedBy;
  /** A keyed tag of the card its refund goes to (card-limit.ts). Gone once closed: the sale's record has it then. */
  sellerCard?: string;
  /** `matched`: a paid order has it. It can be neither taken down nor sold again, and ends `closed` or `open`. */
  state: "open" | "matched" | "closed";
  /** The order that has it, while `matched`. */
  matchedBy?: { sessionId: string; at: string };
  /** Coming down, kept only for buyers who already hold it (winding.ts). `why` is what it will be closed for. */
  winding?: { why: string; at: string };
  /** When it went back up after coming down; none = it has been up since `createdAt`. */
  upAt?: string;
  /** `WITHDRAWN`, or the refusal code that ended it (eligible.ts). */
  closedFor?: string;
  createdAt: string;
  updatedAt: string;
}

const rows = new Map<string, ResaleListing>();
const unreadable = new Set<string>();
let dirUnreadable = false;
let loaded = false;

const sameTicket = (l: Pick<ResaleListing, "eventId" | "seriesId" | "slot">, eventId: string, seriesId: string, slot: number) =>
  l.eventId === eventId && l.seriesId === seriesId && l.slot === slot;

function isListing(x: unknown, id: string): x is ResaleListing {
  const l = x as Partial<ResaleListing> | null;
  return (
    !!l && l.v === 1 && l.id === id && typeof l.eventId === "string" && typeof l.seriesId === "string" &&
    Number.isSafeInteger(l.slot) && typeof l.owner === "string" && typeof l.sessionId === "string" &&
    Number.isSafeInteger(l.unitPriceMinor) && typeof l.currency === "string" && typeof l.createdAt === "string" && !Number.isNaN(Date.parse(l.updatedAt ?? "")) &&
    (l.winding === undefined || (typeof l.winding?.why === "string" && !Number.isNaN(Date.parse(l.winding.at ?? "")))) &&
    (l.by?.kind === "payer" || (l.by?.kind === "account" && typeof l.by.account === "string")) &&
    (l.state === "open" || l.state === "closed" || (l.state === "matched" && typeof l.matchedBy?.sessionId === "string"))
  );
}

function ensureLoaded(): void {
  if (loaded) return;
  loaded = true;
  if (!existsSync(DIR)) return;
  let names: string[];
  try {
    names = readdirSync(DIR).filter((n) => FILE_RE.test(n));
  } catch (err) {
    dirUnreadable = true;
    console.error(`[resale-listings] ${DIR} cannot be listed - nothing can be put up for resale until it is restored:`, err);
    return;
  }
  for (const name of names) {
    const id = name.slice(0, -5);
    try {
      const l = JSON.parse(readFileSync(join(DIR, name), "utf-8")) as unknown;
      if (!isListing(l, id)) throw new Error("unrecognised shape");
      rows.set(id, l);
    } catch (err) {
      unreadable.add(id);
      console.error(`[resale-listings] ${name} is unreadable and left untouched:`, err);
    }
  }
}

const save = (l: ResaleListing): boolean => writeJsonAtomic(join(DIR, `${l.id}.json`), l, TAG);

/** False while a listing on disk cannot be read: it could be about any ticket. */
export function listingsReadable(): boolean {
  ensureLoaded();
  return !dirUnreadable && unreadable.size === 0;
}

export type NewListing = Pick<ResaleListing, "eventId" | "seriesId" | "slot" | "owner" | "sessionId" | "unitPriceMinor" | "currency" | "by" | "sellerCard">;

/** Put a ticket up. The one already open for it is returned instead of a second. Null when it could not be recorded. */
export function openListing(input: NewListing, now = Date.now()): ResaleListing | null {
  if (!listingsReadable()) return null;
  const already = listingFor(input.eventId, input.seriesId, input.slot);
  if (already) return already;
  const at = new Date(now).toISOString();
  const l: ResaleListing = {
    v: 1,
    id: randomUUID(),
    eventId: input.eventId,
    seriesId: input.seriesId,
    slot: input.slot,
    owner: input.owner.toLowerCase(),
    sessionId: input.sessionId,
    unitPriceMinor: input.unitPriceMinor,
    currency: input.currency,
    by: input.by.kind === "account" ? { kind: "account", account: input.by.account.toLowerCase() } : { kind: "payer" },
    ...(input.sellerCard ? { sellerCard: input.sellerCard } : {}),
    state: "open",
    createdAt: at,
    updatedAt: at,
  };
  if (!save(l)) return null;
  rows.set(l.id, l);
  return { ...l };
}

/** A paid order has it. False when that did not reach disk; settle-listings.ts tries again. */
export function matchListing(id: string, sessionId: string, now = Date.now()): boolean {
  ensureLoaded();
  const l = rows.get(id);
  if (!l || l.state === "closed") return false;
  if (l.state === "matched" && l.matchedBy?.sessionId === sessionId) return true;
  const at = new Date(now).toISOString();
  const next: ResaleListing = { ...l, state: "matched", matchedBy: { sessionId, at }, updatedAt: at };
  if (!save(next)) return false;
  rows.set(id, next);
  return true;
}

/** Mark one that is up as coming down, or (null) as staying up after all. */
export function setWinding(id: string, why: string | null, now = Date.now()): boolean {
  ensureLoaded();
  const l = rows.get(id);
  if (l?.state !== "open") return false;
  if (l.winding?.why === (why ?? undefined)) return true;
  const { winding: _was, ...rest } = l;
  const at = new Date(now).toISOString();
  // A second reason does not let in those who held since the first.
  const next: ResaleListing = { ...rest, ...(why ? { winding: { why, at: l.winding?.at ?? at } } : { upAt: at }), updatedAt: at };
  if (!save(next)) return false;
  rows.set(id, next);
  return true;
}

/** That order is done with it: back up, or closed for a reason. Only settle-listings.ts, which asks the rows first. */
export function endMatch(id: string, closedFor: string | null, now = Date.now()): boolean {
  ensureLoaded();
  const l = rows.get(id);
  if (l?.state !== "matched") return false;
  const { matchedBy: _done, sellerCard, winding, ...rest } = l;
  const next: ResaleListing = { ...rest, ...(sellerCard && !closedFor ? { sellerCard } : {}), ...(winding && !closedFor ? { winding } : {}), state: closedFor ? "closed" : "open", ...(closedFor ? { closedFor } : {}), updatedAt: new Date(now).toISOString() };
  if (!save(next)) return false;
  rows.set(id, next);
  return true;
}

/** Take a listing down. False when it is being bought, or that did not reach disk: it is then still up. */
export function closeListing(id: string, closedFor: string, now = Date.now()): boolean {
  ensureLoaded();
  const l = rows.get(id);
  if (!l) return false;
  if (l.state === "closed") return true;
  if (l.state === "matched") return false;
  const { sellerCard: _done, winding: _was, ...rest } = l;
  const next: ResaleListing = { ...rest, state: "closed", closedFor, updatedAt: new Date(now).toISOString() };
  if (!save(next)) return false;
  rows.set(id, next);
  return true;
}

export function getListing(id: string): ResaleListing | null {
  ensureLoaded();
  const l = rows.get(id);
  return l ? { ...l } : null;
}

/** This ticket's listing that is up, or being bought. */
export function listingFor(eventId: string, seriesId: string, slot: number): ResaleListing | null {
  ensureLoaded();
  for (const l of rows.values()) if (l.state !== "closed" && sameTicket(l, eventId, seriesId, slot)) return { ...l };
  return null;
}

/** The last listing this ticket had, whatever became of it. */
export function newestListing(eventId: string, seriesId: string, slot: number): ResaleListing | null {
  ensureLoaded();
  let last: ResaleListing | null = null;
  for (const l of rows.values()) if (sameTicket(l, eventId, seriesId, slot) && (!last || l.createdAt >= last.createdAt)) last = l;
  return last && { ...last };
}

/** Closed listings are of use only to a link sent before they closed. */
export const KEEP_CLOSED_MS = 90 * 24 * 60 * 60_000;

/** Delete listings closed longer ago than that. */
export function pruneListings(now = Date.now()): number {
  ensureLoaded();
  let n = 0;
  for (const l of [...rows.values()]) {
    if (l.state !== "closed" || now - Date.parse(l.updatedAt) < KEEP_CLOSED_MS) continue;
    try {
      rmSync(join(DIR, `${l.id}.json`), { force: true });
    } catch (err) {
      console.error(`[resale-listings] ${l.id} could not be deleted:`, (err as Error).name);
      continue;
    }
    rows.delete(l.id);
    n++;
  }
  return n;
}

const oldestFirst = (a: ResaleListing, b: ResaleListing): number => Number(!!a.winding) - Number(!!b.winding) || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id);

/** Every open listing, oldest first, those coming down last: the order they sell in. */
export function openListings(): ResaleListing[] {
  ensureLoaded();
  return [...rows.values()]
    .filter((l) => l.state === "open")
    .sort(oldestFirst)
    .map((l) => ({ ...l }));
}

/** One ticket type's open listings, in the same order. Asked on every page view: only its own are copied. */
export function openListingsOf(eventId: string, seriesId: string): ResaleListing[] {
  ensureLoaded();
  const own: ResaleListing[] = [];
  for (const l of rows.values()) if (l.state === "open" && l.eventId === eventId && l.seriesId === seriesId) own.push({ ...l });
  return own.sort(oldestFirst);
}

/** Every listing that is up or being bought. */
export function liveListings(): ResaleListing[] {
  ensureLoaded();
  return [...rows.values()].filter((l) => l.state !== "closed").map((l) => ({ ...l }));
}

export function resaleListingsHealth() {
  const open = openListings().length;
  return { ok: listingsReadable(), open, unreadable: unreadable.size, dirUnreadable };
}

/** Tests only: forget memory, as a restart would. */
export function __restartForTests(): void {
  rows.clear();
  unreadable.clear();
  dirUnreadable = false;
  loaded = false;
}
