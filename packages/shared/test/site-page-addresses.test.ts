/**
 * Pages at real addresses: which slugs get one, what each file says, and that the published
 * collection opens at every one of them.
 * MUTATION: let a reserved or nested slug through, drop an escape in page-words, skip the "/"
 * record, ignore the template's mark, or lose a shared directory when a page starts with its
 * letter - each fails here.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { hexToBytes } from "@noble/hashes/utils.js";
import { buildSiteCollection, SITE_HTML_MAX_BYTES } from "../src/site/collection.js";
import { EVENT_PATHS_MARK, newPageSlug, pagePath, pagesWithPaths, PAGE_PATHS_MARK, SITE_PAGES_MAX } from "../src/site/page-paths.js";
import { stripTrailingSlash } from "../src/site/event-page.js";
import { pageExcerpt, pageWordsHtml } from "../src/site/page-words.js";
import { bytesTreeRoot } from "../src/swarm/bytes-tree.js";
import { encodeMantarayNode, layOutMantarayPaths, mantarayNodeAddress, parseMantarayNode, resolveMantarayPath } from "../src/swarm/mantaray.js";
import type { Page, Site } from "../src/site/types.js";

const fx = JSON.parse(readFileSync(new URL("./fixtures/site-runtime-release-v1.json", import.meta.url), "utf8"));
const rootNode = hexToBytes(fx.rootNode);
const urls = { apiUrl: "https://events-api.woco-net.com", gatewayUrl: "https://gateway.woco-net.com", wocoAppUrl: "https://woco.eth.limo" };
const template = (fx.template as string).replace("</title>", `</title>\n    ${PAGE_PATHS_MARK}`);
const page = (slug: string, title: string, sections: unknown[] = [], more = {}): Page => ({ slug, title, sections, ...more }) as Page;
const site = {
  siteId: "s", ownerAddress: "0x" + "ab".repeat(20), subEnsLabel: "acme-pub",
  theme: { brandName: "Acme Pub", siteDescription: "Live music", palette: { accent: "#ff3366", bg: "#101010" } },
  nav: [{ label: "What's On", pageSlug: "/whats-on" }, { label: "Old", pageSlug: "/gone" }],
  pages: [
    page("/", "Home", [{ id: "1", type: "hero", heading: "Welcome", ctaLabel: "See more", ctaHref: "#/whats-on" }]),
    page("/whats-on", "What's On", [{ id: "2", type: "richText", markdown: "## This week\nTwo **great** nights\n\n[Book](https://x.test/a)" }]),
    page("/about", "About", [], { metaDescription: "Who we are" }),
    page("/about-us", "About us"), page("/logo-shop", "Logos"), page("/a/b", "Deep"), page("/assets", "Assets"),
  ],
} as unknown as Site;
const build = (s = site, t = template, pagePaths = true, eventPaths = false) => buildSiteCollection({ site: s, urls, template: t, release: fx.release, releaseRootNode: rootNode, pagePaths, eventPaths });
const opener = (c: ReturnType<typeof build>) => {
  const store = new Map(c.objects.map((o) => [o.address, o.data]));
  return async (path: string) => {
    const entry = await resolveMantarayPath(c.rootNode, path, async (a) => store.get(a) ?? assert.fail(`no node ${a}`));
    return new TextDecoder().decode(store.get(entry));
  };
};

test("a page gets an address only when it is one plain level and nothing of the site's own", () => {
  for (const [slug, path] of [["/", ""], ["/whats-on", "whats-on"], ["visit", "visit"], ["/2027", "2027"], ["/events", "events"]] as const) assert.equal(pagePath(slug), path);
  for (const slug of ["/a/b", "/assets", "/event", "/privacy-notice", "/UP", "/x.html", "/..", "/a b", "/-a", "/a--b", "", `/${"x".repeat(81)}`]) assert.equal(pagePath(slug), null, slug);
  const twice = { pages: [page("/x", "First"), page("/x", "Second")] };
  assert.deepEqual(pagesWithPaths(twice).map((p) => p.page.title), ["First"]);
  assert.equal(pagesWithPaths({ pages: Array.from({ length: 200 }, (_, i) => page(`/p${i}`, "")) }).length, SITE_PAGES_MAX);
});

test("a new page never takes home's address, a reserved one or one in use", () => {
  assert.equal(newPageSlug("What's On", []), "/what-s-on");
  assert.equal(newPageSlug("Café Été", []), "/cafe-ete");
  assert.equal(newPageSlug("活动", ["/"]), "/page");
  assert.equal(newPageSlug("活动", ["/", "/page"]), "/page-2");
  assert.equal(newPageSlug("Events", []), "/events");
  assert.equal(newPageSlug("Shop", []), "/shop-page");
  assert.equal(newPageSlug("Visit", ["/visit", "/visit-2"]), "/visit-3");
});

test("every page opens at its address with its own title, description, canonical and words", async () => {
  const c = build();
  const open = opener(c);
  for (const o of c.objects) assert.equal(bytesTreeRoot(o.data), o.address);
  assert.equal(c.objects.at(-1)!.address, c.root);

  const on = await open("whats-on");
  assert.match(on, /<title>What&#39;s On \| Acme Pub<\/title>/);
  assert.match(on, /<meta name="description" content="Two great nights Book">/);
  assert.match(on, /<link rel="canonical" href="https:\/\/acme-pub\.woco\.eth\.limo\/whats-on">/);
  assert.match(on, /<meta name="woco-page" content="\/whats-on">/);
  assert.match(on, /<h1>What&#39;s On<\/h1><h2>This week<\/h2><p>Two great nights<\/p><p>Book<\/p>/);
  assert.match(on, /<script src="\.\/site-config\.js"><\/script>/);
  assert.ok(!on.includes("SITE_CONFIG=") && !on.includes("Welcome"), "neither the whole site nor another page's words");
  assert.match(await open("about"), /content="Who we are"/);
  assert.match(await open("about-us"), /<title>About us \| Acme Pub<\/title>/);

  const home = await open("multi-site.html");
  assert.match(home, /<title>Acme Pub<\/title>/);
  assert.match(home, /<meta name="woco-page" content="\/">/);
  assert.match(home, /href="https:\/\/acme-pub\.woco\.eth\.limo\/">/);
  assert.match(home, /<h1>Welcome<\/h1><p><a href="\.\/whats-on">See more<\/a><\/p>/);
  assert.match(home, /window\.SITE_CONFIG=JSON\.parse/);
  const win: { SITE_CONFIG?: { site: Site } } = {};
  new Function("window", await open("site-config.js"))(win);
  assert.deepEqual(win.SITE_CONFIG!.site, site);
  await assert.rejects(open("a/b")); // its first letters are shared, the page is not there
});

test("pages that start like the release's directories and files leave those where they were", () => {
  const c = build();
  const store = new Map(c.objects.map((o) => [o.address, o.data]));
  const walk = (node: Uint8Array, at = ""): [string, string][] => parseMantarayNode(node).forks.flatMap((f): [string, string][] => {
    const child = store.get(f.ref);
    const here: [string, string][] = !child || parseMantarayNode(child).entry ? [[at + f.prefix, f.ref]] : [];
    return [...here, ...(child ? walk(child, at + f.prefix) : [])];
  });
  const found = new Map(walk(c.rootNode));
  assert.equal(found.get("assets/"), fx.release.edges["assets/"]);
  assert.equal(found.get("icons/"), fx.release.edges["icons/"]);
  const was = parseMantarayNode(rootNode).forks.find((f) => f.prefix === "logo.png")!;
  assert.equal(found.get("logo.png"), was.ref);
  assert.deepEqual([...found.keys()].sort(), ["/", "about", "about-us", "assets/", "icons/", "logo-shop", "logo.png", "manifest.json", "multi-site.html", "site-config.js", "whats-on"]);
});

test("an older runtime or an older app gets exactly the site it always built", () => {
  const before = build(site, template, false);
  assert.equal(before.objects.length, 6);
  assert.equal(build(site, fx.template, true).root, build(site, fx.template, false).root);
});

test("`/events` is a page of its own only when the app and the runtime can both open it", async () => {
  const s = { ...site, nav: [{ label: "Events", pageSlug: "/events" }], pages: [...site.pages, page("/events", "Events")] } as Site;
  const marked = template.replace("</title>", `</title>\n    ${EVENT_PATHS_MARK}`);
  const now = build(s, marked, true, true);
  assert.match(await opener(now)("events"), /<title>Events \| Acme Pub<\/title>/);
  assert.match(await opener(now)("multi-site.html"), /<a href="\.\/events">Events<\/a>/);
  assert.equal(pagesWithPaths(s, false).some((p) => p.path === "events"), false);
  for (const older of [build(s, marked, true, false), build(s, template, true, true)]) {
    await assert.rejects(opener(older)("events"));
    assert.match(await opener(older)("multi-site.html"), /<a href="#\/events">Events<\/a>/);
  }
});

test("a page's words are escaped, and an unsafe link is words only", () => {
  const evil = `<img src=x onerror=alert(1)>"'`;
  const p = page("/x", evil, [
    { type: "hero", heading: evil, subheading: evil, ctaLabel: evil, ctaHref: "javascript:alert(1)" },
    { type: "richText", markdown: `# ${evil}\n\n${evil}` }, { type: "gallery", title: evil, images: [{ alt: evil }] },
    { type: "openingHours", rows: [{ day: evil, hours: evil }] }, { type: "map", label: evil }, { type: "eventsGrid", title: evil },
    { type: "layout", rows: [{ columns: [{ items: [{ kind: "heading", text: evil }, { kind: "button", label: evil, href: `https://x.test/"><b>` }, { kind: "ticker", words: [evil, 5] }, null] }] }, null] },
  ]);
  const html = pageWordsHtml({ ...site, nav: [{ label: evil, pageSlug: evil }] } as unknown as Site, p);
  assert.ok(!html.includes("<img") && !html.includes("javascript:") && !html.includes("<b>"));
  assert.deepEqual([...new Set(html.match(/<\/?([a-z0-9]+)/g))].sort(), ["</a", "</h1", "</h2", "</main", "</nav", "</p", "<a", "<h1", "<h2", "<main", "<nav", "<p"]);
  const head = build({ ...site, pages: [page("/", ""), page("/x", evil, [], { metaDescription: `${evil}$&$\`` })] } as Site);
  const file = head.objects.map((o) => new TextDecoder().decode(o.data)).find((t) => t.includes('content="/x"'))!;
  assert.ok(!file.includes("<img"));
  assert.ok(file.includes("$&amp;$`"), "used as written, never as a replacement pattern");
});

test("an excerpt is the page's sentences, cut at a word", () => {
  assert.equal(pageExcerpt(site, page("/x", "", [{ type: "richText", markdown: "## Head\nFish & chips" }])), "Fish & chips");
  const long = pageExcerpt(site, page("/x", "", [{ type: "richText", markdown: "word ".repeat(80) }]));
  assert.ok(long.length <= 155 && long.endsWith("word…"));
});

test("a site too large to publish is refused", () => {
  const big = { ...site, pages: [page("/", "", [{ type: "richText", markdown: "x".repeat(SITE_HTML_MAX_BYTES) }])] } as Site;
  assert.throws(() => build(big), /too large/);
});

/**
 * Processor time, not the clock: a busy machine makes this process wait, which is not work. These
 * take well under a second; text that blows up takes minutes at this length.
 */
