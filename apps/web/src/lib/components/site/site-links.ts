import { canonicalPageUrl, eventAddresses, eventCodeAt, pagePath, pagesWithPaths, type Site } from "@woco/shared";

/**
 * Links between a published site's pages. A site published with a file per page names the one it
 * is in `<meta name="woco-page">` (shared `site/page-html.ts`); there a page is a real address
 * (`/whats-on`). Everywhere else - the builder's preview, sites published before - it is `#/whats-on`.
 * Organisers' links are stored as `#/…` either way.
 *
 * A link here is always written out in full from the site's root: a page can be open at an address
 * two levels down (`/events/…`), where `./` and `#/` would mean somewhere else.
 */
const site = (): Site | undefined => window.SITE_CONFIG?.site as Site | undefined;

export const hasPageAddresses = (): boolean =>
  document.querySelector<HTMLMetaElement>('meta[name="woco-page"]')?.content.startsWith("/") ?? false;

/**
 * Where the site starts: `/` on a domain or a name, `/bzz/…/` on a gateway. The script in
 * multi-site.html has the same rule: a page's files are linked as `./assets/…`, and a page can be
 * opened deeper than the root - an event at `/events/…`, a slash too many (`/about/`), or any unknown
 * address, which gateways answer with the home page.
 */
export const siteRoot = (): string => new URL(/^\/bzz\/[^/]+\//.exec(window.location.pathname)?.[0] ?? "/", window.location.href).href;

/** The address below the site's root, without its slashes: "" at home, `events/summer-party-1a2b3c4d`. */
function addressPath(): string {
  const path = window.location.pathname.slice(new URL(siteRoot()).pathname.length);
  let from = 0;
  let to = path.length;
  // Counted, not matched: a pattern for the slashes at the end takes the square of a long run of them.
  while (from < to && path[from] === "/") from++;
  while (to > from && path[to - 1] === "/") to--;
  return path.slice(from, to);
}

/** The file a page is stored as ("" = home), or null when this site has none for it. */
export function pageFile(slug: string): string | null {
  const path = pagePath(slug);
  if (path === null || !hasPageAddresses()) return null;
  return path === "" || pagesWithPaths(site() ?? { pages: [] }).some((p) => p.path === path) ? path : null;
}

/** The address of an event of this site, or null when it has none. Found once: every link of a list asks. */
export function eventFile(eventId: string): string | null {
  const names = hasPageAddresses() ? site()?.eventNames : undefined;
  if (!names) return null;
  if (events?.names !== names) events = { names, at: eventAddresses(names) };
  return events.at.get(eventId) ?? null;
}
let events: { names: NonNullable<Site["eventNames"]>; at: ReadonlyMap<string, string> } | undefined;

/** What an event's page calls its own address, as at publish: null for none, undefined when it is no page. */
export function eventCanonical(eventId: string): string | null | undefined {
  const file = eventFile(eventId);
  return file === null ? undefined : (canonicalPageUrl(site()?.subEnsLabel, file) ?? null);
}

export const pageUrl = (file: string): string => siteRoot() + file;

/** A stored link as this site should show it. */
export function siteLink(href: string): string {
  if (!href.startsWith("#/") || !hasPageAddresses()) return href;
  const event = /^#\/events\/([^/?]+)$/.exec(href);
  return pageUrl((event ? eventFile(event[1]!) : pageFile(href.slice(1))) ?? href);
}

/** Whether a full address is one this site draws itself, without loading a page again. */
export function isSiteAddress(href: string): boolean {
  const root = siteRoot();
  if (!hasPageAddresses() || !href.startsWith(root)) return false;
  const rest = href.slice(root.length);
  return rest.startsWith("#/") || pageFile(`/${rest}`) !== null || eventCodeAt(rest) !== null;
}

/** The page that lists the site's events: `/events`, else the first other page with an events grid, else home. */
export function eventsPageSlug(): string {
  const pages = site()?.pages ?? [];
  if (pages.some((p) => p.slug === "/events")) return "/events";
  return pages.find((p) => p.slug !== "/" && p.sections?.some((s) => s.type === "eventsGrid"))?.slug ?? "/";
}

/** The page named by the address itself, or null when it names none of this site's. */
export function slugAtAddress(): string | null {
  const slug = `/${addressPath()}`;
  if (pageFile(slug) !== null) return slug;
  return slug === "/events" ? eventsPageSlug() : null;
}

/** The code of the event the address names, if it names one. */
export const eventCodeAtAddress = (): string | null => eventCodeAt(addressPath());
