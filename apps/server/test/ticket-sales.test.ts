/**
 * The ticket-sale record (#645 part C): what a refund voids, and when.
 *
 * The failure modes are a refunded ticket that still opens the door, a valid
 * ticket voided (the buyer paid and is turned away), fulfilment's own partial
 * refund mistaken for the organiser's, and a record file that cannot be read
 * being overwritten with a partial map. Each has a test.
 *
 * The store writes .data/ under process.cwd(), so the suite chdirs into a temp
 * dir BEFORE importing it.
 */

import { test, before, beforeEach, describe } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

let counts: typeof import("../src/lib/stripe/order-counts.js");
let ts: typeof import("../src/lib/stripe/ticket-sales.js");
let storeFile: string;

before(async () => {
  const dir = mkdtempSync(join(tmpdir(), "woco-ticket-sales-"));
  process.chdir(dir);
  mkdirSync(join(dir, ".data"), { recursive: true });
  storeFile = join(dir, ".data", "ticket-sales.json");
  ts = await import("../src/lib/stripe/ticket-sales.js");
  counts = await import("../src/lib/stripe/order-counts.js");
});

beforeEach(() => {
  ts.__resetForTests();
  rmSync(storeFile, { force: true });
});

const EV = "0x" + "ab".repeat(32);
const OTHER_EV = "0x" + "cd".repeat(32);
const CONTRACT = "42161:0x" + "c1".repeat(20);

function stub(over: Partial<Parameters<typeof ts.recordSaleStub>[0]> = {}) {
  return ts.recordSaleStub({
    sessionId: "cs_1",
    paymentIntentId: "pi_1",
    connectedAccountId: "acct_1",
    eventId: "ev-1",
    seriesId: "se-1",
    quantity: 3,
    amountTotal: 3000,
    currency: "GBP",
    ...over,
  });
}

describe("what a ticket cost and who it was issued to", () => {
  const A = "0x" + "a1".repeat(20), B = "0x" + "b2".repeat(20), C = "0x" + "c3".repeat(20);

  test("the ticket price survives a restart, beside a total that includes the booking fee", () => {
    stub({ quantity: 2, amountTotal: 4400, unitPriceMinor: ts.saleUnitPrice("2000", 2, 4400) });
    ts.__resetForTests();
    assert.equal(ts.getSale("cs_1")!.unitPriceMinor, 2000);
    assert.equal(ts.getSale("cs_1")!.amountTotal, 4400);
  });

  test("no price in the session records none, never a share of the total", () => {
    stub({ unitPriceMinor: ts.saleUnitPrice(undefined, 3, 3000) });
    assert.equal("unitPriceMinor" in ts.getSale("cs_1")!, false);
  });

  test("a price that cannot be true is dropped", () => {
    for (const raw of ["0", "-5", "20.5", "2e3", "abc", " 20", "99999999999999999999", "1001"]) {
      assert.equal(ts.saleUnitPrice(raw, 3, 3000), undefined, raw);
    }
    assert.equal(ts.saleUnitPrice("1000", 3, 3000), 1000, "exactly the total: the organiser absorbs the fees");
  });

  test("issued addresses are aligned with slots across chunks, and a repeat adds nothing", () => {
    stub();
    ts.recordSaleSlots("cs_1", EV, CONTRACT, [4, 5], undefined, undefined, [A.toUpperCase().replace("0X", "0x"), B]);
    ts.recordSaleSlots("cs_1", EV, CONTRACT, [5, 6], undefined, undefined, [B, C]);
    ts.__resetForTests();
    assert.deepEqual(ts.getSale("cs_1")!.slots, [4, 5, 6]);
    assert.deepEqual(ts.getSale("cs_1")!.issuedTo, [A, B, C]);
  });

  test("addresses that do not match the slots, or start late, are not recorded; the slots are", () => {
    stub();
    ts.recordSaleSlots("cs_1", EV, CONTRACT, [4, 5], undefined, undefined, [A]);
    ts.recordSaleSlots("cs_1", EV, CONTRACT, [6], undefined, undefined, [C]);
    assert.deepEqual(ts.getSale("cs_1")!.slots, [4, 5, 6]);
    assert.equal(ts.getSale("cs_1")!.issuedTo, undefined);
  });
});

