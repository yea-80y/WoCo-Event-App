/**
 * An event inside its own page (`site/event-page-details.ts`): the words and the data are the
 * event's, organiser text stays text, the largest event still fits the page, and a runtime
 * release from before keeps rendering exactly what it did.
 */

import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import {
  EVENT_DETAILS_MARK,
  EVENT_PAGE_DETAILS_MAX_CHARS,
  EVENT_PAGE_SERIES_MAX,
  eventPageDetails,
  eventPageWordsHtml,
  parseEventPageDetails,
  type EventPageDetails,
  type EventPageLedger,
} from "../src/site/event-page-details.js";
import { eventPageDeployConfig, parseEventPageHead, renderEventPageHtml, type EventPageHead } from "../src/site/event-page.js";
import { SITE_HTML_MAX_BYTES } from "../src/site/collection.js";
import { escapeHtmlAttribute } from "../src/site/render.js";
import type { EventFeed } from "../src/event/types.js";

const LEDGER: EventPageLedger = { chainId: 42161, contract: `0x${"ab".repeat(20)}`, onChainEventId: `0x${"cd".repeat(32)}` };
const known = { cancelled: false, ledger: (id: string) => (id === "ga" ? LEDGER : null) };
const card = (price: string) => ({ price, currency: "GBP", recipientAddress: "0x0", acceptedChains: [], escrow: false, stripeEnabled: true });

function feed(over: Record<string, unknown> = {}): EventFeed {
  return {
    eventId: "evt-x", title: "Friday Gig", tagline: " Live music ", description: "Doors at seven.\nBring a coat.",
    imageHash: "ab".repeat(32), gatewayUrl: "https://gateway.woco-net.com",
    startDate: "2026-08-01T19:00:00.000Z", endDate: "2026-08-01T23:00:00.000Z", location: "The Lock Tavern, Camden",
    series: [
      { seriesId: "ga", name: "General", description: "Standing", totalSupply: 10, price: 0, payment: card("12.50") },
      { seriesId: "vip", name: "Balcony", description: "", wave: "Early", saleEnd: "2026-07-01T00:00:00.000Z", totalSupply: 4, price: 0, payment: card("30.00"), seating: {} },
    ],
    ...over,
  } as never;
}
const TEMPLATE = `<!doctype html><html><head><title>Event</title>${EVENT_DETAILS_MARK}</head><body><div id="app"></div></body></html>`;
const OLD_TEMPLATE = TEMPLATE.replace(EVENT_DETAILS_MARK, "");
const CONFIG = eventPageDeployConfig({
  apiUrl: "https://api.test", gatewayUrl: "https://g.test", contentGatewayUrl: "https://c.test", eventId: "evt-x", eventSigner: `0x${"11".repeat(20)}`,
});
const headOf = (e: EventFeed, k: Parameters<typeof eventPageDetails>[1] = known): EventPageHead => {
  const event = eventPageDetails(e, k);
  assert.ok(event, "the event fits its page");
  return { title: e.title.trim(), imageHash: e.imageHash || undefined, event };
};
const page = (head: EventPageHead, template = TEMPLATE) => renderEventPageHtml({ template, config: CONFIG, head });
/** What the page's script finds in `window.SITE_CONFIG`. */
function configOf(html: string): Record<string, unknown> {
  const script = /<script>(window\.SITE_CONFIG=[\s\S]*?)<\/script>/.exec(html)?.[1];
  assert.ok(script, "the page has its config");
  const sandbox: { window: { SITE_CONFIG?: unknown } } = { window: {} };
  vm.runInNewContext(script, sandbox);
  return JSON.parse(JSON.stringify(sandbox.window.SITE_CONFIG));
}
const appOf = (html: string) => /<div id="app">([\s\S]*)<\/div><\/body>/.exec(html)![1]!;

