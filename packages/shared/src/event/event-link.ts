/**
 * An event written into a link, for a person's own AI to prepare and the person to check:
 *
 *   https://woco.eth.limo/#/creator/events/new?title=...&start=2027-03-06T22:00&tz=Europe/London
 *
 * This is the ONE description of what such a link may say: the event form reads it, and
 * `ai/instructions.ts` writes the text an AI reads from it. Whoever wrote the link is
 * unknown, so nothing in it is trusted: every field is rebuilt here from a known name and
 * rule, anything else is ignored, and there is no field for payment, payout or fee
 * settings. What cannot be read is left blank and reported, never guessed.
 */
import { MIN_TICKET_PRICE, ticketPriceMeetsMinimum } from "../features.js";
import { MAX_EDITIONS_PER_EVENT } from "../edition/common.js";
import { CURRENCY_SYMBOLS } from "./fees.js";
import { countryName } from "./geo.js";
import { EVENT_TEXT_LIMITS, type FiatCurrency } from "./types.js";
import { isTimeZone, isWallClock } from "./zoned-time.js";

/** The route an event link opens; its fields follow the `?`. After the `#`, so no server sees them. */
export const EVENT_LINK_ROUTE = "/creator/events/new";

/** Checked before anything is read. Room for a long description in a script that encodes to 9 characters a letter. */
export const MAX_EVENT_LINK_CHARS = 20_000;

export const EVENT_LINK_LIMITS = {
  title: EVENT_TEXT_LIMITS.title,
  /** The form's own box is shorter than what the server takes. */
  tagline: 120,
  description: 4_000,
  venue: 120,
  city: 80,
  ticketName: 80,
  ticketTypes: 20,
} as const;

/** Every field a link may carry. */
export const EVENT_LINK_FIELDS = [
  "title", "tagline", "description", "start", "end", "tz", "venue", "city", "country", "ticket", "currency",
] as const;
export type EventLinkField = (typeof EVENT_LINK_FIELDS)[number];

export const EVENT_LINK_CURRENCIES = Object.keys(CURRENCY_SYMBOLS) as FiatCurrency[];

export interface PreparedTicket {
  name: string;
  /** As typed into the price box; "" when the link gave none that can be used. */
  price: string;
  /** Null when the link gave none: a number nobody chose must never go on sale. */
  quantity: number | null;
}

export interface PreparedEvent {
  title: string;
  tagline: string;
  description: string;
  /** Clock time at the venue, `YYYY-MM-DDTHH:MM`, or "". */
  start: string;
  end: string;
  /** "" when not given: the times are then the reading device's own. */
  timeZone: string;
  venue: string;
  city: string;
  /** Upper-case ISO code, or "". */
  country: string;
  currency: FiatCurrency | "";
  tickets: PreparedTicket[];
  /** What the link said that could not be used, in words for the organiser. */
  unread: string[];
}

export type EventLinkReading = { event: PreparedEvent } | { refused: string };

const PRICE = /^(?:0|[1-9]\d{0,5})(?:\.\d{1,2})?$/;
const QUANTITY = /^[1-9]\d{0,5}$/;
// Characters that print as nothing or turn the text round them about: what the organiser reads
// must be what is there. The joiners U+200C and U+200D stay - Persian and emoji are written with them.
const UNSEEN = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u00ad\u061c\u200b\u200e\u200f\u202a-\u202e\u2060-\u206f\ufeff]|[\u{e0000}-\u{e007f}]/gu;

function cleanText(raw: string, max: number, multiline = false): { text: string; cut: boolean } {
  const lines = raw.replace(/\r\n?|[\u2028\u2029]/g, "\n").replace(/\t/g, " ").replace(UNSEEN, "");
  const all = (multiline ? lines : lines.replace(/\n/g, " ")).trim();
  if (all.length <= max) return { text: all, cut: false };
  // Never half of a character made of two units.
  return { text: all.slice(0, max).replace(/[\ud800-\udbff]$/, "").trim(), cut: true };
}

