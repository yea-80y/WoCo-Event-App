/**
 * The events on a web page somebody already has: read from what the page shows and from the data it
 * carries, put together, and tidied into what a WoCo website can list. Everything runs in the
 * organiser's own browser, and nothing is added until they have looked.
 */
import { isOutsideStart, OUTSIDE_EVENT_LIMITS, outsideHref } from "@woco/shared";
import { cleanText } from "@woco/shared/ai/link-text";
import { eventsInCards, readPage, type FoundEvent, type Off, type PageElement, type UnsureEvent } from "./page-cards.js";
import { eventsInData } from "./page-data.js";
import type { Today } from "./page-dates.js";

export interface PageEvent {
  title: string;
  starts: string;
  place: string;
  /** Where a visitor buys it: the ticket seller's page when the event names one. Empty when it names none that works. */
  href: string;
  host: string;
  /** The picture's address, still on the old website. */
  picture?: string;
  off?: Off;
  /** The page gives no year, so this is the next such day there is. */
  yearless?: true;
}

/** Listed with a day that could be another: which it is, the organiser says. */
export interface UnsettledEvent extends Omit<PageEvent, "starts" | "yearless">, Pick<UnsureEvent, "days" | "time" | "order"> {}

export interface PageEvents {
  events: PageEvent[];
  /** Listed there, and already begun. */
  over: number;
  unsure: UnsettledEvent[];
  /** The page is one event's own. */
  single: boolean;
}

export interface FetchedPage { body: PageElement; data: readonly string[]; url: string; /** What its links start from, where that is another address. */ base?: string; lang?: string; links: readonly { text: string; href: string }[] }

