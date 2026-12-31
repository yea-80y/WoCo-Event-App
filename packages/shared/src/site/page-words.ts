/**
 * A page's words as plain HTML, stored inside the published file. The site itself is drawn by
 * script; many crawlers run none, and read only this. It is the page's own text and links,
 * replaced when the site draws itself, never anything a visitor would not see.
 *
 * Organiser text goes straight into HTML here, so every value passes `escapeHtmlAttribute`.
 */
import { escapeHtmlAttribute as esc } from "./render.js";
import { eventAddresses } from "./event-paths.js";
import { listCards, type EventCard } from "./events-grid.js";
import { outsideCards, type OutsideCard } from "./outside-events.js";
import { pagePath, pagesWithPaths, SITE_HTML_MAX_BYTES } from "./page-paths.js";
import { safeHref } from "./safe-href.js";
import type { Page, Section, Site } from "./types.js";

const text = (v: unknown): string => (typeof v === "string" ? v.trim() : "");
const tag = (name: string, v: unknown): string => (text(v) ? `<${name}>${esc(text(v))}</${name}>` : "");

/** The site's events as it is published, each with the words its lists say of it. */
export interface ListedEvents { at: number; cards: readonly (EventCard & { when: string })[] }

/** What the words of a page are made with: the addresses the site has, found once, and its events. */
interface Around { paths: ReadonlySet<string>; eventAt: ReadonlyMap<string, string>; events?: ListedEvents; outside: readonly OutsideCard[] }
const around = (site: Site, eventPaths?: boolean, events?: ListedEvents): Around =>
  ({ paths: new Set(["", ...pagesWithPaths(site, eventPaths).map((p) => p.path)]), eventAt: eventAddresses(site.eventNames), events, outside: events ? outsideCards(site) : [] });

/**
 * Markdown marks removed; the words of a link are kept. The server runs this on organisers' text,
 * so no pattern here may start again inside what it has already read: a link's words hold no "["
 * and its address no "(", or a long run of either would take time that grows with its square.
 */
