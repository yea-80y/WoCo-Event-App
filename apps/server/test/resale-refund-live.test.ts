/**
 * The two live readers of a charge's refunds, over a stubbed Stripe list: that the resale mark
 * reaches the sums. The sums themselves are tested with fakes.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
process.chdir(mkdtempSync(join(tmpdir(), "woco-resale-live-")));
process.env.STRIPE_SECRET_KEY = "sk_test_stub";
process.env.PAYMENT_QUOTE_SECRET = "test-secret-resale-live-0123456789abcdef";
process.env.EMAIL_HASH_SECRET = "test-secret-resale-live-0123456789abcdef";
const { getStripe } = await import("../src/lib/stripe/client.js");
const { resaleRefundMetadata } = await import("../src/lib/resale/refund-mark.js");
const { liveSaleRefundReads } = await import("../src/lib/stripe/sale-refunds-live.js");
const { liveCancellationRefundDeps } = await import("../src/lib/stripe/cancellation-refunds-live.js");
const sales = await import("../src/lib/stripe/ticket-sales.js");

const mark = (kind: "seller" | "unwind", resaleId: string, amount: number) => resaleRefundMetadata({ kind, resaleId, paymentIntentId: "pi_1", amount });
const refund = (over: object) => ({ amount: 2000, status: "succeeded", payment_intent: "pi_1", metadata: {}, ...over });
const asked: unknown[] = [];
(getStripe().refunds as unknown as { list: unknown }).list = (params: unknown, opts: unknown) => {
  asked.push([params, opts]);
  return (async function* () {
    yield refund({ metadata: {} });
    yield refund({ metadata: mark("seller", "r1", 2000) });
    yield refund({ amount: 2100, status: "pending", pending_reason: "insufficient_funds", metadata: mark("unwind", "r2", 2100) });
    // Signed for another amount: the organiser's own refund, whatever it says.
    yield refund({ amount: 500, metadata: mark("seller", "r3", 2000) });
  })();
};

test("each refund keeps its own mark, and one that does not verify has none", async () => {
  const kinds = [undefined, "seller", "unwind", undefined];
  const forSale = await liveSaleRefundReads.refundsForCharge("ch_1", "acct_1");
  assert.deepEqual(forSale.map((r) => [r.amount, r.status, r.resale]), [[2000, "succeeded", kinds[0]], [2000, "succeeded", kinds[1]], [2100, "pending", kinds[2]], [500, "succeeded", kinds[3]]]);
  const forCancel = await liveCancellationRefundDeps.refundsForCharge("ch_1", "acct_1");
  assert.deepEqual(forCancel.map((r) => r.resale), kinds);
  assert.equal(forCancel[2]!.pendingReason, "insufficient_funds");
  for (const a of asked) assert.deepEqual(a, [{ charge: "ch_1", limit: 100 }, { stripeAccount: "acct_1" }]);
});

test("how many tickets a buyer sold on, and still has, comes from the sale record", () => {
  const stub = { connectedAccountId: "acct_1", eventId: "ev", seriesId: "s", amountTotal: 4200, currency: "gbp" };
  const minted = "0x" + "ab".repeat(32);
  for (const [n, quantity] of [[1, 3], [2, 1]] as const) sales.recordSaleStub({ ...stub, sessionId: `cs_${n}`, paymentIntentId: `pi_${n}`, quantity });
  sales.recordSaleSlots("cs_1", minted, "c1", [4, 5]);
  assert.deepEqual(liveCancellationRefundDeps.soldOn("cs_1"), { quantity: 3, released: 0, live: 2 });
  sales.recordSaleSlots("cs_2", minted, "c1", [9]);
  assert.equal(sales.moveSaleSlot({ onChainEventId: minted, contract: "c1", slot: 4, fromSession: "cs_1", toSession: "cs_2", toOwner: "0x" + "11".repeat(20) }), true);
  assert.deepEqual(liveCancellationRefundDeps.soldOn("cs_1"), { quantity: 3, released: 1, live: 1 });
  assert.equal(liveCancellationRefundDeps.soldOn("cs_none"), undefined);
});
