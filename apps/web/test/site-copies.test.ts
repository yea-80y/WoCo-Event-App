/**
 * One design in the place of another. Getting this wrong takes a live website's events, name or
 * contact address away at the next Publish.
 * MUTATION: let the new design's id, name or events through, keep a live name on a second copy,
 * or add back an event that was taken off - each fails here.
 */
import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { newSiteFromTemplate, siteEventsIndexTopic, type Site, type SiteEventEntry } from "@woco/shared";
import { SENT_SITE_ROUTE } from "@woco/shared/site/sent-site";
import { sentSecretIn, sentSiteKeys } from "@woco/shared/site/sent-site-keys";
import { isLinkSiteId } from "../src/lib/creator/builder/prepared-site.js";
import { asOwnDesign, backOnto, eventsAddedSince, inPlaceOf, sentDesignId, siteFromSent } from "../src/lib/creator/builder/site-copies.js";
import { forgetSent, moveSent, rememberSent, sentLinks } from "../src/lib/creator/builder/sent-links.js";

const items = new Map<string, string>();
let full = false;
Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  value: {
    getItem: (k: string) => items.get(k) ?? null,
    setItem: (k: string, v: string) => { if (full) throw new Error("quota"); items.set(k, v); },
    removeItem: (k: string) => void items.delete(k),
  },
});
beforeEach(() => { items.clear(); full = false; });

let ids = 0;
const make = (siteId: string, brand: string): Site => {
  const site = newSiteFromTemplate({ siteId, ownerAddress: "0xabc", templateId: "pub-venue-v1", idGen: () => `i${++ids}` });
  site.theme.brandName = brand;
  return site;
};
const form = (emailTo: string) => ({ id: "f", type: "contactForm", emailTo }) as never;

test("a sent design becomes a website of nobody's, under the id of its link", () => {
  const secret = "ab".repeat(32), id = sentDesignId(secret), { theme, nav, pages, templateId } = make("x", "A");
  assert.ok(isLinkSiteId(id) && id === sentDesignId(secret) && id !== sentDesignId("ac".repeat(32)));
  assert.ok(!id.includes(sentSiteKeys(secret).id));
  assert.throws(() => sentDesignId("ab"));
  const site = siteFromSent({ theme, nav, pages, templateId }, id, 5);
  assert.deepEqual([site.siteId, site.ownerAddress, site.contact, site.socials, site.eventsIndexTopic, site.createdAt], [id, "0x0", {}, {}, siteEventsIndexTopic(id), 5]);
});

test("a new design takes the place, and the website stays that website", () => {
  const live = make("s2-live", "Old Name");
  Object.assign(live, { contact: { email: "me@example.test" }, subEnsLabel: "mypub", eventNames: { e1: "quiz" }, createdAt: 1 });
  live.theme.logoSwarmRef = "aa".repeat(32) as never;
  live.outsideEvents = [{ title: "Gig", starts: "2027-03-01T20:00", href: "https://tickets.example/1" }];
  live.pages[0]!.sections.push(form("bookings@example.test"));
  const design = make("link-1", "New Name");
  design.ownerAddress = "0x0";
  design.contact = {} as never;
  design.pages[0]!.sections.push(form(""));
  const was = JSON.stringify([live, design]);

  const next = inPlaceOf(live, design, 9);
  assert.equal(JSON.stringify([live, design]), was);
  assert.deepEqual([next.siteId, next.ownerAddress, next.eventsIndexTopic, next.subEnsLabel, next.eventNames, next.contact, next.createdAt, next.updatedAt],
    ["s2-live", "0xabc", live.eventsIndexTopic, "mypub", { e1: "quiz" }, { email: "me@example.test" }, 1, 9]);
  assert.equal(next.theme.brandName, "New Name");
  assert.equal(next.theme.logoSwarmRef, live.theme.logoSwarmRef);
  assert.deepEqual(next.outsideEvents, live.outsideEvents);
  const sections = next.pages.flatMap((p) => p.sections);
  assert.ok(sections.some((s) => s.type === "contactForm" && s.emailTo === "bookings@example.test"));
  assert.equal(next.pages.length, design.pages.length);
});

test("what the new design does say wins, and a website without a name on WoCo gets none", () => {
  const live = make("s2-live", "Old"), design = make("link-1", "New");
  live.theme.logoSwarmRef = "aa".repeat(32) as never;
  design.theme.logoSwarmRef = "held:1" as never;
  design.outsideEvents = [{ title: "New", starts: "2027-03-01T20:00", href: "https://tickets.example/2" }];
  design.subEnsLabel = "stolen";
  design.pages[0]!.sections.push(form("new@example.test"));
  live.pages[0]!.sections.push(form("old@example.test"));
  const next = inPlaceOf(live, design);
  assert.equal(next.theme.logoSwarmRef, "held:1");
  assert.equal(next.outsideEvents![0]!.title, "New");
  assert.equal(next.theme.siteDescription, design.theme.siteDescription);
  assert.ok(!("subEnsLabel" in next) && !("eventNames" in next));
  assert.ok(next.pages.flatMap((p) => p.sections).some((s) => s.type === "contactForm" && s.emailTo === "new@example.test"));
  design.theme.brandName = " ";
  assert.equal(inPlaceOf(live, design).theme.brandName, "Old");
});

