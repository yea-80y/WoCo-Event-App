/**
 * The webhook around an unfinished sale, end to end through Hono: a sale is marked and in hand
 * the moment it is taken, and none is taken while the server stops - it answers 503 with the
 * session unconsumed, so Stripe's next delivery is fulfilled.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import http from "node:http";
import https from "node:https";
import { Hono } from "hono";

process.chdir(mkdtempSync(join(tmpdir(), "woco-webhook-stopping-")));
process.env.EMAIL_HASH_SECRET ??= "0".repeat(64);
process.env.FEED_PRIVATE_KEY ??= "11".repeat(32);
process.env.PAYMENT_QUOTE_SECRET = "test-secret-webhook-stopping-0123456789abcdef";
process.env.STRIPE_SECRET_KEY = "sk_test_route_suite_no_network";
delete process.env.STRIPE_WEBHOOK_SECRET;
delete process.env.STRIPE_WEBHOOK_SECRET_PLATFORM;
if (process.env.NODE_ENV === "production") delete process.env.NODE_ENV;
const refuse = () => { throw new Error("no network in this suite"); };
globalThis.fetch = refuse as unknown as typeof fetch;
(http as unknown as Record<string, unknown>)["request"] = refuse;
(https as unknown as Record<string, unknown>)["request"] = refuse;

const { liveProvenanceReads } = await import("../src/lib/stripe/checkout-provenance-live.js");
const { signCheckoutTag } = await import("../src/lib/stripe/checkout-provenance.js");
const { stripeRoutes } = await import("../src/routes/stripe.js");
const flight = await import("../src/lib/stripe/in-flight.js");
const { getSale } = await import("../src/lib/stripe/ticket-sales.js");
const { getPendingRefund } = await import("../src/lib/stripe/pending-refunds.js");
const { liveUnfinishedSalesHealth, resolveUnfinishedSale } = await import("../src/lib/stripe/unfinished-sales-live.js");
const app = new Hono();
app.route("/api/stripe", stripeRoutes);

// Every session below is provably ours: our fee is on it and its tag verifies.
liveProvenanceReads.chargeFeeForPaymentIntent = async () => ({ requested: true, feeId: "fee_1" });
liveProvenanceReads.retrievePlatformFee = async () => ({ amount: 100, account: "acct_1" });

function pay(id: string, over: Record<string, string> = {}): Promise<Response> {
  const metadata: Record<string, string> = { eventId: "e", seriesId: "s", quantity: "1", claimerEmail: "buyer@example.com", connectedAccountId: "acct_1", ...over };
  const tag = signCheckoutTag({ account: "acct_1", currency: "gbp", amountSubtotal: 2100, amountTotal: 2100, applicationFee: 100, metadata });
  const session = { id, payment_status: "paid", payment_intent: `pi_${id}`, client_reference_id: tag, currency: "gbp", amount_subtotal: 2100, amount_total: 2100, metadata };
  const event = { id: `evt_${id}`, type: "checkout.session.completed", created: 1_800_000_000, account: "acct_1", data: Object.fromEntries([["object", session]]) };
  return app.request("/api/stripe/webhook", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(event) });
}
const onDisk = (id: string) => (JSON.parse(readFileSync(".data/ticket-sales.json", "utf-8")) as Record<string, { fulfilling?: boolean }>)[id];

test("while the server stops a paid sale is left for the next one, and that one takes it", async () => {
  flight.stopTakingSales();
  assert.equal((await pay("cs_stop")).status, 503);
  assert.equal(getSale("cs_stop"), undefined, "nothing began");
  flight.__resetForTests();
  assert.equal((await pay("cs_stop")).status, 200);
  assert.ok(getSale("cs_stop"), "the redelivery is not skipped as already processed");
  await flight.waitForFulfilments(20_000);
});

test("a sale is marked and in hand before Stripe is answered, and unmarked once its refund is on record", async () => {
  assert.equal((await pay("cs_a")).status, 200);
  assert.deepEqual([onDisk("cs_a")?.fulfilling, flight.isBeingFulfilled("cs_a"), liveUnfinishedSalesHealth().ok], [true, true, true]);
  assert.equal(resolveUnfinishedSale("cs_a", "op", "x"), "running");
  // Nothing is registered to mint and Stripe is unreachable: the refund is queued, which has its own alarm.
  assert.equal(await flight.waitForFulfilments(20_000), 0);
  assert.equal(getPendingRefund("cs_a")?.status, "pending");
  assert.deepEqual([getSale("cs_a")?.fulfilling, onDisk("cs_a")?.fulfilling], [undefined, undefined]);
});

test("a sale that ends with neither ticket nor refund stays marked and alarms", async () => {
  assert.equal((await pay("cs_nobody", { claimerEmail: "" })).status, 200);
  await flight.waitForFulfilments(20_000);
  assert.equal(liveUnfinishedSalesHealth().unfinished, 1);
  assert.equal(resolveUnfinishedSale("cs_nobody", "op", "refunded by hand"), "resolved");
  assert.equal(liveUnfinishedSalesHealth().ok, true);
  assert.equal(resolveUnfinishedSale("cs_nobody", "op", "again"), "none");
});

test("the shutdown takes no new sale first, saves its lists, then waits, and only then closes", () => {
  const src = readFileSync(new URL("../src/index.ts", import.meta.url), "utf-8");
  const body = src.slice(src.indexOf("function shutdown("), src.indexOf('process.on("SIGTERM"'));
  const at = ["stopTakingSales()", "flushPacing()", "void flushStoredAddresses()", "waitForFulfilments(SHUTDOWN_SALES_MS)", "server.close("].map((x) => body.indexOf(x));
  assert.ok(at.every((x, i) => x > 0 && (i === 0 || x > at[i - 1]!)), String(at));
});
