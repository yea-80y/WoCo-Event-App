/**
 * The events on a web page somebody already has: read from what the page shows and from the data it
 * carries, put together, and tidied into what a WoCo website can list. Everything runs in the
 * organiser's own browser, and nothing is added until they have looked.
 */
import { isOutsideStart, OUTSIDE_EVENT_LIMITS, outsideHref } from "@woco/shared";
import { cleanText } from "@woco/shared/ai/link-text";
import { eventsInCards, readPage, type FoundEvent, type PageElement } from "./page-cards.js";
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
}

export interface PageEvents {
  events: PageEvent[];
  /** Listed there, and already begun. */
  over: number;
  /** The page is one event's own. */
  single: boolean;
}

export interface FetchedPage { body: PageElement; data: readonly string[]; url: string; lang?: string; links: readonly { text: string; href: string }[] }

/** Addresses that share, follow, map or remember an event rather than sell it. */
const NOT_A_SELLER = /(?:^|\.)(?:x\.com|twitter\.com|t\.me|instagram\.com|tiktok\.com|youtube\.com|youtu\.be|spotify\.com|soundcloud\.com|bandcamp\.com|linkedin\.com|pinterest\.[a-z.]+|whatsapp\.com|wa\.me|goo\.gl|google\.[a-z.]+|outlook\.(?:com|live\.com)|apple\.com|openstreetmap\.org|threads\.net|bsky\.app|mailchi\.mp)$/;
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

/** One of what is shown and what is carried: the page's words are what the venue tells people, so its time is theirs. */
const join = (shown: FoundEvent, carried: FoundEvent): FoundEvent => ({
  title: carried.title.length >= shown.title.length ? carried.title : shown.title,
  starts: shown.starts.length > 10 ? shown.starts : carried.starts,
  links: [...shown.links, ...carried.links],
  picture: carried.picture ?? shown.picture,
  place: carried.place ?? shown.place,
});

function tidy(e: FoundEvent, page: string): PageEvent | null {
  const here = new URL(page).hostname;
  const urls = e.links.map((l) => resolve(l, page)).filter((u): u is URL => u !== null);
  const seller = urls.find((u) => !sameSite(u.hostname, here) && isSeller(u));
  const own = urls.find((u) => sameSite(u.hostname, here) && `${u.origin}${u.pathname}${u.search}` !== page.split("#")[0]);
  const to = outsideHref((seller ?? own ?? urls.find((u) => sameSite(u.hostname, here)))?.href);
  const title = cleanText(e.title, OUTSIDE_EVENT_LIMITS.title).text;
  if (!title || !isOutsideStart(e.starts)) return null;
  const picture = e.picture ? resolve(e.picture, page) : null;
  return { title, starts: e.starts, place: cleanText(e.place ?? "", OUTSIDE_EVENT_LIMITS.place).text, href: to?.href ?? "", host: to?.host ?? "", ...(picture ? { picture: picture.href } : {}) };
}

export function eventsOnPage(page: FetchedPage, today: Today, now: number): PageEvents {
  const shown = eventsInCards(readPage(page.body, today), today.day);
  const carried = eventsInData(page.data, now);
  const day = (e: { starts: string }): string => e.starts.slice(0, 10);
  const path = once((l) => resolve(l, page.url)?.href.replace(/[?#].*$/, "").replace(/\/$/, "") ?? "");
  const letters = once((s) => s.normalize("NFKD").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "").slice(0, 80));
  const sameName = (a: string, b: string): boolean => {
    const x = letters(a), y = letters(b);
    return x === y || (Math.min(x.length, y.length) >= 6 && (x.startsWith(y) || y.startsWith(x)));
  };

  // The page of one event, whatever else it suggests underneath. Where several name this page, it is the list they are on.
  const here = path(page.url);
  const naming = new URL(page.url).pathname === "/" ? [] : carried.filter((e) => e.links.some((l) => path(l) === here));
  const self = naming.length === 1 ? naming[0] : undefined;
  const all: FoundEvent[] = self ? [self] : [];
  if (!self) {
    const left = new Set(carried);
    for (const s of shown.events) {
      const same = [...left].find((c) => day(c) === day(s) && (sameName(c.title, s.title) || c.links.some((l) => s.links.some((k) => path(k) === path(l) && path(l) !== here))));
      if (same) left.delete(same);
      all.push(same ? join(s, same) : s);
    }
    all.push(...left);
  }

  const at = new URL(page.url).hostname, away = (x: PageEvent) => x.host !== "" && !sameSite(x.host, at);
  const out: PageEvent[] = [];
  let over = self ? 0 : shown.over;
  for (const found of all) {
    if (day(found) < today.day) { over++; continue; }
    const e = tidy(found, page.url);
    if (!e) continue;
    // Shown twice, in a banner and in the list, or carried twice. An afternoon and an evening show are two.
    const twin = out.find((o) => day(o) === day(e) && !(o.starts.length > 10 && e.starts.length > 10 && o.starts !== e.starts)
      && ((o.href === e.href && (away(e) || sameName(o.title, e.title))) || (sameName(o.title, e.title) && !(away(o) && away(e)))));
    if (!twin) { out.push(e); continue; }
    if (twin.starts.length === 10) twin.starts = e.starts;
    twin.picture ??= e.picture;
    twin.place ||= e.place;
    if (!twin.href || (away(e) && !away(twin))) [twin.href, twin.host] = [e.href, e.host];
  }
  return { events: out.sort((a, b) => (a.starts < b.starts ? -1 : a.starts > b.starts ? 1 : 0)), over, single: self !== undefined };
}

const EVENTS_PAGE = /^(?:(?:all|our|upcoming|see all|view all|full|more) )?(?:what ?s on(?: guide| listings?)?|events?(?: calendar| listings?)?|gigs?(?: guide| listings?)?|listings?|calendar|shows?|concerts?|programme?|agenda|diary|veranstaltungen|termine|konzerte|spielplan|evenements|spectacles|eventos|conciertos|eventi|concerti|programma)$/;
const asWords = (s: string): string => s.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

/** Where the page says its events are, by the words a visitor would look for. */
export function eventsPageOf(page: FetchedPage): string | null {
  const here = new URL(page.url);
  for (const l of page.links) {
    const to = resolve(l.href, page.url);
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
  const front = new URL(first.url).pathname === "/";
  // A front page shows a few of them; the list is a page of its own.
  if (!front && best.events.length > 1) return best;
  const seen = new Set([first.url]);
  const next = [eventsPageOf(first), front ? null : new URL("/", first.url).href];
  for (const to of next) {
    if (!to || seen.has(to) || (best.events.length > 1 && to !== next[0])) continue;
    seen.add(to);
    const page = await open(to).catch(() => null);
    const more = page && read(page);
    if (more && !more.single && more.events.length > best.events.length) best = more;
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
    url: base ?? url,
    links: [...doc.querySelectorAll("a[href]")].slice(0, 3_000).map((a) => ({ text: (a.textContent ?? "").slice(0, 80), href: a.getAttribute("href") ?? "" })),
    ...(/^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/i.test(lang) ? { lang } : {}),
  };
}