describe("a ticket that moves to another sale", () => {
  const A = "0x" + "a1".repeat(20), B = "0x" + "b2".repeat(20), C = "0x" + "c3".repeat(20);
  const move = (over: Partial<Parameters<typeof ts.moveSaleSlot>[0]> = {}) =>
    ts.moveSaleSlot({ onChainEventId: EV, contract: CONTRACT, slot: 4, fromSession: "cs_1", toSession: "cs_2", toOwner: C, ...over });
  function twoSales() {
    stub({ paidAt: "2026-12-01T00:00:00.000Z" });
    stub({ sessionId: "cs_2", paymentIntentId: "pi_2", quantity: 1, amountTotal: 1000, paidAt: "2026-12-20T00:00:00.000Z" });
    ts.recordSaleSlots("cs_1", EV, CONTRACT, [4, 5], undefined, undefined, [A, B]);
  }

  test("the seller's refund or chargeback no longer voids it; the buyer's does", () => {
    twoSales();
    assert.equal(move(), true);
    ts.__resetForTests();
    ts.applyDisputeState("cs_1", { chargeback: true, inquiry: false, needsResponse: false, any: true });
    assert.deepEqual(ts.voidedSlots(EV, CONTRACT), [5], "only the ticket the seller still holds");
    assert.equal(ts.slotRefundStates(EV, CONTRACT).get(4), undefined);
    ts.applyRefundState("cs_2", 1000, 1000);
    assert.deepEqual(ts.voidedSlots(EV, CONTRACT), [4, 5]);
  });

  test("it is in exactly one sale, with the new address and the new buyer's payment time", () => {
    twoSales();
    move();
    assert.deepEqual(ts.liveSlots(ts.getSale("cs_1")!), [5]);
    assert.deepEqual(ts.liveSlots(ts.getSale("cs_2")!), [4]);
    assert.equal(ts.issuedOwner("ev-1", "se-1", 4), C);
    assert.equal(ts.issuedOwner("ev-1", "se-1", 5), B);
    assert.equal(ts.slotPaidTimes(EV, CONTRACT).get(4), "2026-12-20T00:00:00.000Z");
  });

  test("repeating it changes nothing, and it cannot then go to a third sale from the first", () => {
    twoSales();
    move();
    const once = readFileSync(storeFile, "utf-8");
    assert.equal(move(), true);
    assert.equal(readFileSync(storeFile, "utf-8"), once);
    stub({ sessionId: "cs_3", paymentIntentId: "pi_3" });
    assert.equal(move({ toSession: "cs_3" }), false);
    assert.equal(ts.moveCount(EV, CONTRACT), 1);
    assert.equal(move({ fromSession: "cs_2", toSession: "cs_3", toOwner: A }), true, "its new holder can resell it");
    assert.equal(ts.moveCount(EV, CONTRACT), 2);
    assert.deepEqual([ts.liveSlots(ts.getSale("cs_1")!), ts.liveSlots(ts.getSale("cs_2")!), ts.liveSlots(ts.getSale("cs_3")!)], [[5], [], [4]]);
  });

  test("the organiser's orders follow it: the new order and address, and only for slots that moved", () => {
    stub();
    stub({ sessionId: "cs_2", paymentIntentId: "pi_2" });
    ts.recordSaleSlots("cs_1", EV, CONTRACT, [4, 5], "aa".repeat(32), undefined, [A, B]);
    assert.equal(ts.movedSlots(EV, CONTRACT).size, 0);
    ts.recordSaleSlots("cs_2", EV, CONTRACT, [6], "bb".repeat(32), undefined, [A]);
    move();
    assert.deepEqual([...ts.movedSlots(EV, CONTRACT)], [[4, { owner: C, root: "bb".repeat(32) }]]);
    assert.equal(ts.movedSlots(OTHER_EV, CONTRACT).size, 0);
  });

  test("the order named is the sale that has it now, whichever was recorded first; every move of this event counts", () => {
    stub({ sessionId: "cs_2", paymentIntentId: "pi_2" });
    stub();
    ts.recordSaleSlots("cs_1", EV, CONTRACT, [4, 5], "aa".repeat(32), undefined, [A, B]);
    ts.recordSaleSlots("cs_2", EV, CONTRACT, [6], "bb".repeat(32), undefined, [A]);
    move();
    assert.equal(ts.movedSlots(EV, CONTRACT).get(4)?.root, "bb".repeat(32));
    move({ slot: 5 });
    assert.equal(ts.moveCount(EV, CONTRACT), 2, "two tickets of one sale");
    assert.equal(ts.moveCount(OTHER_EV, CONTRACT), 0);
    assert.equal(ts.moveCount(EV, "1:0xother"), 0);
  });

  test("a ticket that comes back to the sale it left is that sale's again", () => {
    twoSales();
    move();
    assert.equal(move({ fromSession: "cs_2", toSession: "cs_1", toOwner: A }), true);
    assert.deepEqual([ts.liveSlots(ts.getSale("cs_1")!), ts.liveSlots(ts.getSale("cs_2")!)], [[4, 5], []]);
    assert.equal(ts.issuedOwner("ev-1", "se-1", 4), A);
  });

  test("a replacement within one sale changes only the address", () => {
    twoSales();
    assert.equal(move({ toSession: "cs_1" }), true);
    assert.deepEqual(ts.liveSlots(ts.getSale("cs_1")!), [4, 5]);
    assert.deepEqual(ts.getSale("cs_1")!.issuedTo, [C, B]);
    assert.equal(ts.getSale("cs_1")!.released, undefined);
  });

  test("refused: no such sale, a ticket the seller does not have, another event or contract", () => {
    twoSales();
    ts.recordSaleSlots("cs_2", OTHER_EV, CONTRACT, [0]);
    for (const over of [{ toSession: "cs_none" }, { fromSession: "cs_none" }, { slot: 9 }, { onChainEventId: OTHER_EV }, { contract: "1:0x" }, {}]) {
      assert.equal(move(over), false, JSON.stringify(over));
    }
    assert.deepEqual(ts.liveSlots(ts.getSale("cs_1")!), [4, 5]);
  });

  test("a seller with nothing left voids no ticket and raises no void", () => {
    stub({ quantity: 1 });
    stub({ sessionId: "cs_2", paymentIntentId: "pi_2" });
    ts.recordSaleSlots("cs_1", EV, CONTRACT, [4]);
    move();
    ts.applyRefundState("cs_1", 3000, 3000);
    assert.equal(ts.ticketSalesHealth().voidedSales, 0);
    assert.equal(ts.listFlaggedSales().length, 0);
  });
});

