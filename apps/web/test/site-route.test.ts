/**
 * What a published site shows at an address, and where Back and its links lead (site-route.ts).
 * MUTATION: let the path win over what is after the `#`, take the first event whose id starts like
 * the code, call an unreadable list "no such event", let an event found late replace the open page.
 */
import assert from "node:assert/strict";
import test, { beforeEach } from "node:test";
import { cacheKey, cacheSet } from "../src/lib/cache/cache.js";
import { findEvent, knownEvent } from "../src/lib/components/site/event-at-address.js";
import { clickedAddress, eventFound, leaveEvent, openAddress, readRoute, type Route } from "../src/lib/components/site/site-route.js";
import { checkoutRedirectUrls } from "../../server/src/lib/stripe/checkout-urls.js";

const A = "1a2b3c4d-0000-4000-8000-000000000001";
const TWIN = "1a2b3c4d-ffff-4000-8000-000000000003";
const NEAR = "1a2b3c4e-0000-4000-8000-000000000004";
const ROOTS = ["https://venue.example/", `https://gateway.woco-net.com/bzz/${"ab".repeat(32)}/`];
const ADDRESS = "events/summer-party-1a2b3c4d";
const grid = { id: "g", type: "eventsGrid" };
const page = (slug: string, sections: unknown[] = []) => ({ slug, title: slug, sections });
const SITE = { pages: [page("/", [grid]), page("/about"), page("/events", [grid])] };

const stored = new Map<string, string>();
Object.assign(globalThis, { localStorage: { getItem: (k: string) => stored.get(k) ?? null, setItem: (k: string, v: string) => void stored.set(k, v), removeItem: (k: string) => void stored.delete(k) } });

/** A tab: its history, and what the page can see of it. Every test uses a site id of its own, as a visit remembers what it found. */
let entries: { href: string; state: unknown }[] = [];
let siteId = "";
let n = 0;
const here = () => entries.at(-1)!;
function tab(href: string, { published = true } = {}): void {
  entries = [{ href, state: null }];
  const location = { get href() { return here().href; } } as Record<string, unknown>;
  for (const part of ["hash", "search", "pathname", "origin"] as const) Object.defineProperty(location, part, { get: () => new URL(here().href)[part] });
  Object.assign(globalThis, {
    window: { location, SITE_CONFIG: { site: { siteId, ...SITE } } },
    document: { querySelector: () => ({ content: published ? "/" : "" }) },
    history: {
      get state() { return here().state; },
      pushState: (state: unknown, _: string, to: string) => void entries.push({ href: to, state }),
      replaceState: (state: unknown, _: string, to: string) => void entries.splice(-1, 1, { href: to, state }),
      back: () => void entries.pop(),
    },
  });
}
const keep = (events: unknown) => cacheSet(cacheKey.siteEvents(siteId), { index: { events }, events: [] }, 7200);
const listed = (...ids: string[]) => ids.map((eventId) => ({ eventId }));
let asked: string[] = [];
const answer = (reply: unknown) => {
  asked = [];
  Object.assign(globalThis, { fetch: async (url: string) => { asked.push(url); if (reply instanceof Error) throw reply; return { json: async () => reply }; } });
};
const reads = (href: string) => { tab(href); return readRoute(siteId); };

beforeEach(() => { stored.clear(); siteId = `site-${++n}`; answer(new Error("no request was expected")); });

test("what is after the # wins over the path: old links, the notice, a seat map, the way back from Stripe", () => {
  keep(listed(A));
  for (const root of ROOTS) {
    for (const path of ["", "about", "events", ADDRESS, "events/other-9f8e7d6c", "nothing/at/all"]) {
      assert.deepEqual(reads(`${root}${path}#/events/${NEAR}`), { type: "event", eventId: NEAR }, path);
      assert.deepEqual(reads(`${root}${path}#/events/${NEAR}/seats/s1`), { type: "event", eventId: NEAR, seats: "s1" });
      assert.deepEqual(reads(`${root}${path}#/privacy-notice/${NEAR}`), { type: "privacy", eventId: NEAR });
      assert.deepEqual(reads(`${root}${path}#/privacy-notice`), { type: "privacy" });
      const { successUrl } = checkoutRedirectUrls({ eventId: NEAR, siteId, returnUrl: root + path, cancelUrl: root + path, frontendUrl: () => assert.fail("the page was named") });
      assert.deepEqual(reads(successUrl), { type: "event", eventId: NEAR }, "the event that was paid for");
      assert.equal(here().href, successUrl, "its marker is left for the event page to read");
    }
  }
});

