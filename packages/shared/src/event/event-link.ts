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
import { cleanText, named, partsNotRead } from "../ai/link-text.js";
import { MIN_TICKET_PRICE, ticketPriceMeetsMinimum } from "../features.js";
import { MAX_EDITIONS_PER_EVENT } from "../edition/common.js";
import { CURRENCY_SYMBOLS } from "./fees.js";
import { countryName } from "./geo.js";
import { orderFieldKind } from "./order-field-kinds.js";
import { EVENT_GENRES_MAX, GENRE_VOCAB } from "./tags.js";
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
  venue: 80,
  address: 120,
  city: 60,
  ticketName: 80,
  includes: 200,
  /** Counting every wave: each one is registered and sold as a ticket type of its own. */
  ticketTypes: 20,
  questions: 10,
  question: 120,
  choices: 20,
  choice: 80,
} as const;

/** Said once for the whole event. */
const ONCE = [
  "title", "tagline", "description", "start", "end", "tz", "venue", "address", "city", "country", "genre", "currency",
] as const;

/** Every field a link may carry. Those after ONCE repeat, and belong to the ticket or question written before them. */
export const EVENT_LINK_FIELDS = [
  ...ONCE, "ticket", "includes", "wave", "saleopens", "salecloses", "ask", "choose", "tick", "required",
] as const;
export type EventLinkField = (typeof EVENT_LINK_FIELDS)[number];

export const EVENT_LINK_CURRENCIES = Object.keys(CURRENCY_SYMBOLS) as FiatCurrency[];
/** What the form prices in when a link names no currency. */
export const EVENT_LINK_DEFAULT_CURRENCY: FiatCurrency = "GBP";

/** One stage of a ticket's sale: early bird, first release, the door. */
export interface PreparedWave {
  /** "" for a ticket sold in one go. */
  name: string;
  /** As typed into the price box; "" when the link gave none that can be used. */
  price: string;
  /** Null when the link gave none: a number nobody chose must never go on sale. */
  quantity: number | null;
  /** Clock times at the venue, or "": on sale from publishing, until the event ends. */
  saleStart: string;
  saleEnd: string;
}

export interface PreparedTicket {
  name: string;
  includes: string;
  /** Never empty: a ticket sold in one go is one wave with no name. */
  waves: PreparedWave[];
}

export interface PreparedQuestion {
  label: string;
  answer: "typed" | "picked" | "ticked";
  /** What a `picked` answer is picked from. */
  options: string[];
  required: boolean;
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
  /** Street and postcode, as the link worded them. */
  address: string;
  city: string;
  /** Upper-case ISO code, or "". */
  country: string;
  /** From WoCo's own list, in its spelling. */
  genres: string[];
  currency: FiatCurrency | "";
  tickets: PreparedTicket[];
  questions: PreparedQuestion[];
  /** What the link said that could not be used, in words for the organiser. */
  unread: string[];
}

export type EventLinkReading = { event: PreparedEvent } | { refused: string };

const PRICE = /^(?:0|[1-9]\d{0,5})(?:\.\d{1,2})?$/;
const QUANTITY = /^[1-9]\d{0,5}$/;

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
  const address = text("address", "The address", EVENT_LINK_LIMITS.address);
  const city = text("city", "The town or city", EVENT_LINK_LIMITS.city);
  const code = field("country").trim().toUpperCase();
  // Not an ISO code, but what people and AIs write.
  const country = code === "UK" ? "GB" : code;
  const countryKnown = country === "" || countryName(country) !== null;
  if (!countryKnown) unread.push("The country could not be read.");
  const currencyCode = field("currency").trim().toUpperCase();
  const currency = EVENT_LINK_CURRENCIES.find((c) => c === currencyCode) ?? "";
  if (currencyCode && !currency) unread.push(`The currency could not be used: WoCo sells in ${EVENT_LINK_CURRENCIES.join(", ")}. Check every price.`);

  const genres = readGenres(field("genre"), unread);
  const tickets = readTickets(params, unread);
  if (!currencyCode && tickets.some((t) => t.waves.some((w) => w.price))) {
    unread.push(`The link gave no currency, so its prices are taken as ${EVENT_LINK_DEFAULT_CURRENCY}. Check every price.`);
  }
  const questions = readQuestions(params, unread);

  const others = partsNotRead(params, (k) => (EVENT_LINK_FIELDS as readonly string[]).includes(k));
  if (others) unread.push(others);
  const twice = ONCE.filter((k) => params.getAll(k).length > 1);
  if (twice.length > 0) unread.push(`Given more than once, so only the first was used: ${twice.join(", ")}.`);

  const event: PreparedEvent = {
    title, tagline, description, start, end,
    timeZone: zoneKnown ? timeZone : "",
    venue, address, city,
    country: countryKnown ? country : "",
    genres, currency, tickets, questions,
    unread: [...new Set(unread)],
  };
  const empty = !title && !tagline && !description && !start && !end && !venue && !address && !city && tickets.length === 0;
  return empty ? { refused: "There are no event details in this link." } : { event };
}

