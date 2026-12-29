/**
 * Clock times at a named place. An event is stored as an instant, and the form's pickers
 * speak the device's own zone; a person planning a night in Madrid means Madrid's clock.
 */

const WALL_CLOCK = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/;
const ZONE_NAME = /^[A-Za-z][A-Za-z0-9_+\-/]{0,63}$/;
const DAY_MS = 86_400_000;

/** `YYYY-MM-DDTHH:MM` as if it were UTC, or null when no calendar has that day or time. */
function wallClockMs(value: string): number | null {
  const m = WALL_CLOCK.exec(value);
  if (!m) return null;
  const ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]));
  // Date.UTC rolls 30 February and 25:00 forward instead of refusing them.
  return new Date(ms).toISOString().slice(0, 16) === value ? ms : null;
}

export const isWallClock = (value: string): boolean => wallClockMs(value) !== null;

/**
 * A zone this browser knows by its place ("Europe/London"), or UTC. Offsets are refused, as they ignore
 * clock changes, and so are short names: to a browser BST is Bangladesh and EST never has a summer.
 */
export function isTimeZone(name: string): boolean {
  if (!ZONE_NAME.test(name) || !(name === "UTC" || (name.includes("/") && !/^etc\//i.test(name)))) return false;
  try {
    new Intl.DateTimeFormat("en-GB", { timeZone: name });
    return true;
  } catch {
    return false;
  }
}

/** What the clock on the wall at `timeZone` reads at `at`, as `YYYY-MM-DDTHH:MM`. */
export function wallClockAt(at: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone, hourCycle: "h23",
    year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
  }).formatToParts(at);
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === type)?.value ?? "";
  return `${part("year").padStart(4, "0")}-${part("month")}-${part("day")}T${part("hour")}:${part("minute")}`;
}

/**
 * The instant when the clock at `timeZone` reads `value`. Null when it never does: the hour
 * skipped as the clocks go forward. An hour that happens twice is read as the first one, as
 * the browser's own date pickers do.
 */
export function instantAt(value: string, timeZone: string): Date | null {
  const wall = wallClockMs(value);
  if (wall === null || !isTimeZone(timeZone)) return null;
  // The zone's offset a day either side: across a clock change one of the two is right.
  for (const near of [wall - DAY_MS, wall + DAY_MS]) {
    const offset = Date.parse(`${wallClockAt(new Date(near), timeZone)}Z`) - near;
    const at = new Date(wall - offset);
    if (wallClockAt(at, timeZone) === value) return at;
  }
  return null;
}
