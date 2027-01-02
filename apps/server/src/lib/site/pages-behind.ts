/**
 * Which of an organiser's published pages no longer say what their events say. The words of an event
 * are in the page's own files, for search engines and link previews that run no script, and only a
 * publish changes them. So each deploy records a mark of the words it stored (page-words.ts),
 * and this works out what a publish now would store: another mark = behind.
 *
 * Whatever changed it counts - an edit, a cancellation, a deletion, a takedown, an event put on or
 * taken off, on any device, one that has started since - and an edit no page shows does not. Reads
 * only what is kept ready, but for a website's settings.
 */
import { isEventList, planSiteEvents, SITE_EVENT_LISTS_MAX, siteEventIds, type PageBehind, type PagesBehind } from "@woco/shared";
import { withCancellation } from "../event/cancellations.js";
import { readEventDetails } from "../event/event-details.js";
import { allNameTargets, type NameTarget } from "../sub-ens/name-targets.js";
import { buildVerdict } from "../takedown/gate.js";
import { createKeyedQueue, mapWithConcurrency } from "../util/concurrency.js";
import { isSafeIdParam } from "./deploy-config.js";
import { suggestedHead } from "./event-head.js";
import { whenRead } from "./page-signed.js";
import { eventPageWords, saysWhat, siteWords } from "./page-words.js";
import { resolveSiteConfig } from "./service.js";
import { siteEventAnswers } from "./site-event-copies.js";
import { readSiteEventsList, withoutHidden } from "./site-events-list.js";

/** What a publish of a page would store now, and what its organiser calls it. Null: not to be told just now. */
type Now = Pick<PageBehind, "name" | "label" | "wants"> | null;

async function siteNow({ id, owner }: NameTarget): Promise<Now> {
  const [list, config] = await Promise.all([readSiteEventsList(id), resolveSiteConfig(id)]);
  // Publishing writes a list, also an empty one: none found (`updatedAt` 0) is a read that missed it.
  if (list.status !== "ok" || !list.data.index.updatedAt || config.status !== "found") return null;
  const { site } = config;
  // The settings are the organiser's own signed words: held to what a publish may ask about, and store.
  const ids = siteEventIds(site, list.data.index.events);
  const lists = (site.pages ?? []).reduce((n, p) => n + (p?.sections ?? []).filter(isEventList).length, 0);
  if (!ids.every(isSafeIdParam) || lists > SITE_EVENT_LISTS_MAX) return null;
  const answers = await siteEventAnswers(ids, owner);
  if (answers.some((a) => "unread" in a)) return null;
  // The list as the browser that publishes is given it (GET /:id/events).
  const { events } = withoutHidden(list.data).index;
  // As of now: a list of the next three has a new third one, with no page yet, once the first is over.
  return { name: site.theme?.brandName, wants: siteWords(site, planSiteEvents({ site, events, answers, at: Date.now() }).copies) };
}

async function eventPageNow({ id }: NameTarget): Promise<Now> {
  const read = await readEventDetails(id);
  if (read.status !== "ok" || read.keep === false) return null;
  const event = read.data && withCancellation(read.data);
  return { name: event?.title, label: event?.subEnsLabel, wants: eventPageWords(suggestedHead(event, true, true)) };
}

/** One account's questions wait for each other: a second tab, or a script, never adds to the reads at once. */
const oneAtATime = createKeyedQueue();
export const pagesBehind = (owner: string): Promise<PagesBehind> => oneAtATime(owner.toLowerCase(), () => pagesBehindNow(owner.toLowerCase()));

async function pagesBehindNow(account: string): Promise<PagesBehind> {
  const theirs = () => allNameTargets().filter((t) => t.owner === account);
  // One published a moment ago is being read back: asked before that ends, it would go out twice.
  await Promise.all(theirs().map((t) => whenRead(t.manifest)));
  const latest = new Map<string, NameTarget>();
  // A page published again under new keys has a second record: only the last one is what people see.
  for (const t of theirs().sort((a, b) => a.at.localeCompare(b.at))) {
    if (saysWhat(t.words)) latest.set(`${t.kind}:${t.id}`, t);
    else latest.delete(`${t.kind}:${t.id}`);
  }
  const behind: PagesBehind = { pages: [], unsure: false };
  await mapWithConcurrency([...latest.values()], 4, async (page) => {
    const verdict = buildVerdict(page);
    if (verdict === "removed") return;
    const now = verdict === "open" ? await (page.kind === "site" ? siteNow(page) : eventPageNow(page)).catch(() => null) : null;
    if (!now) behind.unsure = true;
    else if (now.wants !== page.words) behind.pages.push({ kind: page.kind, id: page.id, ...now });
  });
  return behind;
}
