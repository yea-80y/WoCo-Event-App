/**
 * Pay never goes to checkout without a hold while the server cannot count the tickets
 * (SUPPLY_UNKNOWN). Found by the 12-07 sign-off review: the pause was cleared when a
 * retry STARTED, so a second Pay click during that request (or any click during the
 * first one) read "not paused" and went to Stripe with no hold.
 *
 *  - the rules (`claim/hold-gate.ts`): only an answer moves the pause; Pay waits for the
 *    request in flight, and one started meanwhile, but never for ever;
 *  - the wiring (source, as other Svelte wiring tests here): the hook sets the pause in
 *    the answer only and keeps it through a retry; ClaimButton waits before it reads it.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { SUPPLY_UNKNOWN } from "@woco/shared/event/reservation";
import { pausedAfter, settleWithin } from "../src/lib/attendee/events/claim/hold-gate.js";

const src = (p: string) => readFileSync(fileURLToPath(new URL(p, import.meta.url)), "utf8");

test("only a SUPPLY_UNKNOWN answer pauses; any other answer clears it", () => {
  assert.equal(pausedAfter({ ok: false, code: SUPPLY_UNKNOWN }), true);
  assert.equal(pausedAfter({ ok: true }), false);
  assert.equal(pausedAfter({ ok: false }), false, "sold out is not a pause");
  assert.equal(pausedAfter({ ok: false, code: "PRIVACY_NOTICE_REQUIRED" }), false);
});

test("Pay waits for the request in flight, and for one started while it waited", async () => {
  const order: string[] = [];
  let inflight: Promise<void> | null = null;
  const start = (name: string, ms: number, then?: () => void) => {
    const p: Promise<void> = new Promise<void>((r) => setTimeout(r, ms)).then(() => { order.push(name); then?.(); });
    inflight = p;
    void p.finally(() => { if (inflight === p) inflight = null; });
  };
  start("first", 20, () => start("second", 20));
  assert.equal(await settleWithin(() => inflight, 1_000), true);
  assert.deepEqual(order, ["first", "second"]);
  assert.equal(await settleWithin(() => null, 1_000), true, "nothing in flight: no wait");
});

test("a request that never answers holds Pay only up to the limit", async () => {
  const hung = new Promise<void>(() => {});
  const t = Date.now();
  assert.equal(await settleWithin(() => hung, 50), false);
  assert.ok(Date.now() - t < 1_000);
});

test("a request that fails still settles (the pause is left as it was)", async () => {
  const failed = Promise.reject(new Error("offline"));
  failed.catch(() => {});
  let inflight: Promise<unknown> | null = failed;
  void failed.catch(() => {}).finally(() => { inflight = null; });
  assert.equal(await settleWithin(() => inflight, 1_000), true);
});

test("wiring: the hook moves the pause only on an answer and keeps it through a retry", () => {
  const hook = src("../src/lib/attendee/events/claim/useReservation.svelte.ts");
  const writes = hook.match(/(?<!let )\bpaused = [^;]+;/g) ?? [];
  assert.deepEqual(writes, ["paused = pausedAfter(res);"], "set from the answer, nowhere else");
  assert.match(hook, /let paused = \$state\(false\);/);
  assert.match(hook, /inflight = request;/);
  assert.ok(hook.indexOf("retry(): void") > 0, "retry is still there");
});

test("wiring: Pay waits for the hold request before it reads the pause, before any checkout", () => {
  const button = src("../src/lib/attendee/events/ClaimButton.svelte");
  const pay = button.slice(button.indexOf("async function handleStripeCheckout"));
  const intent = pay.indexOf("intentToCheckout = true");
  const flush = pay.indexOf("await tick()");
  const waits = pay.indexOf("await reservationHook.settled()");
  const reads = pay.indexOf("if (reservationHook.paused)");
  const checkout = pay.indexOf("createCheckoutSession(");
  // The click that asks for the first hold: its effect must have sent the request
  // before Pay looks for one in flight (Svelte runs effects after the handler).
  assert.ok(intent >= 0 && flush > intent, "flushes the hold request the click started");
  assert.ok(waits > flush, "then waits");
  assert.ok(reads > waits, "reads the pause after waiting");
  assert.ok(checkout > reads, "before checkout");
});
