/**
 * From an event link to the form, and from the form back to the plain list a person confirms
 * before it goes on sale. The list is worked out from what publish will send, never from the
 * link: an edit, or Stripe changing the currency, shows here.
 */
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";
import { countryName, headlinePrice, isHealthField, orderFieldKind, CURRENCY_SYMBOLS, ORDER_EMAIL_FIELD_ID, RESALE_NEW_EVENT, type OrderField, type PaymentConfig, type ResaleSetting } from "@woco/shared";
import { named } from "@woco/shared/ai/link-text";
import { EVENT_LINK_DEFAULT_CURRENCY, type PreparedEvent, type PreparedQuestion } from "@woco/shared/event/event-link";
import { instantAt, wallClockAt } from "@woco/shared/event/zoned-time";
import { EVENT_TIME_ZONE } from "@woco/shared/ticket/card";
import type { SeatedSeries } from "../seating/seated-draft.js";
import { newSeatedDraft } from "../seating/seated-draft.js";
import { toLocalInput } from "./date.js";
import type { EventDraft, EventFormState } from "./event-drafts.js";
import { resaleFact, resaleOffered } from "./resale-settings.js";
import { newTier, newWave, tierFromLink } from "./ticket-tiers.js";

export function blankEventForm(): EventFormState {
  return {
    title: "", tagline: "", description: "", startDate: "", endDate: "", location: "", geo: undefined,
    tags: [], tiers: [newTier()], orderFields: [], claimMode: "email", collectEmail: true, collectInfo: false,
    admission: "general", seated: newSeatedDraft("GBP"), standingToo: false, resale: RESALE_NEW_EVENT,
  };
}

/** The same link always means the same draft, however it was written out or decorated on the way. */
export function linkDraftId(event: PreparedEvent): string {
  const { unread: _, ...said } = event;
  // Without what the link left out: a field added to links later must not make every earlier link a new event.
  const given = JSON.stringify(said, (_key, v) => (!v || (Array.isArray(v) && v.length === 0) ? undefined : v));
  return `link-${bytesToHex(sha256(utf8ToBytes(given))).slice(0, 24)}`;
}

/** As the form's own editor would make it: a private question marked as one, a phone number asked for as one. */
function questionField(q: PreparedQuestion, i: number): OrderField {
  const kind = orderFieldKind(q.label, q.options);
  const typed = kind.slot === "phone" ? "tel" : "text";
  return {
    id: `link_${i + 1}`,
    type: q.answer === "picked" ? "select" : q.answer === "ticked" ? "checkbox" : typed,
    label: q.label,
    required: q.required,
    health: kind.health,
    ...(q.options.length ? { options: q.options } : {}),
  };
}

/** The form a link fills in. What the link left out stays empty: nothing is guessed. */
export function draftFromLink(event: PreparedEvent, now = Date.now()): EventDraft {
  const unread = [...event.unread];
  // The pickers speak this device's clock; the link speaks the venue's.
  const pickerValue = (wall: string, time: string): string => {
    if (!wall || !event.timeZone) return wall;
    const at = instantAt(wall, event.timeZone);
    const value = at && toLocalInput(at);
    if (value && new Date(value).getTime() === at.getTime()) return value;
    if (value) {
      unread.push(`${time} falls in the hour this device's own clock goes through twice, which the date box cannot show, so it is blank. Set it from a device on the venue's time.`);
      return "";
    }
    unread.push(`${time} does not exist on that day at the venue (the clocks go forward), so it is blank.`);
    return "";
  };
  const place = [event.venue, event.address, event.city, countryName(event.country)].filter(Boolean).join(", ");
  const currency = event.currency || EVENT_LINK_DEFAULT_CURRENCY;
  const tiers = event.tickets.map((t) => tierFromLink({
    ...t,
    waves: t.waves.map((w) => {
      const sale = `The time the sale of ${named([t.name, w.name].filter(Boolean).join(" - "))}`;
      return { ...w, saleStart: pickerValue(w.saleStart, `${sale} opens`), saleEnd: pickerValue(w.saleEnd, `${sale} closes`) };
    }),
  }, currency));
  // No ticket in the link: our usual number of them is not the organiser's either.
  const noTicket = { ...newTier(), currency, waves: [newWave(null)] };
  return {
    v: 1,
    id: linkDraftId(event),
    updatedAt: now,
    form: {
      ...blankEventForm(),
      title: event.title,
      tagline: event.tagline,
      description: event.description,
      startDate: pickerValue(event.start, "The start time"),
      endDate: pickerValue(event.end, "The end time"),
      location: place,
      tags: event.genres.map((value) => ({ type: "genre" as const, value })),
      tiers: tiers.length ? tiers : [noTicket],
      orderFields: event.questions.map(questionField),
      collectInfo: event.questions.length > 0,
    },
    link: {
      timeZone: event.timeZone, place, venue: event.venue, address: event.address, city: event.city, currency: event.currency, unread,
    },
  };
}

export interface TicketFact {
  name: string;
  includes: string;
  /** "100", or "" when nobody has said. */
  quantity: string;
  /** "£12.50", or "". */
  price: string;
  /** What one buyer pays with the booking fee on top; "" when that is the price. */
  buyerPays: string;
  /** When it can be bought, on the venue's clock. */
  sale: string;
  /** Its sale is over before it is published: nobody could buy one. */
  saleOver: boolean;
}