test("an event's address opens it from the kept list, or asks for it to be found", () => {
  for (const root of ROOTS) {
    assert.deepEqual(reads(root + ADDRESS), { type: "find-event", code: "1a2b3c4d" }, "nothing kept");
    keep(listed(NEAR, A));
    assert.deepEqual(reads(root + ADDRESS), { type: "event", eventId: A });
    assert.deepEqual(reads(`${root}events/any-other-words-1a2b3c4d/?utm=1`), { type: "event", eventId: A });
    keep(listed(A, TWIN));
    assert.deepEqual(reads(root + ADDRESS), { type: "find-event", code: "1a2b3c4d" }, "two share it: never a guess");
    stored.clear();
  }
});

test("an event with a page of its own opens at once, and its old link gets the address", () => {
  const named = (href: string, names: object = { [A]: "summer-party" }) => {
    tab(href);
    Object.assign(window.SITE_CONFIG!.site!, { eventNames: names });
    return readRoute(siteId);
  };
  for (const root of ROOTS) {
    for (const from of [ADDRESS, `events/any-other-words-1a2b3c4d`]) assert.deepEqual(named(root + from), { type: "event", eventId: A }, "nothing kept, nothing asked");
    assert.deepEqual(named(`${root}#/events/${A}`), { type: "event", eventId: A });
    assert.equal(here().href, root + ADDRESS);
    assert.equal(entries.length, 1, "no extra step for Back");
    named(`${root}?ref=flyer#/events/${A}`);
    assert.equal(here().href, `${root + ADDRESS}?ref=flyer`, "with its search");
    for (const more of [`#/events/${A}?stripe=success&session_id=cs_1`, `#/events/${A}?stripe=cancelled`, `#/events/${A}/seats/s1`]) {
      named(root + ADDRESS + more);
      assert.equal(here().href, root + ADDRESS + more, "left for the event page to read");
    }
    assert.deepEqual(named(`${root}#/events/${NEAR}`), { type: "event", eventId: NEAR });
    assert.equal(here().href, `${root}#/events/${NEAR}`, "one with no page of its own");
    assert.deepEqual(named(root + ADDRESS, { [A]: "summer-party", [TWIN]: "other" }), { type: "find-event", code: "1a2b3c4d" }, "two share it: never a guess");
  }
});

test("a page reached by another address is shown at its own, with its search and its part of the page", () => {
  for (const root of ROOTS) {
    for (const [from, slug, to] of [["", "/", ""], ["about", "/about", "about"], ["about/", "/about", "about"], ["#/about", "/about", "about"], ["events/#/", "/", ""],
      ["about/?utm=1#team", "/about", "about?utm=1#team"], ["about#team", "/about", "about#team"], ["?stripe=cancelled", "/", "?stripe=cancelled"], ["nothing", "/", "nothing"]] as const) {
      assert.deepEqual(reads(root + from), { type: "page", slug }, from);
      assert.equal(here().href, root + to, from);
      assert.equal(entries.length, 1, "no extra step for Back");
    }
  }
});

test("the builder's preview and older sites read only what is after the #", () => {
  tab(`${ROOTS[1]}${ADDRESS}#/about`, { published: false });
  assert.deepEqual(readRoute(siteId), { type: "page", slug: "/about" });
  assert.equal(here().href, `${ROOTS[1]}${ADDRESS}#/about`);
});

