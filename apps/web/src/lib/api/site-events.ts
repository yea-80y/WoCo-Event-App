/**
 * What a website's events say now and the address of each, for a publish of the site
 * (`@woco/shared/site/site-events`). Loaded only when an organiser publishes.
 */
import { planSiteEvents, SITE_EVENTS_MAX } from "@woco/shared";
import type { ApiResponse, Site, SiteEventAnswer, SiteEventEntry } from "@woco/shared";
import { authPost } from "./client.js";

/** A publish waits for it: without the answers it would take the pages of the site's events down. */
export async function readSiteEvents(site: Site, events: SiteEventEntry[]): Promise<ApiResponse<ReturnType<typeof planSiteEvents>>> {
  const eventIds = [...new Set([...events.map((e) => e.eventId), ...Object.keys(site.eventNames ?? {})])].slice(0, SITE_EVENTS_MAX);
  if (eventIds.length === 0) return { ok: true, data: planSiteEvents({ site, events, answers: [], at: Date.now() }) };
  const res = await authPost<{ at: number; answers: SiteEventAnswer[] }>("/api/sites/event-copies", { eventIds });
  if (!res.ok || !res.data) return { ...res, ok: false, data: undefined, error: res.error ?? "Could not read this website's events - try again." };
  return { ok: true, data: planSiteEvents({ site, events, ...res.data }) };
}
