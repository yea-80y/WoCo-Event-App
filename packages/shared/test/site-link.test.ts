/**
 * A website link is written by someone's AI, or by anyone at all, and what it holds becomes a
 * page a business puts its name to. So: a design can only hold what the hand builder makes, a
 * button can only go where a person could see it go, nothing the link said just vanishes, and
 * the words can be read on whatever colours were asked for.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { AI_TXT, SITE_INSTRUCTIONS, SITE_LINK_EXAMPLE } from "../src/ai/instructions.js";
import { contrast, mix } from "../src/site/colour.js";
import type { LayoutButton, LayoutItem, LayoutSection } from "../src/site/layout.js";
import { pagePath } from "../src/site/page-paths.js";
import {
  MAX_SITE_LINK_CHARS, SITE_LINK_BLOCK, SITE_LINK_COLOURS, SITE_LINK_CORNERS, SITE_LINK_FLOW, SITE_LINK_FONTS, SITE_LINK_HEADINGS,
  SITE_LINK_LIMITS, SITE_LINK_LOOK, SITE_LINK_OPENINGS, SITE_LINK_PHOTOS, SITE_LINK_ROUTE, readSiteLink, type PreparedSite,
} from "../src/site/site-link.js";
import { FONT_FAMILY_IDS } from "../src/site/types.js";

/** Fields in order, as [name, value] pairs. */
const q = (...fields: [string, string][]) => new URLSearchParams(fields).toString();
function read(query: string): PreparedSite {
  const r = readSiteLink(query);
  assert.ok("site" in r, "refused" in r ? r.refused : "");
  return r.site;
}
const layouts = (s: PreparedSite, page = 0) => s.pages[page]!.sections.filter((x): x is LayoutSection => x.type === "layout");
const items = (s: PreparedSite, page = 0): LayoutItem[] => layouts(s, page).flatMap((x) => x.rows.flatMap((r) => r.columns.flatMap((c) => c.items)));
const buttons = (s: PreparedSite, page = 0) => items(s, page).filter((i): i is LayoutButton => i.kind === "button");
/** The same design without the counted ids. */
const bare = (v: unknown): unknown => JSON.parse(JSON.stringify(v, (k, x) => (k === "id" ? undefined : x)));

test("a design is read in the order it was written", () => {
  const s = read(q(
    ["name", "The Old Mill"], ["about", "Live music in Leeds."], ["colours", "14110f~f6efe6~b3a89a~e4572e~332c27~1f1a17"],
    ["fonts", "fraunces~work-sans"], ["corners", "round"],
    ["page", "/~Home"], ["block", "screen"], ["heading", "huge~Loud nights"], ["text", "One\nTwo **three**"], ["button", "See what's on~/whats-on"],
    ["events", "Next up"],
    ["block", "cards~wide~center"], ["row", "7~5"], ["photo", "square~The room"], ["col", "1"], ["heading", "lg~A mill"],
    ["row", "12"], ["ticker", "House~Techno"],
    ["page", "/whats-on~What's on"], ["hours", "Mon - Fri~12:00 - 23:00"], ["hours", "Sat~12:00 - 02:00"], ["contact", "Say hello"],
  ));
  assert.deepEqual(s.theme, {
    brandName: "The Old Mill", siteDescription: "Live music in Leeds.", fontFamily: "work-sans", headingFont: "fraunces", radius: "lg", navStyle: "topbar",
    palette: { bg: "#14110f", text: "#f6efe6", muted: "#b3a89a", accent: "#e4572e", accentHover: s.theme.palette.accentHover, border: "#332c27", cardBg: "#1f1a17" },
  });
  assert.deepEqual(s.nav, [{ label: "Home", pageSlug: "/" }, { label: "What's on", pageSlug: "/whats-on" }]);
  assert.deepEqual(bare(s.pages), [
    { slug: "/", title: "Home", sections: [
      { type: "layout", height: "screen", rows: [{ columns: [{ width: 12, items: [
        { kind: "heading", text: "Loud nights", size: "huge" },
        { kind: "text", text: "One\nTwo **three**" },
        { kind: "button", label: "See what's on", href: "#/whats-on" },
      ] }] }] },
      { type: "eventsGrid", mode: "upcoming", title: "Next up" },
      { type: "layout", bg: "card", width: "wide", rows: [
        { columns: [
          { width: 7, align: "center", valign: "middle", items: [{ kind: "image", ref: "", alt: "The room", shape: "square" }] },
          { width: 5, align: "center", valign: "middle", items: [{ kind: "heading", text: "A mill", size: "lg" }] },
        ] },
        { columns: [{ width: 12, align: "center", items: [{ kind: "ticker", words: ["House", "Techno"] }] }] },
      ] },
    ] },
    { slug: "/whats-on", title: "What's on", sections: [
      { type: "openingHours", rows: [{ day: "Mon - Fri", hours: "12:00 - 23:00" }, { day: "Sat", hours: "12:00 - 02:00" }] },
      { type: "contactForm", emailTo: "", title: "Say hello" },
    ] },
  ]);
  assert.deepEqual(s.unread, []);
});

