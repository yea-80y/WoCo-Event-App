/**
 * The events a page lists, found by their shape alone: the same block again and again, each with
 * a date, a name and a link. Nothing here knows who made the website. What a class or a tag is
 * called only helps to choose between two answers, never to find one.
 */
import { datesIn, timesIn, type Today, type WrittenDate, type WrittenTime } from "./page-dates.js";

/** What is asked of a page's element: a browser's own has it, and a test can make one. */
export interface PageElement {
  readonly nodeType: number;
  readonly tagName: string;
  readonly childNodes: ArrayLike<PageNode>;
  readonly attributes: ArrayLike<{ readonly name: string; readonly value: string }>;
  getAttribute(name: string): string | null;
}
export type PageNode = PageElement | { readonly nodeType: number; readonly nodeValue: string | null };

export interface FoundEvent {
  title: string;
  /** `YYYY-MM-DD`, or with `THH:MM`. */
  starts: string;
  /** Addresses in the block, as written, the event's own page first. */
  links: string[];
  picture?: string;
  place?: string;
}

const NODES_MAX = 60_000;
const TEXT_MAX = 1_500_000;
/** Four times what a website's list may hold. */
export const EVENTS_READ_MAX = 400;
/** More than one event is told in: such a block holds a whole page. */
const CARD_TEXT_MAX = 12_000;
const CARD_PARTS_MAX = 1_500;
const SKIP = new Set(["script", "style", "noscript", "template", "svg", "iframe", "nav", "footer", "select", "option"]);
const INLINE = new Set(["a", "span", "b", "strong", "i", "em", "small", "abbr", "time", "sup", "sub", "mark", "u", "label"]);

/** One element with where its words stand in the page's, so that asking about any part costs a look-up. */
interface Part { el: PageElement; tag: string; hint: string; from: number; to: number; at: number; end: number; kids: Part[]; parent: Part | null }

interface Page { text: string; root: Part; parts: Part[]; dates: WrittenDate[]; times: WrittenTime[]; exact: { at: number; day: string; time?: string }[] }

const isElement = (n: PageNode): n is PageElement => n.nodeType === 1;
const attr = (el: PageElement, name: string): string => el.getAttribute(name)?.trim() ?? "";

/** `2027-01-09T19:00:00`, from a date the page gives to machines. The clock is the venue's unless it says `Z`. */
export function machineDate(raw: string, zone?: string): { day: string; time?: string } | null {
  const m = /^(\d{4})-(\d\d)-(\d\d)(?:[T ](\d\d):(\d\d)(?::\d\d(?:\.\d{1,9})?)?\s?(Z|[+-]\d\d:?\d\d)?)?$/.exec(raw.trim().slice(0, 40));
  if (!m || Number.isNaN(Date.parse(`${m[1]}-${m[2]}-${m[3]}T00:00:00Z`))) return null;
  if (m[6] === "Z" || (m[6] && zone)) return clockIn(Date.parse(raw.trim().replace(" ", "T").replace(/([+-]\d\d)(\d\d)$/, "$1:$2")), zone);
  return { day: `${m[1]}-${m[2]}-${m[3]}`, ...(m[4] && Number(m[4]) < 24 ? { time: `${m[4]}:${m[5]}` } : {}) };
}

/** Making one costs more than a hundred uses of it, and a page may hold a hundred thousand moments. */
const clocks = new Map<string, Intl.DateTimeFormat>();
function clockFor(timeZone: string | undefined): Intl.DateTimeFormat {
  const known = clocks.get(timeZone ?? "");
  if (known) return known;
  const made = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  clocks.set(timeZone ?? "", made);
  return made;
}

