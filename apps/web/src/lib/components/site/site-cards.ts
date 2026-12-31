/**
 * The events in a site's lists. Drawn at once from the list kept from the last visit, else from the
 * one the site was published with (`@woco/shared/site/events-grid`), which is on Swarm beside its
 * pages; the live list then takes its place. Without our server, the published one stays.
 */
import { eventCard, SITE_EVENTS_FILE, type EventCard } from "@woco/shared";
import type { SiteEventsFull } from "../../api/sites.js";
import { cacheGet, cacheKey, cacheSet, TTL } from "../../cache/cache.js";
import { hasPageAddresses, siteRoot } from "./site-links.js";

/** In the order the organiser has them. */
export function liveCards({ index, events }: SiteEventsFull): EventCard[] {
  const byId = new Map(events.map((e) => [e.eventId, e]));
  return index.events.flatMap(({ eventId, featured }) => {
    const event = byId.get(eventId);
    return event ? [eventCard(event, featured)] : [];
  });
}

const asking = new Map<string, Promise<SiteEventsFull>>();
/** Two lists on a page ask once. */
export function liveEvents(siteId: string, apiUrl: string): Promise<SiteEventsFull> {
  const url = `${apiUrl}/api/sites/${encodeURIComponent(siteId)}/events-full`;
  const now = asking.get(url) ?? fetch(url)
    .then((r) => r.json() as Promise<{ ok: boolean; data?: SiteEventsFull }>)
    .then((json) => {
      if (!json.ok || !json.data) throw new Error("the events could not be read");
      cacheSet(cacheKey.siteEvents(siteId), json.data, TTL.SITE_EVENTS);
      return json.data;
    })
    .finally(() => asking.delete(url));
  asking.set(url, now);
  return now;
}

let file: Promise<EventCard[] | null> | undefined;
/** Null when the site was published without them. */
export function publishedCards(): Promise<EventCard[] | null> {
  if (!hasPageAddresses() || !window.SITE_CONFIG?.site?.eventNames) return Promise.resolve(null);
  return (file ??= fetch(siteRoot() + SITE_EVENTS_FILE)
    .then((r) => (r.ok ? r.json() : null))
    .then((cards: unknown) => (Array.isArray(cards) ? (cards as EventCard[]) : null))
    .catch(() => null));
}

/** Draws the best list there is each time a better one comes. False when there was none at all. */
export async function drawCards(siteId: string, apiUrl: string, draw: (cards: EventCard[]) => void): Promise<boolean> {
  let drawn: "no" | "before" | "live" = "no";
  let first: Promise<void> | undefined;
  try {
    const kept = cacheGet<SiteEventsFull>(cacheKey.siteEvents(siteId));
    if (kept) {
      draw(liveCards(kept));
      drawn = "before";
    }
  } catch { /* a kept list that is not a list */ }
  if (drawn === "no") {
    first = publishedCards().then((cards) => {
      if (!cards || drawn !== "no") return;
      draw(cards);
      drawn = "before";
    });
  }
  try {
    const cards = liveCards(await liveEvents(siteId, apiUrl));
    drawn = "live";
    draw(cards);
  } catch {
    await first;
  }
  return (drawn as string) !== "no";
}
