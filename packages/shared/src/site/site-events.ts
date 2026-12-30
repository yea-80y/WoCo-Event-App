/**
 * The events a website is published with. Its pages list them and each has a file of its own
 * (event-file.ts), so a visitor and a search engine read them with no script and no server of
 * ours. All of it is what was true at publish: the site replaces it with the live events.
 *
 * The server projects each event to display values (`EventPageHead`); the browser sends them back
 * with its build and `parseSiteEventCopies` takes nothing but that shape. What a list shows
 * depends on the time, so the time the site was built at is sent too: both builds must agree.
 */
import { eventCode, eventPath, addressWords, type EventNames } from "./event-paths.js";
import { parseEventPageHead, type EventPageHead } from "./event-page.js";
import type { EventPageDetails } from "./event-page-details.js";
import { eventsShown, type EventCard } from "./events-grid.js";
import type { Site, SiteEventEntry } from "./types.js";

/** Most events one publish can give a page. A site's list holds about 124 (one 4 KB page). */
export const SITE_EVENTS_MAX = 200;

export interface SiteEventCopy {
  eventId: string;
  featured?: true;
  head: EventPageHead & { title: string; event: EventPageDetails };
}
export interface SiteEventCopies {
  /** Unix ms. */
  at: number;
  /** In the order the organiser has them. */
  events: SiteEventCopy[];
}

/** Copies a browser sends with its build, or null. Strict, and never normalising. */
export function parseSiteEventCopies(v: unknown): SiteEventCopies | null {
  if (!v || typeof v !== "object") return null;
  const { at, events, ...rest } = v as { at?: unknown; events?: unknown };
  if (Object.keys(rest).length > 0 || !Number.isSafeInteger(at) || (at as number) <= 0) return null;
  if (!Array.isArray(events) || events.length > SITE_EVENTS_MAX) return null;
  const out: SiteEventCopy[] = [];
  const seen = new Set<string>();
  for (const e of events as unknown[]) {
    if (!e || typeof e !== "object") return null;
    const { eventId, featured, head: raw, ...more } = e as Record<string, unknown>;
    if (Object.keys(more).length > 0 || typeof eventId !== "string" || !eventCode(eventId) || seen.has(eventId)) return null;
    if (featured !== undefined && featured !== true) return null;
    const head = parseEventPageHead(raw);
    if (!head?.event) return null;
    seen.add(eventId);
    out.push({ eventId, ...(featured ? { featured } : {}), head: head as SiteEventCopy["head"] });
  }
  return { at: at as number, events: out };
}

/** Published copies as the cards of a list. A cancelled event is on none. */
export const cardsOf = (copies: SiteEventCopies): EventCard[] =>
  copies.events.filter((e) => !e.head.event.cancelled).map(({ eventId, featured, head }) => ({
    eventId,
    ...(featured ? { featured } : {}),
    title: head.title.trim(),
    ...(head.imageHash ? { imageHash: head.imageHash } : {}),
    ...(head.event.storedOn ? { storedOn: head.event.storedOn } : {}),
    startDate: head.event.startDate,
    ...(head.event.location ? { location: head.event.location } : {}),
    ...(head.event.price ? { price: head.event.price } : {}),
  }));

/** What the server says of one event: its display values, or that it was deleted. Absent: it could not be read. */
export type SiteEventAnswer = { eventId: string; head: SiteEventCopy["head"] } | { eventId: string; gone: true };

/**
 * What a publish of `site` stores of its events: those a page shows, and those with an address from
 * an earlier publish. A cancelled event leaves the site's list, and its page stays to say so. One
 * the organiser took off, or deleted, loses its page. One that could not be read keeps its address
 * (the site still opens it by its code) and has no file this time.
 */
export function planSiteEvents(input: {
  site: Pick<Site, "pages" | "eventNames">;
  events: readonly SiteEventEntry[];
  answers: readonly SiteEventAnswer[];
  at: number;
}): { names: Record<string, string>; copies: SiteEventCopies } {
  const { site, at } = input;
  const kept: EventNames = site.eventNames ?? {};
  const named = (eventId: string) => eventPath({ [eventId]: kept[eventId]! }, eventId) !== null;
  const answers = new Map(input.answers.map((a) => [a.eventId, a]));
  const all: SiteEventCopy[] = [];
  const names: Record<string, string> = {};
  const listed = new Set(input.events.map((e) => e.eventId));

  for (const { eventId, featured } of input.events) {
    const a = answers.get(eventId);
    if (a && "head" in a) all.push({ eventId, ...(featured ? { featured: true as const } : {}), head: a.head });
  }
  for (const eventId of Object.keys(kept)) {
    const a = answers.get(eventId);
    if (!a && named(eventId)) names[eventId] = kept[eventId]!;
    if (!listed.has(eventId) && a && "head" in a && a.head.event.cancelled) all.push({ eventId, head: a.head });
  }

  const shown = eventsShown(site, cardsOf({ at, events: all }), at);
  const events = all.filter((e) => named(e.eventId) || shown.has(e.eventId)).slice(0, SITE_EVENTS_MAX);
  for (const { eventId, head } of events) {
    if (eventCode(eventId)) names[eventId] = named(eventId) ? kept[eventId]! : addressWords(head.title);
  }
  return { names, copies: { at, events: events.filter((e) => eventCode(e.eventId)) } };
}