describe("seats (allocated seating)", () => {
  test("seats are recorded aligned with slots and indexed as minted on that event only", () => {
    stub();
    ts.recordSaleSlots("cs_1", EV, CONTRACT, [4, 5], undefined, [17, 3]);
    assert.deepEqual(ts.getSale("cs_1")!.seats, [17, 3]);
    assert.deepEqual([...ts.mintedSeats(EV, CONTRACT)].sort((a, b) => a - b), [3, 17]);
    assert.equal(ts.mintedSeats(OTHER_EV, CONTRACT).size, 0);
    assert.equal(ts.mintedSeats(EV, "42161:0x" + "c2".repeat(20)).size, 0);
  });

  test("a seat list that does not match its slots is not recorded, the slots are", () => {
    stub();
    ts.recordSaleSlots("cs_1", EV, CONTRACT, [4, 5], undefined, [17]);
    assert.deepEqual(ts.getSale("cs_1")!.slots, [4, 5]);
    assert.equal(ts.getSale("cs_1")!.seats, undefined);
    assert.equal(ts.mintedSeats(EV, CONTRACT).size, 0);
  });

  test("minted seats survive a restart, refunded sales included", () => {
    stub();
    ts.recordSaleSlots("cs_1", EV, CONTRACT, [0, 1], undefined, [8, 9]);
    ts.__resetForTests();
    assert.deepEqual([...ts.mintedSeats(EV, CONTRACT)].sort((a, b) => a - b), [8, 9]);
    // Asked for one sale: its own seats are no rival's, everybody else's are.
    stub({ sessionId: "cs_2", paymentIntentId: "pi_2" });
    ts.recordSaleSlots("cs_2", EV, CONTRACT, [2, 3], undefined, [30, 31]);
    assert.deepEqual([...ts.mintedSeats(EV, CONTRACT, "cs_1")].sort(), [30, 31]);
    assert.equal(ts.mintedSeats(EV, CONTRACT, "cs_unknown").size, 4);
    assert.equal(ts.mintedSeats(EV, CONTRACT).size, 4, "the index itself is untouched");
  });
});