/** Reads the part of an event link after its `?`. */
export function readEventLink(query: string): EventLinkReading {
  if (query.length > MAX_EVENT_LINK_CHARS) {
    return { refused: "This link is too long to read. Ask for a shorter description, then open the new link." };
  }
  const params = new URLSearchParams(query);
  const unread: string[] = [];
  const field = (name: EventLinkField): string => params.get(name) ?? "";

  const text = (name: EventLinkField, label: string, max: number, multiline = false): string => {
    const { text, cut } = cleanText(field(name), max, multiline);
    if (cut) unread.push(`${label} was too long, so its end has been left off.`);
    return text;
  };
  /** A field with one right form: its value, or "" and a note. */
  const strict = (name: EventLinkField, label: string, ok: (v: string) => boolean): string => {
    const v = field(name).trim();
    if (v === "" || ok(v)) return v;
    unread.push(`${label} could not be read, so it is blank.`);
    return "";
  };

  const title = text("title", "The title", EVENT_LINK_LIMITS.title);
  const tagline = text("tagline", "The sub-heading", EVENT_LINK_LIMITS.tagline);
  const description = text("description", "The description", EVENT_LINK_LIMITS.description, true);
  const start = strict("start", "The start time", isWallClock);
  const end = strict("end", "The end time", isWallClock);
  const timeZone = field("tz").trim();
  const zoneKnown = timeZone === "" || isTimeZone(timeZone);
  if (!zoneKnown) unread.push("The time zone could not be read, so the times are taken as this device's own.");
  const venue = text("venue", "The venue", EVENT_LINK_LIMITS.venue);
  const city = text("city", "The town or city", EVENT_LINK_LIMITS.city);
  const code = field("country").trim().toUpperCase();
  // Not an ISO code, but what people and AIs write.
  const country = code === "UK" ? "GB" : code;
  const countryKnown = country === "" || countryName(country) !== null;
  if (!countryKnown) unread.push("The country could not be read.");
  const currencyCode = field("currency").trim().toUpperCase();
  const currency = EVENT_LINK_CURRENCIES.find((c) => c === currencyCode) ?? "";
  if (currencyCode && !currency) unread.push(`The currency could not be used: WoCo sells in ${EVENT_LINK_CURRENCIES.join(", ")}. Check every price.`);

  const written = params.getAll("ticket");
  if (written.length > EVENT_LINK_LIMITS.ticketTypes) {
    unread.push(`Only the first ${EVENT_LINK_LIMITS.ticketTypes} ticket types were read.`);
  }
  const tickets = written.slice(0, EVENT_LINK_LIMITS.ticketTypes).flatMap((t) => readTicket(t, unread) ?? []);

  const event: PreparedEvent = {
    title, tagline, description, start, end,
    timeZone: zoneKnown ? timeZone : "",
    venue, city,
    country: countryKnown ? country : "",
    currency, tickets, unread,
  };
  const empty = !title && !tagline && !description && !start && !end && !venue && !city && tickets.length === 0;
  return empty ? { refused: "There are no event details in this link." } : { event };
}

/** `name~price~quantity`. The last two are what is sold and for how much, so a name may hold a `~`. */
function readTicket(written: string, unread: string[]): PreparedTicket | null {
  const parts = written.split("~");
  const tail = parts.length > 3 ? parts.length - 2 : 1;
  const { text: name } = cleanText(parts.slice(0, tail).join("~"), EVENT_LINK_LIMITS.ticketName);
  const price = (parts[tail] ?? "").trim();
  const quantity = (parts[tail + 1] ?? "").trim();
  if (!name && !price && !quantity) return null;
  const which = name ? `"${name}"` : "a ticket type with no name";

  const priceReadable = price === "" || PRICE.test(price);
  if (!priceReadable) unread.push(`The price of ${which} could not be read, so it is blank.`);
  const priceSells = price !== "" && priceReadable && ticketPriceMeetsMinimum(price);
  if (price !== "" && priceReadable && !priceSells) {
    unread.push(`The price of ${which} is below the lowest WoCo sells at (${MIN_TICKET_PRICE}.00), so it is blank.`);
  }
  const quantityUsable = QUANTITY.test(quantity) && Number(quantity) <= MAX_EDITIONS_PER_EVENT;
  if (quantity !== "" && !quantityUsable) unread.push(`The number of tickets for ${which} could not be read, so it is blank.`);

  return { name, price: priceSells ? price : "", quantity: quantityUsable ? Number(quantity) : null };
}

/**
 * The fields of an event link in something a person pasted, or null when it is not one. Reads
 * the text only: the address before the `#` is not checked, and never opened.
 */
export function eventLinkIn(pasted: string): string | null {
  const text = pasted.trim();
  const at = text.indexOf(`#${EVENT_LINK_ROUTE}?`);
  if (at < 0) return null;
  const query = text.slice(at + EVENT_LINK_ROUTE.length + 2).split(/[\s<>"]/, 1)[0]!;
  // Copied with an AI's whole message, the link sits in brackets: [Open your event](https://...).
  const bracketed = text[text.lastIndexOf("http", at) - 1] === "(" && query.includes(")");
  return bracketed ? query.slice(0, query.lastIndexOf(")")) : query;
}
