/**
 * An email to an organiser's contacts written into a link, for their own AI to write and the
 * organiser to check:
 *
 *   https://woco.eth.limo/#/creator/audience/email?from=...&subject=...&text=...&event=...
 *
 * This is the ONE description of what such a link may say: the composer reads it, and
 * `ai/email-instructions.ts` writes the text an AI reads from it. Whoever wrote the link is
 * unknown and the email goes to everyone on the list, so it is words only: no field says who gets it,
 * none holds HTML or a picture, and the event is a name, matched to the organiser's own.
 */
import { cleanText, partsNotRead } from "../ai/link-text.js";
import { EVENT_TEXT_LIMITS } from "../event/types.js";

/** The route an email link opens; its fields follow the `?`. After the `#`, so no server sees them. */
export const EMAIL_LINK_ROUTE = "/creator/audience/email";

/** Checked before anything is read. */
export const MAX_EMAIL_LINK_CHARS = 40_000;

/** `from` and `subject` as the server takes them. */
export const EMAIL_LINK_LIMITS = { from: 100, subject: 200, message: 5_000, event: EVENT_TEXT_LIMITS.title } as const;

/** `text` repeats, one for each paragraph. */
export const EMAIL_LINK_FIELDS = ["from", "subject", "text", "event"] as const;

export interface PreparedEmail {
  /** The brand or venue it is from. */
  from: string;
  subject: string;
  /** Plain words, a blank line between paragraphs. */
  message: string;
  /** What the link calls the event it is about, or "". */
  event: string;
  /** What the link said that could not be used, in words for the organiser. */
  unread: string[];
}

export type EmailLinkReading = { email: PreparedEmail } | { refused: string };

/** Reads the part of an email link after its `?`. */
export function readEmailLink(query: string): EmailLinkReading {
  if (query.length > MAX_EMAIL_LINK_CHARS) {
    return { refused: "This link is too long to read. Ask for a shorter email, then open the new link." };
  }
  const params = new URLSearchParams(query);
  const unread: string[] = [];
  const line = (name: "from" | "subject" | "event", label: string): string => {
    const { text, cut } = cleanText(params.get(name) ?? "", EMAIL_LINK_LIMITS[name]);
    if (cut) unread.push(`${label} was too long, so its end has been left off.`);
    return text;
  };

  const from = line("from", "The name it is from");
  const subject = line("subject", "The subject");
  const event = line("event", "The event's name");
  const paragraphs = params.getAll("text").flatMap((t) => cleanText(t, MAX_EMAIL_LINK_CHARS, true).text || []);
  const message = cleanText(paragraphs.join("\n\n"), EMAIL_LINK_LIMITS.message, true);
  if (message.cut) unread.push("The message was too long, so its end has been left off.");

  const others = partsNotRead(params, (k) => (EMAIL_LINK_FIELDS as readonly string[]).includes(k));
  if (others) unread.push(others);
  const twice = (["from", "subject", "event"] as const).filter((k) => params.getAll(k).length > 1);
  if (twice.length > 0) unread.push(`Given more than once, so only the first was used: ${twice.join(", ")}.`);

  if (!subject && !message.text) return { refused: "There is no email in this link." };
  return { email: { from, subject, message: message.text, event, unread } };
}
