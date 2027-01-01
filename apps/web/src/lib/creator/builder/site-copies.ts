/** One design in the place of another: somebody else's as one's own, or a new one for a website that is online. */
import { SITE_SCHEMA_VERSION, siteEventsIndexTopic, type Site, type SiteEventEntry } from "@woco/shared";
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
 * stays: its address, its WoCo events and their addresses, how to reach them. Where the new
 * design says nothing, the old one is kept: the logo, the events sold elsewhere, where the
 * contact form writes to.
 */
export function inPlaceOf(live: Site, design: Site, now = Date.now()): Site {
  const { siteId, ownerAddress, eventsIndexTopic, createdAt, subEnsLabel, eventNames, contact, socials } = live;
  const next = copy({ ...design, siteId, ownerAddress, eventsIndexTopic, createdAt, contact, socials, subEnsLabel, eventNames, updatedAt: now });
  if (!next.theme.brandName.trim()) next.theme.brandName = live.theme.brandName;
  if (!next.theme.logoSwarmRef && live.theme.logoSwarmRef) next.theme.logoSwarmRef = live.theme.logoSwarmRef;
  if (!next.outsideEvents?.length && live.outsideEvents?.length) next.outsideEvents = copy(live.outsideEvents);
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

/** Events put on the website since a design kept here was last changed: publishing it must not take them off again. */
export const eventsAddedSince = (mine: readonly SiteEventEntry[], online: readonly SiteEventEntry[], since: number): SiteEventEntry[] =>
  online.filter((e) => e.addedAt > since && !mine.some((m) => m.eventId === e.eventId));
