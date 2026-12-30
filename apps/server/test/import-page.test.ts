/**
 * `lib/event/import-page.ts` + `lib/html/scan.ts`: an event read out of a page someone else wrote.
 *
 * The timed cases are the reason the scanner exists. With the patterns it replaced, the `<meta ` page
 * below held the server's one thread for minutes; the bound here is generous so a slow CI cannot trip it.
 *
 * MUTATION: search again after a tag that never ends (`continue` for `break`), and a timed case goes red.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readEventPage } from "../src/lib/event/import-page.js";
import { asciiLower, dropElement, readOpenTag } from "../src/lib/html/scan.js";

const URL_ = "https://tickets.example/e/1";
const ld = (value: unknown) => `<script type="application/ld+json">${JSON.stringify(value)}</script>`;
const EVENT = {
  "@type": "MusicEvent",
  name: "Schema name",
  description: "The long body",
  startDate: "2027-03-05T19:30:00+01:00",
  endDate: "2027-03-06",
  image: { url: "https://img.example/schema.jpg" },
  location: { name: "The Hall", address: { streetAddress: "1 High St", addressLocality: "Leeds" } },
  organizer: { name: "Promoter" },
  offers: [
    { name: "Early bird", price: 5, priceCurrency: "GBP", availability: "https://schema.org/SoldOut", validFrom: "2027-01-01" },
    { "@type": "AggregateOffer", lowPrice: "12.50", priceCurrency: "GBP", availability: "InStock" },
  ],
};

test("share tags and the schema.org event are read together", () => {
  const page = readEventPage(
    `<!doctype html><html><head><title>Tab title</title>
     <meta property="og:title" content="Gig &amp; friends">
     <META CONTENT='One line' NAME='description'>
     <meta property=og:image content=https://img.example/og.jpg>
     ${ld({ "@graph": [{ "@type": "WebPage" }, EVENT] })}</head></html>`, URL_);
  assert.deepEqual(page, {
    name: "Gig & friends",
    tagline: "One line",
    description: "The long body",
    imageUrl: "https://img.example/og.jpg",
    startDate: "2027-03-05T19:30",
    endDate: "2027-03-06",
    location: "The Hall, 1 High St, Leeds",
    price: "5",
    currency: "GBP",
    tiers: [
      { name: "Early bird", price: "5", currency: "GBP", saleStart: "2027-01-01", status: "soldout" },
      { name: "Ticket", price: "12.50", currency: "GBP", status: "available" },
    ],
    organiser: "Promoter",
    sourceUrl: URL_,
  });
});

test("each field falls back in turn", () => {
  assert.equal(readEventPage(ld([EVENT]), URL_).name, "Schema name");
  assert.equal(readEventPage(ld(EVENT), URL_).imageUrl, "https://img.example/schema.jpg");
  assert.equal(readEventPage("<title data-x='1'> Only &lt;title&gt; </title>", URL_).name, "Only <title>");
  assert.equal(readEventPage(`<meta name="twitter:title" content=""><meta name="twitter:title" content="Second">`, URL_).name, "Second");
  assert.equal(readEventPage(`<meta property="og:title" content="First"><meta property="og:title" content="Later">`, URL_).name, "First");
  assert.equal(readEventPage(`<meta name="description" content="Teaser">`, URL_).description, "Teaser");
  assert.equal(readEventPage("", URL_).name, "");
});

test("text that only looks like a tag is not one", () => {
  const page = readEventPage(
    `<!-- <meta property="og:title" content="In a comment"> -->
     <script>var s = '<meta property="og:title" content="In a script">';</script>
     <p title='<meta property="og:title" content="In an attribute">'>1 < 2</p>
     <meta property="og:title" content="Don't > stop">`, URL_);
  assert.equal(page.name, "Don't > stop");
});

test("an entity is decoded once", () => {
  const title = (content: string) => readEventPage(`<meta property="og:title" content="${content}">`, URL_).name;
  assert.equal(title("A &amp;lt;b&amp;gt; &#39;c&#39;"), "A &lt;b&gt; 'c'");
  assert.equal(title("New Year&#x27;s &#039;Eve&apos; &#x1F389;"), "New Year's 'Eve' 🎉", "Eventbrite writes &#x27;");
  assert.equal(title("&#x110000; &#0; &bogus;"), "&#x110000; &#0; &bogus;", "not a character: left as written");
});

test("a page that lies about its types gives empty fields, never an error", () => {
  const odd = { "@type": ["Thing", "Event"], name: 7, description: ["x"], startDate: {}, image: [1], location: { name: {}, address: "Leeds" }, organizer: 3, offers: [null, 4, { price: {}, name: 2 }] };
  assert.deepEqual(readEventPage(`<script type='application/ld+json'>{bad</script>${ld(null)}${ld(odd)}`, URL_), {
    name: "", tagline: "", description: "", imageUrl: "", startDate: "", endDate: "", location: "",
    price: null, currency: "", tiers: [{ name: "Ticket" }], organiser: "", sourceUrl: URL_,
  });
});

test("a page of nothing but offers does not come back larger than it was", () => {
  const offer = { name: "n".repeat(5000), price: "1".repeat(5000), priceCurrency: "c".repeat(5000) };
  const { tiers } = readEventPage(ld({ "@type": "Event", offers: Array.from({ length: 5000 }, () => offer) }), URL_);
  assert.equal(tiers.length, 100);
  assert.deepEqual([tiers[0]!.name.length, tiers[0]!.price!.length, tiers[0]!.currency!.length], [200, 40, 10]);
});

/** Each case takes well under a second, and took over half a minute before the scanner: room for a slow CI. */
const LIMIT_MS = 10_000;
const CAP = 512 * 1024;
const fill = (unit: string) => unit.repeat(Math.floor(CAP / unit.length));
for (const [what, html] of [
  ["<meta never closed", fill("<meta ")],
  ["<meta closed", fill("<meta x>")],
  ["<title never closed", fill("<title ")],
  ["<title> never ended", fill("<title>")],
  ["ld+json never ended", fill('<script type="application/ld+json">')],
  ["comment never ended", fill("<!--")],
  ["quote never ended", fill(`<a b="`)],
  ["only <", fill("<")],
  ["only < and a letter", fill("<a")],
  ["spaces in a tag", `<meta ${" ".repeat(CAP)}`],
  ["half an entity", `<meta name=description content="${fill("&am")}">`],
  ["nested JSON", `<script type="application/ld+json">${fill("[")}</script>`],
] as const) {
  test(`a hostile page at the full size is read quickly: ${what}`, () => {
    const from = performance.now();
    readEventPage(html, URL_);
    const ms = performance.now() - from;
    assert.ok(ms < LIMIT_MS, `${ms.toFixed(0)} ms`);
  });
}

test("removing an element that never closes looks for its end once", () => {
  const html = "<style>".repeat(400_000);
  const from = performance.now();
  assert.equal(dropElement(html, "style"), html);
  const ms = performance.now() - from;
  assert.ok(ms < LIMIT_MS, `${ms.toFixed(0)} ms`);
});

test("the scanner's own edges", () => {
  assert.equal(asciiLower("İA").length, 2, "indexes must still line up with the original");
  assert.equal(readOpenTag("</p>", 0), null);
  assert.equal(readOpenTag("<p", 0), "unterminated");
  assert.equal(readOpenTag(`<p a="x> <b c='y'>`, 0), "unterminated", "an open quote runs to the end, as in a browser");
  assert.deepEqual(readOpenTag("<A =x B B=2 b=3/>z", 0), { name: "a", attrs: new Map([["=x", ""], ["b", ""]]), end: 17 });
  assert.equal(dropElement("<header>H</header><HEAD a>x</Head>y", "head"), "<header>H</header>y");
  assert.equal(dropElement("a<style>b</style>c<style>d", "style"), "ac<style>d");
});