test("an event is projected to what its page shows, and to nothing else", () => {
  assert.deepEqual(eventPageDetails(feed({ secret: "x" }), known), {
    startDate: "2026-08-01T19:00:00.000Z", endDate: "2026-08-01T23:00:00.000Z",
    when: "Saturday 1 August 2026, 20:00 - 00:00 BST",
    tagline: "Live music", description: "Doors at seven.\nBring a coat.", location: "The Lock Tavern, Camden",
    storedOn: "https://gateway.woco-net.com", price: "£12.50 - £30.00",
    series: [
      { seriesId: "ga", name: "General", description: "Standing", price: "£12.50", supply: 10, ledger: LEDGER },
      { seriesId: "vip", name: "Balcony", wave: "Early", saleEnd: "2026-07-01T00:00:00.000Z", price: "£30.00", supply: 4, seated: true },
    ],
  });
  assert.equal(eventPageDetails(feed(), { ...known, cancelled: true })!.cancelled, true);
});

test("the time is UK time with its zone named, winter and summer, and a long event names its last day", () => {
  const when = (startDate: string, endDate?: string) => eventPageDetails(feed({ startDate, endDate }), known)!.when;
  assert.equal(when("2026-11-14T22:00:00.000Z", "2026-11-15T04:00:00.000Z"), "Saturday 14 November 2026, 22:00 - 04:00 GMT");
  assert.equal(when("2026-11-14T22:00:00.000Z"), "Saturday 14 November 2026, 22:00 GMT");
  assert.equal(when("2026-08-01T09:00:00.000Z", "2026-08-03T17:00:00.000Z"), "Saturday 1 August 2026, 10:00 BST - Monday 3 August 2026, 18:00 BST");
});

test("the page carries the event twice: as words where it will draw itself, and as data", () => {
  const head = headOf(feed());
  const html = page(head);
  const app = appOf(html);
  for (const said of ["<h1>Friday Gig</h1>", "Live music", "Saturday 1 August 2026, 20:00 - 00:00 BST", "The Lock Tavern, Camden", "£12.50 - £30.00", "Doors at seven.\nBring a coat.", "<strong>General</strong> £12.50", "<strong>Balcony</strong> £30.00"]) {
    assert.ok(app.includes(said), said);
  }
  assert.ok(app.includes(`<img src="https://c.test/bytes/${"ab".repeat(32)}" alt="Friday Gig">`));
  assert.deepEqual(configOf(html), { ...CONFIG, eventPage: { title: "Friday Gig", imageHash: "ab".repeat(32), ...head.event } });
});

test("a cancelled event says so, to people and to search engines, and offers no tickets", () => {
  const ld = { startDate: "2026-08-01T19:00:00.000Z", place: { name: "The Lock Tavern" } };
  const on = page({ ...headOf(feed()), ld } as never);
  const off = page({ ...headOf(feed(), { ...known, cancelled: true }), ld } as never);
  assert.match(off, /This event has been cancelled/);
  assert.doesNotMatch(appOf(off), /<h2>Tickets<\/h2>/);
  assert.doesNotMatch(on, /cancelled/i);
  assert.match(off, /EventCancelled/);
  assert.doesNotMatch(on, /EventCancelled/);
});

test("a runtime release from before the mark renders exactly what it did", () => {
  const { event, ...plain } = headOf(feed());
  assert.equal(page({ ...plain, event }, OLD_TEMPLATE), page(plain, OLD_TEMPLATE));
  assert.equal(page(plain), page(plain, OLD_TEMPLATE).replace("</title>", `</title>${EVENT_DETAILS_MARK}`), "and without details so does a new one");
  assert.throws(() => page(headOf(feed()), TEMPLATE.replace('<div id="app"></div>', "")), /nowhere for the page/);
});

