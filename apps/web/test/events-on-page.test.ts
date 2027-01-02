/**
 * The events on somebody's old website, found by their shape: every page here is laid out another
 * way, and none says who made it.
 * MUTATION: let one address make two events one, take any address in the data for the seller's, show a
 * cancelled one like the rest, take any time on the block for the start, drop an event whose link is broken, let the
 * data's time win over the page's words, count what is over, follow a share button - each fails here.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { eventsOnPage, eventsPageOf, findEvents, type FetchedPage, type PageEvents } from "../src/lib/creator/reader/events-on-page.js";
import { daysToCome, settled } from "../src/lib/creator/reader/which-day.js";
import { pageElement } from "./helpers/page-element.js";

const DAY = "2026-12-31", NOW = Date.parse(`${DAY}T12:00:00Z`);
const page = (html: string, o: Partial<FetchedPage> = {}): FetchedPage => ({ body: pageElement(html), data: [], url: "https://mill.example/whats-on", links: [], ...o });
const read = (html: string, o: Partial<FetchedPage> = {}) => eventsOnPage(page(html, o), { day: DAY, lang: o.lang }, NOW);
const brief = (r: ReturnType<typeof read>) => r.events.map((e) => `${e.starts} ${e.title} > ${e.href.replace("https://", "")}`);

const EVENT = { "@type": "MusicEvent", name: "The Long &#8217;Set", startDate: "2027-01-08T19:00:00+00:00", url: "https://mill.example/whats-on/long/", image: ["https://mill.example/long.png"], location: { name: "The Old Mill", url: "https://elsewhere.example/" } };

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
  for (const other of ["Curfew 23:00", "Bar food served 17:00", "Booking starts 10am", "Last entry time: 22:00"]) assert.equal(time(`</p><p>${other}`), "2027-01-23", other);
  assert.equal(time(", 7.30pm</p><p>On sale 10am"), "2027-01-23T19:30");
  assert.equal(time("</p><p>A long night of songs.</p><p>Doors open: 18:00"), "2027-01-23T18:00");
  assert.equal(time(" – 25 January 2027, 8.30–3am"), "2027-01-23T20:30", "after the whole run");
  for (const other of [" (11pm curfew)", " · 10pm finish", " - 6pm on sale", ", closing time 11pm", ", 2pm & 7.30pm", ", 7:30"]) assert.equal(time(other), "2027-01-23", other);
  assert.equal(time(", <b>7pm</b> <b>On sale</b>"), "2027-01-23T19:00", "a badge beside it");
});

test("a name may begin with a button's word, and a button is never the name", () => {
  const li = (name: string, tag: string, i: number) => `<li><p>Sat ${9 + 7 * i} Jan 2027</p><p><a href="/b/${i}">Read more about it</a></p><p><a href="/b/${i}">Tickets from £12</a></p><${tag}><a href="/b/${i}">${name}</a></${tag}><p>Curfew 23:00</p></li>`;
  const names = ["Show of Hands", "Ticket to Ride", "Full Moon Party"];
  for (const tag of ["h3", "p"]) assert.deepEqual(read(`<ul>${names.map((n, i) => li(n, tag, i)).join("")}</ul>`).events.map((e) => e.title), names, tag);
  const poster = ["Last few tickets", "Sold out"].map((badge, i) => `<li><h4>${badge}</h4><a href="/p/${i}"><img src="/p.jpg" alt="Night ${"AB"[i]}"></a> ${i + 8} Jan 2027</li>`).join("");
  assert.deepEqual(read(`<ul>${poster}</ul>`).events.map((e) => e.title), ["Night A", "Night B"]);
});

test("what stands beside an event is not taken for it", () => {
  const two = (block: (i: number) => string, o: Partial<FetchedPage> = {}) => brief(read(`<ul>${[0, 1].map((i) => `<li>${block(i)}</li>`).join("")}</ul>`, o));
  const day = (i: number) => `${8 + i} Jan 2027`;
  assert.deepEqual(two((i) => `<p>On sale from Mon 4 Jan 2027</p><p><a href="/e${i}">Night ${i}</a></p><p>${day(i)}</p>`), ["2027-01-08 Night 0 > mill.example/e0", "2027-01-09 Night 1 > mill.example/e1"], "the day tickets go on sale");
  assert.deepEqual(two((i) => `<p class="venue"><a href="/barn">The Barn</a></p><p><a href="/e${i}">Night ${i}</a></p>${day(i)}`).map((s) => s.slice(11, 18)), ["Night 0", "Night 1"], "where it is");
  assert.deepEqual(two((i) => `<a href="http://bookings@mail.example">Night ${i}</a> ${day(i)} <a href="/e${i}">More</a>`), ["2027-01-08 Night 0 > mill.example/e0", "2027-01-09 Night 1 > mill.example/e1"], "an email address typed where a link goes");
  assert.deepEqual(two((i) => `<a href="http://tickets.example/${i}">Night ${i}</a> ${day(i)}`), ["2027-01-08 Night 0 > tickets.example/0", "2027-01-09 Night 1 > tickets.example/1"], "an address from before https");
  assert.deepEqual(two((i) => `<b>Night ${i}</b> ${day(i)} <a href="#">Top</a>`), [], "nowhere to go");
  assert.deepEqual(two((i) => `<a href="/e${i}"><img src="/p.jpg" alt="${day(i)}"></a> ${day(i)}`), [], "a picture that only says the day");
  const pictures = read(`<ul>${[0, 1].map((i) => `<li><img src="/img/placeholder.png"><img src="/real${i}.jpg"><a href="/e${i}">Night ${i}</a> ${day(i)}</li>`).join("")}</ul>`).events.map((e) => e.picture);
  assert.deepEqual(pictures, ["https://mill.example/real0.jpg", "https://mill.example/real1.jpg"]);
  assert.deepEqual(brief(read(`<footer><ul>${[0, 1].map((i) => `<li><a href="/e${i}">Night ${i}</a> ${day(i)}</li>`).join("")}</ul></footer>`)), [], "the foot of every page");
});

test("one event told in two blocks is one", () => {
  const event = (n: number) => `<li><div><a href="/e${n}">Night ${n}</a> ${8 + n} Jan 2027</div><div><a href="/e${n}">With guests</a> ${8 + n} Jan 2027, doors 19:00</div></li>`;
  assert.deepEqual(brief(read(`<ul>${event(0)}${event(1)}</ul>`)), ["2027-01-08T19:00 Night 0 > mill.example/e0", "2027-01-09T19:00 Night 1 > mill.example/e1"]);
});

test("a list that sells everything on one page is a list", () => {
  const li = (name: string, date: string) => `<li><b class="title">${name}</b> ${date} <a href="https://t.example/mill">Book</a></li>`;
  assert.deepEqual(brief(read(`<ul>${li("Quiz", "8 Jan 2027")}${li("Quiz", "15 Jan 2027")}</ul>`)), ["2027-01-08 Quiz > t.example/mill", "2027-01-15 Quiz > t.example/mill"]);
});

test("a long past takes no room from what is coming", () => {
  const li = (name: string, date: string) => `<li><a href="/${name.replace(" ", "-")}">${name}</a> ${date}</li>`;
  const r = read(`<ul>${Array.from({ length: 401 }, (_, i) => li(`Old ${i}`, "30 Dec 2026")).join("")}${li("Night A", "8 Jan 2027")}${li("Night B", "9 Jan 2027")}</ul>`, { data: [JSON.stringify({ ...EVENT, startDate: "2026-12-30" })] });
  assert.deepEqual([r.events.map((e) => e.title), r.over], [["Night A", "Night B"], 402]);
  const old = Array.from({ length: 450 }, (_, i) => ({ ...EVENT, name: `Old ${i}`, startDate: "2019-05-01" }));
  assert.deepEqual(brief(read("<p>Loading</p>", { data: [JSON.stringify([...old, EVENT])] })), ["2027-01-08T19:00 The Long ’Set > mill.example/whats-on/long/"]);
});

test("months of their own, one of them with a single night", () => {
  const li = (n: number, d: string) => `<li class="gig"><a href="/g/${n}">Night ${"ABCD"[n]}</a> ${d}</li>`;
  const r = read(`<section><h2>January</h2><ul>${li(0, "Fri 8 Jan")}${li(1, "Sat 9 Jan")}</ul></section><section><h2>February</h2><ul>${li(2, "Fri 5 Feb")}</ul></section>`);
  assert.deepEqual(r.events.map((e) => e.title), ["Night A", "Night B", "Night C"]);
  for (const month of ["January", "December"]) assert.equal(read(`<h2>${month}</h2><ul>${li(0, "").replace("<a", "8 January <a")}${li(1, "").replace("<a", "9 January <a")}</ul>`).events.length, 2, `the first of them, under ${month}`);
});

test("the page's own data is read, and the page's words win where the two differ", () => {
  const html = `<ul><li><a href="/whats-on/long">The Long 'Set</a> Fri 8 Jan 2027, doors 19:30</li><li><a href="/whats-on/quiz">Quiz</a> Sat 9 Jan 2027</li></ul>`;
  const r = read(html, { data: [JSON.stringify({ "@graph": [{ "@type": "WebPage", name: "Home", datePublished: "2027-02-01" }, EVENT] }), "{not json"] });
  assert.deepEqual(brief(r), ["2027-01-08T19:30 The Long ’Set > mill.example/whats-on/long", "2027-01-09 Quiz > mill.example/whats-on/quiz"]);
  assert.deepEqual([r.events[0]!.place, r.events[0]!.picture], ["The Old Mill", "https://mill.example/long.png"]);
});

test("data that is not made for search engines, with its own clock and the seller deep inside", () => {
  const events = [
    { title: "Courtyard Sessions", scheduling: { config: { startDate: "2027-07-02T18:30:00.000Z", timeZoneId: "Europe/London", endDate: "2027-07-02T22:00:00.000Z" } }, mainImage: { url: "https://cdn.example/a.jpg" }, slug: "a", created: "2027-01-01T00:00:00Z", registration: { external: { registration: "https://tickets.example/a" } } },
    { title: "News of the day", publishDate: "2027-01-05", url: "/news" },
    { title: "Shake", scheduling: { config: { startDate: "2027-07-03T18:30:00.000Z", timeZoneId: "Asia/Tokyo" } }, registration: { external: { registration: "http://shake@mail.example" } } },
  ];
  const r = read("<p>Loading</p>", { data: [JSON.stringify({ a: { b: [{ events }] } })] });
  assert.deepEqual(brief(r), ["2027-07-02T19:30 Courtyard Sessions > tickets.example/a", "2027-07-04T03:30 Shake > "], "one with a broken address is kept, to be given another");
});

test("an afternoon and an evening are two, a banner and its place in the list are one", () => {
  const row = (t: string, href: string) => `<li><h3><a href="${href}">Panto</a></h3> Sat 9 Jan 2027 ${t}</li>`;
  assert.equal(read(`<ul>${row("14:00", "https://t.example/1")}${row("19:00", "https://t.example/2")}</ul>`).events.length, 2);
  assert.equal(read(`<ul>${row("19:00", "/panto")}${row("19:00", "https://t.example/2")}</ul>`).events.length, 1);
  const r = read(`<div>${row("", "/panto")}${row("19:00", "https://t.example/2")}</div>`);
  assert.deepEqual(brief(r), ["2027-01-09T19:00 Panto > t.example/2"]);
  const both = `<ul>${row("14:00", "/panto")}${row("19:00", "/panto")}<li><a href="/quiz">Quiz</a> 10 Jan 2027</li></ul>`;
  const data = ["19:00", "14:00"].map((t) => ({ "@type": "Event", name: "Panto", startDate: `2027-01-09T${t}`, image: `/${t.slice(0, 2)}.jpg` }));
  assert.deepEqual(read(both, { data: [JSON.stringify(data)] }).events.map((e) => [e.starts.slice(11), e.picture]), [["14:00", "https://mill.example/14.jpg"], ["19:00", "https://mill.example/19.jpg"], ["", undefined]], "each with its own picture");
  const said = read(`<ul><li><h3><a href="/panto">Panto</a></h3> Sat 9 Jan</li>${row("<b>Cancelled</b>", "/panto")}<li><a href="/quiz">Quiz</a> 10 Jan 2027</li></ul>`).events[0]!;
  assert.deepEqual([said.yearless, said.off], [undefined, "cancelled"], "what either says holds for both");
});

test("one event's own page is that event, whatever it suggests underneath", () => {
  const more = `<ul><li><a href="/x">Other A</a> 9 Jan 2027</li><li><a href="/y">Other B</a> 10 Jan 2027</li></ul>`, url = "https://mill.example/whats-on/long?ref=1";
  const r = read(`<h1>The Long ’Set</h1>${more}`, { data: [JSON.stringify(EVENT)], url });
  assert.deepEqual([r.single, brief(r)], [true, ["2027-01-08T19:00 The Long ’Set > mill.example/whats-on/long/"]]);
  assert.equal(read(`<h1>What’s on</h1>${more}`, { data: [JSON.stringify(EVENT)], url }).events.length, 3, "a list, and one of them put first");
  const season = { ...EVENT, "@type": "Festival" };
  assert.equal(read(`<h1>The Long ’Set</h1>${more}`, { data: [JSON.stringify(season)], url }).events.length, 3, "a season, and what is in it");
  const { url: _, ...unsaid } = EVENT;
  assert.equal(read("<p>Loading</p>", { data: [JSON.stringify(unsaid)], url }).single, true, "one event, and nothing else here");
});

test("an event's page that tells it three times is still that event, and a sound clip is not its seller", () => {
  const url = "https://seller.example/e/long/77/", name = "The Long Set", startDate = "2027-01-08T19:00:00";
  const own = { event: { name, link: url, date: "2027-01-08", startDate, artists: [{ name: "Long", clipUrl: "https://clips.example/mp3/1" }], brands: [{ name: "Promoter", link: "https://promoter.example/" }] }, schema: { event: { "@type": "MusicEvent", name, url, startDate } } };
  const schema = { "@type": "MusicEvent", name, url, startDate: `${startDate}+00:00`, offers: [{ "@type": "Offer", url }], image: "https://img.example/1.jpg" };
  const r = read("<h1>The Long Set</h1>", { url, data: [JSON.stringify(schema), JSON.stringify(own)] });
  assert.deepEqual([r.single, brief(r), r.events[0]!.picture], [true, ["2027-01-08T19:00 The Long Set > seller.example/e/long/77/"], "https://img.example/1.jpg"]);
});

test("addresses that differ after the question mark are two pages, and one box office is not one event", () => {
  const card = (name: string, time: string, href: string) => `<li><h3>${name}</h3><p>Sat 9 Jan 2027, ${time}</p><a href="${href}">Book</a></li>`;
  const data = (name: string, time: string, url: string) => ({ "@type": "Event", name, startDate: `2027-01-09T${time}`, url, image: `/${name[0]}.jpg` });
  for (const at of [["/event.php?id=1", "/event.php?id=2"], ["https://t.example/mill", "https://t.example/mill"]]) {
    const r = read(`<ul>${card("Kids Show", "2pm", at[0]!)}${card("Evening Gig With a Long Name", "8pm", at[1]!)}</ul>`, { data: [JSON.stringify([data("Evening Gig With a Long Name", "20:00", at[1]!), data("Kids Show", "14:00", at[0]!)])] });
    assert.deepEqual(r.events.map((e) => [e.starts.slice(11), e.title, e.picture]), [["14:00", "Kids Show", "https://mill.example/K.jpg"], ["20:00", "Evening Gig With a Long Name", "https://mill.example/E.jpg"]]);
  }
  assert.equal(read(`<ul>${card("Folk (upstairs)", "8pm", "https://t.example/mill")}${card("Comedy (main room)", "8pm", "https://t.example/mill")}</ul>`).events.length, 2);
  const named = (shown: string[], hrefs: string[], carried: string, url: string) => read(`<ul>${shown.map((n, i) => card(n, "8pm", hrefs[i]!)).join("")}</ul>`, { data: [JSON.stringify(data(carried, "20:00", url))] }).events.map((e) => [e.title, e.picture !== undefined]);
  assert.deepEqual(named(["Kids Show", "Folk"], ["/event.php?id=1&utm_source=home", "/event.php?id=2"], "An Afternoon for Children", "/event.php?id=1"), [["An Afternoon for Children", true], ["Folk", false]], "one page, whatever each calls it");
  assert.equal(named(["Kids Show", "Folk"], ["https://t.example/mill", "https://t.example/mill"], "An Afternoon for Children", "https://t.example/mill").length, 3, "which of the two it is, nobody can say");
  assert.equal(read("<p>Loading</p>", { url: "https://mill.example/event.php", data: [JSON.stringify(data("Band C", "20:00", "/event.php?id=9"))] }).single, false, "another page's event");
  const list = `<ul>${card("Band A", "8pm", "/event.php?id=1")}${card("Band B", "9pm", "/event.php?id=2")}</ul>`;
  assert.equal(read(list, { url: "https://mill.example/event.php", data: [JSON.stringify(data("Band C", "20:00", "/event.php?id=9"))] }).events.length, 3, "one of them told in the list's data");
});

test("the seller is who the page says sells it, or where the whole list leads, never one artist's own site", () => {
  const list = (link: (i: number) => string) => brief(read(`<ul>${[0, 1, 2].map((i) => `<li><h3><a href="/e${i}">Night ${i}</a></h3> ${8 + i} Jan 2027 ${link(i)}</li>`).join("")}</ul>`)).map((s) => s.split("> ")[1]);
  assert.deepEqual(list((i) => `<a href="https://artist${i}.example/">Artist website</a> <a href="https://t${i}.example/${i}">Book now</a>`), ["t0.example/0", "t1.example/1", "t2.example/2"]);
  assert.deepEqual(list((i) => `<a href="https://www.instagram.com/p/${i}">Tickets</a>`), ["mill.example/e0", "mill.example/e1", "mill.example/e2"]);
  assert.deepEqual(list((i) => `<a href="https://artist${i}.example/">Artist website</a>`), ["mill.example/e0", "mill.example/e1", "mill.example/e2"]);
  assert.deepEqual(list((i) => `<a href="https://t.example/${i}">More</a>`), ["t.example/0", "t.example/1", "t.example/2"]);
});

test("a day that is not the event's is passed over, and one that could be is left out by name", () => {
  const all = (words: string) => read(`<ul><li><h3><a href="/a">Night A</a></h3><p>${words}</p></li><li><h3><a href="/b">Night B</a></h3><p>Sat 9 Jan 2027</p></li><li><h3><a href="/c">Night C</a></h3><p>Sun 10 Jan 2027</p></li></ul>`);
  const first = (words: string) => { const r = all(words); return r.unsure[0] ? "?" : r.events.find((e) => e.title === "Night A")?.starts ?? ""; };
  for (const words of ["Moved from Fri 15 Jan 2027 to Fri 19 Mar 2027", "Was 15 Jan 2027, now 19 Mar 2027", "Originally 15 Jan 2027. New date 19 Mar 2027", "Fri 19 Mar 2027</p><p>This show has been rescheduled from Fri 15 Jan 2027", "Postponed to 19 Mar 2027",
    "Tickets on sale 10am Friday 8 Jan</p><p>19 Mar 2027", "Announced 4 Jan 2027</p><p>19 Mar 2027", "Just added</p><p>19 Mar 2027", "On sale now 19 Mar 2027", "<time class=\"published\" datetime=\"2026-12-01\">1 Dec</time></p><p>19 Mar 2027",
    "19 Mar</p><p>March 19, 2027"]) assert.equal(first(words), "2027-03-19", words);
  assert.equal(first("19 Mar</p><p>March 19, 2028"), "2028-03-19", "the one that says its year");
  assert.equal(first("<time class=\"post-date\" datetime=\"2027-03-19\">19 Mar</time>"), "2027-03-19", "whatever it is called, nothing was posted then");
  assert.equal(all("<b>Postponed to 19 Mar 2027</b>").events.at(-1)!.off, undefined, "it is on, then");
  assert.equal(first("15 Jan 2027 - postponed to 19 Mar 2027"), "?");
  assert.equal(first("S Club 7 - 9 Jan 2027"), "?");
  for (const words of ["Now booking to 15 Feb 2027", "Runs to 15 Feb 2027"]) assert.equal(first(words), "", words);
  for (const words of ["<span>Just announced</span> <span>19 Mar 2027</span>", "<b>Extra date added</b> 19 Mar 2027"]) assert.equal(first(words), "2027-03-19", words);
  assert.equal(first("<span>Announced</span> <span>4 Jan 2027</span> <span>19 Mar 2027</span>"), "2027-03-19");
  const r = read(`<ul><li><h3><a href="/a">Night A</a></h3><p>05/02/2027</p></li><li><h3><a href="/b">Night B</a></h3><p>06/02/2027</p></li></ul>`, { lang: "en-US" });
  const open = (found: PageEvents) => found.unsure.map((e) => [e.title, e.order, e.days.join(" or "), e.href]);
  assert.deepEqual([r.events.length, open(r)], [0, [["Night A", "05/02/2027", "2027-02-05 or 2027-05-02", "https://mill.example/a"], ["Night B", "06/02/2027", "2027-02-06 or 2027-06-02", "https://mill.example/b"]]], "the day first, then the month");
  const told = read(`<ul><li><h3><a href="/a">Night A</a></h3><p>05/02/2027</p></li><li><h3><a href="/b">Night B</a></h3><p>06/02/2027</p></li></ul>`, { data: [JSON.stringify({ "@type": "Event", name: "Night A", startDate: "2027-02-05" })] });
  assert.deepEqual([told.events.map((e) => e.starts), told.unsure.map((e) => e.title)], [["2027-02-05"], ["Night B"]], "unless its data says");
});

test("one whose day the page leaves open comes with all else it says, and the days it could be", () => {
  const one = (name: string, words: string) => { const u = read(`<ul><li><img src="/a.jpg"><h3><a href="/a">${name}</a></h3><p>${words}</p><address>The Old Mill</address></li><li><h3><a href="/b">Night B</a></h3><p>Sat 9 Jan 2027</p></li></ul>`).unsure; return u.map((e) => [e.title, e.days.join(" or "), e.time, e.place, e.picture]); };
  const rest = ["The Old Mill", "https://mill.example/a.jpg"];
  assert.deepEqual(one("Night A", "05/02/2027, 7pm"), [["Night A", "2027-02-05 or 2027-05-02", "19:00", ...rest]]);
  assert.deepEqual(one("Night A", "15 Jan 2027 - postponed to 19 Mar 2027"), [["Night A", "2027-01-15 or 2027-03-19", undefined, ...rest]]);
  assert.deepEqual(one("Night A", "<s>Fri 15 Jan 2027</s> new date soon"), [["Night A", "", undefined, ...rest]], "a day struck out is not offered");
  assert.deepEqual(read(`<ul><li><a href="/a">Howards End 9 Jan 2027</a></li><li><a href="/b">Night B 10 Jan 2027</a></li></ul>`).unsure.map((e) => [e.title, e.days]), [["Howards End", ["2027-01-09"]]]);
  assert.equal(read(`<ul><li><a href="/a">Night A</a> 01/02/2026</li><li><a href="/b">Night B</a> 9 Jan 2027</li></ul>`).over, 1, "gone, whichever it was");
});

test("the day chosen for one makes it an event like the rest", () => {
  const [e] = read(`<ul><li><a href="/a">Night A</a> 05/02/2027 7pm</li><li><a href="/b">Night B</a> 9 Jan 2027</li></ul>`).unsure;
  assert.deepEqual(daysToCome(e!, "2027-03-01"), ["2027-05-02"]);
  assert.deepEqual(daysToCome(e!, "2027-05-02"), ["2027-05-02"], "tonight's is still to come");
  assert.deepEqual(settled(e!, "2027-05-02"), { title: "Night A", starts: "2027-05-02T19:00", place: "", href: "https://mill.example/a", host: "mill.example" });
  assert.equal(settled({ ...e!, time: undefined }, "2027-05-02").starts, "2027-05-02");
});

test("a day struck out is not the day, and a badge's number is not one either", () => {
  const all = (words: string, name = "Night A") => read(`<ul><li>${words.replace("NAME", `<h3><a href="/a">${name}</a></h3>`)}</li><li><h3><a href="/b">Night B</a></h3><p>Sat 9 Jan 2027</p></li><li><h3><a href="/c">Night C</a></h3><p>Sun 10 Jan 2027</p></li></ul>`);
  const first = (words: string, name = "Night A") => { const r = all(words, name); return r.unsure[0] ? `? ${r.unsure[0].title}` : `${r.events.find((e) => e.title === name)?.starts} ${name}`; };
  for (const [a, b] of [["<s>", "</s>"], ["<del>", "</del>"], ["<strike>", "</strike>"], ["<span class=\"text line-through\">", "</span>"], ["<span style=\"text-decoration: line-through\">", "</span>"]]) {
    assert.equal(first(`NAME<p>${a}Fri 15 Jan 2027${b} Fri 19 Mar 2027</p>`), "2027-03-19 Night A", a);
    assert.equal(first(`NAME<p>${a}Fri 15 Jan 2027, 7pm${b}</p><p>Fri 19 Mar 2027, 8pm</p>`), "2027-03-19T20:00 Night A", a);
    assert.equal(first(`NAME<p>${a}<b>Fri 15 Jan 2027</b>${b} new date soon</p>`), "? Night A", a);
  }
  assert.equal(first("NAME<p class=\"hover:line-through\">Fri 19 Mar 2027</p>"), "2027-03-19 Night A", "only under the mouse");
  assert.equal(first("NAME<p><s><time datetime=\"2027-01-15\">15 Jan</time></s> <time datetime=\"2027-03-19\">19 Mar</time></p>"), "2027-03-19 Night A");
  assert.equal(first("NAME<p><s><del>x</del> <time datetime=\"2027-01-15\">Fri</time></s> <time datetime=\"2027-03-19\">Friday</time></p>"), "2027-03-19 Night A");
  assert.equal(first("NAME<p>Rescheduled <s>15 Jan 2027</s> <time datetime=\"2027-03-19\">Friday</time></p>"), "2027-03-19 Night A", "moved, and it says which day is the old one");
  assert.equal(first("NAME<p>Fri 19 Mar 2027, <s>7pm</s> later</p>"), "2027-03-19 Night A", "nor is an hour struck out the hour");
  assert.equal(first("<h3><a href=\"/a\">Night <ins>A</ins></a></h3><p>Fri 19 Mar 2027</p>"), "2027-03-19 Night A");
  assert.equal(first("<h3><a href=\"/a\"><s>Fri 15 Jan 2027</s> Fri 19 Mar 2027 Night A</a></h3>"), "2027-03-19 Night A", "and no part of the name");
  assert.equal(first("<h3><a href=\"/a\"><s>Night A</s></a></h3><p>Fri 19 Mar 2027</p>"), "2027-03-19 Night A", "a name struck out is still its name");
  for (const name of ["Jan Akkerman", "Marc Almond", "May Day Special"]) {
    assert.equal(first("<span class=\"age\">18+</span>\n NAME\n<p>Sat 6 Feb 2027</p>", name), `2027-02-06 ${name}`);
    assert.equal(first("<div>6</div>NAME<p><time datetime=\"2027-02-06\">Saturday</time></p>", name), `2027-02-06 ${name}`);
    assert.equal(first("<div>6</div>NAME", name), `? ${name}`, "nothing else to go by");
  }
});

test("each one left out is named, whatever another is called", () => {
  const r = read(`<ul>${["Quiz Night – Sat 20 Feb 2027", "Quiz Night – 05/02/2027", "Quiz Night – 06/03/2027"].map((t, i) => `<li><a href="/q/${i}">${t}</a></li>`).join("")}</ul>`);
  assert.deepEqual([brief(r), r.unsure.map((e) => [e.title, e.order])], [["2027-02-20 Quiz Night > mill.example/q/0"], [["Quiz Night", "05/02/2027"], ["Quiz Night", "06/03/2027"]]]);
});

test("a name keeps its last word, whatever the date beside it begins with", () => {
  const names = ["Imelda May", "Empire of the Sun", "Maroon 5", "28 Years Later"];
  for (const li of [(n: string, d: string, i: number) => `<li><span>${n}</span><span>${d}</span><a href="/e${i}">Tickets</a></li>`, (n: string, d: string, i: number) => `<li><h3><a href="/e${i}">${n}</a></h3> <p>${d}</p></li>`, (n: string, d: string, i: number) => `<li><a href="/e${i}">${n}</a> <span>${d}</span></li>`, (n: string, d: string, i: number) => `<li><span>${d}</span> <a href="/e${i}">${n}</a></li>`])
    assert.deepEqual(read(`<ul>${names.map((n, i) => li(n, `Sat ${9 + 7 * i} January`, i)).join("")}</ul>`).events.map((e) => `${e.starts} ${e.title}`), names.map((n, i) => `2027-01-${String(9 + 7 * i).padStart(2, "0")} ${n}`));
  for (const li of ["<a href=\"/a\">Maroon 5 <b>January 9</b></a>", "<a href=\"/a\">Maroon 5</a><b>January 9</b>", "<a href=\"/a\">Maroon 5</a> January 9"]) assert.deepEqual(brief(read(`<ul><li>${li}</li><li><a href="/b">Quiz</a> <b>January 10</b></li></ul>`)), ["2027-01-09 Maroon 5 > mill.example/a", "2027-01-10 Quiz > mill.example/b"]);
});

test("one that is off says so, and a year that was worked out is known for it", () => {
  const li = (i: number, words: string) => `<li><h3><a href="/e${i}">Night ${i}</a></h3><p>Sat ${9 + 7 * i} Jan</p>${words}</li>`;
  const r = read(`<ul>${li(0, "<b>Cancelled</b>")}${li(1, "<b>POSTPONED</b>")}${li(2, "<p>Tickets are refunded in full if the event is cancelled by the venue for any reason at all.</p>")}</ul>`, { data: [JSON.stringify([{ "@type": "Event", name: "Night 2", startDate: "2027-01-23" }, { ...EVENT, eventStatus: "https://schema.org/EventCancelled" }])] });
  assert.deepEqual(r.events.map((e) => [e.title, e.off, e.yearless]), [["The Long ’Set", "cancelled", undefined], ["Night 0", "cancelled", true], ["Night 1", "postponed", true], ["Night 2", undefined, undefined]]);
});

test("midnight is a day without a time, and midnight in London is a day only where it is one", () => {
  const at = (startDate: unknown, more = {}) => brief(read("<p>Loading</p>", { data: [JSON.stringify([{ title: "Night", startDate, url: "/n", ...more }])] }))[0]?.split(" ")[0];
  assert.equal(at("2027-01-09T00:00:00"), "2027-01-09");
  assert.equal(at("2027-01-09T00:00:00+00:00"), "2027-01-09");
  assert.equal(at("2027-01-09T00:00:00+01:00", { timeZone: "Europe/Paris" }), "2027-01-09");
  assert.equal(at("2027-07-09T00:00:00Z", { timeZone: "Europe/London" }), "2027-07-09", "not one in the morning");
  assert.equal(at("2027-01-09T00:00:00Z", { timeZone: "America/New_York" }), "2027-01-08T19:00");
  assert.equal(at(Date.parse("2027-07-09T19:30:00Z"), { timeZone: "Europe/London" }), "2027-07-09T20:30");
});

test("what a page calls the start of its links is not where it is", async () => {
  const list = page(`<ul><li><a href="a">Night A</a> 8 Jan 2027</li><li><a href="b">Night B</a> 9 Jan 2027</li></ul>`, { base: "https://mill.example/gigs/" });
  const asked: string[] = [];
  const got = await findEvents(list.url, async (url) => { asked.push(url); return list; }, DAY, NOW);
  assert.deepEqual([asked, brief(got)], [[list.url], ["2027-01-08 Night A > mill.example/gigs/a", "2027-01-09 Night B > mill.example/gigs/b"]]);
});

test("a list whose events all name the list as their page is still a list", () => {
  const url = "https://mill.example/whats-on";
  const list = [{ ...EVENT, url }, { ...EVENT, name: "Quiz", startDate: "2027-01-09", url }];
  const r = read("<p>Loading</p>", { data: [JSON.stringify(list)] });
  assert.deepEqual([r.single, r.events.map((e) => e.title)], [false, ["The Long ’Set", "Quiz"]]);
  const front = read("<p>Loading</p>", { data: [JSON.stringify({ ...EVENT, url: "https://mill.example/" })], url: "https://mill.example/" });
  assert.equal(front.single, false, "and a front page is never one event's");
});

test("where the data says the old day too, the event is on its new one", () => {
  for (const old of ["previousStartDate", "originalStartDate"]) assert.deepEqual(brief(read("<p>Loading</p>", { data: [JSON.stringify([{ "@type": "Event", name: "Night", [old]: "2027-01-15T19:30", startDate: "2027-03-19T19:30", url: "/n" }])] })), ["2027-03-19T19:30 Night > mill.example/n"], old);
});

test("what only holds an event is not one", () => {
  const gig = { title: "Gig", startDate: "2027-01-08" };
  const r = read("", { data: [JSON.stringify({ name: "The Old Mill", next: gig, more: { items: { a: { ...gig, title: "Other" } } } }), JSON.stringify({ "@type": "MusicVenue", name: "The Mill", startDate: "2027-01-08" })] });
  assert.deepEqual(r.events.map((e) => e.title), ["Gig", "Other"]);
});

test("a page with no events has none", () => {
  for (const html of ["<h1>About</h1><p>Open since 4 May 1987. <a href='/x'>Read more</a></p>".replaceAll("'", '"'), "<ul><li><a href=\"/a\">News A</a> 3 Dec 2026</li><li><a href=\"/b\">News B</a> 1 Dec 2026</li></ul>", ""]) assert.equal(read(html).events.length, 0);
});

test("the events page is found from the front page, by the words a visitor looks for", async () => {
  const links = [["Home", "/"], ["Shop", "https://shop.example/events"], ["Our story", "/about"], ["What’s On", "/diary-2027/"]].map(([text, href]) => ({ text: text!, href: href! }));
  const front = page("<p>Hello</p>", { url: "https://mill.example/", links });
  assert.equal(eventsPageOf(front), "https://mill.example/diary-2027/");
  const list = page(`<ul><li><a href="/a">Night A</a> 8 Jan 2027</li><li><a href="/b">Night B</a> 9 Jan 2027</li></ul>`, { url: "https://mill.example/diary-2027/" });
  const lone = page("<p>Loading</p>", { url: list.url, data: [JSON.stringify({ ...EVENT, url: "/diary-2027/" })] });
  const one = await findEvents(front.url, async (url) => (url === front.url ? front : lone), DAY, NOW);
  assert.deepEqual([one.events.length, one.single], [1, false], "it was not the page asked for");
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
  const many = (n: number, one: (i: number) => string): string => Array.from({ length: n }, (_, i) => one(i)).join("");
  const pages: Record<string, (n: number) => { html: string; data?: string }> = {
    "dates without names": (n) => ({ html: `<ul>${many(1_000 * n, () => '<li><a href="/x">8 Jan 2027</a></li>')}</ul>` }),
    "one day, many events, twice over": (n) => ({
      html: `<ul>${many(500 * n, (i) => `<li><a href="/x${i}">Night ${i}</a> 8 Jan 2027</li>`)}</ul>`,
      data: JSON.stringify(Array.from({ length: 500 * n }, (_, i) => ({ name: `Night z${i}`, startDate: "2027-01-08", url: `/z${i}` }))),
    }),
    "empty links under many blocks": (n) => ({ html: `${"<div>".repeat(500)}8 Jan 2027 ${'<a href="/x"></a>'.repeat(5_000 * n)}${"</div>".repeat(500)}` }),
    "one long picture address": (n) => ({ html: `<ul>${many(2, (i) => `<li><a href="/x${i}">Night ${i}</a> 8 Jan 2027 <img src="${"blank".repeat(8_000 * n)}"></li>`)}</ul>` }),
    "a long set of pictures inside many boxes": (n) => ({ html: `<ul>${"<div>".repeat(60 * n)}<p><a href="/x">Night</a> 8 Jan 2027 <img srcset="${"a".repeat(8_000)}"></p>${"</div>".repeat(60 * n)}<li><a href="/y">Quiz</a> 9 Jan 2027</li></ul>` }),
    "moments long gone": (n) => ({ html: "", data: JSON.stringify(Array.from({ length: 10_000 * n }, () => ({ name: "ab", date: 1, start: "1999-01-01T00:00:00Z" }))) }),
  };
  for (const [name, make] of Object.entries(pages)) {
    const cost = (n: number): number => {
      const { html, data } = make(n), given = page(html, { data: data ? [data] : [] });
      // Processor time: on a busy machine the clock counts everybody else's work too.
      return Math.min(...[1, 2, 3].map(() => { const at = process.cpuUsage(); eventsOnPage(given, { day: DAY }, NOW); return process.cpuUsage(at).user / 1000; }));
    };
    cost(1);
    const [small, large] = [cost(1), cost(6)];
    assert.ok(large < 18 * Math.max(small, 4), `${name}: six times the page took ${Math.round(large)} ms, one ${Math.round(small)} ms`);
  }
});
