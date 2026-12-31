/**
 * A single-event page shows its event from the copy it was published with, then from the live
 * one: both must read the same, tickets left come from the chain and the server together, and
 * the copy never decides what can be bought.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { id } from "ethers";
import { EVENT_GONE, eventPageDetails, type EventFeed, type EventPageLedger, type SeriesClaimStatus } from "@woco/shared";
import { publishedEvent, publishedLedgers, shownFromFeed, shownFromPage } from "../src/lib/components/site/event-shown.ts";
import { leftOnChain, ticketsLeft } from "../src/lib/components/site/tickets-left.ts";
import { wordsFirst } from "../vite-plugins/words-first.ts";

const ledger = (n: number, chainId = 42161): EventPageLedger => ({ chainId, contract: `0x${"ab".repeat(20)}`, onChainEventId: `0x${String(n).repeat(64)}` });
const card = (price: string) => ({ price, currency: "GBP", recipientAddress: "0x0", acceptedChains: [], escrow: false, stripeEnabled: true });
const feed = {
  eventId: "evt-1", title: "Friday Gig", tagline: "Live music", description: "Doors at seven", imageHash: "ab".repeat(32), gatewayUrl: "https://g.test",
  startDate: "2026-08-01T19:00:00.000Z", endDate: "2026-08-01T23:00:00.000Z", location: "The Lock Tavern",
  series: [
    { seriesId: "ga", name: "General", description: "Standing", totalSupply: 10, price: 0, payment: card("12.50") },
    { seriesId: "vip", name: "Balcony", description: "By the stage", wave: "Early", saleStart: "2026-05-01T00:00:00.000Z", saleEnd: "2026-07-01T00:00:00.000Z", totalSupply: 4, price: 0, payment: card("30.00"), seating: {} },
    { seriesId: "guest", name: "Guest list", description: "Names on the door", totalSupply: 5, price: 0 },
  ],
} as unknown as EventFeed;
const copy = (over: object = {}, cancelled = false) => ({ title: feed.title, imageHash: feed.imageHash, ...eventPageDetails({ ...feed, ...over }, { cancelled, ledger: () => null })! });

test("the page reads the same from its own copy as from the live event", () => {
  const present = (o: unknown) => JSON.parse(JSON.stringify(o));
  assert.deepEqual(present(shownFromPage(copy())), present(shownFromFeed(feed)));
  assert.equal(shownFromFeed(feed).price, "£12.50 - £30.00");
  assert.equal(shownFromPage(copy({}, true)).cancelled, true);
  assert.equal(shownFromFeed({ ...feed, cancelledAt: "2026-07-01T00:00:00.000Z" } as EventFeed).cancelled, true);
});

test("a page's copy is used only for the event it is a copy of", () => {
  const g = globalThis as { window?: unknown; document?: unknown };
  const was = g.window, wasDoc = g.document;
  g.document = { getElementById: () => null };
  try {
    g.window = { SITE_CONFIG: { eventId: "evt-1", eventPage: copy() } };
    assert.equal(publishedEvent("evt-1")?.title, "Friday Gig");
    assert.equal(publishedEvent("evt-2"), null);
    g.window = { SITE_CONFIG: { eventId: "evt-1" } };
    assert.equal(publishedEvent("evt-1"), null, "a page from before");
    g.window = {};
    assert.equal(publishedEvent("evt-1"), null, "the app, and a website's other pages");
    const { title, imageHash, ...details } = copy();
    const block = (eventId: string) => `<script type="application/json" id="woco-event-data">${JSON.stringify({ eventId, title, imageHash, ...details })}</script>`;
    g.document = { getElementById: (id: string) => (id === "woco-event-data" ? { outerHTML: block("evt-1") } : null) };
    assert.deepEqual(publishedEvent("evt-1"), copy(), "an event's own file on a website");
    assert.equal(publishedEvent("evt-2"), null, "another event, opened from there");
  } finally { g.window = was; g.document = wasDoc; }
});

test("tickets left are read from each chain at once, and what cannot be read is not guessed", async () => {
  const word = (n: number) => n.toString(16).padStart(64, "0");
  const answer = (supply: number, sold: number) => new Uint8Array(Buffer.from([supply, sold, 1, 2].map(word).join(""), "hex"));
  const asked: { url: string; targets: string[]; data: string[] }[] = [];
  const read = (async (url: string, calls: { target: string; data: string }[]) => {
    asked.push({ url, targets: calls.map((c) => c.target), data: calls.map((c) => c.data) });
    if (url.includes("down")) throw new Error("no answer");
    return calls.map((c) => c.data.endsWith("1") ? answer(10, 3) : c.data.endsWith("2") ? answer(5, 5) : c.data.endsWith("3") ? answer(0, 0) : c.data.endsWith("4") ? answer(5, 9) : null);
  }) as never;
  const urls = (chainId: number) => (chainId === 1 ? ["https://down.test"] : ["https://down.test", "https://up.test", "https://never.test"]);
  const series = [1, 2, 3, 4, 5].map((n) => ({ seriesId: `s${n}`, ledger: ledger(n) }));
  const left = await leftOnChain([...series, { seriesId: "other", ledger: ledger(1, 1) }], read, urls);
  assert.deepEqual(left, { s1: 7, s2: 0, s4: 0 }, "an event the chain does not know, one with no answer and a chain nobody answers for are left out");
  assert.deepEqual(asked.map((a) => [a.url, a.targets.length]).sort(), [["https://down.test", 1], ["https://down.test", 5], ["https://up.test", 5]]);
  assert.equal(asked[0]!.data[0], `${id("getEvent(bytes32)").slice(0, 10)}${"1".repeat(64)}`);
  assert.deepEqual(await leftOnChain([], read, urls), {});
  assert.deepEqual(publishedLedgers({ ...copy(), series: [{ seriesId: "a", name: "A", supply: 1 }, { seriesId: "b", name: "B", supply: 1, ledger: ledger(1) }] }), [{ seriesId: "b", ledger: ledger(1) }]);
});

test("the smaller of the two counts is shown, and none until one has come", () => {
  const status = (available: number) => ({ available }) as SeriesClaimStatus;
  assert.equal(ticketsLeft(null, undefined), null);
  assert.equal(ticketsLeft(null, 4), 4);
  assert.equal(ticketsLeft(status(6), undefined), 6);
  assert.equal(ticketsLeft(status(6), 4), 4);
  assert.equal(ticketsLeft(status(2), 4), 2);
  assert.equal(ticketsLeft(status(0), 4), 0);
  const on = (onChainEventId: string) => ({ available: 6, onChainEventId }) as SeriesClaimStatus;
  assert.equal(ticketsLeft(on("0xa"), 4, "0xa"), 4);
  assert.equal(ticketsLeft(on("0xb"), 4, "0xa"), 6, "the page's copy names an event the tickets no longer sell on");
  assert.equal(ticketsLeft(status(6), 4, "0xa"), 4, "a server that does not say");
});

test("the stylesheet comes after the place the page draws itself, so the words do not wait for it", () => {
  const { handler } = wordsFirst().transformIndexHtml as unknown as { handler: (html: string) => string };
  const link = '<link rel="stylesheet" crossorigin href="./assets/a$&.css">';
  const out = handler(`<head>\n    <script type="module" src="./a.js"></script>\n    ${link}\n  </head><body><div id="app"></div></body>`);
  assert.equal(out, `<head>\n    <script type="module" src="./a.js"></script>\n  </head><body><div id="app"></div>\n    ${link}</body>`);
  assert.throws(() => handler("<head></head><body><div id=\"app\"></div></body>"), /words-first/);
  assert.throws(() => handler(`<head>${link}</head><body></body>`), /words-first/);
  assert.equal(wordsFirst().apply, "build", "a dev server's page has no stylesheet link to move");
});

test("the one answer that takes an event off its page is EVENT_GONE, and it leaves nothing of it", () => {
  const api = readFileSync(new URL("../src/lib/api/events.ts", import.meta.url), "utf8");
  assert.ok(api.includes(`gone: resp.code === "${EVENT_GONE}"`), "the server's word, which published pages keep for good");
  const page = readFileSync(new URL("../src/lib/components/site/EventPage.svelte", import.meta.url), "utf8");
  const gone = /if \(gone\) \{([\s\S]*?)\n        \}/.exec(page)?.[1] ?? "";
  for (const step of ["cacheDel(_KEY);", "event = null;", "error = EVENT_REMOVED_TEXT;", 'setJsonLd("event", null);', "setMetaDescription(EVENT_REMOVED_TEXT);", "return;"]) {
    assert.ok(gone.includes(step), step);
  }
  assert.ok(page.indexOf("{:else if error}") > 0 && page.indexOf("{:else if error}") < page.indexOf("{:else if shown}"), "said before the page's own copy is drawn");
});

test("the page's copy is never what a purchase is made from", () => {
  const page = readFileSync(new URL("../src/lib/components/site/EventPage.svelte", import.meta.url), "utf8");
  assert.match(page, /\{#if event && selectedSeries && claimOpen\}/, "the buy box needs the live event");
  assert.match(page, /selectedSeries = event\?\.series\.find\(\(x\) => x\.seriesId === s\.seriesId\) \?\? null;/, "and a ticket type is always the live event's own");
  const claim = page.slice(page.indexOf("{#if event && selectedSeries && claimOpen}"));
  assert.doesNotMatch(claim.slice(0, claim.indexOf("{:else if chosenSeriesId")), /published|shown\.series/);
  const main = readFileSync(new URL("../src/site-main.ts", import.meta.url), "utf8");
  assert.match(main, /void styled\(\)\.then\(\(\) => \{[\s\S]*replaceChildren\(\)[\s\S]*mount\(SiteApp/, "and not before its stylesheet is there, in a browser that does not wait by itself");
  assert.ok(main.indexOf("replaceChildren()") > 0 && main.indexOf("replaceChildren()") < main.indexOf("mount(SiteApp"), "the words go before the page is drawn");
  const html = readFileSync(new URL("../site.html", import.meta.url), "utf8");
  assert.match(html, /<meta name="woco-event-details" content="">/);
});