/** `Music~Nightlife`: only our own list can be filed under. */
function readGenres(written: string, unread: string[]): string[] {
  const plain = (g: string) => g.toLowerCase().replaceAll(" and ", " & ");
  const asked = written.split(/[~,]/).flatMap((g) => cleanText(g, 48).text || []);
  const known = [...new Set(asked.flatMap((g) => GENRE_VOCAB.find((v) => plain(v) === plain(g)) ?? []))];
  const unknown = asked.filter((g) => !GENRE_VOCAB.some((v) => plain(v) === plain(g)));
  if (unknown.length > 0) unread.push(`WoCo has no genre called ${unknown.slice(0, 5).map(named).join(", ")}. Pick the ones that fit.`);
  if (known.length > EVENT_GENRES_MAX) unread.push(`Only the first ${EVENT_GENRES_MAX} genres were used.`);
  return known.slice(0, EVENT_GENRES_MAX);
}

const orphan = (field: string, after: string): string => `"${field}" belongs straight after ${after}, so one that did not follow one was left out.`;

/**
 * The tickets, in the order written. `includes`, `wave` and the sale times belong to the ticket
 * before them, and a sale time to its wave once it has one.
 */
function readTickets(params: URLSearchParams, unread: string[]): PreparedTicket[] {
  const tickets: PreparedTicket[] = [];
  let ticket: PreparedTicket | null = null;
  let selling: PreparedWave | null = null;
  /** The ticket as first written: its own sale times are where its waves start from. */
  let whole: PreparedWave | null = null;
  /** Sale times said for `selling` itself, not taken over from its ticket. */
  let said = new Set<string>();
  let inWaves = false;
  let count = 0;
  /** The ticket was left out, and so is what belongs to it: one note covers it all. */
  let leftOut = false;
  /** The wave a sale time would belong to was left out: one over the limit is said once, an empty one is not a wave. */
  let noWave: "over" | "empty" | null = null;
  const tooMany = `Only the first ${EVENT_LINK_LIMITS.ticketTypes} ticket types were read, counting each wave as one.`;
  const which = (): string => {
    const name = [ticket!.name, selling?.name].filter(Boolean).join(" - ");
    return name ? named(name) : "a ticket type with no name";
  };

  for (const [field, value] of params) {
    if (field === "ticket") {
      ticket = whole = selling = noWave = null;
      leftOut = value.trim() !== "" && count >= EVENT_LINK_LIMITS.ticketTypes;
      if (leftOut) unread.push(tooMany);
      const read = leftOut ? null : readAmounts(value, unread);
      if (!read) continue;
      whole = selling = { ...read, name: "", saleStart: "", saleEnd: "" };
      ticket = { name: read.name, includes: "", waves: [selling] };
      tickets.push(ticket);
      said = new Set();
      inWaves = false;
      count++;
      continue;
    }
    if (field !== "includes" && field !== "wave" && field !== "saleopens" && field !== "salecloses") continue;
    if (leftOut || (!value.trim() && field !== "wave")) continue;
    if (!ticket || !whole) {
      if (value.trim()) unread.push(orphan(field, "a ticket"));
    } else if (field === "includes") {
      const { text, cut } = cleanText(value, EVENT_LINK_LIMITS.includes);
      if (ticket.includes) {
        if (ticket.includes !== text) unread.push(`What ${which()} includes was given twice, so the first was used.`);
        continue;
      }
      if (cut) unread.push(`What ${which()} includes was too long, so its end has been left off.`);
      ticket.includes = text;
    } else if (field === "wave") {
      // The first wave takes the place of the ticket already counted.
      if (inWaves && count >= EVENT_LINK_LIMITS.ticketTypes) {
        unread.push(tooMany);
        selling = null;
        noWave = "over";
        continue;
      }
      const read = readAmounts(value, unread);
      selling = null;
      noWave = read ? null : "empty";
      if (!read) continue;
      if (inWaves) {
        count++;
      } else {
        if (whole.price || whole.quantity !== null) {
          unread.push(`${which()} is sold in waves, so the price and number given for the whole ticket were not used.`);
        }
        ticket.waves = [];
        inWaves = true;
      }
      // Until it says otherwise, a wave is on sale when its ticket is.
      selling = { ...read, saleStart: whole.saleStart, saleEnd: whole.saleEnd };
      ticket.waves.push(selling);
      said = new Set();
    } else if (!selling) {
      if (noWave === "empty") unread.push(orphan(field, "a ticket or a wave"));
    } else {
      const [key, does, blank] = field === "saleopens"
        ? (["saleStart", "opens", "it is on sale as soon as you publish"] as const)
        : (["saleEnd", "closes", "it is on sale until the event ends"] as const);
      const time = value.trim();
      if (said.has(field)) {
        const used = selling[key] ? "the first was used" : "it stays blank";
        if (selling[key] !== time) unread.push(`The time the sale of ${which()} ${does} was given twice, so ${used}.`);
        continue;
      }
      said.add(field);
      selling[key] = isWallClock(time) ? time : "";
      if (!selling[key]) unread.push(`The time the sale of ${which()} ${does} could not be read. While it is blank, ${blank}.`);
    }
  }
  for (const t of tickets) {
    const only = t.waves.length === 1 ? t.waves[0]! : null;
    if (!only?.name) continue;
    unread.push(`${named(t.name)} has only one wave, so buyers are not shown its name, ${named(only.name)}.`);
    only.name = "";
  }
  return tickets;
}

