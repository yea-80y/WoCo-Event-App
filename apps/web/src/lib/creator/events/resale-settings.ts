/**
 * What the resale settings offer and say, on a new event and when editing one. Times are this device's own clock, like the
 * date boxes beside them: both take a picker's value or a stored instant.
 */
import {
  FEATURES, RESALE_STOP_BEFORE_END_MIN, RESALE_STOP_EARLIEST_MIN, readResaleSetting, resaleStopsAt,
  type EventResaleState, type ResaleSetting,
} from "@woco/shared";

/** A seat that comes back is one particular seat, and nobody can resell those yet. */
export const resaleOffered = (series: readonly { name: string; seating?: unknown; gate?: unknown }[]): boolean =>
  FEATURES.resaleAllowed && series.some((s) => !s.seating && !s.gate);

interface Dates { startDate: string; endDate: string }

const H = 60, DAY = 24 * H;
const OFFERED = [
  RESALE_STOP_EARLIEST_MIN, -3 * DAY, -2 * DAY, -DAY, -12 * H, -6 * H, -3 * H, -2 * H, -H, 0,
  30, H, 2 * H, 3 * H, 4 * H, 6 * H, 8 * H, 12 * H, DAY, 2 * DAY,
];

const count = (n: number, unit: string) => `${n} ${unit}${n === 1 ? "" : "s"}`;
function lasting(min: number): string {
  if (min % DAY === 0) return count(min / DAY, "day");
  const hours = Math.floor(min / H), rest = min % H;
  return [hours && count(hours, "hour"), rest && count(rest, "minute")].filter(Boolean).join(" ");
}

/** The latest it can stop, in minutes after the start. NaN without both dates. */
const latest = (d: Dates): number => Math.floor((Date.parse(d.endDate) - Date.parse(d.startDate)) / 60_000) - RESALE_STOP_BEFORE_END_MIN;

export function stopLabel(min: number, d: Dates): string {
  if (min === 0) return "When it starts";
  if (min > 0 && min === latest(d)) return `${lasting(RESALE_STOP_BEFORE_END_MIN)} before it ends`;
  return `${lasting(Math.abs(min))} ${min < 0 ? "before" : "after"} it starts`;
}

/** Those still to come. `chosen` is always among them: opening the settings changes nothing. */
export function stopChoices(chosen: number, d: Dates, now: number): { value: number; label: string }[] {
  const last = latest(d), start = Date.parse(d.startDate);
  const fit = [...OFFERED, ...(last > 0 ? [last] : [])].filter((m) => (Number.isNaN(last) ? m <= 0 : m <= last) && !(start + m * 60_000 <= now));
  return [...new Set([...fit, chosen])].sort((a, b) => a - b).map((value) => ({ value, label: stopLabel(value, d) }));
}

/** When that is, or "" before there are dates. */
export function stopText(resale: ResaleSetting, d: Dates, now: number): string {
  const at = resaleStopsAt({ ...d, resale }, null);
  if (Number.isNaN(at)) return "";
  if (at <= now) return "With this start time, resale is already over.";
  const when = new Date(at).toLocaleString([], { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
  return `Resale stops ${when}. Until then, scanners need a signal at the door.`;
}

/** For the list a person confirms before an event from a link is published. */
export function resaleFact(resale: ResaleSetting | null, d: Dates): string {
  if (!resale) return "People can't resell their tickets";
  const from = resale.beforeSoldOut ? "as soon as they have one" : "once that type has sold out or its sales have closed";
  return `People can resell their ticket ${from}. Stops ${stopLabel(resale.stopsMinutesAfterStart, d).replace(/^When/, "when")}.`;
}

/** Every ticket held, whether or not its buyer has reached the payment page: each of them may still finish. */
export function buyingText(buying: number): string {
  if (buying === 0) return "";
  return `${buying === 1 ? "1 resale ticket is" : `${buying} resale tickets are`} held for buyers right now.`;
}

/** Why nobody can buy one yet, for an organiser who wonders. */
export function waitingText(waitsFor: string[] | null): string {
  if (!waitsFor?.length) return "";
  const names = waitsFor.length > 3 ? `${waitsFor.slice(0, 3).join(", ")} and ${waitsFor.length - 3} more` : waitsFor.join(", ").replace(/, ([^,]*)$/, " and $1");
  return `Waiting for your own tickets to sell: ${names}. People can put theirs up now, but nobody can buy one until yours have gone or their sales have closed.`;
}

/** What switching it off does to the people already in the middle of it. */
export function switchOffText(state: EventResaleState): string {
  const up = state.listed ? `${state.listed === 1 ? "1 ticket is" : `${state.listed} tickets are`} up for resale. ` : "";
  const buying = state.buying > 0 ? ` ${buyingText(state.buying)} Anyone with one held can still buy it.` : "";
  return `${up}Once you save, nobody new can put one up or buy one. A ticket that hasn't sold still works for the person who has it.${buying}`;
}

export function sameResale(a: unknown, b: unknown): boolean {
  const [x, y] = [readResaleSetting(a), readResaleSetting(b)];
  return x?.stopsMinutesAfterStart === y?.stopsMinutesAfterStart && x?.beforeSoldOut === y?.beforeSoldOut;
}
