/**
 * The mark a resale puts on its refunds in Stripe. An organiser can edit metadata on their own
 * account, so only a mark we signed, on the refund it was signed for, may change what a buyer is
 * owed or quiet the part-refund alarm.
 */
import test from "node:test";
import assert from "node:assert/strict";
process.env.PAYMENT_QUOTE_SECRET = "test-secret-resale-mark-0123456789abcdef";
const { resaleMarkOn, resaleRefundMetadata, resaleRefunds } = await import("../src/lib/resale/refund-mark.js");

const refunds = (rs: Parameters<typeof resaleRefunds>[0], onRecord: Parameters<typeof resaleRefunds>[1] = () => undefined) => resaleRefunds(rs, onRecord);
const mark = (over = {}) => resaleRefundMetadata({ kind: "seller", resaleId: "r1", paymentIntentId: "pi_1", amount: 2000, ...over });
const refund = (over = {}) => ({ amount: 2000, status: "succeeded", payment_intent: "pi_1", metadata: mark(), ...over });

test("our own marks read back, whichever way Stripe gives the payment", () => {
  assert.deepEqual(refunds([
    refund(),
    refund({ payment_intent: { id: "pi_1" }, metadata: mark({ resaleId: "r.2" }) }),
    refund({ metadata: mark({ kind: "unwind" }) }),
  ]), ["seller", "seller", "unwind"]);
});

test("a mark we did not sign for this refund is an ordinary refund", () => {
  const signed = Object.values(mark())[0]!;
  for (const [what, r] of Object.entries({
    "no metadata": refund({ metadata: null }),
    "another key": refund({ metadata: { sessionId: "cs_1" } }),
    "typed by hand": refund({ metadata: { woco_resale_seller: "r1" } }),
    "no resale id": refund({ metadata: { woco_resale_seller: signed.slice(2) } }),
    "another resale": refund({ metadata: { woco_resale_seller: signed.replace("r1.", "r9.") } }),
    "the other kind": refund({ metadata: { woco_resale_unwind: signed } }),
    "another amount": refund({ amount: 2100 }),
    "another payment": refund({ payment_intent: "pi_2" }),
    "no payment": refund({ payment_intent: null }),
  })) assert.deepEqual(refunds([r]), [undefined], what);
});

test("one resale counts once: a copied mark is ordinary, a retry after a failure is not a copy", () => {
  assert.deepEqual(refunds([refund(), refund()]), ["seller", undefined]);
  assert.deepEqual(refunds([refund({ status: "failed" }), refund(), refund({ status: "canceled" })]), ["seller", "seller", "seller"]);
});

test("without the key a mark cannot be read either way, so the read fails rather than guesses", () => {
  const kept = process.env.PAYMENT_QUOTE_SECRET, r = refund();
  delete process.env.PAYMENT_QUOTE_SECRET;
  try {
    assert.throws(() => refunds([r]), /PAYMENT_QUOTE_SECRET/);
  } finally {
    process.env.PAYMENT_QUOTE_SECRET = kept;
  }
});

test("a refund on record needs no mark, and beats a copy of one", () => {
  const onRecord = (id: string) => (id === "re_1" ? { kind: "seller" as const, resaleId: "r1" } : undefined);
  assert.deepEqual(refunds([refund({ id: "re_2" }), refund({ id: "re_1", metadata: null })], onRecord), [undefined, "seller"]);
  assert.deepEqual(refunds([refund({ id: "re_2" }), refund({ id: "re_1", status: "failed" })], onRecord), ["seller", "seller"], "the retry of one that failed");
});

test("a mark that does not verify still says which resale it names, and that it does not", () => {
  assert.deepEqual(resaleMarkOn(refund()), { kind: "seller", resaleId: "r1", verified: true });
  assert.deepEqual(resaleMarkOn(refund({ amount: 1 })), { kind: "seller", resaleId: "r1", verified: false });
  assert.deepEqual(resaleMarkOn(refund({ payment_intent: null })), { kind: "seller", resaleId: "r1", verified: false });
  assert.equal(resaleMarkOn(refund({ metadata: {} })), undefined);
});
