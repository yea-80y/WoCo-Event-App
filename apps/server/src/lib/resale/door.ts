/**
 * A ticket that is up for resale, and its seller at the door with it. They go in, unless somebody has
 * paid for it (owner, 2026-12-25: until then nothing has been). Never let in AND sold, and nobody who
 * pays is left without a ticket because of it:
 *
 *   an order has it              -> not let in
 *   no resale hold needs it      -> let in, and it comes off sale
 *   a hold needs it              -> holds nobody has paid on are ended, payment pages closed at Stripe
 *                                   first, then it is looked at again from the start
 *   somebody paid, or Stripe or a record gives no answer -> "scan again"
 *
 * Each look, and the check-in that follows it, is one step with no await: `claimForOrder` and `startMove`
 * run in this process too, so an order gets the ticket before the look or finds its seller inside.
 */

import type { EventFeed, SeriesSummary } from "@woco/shared";
import type { EventContractTarget } from "../chain/event-contract.js";
import type { Freed } from "../event/reservation-store.js";
import type { ResaleListing } from "./store.js";

/** The scanner gives up after 4 s. Pages still being closed by then are closed anyway, for the next scan. */
export const DOOR_WAIT_MS = 3_000;
/** Times holds are ended for one scan. Were they ever counted differently here and there, the loop would hold the whole server until the time is up. */
const MAX_ROUNDS = 4;

export interface DoorTicket {
  eventId: string;
  seriesId: string;
  slot: number;
}

export interface OnSale {
  event: EventFeed;
  series: SeriesSummary;
  contract: EventContractTarget;
  onChainEventId: string;
}

export interface DoorDeps {
  on(): boolean;
  listingFor(eventId: string, seriesId: string, slot: number): ResaleListing | null;
  isBeingBought(t: DoorTicket): boolean;
  /** The ticket's code by our own records, where it has changed. Never the phone's word: it would decide whether a buyer is looked for. */
  codeNow(t: DoorTicket): string | undefined;
  /** Seats of the resale holds there are. */
  held(eventId: string, seriesId: string): number;
  readable(eventId: string): boolean;
  readSale(eventId: string, seriesId: string): Promise<OnSale | null>;
  /** What is up for those holds if this one were not. Null = not known. */
  stockWithout(l: ResaleListing, s: OnSale): number | null;
  /** No new buyer counts on it for now. */
  noteAtDoor(listingId: string): void;
  free(eventId: string, seriesId: string, stock: () => number | null): Promise<Freed>;
  closeListing(id: string, closedFor: string): boolean;
  waitMs?: number;
}

export type DoorAnswer<T> = { kind: "done"; value: T } | { kind: "selling" } | { kind: "unsure" };

/** By listing: however many phones scan it, its holds are ended once. */
const freeing = new Map<string, Promise<Freed>>();

/**
 * `refused`: why this ticket gets nobody in whatever its listing says, or null; asked again after every wait.
 * `record` writes the check-in. Either may throw, and then nothing was decided.
 */
export async function letInAtDoor<T>(t: DoorTicket, refused: () => T | null, record: () => T, deps: DoorDeps): Promise<DoorAnswer<T>> {
  const until = performance.now() + (deps.waitMs ?? DOOR_WAIT_MS);
  let sale: OnSale | null = null, freed: Freed | null = null, rounds = 0;
  for (;;) {
    const no = refused();
    if (no !== null) return { kind: "done", value: no };
    if (!deps.on()) return { kind: "done", value: record() };
    if (deps.isBeingBought(t)) return { kind: "selling" };
    const l = deps.listingFor(t.eventId, t.seriesId, t.slot);
    // `matched` with nobody buying: it fell through or its record is lost, and either way the ticket is still theirs.
    const code = l ? deps.codeNow(t) : undefined;
    const up = l && (code === undefined || code === l.owner) ? l : null;
    if (up && !deps.readable(t.eventId)) return { kind: "unsure" };
    const held = up?.state === "open" ? deps.held(t.eventId, t.seriesId) : 0;
    const left = held > 0 && sale ? deps.stockWithout(up!, sale) : null;
    if (held === 0 || (left !== null && held <= left)) {
      const value = record();
      // Not taken down now, checkout or the sweep does it: a ticket somebody is in on never sells (eligible.ts).
      if (up?.state === "open") deps.closeListing(up.id, "CHECKED_IN");
      return { kind: "done", value };
    }

    if (freed === "paid") return { kind: "selling" };
    const wait = until - performance.now();
    if (freed === "silent" || freed === "unknown" || wait <= 0) return { kind: "unsure" };
    if (!sale) {
      sale = await within(deps.readSale(t.eventId, t.seriesId).catch(() => null), wait);
      if (!sale) return { kind: "unsure" };
      continue;
    }
    if (left === null || ++rounds > MAX_ROUNDS) return { kind: "unsure" };
    deps.noteAtDoor(up!.id);
    freed = await within(freeOnce(up!, sale, deps), wait);
    if (freed === null) return { kind: "unsure" };
  }
}

function freeOnce(l: ResaleListing, s: OnSale, deps: DoorDeps): Promise<Freed> {
  let p = freeing.get(l.id);
  if (!p) {
    p = deps.free(l.eventId, l.seriesId, () => deps.stockWithout(l, s)).catch((err): Freed => {
      console.error(`[resale] ${l.id}: holds not ended for its seller at the door:`, (err as Error).name);
      return "unknown";
    }).finally(() => freeing.delete(l.id));
    freeing.set(l.id, p);
  }
  return p;
}

/** Null = not by then; what was asked for carries on. */
async function within<T>(p: Promise<T>, ms: number): Promise<T | null> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([p, new Promise<null>((r) => (timer = setTimeout(r, ms, null)))]);
  } finally {
    clearTimeout(timer);
  }
}
