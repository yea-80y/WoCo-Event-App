/**
 * What an organiser should see before an email goes to everyone on their list: it cannot be
 * taken back. Pure, and plain enough to run on every key press.
 */
import type { EventDirectoryEntry } from "@woco/shared";
import { named } from "@woco/shared/ai/link-text";

/** Somebody was meant to fill these in ([Name], {{first_name}}), or they are an AI's own marks (**bold**). */
const LEFT_OVER = /\[[^[\]\n]{1,60}\]|\{\{?[^{}\n]{1,60}\}?\}|<[^<>\n]{1,60}>|\*\*[^*\n]{1,60}\*\*/g;

export function leftOvers(text: string): string[] {
  return [...new Set(text.match(LEFT_OVER) ?? [])];
}

/** What a host or an email address is made of, in any script: a lookalike must show. */
const NOT_ADDRESS = /[^\p{L}\p{M}\p{N}\u200c\u200d_.@+%-]+/u;
/** What follows a dot in a web address starts so; "7.30pm" and "e.g." do not. */
const AFTER_DOT = /^(?:\p{L}[\p{L}\p{M}]|xn--)/iu;
const ENDS = ".,;:!?'\u2019\u201d\u2026*";

/** Listing one too many is a glance; missing one is a link nobody was shown. */
const isAddress = (run: string) => run.split("@").some((part) => part.split(".").slice(1).some((label) => AFTER_DOT.test(label)));

/**
 * Every web or email address in the words, once each, as written. With or without https://, and
 * also one stuck to other words ("Here:example.com"): mail apps turn all of them into links.
 */
export function addressesIn(text: string): string[] {
  const found: string[] = [];
  // Full stops of other scripts count as dots to a browser.
  for (const word of text.replace(/[\u3002\uff0e\uff61]/g, ".").split(/[\s<>"()[\]{}\u201c]+/)) {
    const cut = (at: number) => {
      let end = word.length;
      while (end > at && ENDS.includes(word[end - 1]!)) end--;
      return word.slice(at, end);
    };
    // One may stand before the https:// of another, in the same word.
    const slashes = word.indexOf("://");
    const pieces = (slashes < 0 ? word : word.slice(0, slashes)).split(NOT_ADDRESS);
    const whole = slashes < 0 ? -1 : slashes - pieces.pop()!.length;
    let at = 0;
    for (const piece of pieces) {
      at = word.indexOf(piece, at);
      for (const run of piece.split(/\.{2,}/)) {
        const bare = run.replace(/^[._%+-]/, "").replace(/[._%+-]$/, "");
        if (!isAddress(bare)) continue;
        const start = word.indexOf(bare, at);
        found.push("/?#:".includes(word[start + bare.length] ?? " ") ? cut(start) : bare);
      }
      at += piece.length;
    }
    if (whole >= 0) found.push(cut(whole));
  }
  return [...new Set(found)];
}

/** Where `https://venue.example@other.example/` goes: a browser passes over all that stands before the @. */
function behindAt(address: string): string | null {
  const bare = !address.includes("://");
  if (bare && !/@.*[/?#]/.test(address)) return null;
  try {
    const u = new URL(bare ? `https://${address}` : address);
    return u.username || u.password ? u.host : null;
  } catch {
    return null;
  }
}

const plain = (s: string) => s.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
const isOver = (e: EventDirectoryEntry, now: number) => Date.parse(e.endDate ?? e.startDate) < now;

/** The one event of theirs still to come under that name. Two of the same name is for them to settle. */
export function ownEventNamed(events: EventDirectoryEntry[], name: string, now = Date.now()): EventDirectoryEntry | null {
  const same = events.filter((e) => plain(e.title) === plain(name) && !e.cancelledAt && !e.removed && !isOver(e, now));
  return same.length === 1 ? same[0]! : null;
}

export interface EmailFacts {
  from: string;
  subject: string;
  body: string;
  event: EventDirectoryEntry | null;
  /** What the link calls an event that was not found among theirs, or "". */
  wanted: string;
  /** Subjects of theirs that went out lately, with the day. */
  sentLately: { subject: string; at: string }[];
}

/** In words for the organiser; empty when nothing stands out. */
export function beforeSending(f: EmailFacts, now = Date.now()): string[] {
  const out: string[] = [];
  const left = leftOvers(`${f.from}\n${f.subject}\n${f.body}`);
  if (left.length > 0) out.push(`Everyone would get this as it stands: ${left.slice(0, 5).map(named).join(", ")}${left.length > 5 ? " and more" : ""}.`);
  for (const a of addressesIn(`${f.from}\n${f.subject}\n${f.body}`)) {
    const host = behindAt(a);
    if (host) out.push(`${named(a)} goes to ${host}, not to the name before the @.`);
  }
  if (f.wanted && !f.event) out.push(`It was written about ${named(f.wanted)}, but no event is attached, so there is no Get tickets button.`);
  if (f.event?.cancelledAt) out.push(`${named(f.event.title)} is cancelled.`);
  else if (f.event && isOver(f.event, now)) out.push(`${named(f.event.title)} is over.`);
  const before = f.sentLately.find((s) => plain(s.subject) === plain(f.subject));
  if (before && f.subject.trim()) out.push(`You sent an email with this subject on ${dayOf(Date.parse(before.at))}.`);
  return out;
}

export const dayOf = (at: number): string => new Date(at).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric" });
