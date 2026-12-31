/**
 * An event's details inside its own page, so the page shows the event before any script or
 * server answers. They are there twice: as words (read as they are by a crawler, and by a
 * visitor while the script loads) and as data the page draws itself from at once. Both are
 * what was true at publish: the page replaces them with the live event, and nobody buys on them.
 *
 * The server projects an event to final display values here, dates and prices in words included,
 * so that nothing two separately deployed builds could work out differently (a fee rule, a time
 * zone table) runs where the browser and the server must render the same bytes. A browser sends
 * the details back with its build, and `parseEventPageDetails` takes nothing but this shape.
 */
import { isLdDate, ldDate } from "../event/jsonld.js";
import { headlinePrice, headlinePriceLine } from "../event/fees.js";
import type { EventFeed, SeriesSummary } from "../event/types.js";
import { EVENT_TIME_ZONE, ticketWhen } from "../ticket/card.js";
import { escapeHtmlAttribute as esc } from "./render.js";

/** What marks a runtime release that draws a page from these details and takes its words away (site.html). */
export const EVENT_DETAILS_MARK = '<meta name="woco-event-details" content="">';

/** Where one ticket type's sold count is on chain: the server's registration record, never the event's own claim. */
export interface EventPageLedger {
  chainId: number;
  /** Lowercase 0x address. */
  contract: string;
  /** Lowercase bytes32, 0x-prefixed. */
  onChainEventId: string;
}

export interface EventPageSeries {
  seriesId: string;
  name: string;
  description?: string;
  wave?: string;
  saleStart?: string;
  saleEnd?: string;
  /** The headline price, booking fee included ("£12.50"). Absent: nobody can pay for it. */
  price?: string;
  /** The booking fee in it ("£1.00"). */
  fee?: string;
  supply: number;
  seated?: true;
  ledger?: EventPageLedger;
}

export interface EventPageDetails {
  startDate: string;
  endDate?: string;
  /** Start and end in words, with the time zone named. */
  when: string;
  tagline?: string;
  description?: string;
  location?: string;
  /** The gateway the event's picture was uploaded to. */
  storedOn?: string;
  /** Cheapest to dearest, in words. */
  price?: string;
  cancelled?: true;
  series: EventPageSeries[];
}

/** What `window.SITE_CONFIG.eventPage` holds on a page published with details. */
export interface EventPageShown extends EventPageDetails {
  title: string;
  imageHash?: string;
}

const MAX = { tagline: 300, description: 20_000, location: 300, storedOn: 100, price: 60, when: 160, name: 200, about: 1_000, wave: 100 } as const;
export const EVENT_PAGE_SERIES_MAX = 50;
/** Of the whole as JSON. Escaped twice over, that still fits the page (`SITE_HTML_MAX_BYTES`). */
export const EVENT_PAGE_DETAILS_MAX_CHARS = 30_000;

type Fields = Record<string, (v: unknown) => boolean>;
const textOf = (max: number) => (v: unknown): boolean => typeof v === "string" && v.length >= 1 && v.length <= max;
const isTrue = (v: unknown): boolean => v === true;
const isCount = (v: unknown): boolean => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const matches = (re: RegExp) => (v: unknown): boolean => typeof v === "string" && re.test(v);

/** Known keys only, every one of them right, the `needed` ones there. */
function fits(v: unknown, fields: Fields, needed: readonly string[]): boolean {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  const o = v as Record<string, unknown>;
  return needed.every((k) => o[k] !== undefined) &&
    Object.keys(o).every((k) => Object.prototype.hasOwnProperty.call(fields, k) && fields[k]!(o[k]));
}

const LEDGER: Fields = {
  chainId: (v) => isCount(v) && v !== 0,
  contract: matches(/^0x[0-9a-f]{40}$/),
  onChainEventId: matches(/^0x[0-9a-f]{64}$/),
};
const SERIES: Fields = {
  seriesId: matches(/^[0-9a-zA-Z_-]{1,100}$/),
  name: textOf(MAX.name),
  description: textOf(MAX.about),
  wave: textOf(MAX.wave),
  saleStart: isLdDate,
  saleEnd: isLdDate,
  price: textOf(MAX.price),
  fee: textOf(MAX.price),
  supply: isCount,
  seated: isTrue,
  ledger: (v) => fits(v, LEDGER, Object.keys(LEDGER)),
};
const DETAILS: Fields = {
  startDate: isLdDate,
  endDate: isLdDate,
  when: textOf(MAX.when),
  tagline: textOf(MAX.tagline),
  description: textOf(MAX.description),
  location: textOf(MAX.location),
  storedOn: (v) => textOf(MAX.storedOn)(v) && (v as string).startsWith("https://"),
  price: textOf(MAX.price),
  cancelled: isTrue,
  series: (v) => Array.isArray(v) && v.length <= EVENT_PAGE_SERIES_MAX && v.every((s) => fits(s, SERIES, ["seriesId", "name", "supply"])),
};

/** Details a browser sends back with its build, or null. Strict and never normalising. */
export function parseEventPageDetails(v: unknown): EventPageDetails | null {
  if (!fits(v, DETAILS, ["startDate", "when", "series"])) return null;
  const d = v as EventPageDetails;
  if (new Set(d.series.map((s) => s.seriesId)).size !== d.series.length) return null;
  return JSON.stringify(d).length <= EVENT_PAGE_DETAILS_MAX_CHARS ? d : null;
}