describe("recording", () => {
  test("a stub is idempotent and never resets slots fulfilment appended", () => {
    stub();
    ts.recordSaleSlots("cs_1", EV, CONTRACT, [4, 5]);
    stub({ quantity: 9 });
    const sale = ts.getSale("cs_1")!;
    assert.deepEqual(sale.slots, [4, 5]);
    assert.equal(sale.quantity, 3);
    assert.equal(sale.currency, "gbp");
    assert.equal(ts.getSaleByPaymentIntent("pi_1")?.sessionId, "cs_1");
  });

  test("slots accumulate per chunk, lowercase the event id, and refuse a chunk on another event", () => {
    stub();
    assert.equal(ts.recordSaleSlots("cs_1", EV.toUpperCase().replace("0X", "0x"), CONTRACT, [0, 1]), true);
    assert.equal(ts.recordSaleSlots("cs_1", EV, CONTRACT, [2]), true);
    assert.equal(ts.recordSaleSlots("cs_1", OTHER_EV, CONTRACT, [7]), false);
    const sale = ts.getSale("cs_1")!;
    assert.equal(sale.onChainEventId, EV);
    assert.deepEqual(sale.slots, [0, 1, 2]);
  });

  test("slots that did not reach the disk are not said to be recorded; asked again, they are, once each", () => {
    stub();
    chmodSync(dirname(storeFile), 0o500);
    try {
      assert.equal(ts.recordSaleSlots("cs_1", EV, CONTRACT, [0, 1]), false);
      assert.deepEqual(ts.getSale("cs_1")!.slots, [0, 1], "a refund meanwhile still reaches them");
    } finally {
      chmodSync(dirname(storeFile), 0o700);
    }
    assert.equal(ts.recordSaleSlots("cs_1", EV, CONTRACT, [0, 1]), true);
    ts.__resetForTests();
    assert.deepEqual(ts.getSale("cs_1")!.slots, [0, 1]);
  });

  test("slots for a sale with no record are refused, not invented", () => {
    assert.equal(ts.recordSaleSlots("cs_missing", EV, CONTRACT, [0]), false);
    assert.equal(ts.getSale("cs_missing"), undefined);
  });

  test("autoRefunded only ever grows", () => {
    stub();
    ts.recordAutoRefund("cs_1", 1000);
    ts.recordAutoRefund("cs_1", 500);
    assert.equal(ts.getSale("cs_1")!.autoRefunded, 1000);
  });

  test("it persists and reloads, payment-intent index included", () => {
    stub();
    ts.recordSaleSlots("cs_1", EV, CONTRACT, [3]);
    ts.__resetForTests();
    assert.deepEqual(ts.getSaleByPaymentIntent("pi_1")?.slots, [3]);
    assert.ok(JSON.parse(readFileSync(storeFile, "utf-8")).cs_1);
  });
});

describe("ticket receipts (the void list's input)", () => {
  const D1 = "0x" + "d1".repeat(32);
  const D2 = "0x" + "d2".repeat(32);

  test("a digest is kept only for a slot this sale minted, only well-formed, once per slot", () => {
    stub();
    ts.recordSaleSlots("cs_1", EV, CONTRACT, [4, 5]);
    assert.equal(ts.recordSaleReceipts("cs_1", [
      { slot: 4, digest: D1 },
      { slot: 9, digest: D2 },
      { slot: 5, digest: "0x12" },
      { slot: 5, digest: D2.toUpperCase().replace("0X", "0x") },
    ]), true);
    assert.deepEqual(ts.getSale("cs_1")!.receipts, { "4": D1 });
    ts.recordSaleReceipts("cs_1", [{ slot: 4, digest: D2 }, { slot: 5, digest: D2 }]);
    assert.deepEqual(ts.getSale("cs_1")!.receipts, { "4": D1, "5": D2 }, "slot 4 keeps its first digest");
  });

  test("no sale record: nothing recorded, and it says so", () => {
    assert.equal(ts.recordSaleReceipts("cs_missing", [{ slot: 0, digest: D1 }]), false);
  });

  test("they persist and reload", () => {
    stub();
    ts.recordSaleSlots("cs_1", EV, CONTRACT, [3]);
    ts.recordSaleReceipts("cs_1", [{ slot: 3, digest: D1 }]);
    ts.__resetForTests();
    assert.deepEqual(ts.getSale("cs_1")!.receipts, { "3": D1 });
  });
});

