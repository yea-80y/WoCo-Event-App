/**
 * Emails an organiser has started and not sent, kept in this browser only and filed per
 * account: nothing else holds them until they go out. Each has its own entry, so a link never
 * replaces what somebody was writing. (`events/event-drafts.ts` keeps the same promises for
 * events.)
 */
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";
import type { PreparedEmail } from "@woco/shared/marketing/email-link";

export interface EmailDraft {
  v: 1;
  id: string;
  updatedAt: number;
  from: string;
  subject: string;
  body: string;
  /** The event of theirs it announces, or "". */
  eventId: string;
  /** Written in a link, so its words are not the organiser's own until they have read them. */
  link: boolean;
  /** What the link calls its event, until the organiser has one picked or sends without. */
  wanted: string;
  /** What the link said that could not be used. */
  unread: string[];
}

/** An email that went out. The same link opened again must say so: it cannot be taken back. */
export interface SentEmail { at: number; count: number }

/** The one they write by hand. */
const OWN = "own";
const PREFIX = "woco:email-draft:";
const SENT_PREFIX = "woco:email-sent:";
export const keyFor = (owner: string, id: string) => `${PREFIX}${owner.toLowerCase()}:${id}`;
const sentKey = (owner: string, id: string) => `${SENT_PREFIX}${owner.toLowerCase()}:${id}`;

export function blankEmail(id: string = OWN): EmailDraft {
  return { v: 1, id, updatedAt: 0, from: "", subject: "", body: "", eventId: "", link: false, wanted: "", unread: [] };
}

/** The same link always means the same email, however it was written out or decorated on the way. */
export function emailFromLink(e: PreparedEmail): EmailDraft {
  const { from, subject, message, event, unread } = e;
  const id = `link-${bytesToHex(sha256(utf8ToBytes(JSON.stringify([from, subject, message, event])))).slice(0, 24)}`;
  return { ...blankEmail(id), from, subject, body: message, link: true, wanted: event, unread };
}

function parse(raw: string | null): EmailDraft | null {
  try {
    const d = JSON.parse(raw ?? "null") as EmailDraft | null;
    const whole = d?.v === 1 && [d.id, d.from, d.subject, d.body, d.eventId, d.wanted].every((s) => typeof s === "string") && Array.isArray(d.unread);
    return whole ? d : null;
  } catch {
    return null;
  }
}

/** False when the browser refused it: the person must be told, nothing else holds their words. */
export function saveEmail(owner: string, draft: EmailDraft): boolean {
  try {
    localStorage.setItem(keyFor(owner, draft.id), JSON.stringify(draft));
    return true;
  } catch {
    return false;
  }
}

export function readEmail(owner: string, id: string): EmailDraft | null {
  try {
    return parse(localStorage.getItem(keyFor(owner, id)));
  } catch {
    return null;
  }
}

export function dropEmail(owner: string, id: string): void {
  try {
    localStorage.removeItem(keyFor(owner, id));
  } catch {
    // Storage refused: the entry stays, nothing worse.
  }
}

/** Newest first. */
export function listEmails(owner: string): EmailDraft[] {
  try {
    return Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i) ?? "")
      .filter((k) => k.startsWith(keyFor(owner, "")))
      .flatMap((k) => parse(localStorage.getItem(k)) ?? [])
      .sort((a, b) => b.updatedAt - a.updatedAt);
  } catch {
    return [];
  }
}

/** Has anything been written? Who it is from, or an event picked, is not an email yet. */
export const isWritten = (d: Pick<EmailDraft, "subject" | "body">): boolean => !!(d.subject.trim() || d.body.trim());

/**
 * What the composer opens with: the link's email with their edits, the announcement of an event
 * just published, or what they were writing by hand.
 */
export function emailToOpen(owner: string, prepared: PreparedEmail | null, announce?: string): EmailDraft {
  const fresh = prepared ? emailFromLink(prepared) : announce ? { ...blankEmail(`event-${announce}`), eventId: announce } : blankEmail();
  return readEmail(owner, fresh.id) ?? fresh;
}

/** Kept as soon as there is an account to keep it for: verifying with Stripe leaves this page. */
export function keepFromLink(owner: string, prepared: PreparedEmail): void {
  const d = emailFromLink(prepared);
  if (!readEmail(owner, d.id) && !emailSent(owner, d.id)) saveEmail(owner, { ...d, updatedAt: Date.now() });
}

export function markEmailSent(owner: string, id: string, sent: SentEmail): void {
  try {
    localStorage.setItem(sentKey(owner, id), JSON.stringify(sent));
  } catch {
    // Storage refused: the same link opens as new, and the question before sending still stands.
  }
}

export function emailSent(owner: string, id: string): SentEmail | null {
  try {
    const s = JSON.parse(localStorage.getItem(sentKey(owner, id)) ?? "null") as SentEmail | null;
    return s && Number.isFinite(s.at) && Number.isFinite(s.count) ? s : null;
  } catch {
    return null;
  }
}