/** What the person confirms. Every field is shown to them; a change to any asks again. */
export interface EventFacts {
  title: string;
  starts: string;
  ends: string;
  timeZone: string;
  /** The same start on this device's clock, when it differs from the venue's. */
  startsHere: string;
  /** The same start as the ticket prints it, when it differs from the venue's. */
  startsOnTicket: string;
  /** "" until a place is chosen. */
  place: string;
  tickets: TicketFact[];
  currency: string;
  /** What each buyer is asked besides their email. */
  questions: string[];
  /** "" when it is not offered for this event. */
  resale: string;
}

/** Nothing on the list is still blank or impossible. A tick against a gap would confirm nothing. */
export const factsComplete = (f: EventFacts): boolean =>
  !!(f.title && f.starts && f.ends && f.place && f.tickets.length) && f.tickets.every((t) => t.name && t.quantity && t.price && !t.saleOver);

type FactSeries =
  | { name: string; description?: string; totalSupply: number; payment?: PaymentConfig; saleStart?: string; saleEnd?: string }
  | SeatedSeries;

export const deviceTimeZone = (): string => Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";

/** A clock time in words: "Saturday 6 March 2027, 22:00". */
function clockInWords(wall: string): string {
  // Read as UTC and printed as UTC: the words are the clock's own, whatever zone it hangs in.
  const day = new Date(`${wall}Z`).toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
  return `${day.replace(",", "")}, ${wall.slice(11)}`;
}

/** "" for a price written any other way: 1.115 would show as one penny and charge another. */
const money = (currency: string, price: string): string =>
  /^\d{1,9}(?:\.\d{1,2})?$/.test(price) ? `${CURRENCY_SYMBOLS[currency] ?? `${currency} `}${Number(price).toFixed(2)}` : "";

const ON_SALE_AT_ONCE = "On sale as soon as you publish";

/** `inWords` takes a date box's value and says it on the venue's clock. */
function saleFacts(s: { saleStart?: string; saleEnd?: string }, inWords: (picker: string) => string): Pick<TicketFact, "sale" | "saleOver"> {
  const from = s.saleStart ? `On sale from ${inWords(s.saleStart)}` : ON_SALE_AT_ONCE;
  if (!s.saleEnd) return { sale: from, saleOver: false };
  return { sale: `${from}${s.saleStart ? "" : ","} until ${inWords(s.saleEnd)}`, saleOver: new Date(s.saleEnd).getTime() <= Date.now() };
}

function ticketFacts(series: readonly FactSeries[], inWords: (picker: string) => string): TicketFact[] {
  return series.flatMap((s): TicketFact[] => {
    if ("seating" in s) {
      const { bands, seats } = s.seating.plan;
      return s.seating.bands.map((b) => {
        const at = bands.findIndex((p) => p.id === b.id);
        return {
          name: `${s.name}: ${bands[at]?.name ?? b.id}`,
          includes: "",
          sale: ON_SALE_AT_ONCE,
          saleOver: false,
          quantity: String(seats.filter((seat) => seat.b === at).length),
          ...prices({ ...s.payment, price: b.price }),
        };
      });
    }
    return [{
      name: s.name, includes: s.description ?? "", quantity: s.totalSupply > 0 ? String(s.totalSupply) : "",
      ...prices(s.payment), ...saleFacts(s, inWords),
    }];
  });
}

function prices(payment: PaymentConfig | undefined): Pick<TicketFact, "price" | "buyerPays"> {
  if (!payment) return { price: "", buyerPays: "" };
  const price = money(payment.currency, payment.price);
  const all = headlinePrice(payment)?.label ?? "";
  return { price, buyerPays: all === price ? "" : all };
}

function questionFact(f: OrderField): string {
  const asked = f.label.trim() || "A question with no words yet";
  const choices = f.type === "select" && f.options?.length ? ` (${f.options.join(" / ")})` : "";
  // A sensitive question is optional at checkout whatever its own box says.
  return `${asked}${choices}${isHealthField(f) ? " - sensitive, so optional" : f.required ? " - must be answered" : ""}`;
}

export function eventFacts(e: {
  title: string; startDate: string; endDate: string; location: string; hasPlace: boolean;
  series: readonly FactSeries[]; orderFields: readonly OrderField[]; timeZone: string; resale: ResaleSetting | null;
}): EventFacts {
  const inWords = (picker: string, zone = e.timeZone): string => {
    const at = new Date(picker);
    return Number.isFinite(at.getTime()) ? clockInWords(wallClockAt(at, zone)) : "";
  };
  const starts = inWords(e.startDate);
  const elsewhere = (zone: string) => {
    const there = inWords(e.startDate, zone);
    return there === starts ? "" : there;
  };
  return {
    title: e.title.trim(),
    starts,
    ends: inWords(e.endDate),
    timeZone: e.timeZone,
    startsHere: elsewhere(deviceTimeZone()),
    startsOnTicket: elsewhere(EVENT_TIME_ZONE),
    place: e.hasPlace ? e.location.trim() : "",
    tickets: ticketFacts(e.series, inWords),
    currency: e.series.find((s) => s.payment)?.payment?.currency ?? "",
    questions: e.orderFields.filter((f) => f.id !== ORDER_EMAIL_FIELD_ID).map(questionFact),
    resale: resaleOffered(e.series) ? resaleFact(e.resale, e) : "",
  };
}
