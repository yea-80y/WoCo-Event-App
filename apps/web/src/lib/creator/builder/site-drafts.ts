import type { Site, SiteEventEntry } from "@woco/shared";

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
}

/** "" = signed out. */
export type DraftOwner = string;

const PREFIX = "woco:site-design:";
const keyFor = (owner: DraftOwner, siteId: string) => `${PREFIX}${owner.toLowerCase() || "device"}:${siteId}`;

function parse(raw: string | null): SiteDraft | null {
  if (!raw) return null;
  try {
    const d = JSON.parse(raw) as SiteDraft;
    return d?.site?.siteId && Array.isArray(d.site.pages) ? { ...d, events: d.events ?? [] } : null;
  } catch {
    return null;
  }
}

function keys(prefix: string): string[] {
  return Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i) ?? "").filter((k) => k.startsWith(prefix));
}

/** False when the browser refused it: the person must be told, nothing else holds their work. */
export function saveDraft(owner: DraftOwner, site: Site, events: SiteEventEntry[], now = Date.now()): boolean {
  try {
    localStorage.setItem(keyFor(owner, site.siteId), JSON.stringify({ site, events, updatedAt: now } satisfies SiteDraft));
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

/** What was designed signed out now belongs to the account that signed in. */
export function claimDeviceDrafts(owner: DraftOwner): void {
  if (!owner) return;
  for (const d of listDrafts("")) {
    if (saveDraft(owner, d.site, d.events, d.updatedAt)) dropDraft("", d.site.siteId);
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