function workMs(run: () => void): number {
  const before = process.cpuUsage();
  run();
  const { user, system } = process.cpuUsage(before);
  return (user + system) / 1000;
}
const TOO_MUCH_WORK = 4000;

test("no text an organiser can write makes a page slow to build", () => {
  const n = 400_000;
  const run = (unit: string) => unit.repeat(Math.ceil(n / unit.length));
  const texts = ["[", "![", "[](", "[a](", "[a]", "](", "#", "# ", "\n", "\n ", "\r", "\u2028", " ", "- ", "\n- ", "\n# ", "1", "1.", ">", "*", "&", "<"].map(run);
  texts.push(`# ${run(" ")}x\ry`, `${run("\u2028")}x`, `x${run(" ")}y`, `x${run("\n ")}y`, `[${run("a")}`, `[](${run("a")}`);
  for (const t of texts) {
    const p = page("/x", t, [{ type: "richText", markdown: t }, { type: "hero", heading: t, ctaLabel: t, ctaHref: t }]);
    const ms = workMs(() => { pageWordsHtml(site, p); pageExcerpt(site, p); });
    assert.ok(ms < TOO_MUCH_WORK, `${JSON.stringify(t.slice(0, 12))}: ${Math.round(ms)} ms`);
  }
});

test("an address loses the slashes at its end only, however many it is made of", () => {
  assert.deepEqual([" https://a.uk// ", "https://a.uk/b/c", "///", ""].map(stripTrailingSlash), ["https://a.uk", "https://a.uk/b/c", "", ""]);
  const slashes = "/".repeat(400_000);
  const ms = workMs(() => { stripTrailingSlash(slashes); stripTrailingSlash(`${slashes}x`); });
  assert.ok(ms < TOO_MUCH_WORK, `${Math.round(ms)} ms`);
});

