/**
 * From an event link to the form, and from the form back to the plain list a person confirms
 * before it goes on sale. The list is worked out from what publish will send, never from the
 * link: an edit, or Stripe changing the currency, shows here.
 */
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";
import { countryName, headlinePrice, CURRENCY_SYMBOLS, type PaymentConfig } from "@woco/shared";
import { EVENT_LINK_DEFAULT_CURRENCY, type PreparedEvent } from "@woco/shared/event/event-link";
import { instantAt, wallClockAt } from "@woco/shared/event/zoned-time";
import { EVENT_TIME_ZONE } from "@woco/shared/ticket/card";
import type { SeatedSeries } from "../seating/seated-draft.js";
import { newSeatedDraft } from "../seating/seated-draft.js";
import { toLocalInput } from "./date.js";
import type { EventDraft, EventFormState } from "./event-drafts.js";
import { newTier, tierFromLink } from "./ticket-tiers.js";

export function blankEventForm(): EventFormState {
  return {
    title: "", tagline: "", description: "", startDate: "", endDate: "", location: "", geo: undefined,
    tags: [], tiers: [newTier()], orderFields: [], claimMode: "email", collectEmail: true, collectInfo: false,
    admission: "general", seated: newSeatedDraft("GBP"), standingToo: false,
  };
}

/** The same link always means the same draft, however it was written out or decorated on the way. */
export function linkDraftId(event: PreparedEvent): string {
  const { unread: _, ...said } = event;
  return `link-${bytesToHex(sha256(utf8ToBytes(JSON.stringify(said)))).slice(0, 24)}`;
}

/** The form a link fills in. What the link left out stays empty: nothing is guessed. */
export function draftFromLink(event: PreparedEvent, now = Date.now()): EventDraft {
  const unread = [...event.unread];
  // The pickers speak this device's clock; the link speaks the venue's.
  const pickerValue = (wall: string, which: string): string => {
    if (!wall || !event.timeZone) return wall;
    const at = instantAt(wall, event.timeZone);
    const value = at && toLocalInput(at);
    if (value && new Date(value).getTime() === at.getTime()) return value;
    if (value) {
      unread.push(`The ${which} time falls in the hour this device's own clock goes through twice, which the date box cannot show, so it is blank. Set it from a device on the venue's time.`);
      return "";
    }
    unread.push(`The ${which} time does not exist on that day at the venue (the clocks go forward), so it is blank.`);
    return "";
  };
  const place = [event.venue, event.city, countryName(event.country)].filter(Boolean).join(", ");
  return {
    v: 1,
    id: linkDraftId(event),
    updatedAt: now,
    form: {
      ...blankEventForm(),
      title: event.title,
      tagline: event.tagline,
      description: event.description,
      startDate: pickerValue(event.start, "start"),
      endDate: pickerValue(event.end, "end"),
      location: place,
      tiers: (event.tickets.length ? event.tickets : [{ name: newTier().tierName, price: "", quantity: null }]).map((t) => tierFromLink(t, event.currency || EVENT_LINK_DEFAULT_CURRENCY)),
    },
    link: { timeZone: event.timeZone, place, currency: event.currency, unread },
  };
}

export interface TicketFact {
  name: string;
  /** "100", or "" when nobody has said. */
  quantity: string;
  /** "£12.50", or "". */
  price: string;
  /** What one buyer pays with the booking fee on top; "" when that is the price. */
  buyerPays: string;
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
}

/** Nothing on the list is still blank. A tick against a gap would confirm nothing. */
export const factsComplete = (f: EventFacts): boolean =>
  !!(f.title && f.starts && f.ends && f.place && f.tickets.length) && f.tickets.every((t) => t.name && t.quantity && t.price);

type FactSeries = { name: string; totalSupply: number; payment?: PaymentConfig } | SeatedSeries;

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

function ticketFacts(series: readonly FactSeries[]): TicketFact[] {
  return series.flatMap((s): TicketFact[] => {
    if ("seating" in s) {
      const { bands, seats } = s.seating.plan;
      return s.seating.bands.map((b) => {
        const at = bands.findIndex((p) => p.id === b.id);
        return {
          name: `${s.name}: ${bands[at]?.name ?? b.id}`,
          quantity: String(seats.filter((seat) => seat.b === at).length),
          ...prices({ ...s.payment, price: b.price }),
        };
      });
    }
    return [{ name: s.name, quantity: s.totalSupply > 0 ? String(s.totalSupply) : "", ...prices(s.payment) }];
  });
}

function prices(payment: PaymentConfig | undefined): Pick<TicketFact, "price" | "buyerPays"> {
  if (!payment) return { price: "", buyerPays: "" };
  const price = money(payment.currency, payment.price);
  const all = headlinePrice(payment)?.label ?? "";
  return { price, buyerPays: all === price ? "" : all };
}

export function eventFacts(e: {
  title: string; startDate: string; endDate: string; location: string; hasPlace: boolean;
  series: readonly FactSeries[]; timeZone: string;
}): EventFacts {
  const start = e.startDate ? new Date(e.startDate) : null;
  const end = e.endDate ? new Date(e.endDate) : null;
  const inWords = (at: Date | null, zone: string) => (at && Number.isFinite(at.getTime()) ? clockInWords(wallClockAt(at, zone)) : "");
  const starts = inWords(start, e.timeZone);
  const elsewhere = (zone: string) => {
    const there = inWords(start, zone);
    return there === starts ? "" : there;
  };
  return {
    title: e.title.trim(),
    starts,
    ends: inWords(end, e.timeZone),
    timeZone: e.timeZone,
    startsHere: elsewhere(deviceTimeZone()),
    startsOnTicket: elsewhere(EVENT_TIME_ZONE),
    place: e.hasPlace ? e.location.trim() : "",
    tickets: ticketFacts(e.series),
    currency: e.series.find((s) => s.payment)?.payment?.currency ?? "",
  };
}
