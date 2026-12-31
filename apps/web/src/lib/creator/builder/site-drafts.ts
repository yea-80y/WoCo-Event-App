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
    const { link, ...rest } = d;
    const whole = !!link && Array.isArray(link.unread) && Array.isArray(link.outside);
    return { ...rest, events: d.events ?? [], ...(whole ? { link: { unread: link.unread, outside: link.outside, hidden: link.hidden === true, ...(Array.isArray(link.seen) ? { seen: link.seen } : {}) } } : {}) };
  } catch {
    return null;
  }
}

function keys(prefix: string): string[] {
  return Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i) ?? "").filter((k) => k.startsWith(prefix));
}

/** False when the browser refused it: the person must be told, nothing else holds their work. */
export function saveDraft(owner: DraftOwner, site: Site, events: SiteEventEntry[], now = Date.now(), link?: SiteLinkOrigin | null): boolean {
  try {
    localStorage.setItem(keyFor(owner, site.siteId), JSON.stringify({ site, events, updatedAt: now, ...(link ? { link } : {}) } satisfies SiteDraft));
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
 * Changes a website that is no longer on screen, where it is kept. Its first owner here that has it
 * is the one; `else` is what it was, for one that had no draft yet. False: nothing was changed.
 */
export function changeDraft(owners: readonly DraftOwner[], siteId: string, change: (site: Site) => boolean, or?: Pick<SiteDraft, "site" | "events" | "link">): boolean {
  const kept = owners.map((owner) => ({ owner, d: readDraft(owner, siteId) })).find((x) => x.d);
  const d = kept?.d ?? or;
  return !!d && change(d.site) && saveDraft(kept?.owner ?? owners[0]!, d.site, d.events, undefined, d.link);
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
      if (!saveDraft(owner, { ...own.site, siteId, eventsIndexTopic: siteEventsIndexTopic(siteId) }, own.events, own.updatedAt, own.link)) continue;
    }
    if (saveDraft(owner, d.site, d.events, d.updatedAt, d.link)) dropDraft("", d.site.siteId);
  }
}

/** Remembers which of this account's websites a link became, so opening it again finds that one. */
export function rememberMadeFrom(owner: DraftOwner, linkId: string, siteId: string): void {
  try {
    localStorage.setItem(`${MADE_PREFIX}${scope(owner)}:${linkId}`, siteId);
  } catch {
    // Storage refused: the link opens as a new design again, and the live site is untouched.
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
