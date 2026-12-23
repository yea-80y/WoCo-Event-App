/**
 * A buyer's address corrected by the organiser (lib/ticket-hold/contact.ts): sealed to the
 * organiser for their list and messages, on the Stripe payment for WoCo's own emails, and
 * only a hash on this server. Real seals and the real sale store.
 *
 * MUTATION: use the Stripe copy without checking its hash, fall back to the typed address, skip one copy when the other
 * fails, bind the seal to less than the order, keep the box at erasure, or serve it for a
 * ticket that has left the sale, and a case below goes red.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deriveXWingKeypairFromSeed } from "@woco/shared/crypto/xwing";
import { openBoxJson, orderContactSealContext } from "@woco/shared/crypto/sealed-box";

process.chdir(mkdtempSync(join(tmpdir(), "woco-order-contact-")));
const sales = await import("../src/lib/stripe/ticket-sales.js");
const { correctContact, currentBuyerEmail } = await import("../src/lib/ticket-hold/contact.js");
type Deps = Parameters<typeof correctContact>[2];
type Reads = Parameters<typeof currentBuyerEmail>[2];

const EV = "0x" + "ab".repeat(32);
const KEY = "42161:0x" + "c1".repeat(20);
const ROOT = "d".repeat(64);
const organiser = deriveXWingKeypairFromSeed("07".repeat(32));
const hashEmail = (e: string) => `h(${e.toLowerCase()})`;
const onDisk = () => readFileSync(join(process.cwd(), ".data", "ticket-sales.json"), "utf-8");

let n = 0;
function sale(orderRef: string | undefined = `0x${ROOT}`): string {
  const id = `cs_${++n}`;
  sales.recordSaleStub({ sessionId: id, paymentIntentId: `pi_${n}`, connectedAccountId: "acct_1", eventId: "e1", seriesId: "s1", quantity: 2, amountTotal: 1, currency: "gbp" });
  sales.recordSaleSlots(id, `0x${n.toString(16).padStart(64, "0")}`, KEY, [0, 1], orderRef);
  return id;
}
const eventOf = (id: string) => sales.getSale(id)!.onChainEventId!;
function deps(over: Partial<Deps> = {}) {
  const stripe: string[][] = [];
  const d: Deps = {
    getSale: sales.getSale, setSaleContact: sales.setSaleContact, hashEmail, orderKeyRef: async () => "ref", fetchOrderKey: async () => organiser.publicKey,
    setPaymentContact: async (s, e) => void stripe.push([s.paymentIntentId, s.connectedAccountId, e]), now: () => 0, ...over,
  };
  return { d, stripe };
}
const quiet = async (f: () => Promise<unknown>) => {
  const said: string[] = [];
  const was = console.error;
  console.error = (...a: unknown[]) => void said.push(a.join(" "));
  try { await f(); } finally { console.error = was; }
  return said.join("\n");
};

test("the organiser can open it, for this order alone; Stripe has it; our disk does not", async () => {
  const id = sale();
  const { d, stripe } = deps();
  await correctContact(id, "right@example.com", d);
  assert.deepEqual(stripe, [[`pi_${n}`, "acct_1", "right@example.com"]]);
  const got = sales.slotContacts(eventOf(id), KEY);
  assert.deepEqual([...got.keys()], [0, 1]);
  assert.equal(got.get(0)!.root, ROOT);
  const box = got.get(0)!.box;
  assert.deepEqual(await openBoxJson(organiser.secretKey, box, orderContactSealContext("e1", "s1", ROOT)), { v: 1, email: "right@example.com" });
  await assert.rejects(async () => openBoxJson(organiser.secretKey, box, orderContactSealContext("e1", "s1", "e".repeat(64))));
  await assert.rejects(async () => openBoxJson(organiser.secretKey, box, orderContactSealContext("e1", "s2", ROOT)));
  assert.equal(onDisk().replace(hashEmail("right@example.com"), "").includes("right@example.com"), false);
  await correctContact(id, "Right@example.com", d);
  assert.equal(stripe.length, 1, "the same address again: nothing to do");
});

test("one copy failing never costs the other, and nothing said names the address", async () => {
  const a = sale(), b = sale();
  const noSeal = deps({ orderKeyRef: async () => { throw new Error("right@example.com"); } });
  const noStripe = deps({ setPaymentContact: async () => { throw new Error("right@example.com"); } });
  const said = await quiet(async () => {
    await correctContact(a, "right@example.com", noSeal.d);
    await correctContact(b, "right@example.com", noStripe.d);
  });
  assert.equal(noSeal.stripe.length, 1);
  assert.equal(sales.getSale(a)!.contact!.box, undefined);
  assert.ok(sales.getSale(b)!.contact!.box);
  assert.doesNotMatch(said, /example\.com/);
  await correctContact(a, "right@example.com", deps().d);
  assert.ok(sales.getSale(a)!.contact!.box, "a later send makes the missing copy");
  const box = sales.getSale(b)!.contact!.box;
  const again = deps({ orderKeyRef: async () => assert.fail("already sealed: not again") });
  await correctContact(b, "right@example.com", again.d);
  assert.equal(sales.getSale(b)!.contact!.box, box, "the copy already made is kept");
  const c = sale();
  await correctContact(c, "wrong@example.com", deps().d);
  await quiet(() => correctContact(c, "right@example.com", deps({ orderKeyRef: async () => null, setPaymentContact: async () => { throw new Error("x"); } }).d));
  assert.deepEqual(Object.keys(sales.getSale(c)!.contact!).sort(), ["at", "toHash"], "never the previous address's copies");
  assert.equal(again.stripe.length, 1, "the payment's too");
});

test("WoCo writes to the corrected address only while it is the one recorded", async () => {
  const id = sale();
  const reads = (inStripe: string | null): Reads => ({ getSale: sales.getSale, hashEmail, paymentContact: async () => inStripe, checkoutEmail: async () => "typed@example.com" });
  assert.equal(await currentBuyerEmail(id, "acct_1", { ...reads("x"), paymentContact: async () => assert.fail("nothing was corrected: not asked") }), "typed@example.com");
  await correctContact(id, "right@example.com", deps().d);
  assert.equal(await currentBuyerEmail(id, "acct_1", reads("right@example.com")), "right@example.com");
  const said = await quiet(async () => {
    assert.equal(await currentBuyerEmail(id, "acct_1", reads("someone@else.example")), null, "edited in Stripe: neither theirs nor the wrong one");
    assert.equal(await currentBuyerEmail(id, "acct_1", reads(null)), null);
  });
  assert.doesNotMatch(said, /example/);
  assert.equal(await currentBuyerEmail("cs_unknown", "acct_1", reads(null)), "typed@example.com");
  await assert.rejects(currentBuyerEmail(id, "acct_1", { ...reads(null), paymentContact: async () => { throw new Error("stripe down"); } }), /stripe down/);
});

test("erased with the order: the sealed address goes from disk, and refund news still reaches the buyer", async () => {
  const id = sale();
  await correctContact(id, "right@example.com", deps().d);
  const enc = (sales.getSale(id)!.contact!.box as unknown as { enc: string }).enc;
  assert.ok(onDisk().includes(enc));
  const file = join(process.cwd(), ".data");
  chmodSync(file, 0o500);
  await quiet(async () => assert.throws(() => sales.dropSaleContactBox(id), /could not be removed/));
  chmodSync(file, 0o700);
  assert.ok(sales.getSale(id)!.contact!.box, "a removal that did not reach disk is tried again");
  sales.dropSaleContactBox(id);
  assert.equal(onDisk().includes(enc), false);
  assert.equal(sales.slotContacts(eventOf(id), KEY).size, 0);
  assert.equal(await currentBuyerEmail(id, "acct_1", { getSale: sales.getSale, hashEmail, paymentContact: async () => "right@example.com", checkoutEmail: async () => "typed@example.com" }), "right@example.com");
});

test("a ticket sold on is not shown with the first buyer's address", async () => {
  const id = sale();
  await correctContact(id, "right@example.com", deps().d);
  sales.recordSaleStub({ sessionId: "cs_next", paymentIntentId: "pi_next", connectedAccountId: "acct_1", eventId: "e1", seriesId: "s1", quantity: 1, amountTotal: 1, currency: "gbp" });
  assert.ok(sales.moveSaleSlot({ onChainEventId: eventOf(id), contract: KEY, slot: 0, fromSession: id, toSession: "cs_next", toOwner: "0x" + "b2".repeat(20) }));
  assert.deepEqual([...sales.slotContacts(eventOf(id), KEY).keys()], [1]);
});
