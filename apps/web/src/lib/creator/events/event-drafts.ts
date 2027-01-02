/**
 * Events someone has started and not published, kept in this browser only. The server holds
 * nothing until an event is published, so this copy is the only one: each event has its own
 * entry, and starting another or opening a link never replaces it. Entries are filed per
 * account, so the next person on a shared device does not see them; an event started signed
 * out goes to the account that signs in next. (The website builder's `site-drafts.ts` keeps
 * the same promises for websites.)
 */
import type { ClaimMode, EventGeo, EventTag, OrderField, ResaleSetting } from "@woco/shared";
import type { Admission, SeatedDraft } from "../seating/seated-draft.js";
import type { TierGroup, WaveItem } from "./ticket-tiers.js";
import { photoStore } from "../builder/photo-store.js";

/** Everything the form holds, as the form holds it. */
export interface EventFormState {
  title: string;
  tagline: string;
  description: string;
  /** Picker values: this device's own clock. */
  startDate: string;
  endDate: string;
  location: string;
  geo?: EventGeo;
  tags: EventTag[];
  tiers: TierGroup[];
  orderFields: OrderField[];
  claimMode: ClaimMode;
  collectEmail: boolean;
  collectInfo: boolean;
  admission: Admission;
  seated: SeatedDraft;
  standingToo: boolean;
  /** Null = off. Missing from a draft kept before there was a choice. */
  resale?: ResaleSetting | null;
}

/** Where a link said the event is. The organiser still picks the real place. */
export interface LinkPlace {
  /** All of it on one line: what the place search looks up. */
  place: string;
  /** Its parts. Missing from a draft kept before links carried an address. */
  venue?: string;
  address?: string;
  city?: string;
}

/** What an event filled in from a link remembers of it. */
export interface LinkOrigin extends LinkPlace {
  /** The venue's zone, or "" when the link gave none. */
  timeZone: string;
  /** The currency its prices were written in, or "". */
  currency: string;
  unread: string[];
}

export interface EventDraft {
  v: 1;
  id: string;
  updatedAt: number;
  form: EventFormState;
  /** Key of the photo in this browser's photo store. */
  photo?: string;
  link?: LinkOrigin;
}

/** "" = signed out. */
export type DraftOwner = string;

const PREFIX = "woco:event-draft:";
const DONE_PREFIX = "woco:event-link-done:";
const scope = (owner: DraftOwner) => owner.toLowerCase() || "device";
const keyFor = (owner: DraftOwner, id: string) => `${PREFIX}${scope(owner)}:${id}`;

function parse(raw: string | null): EventDraft | null {
  if (!raw) return null;
  try {
    const d = JSON.parse(raw) as EventDraft;
    if (!(d?.v === 1 && typeof d.id === "string" && Array.isArray(d.form?.tiers) && !!d.form.seated)) return null;
    // Kept while a ticket type had one price for all its waves.
    for (const t of d.form.tiers as (TierGroup & { price?: string })[]) {
      for (const w of t.waves as (Omit<WaveItem, "price"> & { price?: string })[]) w.price ??= t.price ?? "";
      delete t.price;
    }
    return d;
  } catch {
    return null;
  }
}

function keys(prefix: string): string[] {
  return Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i) ?? "").filter((k) => k.startsWith(prefix));
}

/** False when the browser refused it: the person must be told, nothing else holds their work. */
export function saveEventDraft(owner: DraftOwner, draft: EventDraft): boolean {
  try {
    localStorage.setItem(keyFor(owner, draft.id), JSON.stringify(draft));
    return true;
  } catch {
    return false;
  }
}

export function readEventDraft(owner: DraftOwner, id: string): EventDraft | null {
  try {
    return parse(localStorage.getItem(keyFor(owner, id)));
  } catch {
    return null;
  }
}

export function dropEventDraft(owner: DraftOwner, id: string): void {
  try {
    localStorage.removeItem(keyFor(owner, id));
  } catch {
    // Storage refused: the entry stays, nothing worse.
  }
}

/** Newest first. */
export function listEventDrafts(owner: DraftOwner): EventDraft[] {
  try {
    return keys(keyFor(owner, "")).flatMap((k) => parse(localStorage.getItem(k)) ?? []).sort((a, b) => b.updatedAt - a.updatedAt);
  } catch {
    return [];
  }
}

/**
 * What was started signed out now belongs to the account that signed in. An account that
 * already has its own copy under the same id (the same link, opened before) keeps both: the
 * one on screen takes the id, the older one moves to a new one.
 */
export function claimDeviceEventDrafts(owner: DraftOwner): void {
  if (!owner) return;
  for (const d of listEventDrafts("")) {
    const own = readEventDraft(owner, d.id);
    if (own && !saveEventDraft(owner, { ...own, id: crypto.randomUUID() })) continue;
    if (saveEventDraft(owner, d)) dropEventDraft("", d.id);
  }
}

/** Has anything been put in worth keeping? An untouched form is not a draft. */
export function worthKeeping(f: EventFormState, photo?: string): boolean {
  return !!(
    f.title.trim() || f.tagline.trim() || f.description.trim() || f.startDate || f.endDate || f.geo || photo ||
    f.tags.length || f.tiers.length !== 1 || f.tiers[0]!.waves[0]?.price || f.tiers[0]!.description.trim() || f.tiers[0]!.waves.length > 1 ||
    f.seated.layout
  );
}

/** Remembers that this account published the event a link describes, so opening it again says so. */
export function markLinkPublished(owner: DraftOwner, id: string, eventId: string): void {
  try {
    localStorage.setItem(`${DONE_PREFIX}${scope(owner)}:${id}`, eventId);
  } catch {
    // Storage refused: the link opens as new again, and the check before publishing still stands.
  }
}

export function eventPublishedFrom(owner: DraftOwner, id: string): string | null {
  try {
    return localStorage.getItem(`${DONE_PREFIX}${scope(owner)}:${id}`);
  } catch {
    return null;
  }
}

const photos = photoStore("woco-event-draft-photos");

/** Rejects when the browser would not keep it. */
export async function keepDraftPhoto(key: string, dataUrl: string): Promise<void> {
  await photos("readwrite", (s) => s.put(dataUrl, key));
}

export function readDraftPhoto(key: string): Promise<string | null> {
  return photos<string | undefined>("readonly", (s) => s.get(key)).then((v) => v ?? null, () => null);
}

/** Deletes photos no draft on this device names, whoever's draft it is. */
export async function forgetUnusedDraftPhotos(): Promise<void> {
  try {
    // Photos first: an event names its photo before the photo is kept, so one another tab adds
    // in between is not on this list. The other way round it would look unused.
    const stored = await photos("readonly", (s) => s.getAllKeys());
    const drafts = keys(PREFIX).map((k) => localStorage.getItem(k) ?? "").join("\n");
    for (const key of stored) {
      if (!drafts.includes(String(key))) await photos("readwrite", (s) => s.delete(key));
    }
  } catch {
    // Unreadable storage: keep everything.
  }
}