test("organiser text stays text wherever it is put", () => {
  const evil = `</script><script>alert(1)</script><img src=x onerror=alert(1)>"'&$&$1\u2028<!--`;
  const e = feed({
    title: evil, tagline: evil, description: evil, location: evil,
    series: [{ seriesId: "ga", name: evil, description: evil, wave: evil, totalSupply: 1, price: 0, payment: card("1.00") }],
  });
  const html = page(headOf(e));
  const app = appOf(html);
  const tagsIn = (h: string) => [...new Set([...h.matchAll(/<\/?([a-z0-9]+)/gi)].map((m) => m[1]))].sort();
  const ours = ["br", "div", "h1", "h2", "img", "li", "main", "p", "strong", "style", "time", "ul"];
  assert.deepEqual(tagsIn(app), ours);
  assert.equal((html.match(/<script/g) ?? []).length, 1);
  assert.equal((app.match(/<img/g) ?? []).length, 1);
  assert.doesNotMatch(app, /<!--/);
  assert.equal(app.split(escapeHtmlAttribute(evil)).length - 1, 7, "whole, everywhere it is put: title, picture, tagline, place, description and one ticket type's name and description");
  const shown = configOf(html).eventPage as EventPageDetails & { title: string };

  // A head made by hand: what the server writes itself is the organiser's text there too.
  const own = headOf(e).event!;
  const short = `</p><script>alert(2)</script>"'&$&$1<!--`; // a price takes 60 characters
  const made = { ...own, when: evil, price: short, series: [{ ...own.series[0]!, price: short, fee: short }] };
  assert.deepEqual(parseEventPageDetails(made), made, "the check lets it through");
  const theirs = appOf(page({ ...headOf(e), event: made }));
  assert.deepEqual(tagsIn(theirs), ours);
  assert.equal(theirs.split(escapeHtmlAttribute(evil)).length - 1, 8, "whole: the seven above and the time");
  assert.equal(theirs.split(escapeHtmlAttribute(short)).length - 1, 3, "whole: the prices, and one ticket type's price and fee");
  // The parser takes a date only; were that to change, the date is still escaped.
  assert.ok(eventPageWordsHtml({ title: "Gig", startDate: evil, when: "Saturday", series: [] }, evil).includes(`<img src="${escapeHtmlAttribute(evil)}"`));
  assert.ok(eventPageWordsHtml({ title: "Gig", startDate: evil, when: "Saturday", series: [] }, undefined).includes(`datetime="${escapeHtmlAttribute(evil)}"`));
  assert.deepEqual([shown.title, shown.tagline, shown.description, shown.series[0]!.name], [evil, evil, evil, evil], "and arrives whole as data");
});

test("the largest event that is accepted still fits its page, whatever its characters", () => {
  // Characters that grow most: escaped in the words, and escaped twice in the config.
  for (const ch of ["&", '"', "'", "<", "\u2028", "\u0001", "\\", "é", "漢", "\ud800"]) {
    let lo = 0, hi = 20_000;
    const at = (n: number) => eventPageDetails(feed({ title: ch.repeat(200), description: `a${ch.repeat(n)}a` }), known);
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (at(mid)) lo = mid; else hi = mid - 1; }
    const event = at(lo)!;
    assert.ok(lo > 1_000, `${JSON.stringify(ch)}: ${lo} characters`);
    const bytes = new TextEncoder().encode(page({ title: ch.repeat(200), imageHash: "ab".repeat(32), event })).length;
    assert.ok(bytes < SITE_HTML_MAX_BYTES - 32_768, `${JSON.stringify(ch)}: ${bytes} bytes, with room for the runtime's own page`);
  }
});

test("a description of nothing but spaces is rendered as fast as any other", () => {
  for (const ch of [" ", "\n", "\u2028"]) {
    const event = eventPageDetails(feed({ description: `a${ch.repeat(ch === " " ? 19_000 : 4_000)}a` }), known)!;
    // The best of three, so that a busy machine does not count: some 4 ms, and about a second when tried at every space.
    const took = Math.min(...[1, 2, 3].map(() => { const started = performance.now(); page({ title: "Gig", event }); return performance.now() - started; }));
    assert.ok(took < 100, `${JSON.stringify(ch)}: ${Math.round(took)} ms`);
  }
});