/** Addresses that share, follow, map or remember an event rather than sell it. */
const NOT_A_SELLER = /(?:^|\.)(?:x\.com|twitter\.com|t\.me|instagram\.com|tiktok\.com|youtube\.com|youtu\.be|spotify\.com|soundcloud\.com|bandcamp\.com|linkedin\.com|vimeo\.com|mixcloud\.com|deezer\.com|scdn\.co|linktr\.ee|pinterest\.[a-z.]+|whatsapp\.com|wa\.me|goo\.gl|google\.[a-z.]+|outlook\.(?:com|live\.com)|apple\.com|openstreetmap\.org|threads\.net|bsky\.app|mailchi\.mp)$/;
const isSeller = (url: URL): boolean => !NOT_A_SELLER.test(url.hostname) && !(/(?:^|\.)(?:facebook\.com|fb\.me)$/.test(url.hostname) && !/^\/events\//.test(url.pathname));

const site = (host: string): string => host.replace(/^(?:www|m)\./, "");
const sameSite = (a: string, b: string): boolean => site(a) === site(b) || a.endsWith(`.${site(b)}`) || b.endsWith(`.${site(a)}`);

function resolve(raw: string, base: string): URL | null {
  try {
    const url = new URL(raw, base);
    if (url.protocol === "http:" && url.port === "") url.protocol = "https:";
    // "http://someone@mail.example": an email address typed where a link goes.
    return url.protocol === "https:" && !url.username && !url.password ? url : null;
  } catch {
    return null;
  }
}

/** Worked out once for each: every event is held against every other. */
function once(work: (s: string) => string): (s: string) => string {
  const done = new Map<string, string>();
  return (s) => { let v = done.get(s); if (v === undefined) done.set(s, (v = work(s))); return v; };
}

/** One of what is shown and what is carried: the page's words are what the venue tells people, so its time is theirs. The data bears out the year. */
const join = (shown: FoundEvent, carried: FoundEvent): FoundEvent => ({
  title: carried.title.length >= shown.title.length ? carried.title : shown.title,
  starts: shown.starts.length > 10 ? shown.starts : carried.starts,
  own: [...shown.own, ...carried.own],
  sellers: [...shown.sellers, ...carried.sellers],
  links: [...shown.links, ...carried.links],
  picture: carried.picture ?? shown.picture,
  place: carried.place ?? shown.place,
  off: shown.off ?? carried.off,
});

/** Added to an address to say who sent the visitor; the page is the same. */
const SENT_BY = /^(?:utm_\w+|ref|referrer|fbclid|gclid|mc_[ce]id)$/i;
/** One spelling for each page. What follows "?" is part of it: `/event.php?id=1` and `?id=2` are two. */
function pageOf(url: URL): string {
  for (const k of [...url.searchParams.keys()]) if (SENT_BY.test(k)) url.searchParams.delete(k);
  return `${site(url.host)}${url.pathname.replace(/\/$/, "")}${url.search}`;
}
/** The page fetched is the one named, whatever else was in the address it was asked by. */
function isPage(named: URL, fetched: URL): boolean {
  if (site(named.host) !== site(fetched.host) || named.pathname.replace(/\/$/, "") !== fetched.pathname.replace(/\/$/, "")) return false;
  return [...named.searchParams].every(([k, v]) => SENT_BY.test(k) || fetched.searchParams.getAll(k).includes(v));
}

function tidy(e: Omit<FoundEvent, "starts">, page: FetchedPage, usual: ReadonlySet<string>): Omit<PageEvent, "starts"> | null {
  const here = new URL(page.url), base = page.base ?? page.url;
  const urls = (all: readonly string[]): URL[] => all.map((l) => resolve(l, base)).filter((u): u is URL => u !== null);
  const home = (u: URL): boolean => sameSite(u.hostname, here.hostname), away = (u: URL): boolean => !home(u) && isSeller(u);
  const own = urls(e.own), all = [...own, ...urls(e.links)], sellers = urls(e.sellers);
  // Where it is sold, if the page says so; or where the whole list is; or its own page; and a stranger's site, an artist's say, only for want of any.
  const to = outsideHref((sellers.find(away) ?? all.find((u) => away(u) && usual.has(u.hostname)) ?? own.find((u) => away(u) || (home(u) && !isPage(u, here)))
    ?? [...all, ...sellers].find((u) => home(u) && !isPage(u, here)) ?? all.find(away) ?? [...all, ...sellers].find(home))?.href);
  const title = cleanText(e.title, OUTSIDE_EVENT_LIMITS.title).text;
  if (!title) return null;
  const picture = e.picture ? resolve(e.picture, base) : null;
  return {
    title, place: cleanText(e.place ?? "", OUTSIDE_EVENT_LIMITS.place).text, href: to?.href ?? "", host: to?.host ?? "",
    ...(picture ? { picture: picture.href } : {}), ...(e.off ? { off: e.off } : {}), ...(e.yearless ? { yearless: true } : {}),
  };
}

export function eventsOnPage(page: FetchedPage, today: Today, now: number): PageEvents {
  const read = readPage(page.body, today), shown = eventsInCards(read, today.day);
  const here = new URL(page.url), base = page.base ?? page.url;
  const atHome = (l: string): boolean => { const u = resolve(l, base); return u !== null && sameSite(u.hostname, here.hostname); };
  // An address deep in the data and not said to sell anything is worth having only as a page of this website.
  const carried = eventsInData(page.data, now).map((c) => ({ ...c, links: c.links.filter(atHome) }));
  const day = (e: { starts: string }): string => e.starts.slice(0, 10);
  const path = once((l) => { const u = resolve(l, base); return u ? pageOf(u) : ""; });
  const letters = once((s) => s.normalize("NFKD").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "").slice(0, 80));
  const sameName = (a: string, b: string): boolean => {
    const x = letters(a), y = letters(b);
    return x === y || (Math.min(x.length, y.length) >= 6 && (x.startsWith(y) || y.startsWith(x)));
  };

  const self = ownEvent();
  const all: FoundEvent[] = self ? [self] : [];
  if (!self) {
    const left = new Set(carried), mates = new Map<FoundEvent, FoundEvent>();
    const pair = (s: FoundEvent, c: FoundEvent | undefined): void => { if (c) { mates.set(s, c); left.delete(c); } };
    // By name first: a house may sell every night at one address.
    for (const s of shown.events) {
      const called = [...left].filter((c) => day(c) === day(s) && sameName(c.title, s.title));
      pair(s, called.find((c) => c.starts === s.starts) ?? called[0]);
    }
    const pages = (e: FoundEvent): string[] => [...new Set([...e.own, ...e.sellers].map(path))].filter((p) => p !== "" && p !== pageOf(new URL(page.url))).map((p) => `${day(e)} ${p}`);
    const lone = (list: readonly FoundEvent[]): Map<string, FoundEvent | null> => {
      const at = new Map<string, FoundEvent | null>();
      for (const e of list) for (const p of pages(e)) at.set(p, at.has(p) ? null : e);
      return at;
    };
    const [there, theirs] = [lone(shown.events), lone(carried)];
    for (const [p, s] of there) { const c = theirs.get(p); if (s && c && !mates.has(s) && left.has(c)) pair(s, c); }
    all.push(...shown.events.map((s) => { const c = mates.get(s); return c ? join(s, c) : s; }), ...left);
  }

  const away = (x: PageEvent) => x.host !== "" && !sameSite(x.host, here.hostname);
  const usual = hostsOf(all);
  const out: PageEvent[] = [];
  let over = self ? 0 : shown.over;
  for (const found of all) {
    if (day(found) < today.day) { over++; continue; }
    const read = isOutsideStart(found.starts) ? tidy(found, page, usual) : null;
    if (!read) continue;
    const e: PageEvent = { ...read, starts: found.starts };
    // Shown twice, in a banner and in the list, or carried twice. An afternoon and an evening show are two, and so are two names at one box office.
    const twin = out.find((o) => day(o) === day(e) && !(o.starts.length > 10 && e.starts.length > 10 && o.starts !== e.starts)
      && sameName(o.title, e.title) && (o.href === e.href || !(away(o) && away(e))));
    if (!twin) { out.push(e); continue; }
    if (twin.starts.length === 10) twin.starts = e.starts;
    twin.picture ??= e.picture;
    twin.place ||= e.place;
    twin.off ??= e.off;
    if (!e.yearless) delete twin.yearless;
    if (!twin.href || (away(e) && !away(twin))) [twin.href, twin.host] = [e.href, e.host];
  }
  const unsure: UnsettledEvent[] = [];
  for (const { days, time, order, ...found } of self ? [] : shown.unsure) {
    const e = tidy(found, page, usual), named = (o: { title: string }): boolean => letters(o.title) === letters(e?.title ?? "");
    // Its day is told elsewhere on the page, or in its data; or it is told twice.
    if (!e || out.some((o) => named(o) && (days.length === 0 || days.includes(day(o)))) || unsure.some((o) => named(o) && o.href === e.href && o.days.join() === days.join())) continue;
    unsure.push({ ...e, days, ...(time ? { time } : {}), ...(order ? { order } : {}) });
  }
  return { events: out.sort((a, b) => (a.starts < b.starts ? -1 : a.starts > b.starts ? 1 : 0)), over, unsure, single: self !== undefined };

  /** The one event this page is about, whatever it suggests underneath; none where it is a list. */
  function ownEvent(): FoundEvent | undefined {
    if (here.pathname === "/") return undefined;
    const names = (e: FoundEvent): boolean => e.own.some((l) => { const u = resolve(l, base); return u !== null && isPage(u, here); });
    const naming = carried.filter(names), listed = shown.events.length + shown.over + shown.unsure.length;
    // One that says nothing of where its page is, and nothing else here: it is this one.
    const told = naming.length > 0 ? naming : listed < 2 && carried.every((c) => c.own.length === 0) ? carried : [];
    const most = [...told].sort((a, b) => b.starts.length - a.starts.length || b.sellers.length - a.sellers.length)[0];
    // Told twice over is one event; where several name this page, it is the list they are on.
    if (!most || told.some((e) => day(e) !== day(most) || !sameName(e.title, most.title))) return undefined;
    const headed = read.parts.some((p) => p.tag === "h1" && sameName(read.text.slice(p.from, Math.min(p.to, p.from + 300)), most.title));
    if (listed >= 2 && (most.holds || !headed)) return undefined;
    return {
      ...most, links: [], sellers: told.flatMap((e) => e.sellers),
      picture: most.picture ?? told.find((e) => e.picture)?.picture, place: most.place ?? told.find((e) => e.place)?.place, off: most.off ?? told.find((e) => e.off)?.off,
    };
  }

  /** Other websites that a good part of the list leads to: its ticket seller, not one artist's page. */
  function hostsOf(events: readonly FoundEvent[]): Set<string> {
    const count = new Map<string, number>();
    for (const e of events) for (const h of new Set([...e.own, ...e.links].map((l) => resolve(l, base)?.hostname ?? ""))) count.set(h, (count.get(h) ?? 0) + 1);
    return new Set([...count].filter(([h, n]) => h !== "" && n >= 2 && n >= events.length / 10).map(([h]) => h));
  }
}