describe("applyRefundState", () => {
  test("a FULL refund voids every slot; a failed one lifts the void again", () => {
    stub();
    ts.recordSaleSlots("cs_1", EV, CONTRACT, [0, 1, 2]);
    const v = ts.applyRefundState("cs_1", 3000, 3000)!;
    assert.deepEqual(v, { voided: true, unvoided: false, partialAlarm: false, persisted: true });
    assert.deepEqual(ts.voidedSlots(EV, CONTRACT), [0, 1, 2]);

    const again = ts.applyRefundState("cs_1", 3000, 3000)!;
    assert.equal(again.voided, false, "re-applying the same totals changes nothing");

    const lifted = ts.applyRefundState("cs_1", 0, 3000)!;
    assert.deepEqual(lifted, { voided: false, unvoided: true, partialAlarm: false, persisted: true });
    assert.deepEqual(ts.voidedSlots(EV, CONTRACT), []);
    assert.equal(ts.getSale("cs_1")!.voids, undefined);
  });

  test("our own partial refund of the unfilled part is not the organiser's", () => {
    stub();
    ts.recordSaleSlots("cs_1", EV, CONTRACT, [0, 1]);
    ts.recordAutoRefund("cs_1", 1000);
    const r = ts.applyRefundState("cs_1", 1000, 3000)!;
    assert.deepEqual(r, { voided: false, unvoided: false, partialAlarm: false, persisted: true });
    assert.equal(ts.ticketSalesHealth().ok, true);
  });

  test("a partial refund above our own voids NOTHING, flags the sale and alarms", () => {
    stub();
    ts.recordSaleSlots("cs_1", EV, CONTRACT, [0, 1, 2]);
    const r = ts.applyRefundState("cs_1", 1000, 3000)!;
    assert.deepEqual(r, { voided: false, unvoided: false, partialAlarm: true, persisted: true });
    assert.deepEqual(ts.voidedSlots(EV, CONTRACT), []);
    const h = ts.ticketSalesHealth();
    assert.equal(h.ok, false);
    assert.equal(h.partialRefunds, 1);
    assert.equal(ts.listFlaggedSales().length, 1);
  });

  test("acknowledging clears the alarm for that amount only; a larger one alarms again", () => {
    stub();
    ts.applyRefundState("cs_1", 1000, 3000);
    assert.equal(ts.acknowledgePartialRefund("cs_1", "ops"), "acknowledged");
    assert.equal(ts.ticketSalesHealth().ok, true);
    ts.applyRefundState("cs_1", 1000, 3000);
    assert.equal(ts.ticketSalesHealth().ok, true, "the same amount stays acknowledged");
    ts.applyRefundState("cs_1", 2000, 3000);
    assert.equal(ts.ticketSalesHealth().ok, false, "a larger partial refund alarms again");
  });

  test("a partial refund that later completes becomes a void and drops the flag", () => {
    stub();
    ts.recordSaleSlots("cs_1", EV, CONTRACT, [0]);
    ts.applyRefundState("cs_1", 1000, 3000);
    const r = ts.applyRefundState("cs_1", 3000, 3000)!;
    assert.equal(r.voided, true);
    assert.equal(r.partialAlarm, false);
    assert.equal(ts.getSale("cs_1")!.partialRefund, undefined);
    assert.equal(ts.ticketSalesHealth().ok, true);
  });

  test("a sale with no event (shop order, tampered session) never raises the partial flag", () => {
    stub({ eventId: undefined, seriesId: undefined });
    const r = ts.applyRefundState("cs_1", 1000, 3000)!;
    assert.equal(r.partialAlarm, false);
    assert.equal(ts.getSale("cs_1")!.partialRefund, undefined);
    assert.equal(ts.ticketSalesHealth().ok, true);
  });

  test("acknowledging a sale with no partial refund is refused", () => {
    stub();
    assert.equal(ts.acknowledgePartialRefund("cs_1", "ops"), "none");
    assert.equal(ts.acknowledgePartialRefund("cs_none", "ops"), "none");
  });

  test("a slotless sale refunded in full is not counted or listed as a ticket void", () => {
    stub();
    const r = ts.applyRefundState("cs_1", 3000, 3000)!;
    assert.equal(r.voided, true);
    assert.equal(r.persisted, true);
    assert.equal(ts.ticketSalesHealth().voidedSales, 0);
    assert.equal(ts.listFlaggedSales().length, 0);
  });

  test("a write that fails (disk refuses) reports persisted: false, so the handler retries", () => {
    stub();
    // A directory where the temp file goes makes writeJsonAtomic fail, as a
    // full or read-only disk would.
    mkdirSync(`${storeFile}.tmp`);
    try {
      const r = ts.applyRefundState("cs_1", 3000, 3000)!;
      assert.equal(r.persisted, false);
    } finally {
      rmSync(`${storeFile}.tmp`, { recursive: true, force: true });
    }
    assert.equal(ts.applyRefundState("cs_1", 3000, 3000)!.persisted, true, "the redelivery writes it");
  });

  test("an acknowledgement that cannot be written says so", () => {
    writeFileSync(storeFile, "null");
    ts.__resetForTests();
    stub();
    ts.applyRefundState("cs_1", 1000, 3000);
    assert.equal(ts.acknowledgePartialRefund("cs_1", "ops"), "not-persisted");
  });

  test("an unknown session is not invented", () => {
    assert.equal(ts.applyRefundState("cs_none", 1, 1), null);
  });
});

