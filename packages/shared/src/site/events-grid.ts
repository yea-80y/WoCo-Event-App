/** Which events a website's lists show, and in what order: at publish and when a visitor opens it. */
import { headlinePriceLine } from "../event/fees.js";
import type { EventFeed } from "../event/types.js";
import type { OutsideCard } from "./outside-events.js";
import type { EventsGridSection, Section, Site } from "./types.js";

/** The published lists' events, for a page to draw them from, wherever the site was opened. */
export const SITE_EVENTS_FILE = "site-events.json";

/** An event as a list of a website shows it. */
export interface EventCard {
  eventId: string;
  featured?: true;
  title: string;
  imageHash?: string;
  storedOn?: string;
  startDate: string;
  location?: string;
  /** Cheapest to dearest, in words. */
  price?: string;
  /** The start of its description, which only a featured event shows. */
  about?: string;
}
const ABOUT_MAX = 500;
/** `about` for a card; never ending on half of an emoji. */
export const cardAbout = (description: string | undefined): string | undefined =>
  description?.trim().slice(0, ABOUT_MAX).replace(/[\uD800-\uDBFF]$/, "") || undefined;

/** A live event as a card. */
export function eventCard(ev: EventFeed, featured = false): EventCard {
  return {
    eventId: ev.eventId,
    ...(featured ? { featured } : {}),
    title: ev.title,
    imageHash: ev.imageHash,
    storedOn: ev.gatewayUrl,
    startDate: ev.startDate,
    location: ev.location,
    price: headlinePriceLine(ev.series ?? []) ?? undefined,
    about: cardAbout(ev.description),
  };
}

/** "From £5.50" where there are several prices. */
export function cardPrice(price: string | undefined, none: string): string {
  const [least, most] = (price ?? "").split(" - ");
  return !least ? none : most ? `From ${least}` : least;
}

/** A part of a page that shows events. */
export const isEventList = (s: Section): boolean => s?.type === "eventsGrid" || s?.type === "featuredEvent";

/** The cards one events list shows, of events given in the organiser's order. */
export function eventsOnGrid<T extends { startDate: string; featured?: boolean }>(
  grid: Pick<EventsGridSection, "mode" | "sortMode" | "max">,
  inOrder: readonly T[],
  now: number,
): T[] {
  const start = (e: T) => Date.parse(e.startDate);
  let out = [...inOrder];
  if (grid.mode === "featured") out = out.filter((e) => e.featured);
  else if (grid.mode === "upcoming") out = out.filter((e) => start(e) > now).sort((a, b) => start(a) - start(b));
  else if ((grid.sortMode ?? "date") === "date") {
    // The next one first, then the ones that are over, the latest of them first.
    out.sort((a, b) => {
      const [ta, tb] = [start(a), start(b)];
      if (Number.isNaN(ta) || Number.isNaN(tb)) return Number(Number.isNaN(ta)) - Number(Number.isNaN(tb));
      if (ta > now !== tb > now) return ta > now ? -1 : 1;
      return ta > now ? ta - tb : tb - ta;
    });
  }
  return grid.max && grid.max > 0 ? out.slice(0, grid.max) : out;
}

/** What one list shows: the site's own events and those sold elsewhere, together, by the list's one rule. */
export const listCards = <T extends EventCard>(
  grid: Pick<EventsGridSection, "mode" | "sortMode" | "max">,
  own: readonly T[],
  outside: readonly OutsideCard[],
  now: number,
): (T | OutsideCard)[] => eventsOnGrid<T | OutsideCard>(grid, [...own, ...outside], now);

/**
 * The events some page of the site shows at `now`: the only ones a publish may give a page. In
 * `featured` too, those shown one by one. Events sold elsewhere are not counted against a list's
 * limit here: one of ours they push off it today is back once they are over, and must have its page.
 */
export function eventsShown(site: Pick<Site, "pages">, cards: readonly EventCard[], now: number, featured = new Set<string>()): Set<string> {
  const shown = new Set<string>();
  for (const s of (site.pages ?? []).flatMap((p) => p?.sections ?? [])) {
    if (s?.type === "eventsGrid") for (const e of eventsOnGrid(s, cards, now)) shown.add(e.eventId);
    if (s?.type === "featuredEvent" && cards.some((e) => e.eventId === s.eventId)) shown.add(s.eventId), featured.add(s.eventId);
  }
  return shown;
}
