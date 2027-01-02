/**
 * Whose order a slot's is while its ticket is on the way to a buyer (lib/ticket-move/slot-orders.ts). Read with the code the
 * ledger has: the seller's order under the buyer's code would put the seller's name on a door list, and let them in by it.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const here = new URL("../src/", import.meta.url);
process.chdir(mkdtempSync(join(tmpdir(), "woco-slot-orders-")));
const { slotOrders } = await import("../src/lib/ticket-move/slot-orders.js");
const moves = await import("../src/lib/ticket-move/store.js");
const sales = await import("../src/lib/stripe/ticket-sales.js");

const EV = "0x" + "ab".repeat(32), LEDGER = { chainId: 42161, address: "0x" + "C1".repeat(20), version: "ledger2" as const }, KEY = `42161:${LEDGER.address}`;
const [SELLER, BUYER, NEXT] = ["a1", "b2", "c3"].map((x) => "0x" + x.repeat(20)) as [string, string, string];
const ref = (x: string) => x.repeat(32);
function sale(sessionId: string, slots: number[], orderRef: string): void {
  sales.recordSaleStub({ sessionId, paymentIntentId: `pi_${sessionId}`, connectedAccountId: "acct_1", eventId: "ev", seriesId: "s", quantity: 1, amountTotal: 1000, currency: "GBP" });
  sales.recordSaleSlots(sessionId, EV, KEY, slots, orderRef, undefined, slots.map(() => SELLER));
}
const move = (slot: number, over: Record<string, unknown> = {}) => moves.createMove({
  eventId: "ev", seriesId: "s", onChainEventId: EV, contract: LEDGER, slot, fromOwner: SELLER, toOwner: BUYER, fromSession: "cs_1", toSession: "cs_2", qr: "q", ...over,
} as never)!;
const seen = (id = EV, key = KEY) => Object.fromEntries(slotOrders(id, key, "ev"));

test("a ticket on its way to a buyer: the seller's order only while the ledger has the seller's code", () => {
  sale("cs_1", [4, 5, 6], ref("aa"));
  sale("cs_2", [], ref("bb"));
  sale("cs_3", [], ref("cc"));
  assert.deepEqual(seen(), {});
  const m = move(4);
  move(5, { toSession: "cs_1" });
  move(6, { onChainEventId: "0x" + "cd".repeat(32) });
  move(6, { contract: { ...LEDGER, address: "0x" + "c2".repeat(20) } });
  const going = { 4: { owner: SELLER, root: ref("aa") } };
  assert.deepEqual(seen(), going, "a replacement stays its person's; another event's or ledger's is not this one's");
  assert.deepEqual(seen(EV.toUpperCase().replace("0X", "0x"), KEY.toLowerCase()), going);

  const settle = (toOwner: string, fromSession: string, toSession: string) => assert.ok(sales.moveSaleSlot({ onChainEventId: EV, contract: KEY, slot: 4, fromSession, toSession, toOwner }));
  settle(BUYER, "cs_1", "cs_2");
  assert.deepEqual(seen(), { 4: { owner: BUYER, root: ref("bb") } }, "on record, and not delivered yet: the buyer's");
  moves.updateMove(m.id, { state: "delivered", qr: undefined });
  move(4, { fromOwner: BUYER, toOwner: NEXT, fromSession: "cs_2", toSession: "cs_3" });
  assert.deepEqual(seen(), { 4: { owner: BUYER, root: ref("bb") } }, "and the same when it is sold on again");
  settle(NEXT, "cs_2", "cs_3");
  assert.deepEqual(seen(), { 4: { owner: NEXT, root: ref("cc") } });
});

test("one that will never land is its seller's again, whatever code they have", () => {
  const m = move(5, { slot: 7 });
  sale("cs_7", [7], ref("dd"));
  assert.equal(seen()[7]!.owner, SELLER);
  moves.updateMove(m.id, { state: "aborted", qr: undefined });
  assert.equal(seen()[7], undefined);
});

test("a move that cannot be read: each order goes with the code on record for its ticket, and with no other", () => {
  assert.deepEqual(Object.keys(seen()).sort(), ["4"]);
  sales.recordSaleStub({ sessionId: "cs_old", paymentIntentId: "pi_old", connectedAccountId: "acct_1", eventId: "ev", seriesId: "s", quantity: 1, amountTotal: 1000, currency: "GBP" });
  sales.recordSaleSlots("cs_old", EV, KEY, [8], ref("ee"));
  const m = move(7, { fromSession: "cs_7" }), file = `.data/ticket-moves/ev.${m.id}.json`, whole = readFileSync(file);
  writeFileSync(file, "{");
  moves.__restartForTests();
  assert.deepEqual(seen(), {
    4: { owner: NEXT, root: ref("cc") }, 5: { owner: SELLER, root: ref("aa") }, 6: { owner: SELLER, root: ref("aa") },
    7: { owner: SELLER, root: ref("dd") }, 8: { owner: "", root: ref("ee") },
  }, "the one being sold is still its seller's, under the seller's code only; a code not on record shows nobody");
  assert.deepEqual(Object.keys(Object.fromEntries(slotOrders("0x" + "ef".repeat(32), KEY, "ev"))), [], "none of another event's");
  assert.deepEqual(Object.keys(Object.fromEntries(slotOrders(EV, KEY, "another"))), ["4"], "an event whose moves can all be read goes by them");
  writeFileSync(file, whole);
  moves.__restartForTests();
  assert.deepEqual(Object.keys(seen()).sort(), ["4", "7"]);
});

test("the full read asks whose each order is after it has read the slots", () => {
  const src = readFileSync(new URL("routes/orders.ts", here), "utf8");
  const slots = src.indexOf("const slotResults = await"), who = src.indexOf("const moved = slotOrders("), used = src.indexOf("moved.get(slot)");
  assert.ok(slots > 0 && slots < who && who < used);
  assert.match(readFileSync(new URL("lib/event/orders-status.ts", here), "utf8"), /^ {2}moved: slotOrders,$/m);
  assert.match(src, /slotOrders\(onChainEventId, contractKey\(contract\), eventId\)/);
});