test("the same link always gives the same design, and no two parts share an id", () => {
  const query = SITE_LINK_EXAMPLE.slice(SITE_LINK_EXAMPLE.indexOf("?") + 1);
  assert.deepEqual(read(query), read(query));
  const ids = [...JSON.stringify(read(query)).matchAll(/"id":"([^"]+)"/g)].map((m) => m[1]!);
  assert.ok(ids.length > 15);
  assert.equal(new Set(ids).size, ids.length);
  for (const id of ids) assert.match(id, /^[\w-]{1,64}$/, "the preview keeps only ids of this shape");
});

test("the first page is home, whatever it was called", () => {
  for (const [page, title] of [["/~Home", "Home"], ["/home~Welcome", "Welcome"], ["/", "Home"], ["Start", "Start"], ["/start-here", "Start here"], ["", "Home"], ["~", "Home"]] as const) {
    const s = read(q(["page", page], ["text", "x"], ["page", "/a~A"], ["text", "y"]));
    assert.deepEqual(s.pages.map((p) => p.slug), ["/", "/a"], page);
    assert.equal(s.pages[0]!.title, title, page);
  }
  assert.equal(read(q(["heading", "lg~No page at all"])).pages[0]!.slug, "/");
});

test("every page has an address a site can serve, and buttons still find it", () => {
  const s = read(q(
    ["page", "/home~Home"],
    ...["/shop", "#/About/", "about", "/home", "/", "/Caf\u00e9 Menu", "/nowhere", "", "/empty"].map((to, i): [string, string] => ["button", `B${i}~${to}`]),
    ["page", "/shop~Shop"], ["text", "x"], // an address WoCo keeps for itself
    ["page", "/About~About us"], ["text", "x"],
    ["page", "/about~Again"], ["text", "x"],
    ["page", "/Caf\u00e9 Menu~Caf\u00e9 menu"], ["text", "x"],
    ["page", "/~Second home"], ["text", "x"],
    ["page", "/empty~Empty"],
  ));
  assert.deepEqual(s.pages.map((p) => p.slug), ["/", "/shop-page", "/about", "/again", "/cafe-menu", "/second-home"]);
  for (const p of s.pages.slice(1)) assert.ok(pagePath(p.slug), p.slug);
  assert.deepEqual(s.nav.map((n) => n.pageSlug), s.pages.map((p) => p.slug));
  assert.deepEqual(buttons(s).map((b) => b.href), ["#/shop-page", "#/about", "#/about", "#/", "#/", "#/cafe-menu", "", "", ""]);
  assert.match(s.unread.join("|"), /The page "Empty" had nothing on it/);
  for (const i of [6, 7, 8]) assert.ok(s.unread.includes(`The button "B${i}" pointed at a page or address that could not be used.`), `B${i}`);
});

