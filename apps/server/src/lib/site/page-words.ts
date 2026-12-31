/**
 * What the files of a published page say of its events, as one short mark kept with the record of
 * its deploy (name-targets.ts). A publish that would store another mark says something else
 * (pages-behind.ts).
 */
import { createHash } from "node:crypto";
import {
  cardsOf, eventsShown, listCards, outsideCards, parseEventPageHead,
  type EventPageHead, type Site, type SiteEventCopies,
} from "@woco/shared";

/**
 * How marks are made. A change of anything below makes another mark of the same words, and every page
 * of every organiser would go out again at once: give it the next number instead, and pages keep the
 * mark they have, which then says nothing, until they are next published.
 */
const MADE_AS = "w1:";
const markOf = (said: unknown): string => MADE_AS + createHash("sha256").update(JSON.stringify(said)).digest("hex").slice(0, 32);

/** Published, and as far as this server knows its page has not moved to it yet. */
export const NOT_YET = "";
/** Whether a mark can be held against one made now. */
export const saysWhat = (mark: string | undefined): mark is string => mark === NOT_YET || (mark?.startsWith(MADE_AS) ?? false);

/**
 * One event's words, its fields in one order whoever built them: what a browser sent, or what this
 * server would suggest. Its day in words is left out: that is its dates, which are in, put into
 * English by whichever Node.js runs this server.
 */
function inOrder(head: EventPageHead): unknown {
  const said = parseEventPageHead(JSON.parse(JSON.stringify(head)));
  return said?.event ? { ...said, event: { ...said.event, when: undefined } } : said;
}

export const eventPageWords = (head: EventPageHead): string => markOf(inOrder(head));

/**
 * A website's: its events, and which of them each list shows and in what order. That moves with the
 * time alone: an event that has started leaves a list of what is on next.
 */
export function siteWords(site: Pick<Site, "pages" | "outsideEvents">, copies: SiteEventCopies): string {
  const [own, outside] = [cardsOf(copies), outsideCards(site)];
  const sections = (site.pages ?? []).flatMap((p) => p?.sections ?? []);
  const lists = sections.flatMap((s) => (s?.type === "eventsGrid" ? [listCards(s, own, outside, copies.at)] : []));
  const shown = eventsShown(site, own, copies.at);
  return markOf([
    copies.events.map((e) => [e.eventId, e.featured === true, inOrder(e.head)]),
    // One sold elsewhere is the site's own settings: only its place.
    lists.map((list) => list.map((c) => ("outside" in c ? c.outside : c.eventId))),
    own.map((c) => c.eventId).filter((id) => shown.has(id)),
  ]);
}
