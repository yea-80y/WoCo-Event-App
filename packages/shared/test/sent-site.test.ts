/**
 * A website sent as a link is opened by somebody who does not know who sealed it: what comes out
 * is what the builder makes and nothing else, and nothing of the sender's account comes with it.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { eachSiteImage, newSiteFromTemplate, type Section, type Site } from "../src/index.js";
import { readSentSite, SENT_SITE_LIMITS, SENT_SITE_SECRET_RE, SENT_SITE_ID_RE, isSentPiece } from "../src/site/sent-site.js";

let n = 0;
const site = (templateId: Site["templateId"] = "pub-venue-v1"): Site => newSiteFromTemplate({ siteId: "s", ownerAddress: "0x1", templateId, idGen: () => `id${++n}` });
const sent = (over: Record<string, unknown> = {}) => ({ v: 1, photos: 3, ...site(), ...over });
const onePage = (...sections: unknown[]) => sent({ pages: [{ slug: "/", title: "Home", sections }], nav: [] });
const read = (raw: unknown) => { const r = readSentSite(JSON.parse(JSON.stringify(raw))); assert.ok(r); return r; };
const firstOf = (raw: unknown): Section => read(raw).design.pages[0]!.sections[0]!;
const withoutIds = (v: unknown) => JSON.parse(JSON.stringify(v, (k, x) => (k === "id" ? undefined : x)));

/** Every kind of section and part, each with every field the builder can set. */
const FULL: Section[] = [
  { id: "a", type: "hero", spacing: "compact", heading: "Hi", subheading: "There", ctaLabel: "Go", ctaHref: "#/visit", bgImageRef: "photo:1" as never },
  { id: "b", type: "richText", markdown: "## One\n\n**Two**", spacing: "spacious" },
  { id: "c", type: "gallery", title: "Us", images: [{ ref: "photo:2" as never, alt: "A" }] },
  { id: "d", type: "image", ref: "photo:3" as never, alt: "B", caption: "C", layout: "full" },
  { id: "e", type: "eventsGrid", title: "On", mode: "all", max: 6, sortMode: "manual" },
  { id: "f", type: "openingHours", title: "Open", rows: [{ day: "Mon", hours: "12-23" }] },
  { id: "g", type: "map", title: "Here", lat: 52.2, lng: -0.9, zoom: 15, label: "Us" },
  { id: "h", type: "embed", title: "Film", html: "https://www.youtube.com/watch?v=abcdefghijk" },
  {
    id: "i", type: "layout", spacing: "default", bg: "card", bgImageRef: "photo:1", shade: 40, width: "wide", height: "tall",
    rows: [{
      id: "r", gap: "md", columns: [{
        id: "k", width: 6, align: "center", valign: "middle", bg: "#102030", bgImageRef: "photo:2", pad: "lg", border: true, corners: "rounded",
        items: [
          { id: "1", kind: "heading", text: "Big", size: "huge", font: "anton", weight: "black", colour: "accent", upper: true, outline: true, tight: false, tilt: -3 },
          { id: "2", kind: "text", text: "a\n\nb", size: "lg", font: "inter", colour: "#abcdef", upper: false },
          { id: "3", kind: "image", ref: "photo:3", alt: "D", shape: "circle", corners: "square", tilt: 2 },
          { id: "4", kind: "image", ref: "", alt: "the bar", shape: "wide" },
          { id: "5", kind: "button", label: "Book", href: "tel:+441604000000", look: "outline", shape: "pill", size: "sm", shadow: "hard", font: "syne", colour: "text", upper: true, wide: true, tilt: 1 },
          { id: "6", kind: "line", colour: "border", thick: 3 },
          { id: "7", kind: "ticker", words: ["Live", "Loud"], between: "star", size: "xl", font: "bungee", colour: "bg", accent: "accent", upper: true },
          { id: "8", kind: "space", size: "sm" },
        ],
      }],
    }],
  },
];

test("everything the builder can make arrives as it was", () => {
  const raw = onePage(...FULL);
  const got = read(raw);
  assert.equal(got.partial, false);
  assert.deepEqual(withoutIds(got.design.pages[0]!.sections), withoutIds(FULL));
  assert.deepEqual(got.design.theme, raw.theme);
});