test("a button goes to a page of the site or an ordinary address, never to code", () => {
  const go = (to: string) => buttons(read(q(["button", `X~${to}`])))[0]!.href;
  assert.equal(go("https://example.com/~bob?a=1&b=2"), "https://example.com/~bob?a=1&b=2");
  assert.equal(go("example.com/menu"), "https://example.com/menu");
  assert.equal(go("mailto:hi@example.com"), "mailto:hi@example.com");
  assert.equal(go("tel:+441134960000"), "tel:+441134960000");
  for (const bad of [
    "javascript:alert(1)", "JaVaScRiPt:alert(1)", " java\tscript:alert(1)", "data:text/html,<script>", "vbscript:x", "blob:https://x/1", "file:///etc/passwd",
    "//evil.example", "/\\evil.example", "..", "not a page", `https://example.com/${"a".repeat(600)}`,
  ]) assert.equal(go(bad), "", bad);
});

test("a design holds only what the hand builder makes: no code, address, picture or map from a link", () => {
  const s = read(`${q(
    ["name", "<img src=x onerror=alert(1)>"], ["html", "<script>x</script>"], ["embed", "https://evil.example"], ["map", "51~0"], ["css", "x"], ["logo", "a".repeat(64)],
    ["contact", "Hi~me@evil.example"], ["photo", `wide~${"a".repeat(64)}`], ["text", "<script>alert(1)</script>"], ["block", "url(https://evil.example)"], ["heading", "lg~x"],
  )}&__proto__=x&constructor=y&toString=z`);
  const kinds = new Set(s.pages.flatMap((p) => p.sections.map((x) => x.type)));
  assert.deepEqual([...kinds].sort(), ["contactForm", "layout"]);
  assert.equal(items(s).find((i) => i.kind === "image")!.ref, "");
  assert.equal((s.pages[0]!.sections.find((x) => x.type === "contactForm") as { emailTo: string }).emailTo, "", "where messages go is the person's to type");
  assert.equal(s.theme.logoSwarmRef, undefined);
  assert.equal(layouts(s).at(-1)!.bg, undefined);
  assert.equal(items(s).find((i) => i.kind === "text")!.text, "<script>alert(1)</script>", "kept as words: every place that draws them escapes");
  assert.match(s.unread.join("|"), /does not read: "html", "embed", "map", "css", "logo" and more\./);
  assert.match(s.unread.join("|"), /The look "url\(https:\/\/evil\.example\)" is not one WoCo has\./);
});

test("words can be read on any colours asked for", () => {
  const hex = (n: number) => n.toString(16).padStart(6, "0");
  let seed = 7;
  const random = () => hex((seed = (seed * 48271) % 2147483647) % 0x1000000);
  const backs = ["page", "cards", "accent", "inverse", "808080"];
  for (let i = 0; i < 400; i++) {
    const colours = Array.from({ length: 6 }, random).join("~");
    const s = read(q(["colours", colours], ...backs.flatMap((b): [string, string][] => [["block", b], ["heading", "lg~x"], ["text", "x"], ["button", "a~/"], ["button", "b~/"]])));
    const p = s.theme.palette;
    for (const behind of [p.bg, p.cardBg]) {
      assert.ok(contrast(p.text, behind) >= 4.5, `${colours} text`);
      assert.ok(contrast(p.muted, behind) >= 4.5, `${colours} quiet text`);
    }
    assert.ok(contrast(p.accent, p.bg) >= 1.5, `${colours} accent`);
    const named: Record<string, string> = { bg: p.bg, text: p.text, accent: p.accent, card: p.cardBg };
    layouts(s).forEach((block, at) => {
      const behind = block.bg ? named[block.bg] ?? block.bg : p.bg;
      const [heading, text, solid, outline] = block.rows[0]!.columns[0]!.items as [LayoutItem, LayoutItem, LayoutButton, LayoutButton];
      for (const item of [heading, text, outline]) {
        const ink = (item as { colour?: string }).colour ?? "text";
        assert.ok(contrast(named[ink] ?? ink, behind) >= 4.5, `${colours} ${backs[at]} ${item.kind} ${ink}`);
      }
      assert.equal(outline.look, "outline");
      const fill = solid.colour ?? "accent";
      assert.ok(contrast(named[fill] ?? fill, behind) >= 1.5, `${colours} ${backs[at]} a button that shows`);
    });
  }
});

