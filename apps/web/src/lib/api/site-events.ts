/**
 * What a website's events say now and the address of each, for a publish of the site
 * (`@woco/shared/site/site-events`). Loaded only when an organiser publishes.
 */
import { planSiteEvents, siteConfigTopic, siteEventIds } from "@woco/shared";
import type { ApiResponse, Site, SiteEventAnswer, SiteEventEntry } from "@woco/shared";
import type { ContentFeedResult } from "../swarm/content-feed.js";

type Answers = ApiResponse<{ at: number; answers: SiteEventAnswer[] }>;
const askServer = async (eventIds: string[]): Promise<Answers> => (await import("./client.js")).authPost("/api/sites/event-copies", { eventIds });
const TRY_AGAIN = "Could not read this website's events - try again in a minute.";
const ADDRESSES_UNREAD = "Could not check the addresses of this website's events just now, so nothing was published - try again in a minute.";

/**
 * The site with the addresses its events were last published with. A page published again by itself
 * (creator/pages), here or on another device, may have given one that this copy does not know: left
 * out, that event's address would change words or its page go. So it throws, in words for the
 * organiser, when they cannot be told for certain.
 */
export async function withPublishedNames(site: Site, feedSigner: string, readPublished = readSettings): Promise<Site> {
  const read = await readPublished(feedSigner, siteConfigTopic(site.siteId));
  // Nothing under this key: a website from before its settings were its owner's own.
  if (read.status === "absent") return site;
  if (read.status !== "found" || !read.scanClean) throw new Error(ADDRESSES_UNREAD);
  return { ...site, eventNames: { ...site.eventNames, ...read.value.eventNames } };
}
const readSettings = async (owner: string, topic: string): Promise<ContentFeedResult<Site>> => {
  const [{ readContentFeedResult }, { FEED_ROUTES }] = await Promise.all([import("../swarm/content-feed.js"), import("../swarm/gateways.js")]);
  return readContentFeedResult<Site>(owner, topic, { route: FEED_ROUTES.site, thorough: true });
};

/**
 * A publish waits for it: without the answers it would take the pages of the site's events down. Not ok WITH data: one
 * event could not be read, and `data` is the publish without its page.
 */
export async function readSiteEvents(site: Site, events: SiteEventEntry[], ask = askServer): Promise<ApiResponse<ReturnType<typeof planSiteEvents>>> {
  const eventIds = siteEventIds(site, events);
  if (eventIds.length === 0) return { ok: true, data: planSiteEvents({ site, events, answers: [], at: Date.now() }) };
  const res = await ask(eventIds);
  // A gateway's own error page is not something to show: it says nothing an organiser can use.
  if (!res.ok || !res.data) return { ...res, ok: false, data: undefined, error: (res.status ?? 0) < 500 && res.error ? res.error : TRY_AGAIN };
  const plan = planSiteEvents({ site, events, ...res.data });
  if (plan.unread.length === 0) return { ok: true, data: plan };
  const which = plan.unread.map((id) => site.eventNames?.[id]).find(Boolean);
  return { ok: false, data: plan, error: `Could not read ${which ? `the event "${which}"` : "one of this website's events"} just now, so nothing was published - try again in a few minutes. If it still fails after an hour, take that event off the website to publish without it.` };
}
