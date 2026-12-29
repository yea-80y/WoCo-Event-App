/**
 * A site page on a path gateway keeps its storage in memory, and an event page restores no
 * sign-in where signing in is not offered. On a path gateway every page the gateway serves shares
 * one origin, so another page there could read what a site stores (a buyer's email across the
 * Stripe redirect) and plant what it reads (cached events, a sign-in the buyer never made, which
 * checkout would then send).
 *
 * MUTATION: drop the path check, the swap of either storage, the guard's place as the first
 * import, or the sign-in condition, and a case goes red.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { onSharedOrigin, MemoryStorage, keepStorageOffSharedOrigin } from "../src/lib/components/site/shared-origin-storage.js";
import { checkoutSessionIdIn, paidBanner } from "../src/lib/components/site/stripe-return.js";
import { FEATURES } from "@woco/shared";

const read = (rel: string) => readFileSync(new URL(`../src/${rel}`, import.meta.url), "utf8");

test("a path gateway is a page with a bzz segment, however the path is spelled", () => {
  const shared = [
    "/bzz/ab12/", "/bzz/ab12/index.html", "/bzz/",
    "/%62zz/ab12/", "/bzz%2Fab12/", "//bzz/ab12/", "/BZZ/ab12/", "/%42%5A%5A/ab12/", "/%2562zz/ab12/",
    "/swarm/bzz/ab12/", "/bzz%5Cab12/", "/bzz",
    "/%E0%A4%A/", "/%ZZ/", // cannot be decoded: shared
    "/%" + "25".repeat(3) + "62zz/", // encoded four times: decoded to /bzz/
    "/%" + "25".repeat(6) + "62zz/", // still changing after five rounds: shared
  ];
  for (const p of shared) assert.equal(onSharedOrigin(p), true, p);
  for (const p of ["/", "/index.html", "/events/x", "/bzzz/ab12/", "/abzz/", "/about", "/%41bout"]) assert.equal(onSharedOrigin(p), false, p);
});

test("memory storage behaves as Storage", () => {
  const s = new MemoryStorage();
  assert.equal(s.length, 0);
  assert.equal(s.getItem("a"), null);
  s.setItem("a", "1"); s.setItem("b", 2 as unknown as string);
  assert.equal(s.getItem("a"), "1");
  assert.equal(s.getItem("b"), "2", "values become strings");
  assert.equal(s.length, 2);
  assert.deepEqual([s.key(0), s.key(1), s.key(2)], ["a", "b", null]);
  s.setItem("a", "3"); assert.equal(s.getItem("a"), "3"); assert.equal(s.length, 2);
  s.removeItem("a"); assert.equal(s.getItem("a"), null); assert.equal(s.length, 1);
  s.clear(); assert.equal(s.length, 0);
});

/** A window whose own storage holds planted values, and whose storage getters may throw. */
function fakeWindow(pathname: string, getterThrows: boolean) {
  const planted = { getItem: (k: string) => (k === "planted" ? "yes" : null), setItem() {}, removeItem() {}, clear() {}, key: () => "planted", length: 1 };
  let getterCalls = 0;
  const win = { location: { pathname } } as unknown as Window & typeof globalThis;
  for (const name of ["localStorage", "sessionStorage"]) {
    Object.defineProperty(win, name, {
      configurable: true,
      enumerable: true,
      get: () => { getterCalls++; if (getterThrows) throw new Error("SecurityError"); return planted; },
    });
  }
  return { win, getterCalls: () => getterCalls };
}

test("on a path gateway both storages are replaced, without reading the origin's", () => {
  for (const throws of [false, true]) {
    const { win, getterCalls } = fakeWindow("/bzz/ab12/", throws);
    assert.equal(keepStorageOffSharedOrigin(win), true);
    assert.equal(getterCalls(), 0, "the origin's storage is never touched");
    for (const s of [win.localStorage, win.sessionStorage]) {
      assert.ok(s instanceof MemoryStorage);
      assert.equal(s.getItem("planted"), null, "a planted value is not seen");
      assert.equal(s.length, 0);
    }
    win.localStorage.setItem("k", "v");
    assert.equal(win.sessionStorage.getItem("k"), null, "two separate stores");
  }
});

