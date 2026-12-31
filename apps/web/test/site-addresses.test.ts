/**
 * A published site at every kind of address: a domain's root, a gateway path, and pages opened
 * one level deeper than they are stored. Which screen an address opens: site-route.test.ts.
 * MUTATION: take the root from the address's last slash, leave a link as `./` or `#/`, let the
 * script run in the builder's preview, or give the script and site-links.ts different roots.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { checkoutReturn } from "../src/lib/api/checkout-return.js";
import { checkoutRedirectUrls } from "../../server/src/lib/stripe/checkout-urls.js";
import { eventCanonical, eventCodeAtAddress, eventFile, eventsPageSlug, isSiteAddress, pageUrl, siteLink, siteRoot, slugAtAddress } from "../src/lib/components/site/site-links.js";

const ID = "1a2b3c4d-0000-4000-8000-000000000001";
const GATEWAY = `https://gateway.woco-net.com/bzz/${"ab".repeat(32)}/`;
const ROOTS = ["https://venue.example/", "https://acme-pub.woco.eth.limo/", GATEWAY];
const grid = { id: "g", type: "eventsGrid" };
const page = (slug: string, sections: unknown[] = []) => ({ slug, title: slug, sections });
const SITE = { siteId: "s2-abcdef12-tag", pages: [page("/", [grid]), page("/about"), page("/events", [grid]), page("/a/b")] };

const template = readFileSync(new URL("../multi-site.html", import.meta.url), "utf8");
const script = /<script>([\s\S]*?)<\/script>/.exec(template)![1]!;

function at(href: string, { site = SITE as unknown, published = true } = {}): void {
  const url = new URL(href);
  Object.assign(globalThis, {
    window: { location: url, SITE_CONFIG: { site } },
    location: url,
    document: { querySelector: () => ({ content: published ? "/" : "" }) },
  });
}

/** What the page's own script does at an address: the `<base>` it adds, or null. */
function baseAt(href: string, { published = true, already = false } = {}): string | null {
  let added: { href: string } | null = null;
  const document = {
    querySelector: (q: string) => (q === "base" ? (already ? {} : null) : { content: published ? "/" : "" }),
    createElement: () => ({ href: "" }),
    head: { appendChild: (el: { href: string }) => { added = el; } },
  };
  new Function("document", "location", script)(document, new URL(href));
  return added ? new URL((added as { href: string }).href, href).href : null;
}

test("a page opened too deep finds the site's files, on a domain and on a gateway alike", () => {
  for (const root of ROOTS) {
    for (const deep of ["about/", "events/summer-party-1a2b3c4d", "events/x/", "a/b/c/d", "about/#/events/x?stripe=success"]) {
      assert.equal(baseAt(root + deep), root, root + deep);
      at(root + deep);
      assert.equal(siteRoot(), root, "the script and the runtime agree");
    }
    for (const flat of ["", "about", "multi-site.html", "about?a=b/c", "#/events/x/y"]) assert.equal(baseAt(root + flat), null, root + flat);
  }
});

test("the script leaves the builder's preview and a page that names its own root alone", () => {
  assert.equal(baseAt(`${GATEWAY}x/multi-site.html`, { published: false }), null);
  assert.equal(baseAt(`${GATEWAY}events/x-1a2b3c4d`, { already: true }), null);
});

test("the script comes before anything that loads a file, and after the mark it reads", () => {
  const at = template.indexOf("<script>");
  assert.ok(at > template.indexOf('name="woco-page"') && at < template.indexOf("/src/multi-site-main.ts"));
  assert.ok(!/(?:src|href)=/.test(template.slice(0, at)));
});

test("links lead to the same place from every address of the site", () => {
  for (const root of ROOTS) {
    for (const here of ["", "about", "about/", "events/summer-party-1a2b3c4d", `events/x-1a2b3c4d#/events/${ID}`]) {
      at(root + here);
      assert.equal(siteLink("#/"), root);
      assert.equal(siteLink("#/about"), `${root}about`);
      assert.equal(siteLink("#/events"), `${root}events`);
      assert.equal(siteLink("#/a/b"), `${root}#/a/b`, "a page with no file of its own");
      assert.equal(siteLink(`#/events/${ID}`), `${root}#/events/${ID}`);
      assert.equal(siteLink("https://else.example/x"), "https://else.example/x");
      assert.equal(pageUrl("about"), `${root}about`);
      for (const own of [root, `${root}about`, `${root}#/privacy-notice`, `${root}events/x-1a2b3c4d`]) assert.ok(isSiteAddress(own), own);
      for (const other of [`${root}assets/x.js`, `${root}nothing`, "https://else.example/about", "mailto:a@b.example", `${root}about?x=1`]) assert.ok(!isSiteAddress(other), other);
    }
  }
  at(`https://gateway.woco-net.com/bzz/${"ab".repeat(32)}/about`);
  assert.ok(!isSiteAddress(`https://gateway.woco-net.com/bzz/${"cd".repeat(32)}/about`), "another site on the same gateway");
});