test("every template travels whole", () => {
  for (const id of ["pub-venue-v1", "nightlife-v1", "clean-modern-v1"] as const) {
    const s = site(id);
    const got = read({ v: 1, photos: 0, ...s });
    assert.equal(got.partial, false, id);
    assert.equal(got.design.templateId, id);
    assert.deepEqual(got.design.nav, s.nav);
    assert.deepEqual(got.design.theme, s.theme);
    // The address of a contact form is the one thing of a template that is not kept.
    assert.deepEqual(withoutIds(got.design.pages), withoutIds(s.pages.map((p) => ({ ...p, sections: p.sections.map((x) => (x.type === "contactForm" ? { ...x, emailTo: "" } : x)) }))));
  }
});

test("nothing of the sender's account comes with it", () => {
  const got = read({
    ...onePage(
      { id: "a", type: "contactForm", title: "Write", emailTo: "sender@example.com" },
      { id: "b", type: "featuredEvent", eventId: "3f2b1c9e-1111-4222-8333-444455556666" },
      { id: "c", type: "productGrid", shopId: "shop-1" },
    ),
    siteId: "s2-abc-def", ownerAddress: "0xabc", subEnsLabel: "theirs", eventNames: { e: "w" }, eventsIndexTopic: "woco/site/x/events",
    contact: { email: "sender@example.com", address: "1 Road" }, socials: { instagram: "@sender.pub" },
  });
  const all = JSON.stringify(got);
  for (const gone of ["sender@", "s2-abc", "0xabc", "theirs", "woco/site", "shop-1", "3f2b1c9e", "1 Road", "@sender.pub"]) assert.ok(!all.includes(gone), gone);
  assert.deepEqual(Object.keys(got.design).sort(), ["nav", "pages", "templateId", "theme"]);
  assert.deepEqual(got.design.pages[0]!.sections.map((s) => s.type), ["contactForm", "featuredEvent"]);
  assert.equal(got.partial, true); // the shop was left out, and it says so
});

test("code, unknown fields and unknown kinds never come out", () => {
  const got = read({
    ...onePage(
      { id: "a", type: "hero", heading: "Hi", ctaLabel: "x", ctaHref: "javascript:alert(1)", onclick: "alert(1)", __proto__: { bad: 1 } },
      { id: "b", type: "script", html: "<script>1</script>" },
      { id: "c", type: "constructor" },
      { id: "d", type: "layout", rows: [{ columns: [{ width: 12, items: [
        { kind: "button", label: "Go", href: "data:text/html,x" }, { kind: "html", text: "x" }, { kind: "toString" },
        { kind: "heading", text: "T", size: "lg", colour: "red;} body{display:none", font: "comic" },
      ] }] }] },
    ),
  });
  assert.equal(got.partial, true);
  const sections = got.design.pages[0]!.sections;
  assert.deepEqual(withoutIds(sections), [
    { type: "hero", heading: "Hi", ctaLabel: "x", ctaHref: "" },
    { type: "layout", rows: [{ columns: [{ width: 12, items: [{ kind: "button", label: "Go", href: "" }, { kind: "heading", text: "T", size: "lg" }] }] }] },
  ]);
});

test("a colour is a colour", () => {
  for (const bad of ["url(https://x.example/a)", "#12", "red", "#12345g", "rgb(1,2,3);x", 5, null, "expression(1)", `rgb(${"1".repeat(80)})`]) {
    const s = sent();
    assert.equal(readSentSite({ ...s, theme: { ...s.theme, palette: { ...s.theme.palette, accent: bad } } }), null, String(bad));
  }
  for (const [given, kept] of [["#abc", "#aabbcc"], ["#A1B2C3", "#A1B2C3"], ["rgba(1, 2, 3, .5)", "rgba(1, 2, 3, .5)"]]) {
    const s = sent();
    assert.equal(read({ ...s, theme: { ...s.theme, palette: { ...s.theme.palette, accent: given } } }).design.theme.palette.accent, kept);
  }
});

test("a picture is one of those that came with it", () => {
  const refs = (raw: unknown) => { const out: string[] = []; eachSiteImage(read(raw).design as Site, (r) => { out.push(r); }); return out; };
  assert.deepEqual(refs(onePage(...FULL)), ["photo:1", "photo:2", "photo:3", "photo:1", "photo:2", "photo:3"]);
  for (const ref of ["photo:4", "photo:0", "photo:01", "ab".repeat(32), "held:1", "https://x.example/a.png"]) {
    assert.deepEqual(refs(onePage({ type: "gallery", images: [{ ref, alt: "" }] }, { type: "image", ref, alt: "", layout: "full" }, { type: "hero", heading: "", bgImageRef: ref })), [], ref);
    assert.deepEqual(refs({ ...onePage(), theme: { ...site().theme, logoSwarmRef: ref } }), [], ref);
  }
  // A box whose picture is lost waits for another.
  assert.deepEqual(withoutIds(firstOf(onePage({ type: "image", ref: "photo:9", alt: "the bar", layout: "full" }))), { type: "image", ref: "", alt: "the bar", layout: "full" });
});

