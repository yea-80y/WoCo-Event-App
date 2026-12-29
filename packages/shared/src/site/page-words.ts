/**
 * A page's words as plain HTML, stored inside the published file. The site itself is drawn by
 * script; many crawlers run none, and read only this. It is the page's own text and links,
 * replaced when the site draws itself, never anything a visitor would not see.
 *
 * Organiser text goes straight into HTML here, so every value passes `escapeHtmlAttribute`.
 */
import { escapeHtmlAttribute as esc } from "./render.js";
import { pagePath, pagesWithPaths } from "./page-paths.js";
import { safeHref } from "./safe-href.js";
import type { Page, Section, Site } from "./types.js";

const text = (v: unknown): string => (typeof v === "string" ? v.trim() : "");
const tag = (name: string, v: unknown): string => (text(v) ? `<${name}>${esc(text(v))}</${name}>` : "");

/** The addresses the site has, found once rather than for each link. */
type Paths = ReadonlySet<string>;
const pathsOf = (site: Site, eventPaths?: boolean): Paths => new Set(["", ...pagesWithPaths(site, eventPaths).map((p) => p.path)]);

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
function link(paths: Paths, label: unknown, href: unknown): string {
  if (!text(label)) return "";
  const safe = safeHref(typeof href === "string" ? href : "");
  const slug = safe?.startsWith("#/") ? safe.slice(1).split("?")[0]! : null;
  const path = slug === null ? null : pagePath(slug);
  const known = path !== null && paths.has(path);
  const to = slug === null ? safe : known ? `./${path}` : safe;
  return to ? `<p><a href="${esc(to)}">${esc(text(label))}</a></p>` : tag("p", label);
}

function sectionWords(paths: Paths, s: Section): string {
  switch (s.type) {
    case "hero": return tag("h1", s.heading) + tag("p", s.subheading) + link(paths, s.ctaLabel, s.ctaHref);
    case "richText": return markdown(s.markdown);
    case "gallery": return tag("h2", s.title) + (s.images ?? []).map((i) => tag("p", i?.alt)).join("");
    case "image": return tag("p", s.caption || s.alt);
    case "openingHours": return tag("h2", s.title || "Opening Hours") + (s.rows ?? []).map((r) => tag("p", `${text(r?.day)} ${text(r?.hours)}`)).join("");
    case "map": return tag("h2", s.title) + tag("p", s.label);
    case "layout":
      return (s.rows ?? []).flatMap((r) => r?.columns ?? []).flatMap((c) => c?.items ?? []).map((i) => {
        switch (i?.kind) {
          case "heading": return tag("h2", i.text);
          case "text": return markdown(i.text);
          case "image": return tag("p", i.alt);
          case "button": return link(paths, i.label, i.href);
          case "ticker": return tag("p", (Array.isArray(i.words) ? i.words : []).filter((w) => typeof w === "string").join(", "));
          default: return "";
        }
      }).join("");
    // An events grid, a shop and a form have no words of their own until they load.
    default: return "title" in s ? tag("h2", s.title) : "";
  }
}

export function pageWordsHtml(site: Site, page: Page, eventPaths?: boolean): string {
  const paths = pathsOf(site, eventPaths);
  const nav = (site.nav ?? []).map((n) => link(paths, n?.label, `#${text(n?.pageSlug)}`)).join("");
  const body = (page.sections ?? []).map((s) => sectionWords(paths, s)).join("");
  // Every page has one main heading: its first big one, else its title.
  const h1 = body.includes("<h1>") ? "" : tag("h1", page.slug === "/" ? site.theme.brandName : page.title);
  return `<nav>${nav}</nav><main>${h1}${body}</main>`;
}

/** The start of what a page says, for a description its organiser did not write. */
export function pageExcerpt(site: Site, page: Page, max = 155): string {
  const paths = pathsOf(site);
  const words = (page.sections ?? [])
    .map((s) => sectionWords(paths, s).replace(/<h[12]>.*?<\/h[12]>|<p><a .*?<\/p>/g, "").replace(/<\/p>/g, " ").replace(/<[^>]*>/g, ""))
    .join(" ").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
  if (words.length <= max) return words;
  const cut = words.slice(0, max - 1);
  return `${cut.slice(0, cut.lastIndexOf(" ") > 80 ? cut.lastIndexOf(" ") : cut.length).replace(/[\s,.;:-]+$/, "")}…`;
}