const EVENTS_PAGE = /^(?:(?:all|our|upcoming|see all|view all|full|more) )?(?:what ?s on(?: guide| listings?)?|events?(?: calendar| listings?)?|gigs?(?: guide| listings?)?|listings?|calendar|shows?|concerts?|programme?|agenda|diary|veranstaltungen|termine|konzerte|spielplan|evenements|spectacles|eventos|conciertos|eventi|concerti|programma)$/;
const asWords = (s: string): string => s.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

/** Where the page says its events are, by the words a visitor would look for. */
export function eventsPageOf(page: FetchedPage): string | null {
  const here = new URL(page.url);
  for (const l of page.links) {
    const to = resolve(l.href, page.base ?? page.url);
    if (!to || !sameSite(to.hostname, here.hostname) || to.pathname === here.pathname || to.pathname === "/") continue;
    const last = to.pathname.replace(/\/$/, "").split("/").at(-1)!.replace(/\.\w{2,5}$/, "");
    if (EVENTS_PAGE.test(asWords(l.text)) || EVENTS_PAGE.test(asWords(last))) return to.href.split("#")[0]!;
  }
  return null;
}

/**
 * The events on the website at `url`, whichever of its pages was given: what it lists itself, or the
 * page it calls its events, or its front page. Three pages at the most.
 */
