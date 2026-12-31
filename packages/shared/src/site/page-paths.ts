/**
 * The real address of each page of a published site: `/whats-on` is stored as the file
 * `whats-on` beside the home page. Search engines drop everything after a `#`, so without
 * these a whole site is one address to them.
 *
 * One level only: a page's files are linked as `./assets/…`, which resolves to the same place
 * from every one-level address, on a domain, a name or a gateway path alike.
 */
import { addressWords } from "./event-paths.js";
import type { Page, Site } from "./types.js";

/** Names the site's own files and `#/` routes use, now or soon. */
const RESERVED = new Set(["assets", "icons", "bzz", "bytes", "api", "event", "shop", "product", "products", "privacy-notice"]);
const PATH_MAX = 80;
/** Pages past this stay `#/` pages: it bounds what one publish stores. */
export const SITE_PAGES_MAX = 100;
/** Most lists of events a site can be built with. Each can hold every event it has. */
export const SITE_EVENT_LISTS_MAX = 100;
/** One file of a site at most: one intermediate chunk, the most a `/bytes` tree here may span (bytes-tree.ts). */
export const SITE_HTML_MAX_BYTES = 128 * 4096;

/** What marks a runtime release that can open a site at its page addresses (multi-site.html). */
export const PAGE_PATHS_MARK = '<meta name="woco-page" content="">';
/** What marks one that can also open `/events` and the event addresses below it (event-paths.ts). */
export const EVENT_PATHS_MARK = '<meta name="woco-event" content="">';
/** What marks one that can draw an event from a file of its own below `/events/` (event-file.ts). */
export const EVENT_FILES_MARK = '<meta name="woco-event-file" content="">';

/** The file a page's slug is stored as, "" for home, null when it can only be a `#/` page. */
export function pagePath(slug: string): string | null {
  if (slug === "/") return "";
  const name = slug.startsWith("/") ? slug.slice(1) : slug;
  return name.length <= PATH_MAX && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name) && !RESERVED.has(name) ? name : null;
}

/**
 * Every page with an address of its own, home excluded; the first of two that share one keeps it.
 * Without `eventPaths`, `/events` stays a `#/` page, as apps and runtimes from before it have it.
 */
export function pagesWithPaths(site: Pick<Site, "pages">, eventPaths = true): { path: string; page: Page }[] {
  const seen = new Set<string>();
  const out: { path: string; page: Page }[] = [];
  for (const page of site.pages ?? []) {
    const path = typeof page?.slug === "string" ? pagePath(page.slug) : null;
    if (!path || seen.has(path) || out.length >= SITE_PAGES_MAX || (path === "events" && !eventPaths)) continue;
    seen.add(path);
    out.push({ path, page });
  }
  return out;
}

/** A new page's slug from its title: never home's, a reserved one or one already taken. */
export function newPageSlug(title: string, taken: Iterable<string>): string {
  const used = new Set(taken);
  const words = addressWords(title) || "page";
  const base = pagePath(`/${words}`) ? words : `${words}-page`;
  for (let n = 1; ; n++) {
    const slug = `/${base}${n > 1 ? `-${n}` : ""}`;
    if (!used.has(slug)) return slug;
  }
}