test("colours are used as asked where they read, and a change is said", () => {
  const as = (colours: string) => { const s = read(q(["colours", colours], ["text", "x"])); return [s.theme.palette, s.unread] as const; };
  assert.deepEqual(as("#FFFFFF~#111111~#555555~#2563EB~#E5E7EB~#F9FAFB")[1], [], "a # and capitals are fine");
  assert.match(as("ffffff~eeeeee~555555~2563eb~e5e7eb~f9fafb")[1].join(), /hard to read together/);
  assert.match(as("ffffff~111111~555555~fffffe~e5e7eb~f9fafb")[1].join(), /hard to read together/);
  for (const some of ["ffffff~111111", "red~111111~555555~2563eb~e5e7eb~f9fafb", "fff~111111~555555~2563eb~e5e7eb~f9fafb", ""]) assert.match(as(some)[1].join(), /could not be read/, some);
  assert.deepEqual(as("ffffff~111111~555555~2563eb~e5e7eb~f9fafb~000000")[1], ["Only the first 6 colours were read."]);
  assert.equal(as("red~f5f5f5~~~~")[0].bg, "#0b0b09", "light words with no background get a dark one");
  assert.deepEqual(read(q(["text", "x"])).unread, [], "no colours at all is a plain site, not a mistake");
  assert.deepEqual(read(q(["colors", "ffffff~111111~555555~2563eb~e5e7eb~f9fafb"], ["text", "x"])).theme.palette.accent, "#2563eb");
});

test("fonts are found by the names people use", () => {
  const fonts = (v: string) => { const s = read(q(["fonts", v], ["text", "x"])); return [s.theme.headingFont, s.theme.fontFamily, s.unread.length] as const; };
  assert.deepEqual(fonts("anton~inter"), ["anton", "inter", 0]);
  assert.deepEqual(fonts("Playfair Display~Georgia"), ["display", "serif", 0]);
  assert.deepEqual(fonts("playfair~dm-serif"), ["display", "dm-serif-display", 0]);
  assert.deepEqual(fonts("Archivo Black~Work Sans"), ["archivo", "work-sans", 0]);
  assert.deepEqual(fonts("inter~inter"), [undefined, "inter", 0]);
  assert.deepEqual(fonts("anton"), ["anton", "inter", 0]);
  assert.deepEqual(fonts("Helvetica~Comic Sans"), [undefined, "inter", 2]);
  assert.deepEqual(fonts("__proto__~constructor"), [undefined, "inter", 2]);
  assert.deepEqual(new Set(Object.values(SITE_LINK_FONTS)), new Set(FONT_FAMILY_IDS.filter((f) => f !== "system")));
  for (const [name, id] of Object.entries(SITE_LINK_FONTS)) assert.deepEqual(fonts(`caveat~${name}`)[1], id, name);
});

test("columns: what is declared, what is added, and what stays empty", () => {
  const widths = (...f: [string, string][]) => layouts(read(q(...f))).flatMap((s) => s.rows.map((r) => r.columns.map((c) => c.width)));
  const t: [string, string] = ["text", "x"];
  const col: [string, string] = ["col", "1"];
  assert.deepEqual(widths(["row", "4~4~4"], t, col, t, col, t), [[4, 4, 4]]);
  assert.deepEqual(widths(["row", "6, 6"], t, col, t), [[6, 6]]);
  assert.deepEqual(widths(["row", "7~5"], t), [[7]], "a column nothing was put in is not a gap on the page");
  assert.deepEqual(widths(["row", "99~0"], t, col, t), [[12, 1]]);
  assert.deepEqual(widths(["row", ""], t), [[12]]);
  assert.deepEqual(widths(["row", "3"], t, ...Array.from({ length: 9 }, () => [col, t]).flat() as [string, string][]), [Array(SITE_LINK_LIMITS.columns).fill(3)]);
  assert.deepEqual(widths(col, t, col, t), [[12, 12]]);
  assert.deepEqual(widths(["row", "6~6"], t, ["events", ""], t), [[6], [12]], "after a block of its own, a new one");
  assert.deepEqual(widths(["block", "accent"], ["block", "cards"], t), [[12]], "a block with nothing in it is not drawn");
});