test("Back on an event returns to where the visitor was, or to the events when they came from elsewhere", () => {
  for (const root of ROOTS) {
    tab(root + ADDRESS);
    assert.deepEqual(leaveEvent(siteId), { type: "page", slug: "/events" });
    assert.equal(here().href, `${root}events`);

    tab(`${root}about`);
    openAddress(root + ADDRESS, siteId);
    assert.equal(entries.length, 2);
    assert.equal(leaveEvent(siteId), null, "the browser goes back itself");
    assert.equal(here().href, `${root}about`);
  }
  tab(`${ROOTS[1]}multi-site.html#/events/${A}`, { published: false });
  entries.unshift({ href: `${ROOTS[1]}multi-site.html`, state: null });
  assert.equal(leaveEvent(siteId), null, "the preview has one page");
});

test("opening the address already open adds no step for Back", () => {
  tab(`${ROOTS[0]}about`);
  assert.deepEqual(openAddress(`${ROOTS[0]}about`, siteId), { type: "page", slug: "/about" });
  assert.equal(entries.length, 1);
});

test("a plain click on one of the site's own links is drawn here; every other click is the browser's", () => {
  tab(ROOTS[0]!);
  const click = (a: object | null, how: object = {}) => clickedAddress({ defaultPrevented: false, button: 0, target: { closest: () => a }, ...how } as unknown as MouseEvent);
  const about = { href: `${ROOTS[0]}about`, target: "" };
  assert.equal(click(about), about.href);
  assert.equal(click({ href: ROOTS[0] + ADDRESS, target: "" }), ROOTS[0] + ADDRESS);
  for (const how of [{ button: 1 }, { metaKey: true }, { ctrlKey: true }, { shiftKey: true }, { altKey: true }, { defaultPrevented: true }]) assert.equal(click(about, how), null, JSON.stringify(how));
  assert.equal(click({ ...about, target: "_blank" }), null, "a new tab");
  assert.equal(click({ href: "https://else.example/about", target: "" }), null);
  assert.equal(click({ href: { baseVal: "about" }, target: "" }), null, "a link inside a drawing");
  assert.equal(click(null), null);
});

test("an event found late is shown only to a visitor still waiting for it", () => {
  const waiting: Route = { type: "find-event", code: "1a2b3c4d" };
  assert.deepEqual(eventFound(waiting, "1a2b3c4d", A), { type: "event", eventId: A });
  for (const open of [{ type: "page", slug: "/about" }, { type: "find-event", code: "9f8e7d6c" }, { type: "event", eventId: NEAR }] as Route[]) assert.equal(eventFound(open, "1a2b3c4d", A), open);
});

test("the live list: the one event with the code, asked for by this site's id and remembered by its code", async () => {
  siteId = `${siteId}/x?y`;
  answer({ ok: true, data: { index: { events: listed(NEAR, A) } } });
  assert.equal(await findEvent("1a2b3c4d", siteId, "https://api.example"), A);
  assert.deepEqual(asked, [`https://api.example/api/sites/${encodeURIComponent(siteId)}/events-full`], "the list the server keeps ready");
  assert.equal(knownEvent("1a2b3c4d", siteId), A, "remembered for this visit");
  assert.equal(knownEvent("9f8e7d6c", siteId), null, "and for no other code");
  for (const ids of [[], [NEAR], [A, TWIN]]) {
    answer({ ok: true, data: { index: { events: listed(...ids) } } });
    assert.equal(await findEvent("1a2b3c4d", siteId, "https://api.example"), null, ids.join());
  }
});

test("a list that cannot be read is a fault, never 'no such event'", async () => {
  for (const reply of [{ ok: false, error: "The events list cannot be read right now" }, { ok: true }, new TypeError("network")]) {
    answer(reply);
    await assert.rejects(findEvent("1a2b3c4d", siteId, "https://api.example"));
  }
});

test("a kept list that is damaged counts as none", () => {
  for (const damaged of [{ a: 1 }, "x", 7, [null], [7]]) {
    keep(damaged);
    assert.equal(knownEvent("0badc0de", siteId), null, JSON.stringify(damaged));
  }
});