test("anywhere else storage is left as it is", () => {
  for (const p of ["/", "/index.html"]) {
    const { win } = fakeWindow(p, false);
    assert.equal(keepStorageOffSharedOrigin(win), false);
    assert.equal(win.localStorage.getItem("planted"), "yes");
    assert.equal(win.sessionStorage.getItem("planted"), "yes");
  }
});

test("importing the guard is what applies it: no call is needed at the entry points", async () => {
  const { win, getterCalls } = fakeWindow("/bzz/ab12/", true);
  const g = globalThis as { window?: unknown };
  const before = g.window;
  g.window = win;
  try {
    // A fresh copy of the module, so its import-time step runs against this window.
    await import(`../src/lib/components/site/shared-origin-storage.ts?import-runs-it=${Date.now()}`);
  } finally {
    g.window = before;
  }
  assert.equal(getterCalls(), 0);
  // The fresh copy has its own MemoryStorage class, so judge by behaviour: the planted store
  // (whose getter throws) is gone and an empty one is in its place.
  for (const name of ["localStorage", "sessionStorage"] as const) {
    assert.ok("value" in Object.getOwnPropertyDescriptor(win, name)!, name);
    assert.equal(win[name].getItem("planted"), null, name);
    assert.equal(win[name].length, 0, name);
  }
});

test("each site entry point imports the guard before anything else", () => {
  for (const entry of ["site-main.ts", "multi-site-main.ts"]) {
    const first = read(entry).split("\n").find((l) => l.startsWith("import "));
    assert.match(first ?? "", /^import '\.\/lib\/components\/site\/shared-origin-storage\.js'/, entry);
  }
});

test("a success link's checkout id is read only when it is shaped like one", () => {
  assert.equal(checkoutSessionIdIn("#/event/e1?stripe=success&session_id=cs_live_a1B2"), "cs_live_a1B2");
  assert.equal(checkoutSessionIdIn("?session_id=cs_test_x&stripe=success"), "cs_test_x");
  assert.equal(checkoutSessionIdIn("#/event/e1?stripe=success"), null);
  assert.equal(checkoutSessionIdIn("#/event/e1?stripe=success&session_id=pi_123"), null);
  assert.equal(checkoutSessionIdIn("#/event/e1?stripe=success&xsession_id=cs_live_a"), null);
  assert.equal(checkoutSessionIdIn("#/e?session_id=cs_live_ab%22%3E"), "cs_live_ab");
});

test("only a checkout the server reports paid is announced, with the server's own email and count", () => {
  const base = { quantity: 3, seriesId: "s1", emailMasked: "b***@example.com" };
  assert.deepEqual(paidBanner({ ...base, status: "paid" }), { email: "b***@example.com", qty: 3 });
  for (const status of ["open", "expired", "cancelled"] as const) assert.equal(paidBanner({ ...base, status }), null, status);
  assert.equal(paidBanner(null), null);
});

test("back from Stripe with no note from before the redirect, the page asks the server before saying paid", () => {
  const page = read("lib/components/site/EventPage.svelte");
  const success = page.slice(page.indexOf('if (stripeParams.includes("stripe=success"))'), page.indexOf('if (stripeParams.includes("stripe=cancelled"))'));
  const noNote = success.slice(success.lastIndexOf("} else {"));
  assert.match(noNote, /const sessionId = checkoutSessionIdIn\(stripeParams\);\s*if \(sessionId\) \{\s*void getCheckoutStatus\(eventId, sessionId\)\.then\(\(status\) => \{\s*const banner = paidBanner\(status\);\s*if \(banner\) stripeBanner = banner;/);
  // Nothing in that branch sets the message without the server's answer.
  assert.equal(noNote.match(/stripeBanner =/g)?.length, 1);
  // Svelte trims a block's leading space: written inside the braces, "on the way to" stays two words.
  assert.match(page, /on the way\{#if stripeBanner\.email\}\{" "\}to <strong>/);
});

test("an event page restores a sign-in only where signing in is offered, which is nowhere at launch", () => {
  const app = read("SiteApp.svelte");
  assert.match(app, /const signInHere = FEATURES\.walletLoginAllowed;/);
  const inits = app.match(/auth\.init\(\)/g) ?? [];
  assert.equal(inits.length, 1, "one call");
  assert.match(app, /if \(signInHere\) auth\.init\(\);/);
  assert.equal(FEATURES.walletLoginAllowed, false);
});