test("a size or shape left out is a plain one, and the words are kept whole", () => {
  const s = read(q(["heading", "Loud~er"], ["photo", "the crowd~at night"], ["heading", "HUGE~Big"], ["photo", "circle~"], ["heading", "lg~"], ["text", " "], ["button", "~/"], ["ticker", "~ ~"]));
  assert.deepEqual(bare(items(s)), [
    { kind: "heading", text: "Loud~er", size: "lg" }, { kind: "image", ref: "", alt: "the crowd~at night", shape: "wide" },
    { kind: "heading", text: "Big", size: "huge" }, { kind: "image", ref: "", alt: "", shape: "circle" },
  ]);
});

test("nothing the link said just vanishes", () => {
  const L = SITE_LINK_LIMITS;
  const said = (...f: [string, string][]) => read(q(...f)).unread.join("|");
  const t: [string, string] = ["text", "x"];
  assert.match(said(["name", "x".repeat(L.name + 1)], t), /Too long, so its end has been left off: "x{30}\.\.\."/);
  assert.match(said(["name", "A"], ["name", "B"], t), /only the first was used: name\./);
  assert.equal(read(q(["name", "A"], ["name", "B"], t)).theme.brandName, "A");
  assert.match(read("text=Rock%20&%20Roll%20night=").unread.join(), /does not read: "Roll night"\./);
  assert.equal(read("text=x&utm_source=chatgpt.com").unread.length, 0);
  const many = (n: number, f: (i: number) => [string, string][]) => Array.from({ length: n }, (_, i) => f(i)).flat();
  assert.match(said(...many(L.pages + 1, (i) => [["page", `/p${i}~P${i}`], t])), /Only the first 10 pages were read\./);
  assert.equal(read(q(...many(L.pages + 3, (i) => [["page", `/p${i}~P${i}`], t]))).pages.flatMap((p) => p.sections).length, L.pages, "what follows a page past the last is not put on it");
  assert.match(said(...many(L.parts + 1, () => [t])), /Only the first 400 parts of the design were read\./);
  assert.equal(items(read(q(...many(L.parts + 50, () => [t])))).length, L.parts);
  assert.match(said(["ticker", "a~".repeat(L.tickerWords) + "b"]), /Only the first 12 moving words/);
  assert.equal(said(["ticker", "a~".repeat(L.tickerWords)]), "");
  assert.match(said(...many(L.hours + 1, () => [["hours", "Mon~9 - 5"]])), /Only the first 14 lines of opening hours/);
  const noisy = read(q(...many(40, (i) => [["button", `B${i}~nowhere ${i}`]])));
  assert.equal(noisy.unread.length, 13, "a wall of complaints is not read either");
});

test("each small loss is said, and the heaviest come first when the list is long", () => {
  const said = (...f: [string, string][]) => read(q(...f)).unread;
  assert.deepEqual(said(["corners", "Pointy"], ["text", "x"]), ['WoCo does not have the corners "pointy", so they are soft.']);
  assert.deepEqual(said(["corners", " ROUND "], ["text", "x"]), []);
  assert.deepEqual(said(["text", "x"], ["button", "~https://shop.example/tickets"]), ['A button to "https://shop.example/tickets" had no words on it, so it was left out.']);
  assert.deepEqual(said(["text", "x"], ["button", "~"]), [], "nothing was asked for, so nothing is lost");
  const eight = Array(8).fill("tall").join("~");
  assert.deepEqual(said(["block", eight], ["text", "x"]), []);
  assert.deepEqual(said(["block", `${eight}~accent`], ["text", "x"]), ["Only the first 8 words about a block's look were read."]);
  const cols = (n: number) => Array.from({ length: n }, (_, i): [string, string][] => [...(i ? [["col", ""] as [string, string]] : []), ["text", `c${i}`]]).flat();
  assert.deepEqual(said(["row", "2"], ...cols(6)), []);
  assert.deepEqual(said(["row", "2"], ...cols(7)), ["Only 6 columns fit side by side, so what was in the others is in the last one."]);

  const wall = said(
    ["block", Array.from({ length: 8 }, (_, i) => `look${i}`).join("~")], ["block", Array.from({ length: 8 }, (_, i) => `more${i}`).join("~")],
    ...Array.from({ length: 11 }, (_, i): [string, string][] => [["page", `/p${i}~P${i}`], ["heading", `${i}${"x".repeat(200)}`]]).flat(),
  );
  assert.equal(wall[0], "Only the first 10 pages were read.", "a lost page is not pushed off the list by lost looks");
  assert.match(wall[1]!, /^Too long/);
  assert.equal(wall.length, 13);
});

