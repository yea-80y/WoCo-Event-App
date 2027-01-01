/**
 * From a website link to a design in the builder, and from the design back to what a person
 * still has to see to. The list is worked out from the design as it is now, never from the
 * link: filling a photo in or changing a button takes it off.
 */
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";
import { outsideCards, outsideStartsAt, SITE_SCHEMA_VERSION, siteEventsIndexTopic, type LayoutItem, type Site, type SiteEventEntry } from "@woco/shared";
import type { PreparedSite } from "@woco/shared/site/site-link";
import type { SiteLinkOrigin } from "./site-drafts.js";

const LINK_ID = "link-";
/** A design still under the id its link gave it: never saved to WoCo. */
export const isLinkSiteId = (siteId: string): boolean => siteId.startsWith(LINK_ID);

/** The same link always means the same design, however it was written out or decorated on the way. */
export function linkSiteId(prepared: PreparedSite): string {
  const { unread: _, ...said } = prepared;
  return linkSiteIdOf(JSON.stringify(said));
}
/** The id of a design from whatever tells one link from another. */
export const linkSiteIdOf = (said: string): string => `${LINK_ID}${bytesToHex(sha256(utf8ToBytes(said))).slice(0, 24)}`;

export function siteFromLink(prepared: PreparedSite, siteId: string, now = Date.now()): Site {
  return {
    siteId,
    ownerAddress: "0x0",
    templateId: "clean-modern-v1",
    schemaVersion: SITE_SCHEMA_VERSION,
    theme: prepared.theme,
    nav: prepared.nav,
    pages: prepared.pages,
    ...(prepared.outsideEvents ? { outsideEvents: prepared.outsideEvents.map((e) => ({ ...e, at: outsideStartsAt(e.starts) ?? undefined })) } : {}),
    contact: {},
    socials: {},
    eventsIndexTopic: siteEventsIndexTopic(siteId),
    createdAt: now,
    updatedAt: now,
  };
}

export const linkOriginOf = (from: { unread: string[]; sent?: true }, site: Site): SiteLinkOrigin => ({
  unread: from.unread,
  outside: [...new Set(outsideLinks(site).map((l) => l.href))],
  hidden: false,
  ...(from.sent ? { sent: true as const } : {}),
});

function* partsOf(site: Site): Generator<{ item: LayoutItem; section: string; page: string }> {
  for (const page of site.pages) for (const s of page.sections) {
    if (s.type === "layout") for (const row of s.rows) for (const col of row.columns) for (const item of col.items) yield { item, section: s.id, page: page.title };
  }
}

export interface OutsideLink { label: string; href: string }

/** The buttons and events that leave the site, each once: a "Follow us" on every page is one thing to check. */
export function outsideLinks(site: Site): OutsideLink[] {
  const out: OutsideLink[] = [];
  for (const { item } of partsOf(site)) if (item.kind === "button" && item.href && !item.href.startsWith("#")) out.push({ label: item.label, href: item.href });
  for (const page of site.pages) for (const s of page.sections) {
    if (s.type === "hero" && s.ctaHref && !s.ctaHref.startsWith("#")) out.push({ label: s.ctaLabel ?? "", href: s.ctaHref });
  }
  for (const e of outsideCards(site)) out.push({ label: e.title, href: e.href });
  return out.filter((l, i) => out.findIndex((o) => o.href === l.href && o.label === l.label) === i);
}

/** The part of an address that says whose it is. */
export function addressOwner(href: string): string {
  try {
    const url = new URL(href);
    return url.host || url.pathname;
  } catch {
    return href;
  }
}

/** The same links under whose address each is: a venue's seventeen events are three or four sites to know. */
export function linksByOwner(links: readonly OutsideLink[]): { owner: string; links: OutsideLink[] }[] {
  const owners = new Map<string, OutsideLink[]>();
  for (const l of links) {
    const owner = addressOwner(l.href) || l.href;
    owners.set(owner, [...(owners.get(owner) ?? []), l]);
  }
  return [...owners].map(([owner, of]) => ({ owner, links: of }));
}

/**
 * The buttons that still lead somewhere the link chose and nobody has agreed to. Told by whose
 * address it is, not by the whole of it, which editing on the page may write another way.
 */