test("the website's own events sold elsewhere and its description outlast a new look", () => {
  const live = make("s2-live", "Old"), design = make("link-1", "New");
  const e = (n: string, title = n) => ({ title, starts: "2027-03-01T20:00", href: `https://tickets.example/${n}` });
  live.outsideEvents = [e("1"), e("2")];
  design.outsideEvents = [e("2", "the sender's words for it"), e("3")];
  live.theme.siteDescription = "A pub by the river";
  design.theme.siteDescription = " ";
  const next = inPlaceOf(live, design);
  assert.deepEqual(next.outsideEvents, [e("1"), e("2"), e("3")]);
  assert.equal(next.theme.siteDescription, "A pub by the river");
  live.outsideEvents = Array.from({ length: 100 }, (_, i) => e(`x${i}`));
  assert.deepEqual(inPlaceOf(live, design).outsideEvents, live.outsideEvents, "no more than a website holds, and its own first");
});

test("a copy kept apart cannot take the name of the website it came from", () => {
  const live = make("s2-live", "Mine");
  Object.assign(live, { subEnsLabel: "mypub", eventNames: { e1: "quiz" } });
  const own = asOwnDesign(live, "new-id");
  assert.deepEqual([own.siteId, own.ownerAddress, own.eventsIndexTopic], ["new-id", "0x0", siteEventsIndexTopic("new-id")]);
  assert.ok(!("subEnsLabel" in own) && !("eventNames" in own));
  assert.equal(live.subEnsLabel, "mypub");
});

test("changes kept apart go back on their website whole, and nothing it has since is lost", () => {
  const live = make("s2-live", "Mine");
  Object.assign(live, { subEnsLabel: "mypub", eventNames: { e1: "quiz" }, contact: { email: "old@example.test" } });
  const changed = JSON.parse(JSON.stringify(live)) as Site;
  changed.theme.brandName = "Mine and Grill";
  changed.contact = { email: "new@example.test" } as Site["contact"];
  changed.outsideEvents = [];
  const apart = asOwnDesign(changed, "new-id");
  Object.assign(live, { subEnsLabel: "newname", eventNames: { e1: "quiz", e2: "band" } });
  const back = backOnto(live, apart, 9);
  assert.deepEqual(back, { ...changed, subEnsLabel: "newname", eventNames: { e1: "quiz", e2: "band" }, updatedAt: 9 });
  delete live.subEnsLabel;
  assert.ok(!("subEnsLabel" in backOnto(live, { ...apart, subEnsLabel: "stolen" })), "and never under a name the website does not have");
});

test("events added to the website since come back, and ones taken off here stay off", () => {
  // The times say nothing: another device put "new" on, and its clock is slow.
  const e = (eventId: string, addedAt: number): SiteEventEntry => ({ eventId, addedAt });
  const mine = [e("a", 10)], online = [e("a", 10), e("taken-off", 200), e("new", 20)];
  assert.deepEqual(eventsAddedSince(mine, online, ["a", "taken-off"]), [e("new", 20)]);
  assert.deepEqual(eventsAddedSince([...mine, e("new", 20)], online, ["a", "taken-off"]), []);
  assert.deepEqual(eventsAddedSince(mine, online, []), online.slice(1), "a draft that never looked takes nothing off");
});

test("the links made here are remembered per account and website while they work", () => {
  const link = (c: string) => ({ link: `https://woco.eth.limo/#${SENT_SITE_ROUTE}/${c.repeat(64)}`, id: c, until: 1_000, at: 1 });
  const now = Date.now();
  assert.ok(rememberSent("0xA", "s1", { ...link("a"), until: now + 9_000 }) && rememberSent("0xa", "s1", { ...link("b"), until: now + 5_000 }));
  assert.deepEqual(sentLinks("0xa", "s1").map((l) => l.id), ["b", "a"]);
  assert.deepEqual(sentLinks("0xa", "s1", now + 6_000).map((l) => l.id), ["a"]);
  assert.deepEqual([sentLinks("0xb", "s1"), sentLinks("0xa", "s2")], [[], []]);
  // Published, it has another id, and its links can still be turned off.
  moveSent("0xA", "s1", "s9");
  assert.deepEqual([sentLinks("0xa", "s1"), sentLinks("0xa", "s9").map((l) => l.id)], [[], ["b", "a"]]);
  moveSent("0xA", "s9", "s1");
  forgetSent("0xa", "s1", "b");
  assert.deepEqual(sentLinks("0xa", "s1").map((l) => l.id), ["a"]);
  full = true;
  assert.equal(rememberSent("0xa", "s1", { ...link("c"), until: now + 9_000 }), false);
  items.set("woco:sent-links:0xa:s1", "{");
  assert.deepEqual(sentLinks("0xa", "s1"), []);
});

test("a link is found in a message, and a cut one is not", () => {
  const secret = "0f".repeat(32);
  assert.equal(sentSecretIn(`see https://woco.eth.limo/#${SENT_SITE_ROUTE}/${secret}. Bye`), secret);
  for (const no of ["", secret, `https://woco.eth.limo/#${SENT_SITE_ROUTE}/${secret.slice(2)}`, `https://woco.eth.limo/#/creator/sites/new?x=${secret}`]) assert.equal(sentSecretIn(no), null);
});
