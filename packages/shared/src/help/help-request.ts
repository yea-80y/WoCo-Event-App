/**
 * "Need a hand?": somebody asks us to help with their website, and says how to reach them.
 *
 * Nobody has to sign in, and only one thing has to be filled in: a phone number or an email
 * address. They may send the website they have so far with it (`../site/sent-site.ts`).
 */
import { SENT_SITE_SECRET_RE } from "../site/sent-site.js";

/** What the form promises, and what the email to us counts down to. */
export const HELP_REPLY_HOURS = 24;
export const HELP_MAX = { name: 100, phone: 40, email: 254, when: 200, words: 3_000 } as const;

export interface HelpRequest {
  name?: string;
  phone?: string;
  email?: string;
  /** A good time to ring, in their words. */
  when?: string;
  words?: string;
  /** The secret of the website they sent along. */
  design?: string;
  /** They meant to send it along and it did not get here. */
  designMissed?: true;
}

export type ParsedHelp = { ok: true; request: HelpRequest } | { ok: false; error: string };

/** One plain address: it becomes a Reply-To. */
const EMAIL_RE = /^[^\s@<>,;:"'()[\]\\]+@[^\s@<>,;:"'()[\]\\]+\.[^\s@<>,;:"'()[\]\\]+$/;
const PHONE_RE = /^[0-9+()./ -]+$/;
/** The shortest national numbers, and the longest there is (E.164). */
const DIGITS = { min: 7, max: 15 };

/**
 * Without what no mail provider takes (control characters, halves of a character cut in two), what
 * turns the writing round, and any line break but the one our email marks their lines by.
 */
const text = (x: unknown): string =>
  typeof x === "string" ? x.replace(/\r\n?|[\u2028\u2029]/g, "\n").replace(/(?![\n\t])[\p{Cc}\p{Cs}\u202a-\u202e\u2066-\u2069]/gu, "").trim() : "";
/** A line of its own in the email, so it cannot start another. */
const oneLine = (x: unknown): string => text(x).replace(/[\s\p{Cc}\u2028\u2029]+/gu, " ").trim();

/** The check for the form and the server alike. The server holds the email address to the mailer's own rule as well. */
export function parseHelpRequest(body: unknown): ParsedHelp {
  const b = (typeof body === "object" && body !== null ? body : {}) as Record<string, unknown>;
  const long = (["name", "phone", "email", "when", "words"] as const).find((k) => typeof b[k] === "string" && (b[k] as string).length > HELP_MAX[k] * 2);
  const name = long ? "" : oneLine(b.name), phone = long ? "" : oneLine(b.phone), email = long ? "" : text(b.email), when = long ? "" : oneLine(b.when), words = long ? "" : text(b.words);
  if (long || name.length > HELP_MAX.name || when.length > HELP_MAX.when || words.length > HELP_MAX.words) {
    return { ok: false, error: `That is too long. Keep what you need help with under ${HELP_MAX.words} characters.` };
  }

  if (!phone && !email) return { ok: false, error: "Give us a phone number or an email address, so we can reach you." };
  const digits = phone.replace(/\D/g, "").length;
  if (phone && (phone.length > HELP_MAX.phone || !PHONE_RE.test(phone) || digits < DIGITS.min || digits > DIGITS.max)) {
    return { ok: false, error: "Check the phone number: it should be numbers only." };
  }
  if (email && (email.length > HELP_MAX.email || !EMAIL_RE.test(email))) return { ok: false, error: "Check the email address." };

  const design = typeof b.design === "string" && SENT_SITE_SECRET_RE.test(b.design) ? b.design : "";
  return {
    ok: true,
    request: {
      ...(name ? { name } : {}),
      ...(phone ? { phone } : {}),
      ...(email ? { email } : {}),
      ...(when ? { when } : {}),
      ...(words ? { words } : {}),
      ...(design ? { design } : b.designMissed === true ? { designMissed: true as const } : {}),
    },
  };
}
