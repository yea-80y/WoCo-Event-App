/**
 * Events a website lists that are sold somewhere else: on Skiddle, on the venue's old site. A
 * name, a date and the address a visitor is sent to. They stay in the site's own settings and are
 * never among its WoCo events, so none gets an address, a file or a ticket from us.
 *
 * The settings are written by the organiser's browser, so every entry is rebuilt here each time
 * it is shown. The page is written twice, by the browser and by the server that checks it, and
 * the two must agree to the byte: nothing here may depend on a clock, a time zone or a language.
 */
import { cleanText } from "../ai/link-text.js";
import type { OutsideEvent, Site } from "./types.js";

export const OUTSIDE_EVENTS_MAX = 100;
export const OUTSIDE_EVENT_LIMITS = { title: 160, place: 160, href: 500 } as const;

/** One of them as a list shows it. Its picture is drawn from the site's settings, like the site's other photos. */
export interface OutsideCard {
  /** Its place in the list: two entries may be the same in every word. */
  outside: number;
  title: string;
  startDate: string;
  when: string;
  location?: string;
  href: string;
  /** Whose address it is, from the address itself: "skiddle.com". */
  host: string;
}

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** `YYYY-MM-DD`, or with `THH:MM`, when it is a day that exists. */
function readStarts(raw: unknown): { day: Date; time?: string } | null {
  const m = typeof raw === "string" && raw.length <= 16 ? /^(\d{4})-(\d\d)-(\d\d)(?:T([01]\d|2[0-3]):([0-5]\d))?$/.exec(raw) : null;
  if (!m) return null;
  const day = new Date(`${m[1]}-${m[2]}-${m[3]}T00:00:00Z`);
  if (Number.isNaN(day.getTime()) || day.getUTCDate() !== Number(m[3])) return null;
  return { day, ...(m[4] ? { time: `${m[4]}:${m[5]}` } : {}) };
}
export const isOutsideStart = (raw: unknown): raw is string => readStarts(raw) !== null;

/** "Fri, 29 Jan 2027 · 19:30": the time at the venue, as it was given. */
function whenWords({ day, time }: { day: Date; time?: string }): string {
  const date = `${DAYS[day.getUTCDay()]}, ${day.getUTCDate()} ${MONTHS[day.getUTCMonth()]} ${day.getUTCFullYear()}`;
  return time ? `${date} · ${time}` : date;
}

/** The same words for a start on its own, before it is in any list. */
export const outsideWhen = (starts: string): string => { const read = readStarts(starts); return read ? whenWords(read) : ""; };

/**
 * The moment a list counts it as begun, worked out once, on the organiser's device, whose time
 * zone is taken for the venue's. With no time given it is on until its day is over.
 */
export function outsideStartsAt(starts: string): string | null {
  const read = readStarts(starts);
  if (!read) return null;
  const at = new Date(read.time ? starts : `${starts}T23:59`);
  return Number.isNaN(at.getTime()) ? null : at.toISOString();
}

/** An `https:` address as the browser reads it, or null. No name or password in it: "skiddle.com@other.site" is other.site. */
export function outsideHref(raw: unknown): { href: string; host: string } | null {
  if (typeof raw !== "string" || raw.length > OUTSIDE_EVENT_LIMITS.href) return null;
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.username || url.password || url.href.length > OUTSIDE_EVENT_LIMITS.href) return null;
  return { href: url.href, host: url.host.replace(/^www\./, "") };
}

/** Cut before it is cleaned, so a text of any size costs the same. */
const words = (raw: unknown, max: number): string => (typeof raw === "string" ? cleanText(raw.slice(0, max * 4), max).text : "");

/** Only as `toISOString` writes it: browsers read other forms in their own zone, or not at all. */
function instant(raw: unknown): number {
  const at = typeof raw === "string" && raw.length === 24 ? Date.parse(raw) : Number.NaN;
  return !Number.isNaN(at) && new Date(at).toISOString() === raw ? at : Number.NaN;
}

function outsideCard(e: OutsideEvent | null | undefined, outside: number): OutsideCard | null {
  const to = outsideHref(e?.href);
  const starts = readStarts(e?.starts);
  const title = words(e?.title, OUTSIDE_EVENT_LIMITS.title);
  if (!to || !starts || !title) return null;
  const at = instant(e!.at);
  const location = words(e!.place, OUTSIDE_EVENT_LIMITS.place);
  return {
    outside,
    title,
    // Its own words say the day; `at` only orders it, and may not move it off that day.
    startDate: new Date(Math.abs(at - starts.day.getTime()) <= 2 * 86_400_000 ? at : starts.day.getTime() + 86_399_000).toISOString(),
    when: whenWords(starts),
    ...(location ? { location } : {}),
    ...to,
  };
}

/** Those that can be shown, in the organiser's order. */
export function outsideCards(site: Pick<Site, "outsideEvents">): OutsideCard[] {
  const all = Array.isArray(site.outsideEvents) ? site.outsideEvents.slice(0, OUTSIDE_EVENTS_MAX) : [];
  return all.flatMap((e, i) => outsideCard(e, i) ?? []);
}