test("an address written to be misread is left out, and the page it belongs to stays", () => {
  const to = (href: string) => (firstOf(onePage({ type: "hero", heading: "x", ctaLabel: "Go", ctaHref: href })) as { ctaHref?: string }).ctaHref;
  for (const bad of ["https://woco.eth.limo@evil.example/", "http://a:b@evil.example/x", "HTTPS://a@evil.example"]) assert.ok(!to(bad), bad);
  for (const good of ["https://social.example/@thepub", "https://x.example/?q=a@b.example", "mailto:hi@pub.example", "#/visit"]) assert.equal(to(good), good);
});

test("no two parts share an id, whatever they came with", () => {
  const same = { id: "x", type: "layout", rows: [{ id: "x", columns: [{ id: "x", width: 1, items: [{ id: "x", kind: "line" }, { id: "x", kind: "line" }] }] }] };
  const ids: string[] = [];
  JSON.stringify(read(onePage(same, same)).design, (k, v) => { if (k === "id") ids.push(v); return v; });
  assert.equal(ids.length, 10);
  assert.equal(new Set(ids).size, 10);
});

test("pages: one of each address, a home page, and a menu that only leads to them", () => {
  const p = (slug: unknown) => ({ slug, title: "T", sections: [] });
  const got = read(sent({ pages: [p("/"), p("/a"), p("/a"), p("//evil.example"), p("/b c"), p("no-slash"), p(7)], nav: [{ label: "A", pageSlug: "/a" }, { label: "No", pageSlug: "/gone" }] }));
  assert.deepEqual(got.design.pages.map((x) => x.slug), ["/", "/a"]);
  assert.deepEqual(got.design.nav, [{ label: "A", pageSlug: "/a" }]);
  assert.equal(got.partial, true);
  assert.equal(readSentSite(sent({ pages: [p("/a")] })), null);
  assert.equal(readSentSite(sent({ pages: [] })), null);
});

test("events sold on other sites keep their name, day and https address", () => {
  const e = { title: "Band", starts: "2027-03-05T19:30", at: "2027-03-05T19:30:00.000Z", place: "Town", href: "https://www.skiddle.com/e/1", imageRef: "photo:1" };
  const got = read(sent({ outsideEvents: [e, { ...e, href: "http://x.example/" }, { ...e, starts: "soon" }, { ...e, at: "x" }] }));
  const { at: _, ...noAt } = e;
  assert.deepEqual(got.design.outsideEvents, [e, noAt]);
  assert.equal(got.partial, true);
});

test("what is not a website is refused", () => {
  for (const raw of [null, 1, "x", [], {}, { v: 1 }, { ...sent(), v: 2 }, { ...sent(), photos: -1 }, { ...sent(), photos: 1.5 }, { ...sent(), photos: SENT_SITE_LIMITS.photos + 1 }, { ...sent(), theme: null }, { ...sent(), pages: "x" }]) {
    assert.equal(readSentSite(raw), null, JSON.stringify(raw)?.slice(0, 60));
  }
});

test("hidden characters and endless text are cut, and size never costs much", () => {
  assert.deepEqual(withoutIds(firstOf(onePage({ type: "hero", heading: "a\u202eb" }))), { type: "hero", heading: "ab" });
  const long = "a ".repeat(400_000);
  const started = performance.now();
  const got = read(onePage(...Array.from({ length: 300 }, () => ({ type: "richText", markdown: long.slice(0, 3_000) })), { type: "richText", markdown: long }));
  assert.ok(performance.now() - started < 1_000);
  assert.equal(got.design.pages[0]!.sections.length, 100);
  assert.equal(got.partial, true);
});

test("the secret, the id and the piece numbers have one shape", () => {
  assert.ok(SENT_SITE_SECRET_RE.test("ab".repeat(32)) && !SENT_SITE_SECRET_RE.test("AB".repeat(32)) && !SENT_SITE_SECRET_RE.test("ab".repeat(33)));
  assert.ok(SENT_SITE_ID_RE.test("ab".repeat(16)) && !SENT_SITE_ID_RE.test("../" + "a".repeat(29)));
  assert.deepEqual([0, 1, SENT_SITE_LIMITS.photos, -1, 1.5, SENT_SITE_LIMITS.photos + 1, NaN].map(isSentPiece), [true, true, true, false, false, false, false]);
});
