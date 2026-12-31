/**
 * A website link becomes a design with an id of its own, and the list of what is left to do
 * comes from the design as it stands: filling something in takes it off.
 */
import test from "node:test";
import assert from "node:assert/strict";
import type { LayoutSection, Site } from "@woco/shared";
import { SITE_LINK_EXAMPLE } from "@woco/shared/ai/instructions";
import { SITE_LINK_LIMITS, readSiteLink, type PreparedSite } from "@woco/shared/site/site-link";
import { afterAgreeing, isLinkSiteId, leftToDo, linkOriginOf, linkSiteId, linksByOwner, linksToAgree, outsideLinks, siteFromLink } from "../src/lib/creator/builder/prepared-site.js";
import { cleanRows } from "../src/lib/components/site/layout/clean-rows.js";

const read = (query: string): PreparedSite => {
  const r = readSiteLink(query);
  assert.ok("site" in r, JSON.stringify(r));
  return r.site;
};
const design = (query: string): Site => { const p = read(query); return siteFromLink(p, linkSiteId(p), 1); };
const example = SITE_LINK_EXAMPLE.slice(SITE_LINK_EXAMPLE.indexOf("?") + 1);
const texts = (query: string) => leftToDo(design(query), []).map((t) => t.text);

test("the same design has the same id however its link was dressed up, and another design another", () => {
  const id = linkSiteId(read("name=A&page=Home&text=Hello"));
  assert.match(id, /^link-[0-9a-f]{24}$/);
  assert.ok(isLinkSiteId(id));
  assert.ok(!isLinkSiteId("s2-abc") && !isLinkSiteId(crypto.randomUUID()));
  assert.equal(linkSiteId(read("name=A&page=Home&text=Hello&utm_source=chat")), id);
  assert.equal(linkSiteId(read("page=Home&name=A&text=Hello")), id);
  assert.equal(linkSiteId(read("name=A&page=Home&text=Hello&map=Bristol")), id, "what could not be used is not the design");
  assert.notEqual(linkSiteId(read("name=A&page=Home&text=Hello.")), id);
  assert.notEqual(linkSiteId(read("name=A&page=Home&text=Hello&fonts=anton~inter")), id);
});

test("a design from a link belongs to nobody yet and carries only what the link may set", () => {
  const site = design(example);
  assert.equal(site.ownerAddress, "0x0");
  assert.deepEqual(site.contact, {});
  assert.deepEqual(site.socials, {});
  assert.deepEqual(Object.keys(site).sort(), ["contact", "createdAt", "eventsIndexTopic", "nav", "ownerAddress", "pages", "schemaVersion", "siteId", "socials", "templateId", "theme", "updatedAt"]);
  assert.ok(site.eventsIndexTopic.includes(site.siteId));
});

test("editing on the page takes a link's rows as they are, so the first edit changes nothing else", () => {
  const wide = `row=${Array(SITE_LINK_LIMITS.columns).fill(1).join("~")}`;
  for (const query of [example, `name=B&page=/~Home&${wide}&text=one&col=1&photo=wide~two&col=1&button=three~/&block=accent~tall&heading=huge~x&text=y`]) {
    const rows = design(query).pages.flatMap((p) => p.sections).filter((s): s is LayoutSection => s.type === "layout");
    assert.ok(rows.length > 0);
    for (const s of rows) assert.deepEqual(cleanRows(JSON.parse(JSON.stringify(s.rows)), () => true), s.rows);
  }
});

test("events sold on other sites are agreed to like buttons, and get the moment they begin on this device", () => {
  const query = "name=A&page=Home&events=On&listing=Gig~2027-01-29T19:30~The%20Bar~https://www.skiddle.com/e/1&listing=Quiz~2027-02-02~~https://pub.example/";
  const site = design(query);
  assert.deepEqual(site.outsideEvents!.map((e) => e.at), [new Date(2027, 0, 29, 19, 30).toISOString(), new Date(2027, 1, 2, 23, 59).toISOString()]);
  assert.deepEqual(outsideLinks(site), [{ label: "Gig", href: "https://www.skiddle.com/e/1" }, { label: "Quiz", href: "https://pub.example/" }]);
  assert.equal(linksToAgree(site, linkOriginOf(read(query), site)).length, 2);
  assert.deepEqual(texts(query), ["Check the date and address of the 2 events sold on other sites, and add their pictures."]);
  assert.ok(!JSON.stringify(read(query)).includes("\"at\""), "the same link is the same design in every time zone");
});

test("agreeing covers what was shown: an address that was not there to see is still asked about", () => {
  const query = "name=A&page=Home&events=On&button=Book~https://www.skiddle.com/x&listing=Gig~2027-01-29~~https://www.skiddle.com/e/1&listing=Quiz~2027-02-02~~https://other.example/";
  const site = design(query), origin = linkOriginOf(read(query), site), quiz = site.outsideEvents![1]!;
  site.outsideEvents![1] = { ...quiz, starts: "" };
  origin.outside = afterAgreeing(origin, linksToAgree(site, origin));
  assert.deepEqual(linksToAgree(site, origin), []);
  site.outsideEvents![1] = quiz;
  assert.deepEqual(linksToAgree(site, origin).map((l) => l.label), ["Quiz"]);
  assert.deepEqual(afterAgreeing(origin, linksToAgree(site, origin)), []);
});