/** WoCo asks every buyer for this one itself. */
const EMAIL_QUESTION = /^(?:what is |what's )?(?:your |the )?e-?mail(?: address)?\??$/i;
const YES = ["yes", "true", "1"];
const NO = ["", "no", "false", "0"];

/** What buyers are asked, in the order written. `required` belongs to the question before it. */
function readQuestions(params: URLSearchParams, unread: string[]): PreparedQuestion[] {
  const questions: PreparedQuestion[] = [];
  let last: PreparedQuestion | null = null;
  let leftOut = false;
  for (const [field, value] of params) {
    if (field === "ask" || field === "choose" || field === "tick") {
      last = null;
      leftOut = false;
      const [first, ...rest] = field === "choose" ? value.split("~") : [value];
      const { text: label, cut } = cleanText(first!, EVENT_LINK_LIMITS.question);
      if (!label) continue;
      leftOut = true;
      if (EMAIL_QUESTION.test(label)) {
        unread.push("WoCo already asks every buyer for their email, so a question for it was left out.");
        continue;
      }
      if (questions.length >= EVENT_LINK_LIMITS.questions) {
        unread.push(`Only the first ${EVENT_LINK_LIMITS.questions} questions for buyers were read.`);
        continue;
      }
      leftOut = false;
      if (cut) unread.push(`The question ${named(label)} was too long, so its end has been left off.`);
      const options = [...new Set(rest.flatMap((o) => cleanText(o, EVENT_LINK_LIMITS.choice).text || []))];
      if (options.length > EVENT_LINK_LIMITS.choices) {
        unread.push(`Only the first ${EVENT_LINK_LIMITS.choices} answers to ${named(label)} were read.`);
        options.length = EVENT_LINK_LIMITS.choices;
      }
      const picked = field === "choose" && options.length > 1;
      if (field === "choose" && !picked) unread.push(`${named(label)} had no answers to choose between, so buyers type one.`);
      last = { label, answer: picked ? "picked" : field === "tick" ? "ticked" : "typed", options: picked ? options : [], required: false };
      questions.push(last);
    } else if (field === "required") {
      const must = value.trim().toLowerCase();
      if (leftOut || NO.includes(must)) continue;
      if (!last) unread.push(orphan(field, "a question"));
      else if (!YES.includes(must)) unread.push(`Whether ${named(last.label)} must be answered could not be read, so it is optional.`);
      // An answer about someone's health is theirs to give only while they may leave it out.
      else if (orderFieldKind(last.label, last.options).health) unread.push(`${named(last.label)} asks about something private, so answering it stays optional.`);
      else last.required = true;
    }
  }
  return questions;
}

/** `name~price~quantity`. The last two are what is sold and for how much, so a name may hold a `~`. */
function readAmounts(written: string, unread: string[]): Pick<PreparedWave, "name" | "price" | "quantity"> | null {
  const parts = written.split("~");
  const tail = parts.length > 3 ? parts.length - 2 : 1;
  const { text: name } = cleanText(parts.slice(0, tail).join("~"), EVENT_LINK_LIMITS.ticketName);
  const price = (parts[tail] ?? "").trim();
  const quantity = (parts[tail + 1] ?? "").trim();
  if (!name && !price && !quantity) return null;
  const which = name ? named(name) : "a ticket type with no name";
  // "Standard~250" is as likely to be 250 tickets with the price left out as £250.
  if (parts.length === 2 && QUANTITY.test(price)) {
    unread.push(`One number was given for ${which} (${price}). It could be the price or the number of tickets, so both are blank.`);
    return { name, price: "", quantity: null };
  }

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
