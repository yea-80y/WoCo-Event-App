import { eventWithCode, type SiteEventsIndex } from "@woco/shared";
import type { SiteEventsFull } from "../../api/sites.js";
import { cacheGet, cacheKey } from "../../cache/cache.js";
import { liveEvents } from "./site-cards.js";

/** Which event an address like `/events/summer-party-1a2b3c4d` opens: only ever one of this site's own. */
const found = new Map<string, string>();

const pick = (code: string, index: Pick<SiteEventsIndex, "events"> | undefined): string | null =>
  eventWithCode(code, (index?.events ?? []).map((e) => e.eventId));

/** Without waiting: one with an address, found before on this visit, or on the list kept from the last one. */
export function knownEvent(code: string, siteId: string): string | null {
  try {
    return eventWithCode(code, Object.keys(window.SITE_CONFIG?.site?.eventNames ?? {}))
      ?? found.get(code) ?? pick(code, cacheGet<SiteEventsFull>(cacheKey.siteEvents(siteId))?.index);
  } catch {
    return null; // a kept list that is not a list
  }
}

/** From the live list. Null when no event there has the code; throws when the list cannot be read. */
export async function findEvent(code: string, siteId: string, apiUrl: string): Promise<string | null> {
  const id = pick(code, (await liveEvents(siteId, apiUrl)).index);
  if (id) found.set(code, id);
  return id;
}