test("addresses to agree to are told by whose they are, and none is left out", () => {
  const link = (label: string, href: string) => ({ label, href });
  const all = [link("A", "https://www.skiddle.com/e/1"), link("skiddle.com", "https://skiddle.example/"), link("B", "https://www.skiddle.com/e/2"), link("Mail", "mailto:hi@pub.example"), link("Odd", "nonsense")];
  assert.deepEqual(linksByOwner(all).map((g) => [g.owner, g.links.length]), [["www.skiddle.com", 2], ["skiddle.example", 1], ["hi@pub.example", 1], ["nonsense", 1]]);
  assert.deepEqual(linksByOwner(all).flatMap((g) => g.links).sort((a, b) => all.indexOf(a) - all.indexOf(b)), all);
});

test("each thing only the person can do is listed until it is done", () => {
  assert.deepEqual(texts("name=A&page=Home&text=Hello"), []);
  assert.match(texts("page=Home&text=Hello")[0]!, /name/);
  assert.match(texts("name=A&page=Home&photo=The%20bar")[0]!, /^Add your photo\./);
  assert.match(texts("name=A&page=Home&photo=The%20bar&photo=The%20stage")[0]!, /^Add your 2 photos\./);
  assert.match(texts("name=A&page=Home&button=Book%20now")[0]!, /“Book now”/);
  assert.match(texts("name=A&page=Home&contact=Say%20hello")[0]!, /email address/);
  assert.match(texts("name=A&page=Home&events=What%27s%20on")[0]!, /events/);
  assert.match(texts("name=A&page=Home&hours=Mon~9-5")[0]!, /opening hours/);
});

test("the words that are on no page are shown: how search results describe the website", () => {
  const about = leftToDo(design("name=A&about=Best%20in%20town&heading=x"), []);
  assert.deepEqual(about, [{ text: "Check how search results and shared links describe your website:", quote: "Best in town", place: { tab: "brand" } }]);
  assert.deepEqual(leftToDo(design("name=A&heading=x"), []), []);
});

test("filling it in takes it off, and Show me leads to the right section", () => {
  const site = design("name=A&page=/~Home&text=x&page=/visit~Visit&photo=wide~The%20bar&contact=Say%20hello&events=Soon");
  const visit = site.pages[1]!;
  const before = leftToDo(site, []);
  const sectionOf = (type: string) => visit.sections.find((s) => s.type === type)!.id;
  assert.deepEqual(before.map((t) => t.place), [{ section: sectionOf("layout") }, { section: sectionOf("contactForm") }, { tab: "events" }]);
  for (const s of visit.sections) {
    if (s.type === "contactForm") s.emailTo = "hello@example.com";
    if (s.type === "layout") for (const r of s.rows) for (const c of r.columns) for (const i of c.items) if (i.kind === "image") i.ref = "a".repeat(64);
  }
  assert.deepEqual(leftToDo(site, [{} as never]), []);
});

test("every button that leaves the site is named once, and pages of the site are not", () => {
  const query = "name=A&page=/~Home&button=Follow~https://a.example/x&button=Visit~/visit&button=Later&page=/visit~Visit&button=Follow~https://a.example/x&button=Tickets~https://b.example/&button=Tickets~https://b.example/two&button=Mail~mailto:a@b.example";
  const site = design(query);
  assert.deepEqual(leftToDo(site, []).map((t) => t.text), ["Choose where the “Later” button goes."], "the other goes to a page");
  assert.deepEqual(outsideLinks(site), [
    { label: "Follow", href: "https://a.example/x" },
    { label: "Tickets", href: "https://b.example/" },
    { label: "Tickets", href: "https://b.example/two" },
    { label: "Mail", href: "mailto:a@b.example" },
  ]);
  assert.deepEqual(linkOriginOf(read(query), site).outside, ["https://a.example/x", "https://b.example/", "https://b.example/two", "mailto:a@b.example"]);
  site.pages[0]!.sections.push({ id: "h", type: "hero", heading: "x", ctaLabel: "Go", ctaHref: "https://c.example/" });
  assert.equal(outsideLinks(site).at(-1)!.href, "https://c.example/");
});

test("an address is agreed to by whose it is, so writing it another way does not get past", () => {
  const query = "name=A&page=/~Home&button=Follow~https://a.example/x&button=Mail~mailto:a@b.example";
  const site = design(query);
  const origin = linkOriginOf(read(query), site);
  assert.equal(linksToAgree(site, origin).length, 2);
  const set = (label: string, href: string) => {
    for (const s of site.pages[0]!.sections) if (s.type === "layout") for (const r of s.rows) for (const c of r.columns) for (const i of c.items) if (i.kind === "button" && i.label === label) i.href = href;
  };
  set("Follow", "https://a.example/x?cut");
  assert.deepEqual(linksToAgree(site, origin).map((l) => l.label), ["Follow", "Mail"]);
  set("Follow", "https://mine.example/");
  set("Mail", "mailto:me@mine.example");
  assert.deepEqual(linksToAgree(site, origin), [], "an address the person put there is theirs");
  set("Follow", "https://a.example/x");
  assert.equal(linksToAgree(site, origin).length, 1, "undoing that asks again");
  assert.deepEqual(linksToAgree(site, { ...origin, outside: [] }), []);
  assert.deepEqual(linksToAgree(site, null), []);
});

test("what the link could not have is carried along to be shown", () => {
  const p = read("name=A&page=Home&text=x&map=Bristol");
  assert.ok(linkOriginOf(p, siteFromLink(p, "x")).unread.length > 0);
});
