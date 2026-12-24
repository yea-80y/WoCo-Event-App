/**
 * When ticket resale stops for an event. Pure: the editor, the pages, the server and the
 * door scanner all read it here.
 *
 * STOP is the organiser's choice: the last ticket put up, the last new buyer. FINAL is when
 * the last purchase begun by then can have ended: no ticket changes hands after it, so a door
 * list made later stays right. Both follow the event's start when that is edited.
 */

import type { EventFeed } from "./types.js";

/** Minutes after the event's start; negative = before it. */
export type ResaleSetting = NonNullable<EventFeed["resale"]>;

export const RESALE_STOP_DEFAULT_MIN = -60;
export const RESALE_STOP_EARLIEST_MIN = -7 * 24 * 60;
/** The ledger moves no ticket once an event ends, and FINAL must fall before that. */
export const RESALE_STOP_BEFORE_END_MIN = 60;
/** A hold, one payment page and its grace. Tied to the server's own times by apps/server/test/resale-times.test.ts. */
export const RESALE_TAIL_MIN = 50;

const MIN_MS = 60_000;

/** The organiser's setting, or null for one that is not usable: resale is then closed. */
export function readResaleSetting(v: unknown): ResaleSetting | null {
  const m = v && typeof v === "object" ? (v as Partial<ResaleSetting>).stopsMinutesAfterStart : undefined;
  return Number.isSafeInteger(m) && m! >= RESALE_STOP_EARLIEST_MIN ? { stopsMinutesAfterStart: m! } : null;
}

/** STOP, in epoch ms. NaN = never open: no usable setting or date. `chainEndMs`: the event's fixed onchain end, where it was read. */
export function resaleStopsAt(event: Pick<EventFeed, "startDate" | "endDate" | "resale">, chainEndMs: number | null): number {
  const s = readResaleSetting(event.resale);
  if (!s) return NaN;
  const start = Date.parse(event.startDate);
  const ends = [event.endDate ? Date.parse(event.endDate) : start, ...(chainEndMs === null ? [] : [chainEndMs])];
  return Math.min(start + s.stopsMinutesAfterStart * MIN_MS, ...ends.map((e) => e - RESALE_STOP_BEFORE_END_MIN * MIN_MS));
}

/** FINAL, for a STOP. */
export const resaleFinalAt = (stopsAtMs: number): number => stopsAtMs + RESALE_TAIL_MIN * MIN_MS;
