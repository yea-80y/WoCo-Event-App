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
/** With resale off a door list can be the last one from this long before the start: a phone set up on the day works with no signal. */
export const RESALE_OFF_FINAL_MIN = -24 * 60;
/** A hold, one payment page and its grace. Tied to the server's own times by apps/server/test/resale-times.test.ts. */
export const RESALE_TAIL_MIN = 50;

/** Resale of one event as its organiser is told it (checkin-status). */
export interface EventResaleState {
  /** For good. Null = not known now. */
  stopped: boolean | null;
  /** Tickets up for resale that a new buyer may still have. Null = not known now. */
  listed: number | null;
  /** Tickets somebody is paying for now: those sales finish whatever the organiser does. */
  buying: number;
  /** The organiser's own tickets, by name, that have to go before anybody new can buy a resold one. Null = not known, or resale is off or over. */
  waitsFor: string[] | null;
}

/**
 * What a new event starts with in the editor (owner, 2026-12-24: on). The editor reads it and nothing else does: an event
 * always states its own setting, so changing this never touches one already published. Null = off.
 */
export const RESALE_NEW_EVENT: ResaleSetting | null = { stopsMinutesAfterStart: RESALE_STOP_DEFAULT_MIN };

/** Null = none, or not one: the ticket type stands alone. */
export const readTierId = (v: unknown): string | null => (typeof v === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(v) ? v : null);

/** A ticket sold in waves is a ticket type for each. All of them, `one` included. */
export function wavesOf<S extends { tierId?: string }>(series: readonly S[], one: S): S[] {
  const id = readTierId(one.tierId);
  return id ? series.filter((s) => readTierId(s.tierId) === id) : [one];
}

const MIN_MS = 60_000;

/** The organiser's setting, or null for one that is not usable: resale is then closed. */
export function readResaleSetting(v: unknown): ResaleSetting | null {
  const s = v && typeof v === "object" ? (v as Partial<ResaleSetting>) : {}, m = s.stopsMinutesAfterStart;
  if (!Number.isSafeInteger(m) || m! < RESALE_STOP_EARLIEST_MIN) return null;
  return { stopsMinutesAfterStart: m!, ...(s.beforeSoldOut === true ? { beforeSoldOut: true as const } : {}) };
}

/** STOP, in epoch ms. NaN = never open: no usable setting or date. `chainEndMs`: the event's fixed onchain end, where it was read. */
export function resaleStopsAt(event: Pick<EventFeed, "startDate" | "endDate" | "resale">, chainEndMs: number | null): number {
  const s = readResaleSetting(event.resale);
  if (!s) return NaN;
  const start = Date.parse(event.startDate);
  const ends = [event.endDate ? Date.parse(event.endDate) : start, ...(chainEndMs === null ? [] : [chainEndMs])];
  return Math.min(start + s.stopsMinutesAfterStart * MIN_MS, ...ends.map((e) => e - RESALE_STOP_BEFORE_END_MIN * MIN_MS));
}

/**
 * From when a door phone's list can be one that no resale changes any more, in epoch ms. NaN = already: resale can never
 * open. The server still stops resale for good before it gives one out. The onchain end is left out: it only makes STOP
 * earlier, and a phone that waits for the later time asks the server meanwhile.
 */
export function doorListFinalAt(event: Pick<EventFeed, "startDate" | "endDate" | "resale">): number {
  return readResaleSetting(event.resale) ? resaleStopsAt(event, null) : Date.parse(event.startDate) + RESALE_OFF_FINAL_MIN * MIN_MS;
}

/** FINAL, for a STOP. */
export const resaleFinalAt = (stopsAtMs: number): number => stopsAtMs + RESALE_TAIL_MIN * MIN_MS;
