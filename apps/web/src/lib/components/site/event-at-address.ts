import { eventWithCode, type SiteEventsIndex } from "@woco/shared";
import type { SiteEventsFull } from "../../api/sites.js";
import { cacheGet, cacheKey } from "../../cache/cache.js";

/** Which event an address like `/events/summer-party-1a2b3c4d` opens: only ever one on this site's own list. */
const found = new Map<string, string>();

const pick = (code: string, index: Pick<SiteEventsIndex, "events"> | undefined): string | null =>
  eventWithCode(code, (index?.events ?? []).map((e) => e.eventId));

/** Without waiting: found before on this visit, or on the list kept from the last one. */
export function knownEvent(code: string, siteId: string): string | null {
  try {
    return found.get(code) ?? pick(code, cacheGet<SiteEventsFull>(cacheKey.siteEvents(siteId))?.index);
  } catch {
    return null; // a kept list that is not a list
  }
}

/** From the live list. Null when no event there has the code; throws when the list cannot be read. */
export async function findEvent(code: string, siteId: string, apiUrl: string): Promise<string | null> {
  const resp = await fetch(`${apiUrl}/api/sites/${encodeURIComponent(siteId)}/events-full`);
  const json = (await resp.json()) as { ok: boolean; data?: SiteEventsFull };
  if (!json.ok || !json.data) throw new Error("the events list could not be read");
  const id = pick(code, json.data.index);
  if (id) found.set(code, id);
  return id;
}
