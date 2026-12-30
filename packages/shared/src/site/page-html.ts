/** One published page's HTML: its own title, description, canonical and words (page-words.ts). */
import { deployHeadLines, escapeHtmlAttribute, injectBeforeHeadClose, siteConfigScript, withDocumentTitle, type PageHead } from "./render.js";
import { SITE_EVENTS_FILE } from "./events-grid.js";
import { PAGE_PATHS_MARK, pagesWithPaths } from "./page-paths.js";
import { pageExcerpt, pageWordsHtml, type ListedEvents } from "./page-words.js";
import type { Page, Site } from "./types.js";

export const SITE_CONFIG_FILE = "site-config.js";
/** Where a runtime template draws itself, and where the words it replaces are put. */
export const APP_ROOT = '<div id="app"></div>';

/** Home first, then every page with an address of its own. */
export function sitePages(site: Site, eventPaths = true): { path: string; page: Page }[] {
  const home = site.pages?.find((p) => p?.slug === "/") ?? { slug: "/", title: "", sections: [] };
  return [{ path: "", page: home }, ...pagesWithPaths(site, eventPaths)];
}

/**
 * A site's template with what one file of it shows, where it is and what it says of itself.
 * Replacer functions throughout: organiser text would be read as a pattern in a string one.
 */
export function fillTemplate(input: { template: string; site: Site; gatewayUrl: string; head: PageHead; scripts: string; words: string }): string {
  const { template, site, head } = input;
  if (!template.includes(APP_ROOT)) throw new Error("site runtime: the template has nowhere for the page");
  const html = template
    .replace(PAGE_PATHS_MARK, () => `<meta name="woco-page" content="/${escapeHtmlAttribute(head.path)}">`)
    .replace(APP_ROOT, () => `<div id="app">${input.words}</div>`);
  const titled = withDocumentTitle(injectBeforeHeadClose(html, `  ${input.scripts}`), escapeHtmlAttribute(head.title));
  return injectBeforeHeadClose(titled, deployHeadLines(site, input.gatewayUrl, head));
}

export const siteBrand = (site: Site): string => site.theme.brandName?.trim() || "WoCo Site";
/** "What's On | Acme Pub", or the name alone when it says so already. */
export const withBrand = (name: string, brand: string): string => (name.includes(brand) ? name : `${name} | ${brand}`);
/** Kept out of sight while the site draws itself over it; read as it is where no script runs. */
export const HIDDEN_WORDS = `<style>.js .page-words{visibility:hidden}</style><script>document.documentElement.classList.add("js")</script>`;

/** `events`: the site's own, when it is published with them; its lists then have words too. */
export function renderPageHtml(input: { template: string; config: unknown; site: Site; gatewayUrl: string; path: string; page: Page; eventPaths?: boolean; events?: ListedEvents }): string {
  const { site, path, page, events } = input;
  const brand = siteBrand(site);
  const name = page.title?.trim();
  const title = !path || !name ? brand : withBrand(name, brand);
  const description = page.metaDescription?.trim() || (path ? "" : site.theme.siteDescription?.trim()) || pageExcerpt(site, page, undefined, events);
  // Asked for with the page itself, so its events are there by the time the site draws them.
  const lists = events && page.sections?.some((s) => s?.type === "eventsGrid" || s?.type === "featuredEvent");
  return fillTemplate({
    template: input.template, site, gatewayUrl: input.gatewayUrl, head: { title, description, path },
    scripts: `${path ? `<script src="./${SITE_CONFIG_FILE}"></script>` : siteConfigScript(input.config)}` +
      (lists ? `\n  <link rel="preload" as="fetch" crossorigin href="./${SITE_EVENTS_FILE}">` : ""),
    words: `${HIDDEN_WORDS}<div class="page-words">${pageWordsHtml(site, page, input.eventPaths, events)}</div>`,
  });
}