const plain = (s: string): string =>
  s.replace(/!?\[([^[\]]*)\]\([^()]*\)/g, "$1").replace(/[*_`~]+/g, "").replace(/\s+/g, " ").trim();

/** Line by line, for the same reason. */
function markdown(source: unknown): string {
  let html = "";
  let words: string[] = [];
  const flush = () => { html += tag("p", plain(words.join(" "))); words = []; };
  for (const raw of text(source).split(/[\n\r\u2028\u2029]/)) {
    const line = raw.trim();
    const heading = /^#{1,6}\s/.exec(line);
    if (!line || heading) flush();
    if (heading) html += tag("h2", plain(line.slice(heading[0].length)));
    else if (line) words.push(line.replace(/^(?:[-*+>]|\d{1,9}\.)\s/, ""));
  }
  flush();
  return html;
}

/** A `#/page` link as the page's address, an outside one as it is, anything unsafe as words only. */
function link({ paths }: Around, label: unknown, href: unknown): string {
  if (!text(label)) return "";
  const safe = safeHref(typeof href === "string" ? href : "");
  const slug = safe?.startsWith("#/") ? safe.slice(1).split("?")[0]! : null;
  const path = slug === null ? null : pagePath(slug);
  const known = path !== null && paths.has(path);
  const to = slug === null ? safe : known ? `./${path}` : safe;
  return to ? `<p><a href="${esc(to)}">${esc(text(label))}</a></p>` : tag("p", label);
}

/** An event in a list: its name, leading to its own page or to where it is sold, and what the list's card says of it. */
function listed({ eventAt }: Around, e: ListedEvents["cards"][number] | OutsideCard): string {
  if ("outside" in e) return `<h3><a href="${esc(e.href)}">${esc(e.title)}</a></h3>${tag("p", [e.when, e.location].filter(Boolean).join(" - "))}`;
  const path = eventAt.get(e.eventId);
  const title = path ? `<a href="./${esc(path)}">${esc(e.title)}</a>` : esc(e.title);
  return `<h3>${title}</h3>${tag("p", [e.when, e.location, e.price].filter(Boolean).join(" - "))}`;
}

function sectionWords(a: Around, s: Section): string {
  // A photo's description is for its photo: without one, nobody sees the box or its words.
  const photo = (ref: unknown, words: unknown): string => (a.events && !text(ref) ? "" : tag("p", words));
  switch (s.type) {
    case "hero": return tag("h1", s.heading) + tag("p", s.subheading) + link(a, s.ctaLabel, s.ctaHref);
    case "richText": return markdown(s.markdown);
    case "gallery": return tag("h2", s.title) + (s.images ?? []).map((i) => photo(i?.ref, i?.alt)).join("");
    case "image": return photo(s.ref, s.caption || s.alt);
    case "openingHours": return tag("h2", s.title || "Opening Hours") + (s.rows ?? []).map((r) => tag("p", `${text(r?.day)} ${text(r?.hours)}`)).join("");
    case "map": return tag("h2", s.title) + tag("p", s.label);
    case "layout":
      return (s.rows ?? []).flatMap((r) => r?.columns ?? []).flatMap((c) => c?.items ?? []).map((i) => {
        switch (i?.kind) {
          case "heading": return tag("h2", i.text);
          case "text": return markdown(i.text);
          case "image": return photo(i.ref, i.alt);
          case "button": return link(a, i.label, i.href);
          case "ticker": return tag("p", (Array.isArray(i.words) ? i.words : []).filter((w) => typeof w === "string").join(", "));
          default: return "";
        }
      }).join("");
    case "eventsGrid": return tag("h2", s.title) + (a.events ? listCards(s, a.events.cards, a.outside, a.events.at) : []).map((e) => listed(a, e)).join("");
    case "featuredEvent": return tag("h2", s.title) + (a.events?.cards ?? []).filter((e) => e.eventId === s.eventId).map((e) => listed(a, e)).join("");
    // A shop and a form have no words of their own until they load.
    default: return "title" in s ? tag("h2", s.title) : "";
  }
}

const navWords = (site: Site, a: Around): string =>
  `<nav>${(site.nav ?? []).map((n) => link(a, n?.label, `#${text(n?.pageSlug)}`)).join("")}</nav>`;

/** The site's menu as links, for a file that is no page of its own (event-file.ts). */
export const siteNavHtml = (site: Site): string => navWords(site, around(site, true));

export function pageWordsHtml(site: Site, page: Page, eventPaths?: boolean, events?: ListedEvents): string {
  const a = around(site, eventPaths, events);
  let body = "";
  for (const s of page.sections ?? []) {
    body += sectionWords(a, s);
    // Each list may repeat every event the site has: stop once no file can hold them.
    if (events && body.length > SITE_HTML_MAX_BYTES) throw new Error("site is too large to publish");
  }
  // Every page has one main heading: its first big one, else its title.
  const h1 = body.includes("<h1>") ? "" : tag("h1", page.slug === "/" ? site.theme.brandName : page.title);
  return `${navWords(site, a)}<main>${h1}${body}</main>`;
}

/** Headings and buttons. Each match ends at the next "<", which is always a tag of ours: the organiser's own are escaped. */
const NOT_PROSE = /<h[12]>[^<\n\r\u2028\u2029]*<\/h[12]>|<p><a [^<\n\r\u2028\u2029]*<\/a><\/p>/g;
const withoutTags = (html: string): string => html.split("<").map((part, i) => (i ? part.slice(part.indexOf(">") + 1) : part)).join("");

/** The start of what a page says, for a description its organiser did not write. */
export function pageExcerpt(site: Site, page: Page, max = 155, events?: ListedEvents): string {
  const a = around(site, true, events);
  let words = "";
  for (const s of page.sections ?? []) {
    if (words.length > max) break;
    words = `${words} ${withoutTags(sectionWords(a, s).replace(NOT_PROSE, "").replace(/<\/h3>/g, ": ").replace(/<\/p>/g, " "))
      .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&")}`.replace(/\s+/g, " ").trim();
  }
  if (words.length <= max) return words;
  const cut = words.slice(0, max - 1);
  return `${cut.slice(0, cut.lastIndexOf(" ") > 80 ? cut.lastIndexOf(" ") : cut.length).replace(/[\s,.;:-]+$/, "")}…`;
}
