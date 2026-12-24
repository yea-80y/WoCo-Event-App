/** The resale worker's live wiring, over a stubbed Stripe: what is asked, on whose account, and which sale and ticket are read. */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
process.chdir(mkdtempSync(join(tmpdir(), "woco-resale-worker-live-")));
mkdirSync(join(process.cwd(), ".data"), { recursive: true });
process.env.STRIPE_SECRET_KEY = "sk_test_stub";
process.env.PAYMENT_QUOTE_SECRET = "test-secret-resale-live-0123456789abcdef";
process.env.EMAIL_HASH_SECRET = "test-secret-resale-live-0123456789abcdef";
const { getStripe } = await import("../src/lib/stripe/client.js");
const { liveWorkerDeps: live } = await import("../src/lib/resale/worker-live.js");
const { resaleMarkOn, resaleRefundMetadata } = await import("../src/lib/resale/refund-mark.js");
const sales = await import("../src/lib/stripe/ticket-sales.js");
const checkins = await import("../src/lib/checkin/store.js");
type Row = import("../src/lib/resale/resales.js").Resale;

const s = getStripe() as unknown as Record<string, Record<string, unknown>>;
const row = { eventId: "ev", seriesId: "s1", slot: 4, seller: { sessionId: "cs_1" }, buyer: { sessionId: "cs_2" } } as Row;

test("a refund is made on the organiser's account, marked, and gives our fee back only to a buyer", async () => {
  for (const [kind, fee] of [["seller", false], ["unwind", true]] as const) {
    let asked: [Record<string, unknown>, unknown] | undefined;
    s.refunds!.create = async (...a: [Record<string, unknown>, unknown]) => { asked = a; return { id: "re_1", status: "pending" }; };
    assert.deepEqual(await live.refund({ kind, resaleId: "r1", paymentIntentId: "pi_1", amount: 2000 }, "acct_1", "key_1"), { id: "re_1", status: "pending" });
    const [params, opts] = asked!;
    assert.deepEqual([params.payment_intent, params.amount, params.refund_application_fee], ["pi_1", 2000, fee]);
    assert.deepEqual(opts, { stripeAccount: "acct_1", idempotencyKey: "key_1" });
    assert.deepEqual(resaleMarkOn({ amount: 2000, status: "pending", payment_intent: "pi_1", metadata: params.metadata as Record<string, string> }), { kind, resaleId: "r1", verified: true });
    assert.equal("sessionId" in (params.metadata as object), false, "the unfilled-ticket retry would take it for its own");
  }
});

test("a refund Stripe refuses is the worker's to handle", async () => {
  s.refunds!.create = async () => { throw new Error("insufficient"); };
  await assert.rejects(live.refund({ kind: "seller", resaleId: "r1", paymentIntentId: "pi_1", amount: 1 }, "acct_1", "k"), /insufficient/);
});

test("refunds and disputes are read whole, with why one failed and whose it is", async () => {
  const asked: unknown[] = [];
  const list = (rows: object[]) => (...a: unknown[]) => { asked.push(a); return (async function* () { yield* rows; })(); };
  s.refunds!.list = list([
    { id: "re_1", amount: 2000, status: "failed", failure_reason: "expired_or_canceled_card", payment_intent: "pi_1", metadata: resaleRefundMetadata({ kind: "seller", resaleId: "r1", paymentIntentId: "pi_1", amount: 2000 }) },
    { id: "re_2", amount: 5, status: "succeeded", payment_intent: "pi_1", metadata: {} },
  ]);
  s.disputes!.list = list([{ status: "lost", amount: 4200, currency: "gbp" }]);
  assert.deepEqual(await live.refunds("ch_1", "acct_1"), [
    { id: "re_1", amount: 2000, status: "failed", failureReason: "expired_or_canceled_card", mark: { kind: "seller", resaleId: "r1", verified: true } },
    { id: "re_2", amount: 5, status: "succeeded", failureReason: null, mark: undefined },
  ]);
  assert.deepEqual(await live.disputes("ch_1", "acct_1"), [{ status: "lost", amount: 4200 }]);
  for (const a of asked) assert.deepEqual(a, [{ charge: "ch_1", limit: 100 }, { stripeAccount: "acct_1" }]);
});

test("sold on means the seller's record says it went to THIS buyer", () => {
  const minted = "0x" + "ab".repeat(32);
  const stub = { connectedAccountId: "acct_1", eventId: "ev", seriesId: "s1", amountTotal: 4200, currency: "gbp", quantity: 1 };
  for (const n of [1, 2]) sales.recordSaleStub({ ...stub, sessionId: `cs_${n}`, paymentIntentId: `pi_${n}` });
  sales.recordSaleSlots("cs_1", minted, "c1", [4, 5]);
  assert.equal(live.soldOn(row), false);
  assert.equal(sales.moveSaleSlot({ onChainEventId: minted, contract: "c1", slot: 4, fromSession: "cs_1", toSession: "cs_2", toOwner: "0x" + "11".repeat(20) }), true);
  assert.equal(live.soldOn(row), true);
  assert.equal(live.soldOn({ ...row, buyer: { ...row.buyer, sessionId: "cs_3" } }), false);
  assert.equal(live.soldOn({ ...row, slot: 5 }), false);
});

test("a ticket's admissions are its own: slot 4 is ticket 5 of its type", () => {
  const at = "2026-12-24T12:00:00.000Z";
  for (const [seriesId, edition] of [["s1", 5], ["s1", 4], ["s2", 5]] as const) checkins.claimCheckin("ev", { seriesId, edition, at, deviceId: "device-1234", method: "scan", claimId: `c-${seriesId}-${edition}` });
  assert.deepEqual(live.checkins(row).map((c) => [c.seriesId, c.edition]), [["s1", 5]]);
});
