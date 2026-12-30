/**
 * What a website's events say now and the address of each, for a publish of the site
 * (`@woco/shared/site/site-events`). Loaded only when an organiser publishes.
 */
import { planSiteEvents, SITE_EVENTS_MAX } from "@woco/shared";
import type { ApiResponse, Site, SiteEventAnswer, SiteEventEntry } from "@woco/shared";

type Answers = ApiResponse<{ at: number; answers: SiteEventAnswer[] }>;
const askServer = async (eventIds: string[]): Promise<Answers> => (await import("./client.js")).authPost("/api/sites/event-copies", { eventIds });
const TRY_AGAIN = "Could not read this website's events - try again in a minute.";

/**
 * A publish waits for it: without the answers it would take the pages of the site's events down. Not ok WITH data: one
 * event could not be read, and `data` is the publish without its page.
 */
export async function readSiteEvents(site: Site, events: SiteEventEntry[], ask = askServer): Promise<ApiResponse<ReturnType<typeof planSiteEvents>>> {
  const eventIds = [...new Set([...events.map((e) => e.eventId), ...Object.keys(site.eventNames ?? {})])].slice(0, SITE_EVENTS_MAX);
  if (eventIds.length === 0) return { ok: true, data: planSiteEvents({ site, events, answers: [], at: Date.now() }) };
  const res = await ask(eventIds);
  // A gateway's own error page is not something to show: it says nothing an organiser can use.
  if (!res.ok || !res.data) return { ...res, ok: false, data: undefined, error: (res.status ?? 0) < 500 && res.error ? res.error : TRY_AGAIN };
  const plan = planSiteEvents({ site, events, ...res.data });
  if (plan.unread.length === 0) return { ok: true, data: plan };
  const which = plan.unread.map((id) => site.eventNames?.[id]).find(Boolean);
  return { ok: false, data: plan, error: `Could not read ${which ? `the event "${which}"` : "one of this website's events"} just now, so nothing was published - try again in a few minutes. If it still fails after an hour, take that event off the website to publish without it.` };
}