test("an event with a page of its own is linked by its address, in the preview and on older sites by its id", () => {
  const TWIN = "1a2b3c4d-ffff-4000-8000-000000000003", OTHER = "9f8e7d6c-0000-4000-8000-000000000002";
  const named = (eventNames: object) => ({ site: { ...SITE, subEnsLabel: "acme", eventNames } });
  for (const root of ROOTS) {
    at(`${root}events/summer-party-1a2b3c4d`, named({ [ID]: "summer-party" }));
    assert.equal(siteLink(`#/events/${ID}`), `${root}events/summer-party-1a2b3c4d`);
    assert.equal(siteLink(`#/events/${ID}?stripe=success`), `${root}#/events/${ID}?stripe=success`, "one that says more stays as it is");
    assert.equal(siteLink(`#/events/${ID}/seats/s1`), `${root}#/events/${ID}/seats/s1`);
    assert.equal(siteLink(`#/events/${OTHER}`), `${root}#/events/${OTHER}`, "an event that was never published with an address");
    assert.equal(eventCanonical(ID), "https://acme.woco.eth.limo/events/summer-party-1a2b3c4d");
    assert.equal(eventCanonical(OTHER), undefined);
  }
  at(ROOTS[0]!, named({ [ID]: "summer-party", [TWIN]: "winter-party" }));
  assert.equal(eventFile(ID), null, "two events with one code: neither has an address");
  at(`${GATEWAY}multi-site.html`, { ...named({ [ID]: "summer-party" }), published: false });
  assert.equal(siteLink(`#/events/${ID}`), `#/events/${ID}`);
});

test("the builder's preview keeps its `#/` links", () => {
  at(`${GATEWAY}multi-site.html?preview`, { published: false });
  assert.equal(siteLink("#/about"), "#/about");
  assert.ok(!isSiteAddress(`${GATEWAY}about`));
  assert.equal(slugAtAddress(), null);
});

test("an address names a page, an event or nothing of this site's", () => {
  for (const root of ROOTS) {
    const named = (path: string) => { at(root + path); return [slugAtAddress(), eventCodeAtAddress()]; };
    assert.deepEqual(named(""), ["/", null]);
    assert.deepEqual(named("about"), ["/about", null]);
    assert.deepEqual(named("about/"), ["/about", null]);
    assert.deepEqual(named("events"), ["/events", null]);
    assert.deepEqual(named("events/summer-party-1a2b3c4d"), [null, "1a2b3c4d"]);
    assert.deepEqual(named("events/summer-party-1a2b3c4d/"), [null, "1a2b3c4d"]);
    for (const nothing of ["nothing", "events/summer-party", "about/more", "multi-site.html"]) assert.deepEqual(named(nothing), [null, null], nothing);
  }
});

test("no address takes long to read, however long and whatever it is made of", () => {
  for (const unit of ["/", "a/", "-", "events/", "%2F", "1a2b3c4d-"]) {
    const long = unit.repeat(Math.ceil(400_000 / unit.length));
    for (const path of [long, `a${long}b`, `events/${long}`, `events/${long}x`]) {
      at(`https://venue.example/${path}`);
      const before = process.cpuUsage();
      slugAtAddress(); eventCodeAtAddress(); siteRoot(); isSiteAddress(window.location.href);
      const { user, system } = process.cpuUsage(before);
      // Processor time, as a busy machine makes the clock run on; this takes milliseconds.
      assert.ok(user + system < 2_000_000, `${unit}: ${(user + system) / 1000} ms`);
    }
  }
});

test("`/events` is the page that lists events, whatever the organiser called it", () => {
  const slugAt = (pages: unknown[]) => { at("https://venue.example/events", { site: { siteId: "s", pages } }); return slugAtAddress(); };
  assert.equal(slugAt(SITE.pages), "/events");
  assert.equal(slugAt([page("/", [grid]), page("/about"), page("/whats-on", [grid])]), "/whats-on");
  assert.equal(slugAt([page("/", [grid]), page("/about")]), "/", "home when no other page lists them");
  assert.equal(eventsPageSlug(), "/");
});

test("a buyer comes back from Stripe to the page they paid on, with the event the server named", () => {
  for (const root of ROOTS) {
    for (const here of ["", "about", "events/summer-party-1a2b3c4d", `#/events/${ID}`, `events/x-1a2b3c4d?a=1#/events/${ID}`]) {
      at(root + here);
      const sent = checkoutReturn();
      assert.deepEqual(sent, { siteId: SITE.siteId, returnUrl: (root + here).split(/[?#]/)[0], cancelUrl: root + here });
      const back = checkoutRedirectUrls({ eventId: ID, ...sent, frontendUrl: () => assert.fail("the page was named") });
      const page = (root + here).split(/[?#]/)[0];
      assert.equal(back.successUrl, `${page}#/events/${ID}?stripe=success&session_id={CHECKOUT_SESSION_ID}`);
      assert.ok(back.cancelUrl.startsWith(page!) && back.cancelUrl.includes("stripe=cancelled"), back.cancelUrl);
      at(back.successUrl);
      assert.equal(siteRoot(), root);
    }
  }
});
