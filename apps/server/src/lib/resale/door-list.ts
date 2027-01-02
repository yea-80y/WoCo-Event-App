/**
 * The list a door phone works from, where its pass lets it work with no signal: which tickets it must
 * still ask us about, because they could have a new holder by the time they are scanned. Until resale
 * has stopped that is all of them (owner, 2026-12-30: a sold ticket never admits its seller).
 *
 * The order makes the list right: resale is stopped for good, then the tickets still changing hands are
 * named, then the codes are read from the chain. None can be put up after the first step, and one that
 * moves between the other two is already named.
 */

import { doorListFinalAt, type CheckinPack, type CheckinSeries, type EventFeed, type TicketRef } from "@woco/shared";
import { ticketKey } from "../checkin/store.js";

export interface DoorListDeps {
  /** Null = cannot be read. */
  stopped(eventId: string): boolean | null;
  /** False = it did not reach disk. */
  stop(eventId: string): boolean;
  /** Throws, or null, when it cannot be read for certain: an older version can name an earlier stop. */
  getEvent(eventId: string): Promise<EventFeed | null>;
  /** Tickets that are up, being bought, or between two codes. Null = cannot be read. */
  changing(eventId: string): TicketRef[] | null;
  /** The code of each ticket that got a new one, by `ticketKey`. */
  newCodes(eventId: string): ReadonlyMap<string, string>;
  now(): number;
}

type Asks = Required<Pick<CheckinPack, "askFor">> & Pick<CheckinPack, "finalFrom">;
const ALL: Asks = { askFor: "all" };

async function beforeTheCodes(eventId: string, deps: DoorListDeps): Promise<Asks> {
  const stopped = deps.stopped(eventId);
  if (stopped === null) return ALL;
  if (!stopped) {
    const event = await deps.getEvent(eventId).catch(() => null);
    if (!event) return ALL;
    const from = doorListFinalAt(event);
    if (deps.now() < from) return { askFor: "all", finalFrom: new Date(from).toISOString() };
    if (!deps.stop(eventId)) return ALL;
  }
  const changing = deps.changing(eventId);
  return changing ? { askFor: changing } : ALL;
}

export async function doorList(eventId: string, readCodes: () => Promise<CheckinSeries[]>, deps: DoorListDeps): Promise<Pick<CheckinPack, "series"> & Asks> {
  const asks = await beforeTheCodes(eventId, deps);
  const series = await readCodes();
  if (asks.askFor === "all") return { series, ...asks };
  const named = new Map(asks.askFor.map((t) => [ticketKey(t), t]));
  // A node that has not seen a move yet still gives the old code.
  const codes = deps.newCodes(eventId);
  for (const { seriesId, slotOwners } of codes.size > 0 ? series : []) {
    slotOwners?.forEach((owner, slot) => {
      const t = { seriesId, edition: slot + 1 }, code = codes.get(ticketKey(t));
      if (code && code !== owner?.toLowerCase()) named.set(ticketKey(t), t);
    });
  }
  return { series, askFor: [...named.values()] };
}
