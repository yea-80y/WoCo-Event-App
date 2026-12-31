/**
 * Events a website lists that are sold on other sites. The settings they come from are written by
 * a browser, and the page is built twice, by that browser and by the server that checks it.
 * MUTATION: allow http, keep a name or password in an address, use the device's clock or zone for
 * the words, let one bad entry through, drop an escape, count them when choosing which events get a
 * page, or let one into the site's own events file - each fails here.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import test from "node:test";
import { hexToBytes } from "@noble/hashes/utils.js";
import { buildSiteCollection, SITE_INDEX_DOCUMENT } from "../src/site/collection.js";
import { eventsShown, listCards, type EventCard } from "../src/site/events-grid.js";
import { eachSiteImage } from "../src/site/layout.js";
import { isOutsideStart, OUTSIDE_EVENT_LIMITS, OUTSIDE_EVENTS_MAX, outsideCards, outsideHref, outsideStartsAt, outsideWhen } from "../src/site/outside-events.js";
import { EVENT_FILES_MARK, EVENT_PATHS_MARK, PAGE_PATHS_MARK } from "../src/site/page-paths.js";
import type { OutsideEvent, Page, Site } from "../src/site/types.js";
import { resolveMantarayPath } from "../src/swarm/mantaray.js";

const NOW = Date.parse("2027-01-10T12:00:00.000Z");
const PIC = "ef".repeat(32);
const GIG: OutsideEvent = { title: "Friday Live", starts: "2027-01-29T19:30", at: "2027-01-29T19:30:00.000Z", place: "The Old Mill", href: "https://www.skiddle.com/e/10000001", imageRef: PIC };
const cards = (...outsideEvents: unknown[]) => outsideCards({ outsideEvents: outsideEvents as OutsideEvent[] });

test("one is shown as it was given: its day in words, and whose address it is", () => {
  assert.deepEqual(cards(GIG), [{
    outside: 0, title: "Friday Live", startDate: "2027-01-29T19:30:00.000Z", when: "Fri, 29 Jan 2027 · 19:30", location: "The Old Mill",
    href: "https://www.skiddle.com/e/10000001", host: "skiddle.com",
  }]);
  assert.equal(cards({ ...GIG, starts: "2028-02-29" })[0]!.when, "Tue, 29 Feb 2028");
});

test("a start on its own reads as it will in the list", () => {
  for (const starts of [GIG.starts, "2028-02-29"]) assert.equal(outsideWhen(starts), cards({ ...GIG, starts })[0]!.when);
  for (const none of ["", "2027-02-31", "soon"]) assert.equal(outsideWhen(none), "");
});

test("the words and the order never depend on where the page is built", () => {
  const was = process.env.TZ;
  const seen = new Set<string>();
  try {
    for (const zone of ["UTC", "America/Los_Angeles", "Pacific/Kiritimati", "Europe/London"]) {
      process.env.TZ = zone;
      const at = ["2027-01-29T19:30", "Jan 29 2027 19:30:00.000", "2027-01-29T19:30:00.0000", undefined];
      seen.add(JSON.stringify(cards(GIG, ...at.map((a) => ({ ...GIG, at: a })), { ...GIG, starts: "2027-07-01", at: undefined })));
    }
  } finally {
    if (was === undefined) delete process.env.TZ; else process.env.TZ = was;
  }
  assert.equal(seen.size, 1);
});

test("a day that does not exist, or an address that is not a plain https one, is not shown", () => {
  for (const starts of ["", "2027-02-29", "2027-13-01", "2027-01-32", "2027-01-29T24:00", "2027-01-29T19:60", "2027-01-29T19:30:00", "2027-01-29 19:30", "29/01/2027", 20270129, null, {}]) {
    assert.equal(isOutsideStart(starts), false, String(starts));
    assert.equal(cards({ ...GIG, starts }).length, 0, String(starts));
  }
  for (const href of ["", "skiddle.com/e/1", "http://skiddle.com/e/1", "javascript:alert(1)", "data:text/html,x", "https://skiddle.com@evil.example/", "https://a:b@evil.example/", `https://a.example/${"x".repeat(OUTSIDE_EVENT_LIMITS.href)}`, `https://a.example/${"\u00e9".repeat(200)}`, `${" ".repeat(OUTSIDE_EVENT_LIMITS.href)}https://a.example/`, 5, null, {}]) {
    assert.equal(outsideHref(href), null, String(href).slice(0, 60));
    assert.equal(cards({ ...GIG, href }).length, 0, String(href).slice(0, 60));
  }
  assert.deepEqual(outsideHref(" HTTPS://WWW.Skiddle.com/e/1 "), { href: "https://www.skiddle.com/e/1", host: "skiddle.com" });
  assert.match(outsideHref("https://sk\u0456ddle.com/")!.host, /^xn--/, "a look-alike name is not shown as the real one");
});

test("settings of any shape are read, and one bad entry takes nothing else with it", () => {
  for (const all of [undefined, null, "x", 5, {}, { length: 9 }]) assert.deepEqual(outsideCards({ outsideEvents: all as never }), []);
  const some = cards(null, 5, "x", [], {}, { ...GIG, title: 5 }, { ...GIG, title: "\u200b " }, { ...GIG, place: {}, at: {}, imageRef: 5 }, GIG, GIG);
  assert.deepEqual(some.map((c) => c.outside), [7, 8, 9], "each its own place, though two are the same");
  assert.deepEqual([some[0]!.location, some[0]!.startDate], [undefined, "2027-01-29T23:59:59.000Z"]);
  assert.equal(cards(...Array(OUTSIDE_EVENTS_MAX + 20).fill(GIG)).length, OUTSIDE_EVENTS_MAX);
  assert.equal(cards({ ...GIG, title: "T".repeat(999), place: "P".repeat(999) })[0]!.title.length, OUTSIDE_EVENT_LIMITS.title);
  assert.equal(cards({ ...GIG, title: `${"\u200b".repeat(OUTSIDE_EVENT_LIMITS.title * 4)}late` }).length, 0, "nothing past the limit is even read");
  const began = performance.now();
  cards(...Array(OUTSIDE_EVENTS_MAX).fill({ ...GIG, title: "\u200b".repeat(200_000), place: " ".repeat(200_000) }));
  assert.ok(performance.now() - began < 1000);
});

test("the moment it begins orders it, and cannot move it off its own day", () => {
  const start = (at: unknown) => cards({ ...GIG, at })[0]!.startDate;
  assert.equal(start("2027-01-29T17:30:00.000Z"), "2027-01-29T17:30:00.000Z");
  for (const at of ["2099-01-01T00:00:00.000Z", "1999-01-01T00:00:00.000Z", "soon", "2027-01-29T17:30:00Z", "2027-01-29t17:30:00.000z", "2027-01-32T17:30:00.000Z", undefined, 5]) assert.equal(start(at), "2027-01-29T23:59:59.000Z", String(at));
  assert.equal(outsideStartsAt("2027-01-29T19:30"), new Date(2027, 0, 29, 19, 30).toISOString());
  assert.equal(outsideStartsAt("2027-01-29"), new Date(2027, 0, 29, 23, 59).toISOString(), "a day alone is on until it is over");
  assert.equal(outsideStartsAt("2027-02-30"), null);
});

const own = (n: number, day: string): EventCard => ({ eventId: `e${n}`, title: `Own ${n}`, startDate: `${day}T20:00:00.000Z` });

test("a list holds both kinds by its one rule: soonest first, begun ones gone, no more than its limit", () => {
  const outside = cards(GIG, { ...GIG, title: "Over", starts: "2027-01-02", at: undefined }, { ...GIG, title: "Star", starts: "2027-03-01", at: undefined });
  const mine = [own(1, "2027-02-10"), own(2, "2027-01-20")];
  const on = (grid: Parameters<typeof listCards>[0]) => listCards(grid, mine, outside, NOW).map((c) => c.title);
  assert.deepEqual(on({ mode: "upcoming" }), ["Own 2", "Friday Live", "Own 1", "Star"]);
  assert.deepEqual(on({ mode: "upcoming", max: 2 }), ["Own 2", "Friday Live"]);
  assert.equal(on({ mode: "all" }).at(-1), "Over");
  const site = { pages: [{ slug: "/", title: "", sections: [{ id: "g", type: "eventsGrid", mode: "upcoming", max: 2 }] }], outsideEvents: [GIG, GIG, GIG] } as unknown as Site;
  assert.deepEqual([...eventsShown(site, mine, NOW)].sort(), ["e1", "e2"], "one of ours they push off the list keeps its page: it is back once they are over");
});

test("their pictures are uploaded and served like every other on the site", () => {
  const site = { theme: {}, pages: [], outsideEvents: [{ ...GIG }, null, { ...GIG, imageRef: "held" }] } as unknown as Site;
  const seen: string[] = [];
  eachSiteImage(site, (ref) => { seen.push(ref); return ref === "held" ? "stored" : undefined; });
  assert.deepEqual(seen, [PIC, "held"]);
  assert.equal(site.outsideEvents![2]!.imageRef, "stored");
  assert.doesNotThrow(() => eachSiteImage({ theme: {}, pages: [], outsideEvents: { a: 1 } } as unknown as Site, () => undefined));
});

const fx = JSON.parse(readFileSync(new URL("./fixtures/site-runtime-release-v1.json", import.meta.url), "utf8"));
const TEMPLATE = (fx.template as string).replace("</title>", `</title>\n    ${PAGE_PATHS_MARK}\n    ${EVENT_PATHS_MARK}\n    ${EVENT_FILES_MARK}`);
const page = (slug: string, title: string, ...sections: unknown[]): Page => ({ slug, title, sections }) as Page;
const build = (outsideEvents?: unknown, events: unknown = { at: NOW, events: [] }) => {
  const c = buildSiteCollection({
    site: {
      siteId: "s", ownerAddress: "0x" + "ab".repeat(20), theme: { brandName: "Acme Pub", palette: { bg: "#101010", text: "#eeeeee", muted: "#999999", accent: "#ff3366", accentHover: "#ff0000", border: "#222222", cardBg: "#111111" } },
      nav: [], pages: [page("/", "Home"), page("/events", "Events", { id: "1", type: "eventsGrid", title: "Coming up", mode: "upcoming" })], ...(outsideEvents ? { outsideEvents } : {}),
    } as unknown as Site,
    urls: { apiUrl: "https://a.example", gatewayUrl: "https://g.example", wocoAppUrl: "https://woco.eth.limo", contentGatewayUrl: "https://g.example" },
    template: TEMPLATE, release: fx.release, releaseRootNode: hexToBytes(fx.rootNode), pagePaths: true, eventPaths: true, events: events as never,
  });
  const store = new Map(c.objects.map((o) => [o.address, o.data]));
  return { root: c.root, open: async (path: string) => new TextDecoder().decode(store.get(await resolveMantarayPath(c.rootNode, path, async (a) => store.get(a) ?? assert.fail(a)))) };
};

test("the published page says them and leads to them, for whoever runs no script", async () => {
  const c = build([GIG, { ...GIG, title: `<img src=x onerror=alert(1)>"'`, place: "</main><script>x</script>", href: `https://a.example/?q="><script>` }]);
  const html = await c.open("events");
  assert.match(html, /<h2>Coming up<\/h2><h3><a href="https:\/\/www\.skiddle\.com\/e\/10000001">Friday Live<\/a><\/h3><p>Fri, 29 Jan 2027 · 19:30 - The Old Mill<\/p>/);
  const main = html.slice(html.indexOf("<main>"), html.indexOf("</main>") + 7);
  assert.ok(!main.includes("<img") && !main.includes("<script") && main.includes("&lt;img src=x"), main);
  assert.equal(await c.open("site-events.json"), "[]", "never among the site's own events");
  assert.ok(!(await c.open(SITE_INDEX_DOCUMENT)).includes("<main><h2>Coming up"), "only where the list is");
});

test("a site without them is published exactly as before", () => {
  assert.equal(build([]).root === build().root, false, "an empty list is still a setting");
  assert.equal(build().root, build(undefined).root);
});