test("a huge site is refused before its pages are rendered, and a huge menu before every page repeats it", () => {
  let rendered = 0;
  const watched = { slug: "/", title: "", get sections() { rendered++; return []; } };
  const big = { ...site, theme: { ...site.theme, siteDescription: "x".repeat(SITE_HTML_MAX_BYTES) }, pages: [watched] } as unknown as Site;
  const read = JSON.stringify(big) && rendered;
  assert.throws(() => build(big), /too large/);
  assert.ok(rendered - read <= 1, "read once, to measure the site; never drawn");
  const menu = { ...site, nav: Array.from({ length: 2000 }, () => ({ label: "x".repeat(20), pageSlug: "/about" })), pages: Array.from({ length: 100 }, (_, i) => page(`/p${i}`, "")) } as unknown as Site;
  assert.ok(workMs(() => assert.throws(() => build(menu), /too large/)) < TOO_MUCH_WORK);
});

test("markdown reads as its words: headings, lists, links and line ends of any kind", () => {
  const words = pageWordsHtml(site, page("/x", "T", [{ type: "richText", markdown: "# One\r\nfirst\nsecond\r\n\r\n- a [b](https://x.test/(c)\n2. ![pic](d) **e**\n## Two\n> last" }]));
  assert.match(pageWordsHtml(site, page("/x", "T", [{ type: "richText", markdown: "# A\rb\u2028# C" }])), /<h2>A<\/h2><p>b<\/p><h2>C<\/h2>/);
  assert.match(words, /<h2>One<\/h2><p>first second<\/p><p>a \[b\]\(https:\/\/x\.test\/\(c\) pic e<\/p><h2>Two<\/h2><p>last<\/p>/);
});

test("the layout holds a file and paths below it, and a run past 30 bytes", async () => {
  const nodes = new Map<string, Uint8Array>();
  const keep = (n: Uint8Array) => { const a = mantarayNodeAddress(n); nodes.set(a, n); return a; };
  const names = ["a", "ab", "b".repeat(75), `${"b".repeat(75)}c`];
  const entries = names.map((_, i) => String(i + 1).repeat(64));
  const top = encodeMantarayNode(null, layOutMantarayPaths(names.map((path, i) => ({ path, type: 18, entry: entries[i]!, node: keep(encodeMantarayNode(entries[i]!, [])), metadata: { "Content-Type": "text/html" } })), keep));
  for (const [i, n] of names.entries()) assert.equal(await resolveMantarayPath(top, n, async (a) => nodes.get(a)!), entries[i]);
  const one = { path: "a", type: 18, node: "1".repeat(64), entry: "2".repeat(64), metadata: {} };
  assert.throws(() => layOutMantarayPaths([one, one], keep), /two files/);
  assert.throws(() => layOutMantarayPaths([{ ...one, entry: undefined }, { ...one, path: "ab" }], keep), /cannot hold/);
});