test("an event that does not fit gets no details at all, never half of them", () => {
  const series = (n: number, over: object = {}) => Array.from({ length: n }, (_, i) => ({ seriesId: `s${i}`, name: "GA", description: "", totalSupply: 1, price: 0, ...over }));
  assert.ok(eventPageDetails(feed({ series: series(EVENT_PAGE_SERIES_MAX) }), known));
  for (const over of [
    { startDate: "soon" }, { series: null }, { series: series(EVENT_PAGE_SERIES_MAX + 1) }, { series: [...series(1), ...series(1)] },
    { series: series(1, { totalSupply: "10" }) }, { series: series(1, { totalSupply: -1 }) }, { series: series(1, { seriesId: "a b" }) },
    { description: "x".repeat(20_001) }, { series: series(40, { description: "x".repeat(1_000) }) }, { location: "x".repeat(301) }, { gatewayUrl: "http://plain.test" },
  ]) assert.equal(eventPageDetails(feed(over), known), null, JSON.stringify(over).slice(0, 80));
  let looked = 0;
  eventPageDetails(feed({ series: series(100_000) }), { cancelled: false, ledger: () => (looked++, null) });
  assert.equal(looked, 0, "and is turned away before any of it is worked on");
});

test("what a browser sends back is taken only in exactly this shape", () => {
  const good = JSON.parse(JSON.stringify(headOf(feed()).event)) as EventPageDetails;
  assert.deepEqual(parseEventPageDetails(good), good, "what the server suggests, it admits");
  const s = good.series[0]!;
  const withSeries = (over: object) => ({ ...good, series: [{ ...s, ...over }] });
  for (const bad of [
    null, [], "x", { ...good, extra: 1 }, { ...good, startDate: undefined }, { ...good, when: "" }, { ...good, when: "x".repeat(161) }, { ...good, price: "x".repeat(61) }, { ...good, series: {} }, { ...good, cancelled: false },
    { ...good, tagline: "" }, { ...good, tagline: 7 }, { ...good, endDate: "tomorrow" }, { ...good, storedOn: "javascript:alert(1)" },
    JSON.parse(JSON.stringify(good).replace("{", '{"__proto__":{"x":1},')),
    { ...good, series: [s, s] }, { ...good, series: Array.from({ length: EVENT_PAGE_SERIES_MAX + 1 }, (_, i) => ({ seriesId: `s${i}`, name: "GA", supply: 1 })) }, withSeries({ price: "" }), withSeries({ price: "x".repeat(61) }), withSeries({ fee: "x".repeat(61) }), withSeries({ supply: 1.5 }), withSeries({ supply: Infinity }), withSeries({ seriesId: "../x" }), withSeries({ note: "x" }),
    withSeries({ ledger: { ...LEDGER, contract: LEDGER.contract.toUpperCase() } }), withSeries({ ledger: { ...LEDGER, chainId: 0 } }),
    withSeries({ ledger: { ...LEDGER, onChainEventId: "0x1" } }), withSeries({ ledger: { chainId: 1, contract: LEDGER.contract } }), withSeries({ ledger: { ...LEDGER, rpc: "https://x.test" } }),
    { ...good, description: "\u0001".repeat(EVENT_PAGE_DETAILS_MAX_CHARS / 6) },
  ]) assert.equal(parseEventPageDetails(bad), null, JSON.stringify(bad)?.slice(0, 90));
  assert.deepEqual(parseEventPageHead({ title: "Gig", event: good })?.event, good);
  assert.equal(parseEventPageHead({ title: "  ", event: good }), null, "a page with an event has a name");
  assert.equal(parseEventPageHead({ title: "Gig", event: { ...good, extra: 1 } }), null);
});

test("ticket types without a price, a fee or a description leave nothing odd behind", () => {
  const html = eventPageWordsHtml({ title: "Gig", startDate: "2026-08-01T19:00:00.000Z", when: "Saturday", series: [{ seriesId: "a", name: "Guest list", supply: 0 }, { seriesId: "b", name: "GA", supply: 1, price: "£11.00", fee: "£1.00" }] }, undefined);
  assert.ok(html.includes("<li><strong>Guest list</strong></li><li><strong>GA</strong> £11.00 (incl. £1.00 booking fee)</li>"), html);
  assert.doesNotMatch(html, /undefined|null|<img|About/);
});
