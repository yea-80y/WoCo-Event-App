/**
 * Paying by card never opens a wallet. A checkout is signed only when the
 * buyer's purchase links to their account, and ClaimButton decides that from
 * `auth.isAuthenticated`: a session key already on the device. A wallet login
 * with no session key used to get a signature popup in place of Stripe.
 *
 * The transport is run for real against fakes; ClaimButton and stripe.ts are
 * checked as text, since they import a runes module this suite cannot execute.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { sendCheckout, type CheckoutIo } from "../src/lib/api/checkout-request.js";

function fakeIo() {
  const calls: { signed: Array<{ path: string; body: unknown }>; plain: Array<{ url: string; init: RequestInit }> } = {
    signed: [],
    plain: [],
  };
  const io: CheckoutIo = {
    apiBase: "https://api.test",
    async authPost(path, body) {
      calls.signed.push({ path, body });
      return { ok: true, url: "https://stripe.test/signed" };
    },
    async fetch(url, init) {
      calls.plain.push({ url, init });
      return { json: async () => ({ ok: true, url: "https://stripe.test/guest" }) };
    },
  };
  return { io, calls };
}

const BODY = { eventId: "ev", seriesId: "s1", claimerEmail: "buyer@example.com" };

test("not linked: a plain request, no session headers, nothing signed", async () => {
  const { io, calls } = fakeIo();
  const r = await sendCheckout("/api/stripe/create-checkout", BODY, false, io);
  assert.equal(r.url, "https://stripe.test/guest");
  assert.equal(calls.signed.length, 0, "signing would mint a session: a wallet popup");
  assert.equal(calls.plain.length, 1);
  assert.equal(calls.plain[0]!.url, "https://api.test/api/stripe/create-checkout");
  const headers = calls.plain[0]!.init.headers as Record<string, string>;
  assert.deepEqual(Object.keys(headers).filter((h) => /^x-session/i.test(h)), []);
  assert.deepEqual(JSON.parse(calls.plain[0]!.init.body as string), BODY);
});

test("linked: the request is signed so the server binds the verified account", async () => {
  const { io, calls } = fakeIo();
  const r = await sendCheckout("/api/stripe/create-checkout", BODY, true, io);
  assert.equal(r.url, "https://stripe.test/signed");
  assert.equal(calls.plain.length, 0);
  assert.deepEqual(calls.signed, [{ path: "/api/stripe/create-checkout", body: BODY }]);
});

const SRC = new URL("../src/lib/", import.meta.url).pathname;
const read = (rel: string) => readFileSync(SRC + rel, "utf8");

test("createCheckoutSession takes the decision from its caller, never from who is signed in", () => {
  const stripe = read("api/stripe.ts");
  const start = stripe.indexOf("export async function createCheckoutSession");
  const end = stripe.indexOf("\nexport ", start + 1);
  const fn = stripe.slice(start, end);
  assert.ok(start >= 0 && end > start);
  assert.doesNotMatch(fn, /auth\.is(Connected|Authenticated)/);
  assert.match(fn, /sendCheckout\([^)]*params\.linkAccount/);
});

test("ClaimButton links only with a session key on the device, and asks every buyer for an email", () => {
  const claim = read("attendee/events/ClaimButton.svelte");
  assert.match(claim, /const linked = \$derived\(auth\.isAuthenticated\)/);
  assert.match(claim, /linkAccount,\s*\n\s*\}\);/, "the Pay click passes its own decision");
  // Signed in or not, the ticket's QR reaches the buyer only by email (owner, 2026-12-02).
  assert.doesNotMatch(claim, /canUseAccount=/, "the order form is never told the account stands in");
  assert.doesNotMatch(claim, /canUseAccount: (?!false)/);
  // Hidden only while the signed-out sign-in step is on screen; "Continue as guest" brings it back (slice 3c PR 3).
  assert.match(claim, /showEmailInput=\{!hasEmailField && !signInStep\}/);
  assert.match(claim, /if \(!email\) \{\s*\/\/[^\n]*\n\s*error = "Please enter an email address to continue\.";\s*return;/, "Pay refuses any order with no email");
  assert.match(claim, /return fieldsFilled && \(hasEmailField \|\| stripeEmail\.trim\(\)\.length > 0\);/);
  const connectedUses = claim.split("\n").filter((l) => l.includes("auth.isConnected"));
  assert.ok(
    connectedUses.every((l) => l.includes("loginRequest.available")),
    "being signed in must not decide anything but copy: " + connectedUses.join(" | "),
  );
});

test("Pay never orders a number of tickets the buyer did not press it on", () => {
  const claim = read("attendee/events/ClaimButton.svelte");
  const start = claim.indexOf("async function handleStripeCheckout()");
  const fn = claim.slice(start, claim.indexOf("</script>", start));
  const at = (needle: string, from = 0) => {
    const i = fn.indexOf(needle, from);
    assert.ok(i >= 0, `missing: ${needle}`);
    return i;
  };
  // Both checks, and what they do: a buyer who left, or a changed number, STOPS the order.
  const checks = [...fn.matchAll(
    /if \(gone\) return;\s*(?:\/\/[^\n]*\n\s*)*if \(quantity !== clickedQuantity\) \{\s*error = QUANTITY_CHANGED;\s*return;\s*\}/g,
  )].map((m) => m.index);
  assert.equal(checks.length, 2, "one before the order, one before the automatic retry");
  const [first, second] = checks as [number, number];
  // Read at the click, before anything is waited for.
  assert.ok(at("const clickedQuantity = quantity;") < at("await "));
  // Checked after the last wait, and before anything is kept or sent.
  const send = at("await createCheckoutSession({");
  assert.ok(first > at("await holdingPrep;"));
  assert.ok(first < at("sessionStorage.setItem(STRIPE_FORM_KEY"));
  assert.doesNotMatch(fn.slice(first, send), /\bawait\b/, "no wait between the check and the order");
  // The one automatic retry (a replaced order key) is not a new click.
  assert.ok(second > at("await loadOrderKey(") && second < at("await handleStripeCheckout();"));
  // Leaving is noticed: a website page removes the button when the choice changes.
  assert.match(claim, /onDestroy\(\(\) => \{\s*gone = true;/);
  // And a buyer who left while Stripe's page was being made is not taken there.
  const leave = at("window.location.replace(url);");
  assert.match(fn.slice(send, leave), /linkAccount,\s*\}\);\s*(?:\/\/[^\n]*\n\s*)*if \(gone\) return;/, "asked first thing after the answer");
});

test("from the press until Stripe opens, the order cannot be changed", () => {
  const claim = read("attendee/events/ClaimButton.svelte");
  const start = claim.indexOf("async function handleStripeCheckout()");
  const fn = claim.slice(start, claim.indexOf("</script>", start));
  const between = (s: string, a: string, b: string) => {
    const i = s.indexOf(a);
    const j = s.indexOf(b, i);
    assert.ok(i >= 0 && j > i, `missing: ${a} ... ${b}`);
    return s.slice(i, j);
  };
  // Its own fields: the email boxes, the order form and the email choice.
  const locked = between(claim, '<fieldset class="pay-lock" disabled={stripeLoading}>', "</fieldset>");
  for (const part of ["<ReservationPill", "<OrderForm", "<StripePayPanel"]) assert.ok(locked.includes(part), part);
  // The page is told, and told again when the button goes, or its choice would stay locked for good.
  assert.match(claim, /\$effect\(\(\) => \{ onpaying\?\.\(stripeLoading\); \}\);/);
  assert.match(between(claim, "onDestroy(() => {", "});"), /clearTimeout\(leaveTimer\);\s*onpaying\?\.\(false\);/);
  assert.ok(claim.includes("const LEAVE_MS = 15_000;"));
  // Kept while the browser leaves for Stripe; given back when it comes Back, or never left.
  assert.match(fn, /leaving = true;\s*leaveTimer = setTimeout\(\(\) => \{ leaving = false; stripeLoading = false; \}, LEAVE_MS\);\s*window\.location\.replace\(url\);/);
  assert.match(fn, /finally \{\s*if \(!leaving\) stripeLoading = false;\s*\}\s*\}\s*$/);
  assert.match(claim, /if \(e\.persisted\) \{\s*clearTimeout\(leaveTimer\);\s*leaving = false;\s*stripeLoading = false;/);

  // Both pages lock every ticket choice, and hear it from every Pay button they carry.
  const noBox = "\n  .pay-lock { display: contents; }\n";
  assert.ok(claim.includes(noBox));
  for (const [file, lock, choice, told] of [
    ["attendee/events/EventDetail.svelte", '<fieldset class="pay-lock" disabled={payingSeries !== null}>', "ticketQty = { ...ticketQty", "onpaying={(p) => setPaying(s.seriesId, p)}"],
    ["components/site/EventPage.svelte", '<fieldset class="pay-lock" disabled={paying}>', "handleQtyChange(s, parseInt", "onpaying={(p) => { paying = p; }}"],
  ] as const) {
    const page = read(file);
    assert.ok(between(page, lock, "</fieldset>").includes(choice), `${file}: the count is inside the lock`);
    assert.ok(page.includes(noBox), file);
    const buttons = page.split("<ClaimButton").slice(1).map((b) => b.slice(0, b.indexOf("/>")));
    assert.equal(buttons.length, 2, file);
    for (const b of buttons) assert.ok(b.includes(told), file);
  }
  // The app page carries a Pay button per ticket type: only the one that was pressed gives the lock back.
  assert.match(
    read("attendee/events/EventDetail.svelte"),
    /function setPaying\(seriesId: string, paying: boolean\) \{\s*if \(paying\) payingSeries = seriesId;\s*else if \(payingSeries === seriesId\) payingSeries = null;\s*\}/,
  );
});

test("the return screen promises the passport only when the checkout it came from was linked", () => {
  const purchased = read("attendee/events/EventPurchased.svelte");
  assert.doesNotMatch(purchased, /auth\.isConnected/, "who is signed in now is not what was sent");
  assert.match(purchased, /\{#if _stash\.linked\}/);
  assert.match(purchased, /linked = parsed\.linked === true/);
});
