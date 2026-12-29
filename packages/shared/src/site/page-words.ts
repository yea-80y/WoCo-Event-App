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

/** Markdown marks removed; the words of a link are kept. */
const plain = (s: string): string =>
  s.replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/[*_`~]+/g, "").replace(/\s+/g, " ").trim();

function markdown(source: unknown): string {
  return text(source).split(/\n\s*\n|\n(?=#{1,6}\s)|(?<=^#{1,6}\s.*)\n/m).map((block) => {
    const heading = /^#{1,6}\s+(.*)$/.exec(block.trim());
    return heading ? tag("h2", plain(heading[1]!)) : tag("p", plain(block.replace(/^\s*(?:[-*+]|\d+\.|>)\s+/gm, "")));
  }).join("");
}

/** A `#/page` link as the page's address, an outside one as it is, anything unsafe as words only. */
function link(site: Site, label: unknown, href: unknown): string {
  if (!text(label)) return "";
  const safe = safeHref(typeof href === "string" ? href : "");
  const slug = safe?.startsWith("#/") ? safe.slice(1).split("?")[0]! : null;
  const path = slug === null ? null : pagePath(slug);
  const known = path !== null && (path === "" || pagesWithPaths(site).some((p) => p.path === path));
  const to = slug === null ? safe : known ? `./${path}` : safe;
  return to ? `<p><a href="${esc(to)}">${esc(text(label))}</a></p>` : tag("p", label);
}

function sectionWords(site: Site, s: Section): string {
  switch (s.type) {
    case "hero": return tag("h1", s.heading) + tag("p", s.subheading) + link(site, s.ctaLabel, s.ctaHref);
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
          case "button": return link(site, i.label, i.href);
          case "ticker": return tag("p", (Array.isArray(i.words) ? i.words : []).filter((w) => typeof w === "string").join(", "));
          default: return "";
        }
      }).join("");
    // An events grid, a shop and a form have no words of their own until they load.
    default: return "title" in s ? tag("h2", s.title) : "";
  }
}

export function pageWordsHtml(site: Site, page: Page): string {
  const nav = (site.nav ?? []).map((n) => link(site, n?.label, `#${text(n?.pageSlug)}`)).join("");
  const body = (page.sections ?? []).map((s) => sectionWords(site, s)).join("");
  // Every page has one main heading: its first big one, else its title.
  const h1 = body.includes("<h1>") ? "" : tag("h1", page.slug === "/" ? site.theme.brandName : page.title);
  return `<nav>${nav}</nav><main>${h1}${body}</main>`;
}

/** The start of what a page says, for a description its organiser did not write. */
export function pageExcerpt(site: Site, page: Page, max = 155): string {
  const words = (page.sections ?? [])
    .map((s) => sectionWords(site, s).replace(/<h[12]>.*?<\/h[12]>|<p><a .*?<\/p>/g, "").replace(/<\/p>/g, " ").replace(/<[^>]*>/g, ""))
    .join(" ").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
  if (words.length <= max) return words;
  const cut = words.slice(0, max - 1);
  return `${cut.slice(0, cut.lastIndexOf(" ") > 80 ? cut.lastIndexOf(" ") : cut.length).replace(/[\s,.;:-]+$/, "")}…`;
}