export async function findEvents(url: string, open: (url: string) => Promise<FetchedPage>, day: string, now: number): Promise<PageEvents & { from: string }> {
  const read = (page: FetchedPage) => ({ ...eventsOnPage(page, { day, lang: page.lang }, now), from: page.url });
  const first = await open(url);
  let best = read(first);
  if (best.single) return best;
  const front = new URL(first.url).pathname === "/", size = (r: PageEvents): number => r.events.length + r.unsure.length;
  // A front page shows a few of them; the list is a page of its own.
  if (!front && size(best) > 1) return best;
  const seen = new Set([first.url]);
  const next = [eventsPageOf(first), front ? null : new URL("/", first.url).href];
  for (const to of next) {
    if (!to || seen.has(to) || (size(best) > 1 && to !== next[0])) continue;
    seen.add(to);
    const page = await open(to).catch(() => null);
    const more = page && read(page);
    if (more && size(more) > size(best)) best = { ...more, single: false };
  }
  return best;
}

/** A page as fetched, opened without running or loading anything in it. */
export function openPage(html: string, url: string): FetchedPage {
  const doc = new DOMParser().parseFromString(html, "text/html");
  const lang = doc.documentElement.lang.trim();
  const base = resolve(doc.querySelector("base[href]")?.getAttribute("href") ?? "", url)?.href;
  return {
    body: doc.body,
    data: [...doc.querySelectorAll('script[type="application/ld+json" i], script[type="application/json" i]')].slice(0, 200).map((s) => s.textContent ?? ""),
    url,
    ...(base && base !== url ? { base } : {}),
    links: [...doc.querySelectorAll("a[href]")].slice(0, 3_000).map((a) => ({ text: (a.textContent ?? "").slice(0, 80), href: a.getAttribute("href") ?? "" })),
    ...(/^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/i.test(lang) ? { lang } : {}),
  };
}
