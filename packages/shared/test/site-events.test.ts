/**
 * A website's events as it is published: which get a page, at which address, what their files and
 * the site's lists say, and what an older app or runtime release still gets.
 * MUTATION: name an event no page shows, take new words from a new title, let two events share a
 * code, forget a cancelled event's page, drop an escape, put the base after a link, keep going
 * past the size limit - each fails here.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { hexToBytes } from "@noble/hashes/utils.js";
import { buildSiteCollection, SITE_EVENT_FILES_MAX_BYTES, SITE_HTML_MAX_BYTES } from "../src/site/collection.js";
import { addressWords, eventAddresses, eventCodeAt, eventPath, eventWithCode } from "../src/site/event-paths.js";
import { eventInFile } from "../src/site/event-file.js";
import { cardPrice, eventCard, eventsOnGrid, eventsShown } from "../src/site/events-grid.js";
import { cardsOf, parseSiteEventCopies, planSiteEvents, SITE_EVENTS_MAX, type SiteEventCopy } from "../src/site/site-events.js";
import { EVENT_FILES_MARK, EVENT_PATHS_MARK, PAGE_PATHS_MARK } from "../src/site/page-paths.js";
import { resolveMantarayPath } from "../src/swarm/mantaray.js";
import type { EventFeed } from "../src/event/types.js";
import type { Page, Site } from "../src/site/types.js";

const id = (n: number) => `${(0x10000000 + n).toString(16)}-0000-4000-8000-000000000001`;
const DAY = 86_400_000;
const NOW = Date.parse("2027-01-10T12:00:00.000Z");
const iso = (days: number) => new Date(NOW + days * DAY).toISOString();
const [SOON, LATER, OVER, CALLED_OFF] = [id(1), id(2), id(3), id(4)] as const;

function copy(eventId: string, title: string, days: number, more: Partial<SiteEventCopy["head"]["event"]> = {}, head: object = {}): SiteEventCopy {
  return {
    eventId,
    head: {
      title, imageHash: "ab".repeat(32), description: `About ${title}`,
      ld: { startDate: iso(days), place: { name: "The Cellar", addressText: "1 High Street" } },
      event: { startDate: iso(days), when: `Day ${days}`, location: "The Cellar", price: "£5.50 - £12.00", series: [{ seriesId: "ga", name: "Entry", price: "£5.50", supply: 40 }], ...more },
      ...head,
    },
  };
}
const EVENTS = [copy(LATER, "Later Night", 20), copy(SOON, "Summer Party", 5), copy(OVER, "Old Do", -30, { description: "Bring a coat." }), copy(CALLED_OFF, "Called Off", 9, { cancelled: true })];
const copies = (events = EVENTS) => ({ at: NOW, events });

// ── Addresses ───────────────────────────────────────────────────────────────

test("an event's address is its words and its code, and the code always leads back to it", () => {
  for (const [title, words] of [["Summer Party", "summer-party"], ["Café: Été!", "cafe-ete"], ["活动", ""], ["--", ""], [`${"a".repeat(59)} b`, "a".repeat(59)], ["x".repeat(200), "x".repeat(60)], ["Deadbeef", "deadbeef"], ["../..", ""]] as const) {
    assert.equal(addressWords(title), words, title);
    const path = eventPath({ [SOON]: addressWords(title) }, SOON)!;
    assert.equal(path, `events/${words ? `${words}-` : ""}10000001`);
    assert.equal(eventWithCode(eventCodeAt(path)!, [LATER, SOON]), SOON);
  }
});

test("an event with no name, a name that is no such words, or a shared code has no address", () => {
  const twin = `${SOON.slice(0, 9)}ffff-4000-8000-000000000009`;
  assert.equal(eventPath({ [SOON]: "a", [twin]: "b" }, SOON), null);
  assert.equal(eventPath({ [SOON]: "a", [twin]: "b" }, twin), null);
  for (const names of [undefined, {}, { [LATER]: "a" }, "names", []] as never[]) assert.equal(eventPath(names, SOON), null);
  for (const words of ["Up", "a/b", "../x", "a--b", "-a", "a-", "a b", "a\n", `"><b>`, "x".repeat(61), 5, null, {}] as never[]) assert.equal(eventPath({ [SOON]: words }, SOON), null, String(words));
  assert.equal(eventAddresses(Object.fromEntries(Array.from({ length: 50_000 }, (_e, i) => [id(i), "x"]))).size, 50_000, "found once for all of them");
  assert.equal(eventPath({ __proto__: "a", constructor: "b" } as never, "constructor"), null);
  assert.equal(eventPath(Object.create({ [SOON]: "inherited" }), SOON), null);
});

// ── Lists ───────────────────────────────────────────────────────────────────

test("a list shows what it was set to, in the order it was set to", () => {
  const cards = cardsOf(copies([{ ...EVENTS[0]!, featured: true }, ...EVENTS.slice(1), copy(id(5), "Older Do", -60)]));
  const on = (grid: Parameters<typeof eventsOnGrid>[0]) => eventsOnGrid(grid, cards, NOW).map((e) => e.title);
  assert.deepEqual(on({ mode: "all" }), ["Summer Party", "Later Night", "Old Do", "Older Do"], "the next one first, a cancelled one never");
  assert.deepEqual(on({ mode: "all", sortMode: "manual" }), ["Later Night", "Summer Party", "Old Do", "Older Do"]);
  assert.deepEqual(on({ mode: "upcoming" }), ["Summer Party", "Later Night"]);
  assert.deepEqual(on({ mode: "featured" }), ["Later Night"]);
  assert.deepEqual(on({ mode: "all", max: 1 }), ["Summer Party"]);
  assert.deepEqual(eventsOnGrid({ mode: "all" }, [{ startDate: "?" }, { startDate: iso(1) }], NOW)[1], { startDate: "?" });
  const page = (...sections: unknown[]) => ({ pages: [{ slug: "/", title: "", sections }] }) as never;
  assert.deepEqual([...eventsShown(page({ type: "eventsGrid", mode: "upcoming", max: 1 }, { type: "featuredEvent", eventId: OVER }, { type: "featuredEvent", eventId: "gone" }), cards, NOW)], [SOON, OVER]);
  assert.equal(eventsShown(page({ type: "hero" }), cards, NOW).size, 0);
});

test("a live event's card is what a published one's is", () => {
  const card = (price: string) => ({ price, currency: "GBP", recipientAddress: "0x0", acceptedChains: [], escrow: false, stripeEnabled: true });
  const live = eventCard({ eventId: SOON, title: "Gig", startDate: iso(1), series: [{ payment: card("5.00") }, { payment: card("12.00") }] } as unknown as EventFeed, true);
  assert.equal(live.featured, true);
  assert.equal(cardPrice(live.price, "Free"), "From £5.00");
  assert.equal(cardPrice("£5.50", "Free"), "£5.50");
  assert.equal(cardPrice(undefined, "Free"), "Free");
});

// ── What a publish stores ───────────────────────────────────────────────────

const GRID = { pages: [{ slug: "/", title: "", sections: [{ id: "g", type: "eventsGrid", mode: "upcoming" }] }] } as unknown as Pick<Site, "pages">;
const entries = (...ids: string[]) => ids.map((eventId) => ({ eventId, addedAt: 1 }));
const answers = EVENTS.map(({ eventId, head }) => ({ eventId, head, ...(eventId === CALLED_OFF ? { keep: true as const } : {}) }));

test("only events a page of the site shows get an address, from the title they had then", () => {
  const { names, copies: c } = planSiteEvents({ site: GRID, events: entries(LATER, SOON, OVER), answers, at: NOW });
  assert.deepEqual(names, { [LATER]: "later-night", [SOON]: "summer-party" });
  assert.deepEqual(c.events.map((e) => e.eventId), [LATER, SOON], "in the organiser's order");
  const featured = { pages: [{ slug: "/", title: "", sections: [{ id: "g", type: "eventsGrid", mode: "featured" }] }] } as unknown as Pick<Site, "pages">;
  const [first, second] = entries(LATER, SOON);
  assert.deepEqual(planSiteEvents({ site: featured, events: [first!, { ...second!, featured: true }], answers, at: NOW }).copies.events.map((e) => [e.eventId, e.featured]), [[SOON, true]], "a list of featured events shows those alone");
  assert.deepEqual(planSiteEvents({ site: { pages: [] }, events: entries(SOON), answers, at: NOW }), { names: {}, copies: { at: NOW, events: [] }, unread: [] });
});

test("an address stays as it was first published, also once the event is over or cancelled", () => {
  const site = { ...GRID, eventNames: { [SOON]: "first-title", [OVER]: "old-do", [CALLED_OFF]: "called-off", [LATER]: "Not Words" } };
  const { names, copies: c } = planSiteEvents({ site, events: entries(LATER, SOON, OVER), answers, at: NOW });
  assert.deepEqual(names, { [LATER]: "later-night", [SOON]: "first-title", [OVER]: "old-do", [CALLED_OFF]: "called-off" });
  assert.deepEqual(new Set(c.events.map((e) => e.eventId)), new Set([LATER, SOON, OVER, CALLED_OFF]));
});

test("a cancelled event off the site's list keeps its page only when the server will take it", () => {
  const site = { ...GRID, eventNames: { [CALLED_OFF]: "called-off", [SOON]: "a" } };
  const plan = planSiteEvents({ site, events: entries(SOON), answers: EVENTS.map(({ eventId, head }) => ({ eventId, head })), at: NOW });
  assert.deepEqual([plan.names, plan.copies.events.map((e) => e.eventId)], [{ [SOON]: "a" }, [SOON]], "sent anyway, it would have the whole publish refused, every time");
});

test("an event that could not be read just now is named, and keeps its address", () => {
  const site = { ...GRID, eventNames: { [SOON]: "a", [CALLED_OFF]: "d" } };
  const plan = planSiteEvents({ site, events: entries(SOON, LATER, OVER), at: NOW, answers: [{ eventId: SOON, unread: true }, ...answers.filter((a) => a.eventId === LATER), { eventId: CALLED_OFF, unread: true }] });
  assert.deepEqual(plan.unread, [SOON], "of those on the site's list; one with no answer at all can have no page");
  assert.deepEqual(plan.names, { [SOON]: "a", [LATER]: "later-night", [CALLED_OFF]: "d" });
  assert.deepEqual(plan.copies.events.map((e) => e.eventId), [LATER]);
});

test("one taken off the site or deleted loses its page; one that could not be read keeps its address", () => {
  const site = { ...GRID, eventNames: { [SOON]: "a", [LATER]: "b", [OVER]: "c", [CALLED_OFF]: "d" } };
  const plan = planSiteEvents({
    site, events: entries(SOON, OVER), at: NOW,
    answers: [...answers.filter((a) => a.eventId === SOON || a.eventId === LATER), { eventId: OVER, gone: true }],
  });
  assert.deepEqual(plan.names, { [SOON]: "a", [CALLED_OFF]: "d" });
  assert.deepEqual(plan.copies.events.map((e) => e.eventId), [SOON]);
});

test("copies are taken only in their exact shape", () => {
  const good = { at: NOW, events: [{ ...EVENTS[0]!, featured: true }, EVENTS[1]!] };
  assert.deepEqual(parseSiteEventCopies(JSON.parse(JSON.stringify(good))), good);
  assert.deepEqual(parseSiteEventCopies({ at: 1, events: [] }), { at: 1, events: [] });
  const one = EVENTS[0]!;
  const { event: _, ...noDetails } = one.head;
  for (const bad of [
    null, [], "x", {}, { at: NOW }, { events: [] }, { at: 0, events: [] }, { at: 1.5, events: [] }, { at: "1", events: [] }, { ...good, more: 1 }, { at: NOW, events: {} },
    ...[null, "x", { eventId: SOON }, { ...one, eventId: "x" }, { ...one, eventId: `${SOON}/` }, { ...one, eventId: [SOON] }, { ...one, featured: false }, { ...one, more: 1 }, { ...one, head: noDetails }, { ...one, head: { ...one.head, x: 1 } }].map((e) => ({ at: NOW, events: [e] })),
    { at: NOW, events: [one, one] },
    { at: NOW, events: Array.from({ length: SITE_EVENTS_MAX + 1 }, (_e, i) => ({ ...one, eventId: id(i) })) },
  ]) assert.equal(parseSiteEventCopies(bad), null, JSON.stringify(bad)?.slice(0, 80));
});

// ── The published files ─────────────────────────────────────────────────────

const fx = JSON.parse(readFileSync(new URL("./fixtures/site-runtime-release-v1.json", import.meta.url), "utf8"));
const urls = { apiUrl: "https://events-api.woco-net.com", gatewayUrl: "https://gateway.etherna.io", wocoAppUrl: "https://woco.eth.limo", contentGatewayUrl: "https://gateway.woco-net.com" };
const OLDER = (fx.template as string).replace("</title>", `</title>\n    ${PAGE_PATHS_MARK}\n    ${EVENT_PATHS_MARK}`);
const TEMPLATE = OLDER.replace(EVENT_PATHS_MARK, `${EVENT_PATHS_MARK}\n    ${EVENT_FILES_MARK}`);
const PALETTE = { bg: "#101010", text: "rgb(240, 240, 240)", muted: "hsl(0 0% 60% / 0.9)", accent: "#ff3366", accentHover: "#f00", border: "#222", cardBg: "#111" };
const page = (slug: string, title: string, ...sections: unknown[]): Page => ({ slug, title, sections }) as Page;
const NAMES = { [LATER]: "later-night", [SOON]: "summer-party", [OVER]: "old-do", [CALLED_OFF]: "called-off" };
const SITE = {
  siteId: "s", ownerAddress: "0x" + "ab".repeat(20), subEnsLabel: "acme-pub",
  theme: { brandName: "Acme Pub", palette: PALETTE, logoSwarmRef: "cd".repeat(32) },
  nav: [{ label: "What's On", pageSlug: "/events" }],
  pages: [page("/", "Home"), page("/events", "Events", { id: "1", type: "eventsGrid", title: "Coming up", mode: "upcoming" }, { id: "2", type: "featuredEvent", eventId: OVER }), page("/about", "About")],
  eventNames: NAMES,
} as unknown as Site;
const build = (over: Partial<Parameters<typeof buildSiteCollection>[0]> = {}) =>
  buildSiteCollection({ site: SITE, urls, template: TEMPLATE, release: fx.release, releaseRootNode: hexToBytes(fx.rootNode), pagePaths: true, eventPaths: true, events: copies(), ...over });
const opener = (c: ReturnType<typeof build>) => {
  const store = new Map(c.objects.map((o) => [o.address, o.data]));
  return async (path: string) => new TextDecoder().decode(store.get(await resolveMantarayPath(c.rootNode, path, async (a) => store.get(a) ?? assert.fail(`no node ${a}`))));
};

test("every event opens at its own address, and says which event it is", async () => {
  const open = opener(build());
  const html = await open("events/summer-party-10000001");
  assert.match(html, /<title>Summer Party \| Acme Pub<\/title>/);
  assert.match(html, /<meta name="description" content="About Summer Party">/);
  assert.match(html, /<link rel="canonical" href="https:\/\/acme-pub\.woco\.eth\.limo\/events\/summer-party-10000001">/);
  assert.match(html, /<meta name="woco-page" content="\/events\/summer-party-10000001">/);
  assert.match(html, new RegExp(`<meta name="woco-event-file" content="${SOON}">`));
  assert.match(html, new RegExp(`<meta property="og:image" content="https://gateway\\.woco-net\\.com/bytes/${"ab".repeat(32)}">`), "the event's picture, from where events' pictures are");
  assert.match(html, new RegExp(`<link rel="icon" href="https://gateway\\.etherna\\.io/bytes/${"cd".repeat(32)}">`), "the site's own icon");
  assert.ok(html.indexOf('<base href="../">') > 0 && html.indexOf('<base href="../">') < html.search(/(?:src|href)="\.\//), "the base comes before every link it is for");
  const ld = JSON.parse(/data-woco-seo="event">([^<]*)</.exec(html)![1]!);
  assert.equal(ld.url, "https://acme-pub.woco.eth.limo/events/summer-party-10000001");
  assert.equal(ld.name, "Summer Party");
  assert.match(html, /<nav><p><a href="\.\/events">What&#39;s On<\/a><\/p><\/nav><main><img/);
  assert.match(html, /<h1>Summer Party<\/h1><p><time datetime="[^"]*">Day 5<\/time><\/p><p>The Cellar<\/p><p>£5\.50 - £12\.00<\/p>/);
  assert.match(html, /html:root\{--bg:#101010;--text:rgb\(240, 240, 240\);--text-secondary:hsl\(0 0% 60% \/ 0\.9\)\}/);
  assert.ok(!html.includes("visibility:hidden"), "it is there to be read at once");

  const published = eventInFile(html, SOON)!;
  assert.deepEqual(published, { title: "Summer Party", imageHash: "ab".repeat(32), ...EVENTS[1]!.head.event }, "the event as data, for the site's script");
  assert.equal(eventInFile(html, LATER), null, "never as another event");
  assert.equal(eventInFile(await open("about"), SOON), null);
  const config = html.indexOf('<script defer src="./site-config.js"></script>');
  assert.ok(config > 0 && config < html.indexOf('type="module"'), "the config runs before the site's script");

  const off = await open("events/called-off-10000004");
  assert.match(off, /This event has been cancelled/);
  assert.match(off, /EventCancelled/);
  assert.match(await open("events/old-do-10000003"), /<h1>Old Do<\/h1>/);
  assert.match(await open("events"), /<title>Events \| Acme Pub<\/title>/, "the page above them is still there");
});

test("the site's lists say their events and lead to them, on that page alone", async () => {
  const open = opener(build());
  const html = await open("events");
  assert.match(html, /<h2>Coming up<\/h2><h3><a href="\.\/events\/summer-party-10000001">Summer Party<\/a><\/h3><p>Day 5 - The Cellar - £5\.50 - £12\.00<\/p><h3><a href="\.\/events\/later-night-10000002">/);
  assert.ok(html.includes("old-do-10000003") && !html.includes("Called Off"), "the featured one is shown, a cancelled one is not");
  assert.ok(!html.includes("application/ld+json"), "an event is marked up on its own page only");
  assert.match(html, /<link rel="preload" as="fetch" crossorigin href="\.\/site-events\.json">/);
  const about = await open("about");
  assert.ok(!about.includes("Summer Party") && !about.includes("site-events.json"));
  const cards = JSON.parse(await open("site-events.json")) as { eventId: string; about?: string }[];
  assert.deepEqual(cards.map((e) => [e.eventId, e.about]), [[LATER, undefined], [SOON, undefined], [OVER, "Bring a coat."]], "only a featured one with its description");
  assert.match(html, /<meta name="description" content="Summer Party: Day 5 - The Cellar - £5\.50 - £12\.00 Later Night: Day 20/);
});

test("no page says an event the site does not show", async () => {
  const c = build({ site: { ...SITE, pages: [page("/", "Home"), page("/events", "Events", { id: "1", type: "eventsGrid", mode: "upcoming", max: 1 })], eventNames: { [SOON]: "summer-party" } } });
  const all = c.objects.map((o) => new TextDecoder().decode(o.data)).join("\n");
  assert.ok(all.includes("Summer Party"));
  for (const title of ["Later Night", "Old Do", "Called Off"]) assert.ok(!all.includes(title), title);
});

test("an older app, and a runtime release from before, get exactly the site they always did", async () => {
  const before = build({ events: undefined, template: OLDER });
  for (const older of [build({ template: OLDER }), build({ eventPaths: false, template: TEMPLATE }), build({ events: undefined })]) await assert.rejects(opener(older)("events/summer-party-10000001"));
  assert.equal(build({ template: OLDER }).root, before.root);
  assert.equal(build({ pagePaths: false }).root, build({ pagePaths: false, events: undefined }).root);
});

test("a photo's description is published only with its photo, once the app sends its events", async () => {
  const photos = page("/about", "About", { type: "image", ref: "", alt: "empty one" }, { type: "image", ref: "ab", alt: "real one" }, { type: "gallery", images: [{ ref: "", alt: "empty two" }, { ref: "ab", alt: "real two" }] },
    { type: "layout", rows: [{ columns: [{ items: [{ kind: "image", ref: "", alt: "empty three" }, { kind: "image", ref: "ab", alt: "real three" }] }] }] });
  const site = { ...SITE, pages: [page("/", "Home"), photos] };
  const now = await opener(build({ site }))("about");
  for (const n of ["one", "two", "three"]) assert.ok(now.includes(`<p>real ${n}</p>`) && !now.includes(`empty ${n}`), n);
  assert.ok((await opener(build({ site, events: undefined }))("about")).includes("empty one"), "the bytes an older app builds");
});

test("hostile text stays text, and hostile colours are not used", async () => {
  const evil = `</script><img src=x onerror=alert(1)>"'$&$\``;
  const events = copies([copy(SOON, evil, 5, { location: evil, description: evil, tagline: evil, when: evil }, { description: evil })]);
  const site = { ...SITE, theme: { ...SITE.theme, brandName: evil, palette: { ...PALETTE, muted: "red}</style><script>alert(1)</script>" } }, eventNames: { [SOON]: "x" } } as Site;
  const c = build({ site, events });
  for (const path of ["events/x-10000001", "events"]) {
    const html = await opener(c)(path);
    assert.ok(!html.includes("<img src=x") && !html.includes("alert(1)</script>"), path);
    assert.ok(html.includes("$&amp;$`"), "used as written, never as a replacement pattern");
  }
  const html = await opener(c)("events/x-10000001");
  assert.ok(!html.includes("--text-secondary:red") && html.includes(".js .page-words{visibility:hidden}"), "words with no safe look wait out of sight");
  assert.equal(html.match(/<script/g)!.length, TEMPLATE.match(/<script/g)!.length + 4, "the class for scripts, the config, the event and its markup: no other");
});

test("events past the size limit have no file, and the site still publishes", async () => {
  const big = Array.from({ length: 150 }, (_e, i) => copy(id(100 + i), `Big ${i}`, i, { description: "&".repeat(14_000) }));
  const site = { ...SITE, eventNames: Object.fromEntries(big.map((e) => [e.eventId, "big"])) };
  const c = build({ site, events: copies(big) });
  const files = c.objects.map((o) => new TextDecoder().decode(o.data)).filter((t) => t.includes('id="woco-event-data"'));
  const size = files.reduce((n, t) => n + new TextEncoder().encode(t).length, 0);
  assert.ok(files.length > 10 && files.length < 150 && size <= SITE_EVENT_FILES_MAX_BYTES, `${files.length} files, ${size} bytes`);
  assert.ok(files.every((t) => new TextEncoder().encode(t).length <= SITE_HTML_MAX_BYTES));
  await opener(c)(`events/big-${id(249).slice(0, 8)}`);
  await assert.rejects(opener(c)(`events/big-${id(100).slice(0, 8)}`), "the oldest go first");
});

test("a site made of lists is refused before the work of writing them out", () => {
  const many = copies(Array.from({ length: SITE_EVENTS_MAX }, (_e, i) => copy(id(i), `"${"'".repeat(150)}${i}`, i + 1, { location: "'".repeat(300) })));
  const lists = (n: number) => ({ ...SITE, pages: [page("/", "Home"), page("/events", "Events", ...Array.from({ length: n }, () => ({ type: "eventsGrid", mode: "all" })))], eventNames: {} });
  const started = process.cpuUsage();
  assert.throws(() => build({ site: lists(101), events: copies() }), /too many lists/);
  assert.throws(() => build({ site: lists(5_000), events: many }), /too many lists/);
  assert.throws(() => build({ site: lists(100), events: many }), /too large/);
  const { user } = process.cpuUsage(started);
  assert.ok(user < 2_000_000, `${Math.round(user / 1000)} ms`);
});

test("the largest list the app can send is built in good time", () => {
  const evil = " -[(".repeat(5_000);
  const many = Array.from({ length: SITE_EVENTS_MAX }, (_e, i) => copy(id(i), evil.slice(0, 200) + i, i, { description: evil.slice(0, 5_000) }).head).map((head, i) => ({ eventId: id(i), head: { ...head, title: `${evil.slice(0, 150)}${i}` } }));
  const started = process.cpuUsage();
  const parsed = parseSiteEventCopies({ at: NOW, events: many })!;
  build({ site: { ...SITE, eventNames: Object.fromEntries(many.map((e) => [e.eventId, "x"])) }, events: parsed });
  const { user } = process.cpuUsage(started);
  assert.ok(user < 6_000_000, `${Math.round(user / 1000)} ms`);
});
