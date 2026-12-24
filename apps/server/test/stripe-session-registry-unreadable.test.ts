/**
 * The record of paid sessions already taken, present but unreadable: nothing is fulfilled or
 * charged on a guess, and the only copy is never written over.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import http from "node:http";
import https from "node:https";
import { Hono } from "hono";

process.chdir(mkdtempSync(join(tmpdir(), "woco-session-registry-")));
process.env.EMAIL_HASH_SECRET ??= "0".repeat(64);
process.env.FEED_PRIVATE_KEY ??= "11".repeat(32);
process.env.PAYMENT_QUOTE_SECRET = "test-secret-session-registry-0123456789abcdef";
process.env.STRIPE_SECRET_KEY = "sk_test_route_suite_no_network";
delete process.env.STRIPE_WEBHOOK_SECRET;
delete process.env.STRIPE_WEBHOOK_SECRET_PLATFORM;
if (process.env.NODE_ENV === "production") delete process.env.NODE_ENV;
const refuse = () => { throw new Error("no network in this suite"); };
globalThis.fetch = refuse as unknown as typeof fetch;
(http as unknown as Record<string, unknown>)["request"] = refuse;
(https as unknown as Record<string, unknown>)["request"] = refuse;

const FILE = join(".data", "consumed-stripe-sessions.json");
const { liveProvenanceReads } = await import("../src/lib/stripe/checkout-provenance-live.js");
const { signCheckoutTag } = await import("../src/lib/stripe/checkout-provenance.js");
const { stripeRoutes } = await import("../src/routes/stripe.js");
const { getSale } = await import("../src/lib/stripe/ticket-sales.js");
const app = new Hono();
app.route("/api/stripe", stripeRoutes);
liveProvenanceReads.chargeFeeForPaymentIntent = async () => ({ requested: true, feeId: "fee_1" });
liveProvenanceReads.retrievePlatformFee = async () => ({ amount: 100, account: "acct_1" });

/** A fresh copy of the registry, as after a restart. */
let boot = 0;
const load = () => import(`../src/lib/stripe/session-registry.js?boot=${++boot}`) as Promise<typeof import("../src/lib/stripe/session-registry.js")>;

test("no file is a first run; a session is taken once, across a restart too", async () => {
  const first = await load();
  assert.deepEqual(first.sessionRegistryHealth(), { ok: true, unreadable: false });
  assert.equal(first.checkAndConsumeSession("cs_old"), true);
  assert.equal(first.checkAndConsumeSession("cs_old"), false);
  assert.equal((await load()).checkAndConsumeSession("cs_old"), false);
});

for (const [what, bytes] of [["torn", '["cs_old","cs_'], ["empty", ""], ["another shape", '{"cs_old":true}'], ["a list of something else", '["cs_old",7]']] as const) {
  test(`${what}: neither answer is given, and the file is left as it is`, async () => {
    mkdirSync(".data", { recursive: true });
    writeFileSync(FILE, bytes);
    const m = await load();
    assert.deepEqual(m.sessionRegistryHealth(), { ok: false, unreadable: true });
    assert.throws(() => m.checkAndConsumeSession("cs_old"), /unreadable/);
    assert.throws(() => m.checkAndConsumeSession("cs_new"), /unreadable/);
    assert.equal(readFileSync(FILE, "utf-8"), bytes);
  });
}

test("the webhook leaves a paid session for Stripe to redeliver", async () => {
  writeFileSync(FILE, '["cs_old","cs_');
  const metadata: Record<string, string> = { eventId: "e", seriesId: "s", quantity: "1", claimerEmail: "buyer@example.com", connectedAccountId: "acct_1" };
  const tag = signCheckoutTag({ account: "acct_1", currency: "gbp", amountSubtotal: 2100, amountTotal: 2100, applicationFee: 100, metadata });
  const session = { id: "cs_old", payment_status: "paid", payment_intent: "pi_old", client_reference_id: tag, currency: "gbp", amount_subtotal: 2100, amount_total: 2100, metadata };
  const hook = await app.request("/api/stripe/webhook", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: "evt_1", type: "checkout.session.completed", created: 1_800_000_000, account: "acct_1", data: Object.fromEntries([["object", session]]) }),
  });
  assert.equal(hook.status, 503);
  assert.equal(await hook.text(), "Session record unavailable");
  assert.equal(getSale("cs_old"), undefined, "nothing began");
  assert.equal(readFileSync(FILE, "utf-8"), '["cs_old","cs_');
});

test("checkout refuses on it before Stripe is asked for a session, and health reports it", () => {
  const route = readFileSync(new URL("../src/routes/stripe.ts", import.meta.url), "utf-8");
  const refusal = route.indexOf("[stripe/create-checkout] refused: the consumed-session record is unreadable");
  assert.ok(refusal > 0 && refusal < route.indexOf("s.checkout.sessions.create("));
  assert.match(route.slice(refusal, refusal + 160), /SALES_PAUSED \}, 503/);
  assert.match(readFileSync(new URL("../src/index.ts", import.meta.url), "utf-8"), /stripeSessions: sessionRegistryHealth\(\)/);
});
