/** One published page's HTML: its own title, description, canonical and words (page-words.ts). */
import { deployHeadLines, escapeHtmlAttribute, injectBeforeHeadClose, siteConfigScript, withDocumentTitle } from "./render.js";
import { PAGE_PATHS_MARK, pagesWithPaths } from "./page-paths.js";
import { pageExcerpt, pageWordsHtml } from "./page-words.js";
import type { Page, Site } from "./types.js";

export const SITE_CONFIG_FILE = "site-config.js";
/** Where a runtime template draws itself, and where the words it replaces are put. */
export const APP_ROOT = '<div id="app"></div>';

/** Home first, then every page with an address of its own. */
export function sitePages(site: Site, eventPaths = true): { path: string; page: Page }[] {
  const home = site.pages?.find((p) => p?.slug === "/") ?? { slug: "/", title: "", sections: [] };
  return [{ path: "", page: home }, ...pagesWithPaths(site, eventPaths)];
}

export function renderPageHtml(input: { template: string; config: unknown; site: Site; gatewayUrl: string; path: string; page: Page; eventPaths?: boolean }): string {
  const { site, path, page, template } = input;
  if (!template.includes(APP_ROOT)) throw new Error("site runtime: the template has nowhere for the page");
  const brand = site.theme.brandName?.trim() || "WoCo Site";
  const name = page.title?.trim();
  const title = !path || !name ? brand : name.includes(brand) ? name : `${name} | ${brand}`;
  const description = page.metaDescription?.trim() || (path ? "" : site.theme.siteDescription?.trim()) || pageExcerpt(site, page);

  // Kept out of sight while the site draws itself over it; read as it is where no script runs.
  const words = `<style>.js .page-words{visibility:hidden}</style><script>document.documentElement.classList.add("js")</script><div class="page-words">${pageWordsHtml(site, page, input.eventPaths)}</div>`;
  // Replacer functions throughout: organiser text would be read as a pattern in a string one.
  const html = template
    .replace(PAGE_PATHS_MARK, () => `<meta name="woco-page" content="/${escapeHtmlAttribute(path)}">`)
    .replace(APP_ROOT, () => `<div id="app">${words}</div>`);
  const config = path ? `<script src="./${SITE_CONFIG_FILE}"></script>` : siteConfigScript(input.config);
  const titled = withDocumentTitle(injectBeforeHeadClose(html, `  ${config}`), escapeHtmlAttribute(title));
  return injectBeforeHeadClose(titled, deployHeadLines(site, input.gatewayUrl, { title, description, path }));
}