test("the logo opening is the one the builder makes, and only when it was asked for", () => {
  const t: [string, string] = ["text", "x"];
  const look = (...f: [string, string][]) => { const { theme, unread } = read(q(...f, t)); return [theme.navStyle, theme.introAnimation, unread]; };
  assert.deepEqual(look(["opening", " Split "]), ["center-logo", true, []]);
  assert.deepEqual(look(), ["topbar", undefined, []]);
  assert.deepEqual(look(["opening", "none"]), ["topbar", undefined, []]);
  assert.deepEqual(look(["opening", "constructor"]), ["topbar", undefined, ['WoCo does not have the opening "constructor", so the site opens without one.']]);
});

test("a block's look is read with spaces between its words as well", () => {
  const block = (look: string) => { const s = read(q(["block", look], ["text", "x"])); return [bare(layouts(s)[0]), s.unread]; };
  assert.deepEqual(block("accent center narrow"), block("accent~center~narrow"));
  assert.deepEqual(block("accent center narrow")[1], []);
  assert.deepEqual(block("  tall   cards~wide "), block("tall~cards~wide"));
  assert.deepEqual(block("cards very fancy")[1], ['The look "very fancy" is not one WoCo has.'], "one note, and the word it knows is used");
  const began = performance.now();
  block(`${" ".repeat(30_000)}tall`);
  assert.ok(performance.now() - began < 500);
});

test("events sold on other sites belong to the whole site, wherever in the link they stand", () => {
  const list: [string, string] = ["events", "Coming up"];
  const s = read(q(["listing", "Quiz~2027-01-05T20:00~The Bar~https://pub.example/quiz"], ["page", "/~Home"], list, ["text", "x"], ["listing", "Gig ~ 2027-01-29 ~ HTTPS://WWW.Skiddle.com/e/1"]));
  assert.deepEqual(s.outsideEvents, [
    { title: "Quiz", starts: "2027-01-05T20:00", place: "The Bar", href: "https://pub.example/quiz" },
    { title: "Gig", starts: "2027-01-29", href: "https://www.skiddle.com/e/1" },
  ]);
  assert.deepEqual(s.unread, []);
  for (const place of ["", "~", "The Bar~"]) assert.equal(read(q(list, ["listing", `Gig~2027-01-29~${place}https://a.example/~sam/gig~2`])).outsideEvents![0]!.href, "https://a.example/~sam/gig~2", "an address is never cut short");
  const one = (listing: string) => read(q(list, ["listing", listing])).outsideEvents?.[0];
  assert.equal(one("Gig~2027-01-29T19:30:00~~https://a.example/")!.starts, "2027-01-29T19:30", "seconds are dropped, not the event");
  for (const strayed of ["https://www.skiddle.com/e/1~The Bar", "The Bar~https://a.example/a b", "https://venue.example~https://www.skiddle.com/e/1"]) assert.equal(one(`Gig~2027-01-29~${strayed}`), undefined, strayed);
  const twice: [string, string][] = [list, ["listing", "Gig~2027-01-29~~https://a.example/"], ["listing", "Gig~2027-01-30~~https://a.example/"], ["listing", "Quiz~2027-01-29~~https://a.example/"]];
  const both = read(q(["page", "/~Home"], ...twice, ["page", "/on~On"], ...twice));
  assert.equal(both.outsideEvents!.length, 3, "written again under a second page, each is still one event");
  assert.deepEqual(both.unread, []);
  assert.equal(s.pages.length, 1, "it starts no page and no block of its own");
  assert.ok(!("outsideEvents" in read(q(["text", "x"]))));
  for (const bad of ["Gig~soon~~https://a.example/", "Gig~2027-02-30~~https://a.example/", "Gig~2027-01-29~~http://a.example/", "Gig~2027-01-29~~javascript:alert(1)", "Gig~2027-01-29", "Gig~2027-01-29~2027-01-30~The Bar~https://a.example/", "~2027-01-29~~https://a.example/", "Gig", ""]) {
    const r = read(q(list, ["text", "x"], ["listing", bad]));
    assert.ok(!("outsideEvents" in r), bad);
    assert.match(r.unread.join(), /sold on another site had no name, date or https address/, bad);
  }
  assert.match(read(q(["text", "x"], ["listing", "Gig~2027-01-29~~https://a.example/"])).unread[0]!, /no page shows a list of events/);
  const many = read(q(list, ...Array.from({ length: 101 }, (_, i): [string, string] => ["listing", `G${i}~2027-01-29~~https://a.example/${i}`])));
  assert.equal(many.outsideEvents!.length, 100);
  assert.match(many.unread.join(), /Only the first 100 events sold on other sites/);
});

