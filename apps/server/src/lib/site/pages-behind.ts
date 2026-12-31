/**
 * Which of an organiser's published pages no longer say what their events say. The words of an event
 * are in the page's own files, for search engines and link previews that run no script, and only a
 * publish changes them. So each deploy records a mark of the words it stored (`PageWords`,
 * name-targets.ts), and this works out what a publish now would store: another mark = behind.
 *
 * Whatever changed it counts - an edit, a cancellation, a deletion, a takedown, an event put on or
 * taken off, on any device - and an edit no page shows does not. Reads only what is kept ready, but
 * for a website's settings.
 */
import { createHash } from "node:crypto";
import { parseEventPageHead, planSiteEvents, siteEventIds, type EventPageHead, type SiteEventCopies } from "@woco/shared";
import { withCancellation } from "../event/cancellations.js";
import { readEventDetails } from "../event/event-details.js";
import { allNameTargets, type NameTarget, type PageWords } from "../sub-ens/name-targets.js";
import { buildVerdict } from "../takedown/gate.js";
import { createKeyedQueue, mapWithConcurrency } from "../util/concurrency.js";
import { isSafeIdParam } from "./deploy-config.js";
import { suggestedHead } from "./event-head.js";
import { resolveSiteConfig } from "./service.js";
import { siteEventAnswers } from "./site-event-copies.js";
import { readSiteEventsList, withoutHidden } from "./site-events-list.js";

const markOf = (said: unknown): string => createHash("sha256").update(JSON.stringify(said)).digest("hex").slice(0, 32);
/** One order of its fields, whoever built it: what a browser sent, or what this server would suggest. */
const inOrder = (head: EventPageHead) => parseEventPageHead(JSON.parse(JSON.stringify(head)));

export const siteWords = ({ at, events }: SiteEventCopies): PageWords =>
  ({ at, mark: markOf(events.map((e) => [e.eventId, e.featured === true, inOrder(e.head)])) });

export const eventPageWords = (head: EventPageHead): PageWords => ({ at: Date.now(), mark: markOf(inOrder(head)) });

export interface PagesBehind {
  /** Site ids. */
  sites: string[];
  /** `label`: the WoCo name the organiser put on the event, which its page is published with. */
  events: { eventId: string; label?: string }[];
  /** Something could not be read just now, so a page may be behind that is not named. */
  unsure: boolean;
}

type Page = NameTarget & { words: PageWords };

/** The words a publish of this website would store now, or null: not to be told just now. */
async function siteWordsNow({ id, owner, words }: Page): Promise<PageWords | null> {
  const [list, config] = await Promise.all([readSiteEventsList(id), resolveSiteConfig(id)]);
  // Publishing writes a list, also an empty one: none found (`updatedAt` 0) is a read that missed it.
  if (list.status !== "ok" || !list.data.index.updatedAt || config.status !== "found") return null;
  // The settings are the organiser's own signed words: held to what a publish may ask about.
  const ids = siteEventIds(config.site, list.data.index.events);
  if (!ids.every(isSafeIdParam)) return null;
  const answers = await siteEventAnswers(ids, owner);
  if (answers.some((a) => "unread" in a)) return null;
  // The list as the browser that publishes is given it (GET /:id/events).
  const { events } = withoutHidden(list.data).index;
  // As of the publish: a page is not behind for an event having finished since, its lists see to that.
  return siteWords(planSiteEvents({ site: config.site, events, answers, at: words.at }).copies);
}

/** One account's questions wait for each other: a second tab, or a script, never adds to the reads at once. */
const oneAtATime = createKeyedQueue();
export const pagesBehind = (owner: string): Promise<PagesBehind> => oneAtATime(owner.toLowerCase(), () => pagesBehindNow(owner.toLowerCase()));

async function pagesBehindNow(account: string): Promise<PagesBehind> {
  const behind: PagesBehind = { sites: [], events: [], unsure: false };
  const latest = new Map<string, Page>();
  // A page published again under new keys has a second record: only the last one is what people see.
  for (const t of allNameTargets().sort((a, b) => a.at.localeCompare(b.at))) {
    if (t.owner !== account) continue;
    if (t.words) latest.set(`${t.kind}:${t.id}`, { ...t, words: t.words });
    else latest.delete(`${t.kind}:${t.id}`);
  }
  await mapWithConcurrency([...latest.values()], 4, async (page) => {
    const verdict = buildVerdict(page);
    if (verdict === "removed") return;
    if (verdict !== "open") return void (behind.unsure = true);
    if (page.kind === "site") {
      const now = await siteWordsNow(page).catch(() => null);
      if (!now) behind.unsure = true;
      else if (now.mark !== page.words.mark) behind.sites.push(page.id);
      return;
    }
    const read = await readEventDetails(page.id).catch(() => null);
    if (read?.status !== "ok" || read.keep === false) return void (behind.unsure = true);
    const event = read.data && withCancellation(read.data);
    if (eventPageWords(suggestedHead(event, true, true)).mark === page.words.mark) return;
    behind.events.push({ eventId: page.id, ...(event?.subEnsLabel ? { label: event.subEnsLabel } : {}) });
  });
  return behind;
}
