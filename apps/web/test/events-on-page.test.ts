/**
 * The events on somebody's old website, found by their shape: every page here is laid out another
 * way, and none says who made it.
 * MUTATION: take any time on the block for the start, drop an event whose link is broken, let the
 * data's time win over the page's words, count what is over, follow a share button - each fails here.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { eventsOnPage, eventsPageOf, findEvents, type FetchedPage } from "../src/lib/creator/reader/events-on-page.js";
import { pageElement } from "./helpers/page-element.js";

const DAY = "2026-12-31", NOW = Date.parse(`${DAY}T12:00:00Z`);
const page = (html: string, o: Partial<FetchedPage> = {}): FetchedPage => ({ body: pageElement(html), data: [], url: "https://mill.example/whats-on", links: [], ...o });
const read = (html: string, o: Partial<FetchedPage> = {}) => eventsOnPage(page(html, o), { day: DAY, lang: o.lang }, NOW);
const brief = (r: ReturnType<typeof read>) => r.events.map((e) => `${e.starts} ${e.title} > ${e.href.replace("https://", "")}`);

test("a list of blocks, each with a date, a name and a link", () => {
  const card = (name: string, date: string, slug: string) => `<li class="event"><div class="thumb"><a href="/whats-on/${slug}/"><img src="/img/${slug}.jpg" alt="${name}"></a></div>
    <h4><a href="/whats-on/${slug}/">${name}</a></h4><h6><span>${date}</span> / <span>Doors: 19:30</span> / <span>£18 Adv.</span></h6><p><a href="/whats-on/${slug}/">More Details &amp; Tickets</a></p></li>`;
  const r = read(`<h1>What's on</h1><ul>${card("Old Friends", "Wednesday 30th December 2026", "old")}${card("The Long Set", "Friday 8th January 2027", "long")}${card("Quiz", "Saturday 9th January 2027", "quiz")}</ul>`);
  assert.deepEqual(brief(r), ["2027-01-08T19:30 The Long Set > mill.example/whats-on/long/", "2027-01-09T19:30 Quiz > mill.example/whats-on/quiz/"]);
  assert.equal(r.over, 1);
  assert.equal(r.events[0]!.picture, "https://mill.example/img/long.jpg");
});

test("with no headings at all, and the ticket seller's address first", () => {
  const card = (name: string, date: string, n: number) => `<div class="col"><div class="card"><a href="/gigs/${n}"><img src="/blank.gif" data-lazy-src="/p${n}.webp"></a><span class="production-title">${name}</span>
    <p class="meta meta--venue">The Barn</p><p class="meta">${date}</p><a href="https://www.facebook.com/sharer?u=1">Share</a><a href="https://tickets.example/e/${n}">Book now</a></div></div>`;
  const r = read(`<div>${card("Do Nothing", "Sat 30 Jan 27", 1)}${card("Big Truck", "Sun 31 Jan 27", 2)}</div>`);
  assert.deepEqual(brief(r), ["2027-01-30 Do Nothing > tickets.example/e/1", "2027-01-31 Big Truck > tickets.example/e/2"]);
  assert.deepEqual([r.events[0]!.place, r.events[0]!.picture], ["The Barn", "https://mill.example/p1.webp"]);
});

test("a time counts beside the date or where it is called the start, never the hour tickets go on sale", () => {
  const time = (words: string) => read(`<div>${["Sat 23 Jan 27", "Sun 24 Jan 27"].map((d, i) => `<article><h3><a href="/e/${i}">Show ${"AB"[i]}</a></h3><p>${d}${words}</p></article>`).join("")}</div>`).events[0]!.starts;
  assert.equal(time("</p><p>Member priority booking begins Thu 10 December: online at 10am and by phone at 12 midday."), "2027-01-23");
  assert.equal(time("</p><p>On general sale from Thu 7 January at 10am"), "2027-01-23");
  assert.equal(time("</p><p>Curfew 23:00"), "2027-01-23");
  assert.equal(time(", 7.30pm</p><p>On sale 10am"), "2027-01-23T19:30");
  assert.equal(time("</p><p>A long night of songs.</p><p>Doors open: 18:00"), "2027-01-23T18:00");
  assert.equal(time(" – 25 January 2027, 8.30–3am"), "2027-01-23T20:30", "after the whole run");
});

test("a name may begin with a button's word, and a button is never the name", () => {
  const li = (name: string, tag: string, i: number) => `<li><p>Sat ${9 + 7 * i} Jan 2027</p><p><a href="/b/${i}">Read more about it</a></p><p><a href="/b/${i}">Tickets from £12</a></p><${tag}><a href="/b/${i}">${name}</a></${tag}><p>Curfew 23:00</p></li>`;
  const names = ["Show of Hands", "Ticket to Ride", "Full Moon Party"];
  for (const tag of ["h3", "p"]) assert.deepEqual(read(`<ul>${names.map((n, i) => li(n, tag, i)).join("")}</ul>`).events.map((e) => e.title), names, tag);
  const poster = ["Last few tickets", "Sold out"].map((badge, i) => `<li><h4>${badge}</h4><a href="/p/${i}"><img src="/p.jpg" alt="Night ${"AB"[i]}"></a> ${i + 8} Jan 2027</li>`).join("");
  assert.deepEqual(read(`<ul>${poster}</ul>`).events.map((e) => e.title), ["Night A", "Night B"]);
});

test("months of their own, one of them with a single night", () => {
  const li = (n: number, d: string) => `<li class="gig"><a href="/g/${n}">Night ${"ABCD"[n]}</a> ${d}</li>`;
  const r = read(`<section><h2>January</h2><ul>${li(0, "Fri 8 Jan")}${li(1, "Sat 9 Jan")}</ul></section><section><h2>February</h2><ul>${li(2, "Fri 5 Feb")}</ul></section>`);
  assert.deepEqual(r.events.map((e) => e.title), ["Night A", "Night B", "Night C"]);
});

const EVENT = { "@type": "MusicEvent", name: "The Long &#8217;Set", startDate: "2027-01-08T19:00:00+00:00", url: "https://mill.example/whats-on/long/", image: ["https://mill.example/long.png"], location: { name: "The Old Mill", url: "https://elsewhere.example/" } };

test("the page's own data is read, and the page's words win where the two differ", () => {
  const html = `<ul><li><a href="/whats-on/long">The Long 'Set</a> Fri 8 Jan 2027, doors 19:30</li><li><a href="/whats-on/quiz">Quiz</a> Sat 9 Jan 2027</li></ul>`;
  const r = read(html, { data: [JSON.stringify({ "@graph": [{ "@type": "WebPage", name: "Home", datePublished: "2027-02-01" }, EVENT] }), "{not json"] });
  assert.deepEqual(brief(r), ["2027-01-08T19:30 The Long ’Set > mill.example/whats-on/long", "2027-01-09 Quiz > mill.example/whats-on/quiz"]);
  assert.deepEqual([r.events[0]!.place, r.events[0]!.picture], ["The Old Mill", "https://mill.example/long.png"]);
});

test("data that is not made for search engines, with its own clock and the seller deep inside", () => {
  const events = [
    { title: "Courtyard Sessions", scheduling: { config: { startDate: "2027-07-02T18:30:00.000Z", timeZoneId: "Europe/London", endDate: "2027-07-02T22:00:00.000Z" } }, mainImage: { url: "https://cdn.example/a.jpg" }, slug: "a", created: "2027-01-01T00:00:00Z", registration: { external: { registration: "https://tickets.example/a" } } },
    { title: "Shake", scheduling: { config: { startDate: "2027-07-03T18:30:00.000Z", timeZoneId: "Europe/London" } }, registration: { external: { registration: "http://shake@mail.example" } } },
  ];
  const r = read("<p>Loading</p>", { data: [JSON.stringify({ a: { b: [{ events }] } })] });
  assert.deepEqual(brief(r), ["2027-07-02T19:30 Courtyard Sessions > tickets.example/a", "2027-07-03T19:30 Shake > "], "one with a broken address is kept, to be given another");
});

test("an afternoon and an evening are two, a banner and its place in the list are one", () => {
  const row = (t: string, href: string) => `<li><h3><a href="${href}">Panto</a></h3> Sat 9 Jan 2027 ${t}</li>`;
  assert.equal(read(`<ul>${row("14:00", "https://t.example/1")}${row("19:00", "https://t.example/2")}</ul>`).events.length, 2);
  const r = read(`<div>${row("", "/panto")}${row("19:00", "https://t.example/2")}</div>`);
  assert.deepEqual(brief(r), ["2027-01-09T19:00 Panto > t.example/2"]);
});

test("one event's own page is that event, whatever it suggests underneath", () => {
  const more = `<ul><li><a href="/x">Other A</a> 9 Jan 2027</li><li><a href="/y">Other B</a> 10 Jan 2027</li></ul>`;
  const r = read(more, { data: [JSON.stringify(EVENT)], url: "https://mill.example/whats-on/long?ref=1" });
  assert.equal(r.single, true);
  assert.deepEqual(r.events.map((e) => e.title), ["The Long ’Set"]);
});

test("a page with no events has none", () => {
  for (const html of ["<h1>About</h1><p>Open since 4 May 1987. <a href='/x'>Read more</a></p>".replaceAll("'", '"'), "<ul><li><a href=\"/a\">News A</a> 3 Dec 2026</li><li><a href=\"/b\">News B</a> 1 Dec 2026</li></ul>", ""]) assert.equal(read(html).events.length, 0);
});

test("the events page is found from the front page, by the words a visitor looks for", async () => {
  const links = [["Home", "/"], ["Our story", "/about"], ["What’s On", "/diary-2027/"], ["Shop", "https://shop.example/events"]].map(([text, href]) => ({ text: text!, href: href! }));
  const front = page("<p>Hello</p>", { url: "https://mill.example/", links });
  assert.equal(eventsPageOf(front), "https://mill.example/diary-2027/");
  const list = page(`<ul><li><a href="/a">Night A</a> 8 Jan 2027</li><li><a href="/b">Night B</a> 9 Jan 2027</li></ul>`, { url: "https://mill.example/diary-2027/" });
  const asked: string[] = [];
  const open = async (url: string) => { asked.push(url); if (url === front.url) return front; if (url === list.url) return list; throw new Error("no page"); };
  assert.equal((await findEvents(front.url, open, DAY, NOW)).events.length, 2);
  asked.length = 0;
  const empty = page("<p>Loading</p>", { url: "https://mill.example/contact" });
  const got = await findEvents(empty.url, async (url) => (url === empty.url ? empty : url === front.url ? { ...list, url } : open(url)), DAY, NOW);
  assert.deepEqual([got.events.length, got.from], [2, "https://mill.example/"], "else the front page is tried");
  await assert.rejects(findEvents("https://gone.example/", open, DAY, NOW), /no page/);
});

test("a hostile page costs what its size does", () => {
  const at = performance.now();
  read(`<div>${`<div class="a"><a href="/x">Night</a> 8 Jan 2027 `.repeat(400)}${"</div>".repeat(400)}</div>`);
  read(`<ul>${'<li><a href="/x">8 Jan 2027</a></li>'.repeat(8_000)}</ul>`);
  read(`<p>${"<a href=\"/x\"></a>".repeat(20_000)}8 Jan 2027</p>`);
  read(`${"<div>".repeat(500)}8 Jan 2027 ${"<a href=\"/x\"></a>".repeat(20_000)}${"</div>".repeat(500)}`);
  assert.ok(performance.now() - at < 5_000, `${Math.round(performance.now() - at)} ms`);
});