export function linksToAgree(site: Site, origin: SiteLinkOrigin | null): OutsideLink[] {
  if (!origin || origin.outside.length === 0) return [];
  const asked = new Set(origin.outside.map(addressOwner));
  return outsideLinks(site).filter((l) => asked.has(addressOwner(l.href)));
}

/** What is still asked about once `shown` is agreed to: a site that was not in front of the person is one they have not agreed to. */
export function afterAgreeing(origin: SiteLinkOrigin, shown: readonly OutsideLink[]): string[] {
  const agreed = new Set(shown.map((l) => addressOwner(l.href)));
  return origin.outside.filter((href) => !agreed.has(addressOwner(href)));
}

/** Where in the builder something is seen to: a tab, or one section's settings. */
export type Place = { tab: "brand" | "events" | "pages"; elsewhere?: true } | { section: string; item?: string };
/** `quote`: words of the design's own, shown apart from ours. */
export interface ToDo { text: string; quote?: string; place: Place; /** Nothing in the design shows it was seen to: the person says so. */ check?: string }

/** A box on a page that waits for a photo, and the words that say which. */
export interface PhotoBox { item: string; section: string; page: string; words: string }

/** The pictures the design still waits for. */
export function picturesLeft(site: Site): { logo: boolean; boxes: PhotoBox[] } {
  return {
    logo: !site.theme.logoSwarmRef,
    boxes: [...partsOf(site)].flatMap(({ item, section, page }) => (item.kind === "image" && !item.ref ? [{ item: item.id, section, page, words: item.alt }] : [])),
  };
}

export function leftToDo(site: Site, events: readonly SiteEventEntry[], seen: readonly string[] = []): ToDo[] {
  const todo: ToDo[] = [];
  if (!site.theme.brandName.trim()) todo.push({ text: "Give your website a name.", place: { tab: "brand" } });
  // On no page of the website, so looking through the pages does not show it.
  const description = site.theme.siteDescription?.trim();
  if (description) todo.push({ text: "Check how search results and shared links describe your website:", quote: description, place: { tab: "brand" }, check: "about" });
  const unlisted = site.pages.filter((p) => p.slug !== "/" && !site.nav.some((n) => n.pageSlug === p.slug && n.label.trim()));
  if (unlisted.length > 0) todo.push({ text: `Look at the ${unlisted.length === 1 ? "page that is" : "pages that are"} not in your menu:`, quote: unlisted.map((p) => p.title || p.slug).join(", "), place: { tab: "pages" }, check: "unlisted" });
  const parts = [...partsOf(site)];
  for (const { item, section } of parts) {
    if (item.kind === "button" && !item.href) todo.push({ text: `Choose where the “${item.label}” button goes.`, place: { section } });
  }
  const sections = site.pages.flatMap((p) => p.sections);
  for (const s of sections) if (s.type === "gallery" && s.images.length === 0) todo.push({ text: s.title ? `Add the photos for “${s.title}”.` : "Add the photos for your gallery.", place: { section: s.id } });
  const contact = sections.find((s) => s.type === "contactForm");
  // Only the first form's address is used (server, contactFormAddress).
  if (contact?.type === "contactForm" && !contact.emailTo.trim()) todo.push({ text: "Say which email address your contact form sends to.", place: { section: contact.id } });
  const elsewhere = outsideCards(site).length;
  if (elsewhere > 0) todo.push({ text: `Check the date and address of ${elsewhere === 1 ? "the event" : `the ${elsewhere} events`} sold on other sites, and add ${elsewhere === 1 ? "its picture" : "their pictures"}. ${elsewhere === 1 ? "It can stay" : "They can stay"} on sale there, or be sold on WoCo instead.`, place: { tab: "events", elsewhere: true }, check: "elsewhere" });
  if (events.length === 0 && elsewhere === 0 && sections.some((s) => s.type === "eventsGrid")) todo.push({ text: "Add your events: WoCo reads them from your old website, or you pick ones made here. Any on sale somewhere else can stay there, or be sold on WoCo instead.", place: { tab: "events", elsewhere: true }, check: "events" });
  const hours = sections.find((s) => s.type === "openingHours");
  if (hours) todo.push({ text: "Check your opening hours.", place: { section: hours.id }, check: "hours" });
  return todo.filter((t) => !t.check || !seen.includes(t.check));
}