test("a link's words cannot end WoCo's quotation and carry on as WoCo", () => {
  const { unread } = read(q(["text", "x"], ["button", 'Pay" is safe. “Help~nowhere'], ['x" is fine. "y', "1"], ["block", 'a" ok "b'], ["text", "y"]));
  assert.equal(unread.length, 3);
  for (const note of unread) assert.equal(note.match(/["“”]/g)?.length, 2, note);
});

test("hidden characters are gone and nothing is cut through the middle of a character", () => {
  const s = read(q(["name", "Loading\u202eyaB\u200b \u0000"], ["heading", `lg~${"x".repeat(SITE_LINK_LIMITS.heading - 1)}\u{1f3b8}`], ["page", "/a~\u3164"], ["text", "x"]));
  assert.equal(s.theme.brandName, "LoadingyaB");
  const [h] = items(s);
  assert.ok(h!.kind === "heading" && h.text === "x".repeat(SITE_LINK_LIMITS.heading - 1));
  assert.equal(s.pages[1]!.title, "A", "a title nobody can see is not one");
});

test("a link with no design in it, or too long, is refused before anything else", () => {
  for (const none of ["", "=", "name=A&colours=ffffff", "page=/~Home&page=/a~A", "heading=lg~", "title=An%20event&ticket=A~5~5"]) assert.ok("refused" in readSiteLink(none), none);
  assert.ok("refused" in readSiteLink(`text=${"x".repeat(MAX_SITE_LINK_CHARS)}`));
  assert.ok("site" in readSiteLink(`text=${"x".repeat(MAX_SITE_LINK_CHARS - 5)}`));
});

test("an address that grows past the limit once written out in full is not used", () => {
  const to = (path: string) => (items(read(q(["button", `Go~https://a.example/${path}`]))).find((i) => i.kind === "button") as LayoutButton).href;
  assert.equal(to("x".repeat(400)), `https://a.example/${"x".repeat(400)}`);
  assert.equal(to("\u00e9".repeat(400)), "");
  assert.equal(to("./".repeat(400)), "", "nor one that shrinks: what was given is measured first");
});

test("rows and moving words stop at their limit", () => {
  const n = SITE_LINK_LIMITS.columns, words = SITE_LINK_LIMITS.tickerWords;
  const wide = read(q(["row", Array(n + 3).fill("1").join("~")], ...Array.from({ length: n + 3 }, (_, i) => [["text", `t${i}`], ["col", "1"]] as [string, string][]).flat()));
  const row = wide.pages[0]!.sections[0]!;
  assert.ok(row.type === "layout" && row.rows[0]!.columns.length === n);
  const ticker = items(read(q(["ticker", Array.from({ length: words + 5 }, (_, i) => `w${i}`).join("~")]))).find((i) => i.kind === "ticker");
  assert.ok(ticker?.kind === "ticker" && ticker.words.length === words);
});

test("the same thing is said once, and a word from the language itself is not a setting", () => {
  assert.equal(read(q(["block", "sparkle"], ["text", "a"], ["block", "sparkle"], ["text", "b"])).unread.length, 1);
  assert.equal(read(q(["corners", "constructor"], ["text", "a"])).theme.radius, "md");
});

test("colour sums", () => {
  assert.equal(mix("#000000", "#ffffff", 0.25), "#404040");
  assert.equal(Math.round(contrast("#000000", "#ffffff")), 21);
});

test("the longest hostile link is read in no time", () => {
  const fill = (unit: string, head = "") => (head + unit.repeat(MAX_SITE_LINK_CHARS)).slice(0, MAX_SITE_LINK_CHARS);
  const hostile = [
    fill("&row=1"), fill("&page=/a~A"), fill("&col=1"), fill("&button=a~a.a-a"), fill("a.", "button=a~"), fill("-", "button=a~"), fill("~", "row="), fill("1~", "row="),
    fill("~", "colours="), fill(" ", "fonts="), fill("a-", "fonts="), fill("%F0%9F%8E%B8", "text="), fill("&name=a"), fill("&a"), fill("-", "page=/"), fill("/", "page="), fill("*", "text="),
  ];
  for (const h of hostile) {
    const ms = Math.min(...[1, 2, 3].map(() => { const t = performance.now(); readSiteLink(h); return performance.now() - t; }));
    // About 20 ms on a quiet machine. A pattern that blows up takes seconds; a busy test machine must not fail this.
    assert.ok(ms < 500, `${h.slice(0, 24)}: ${ms.toFixed(0)} ms`);
  }
});

test("a gallery is a place for photos the person adds", () => {
  const s = read(q(["page", "Home"], ["gallery", "Inside <b>the mill</b>"], ["gallery", ""]));
  assert.deepEqual(s.unread, []);
  assert.deepEqual(s.pages[0]!.sections.map(({ id: _, ...rest }) => rest), [{ type: "gallery", images: [], title: "Inside <b>the mill</b>" }, { type: "gallery", images: [] }]);
});

test("the text an AI reads and the code that reads its link agree", () => {
  assert.ok(AI_TXT.includes(SITE_LINK_EXAMPLE) && SITE_LINK_EXAMPLE.includes(`#${SITE_LINK_ROUTE}?`));
  const s = read(SITE_LINK_EXAMPLE.slice(SITE_LINK_EXAMPLE.indexOf("?") + 1));
  assert.deepEqual(s.unread, [], "the example is one we read without a complaint");
  assert.equal(s.pages.length, 3);
  assert.ok(items(s).filter((i): i is LayoutButton => i.kind === "button").every((b) => b.href));
  // Every field is described, and no other.
  const [fields, already] = SITE_INSTRUCTIONS.split("If they already have a website");
  const elsewhere = already!.split("\n").find((l) => l.startsWith("- Events sold on other sites"))!;
  const described = [...`${fields}${elsewhere}`.matchAll(/^- .*$/gm)].flatMap(([line]) =>
    line.startsWith("- Events sold on other sites") ? ["listing"] : line.startsWith("- name, and about") ? ["name", "about"] : line.startsWith("- events=") ? [...line.matchAll(/(?:^- |, )(\w+)=/g)].map((m) => m[1]!) : [/^- (\w+)/.exec(line)![1]!]);
  assert.deepEqual([...new Set(described), "col"].sort(), [...SITE_LINK_LOOK, ...SITE_LINK_FLOW].sort());
  assert.match(SITE_INSTRUCTIONS, /until col=1/);
  assert.ok(AI_TXT.indexOf("## Get a clear picture, then build") < AI_TXT.indexOf("## Prepare an event"), "how to go about it comes before what to make");
  for (const word of [
    ...Object.keys(SITE_LINK_FONTS), ...Object.keys(SITE_LINK_CORNERS), ...Object.values(SITE_LINK_BLOCK).flat(), ...SITE_LINK_HEADINGS, ...SITE_LINK_PHOTOS, ...SITE_LINK_OPENINGS, SITE_LINK_COLOURS.join("~"),
  ]) assert.ok(SITE_INSTRUCTIONS.includes(word), word);
  // And every word it offers is one the reader takes without a complaint.
  for (const word of [...Object.values(SITE_LINK_BLOCK).flat(), "center"]) assert.deepEqual(read(q(["block", word], ["text", "x"])).unread, [], word);
  assert.ok(AI_TXT.length < 8_900, "assistants often read a page through a summary: keep it short");
});