/** "Saturday 14 November 2026, 22:00 - 04:00 GMT". An event of more than a day names the day it ends. */
function inWords(start: string, end: string | undefined): string {
  const zone = (iso: string) =>
    new Intl.DateTimeFormat("en-GB", { timeZone: EVENT_TIME_ZONE, timeZoneName: "short" })
      .formatToParts(new Date(iso)).find((p) => p.type === "timeZoneName")?.value ?? "";
  const at = (iso: string, until?: string) => {
    const w = ticketWhen(iso, until, "long");
    return `${w.day}, ${w.time} ${zone(iso)}`;
  };
  if (!end || Date.parse(end) - Date.parse(start) <= 24 * 3_600_000) return at(start, end);
  return `${at(start)} - ${at(end)}`;
}

/** Only what is there: an absent value is an absent key, as the check above has it. */
function present<T extends object>(o: { [K in keyof T]: T[K] | undefined }): T {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== "")) as T;
}
const words = (v: unknown): string | undefined => (typeof v === "string" ? v.trim() || undefined : undefined);

/**
 * An event as its page shows it, or null when any of it does not fit: a page then has only its
 * head, as before, rather than half an event. `ledger` is the server's record of where a ticket
 * type sells; one it does not know is left out, and the page asks the server how many are left.
 */
export function eventPageDetails(
  event: EventFeed,
  known: { cancelled: boolean; ledger: (seriesId: string) => EventPageLedger | null },
): EventPageDetails | null {
  const startDate = ldDate(event.startDate);
  if (!startDate || !Array.isArray(event.series) || event.series.length > EVENT_PAGE_SERIES_MAX) return null;
  const endDate = ldDate(event.endDate);
  const series = event.series.map((s: SeriesSummary) => {
    const price = headlinePrice(s.payment);
    return present<EventPageSeries>({
      seriesId: s.seriesId,
      name: words(s.name) ?? "Ticket",
      description: words(s.description),
      wave: words(s.wave),
      saleStart: ldDate(s.saleStart),
      saleEnd: ldDate(s.saleEnd),
      price: price?.label,
      fee: price?.feeLabel ?? undefined,
      supply: s.totalSupply,
      seated: s.seating ? true : undefined,
      ledger: known.ledger(s.seriesId) ?? undefined,
    });
  });
  return parseEventPageDetails(present<EventPageDetails>({
    startDate,
    endDate,
    when: inWords(startDate, endDate),
    tagline: words(event.tagline),
    description: words(event.description),
    location: words(event.location),
    storedOn: words(event.gatewayUrl),
    price: headlinePriceLine(event.series) ?? undefined,
    cancelled: known.cancelled ? true : undefined,
    series,
  }));
}

/**
 * The page's own look, before its stylesheet is there: the same measures as EventPage.svelte, so
 * nothing jumps when the page draws itself over these words. Removed with them.
 */
const LOOK =
  "html{background:var(--bg,#0B0B09)}body{margin:0}" +
  ".page-words{box-sizing:border-box;max-width:840px;margin:0 auto;padding:.25rem 1.25rem 5rem;color:var(--text-secondary,#B5AC9D);font:.9375rem/1.5 \"Space Grotesk\",system-ui,-apple-system,sans-serif}" +
  ".page-words main{max-width:640px;margin:0 auto}" +
  ".page-words img{display:block;width:100%;height:auto;margin-bottom:1.5rem}" +
  ".page-words h1,.page-words h2,.page-words strong{color:var(--text,#F2EBE0)}" +
  ".page-words h1{font-size:2rem;font-weight:800;letter-spacing:-.03em;line-height:1.15;margin:1.5rem 0 .5rem}" +
  "@media(max-width:480px){.page-words h1{font-size:1.5rem}}" +
  ".page-words h2{font-size:1.125rem;font-weight:700;letter-spacing:-.01em;margin:1.75rem 0 .875rem}" +
  ".page-words p,.page-words li{margin:0 0 .6rem;overflow-wrap:anywhere}" +
  ".page-words ul{list-style:none;margin:0;padding:0}" +
  ".page-words .tagline{font-size:1.125rem;font-weight:500;margin-bottom:1.25rem}" +
  ".page-words .about{white-space:pre-wrap;line-height:1.75}";

/**
 * The event as plain HTML. Organiser text goes straight in, so every value passes the escape.
 * `on`: the website it is a page of, its menu and look as HTML and CSS ready to use.
 */
export function eventPageWordsHtml(d: EventPageShown, imageUrl: string | undefined, on: { nav: string; look: string } = { nav: "", look: "" }): string {
  const p = (v: string | undefined, attr = ""): string => (v ? `<p${attr}>${esc(v)}</p>` : "");
  const tickets = d.series.map((s) =>
    `<li><strong>${esc(s.name)}</strong>${s.price ? ` ${esc(s.price)}${s.fee ? ` (incl. ${esc(s.fee)} booking fee)` : ""}` : ""}${s.description ? `<br>${esc(s.description)}` : ""}</li>`).join("");
  return `<div class="page-words"><style>${LOOK}${on.look}</style>${on.nav}<main>` +
    (imageUrl ? `<img src="${esc(imageUrl)}" alt="${esc(d.title)}">` : "") +
    `<h1>${esc(d.title)}</h1>` +
    p(d.tagline, ` class="tagline"`) +
    (d.cancelled ? `<p><strong>This event has been cancelled.</strong></p>` : "") +
    `<p><time datetime="${esc(d.startDate)}">${esc(d.when)}</time></p>` +
    p(d.location) +
    p(d.price) +
    (tickets && !d.cancelled ? `<h2>Tickets</h2><ul>${tickets}</ul>` : "") +
    (d.description ? `<h2>About</h2>${p(d.description, ` class="about"`)}` : "") +
    `</main></div>`;
}