describe("applyDisputeState", () => {
  const CHARGEBACK = { chargeback: true, inquiry: false, needsResponse: true, any: true };
  const UNDER_REVIEW = { chargeback: true, inquiry: false, needsResponse: false, any: true };
  const WON = { chargeback: false, inquiry: false, needsResponse: false, any: true };
  const INQUIRY = { chargeback: false, inquiry: true, needsResponse: true, any: true };

  test("a chargeback voids every slot; winning it lifts the void", () => {
    stub();
    ts.recordSaleSlots("cs_1", EV, CONTRACT, [0, 1]);
    assert.deepEqual(ts.applyDisputeState("cs_1", CHARGEBACK), { voided: true, unvoided: false, persisted: true });
    assert.deepEqual(ts.voidedSlots(EV, CONTRACT), [0, 1]);
    assert.equal(ts.slotRefundStates(EV, CONTRACT).get(0), "disputed");

    assert.deepEqual(ts.applyDisputeState("cs_1", UNDER_REVIEW), { voided: false, unvoided: false, persisted: true }, "evidence submitted: still void");
    assert.deepEqual(ts.applyDisputeState("cs_1", WON), { voided: false, unvoided: true, persisted: true });
    assert.deepEqual(ts.voidedSlots(EV, CONTRACT), []);
    assert.equal(ts.getSale("cs_1")!.dispute?.state, "closed");
    assert.equal(ts.listFlaggedSales().length, 0, "a won dispute leaves the ops flagged list");
  });

  test("an inquiry voids nothing but alarms while it needs a response", () => {
    stub();
    ts.recordSaleSlots("cs_1", EV, CONTRACT, [0]);
    assert.deepEqual(ts.applyDisputeState("cs_1", INQUIRY), { voided: false, unvoided: false, persisted: true });
    assert.deepEqual(ts.voidedSlots(EV, CONTRACT), []);
    const h = ts.ticketSalesHealth();
    assert.equal(h.ok, false);
    assert.equal(h.disputesNeedingResponse, 1);
    assert.equal(h.inquiries, 1);
  });

  test("the alarm is 'needs a response', not 'open': under review is counted, not alarmed", () => {
    stub();
    ts.applyDisputeState("cs_1", UNDER_REVIEW);
    const h = ts.ticketSalesHealth();
    assert.equal(h.ok, true);
    assert.equal(h.chargebacks, 1);
    assert.equal(h.disputesNeedingResponse, 0);
  });

  test("refund and dispute voids are independent: a won dispute does not lift a refund", () => {
    stub();
    ts.recordSaleSlots("cs_1", EV, CONTRACT, [0]);
    ts.applyRefundState("cs_1", 3000, 3000);
    ts.applyDisputeState("cs_1", CHARGEBACK);
    ts.applyDisputeState("cs_1", WON);
    assert.deepEqual(ts.voidedSlots(EV, CONTRACT), [0], "still refunded");
    assert.equal(ts.slotRefundStates(EV, CONTRACT).get(0), "refunded");
  });

  test("a sale with no disputes left carries no dispute state", () => {
    stub();
    ts.applyDisputeState("cs_1", INQUIRY);
    ts.applyDisputeState("cs_1", { chargeback: false, inquiry: false, needsResponse: false, any: false });
    assert.equal(ts.getSale("cs_1")!.dispute, undefined);
  });
});

describe("voidedSlots", () => {
  test("only void sales, only this event, only this contract", () => {
    stub();
    ts.recordSaleSlots("cs_1", EV, CONTRACT, [0, 1]);
    stub({ sessionId: "cs_2", paymentIntentId: "pi_2" });
    ts.recordSaleSlots("cs_2", EV, CONTRACT, [2]);
    stub({ sessionId: "cs_3", paymentIntentId: "pi_3" });
    ts.recordSaleSlots("cs_3", OTHER_EV, CONTRACT, [0]);
    ts.applyRefundState("cs_1", 3000, 3000);
    ts.applyRefundState("cs_3", 3000, 3000);

    assert.deepEqual(ts.voidedSlots(EV, CONTRACT), [0, 1], "cs_2 is paid for; cs_3 is another event");
    assert.deepEqual(ts.voidedSlots(EV.toUpperCase().replace("0X", "0x"), CONTRACT.toUpperCase()), [0, 1]);
    assert.deepEqual(ts.voidedSlots(EV, "421614:0x" + "c2".repeat(20)), [], "a successor contract's slots are not these");
    stub({ sessionId: "cs_4", paymentIntentId: "pi_4" });
    ts.recordSaleSlots("cs_4", EV, CONTRACT.toUpperCase(), [9]);
    ts.applyRefundState("cs_4", 3000, 3000);
    assert.deepEqual(ts.voidedSlots(EV, CONTRACT), [0, 1, 9], "the contract is stored lowercase, whatever the caller passed");
  });
});

describe("slotRefundStates (organiser orders view)", () => {
  test("refunded in full marks each slot refunded; a partial marks the order's slots partial", () => {
    stub();
    ts.recordSaleSlots("cs_1", EV, CONTRACT, [0, 1]);
    stub({ sessionId: "cs_2", paymentIntentId: "pi_2" });
    ts.recordSaleSlots("cs_2", EV, CONTRACT, [2, 3]);
    stub({ sessionId: "cs_3", paymentIntentId: "pi_3" });
    ts.recordSaleSlots("cs_3", EV, CONTRACT, [4]);
    ts.applyRefundState("cs_1", 3000, 3000);
    ts.applyRefundState("cs_2", 1000, 3000);

    const states = ts.slotRefundStates(EV, CONTRACT);
    assert.deepEqual(
      [...states.entries()].sort(([a], [b]) => a - b),
      [[0, "refunded"], [1, "refunded"], [2, "partial"], [3, "partial"]],
      "slot 4 was never refunded and carries no state",
    );
    assert.equal(ts.slotRefundStates(EV, "421614:0x" + "c2".repeat(20)).size, 0, "another contract's slots are not these");
    assert.equal(ts.slotRefundStates(OTHER_EV, CONTRACT).size, 0);
  });
});

