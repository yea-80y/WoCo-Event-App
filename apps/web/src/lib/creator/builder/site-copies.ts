/** One design in the place of another: somebody else's as one's own, or a new one for a website that is online. */
import { SITE_SCHEMA_VERSION, siteEventsIndexTopic, type Site, type SiteEventEntry } from "@woco/shared";
import { OUTSIDE_EVENTS_MAX } from "@woco/shared/site/outside-events";
import type { SentDesign } from "@woco/shared/site/sent-site";
import { sentSiteKeys } from "@woco/shared/site/sent-site-keys";
import { linkSiteIdOf } from "./prepared-site.js";

const copy = <T>(x: T): T => JSON.parse(JSON.stringify(x)) as T;

/** The id a website somebody sent has in the builder until it is saved: the same link, the same one. */
export const sentDesignId = (secret: string): string => linkSiteIdOf(sentSiteKeys(secret).id);

/** A sent design as a website of its own, nobody's yet. */
export function siteFromSent(design: SentDesign, siteId: string, now = Date.now()): Site {
  return {
    siteId,
    ownerAddress: "0x0",
    schemaVersion: SITE_SCHEMA_VERSION,
    ...design,
    contact: {},
    socials: {},
    eventsIndexTopic: siteEventsIndexTopic(siteId),
    createdAt: now,
    updatedAt: now,
  };
}

/**
 * A new design for a website the person already has online. Everything that makes it that website
 * stays: its address, its events wherever they are sold, how to reach them. Where the new design
 * says nothing, the old one is kept: the logo, the description, where the contact form writes to.
 */
export function inPlaceOf(live: Site, design: Site, now = Date.now()): Site {
  const { siteId, ownerAddress, eventsIndexTopic, createdAt, subEnsLabel, eventNames, contact, socials } = live;
  const next = copy({ ...design, siteId, ownerAddress, eventsIndexTopic, createdAt, contact, socials, subEnsLabel, eventNames, updatedAt: now });
  if (!next.theme.brandName.trim()) next.theme.brandName = live.theme.brandName;
  if (!next.theme.logoSwarmRef && live.theme.logoSwarmRef) next.theme.logoSwarmRef = live.theme.logoSwarmRef;
  if (!next.theme.siteDescription?.trim() && live.theme.siteDescription) next.theme.siteDescription = live.theme.siteDescription;
  const own = live.outsideEvents ?? [];
  const outside = [...own, ...(design.outsideEvents ?? []).filter((e) => !own.some((o) => o.href === e.href))].slice(0, OUTSIDE_EVENTS_MAX);
  if (outside.length > 0) next.outsideEvents = copy(outside);
  const forms = (s: Site) => s.pages.flatMap((p) => p.sections).filter((x) => x.type === "contactForm");
  const to = forms(live).find((f) => f.emailTo.trim())?.emailTo;
  if (to) for (const form of forms(next)) form.emailTo ||= to;
  return next;
}

/** The same design as a website of its own: two online under one address would take it from each other. */
export function asOwnDesign(site: Site, siteId: string): Site {
  const { subEnsLabel: _, eventNames: __, ...design } = copy(site);
  return { ...design, siteId, ownerAddress: "0x0", eventsIndexTopic: siteEventsIndexTopic(siteId) };
}

/** Changes to a website that were kept apart (`asOwnDesign`), on that website again: all of them, under what makes it that website. */
export function backOnto(live: Site, own: Site, now = Date.now()): Site {
  const { siteId, ownerAddress, eventsIndexTopic, subEnsLabel, eventNames } = live;
  return copy({ ...own, siteId, ownerAddress, eventsIndexTopic, subEnsLabel, eventNames, updatedAt: now });
}

export const eventIds = (events: readonly SiteEventEntry[]): string[] => events.map((e) => e.eventId);

/**
 * Events on the website that this design never held: publishing it must not take them off. `seen`:
 * the ids that were online when it last looked, so one the person took off here stays off. Ids and
 * not times, because another device may have another clock.
 */
export const eventsAddedSince = (mine: readonly SiteEventEntry[], online: readonly SiteEventEntry[], seen: readonly string[]): SiteEventEntry[] =>
  online.filter((e) => !seen.includes(e.eventId) && !mine.some((m) => m.eventId === e.eventId));
