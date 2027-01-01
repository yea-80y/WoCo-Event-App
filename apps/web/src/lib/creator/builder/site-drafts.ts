import { siteEventsIndexTopic, type Site, type SiteEventEntry } from "@woco/shared";

/**
 * Unpublished websites, kept in this browser only. Anyone can design before Stripe is
 * verified (owner 2026-12-28) and the server stores nothing until it is, so this copy is
 * the only one: each site has its own entry, and starting or opening another never
 * replaces it. Entries are filed per account, so the next person on a shared device
 * does not see them. A design made signed out goes to the account that signs in next.
 */
export interface SiteDraft {
  site: Site;
  events: SiteEventEntry[];
  updatedAt: number;
  /** Set while a design that came from a link still has its list to go through. */
  link?: SiteLinkOrigin;
  /** Ids of the events last seen on the website as it is online: another one there was put on since. */
  online?: string[];
}

/** What a design filled in from a link remembers of it. */
export interface SiteLinkOrigin {
  unread: string[];
  /** Addresses outside the site that came with it and nobody has agreed to yet. */
  outside: string[];
  /** The list was put away; an address still to be agreed to brings it back. */
  hidden: boolean;
  /** Which of the things only to look over (ToDo.check) the person has said are done. */
  seen?: string[];
  /** Somebody sent the whole website, pictures included; else an AI wrote the design. */
  sent?: true;
  /** It stands in the place of a website that is online: the id it had as a design of its own. */
  inPlace?: string;
}

/** "" = signed out. */
export type DraftOwner = string;

const PREFIX = "woco:site-design:";
const MADE_PREFIX = "woco:site-from-link:";
const scope = (owner: DraftOwner) => owner.toLowerCase() || "device";
const keyFor = (owner: DraftOwner, siteId: string) => `${PREFIX}${scope(owner)}:${siteId}`;

/** What another tab just stored: this very draft, something else kept here, or nothing of ours. */
export function draftChange(key: string | null, owner: DraftOwner, siteId: string): "this" | "other" | null {
  if (key === keyFor(owner, siteId)) return "this";
  return key?.startsWith(PREFIX) || key?.startsWith(MADE_PREFIX) ? "other" : null;
}

function parse(raw: string | null): SiteDraft | null {
  if (!raw) return null;
  try {
    const d = JSON.parse(raw) as SiteDraft;
    if (!d?.site?.siteId || !Array.isArray(d.site.pages)) return null;
    const { link, online, ...rest } = d;
    const whole = !!link && Array.isArray(link.unread) && Array.isArray(link.outside);
    return { ...rest, events: d.events ?? [], ...(Array.isArray(online) ? { online } : {}), ...(whole ? { link: { unread: link.unread, outside: link.outside, hidden: link.hidden === true, ...(Array.isArray(link.seen) ? { seen: link.seen } : {}), ...(link.sent === true ? { sent: true as const } : {}), ...(typeof link.inPlace === "string" ? { inPlace: link.inPlace } : {}) } } : {}) };
  } catch {
    return null;
  }
}

function keys(prefix: string): string[] {
  return Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i) ?? "").filter((k) => k.startsWith(prefix));
}

/** False when the browser refused it: the person must be told, nothing else holds their work. */
export function saveDraft(owner: DraftOwner, site: Site, events: SiteEventEntry[], now = Date.now(), link?: SiteLinkOrigin | null, online?: readonly string[]): boolean {
  try {
    localStorage.setItem(keyFor(owner, site.siteId), JSON.stringify({ site, events, updatedAt: now, ...(link ? { link } : {}), ...(online?.length ? { online: [...online] } : {}) } satisfies SiteDraft));
    return true;
  } catch {
    return false;
  }
}

export function readDraft(owner: DraftOwner, siteId: string): SiteDraft | null {
  try {
    return parse(localStorage.getItem(keyFor(owner, siteId)));
  } catch {
    return null;
  }
}

/**
 * Changes a website that is no longer on screen, where it is kept: with the first of these owners
 * that has it. False: nothing was changed. One deleted since is not brought back.
 */
export function changeDraft(owners: readonly DraftOwner[], siteId: string, change: (site: Site) => boolean): boolean {
  for (const owner of owners) {
    const d = readDraft(owner, siteId);
    if (d) return change(d.site) && saveDraft(owner, d.site, d.events, undefined, d.link, d.online);
  }
  return false;
}

export function dropDraft(owner: DraftOwner, siteId: string): void {
  try {
    localStorage.removeItem(keyFor(owner, siteId));
  } catch {
    // Storage refused: the entry stays, nothing worse.
  }
}

/** Newest first. */
export function listDrafts(owner: DraftOwner): SiteDraft[] {
  try {
    return keys(keyFor(owner, "")).flatMap((k) => parse(localStorage.getItem(k)) ?? []).sort((a, b) => b.updatedAt - a.updatedAt);
  } catch {
    return [];
  }
}

/**
 * What was designed signed out now belongs to the account that signed in. An account that
 * already has its own copy under the same id (the same link, opened before) keeps both: the
 * one on screen takes the id, the older one moves to a new one.
 */
export function claimDeviceDrafts(owner: DraftOwner): void {
  if (!owner) return;
  for (const d of listDrafts("")) {
    const own = readDraft(owner, d.site.siteId);
    if (own) {
      const siteId = crypto.randomUUID();
      if (!saveDraft(owner, { ...own.site, siteId, eventsIndexTopic: siteEventsIndexTopic(siteId) }, own.events, own.updatedAt, own.link, own.online)) continue;
    }
    if (saveDraft(owner, d.site, d.events, d.updatedAt, d.link, d.online)) dropDraft("", d.site.siteId);
  }
}

/**
 * Remembers which of this account's websites a link became, or stands in the place of, so opening it
 * again finds that one. Under the id of changes kept apart: the website they were made to.
 */
export function rememberMadeFrom(owner: DraftOwner, linkId: string, siteId: string): void {
  try {
    localStorage.setItem(`${MADE_PREFIX}${scope(owner)}:${linkId}`, siteId);
  } catch {
    // Storage refused: the link opens as a new design again, and the live site is untouched.
  }
}

export function forgetMadeFrom(owner: DraftOwner, linkId: string): void {
  try {
    localStorage.removeItem(`${MADE_PREFIX}${scope(owner)}:${linkId}`);
  } catch {
    // Storage refused: the link leads to the website still, where the design stood.
  }
}

export function siteMadeFrom(owner: DraftOwner, linkId: string): string | null {
  try {
    return localStorage.getItem(`${MADE_PREFIX}${scope(owner)}:${linkId}`);
  } catch {
    return null;
  }
}

/** Every draft on this device as stored text, all accounts: which held photos are still in use. Null = unreadable. */
export function allDraftText(): string | null {
  try {
    return keys(PREFIX).map((k) => localStorage.getItem(k) ?? "").join("\n");
  } catch {
    return null;
  }
}
