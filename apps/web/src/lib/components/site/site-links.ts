import { pagePath, pagesWithPaths, type Site } from "@woco/shared";

/**
 * Links between a published site's pages. A site published with a file per page names the one it
 * is in `<meta name="woco-page">` (shared `site/page-html.ts`); there a page is a real address
 * (`./whats-on`). Everywhere else - the builder's preview, sites published before - it is `#/whats-on`.
 * Organisers' links are stored as `#/…` either way.
 */
const site = (): Site | undefined => window.SITE_CONFIG?.site as Site | undefined;

export const hasPageAddresses = (): boolean =>
  document.querySelector<HTMLMetaElement>('meta[name="woco-page"]')?.content.startsWith("/") ?? false;

/** The file a page is stored as ("" = home), or null when this site has none for it. */
export function pageFile(slug: string): string | null {
  const path = pagePath(slug);
  if (path === null || !hasPageAddresses()) return null;
  return path === "" || pagesWithPaths(site() ?? { pages: [] }).some((p) => p.path === path) ? path : null;
}

/** A stored link as this site should show it. */
export function siteLink(href: string): string {
  const file = href.startsWith("#/") ? pageFile(href.slice(1)) : null;
  return file === null ? href : `./${file}`;
}

/** The page named by the address itself; one that is not a page of the site opens home. */
export function slugAtAddress(): string {
  const slug = `/${window.location.pathname.split("/").pop() ?? ""}`;
  return pageFile(slug) ? slug : "/";
}

/** Every page is one level down, so "./" is the site's root from any of them. */
export const pageUrl = (file: string): string => new URL(`./${file}`, window.location.href.split(/[?#]/)[0]).href;