describe("slotPaidTimes (organiser orders view)", () => {
  test("each slot gets its own sale's payment time; another event or contract gets none", () => {
    stub({ paidAt: "2026-10-20T18:00:00.000Z" });
    ts.recordSaleSlots("cs_1", EV, CONTRACT, [0, 1]);
    stub({ sessionId: "cs_2", paymentIntentId: "pi_2", paidAt: "2026-10-21T09:30:00.000Z" });
    ts.recordSaleSlots("cs_2", EV, CONTRACT, [2]);

    const times = ts.slotPaidTimes(EV, CONTRACT);
    assert.deepEqual(
      [...times.entries()].sort(([a], [b]) => a - b),
      [[0, "2026-10-20T18:00:00.000Z"], [1, "2026-10-20T18:00:00.000Z"], [2, "2026-10-21T09:30:00.000Z"]],
    );
    assert.equal(ts.slotPaidTimes(EV, "421614:0x" + "c2".repeat(20)).size, 0, "another contract's slots are not these");
    assert.equal(ts.slotPaidTimes(OTHER_EV, CONTRACT).size, 0);
  });

  test("the payment time survives a restart; a record without one gives its recorded time", () => {
    stub({ paidAt: "2026-10-20T18:00:00.000Z" });
    ts.recordSaleSlots("cs_1", EV, CONTRACT, [0]);
    const old = stub({ sessionId: "cs_2", paymentIntentId: "pi_2" });
    ts.recordSaleSlots("cs_2", EV, CONTRACT, [1]);

    ts.__resetForTests();
    const times = ts.slotPaidTimes(EV, CONTRACT);
    assert.equal(times.get(0), "2026-10-20T18:00:00.000Z");
    assert.equal(times.get(1), old.recordedAt);
  });
});

describe("a record file that cannot be read", () => {
  for (const [name, contents] of [
    ["truncated JSON", `{"cs_1": {"sessionId": "cs_1", "slo`],
    ["JSON null", "null"],
    ["a JSON array", "[]"],
  ] as const) {
    test(`${name}: never overwritten, alarmed, and new sales still work in memory`, () => {
      writeFileSync(storeFile, contents);
      stub();
      ts.recordSaleSlots("cs_1", EV, CONTRACT, [0]);
      ts.applyRefundState("cs_1", 3000, 3000);
      assert.equal(readFileSync(storeFile, "utf-8"), contents, "the unreadable file is left exactly as it was");
      assert.deepEqual(ts.voidedSlots(EV, CONTRACT), [0], "this process still voids what it recorded since boot");
      assert.equal(ts.isPersisting(), false, "the refund handler reads this and asks Stripe to retry");
      const h = ts.ticketSalesHealth();
      assert.equal(h.fileUnreadable, true);
      assert.equal(h.ok, false);
    });
  }

  test("an ABSENT file is an ordinary first boot", () => {
    stub();
    assert.equal(ts.isPersisting(), true);
    assert.equal(ts.ticketSalesHealth().fileUnreadable, false);
    assert.equal(ts.ticketSalesHealth().ok, true);
    assert.ok(JSON.parse(readFileSync(storeFile, "utf-8")).cs_1);
  });
});

describe("one sale per order ref (#661)", () => {
  const REF = "0a".repeat(32);
  test("a ref another sale minted with is taken; the sale's own ref is not", () => {
    stub();
    ts.recordSaleSlots("cs_1", EV, CONTRACT, [4, 5], REF.toUpperCase());
    assert.equal(ts.getSale("cs_1")!.orderRef, REF, "stored lowercase");
    assert.equal(ts.orderRefInOtherSale(REF, "cs_2"), true);
    assert.equal(ts.orderRefInOtherSale(REF, null), true);
    // A multi-ticket batch shares one ref inside ONE sale — never "another".
    assert.equal(ts.orderRefInOtherSale(REF, "cs_1"), false);
    assert.equal(ts.orderRefInOtherSale("0b".repeat(32), null), false);
  });

  test("a stub that never minted carries no ref, so a retried checkout is not blocked by it", () => {
    stub({ sessionId: "cs_abandoned" });
    assert.equal(ts.orderRefInOtherSale(REF, null), false);
  });

  test("the first ref recorded for a sale sticks", () => {
    stub();
    ts.recordSaleSlots("cs_1", EV, CONTRACT, [1], REF);
    ts.recordSaleSlots("cs_1", EV, CONTRACT, [2], "0c".repeat(32));
    assert.equal(ts.getSale("cs_1")!.orderRef, REF);
  });
});