/** What the clock on the wall says there at that moment; without a zone, on this device. */
export function clockIn(at: number, zone?: string): { day: string; time: string } | null {
  if (Number.isNaN(at) || Math.abs(at) > 8e15) return null;
  const read = (timeZone: string | undefined) => {
    const p = Object.fromEntries(clockFor(timeZone).formatToParts(at).map((x) => [x.type, x.value]));
    return { day: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}` };
  };
  try { return read(zone); } catch { return read(undefined); }
}

export function readPage(body: PageElement, today: Today): Page {
  let text = "", nodes = 0;
  const exact: Page["exact"] = [], parts: Part[] = [];
  const walk = (el: PageElement, tag: string, parent: Part | null): Part => {
    if (!INLINE.has(tag)) text += "\n";
    const part: Part = { el, tag, hint: `${attr(el, "class").slice(0, 300)} ${attr(el, "itemprop")}`.toLowerCase(), from: text.length, to: 0, at: parts.length, end: 0, kids: [], parent };
    parts.push(part);
    const machine = attr(el, "datetime") || (tag === "abbr" ? attr(el, "title") : "") || (/^(?:start|end)date$/.test(attr(el, "itemprop").toLowerCase()) ? attr(el, "content") : "");
    const said = machine ? machineDate(machine) : null;
    if (said && !/enddate/i.test(attr(el, "itemprop")) && !/\bdtend\b/.test(part.hint)) exact.push({ at: text.length, ...said });
    for (let i = 0; i < el.childNodes.length && nodes < NODES_MAX && text.length < TEXT_MAX; i++) {
      const n = el.childNodes[i]!;
      nodes++;
      if (n.nodeType === 3) text += ((n as { nodeValue: string | null }).nodeValue ?? "").replace(/\s+/g, " ");
      else if (isElement(n)) {
        const name = n.tagName.toLowerCase();
        if (!SKIP.has(name) && n.getAttribute("hidden") === null) part.kids.push(walk(n, name, part));
      }
    }
    part.to = text.length;
    part.end = parts.length;
    // Words of two elements side by side are two words: "<b>Jan</b><b>6</b>".
    text += INLINE.has(tag) ? " " : "\n";
    return part;
  };
  const root = walk(body, "body", null);
  return { text, root, parts, dates: datesIn(text, today), times: timesIn(text), exact };
}

/** Those standing in [from, to), of a list in the order of the page. */
function within<T>(list: readonly T[], at: (x: T) => number, from: number, to: number): T[] {
  let lo = 0, hi = list.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (at(list[mid]!) < from) lo = mid + 1; else hi = mid; }
  const out: T[] = [];
  for (let i = lo; i < list.length && at(list[i]!) < to && out.length < 40; i++) out.push(list[i]!);
  return out;
}

/** What buttons and badges are made of. A name may begin with one of these ("Show of Hands", "Ticket to Ride"), but not go on like one. */
const LABELS = new Set(("more full event events view see show shows find out read learn get buy book booking order click tap ticket tickets detail details info information here now sold free sale on from "
  + "rsvp register share cancelled postponed rescheduled last few low availability remaining live music next previous upcoming latest coming soon door doors open opens date dates time times start starts "
  + "curfew entry general your all online website page listing listings about for and this via").split(" "));
/** Said on every block, so never what one is called. A heading is only that if all of it is; elsewhere "Read more about ..." is too. */
function isLabel(said: string, heading: boolean): boolean {
  if (/^(?:[£$€]|add to )/i.test(said)) return true;
  const all = said.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  return all.slice(0, heading ? all.length : 2).every((w, i) => LABELS.has(w) || (i > 0 && /^\d+$/.test(w)));
}
const NAMEY = /title|name|heading|headline|summary|artist|\bh[1-3]\b/;
const NOT_NAMEY = /venue|location|place|date|time|price|cost|badge|tag|label|genre|categor|support|presenter|promoter|status|button|btn|cta|strapline|subtitle|excerpt|descri|month|day/;
const words = (s: string): string => s.replace(/\s+/g, " ").trim();

/** A part and all it holds, in the order of the page. */
const inside = (page: Page, part: Part): Part[] => page.parts.slice(part.at, part.end);

/** A time says when it starts only beside the date, or where it is called so: a page also says when tickets go on sale. */
const STARTS_AT = /\b(?:doors?|starts?|starting|time|kick-?off|commences?|begins?)(?: open)?(?: (?:from|at))?[\s:.\-–]*$/i;
const ON_SALE = /\bsales?\b|book|box office|priority|presale/i;
const NOT_ITS_DAY = /\b(?:sales?|booking|available|until|till?|ends?|closes?|posted|published|updated)(?: (?:from|on|at|opens?|begins?|starts?))?[\s:.\-–]*$/i;
const ENDS = /\b(?:until|till?|ends?|finish(?:es)?|closes?|curfew|last entry|posted|published|updated)[\s\w:]{0,8}$/i;
function timeOf(page: Page, card: Part, day: string): string | undefined {
  const said = (t: WrittenTime, back: number): string => page.text.slice(Math.max(card.from, t.from - back), t.from);
  const times = within(page.times, (x) => x.from, card.from, card.to).filter((t) => !ENDS.test(said(t, 24)) && !ON_SALE.test(said(t, 70)));
  const dates = within(page.dates, (x) => x.from, card.from, card.to).filter((d) => d.day === day);
  // "31 December - 1 January, 8.30pm": the time stands after the whole run.
  const last = dates.at(-1), next = last && within(page.dates, (x) => x.from, last.to, Math.min(last.to + 16, card.to))[0];
  if (last && next && /^\s*[-–—]\s*$/.test(page.text.slice(last.to, next.from))) dates.push(next);
  const beside = times.find((t) => dates.some((d) => {
    const between = t.from - d.to;
    return between >= 0 && between <= 24 && !/\p{L}{2,}/u.test(page.text.slice(d.to, t.from).replace(/\b(?:doors?|starts?|time|from|at|open)\b/gi, ""));
  }));
  return (beside ?? times.find((t) => STARTS_AT.test(said(t, 14))))?.time;
}

/** `s` with its dates and times out: what is left of "Sat 30 Jan - Do Nothing" is the name. */
function withoutDates(page: Page, part: { from: number; to: number }): string {
  let out = "", at = part.from;
  for (const d of [...within(page.dates, (x) => x.from, part.from, part.to), ...within(page.times, (x) => x.from, part.from, part.to)].sort((a, b) => a.from - b.from)) {
    if (d.from < at) continue;
    out += page.text.slice(at, d.from);
    at = d.to;
  }
  // Lines of one name are a list of its parts: "Bob Log III", "Hens Bens".
  const lines = (out + page.text.slice(Math.min(at, part.to), part.to)).split("\n").map(words).filter(Boolean);
  return lines.reduce((a, b) => (a ? `${a}${/[\p{L}\p{N})]$/u.test(a) ? "," : ""} ${b}` : b), "").replace(/^[\s\-–—|:,.@•·/]+|[\s\-–—|:,•·/]+$/g, "");
}

/** What it is called, by itself and by whatever is wrapped round it and nothing else. */
function calledIn(page: Page, part: Part, card: Part): string {
  const said = page.text.slice(part.from, part.to).trim();
  let hint = part.hint;
  for (let up = part.parent; up && up !== card && up.to - up.from < said.length + 12 && page.text.slice(up.from, up.to).trim() === said; up = up.parent) hint += ` ${up.hint}`;
  return hint;
}

function nameIn(page: Page, parts: readonly Part[]): string {
  let best = "", most = 0;
  let order = 0;
  for (const p of parts) {
    if (p.to - p.from > 400) continue;
    // Whole headings and whole links, not the pieces they are made of.
    const heading = /^h[1-6]$/.test(p.tag);
    if (!heading && p.tag !== "a" && !NAMEY.test(p.hint) && p.kids.some((k) => !INLINE.has(k.tag) && k.tag !== "br")) continue;
    const said = withoutDates(page, p);
    if (said.length < 2 || said.length > 200 || !/\p{L}/u.test(said) || isLabel(said, heading)) continue;
    const called = calledIn(page, p, parts[0]!);
    const score = (heading ? 40 - 4 * Number(p.tag[1]) : 0) + (NAMEY.test(called) ? 16 : 0) - (NOT_NAMEY.test(called) ? 26 : 0) + (p.tag === "a" || p.parent?.tag === "a" ? 10 : 0)
      + (said.length > 120 ? -14 : 0) - Math.min(order++, 12);
    if (!best || score > most) [best, most] = [said, score];
  }
  if (best) return best;
  // A picture's words, unless they are only the date again.
  for (const p of parts) {
    const alt = p.tag === "img" ? words(attr(p.el, "alt")).slice(0, 200) : "";
    if (alt.length > 2 && !isLabel(alt, true) && datesIn(alt, { day: "2000-01-01" }).length === 0) return alt;
  }
  return "";
}

/** "/files/poster.jpg?w=300", whatever the page calls the attribute it is in. */
const PICTURE_FILE = /\.(?:jpe?g|png|webp|gif|avif)(?:$|[?#&])/i;
const NOT_PICTURE = /^data:|(?:blank|grey|gray|placeholder|spacer|pixel|loading|transparent)[\w-]*\.(?:gif|png|svg)|\.svg(?:$|\?)/i;
/** The widest of a `srcset`. Addresses in one may hold commas, but not blanks. */
function widest(srcset: string): string {
  let best = "", most = 0;
  for (const m of srcset.slice(0, 8_000).matchAll(/(\S+)\s+(\d+(?:\.\d+)?)[wx](?:,|\s|$)/g)) if (Number(m[2]) > most) [best, most] = [m[1]!.replace(/^,/, ""), Number(m[2])];
  return best;
}
/** Where a picture is, wherever a page that loads them late keeps it. */
export function pictureOf(el: PageElement): string {
  const own: string[] = [], tag = el.tagName.toLowerCase();
  for (let i = 0; i < Math.min(el.attributes.length, 60); i++) {
    const { name, value } = el.attributes[i]!;
    if (/srcset/i.test(name)) own.unshift(widest(value));
    else if (/^data-.*(?:src|image|img|bg|background|original|poster)/i.test(name) && PICTURE_FILE.test(value) && !/[\s{"<]/.test(value)) own.push(value.trim());
  }
  if (tag === "img") own.push(attr(el, "src"));
  own.push(/background(?:-image)?\s*:[^;]{0,200}?url\(\s*["']?([^"')\s]{1,2000})/i.exec(attr(el, "style").slice(0, 4_000))?.[1] ?? "");
  return own.find((s) => s && !NOT_PICTURE.test(s)) ?? "";
}

function linksIn(card: Part, parts: readonly Part[]): Part[] {
  const out: Part[] = [];
  for (let up: Part | null = card; up; up = up.parent) if (up.tag === "a") out.push(up);
  for (const p of parts) if (p.tag === "a" && p !== card && out.length < 40) out.push(p);
  return out.filter((p) => /^(?!#|javascript:|mailto:|tel:|data:)\S/i.test(attr(p.el, "href")));
}

/** A button that opens the seller's window holds the seller's address too, for when it cannot. */
function heldLink(p: Part): string[] {
  if (p.tag !== "button" && p.tag !== "a") return [];
  const out: string[] = [];
  for (let i = 0; i < Math.min(p.el.attributes.length, 60); i++) {
    const { name, value } = p.el.attributes[i]!;
    const found = name.startsWith("data-") ? /https:\/\/[^\s"'<>\\]{4,500}/.exec(value.slice(0, 4_000).replaceAll("\\/", "/"))?.[0] : undefined;
    if (found && !PICTURE_FILE.test(found)) out.push(found);
  }
  return out;
}

function readCard(page: Page, card: Part, today: string): FoundEvent | "over" | null {
  if (card.to - card.from > CARD_TEXT_MAX || card.end - card.at > CARD_PARTS_MAX) return null;
  const parts = inside(page, card);
  const links = linksIn(card, parts);
  if (links.length === 0) return null;
  const said = within(page.exact, (x) => x.at, card.from, card.to + 1)[0]
    ?? within(page.dates, (x) => x.from, card.from, card.to).find((d) => !NOT_ITS_DAY.test(page.text.slice(Math.max(card.from, d.from - 24), d.from)));
  if (!said) return null;
  const title = nameIn(page, parts);
  if (!title) return null;
  // On now, or gone. The end of a run is not a day it starts.
  if (said.day < today) return "over";
  const time = ("time" in said ? said.time : undefined) ?? timeOf(page, card, said.day);
  const place = parts.find((p) => (p.tag === "address" || /venue|location/.test(p.hint)) && p.to - p.from < 200 && !isLabel(words(page.text.slice(p.from, p.to)), false));
  const placeName = place ? withoutDates(page, place) : "";
  const picture = parts.map((p) => pictureOf(p.el)).find(Boolean);
  const own = links.find((p) => p.from <= card.from || withoutDates(page, p).includes(title)) ?? links[0]!;
  return {
    title,
    starts: time ? `${said.day}T${time}` : said.day,
    links: [...new Set([...[own, ...links].map((p) => attr(p.el, "href")), ...parts.flatMap(heldLink)])].slice(0, 16),
    ...(picture ? { picture } : {}),
    ...(placeName && placeName !== title && /\p{L}/u.test(placeName) ? { place: placeName } : {}),
  };
}

const first = (hint: string): string => hint.trim().split(/\s/, 1)[0] ?? "";

/** Every event the page lists, and how many of them have already begun. */
export function eventsInCards(page: Page, today: string): { events: FoundEvent[]; over: number } {
  const events: { at: number; event: FoundEvent }[] = [];
  const kinds = new Set<string>();
  let over = 0;
  const kind = (p: Part): string => `${p.tag}.${first(p.hint)}`;

  const lists = (part: Part): boolean => {
    let held = false;
    const loose: Part[] = [];
    for (const kid of part.kids) {
      // Nothing with a date in it means nothing to find below.
      if (within(page.dates, (x) => x.from, kid.from, kid.to).length === 0 && within(page.exact, (x) => x.at, kid.from, kid.to + 1).length === 0) continue;
      if (lists(kid)) held = true;
      else loose.push(kid);
    }
    const read = new Map(loose.map((p) => [p, readCard(page, p, today)]));
    const alike = loose.filter((p) => read.get(p) && loose.some((o) => o !== p && o.tag === p.tag && read.get(o)));
    // Two blocks that go to one page on one day are one event told in two parts. A page for each day is one box office.
    const own = new Set(alike.map((p) => { const r = read.get(p); return r && r !== "over" ? `${r.starts.slice(0, 10)} ${r.links[0]}` : p; }));
    if (alike.length >= 2 && own.size >= 2) {
      for (const p of alike) { kinds.add(kind(p)); take(p, read.get(p)!); }
      held = true;
    } else if (held) {
      for (const p of loose) alone.push(p);
    }
    return held;
  };
  const alone: Part[] = [];
  const take = (p: Part, r: FoundEvent | "over") => { if (r === "over") over++; else if (events.length < EVENTS_READ_MAX) events.push({ at: p.from, event: r }); };
  lists(page.root);
  // A month with one event in it holds no list, but its one block is of the kind the others are.
  for (const p of alone) for (const q of inside(page, p)) if (kinds.has(kind(q)) && first(q.hint)) { const r = readCard(page, q, today); if (r) { take(q, r); break; } }
  return { events: events.sort((a, b) => a.at - b.at).map((e) => e.event), over };
}