describe("a refund on an order whose ticket was sold on", () => {
  /** `cs_1` bought `quantity` for `amount`, all minted; the first `sold` of them moved to cs_2. */
  function order(quantity: number, amount: number, sold: number, minted = quantity) {
    stub({ quantity, amountTotal: amount });
    const slots = Array.from({ length: minted }, (_, i) => i);
    ts.recordSaleSlots("cs_1", EV, CONTRACT, slots);
    stub({ sessionId: "cs_2", paymentIntentId: "pi_2", quantity: Math.max(sold, 1), amountTotal: 2100 });
    for (let slot = 0; slot < sold; slot++) {
      assert.ok(ts.moveSaleSlot({ onChainEventId: EV, contract: CONTRACT, slot, fromSession: "cs_1", toSession: "cs_2", toOwner: "0x" + "b2".repeat(20) }));
    }
  }
  const none = { seller: 0, unwind: 0 };

  test("the resale's own refund voids nothing and raises no alarm", () => {
    order(2, 4200, 1);
    const r = ts.applyRefundState("cs_1", 2000, 4200, { seller: 2000, unwind: 0 })!;
    assert.deepEqual([r.voided, r.partialAlarm], [false, false]);
    assert.equal(ts.getSale("cs_1")!.partialRefund, undefined, "its other ticket can still be resold");
    assert.deepEqual(ts.voidedSlots(EV, CONTRACT), []);
  });

  test("the organiser refunding part of it still alarms, for their part only", () => {
    order(2, 4200, 1);
    assert.equal(ts.applyRefundState("cs_1", 2500, 4200, { seller: 2000, unwind: 0 })!.partialAlarm, true);
    assert.equal(ts.getSale("cs_1")!.partialRefund!.amount, 500);
    assert.deepEqual(ts.voidedSlots(EV, CONTRACT), []);
  });

  test("everything paid for the ticket still here is refunded: it is void, the one sold on is not", () => {
    order(2, 4200, 1);
    assert.equal(ts.applyRefundState("cs_1", 4099, 4200, { seller: 2000, unwind: 0 })!.voided, false);
    assert.equal(ts.applyRefundState("cs_1", 4100, 4200, { seller: 2000, unwind: 0 })!.voided, true);
    assert.deepEqual(ts.voidedSlots(EV, CONTRACT), [1]);
    assert.equal(ts.applyRefundState("cs_1", 2000, 4200, { seller: 2000, unwind: 0 })!.unvoided, true, "that refund failed");
  });

  test("a one-ticket order refunded to the last penny leaves the new buyer's ticket valid", () => {
    order(1, 2000, 1);
    ts.applyRefundState("cs_1", 2000, 2000, { seller: 2000, unwind: 0 });
    assert.deepEqual(ts.voidedSlots(EV, CONTRACT), []);
    assert.equal(ts.isSaleVoid(ts.getSale("cs_2")!), false);
  });

  test("every ticket sold on and nothing else refunded is not a refunded order", () => {
    order(2, 4200, 2);
    assert.equal(ts.applyRefundState("cs_1", 4000, 4200, { seller: 4000, unwind: 0 })!.voided, false);
    assert.equal(ts.isSaleVoid(ts.getSale("cs_1")!), false);
  });

  test("a part returned for a ticket never received is ours, not the organiser's", () => {
    order(2, 2100, 0, 1);
    assert.equal(ts.applyRefundState("cs_1", 1050, 2100, { seller: 0, unwind: 1050 })!.partialAlarm, false);
    assert.equal(ts.applyRefundState("cs_1", 1550, 2100, { seller: 0, unwind: 1050 })!.partialAlarm, true);
  });

  test("nothing sold on: only the whole charge voids", () => {
    order(2, 4200, 0);
    assert.equal(ts.applyRefundState("cs_1", 4199, 4200, none)!.voided, false);
    assert.equal(ts.applyRefundState("cs_1", 4200, 4200, none)!.voided, true);
  });

  test("the parts of an order never add up to less than it cost", () => {
    for (const charged of [1, 999, 1001, 2000, 3100]) for (const q of [1, 2, 3, 7, 10]) for (let n = 0; n <= q; n++) {
      const a = counts.ticketsShare(charged, q, n), b = counts.ticketsShare(charged, q, q - n);
      assert.ok(a + b >= charged && a <= charged && a >= Math.min(charged, (charged * n) / q), `${charged}/${q}/${n}`);
    }
    assert.deepEqual([counts.ticketsShare(4200, 2, 1), counts.ticketsShare(4200, 2, 2), counts.ticketsShare(4200, 0, 1), counts.ticketsShare(4200, 2, 0)], [2100, 4200, 0, 0]);
  });
});
