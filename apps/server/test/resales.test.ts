/**
 * Resold tickets after a buyer has paid: the record and the worker that pays one side back.
 *
 * Money path. The failure modes are both sides paid, neither paid, one paid twice, the seller
 * paid for a ticket they used, and somebody owed money with nobody told. Stripe is a fake that
 * keeps its refunds, so a repeated step meets what the last one did.
 */
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChargeRefund, WorkerDeps } from "../src/lib/resale/worker.js";
import type { TicketMove } from "../src/lib/ticket-move/store.js";

process.chdir(mkdtempSync(join(tmpdir(), "woco-resales-")));
const store = await import("../src/lib/resale/resales.js");
const listings = await import("../src/lib/resale/store.js");
const { listingsHealth, settleListings } = await import("../src/lib/resale/settle-listings.js");
const moves = await import("../src/lib/ticket-move/store.js");
const { handOver, runResales, stepResale, MAX_ATTEMPTS, WATCH_MS } = await import("../src/lib/resale/worker.js");

const DIR = join(process.cwd(), ".data", "resales");
const T0 = Date.parse("2026-12-24T12:00:00.000Z");
const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
let n = 0;
beforeEach(() => {
  mkdirSync(DIR, { recursive: true });
  for (const f of readdirSync(DIR)) rmSync(join(DIR, f));
  store.__restartForTests();
});
const party = (who: string, i: number) => ({ sessionId: `cs_${who}${i}`, paymentIntentId: `pi_${who}${i}`, account: "acct_1" });
const input = (over: Partial<import("../src/lib/resale/resales.js").NewResale> = {}) => {
  const i = ++n;
  return { listingId: `l${i}`, eventId: "ev", seriesId: "s", slot: i, seller: party("s", i), buyer: party("b", i), currency: "GBP", refundMinor: 2000, unwindMinor: 2100, ...over };
};
const claim = (over = {}) => store.claimResale(input(over), T0)!;
const got = (id: string) => store.getResale(id)!;

interface Pay { amount: number; disputed?: boolean; refunds: ChargeRefund[]; disputes: Array<{ status: string; amount?: number }> }
function world() {
  let now = T0, made = 0;
  const w = {
    busy: false, sold: true, move: null as null | Partial<TicketMove>, moves: [] as TicketMove[], checkins: [] as Array<string | { at: string; owner: string }>,
    pays: {} as Record<string, Pay>, asked: [] as Array<{ pi: string; kind: string; amount: number; key: string }>,
    createAs: "succeeded" as string, createError: null as null | string, lostReply: false, readError: false, takeBackOk: true, takenBack: [] as string[], told: [] as string[],
    tick: (ms: number) => { now += ms; },
    pay: (pi: string): Pay => (w.pays[pi] ??= { amount: 4200, refunds: [], disputes: [] }),
  };
  const deps: WorkerDeps = {
    isBeingFulfilled: () => w.busy,
    moveOf: () => w.move as TicketMove | null,
    movesOfSale: (id) => w.moves.filter((m) => m.toSession === id),
    soldOn: () => w.sold,
    takeBack: (r) => { if (w.takeBackOk) w.takenBack.push(`${r.buyer.sessionId}:${r.slot}:${w.asked.length}`); return w.takeBackOk; },
    checkins: () => w.checkins.map((c) => ({ seriesId: "s", edition: 1, ...(typeof c === "string" ? { at: c } : c), deviceId: "d", method: "scan" as const })),
    charge: async (pi) => {
      if (w.readError) throw new Error("stripe down");
      return { id: `ch_${pi}`, amount: w.pay(pi).amount, disputed: w.pay(pi).disputes.length > 0 };
    },
    refunds: async (ch) => w.pay(ch.slice(3)).refunds.map((r) => ({ ...r })),
    disputes: async (ch) => w.pay(ch.slice(3)).disputes,
    refund: async (p, _account, key) => {
      w.asked.push({ pi: p.paymentIntentId, kind: p.kind, amount: p.amount, key });
      if (w.createError) throw new Error(w.createError);
      const f = { id: `re_${++made}`, amount: p.amount, status: w.createAs, mark: { kind: p.kind, resaleId: p.resaleId, verified: true } };
      w.pay(p.paymentIntentId).refunds.push(f);
      if (w.lostReply) { w.lostReply = false; throw new Error("socket hang up"); }
      return { id: f.id, status: f.status };
    },
    refunded: async (p) => { w.told.push(p.sessionId); },
    now: () => now,
  };
  return { w, deps };
}
const landed = (over: Partial<TicketMove> = {}) => ({ id: "m1", state: "delivered" as const, movedAt: new Date(T0).toISOString(), updatedAt: new Date(T0).toISOString(), ...over });
/** A row whose buyer has the ticket, or never will. */
async function owedTo(side: "seller" | "buyer") {
  const { w, deps } = world();
  const r = claim();
  w.move = side === "seller" ? landed() : { id: "m1", state: "aborted" };
  w.readError = true;
  await stepResale(r.id, deps);
  w.readError = false;
  w.tick(5 * MIN);
  assert.equal(got(r.id).state, side === "seller" ? "owed" : "buyer-owed");
  return { w, deps, r, pi: r[side].paymentIntentId, pay: w.pay(r[side].paymentIntentId) };
}

test("sold: the seller gets the ticket's price once, the buyer nothing back", async () => {
  const { w, deps } = world();
  const r = claim();
  w.move = landed();
  await stepResale(r.id, deps);
  const end = got(r.id);
  assert.deepEqual([end.state, end.moveId, end.refund?.amount, end.refund?.to], ["paid", "m1", 2000, "seller"]);
  assert.deepEqual(w.asked.map((a) => [a.pi, a.kind, a.amount]), [[r.seller.paymentIntentId, "seller", 2000]]);
  assert.deepEqual(w.told, [r.seller.sessionId]);
  for (let i = 0; i < 70; i++) { w.tick(DAY); store.__restartForTests(); await runResales(deps); }
  assert.equal(w.asked.length, 1);
  assert.equal(got(r.id).nextAt, undefined, "watched for 60 days, then left alone");
});

test("never moved: the buyer gets their share back, fee included, and the seller nothing", async () => {
  const { w, deps } = world();
  const r = claim();
  w.move = { id: "m1", state: "aborted" };
  await stepResale(r.id, deps);
  assert.equal(got(r.id).state, "unwound");
  assert.deepEqual(w.asked.map((a) => [a.pi, a.kind, a.amount]), [[r.buyer.paymentIntentId, "unwind", 2100]]);
});

test("nobody is paid while who has the ticket is not known", async () => {
  for (const [what, set] of [
    ["the move is still going", (w: ReturnType<typeof world>["w"]) => (w.move = { id: "m1", state: "moving" })],
    ["landed, but the sale record has not taken it", (w: ReturnType<typeof world>["w"]) => { w.move = landed({ state: "moved" }); w.sold = false; }],
  ] as const) {
    const { w, deps } = world();
    const r = claim();
    set(w);
    for (let i = 0; i < 12; i++) { await runResales(deps); w.tick(MIN); }
    assert.equal(got(r.id).state, "moving", what);
    assert.equal(w.asked.length, 0, what);
    assert.equal(store.resalesHealth(T0 + 10 * MIN).ok, false, "and it alarms");
    w.move = landed(); w.sold = true;
    await runResales(deps);
    assert.equal(got(r.id).state, "paid", what);
  }
});

test("a move that vanished from the record pays nobody", async () => {
  const { w, deps } = world();
  const r = claim();
  w.move = { id: "m1", state: "moving" };
  await stepResale(r.id, deps);
  w.move = null;
  await stepResale(r.id, deps);
  assert.deepEqual([got(r.id).state, w.asked.length], ["moving", 0]);
});

test("a claimed row is the live fulfilment's; once nobody is working on it the buyer is refunded", async () => {
  const { w, deps } = world();
  const r = claim();
  w.busy = true;
  await stepResale(r.id, deps);
  assert.equal(got(r.id).state, "claimed");
  w.busy = false;
  store.__restartForTests();
  await stepResale(r.id, deps);
  assert.deepEqual([got(r.id).state, w.asked[0]!.kind], ["unwound", "unwind"]);
});

test("a seller let in before the ticket moved is not paid: the buyer is", async () => {
  for (const [at, state] of [[T0 - MIN, "unwound"], [T0, "unwound"], [NaN, "unwound"], [T0 + MIN, "paid"]] as const) {
    const { w, deps } = world();
    const r = claim();
    w.move = landed();
    w.checkins = [Number.isNaN(at) ? "yesterday" : new Date(at).toISOString()];
    await stepResale(r.id, deps);
    assert.equal(got(r.id).state, state, String(at));
    assert.equal(w.asked.length, 1);
  }
});

test("whose code was let in decides, not the phone's clock", async () => {
  const [SELLER_CODE, BUYER_CODE, EARLIER_CODE] = ["a1", "b2", "e5"].map((b) => "0x" + b.repeat(20)) as [string, string, string];
  const iso = (t: number) => new Date(t).toISOString();
  for (const [name, seen, state] of [
    ["the buyer, by a phone five minutes slow", { at: iso(T0 - 5 * MIN), owner: BUYER_CODE }, "paid"],
    ["the seller, by a phone five minutes fast", { at: iso(T0 + 5 * MIN), owner: SELLER_CODE }, "unwound"],
    ["a code this ticket had before the seller's", { at: iso(T0 - 5 * MIN), owner: EARLIER_CODE }, "paid"],
  ] as const) {
    const { w, deps } = world();
    const r = claim();
    w.move = { ...landed(), fromOwner: SELLER_CODE, toOwner: BUYER_CODE };
    w.checkins = [seen];
    await stepResale(r.id, deps);
    assert.equal(got(r.id).state, state, name);
    assert.deepEqual(w.takenBack, state === "unwound" ? [`${r.buyer.sessionId}:${r.slot}:0`] : [], "a refunded buyer's ticket is dead before the money goes");
  }
});

test("let in on a code the seller's order had before its last: that was the seller", async () => {
  const [FIRST, SECOND, BUYER_CODE] = ["a0", "a1", "b2"].map((b) => "0x" + b.repeat(20)) as [string, string, string];
  for (const [within, state] of [[true, "unwound"], [false, "paid"]] as const) {
    const { w, deps } = world();
    const r = claim();
    w.move = { ...landed(), fromOwner: SECOND, toOwner: BUYER_CODE };
    w.moves = [{ slot: r.slot, fromSession: within ? r.seller.sessionId : "cs_before", toSession: r.seller.sessionId, fromOwner: FIRST, state: "delivered" } as TicketMove];
    w.checkins = [{ at: new Date(T0).toISOString(), owner: FIRST }];
    await stepResale(r.id, deps);
    assert.equal(got(r.id).state, state);
  }
});

test("a ticket that could not be taken back is not refunded yet", async () => {
  const { w, deps } = world();
  const r = claim();
  w.move = landed();
  w.checkins = [new Date(T0 - MIN).toISOString()];
  w.takeBackOk = false;
  await stepResale(r.id, deps);
  assert.equal(got(r.id).state, "moving");
  assert.equal(w.asked.length, 0);
  w.takeBackOk = true;
  await stepResale(r.id, deps);
  assert.equal(got(r.id).state, "unwound");
});

test("a crash after Stripe took the refund: it is found, not made again", async () => {
  for (const side of ["seller", "buyer"] as const) {
    const { w, deps, r } = await owedTo(side);
    w.lostReply = true;
    await stepResale(r.id, deps);
    assert.equal(got(r.id).refund, undefined);
    store.__restartForTests();
    w.tick(HOUR);
    await runResales(deps);
    assert.deepEqual([got(r.id).state, got(r.id).refund?.id, w.asked.length], [side === "seller" ? "paid" : "unwound", "re_1", 1]);
  }
});

test("a refund naming this resale that does not verify stops for an operator", async () => {
  const { w, deps, r, pay } = await owedTo("seller");
  pay.refunds.push({ id: "re_x", amount: 2000, status: "succeeded", mark: { kind: "seller", resaleId: r.id, verified: false } });
  await stepResale(r.id, deps);
  assert.deepEqual([got(r.id).state, got(r.id).owes, w.asked.length], ["manual", "seller", 0]);
});

test("the mark taken off a refund we recorded changes nothing", async () => {
  const { w, deps, r, pay } = await owedTo("seller");
  await stepResale(r.id, deps);
  delete pay.refunds[0]!.mark;
  w.tick(DAY);
  await runResales(deps);
  assert.deepEqual([got(r.id).state, w.asked.length], ["paid", 1]);
  assert.deepEqual(store.resaleOfRefund("re_1", "acct_1"), { kind: "seller", resaleId: r.id });
  pay.refunds.length = 0;
  w.tick(DAY);
  await runResales(deps);
  assert.deepEqual([got(r.id).state, w.asked.length], ["manual", 1], "gone from the charge altogether: a person looks");
});

test("a refund that failed is made once more, then an operator is asked; a closed card at once", async () => {
  for (const [reason, asked] of [["insufficient_funds", 2], ["unknown", 2], ["expired_or_canceled_card", 1], ["lost_or_stolen_card", 1], ["declined", 1]] as const) {
    const { w, deps, r, pay } = await owedTo("seller");
    for (let i = 0; i < 4; i++) {
      await runResales(deps);
      for (const f of pay.refunds) Object.assign(f, { status: "failed", failureReason: reason });
      w.tick(DAY);
    }
    assert.deepEqual([got(r.id).state, got(r.id).owes, w.asked.length], ["manual", "seller", asked], reason);
    assert.equal(new Set(w.asked.map((a) => a.key)).size, asked, "a new key, or Stripe replays the failed one");
    assert.equal(store.resalesHealth(T0).needsOperator > 0, true);
  }
});

test("a mark from before a key change stops us only on a refund that stands", async () => {
  const { w, deps, r, pay } = await owedTo("seller");
  await runResales(deps);
  Object.assign(pay.refunds[0]!, { status: "failed", failureReason: "insufficient_funds" });
  w.tick(DAY);
  await runResales(deps);
  assert.deepEqual([got(r.id).refund?.id, w.asked.length], ["re_2", 2]);
  for (const f of pay.refunds) f.mark!.verified = false;
  w.tick(DAY);
  await runResales(deps);
  assert.deepEqual([got(r.id).state, w.asked.length], ["paid", 2], "the seller has their money: nobody is told otherwise");
});

test("somebody else's refund that may still fail is waited for, not taken as paid back", async () => {
  for (const status of ["pending", "requires_action"]) {
    for (const [end, asked] of [["failed", [2000]], ["succeeded", [1200]]] as const) {
      const { w, deps, r, pay } = await owedTo("seller");
      pay.refunds.push({ id: "re_org", amount: 3000, status });
      await stepResale(r.id, deps);
      assert.deepEqual([got(r.id).state, w.asked.length], ["owed", 0]);
      assert.equal(store.openResales(T0 + 2 * HOUR).find((x) => x.id === r.id)!.needsOperator, true, "and it is not quiet");
      pay.refunds[0]!.status = end;
      w.tick(HOUR);
      await runResales(deps);
      assert.deepEqual([got(r.id).state, w.asked.map((a) => a.amount)], ["paid", asked]);
    }
  }
  const { w, deps, r, pay } = await owedTo("seller");
  pay.refunds.push({ id: "re_org", amount: 2200, status: "pending" });
  await stepResale(r.id, deps);
  assert.deepEqual([got(r.id).state, w.asked.length], ["paid", 1], "room for both: no need to wait");
});

test("a chargeback keeps a row quiet only while Stripe can be asked about it", async () => {
  const { w, deps, r, pay } = await owedTo("seller");
  const loud = (now: number) => store.openResales(now).find((x) => x.id === r.id)!.needsOperator;
  pay.disputes = [{ status: "needs_response", amount: 4200 }];
  await runResales(deps);
  w.readError = true;
  w.tick(HOUR);
  await runResales(deps);
  assert.equal(loud(T0 + 2 * HOUR), false, "one bad read is not news");
  assert.equal(loud(T0 + 26 * HOUR), true);
});

test("a refund we can never make is taken over by an operator, only once it alarms and nobody is at it", async () => {
  for (const [side, state] of [["seller", "owed"], ["buyer", "buyer-owed"]] as const) {
    const { w, deps, r } = await owedTo(side);
    w.readError = true;
    for (let i = 0; i < 30; i++) { await runResales(deps); w.tick(HOUR); }
    assert.equal(got(r.id).state, state, "a failed read is never an attempt");
    assert.equal(handOver(r.id, "op", T0 + 10 * MIN), "none", "too soon");
    let free = () => {};
    const slow = stepResale(r.id, { ...deps, charge: () => new Promise((_, no) => { free = () => no(new Error("late")); }) });
    assert.equal(handOver(r.id, "op", T0 + 30 * HOUR), "running");
    free();
    await slow;
    assert.equal(handOver(r.id, "op", T0 + 30 * HOUR), "ok");
    assert.deepEqual([got(r.id).state, got(r.id).owes], ["manual", side]);
    assert.equal(handOver(r.id, "op", T0 + 30 * HOUR), "none", "already theirs");
  }
  const moving = claim();
  store.updateResale(moving.id, { state: "moving", moveId: "m" });
  assert.equal(handOver(moving.id, "op", T0 + DAY), "none", "who is owed is not known");
});

test("whether a sale had resale money refunded since a time: that side's sale only, and yes when unreadable", async () => {
  const { deps, r } = await owedTo("seller");
  await stepResale(r.id, deps);
  const at = got(r.id).refund!.at;
  const since = (id: string, ms: number, account = "acct_1") => store.resaleRefundedSince(id, new Date(Date.parse(at) + ms).toISOString(), account);
  assert.deepEqual([since(r.seller.sessionId, -1), since(r.seller.sessionId, 0), since(r.seller.sessionId, 1), since(r.buyer.sessionId, -1)], [true, true, false, false]);
  writeFileSync(join(DIR, "ev2.acct_1.00000000-0000-4000-8000-000000000001.json"), "{");
  store.__restartForTests();
  assert.deepEqual([since("cs_any", 1), since("cs_any", 1, "acct_2")], [true, false]);
});

test("an open chargeback is waited out, quietly; lost, the bank has paid and we do not", async () => {
  for (const [end, asked] of [["won", 1], ["lost", 0]] as const) {
    const { w, deps, r, pay } = await owedTo("seller");
    pay.disputes = [{ status: "needs_response", amount: 4200 }];
    await runResales(deps);
    assert.deepEqual([got(r.id).state, got(r.id).waiting, w.asked.length], ["owed", "dispute", 0]);
    w.tick(30 * DAY);
    await runResales(deps);
    assert.equal(store.openResales(T0 + 30 * DAY + HOUR).find((x) => x.id === r.id)!.needsOperator, false, "however long the bank takes");
    pay.disputes = [{ status: end, amount: 4200 }];
    w.tick(HOUR);
    await runResales(deps);
    assert.deepEqual([got(r.id).state, w.asked.length, got(r.id).nextAt === undefined], ["paid", asked, end === "lost"]);
  }
});

test("never more than is left on the charge", async () => {
  for (const [before, asked] of [[1000, [2000]], [3000, [1200]], [4200, []]] as const) {
    const { w, deps, r, pay } = await owedTo("seller");
    pay.refunds.push({ id: "re_org", amount: before, status: "succeeded" }, { id: "re_dead", amount: 4000, status: "failed" });
    await stepResale(r.id, deps);
    assert.deepEqual(w.asked.map((a) => a.amount), asked);
    assert.equal(got(r.id).state, "paid");
  }
});

test("Stripe refusing: asked again ever more slowly, then an operator, whose retry works", async () => {
  const { w, deps, r } = await owedTo("buyer");
  w.createError = "api_error";
  await stepResale(r.id, deps);
  await runResales(deps);
  assert.equal(w.asked.length, 1, "not again at once");
  for (let i = 0; i < 40; i++) { w.tick(HOUR); await runResales(deps); }
  assert.deepEqual([w.asked.length, got(r.id).state, got(r.id).owes], [MAX_ATTEMPTS, "manual", "buyer"]);
  w.createError = null;
  assert.equal(store.decideManual(r.id, { retry: true }), "ok");
  await stepResale(r.id, deps);
  assert.equal(got(r.id).state, "unwound");
  assert.equal(store.decideManual(r.id, { by: "op", reason: "x" }), "none");
});

test("resolved by an operator: quiet, holding nothing, and never paid by us", async () => {
  const { w, deps, r } = await owedTo("seller");
  store.updateResale(r.id, { state: "manual", owes: "seller" });
  assert.equal(store.resaleReserve("acct_1")!.some((x) => x.sessionId === r.seller.sessionId), true);
  assert.equal(store.decideManual(r.id, { by: "op", reason: "bank transfer" }), "ok");
  assert.equal(store.decideManual(r.id, { retry: true }), "none");
  store.__restartForTests();
  w.tick(DAY);
  await runResales(deps);
  assert.equal(w.asked.length, 0);
  assert.equal(store.openResales().some((x) => x.id === r.id), false);
  assert.equal(store.resaleReserve("acct_1")!.some((x) => x.sessionId === r.seller.sessionId), false);
});

test("a refund an operator made in Stripe is recorded as this resale's", async () => {
  for (const [side, kind] of [["seller", "seller"], ["buyer", "unwind"]] as const) {
    const { r } = await owedTo(side);
    store.updateResale(r.id, { state: "manual", owes: side });
    assert.equal(store.decideManual(r.id, { by: "op", reason: "by hand", refundId: `re_hand_${side}` }), "ok");
    store.__restartForTests();
    assert.deepEqual(store.resaleOfRefund(`re_hand_${side}`, "acct_1"), { kind, resaleId: r.id });
    assert.equal(store.openResales(T0 + 90 * DAY).some((x) => x.id === r.id), false);
  }
});

test("a refund Stripe holds for want of money alarms after three days, and stays reserved", async () => {
  const { w, deps, r, pay } = await owedTo("seller");
  w.createAs = "pending";
  await stepResale(r.id, deps);
  const mine = (now: number) => store.openResales(now).find((x) => x.id === r.id);
  const reserved = () => store.resaleReserve("acct_1")!.filter((x) => x.sessionId === r.seller.sessionId).map((x) => x.amount);
  assert.equal(mine(T0 + 2 * DAY)!.needsOperator, false);
  for (let i = 0; i < 80; i++) { w.tick(HOUR); await runResales(deps); }
  assert.equal(mine(T0 + 81 * HOUR)!.needsOperator, true, "the clock is the refund's, not the last look's");
  assert.deepEqual(reserved(), [2000]);
  pay.refunds[0]!.status = "succeeded";
  w.tick(HOUR);
  await runResales(deps);
  assert.deepEqual([mine(T0 + 90 * HOUR), reserved()], [undefined, []]);
});

test("what a payout must leave: the buyer's share until it is known who is owed, then that side's", () => {
  const amounts = (r: { seller: { sessionId: string }; buyer: { sessionId: string } }) =>
    store.resaleReserve("acct_1")!.filter((x) => [r.seller.sessionId, r.buyer.sessionId].includes(x.sessionId)).map((x) => [x.sessionId[3], x.amount, x.currency]);
  const r = claim();
  assert.deepEqual(amounts(r), [["b", 2100, "gbp"]]);
  store.updateResale(r.id, { state: "moving", moveId: "m" });
  assert.deepEqual(amounts(r), [["b", 2100, "gbp"]]);
  store.updateResale(r.id, { state: "owed" });
  assert.deepEqual(amounts(r), [["s", 2000, "gbp"]]);
  assert.deepEqual(store.resaleReserve("acct_other"), []);
});

test("a cancelled event's refund waits only for the side that is not settled", () => {
  const r = claim();
  const held = () => [store.resaleHoldsRefund(r.seller.sessionId, "ev"), store.resaleHoldsRefund(r.buyer.sessionId, "ev")];
  assert.deepEqual(held(), [true, true]);
  store.updateResale(r.id, { state: "moving", moveId: "m" });
  assert.deepEqual(held(), [true, true]);
  store.updateResale(r.id, { state: "owed" });
  assert.deepEqual(held(), [true, false]);
  store.updateResale(r.id, { state: "paid" });
  assert.deepEqual(held(), [false, false]);
  const b = claim();
  store.updateResale(b.id, { state: "buyer-owed" });
  assert.deepEqual([store.resaleHoldsRefund(b.seller.sessionId, "ev"), store.resaleHoldsRefund(b.buyer.sessionId, "ev")], [false, true]);
});

test("once one side is owed, the other can never come to be", () => {
  const r = claim();
  store.updateResale(r.id, { state: "moving", moveId: "m" });
  store.updateResale(r.id, { state: "owed" });
  for (const to of ["buyer-owed", "unwound", "dropped", "claimed"] as const) assert.throws(() => store.updateResale(r.id, { state: to }), /cannot go/);
  assert.throws(() => store.updateResale(r.id, { state: "manual" }), /who it owes/);
});

test("one listing sells once, and a claim whose numbers make no sense is refused", () => {
  const a = input();
  const r = store.claimResale(a, T0)!;
  assert.equal(store.claimResale({ ...a, buyer: party("b", 999) }, T0), null, "the same listing");
  assert.equal(store.claimResale({ ...a, listingId: "other", buyer: party("b", 999) }, T0), null, "the same ticket, between two people");
  store.updateResale(r.id, { state: "dropped" });
  assert.notEqual(store.claimResale({ ...a, buyer: party("b", 998) }, T0), null, "free again once it fell through");
  for (const bad of [{ refundMinor: 0 }, { refundMinor: 2200 }, { refundMinor: 10.5 }, { unwindMinor: NaN }]) assert.equal(store.claimResale(input(bad), T0), null);
  const same = input();
  assert.equal(store.claimResale({ ...same, buyer: same.seller }, T0), null);
  assert.equal(store.claimResale({ ...same, buyer: { ...same.buyer, account: "acct_2" } }, T0), null, "the seller's account never had this buyer's money");
  // The seller still has the ticket: it may sell again while the first buyer waits for their money. The seller owed: it is sold.
  for (const [owes, again] of [["buyer", true], ["seller", false]] as const) {
    const b = input();
    const m = store.claimResale(b, T0)!;
    if (owes === "seller") store.updateResale(m.id, { state: "moving", moveId: "m" });
    store.updateResale(m.id, { state: owes === "buyer" ? "buyer-owed" : "owed" });
    store.updateResale(m.id, { state: "manual", owes });
    store.decideManual(m.id, { by: "op", reason: "by hand" });
    assert.equal(!!store.claimResale({ ...b, buyer: party("b", 997) }, T0), again, owes);
  }
});

const moveFor = (r: { id: string; slot: number }, over: Partial<import("../src/lib/ticket-move/store.js").NewMove> = {}) =>
  moves.createMove({
    eventId: "ev", seriesId: "s", onChainEventId: "0x" + "ab".repeat(32), contract: { chainId: 1, address: "0xc", version: "ledger2" }, slot: r.slot,
    fromOwner: "0xa", toOwner: "0xb", fromSession: "cs_s", toSession: "cs_b", qr: "q", resaleId: r.id, ...over,
  }, T0)!;

test("a ticket is given up or moved, never both", () => {
  const r = claim();
  assert.equal(store.mayMove(r.id), true);
  assert.equal(store.dropResale(r.id, "CHECKED_IN"), true);
  assert.deepEqual([got(r.id).state, got(r.id).closeAs, store.mayMove(r.id)], ["dropped", "CHECKED_IN", false]);
  assert.equal(store.dropResale(r.id, "SOLD"), true, "again is the same answer");
  assert.equal(got(r.id).closeAs, "CHECKED_IN", "and the reason stays the one it was given up for");
  // The move was written, and the row did not hear of it yet.
  const m = claim();
  const move = moveFor(m);
  assert.deepEqual([store.mayMove(m.id), store.dropResale(m.id), got(m.id).state], [false, false, "claimed"]);
  assert.throws(() => store.updateResale(m.id, { state: "dropped" }), /cannot be dropped/);
  store.moveMade(m.id, move.id);
  assert.deepEqual([got(m.id).state, got(m.id).moveId], ["moving", move.id]);
  // The worker ended it first.
  const w = claim();
  store.updateResale(w.id, { state: "buyer-owed" });
  assert.deepEqual([store.mayMove(w.id), store.dropResale(w.id)], [false, false]);
  assert.deepEqual([store.mayMove("none"), store.dropResale("none")], [false, false]);
});

test("a drop that does not reach disk is no drop", () => {
  const r = claim();
  chmodSync(DIR, 0o500);
  try {
    assert.equal(store.dropResale(r.id), false);
    assert.doesNotThrow(() => store.moveMade(r.id, "m"));
  } finally {
    chmodSync(DIR, 0o700);
  }
  assert.equal(got(r.id).state, "claimed");
});

test("the rows decide what becomes of a listing, whatever its own file says", () => {
  const put = (slot: number) => listings.openListing({ eventId: "ev", seriesId: "s", slot, owner: "0xa", sessionId: "cs_s", unitPriceMinor: 2000, currency: "gbp", by: { kind: "payer" } }, T0)!;
  const cases: Array<[string, (r: ReturnType<typeof claim>) => void, string, string | undefined]> = [
    ["bought now", () => {}, "matched", undefined],
    ["on the move", (r) => { store.moveMade(r.id, moveFor(r).id); }, "matched", undefined],
    ["given up", (r) => { store.dropResale(r.id); }, "open", undefined],
    ["given up for good", (r) => { store.dropResale(r.id, "CHECKED_IN"); }, "closed", "CHECKED_IN"],
    ["sold", (r) => { store.updateResale(r.id, { state: "moving", moveId: "m" }); store.updateResale(r.id, { state: "owed" }); }, "closed", "SOLD"],
    ["sold, an operator pays", (r) => { store.updateResale(r.id, { state: "moving", moveId: "m" }); store.updateResale(r.id, { state: "owed" }); store.updateResale(r.id, { state: "manual", owes: "seller" }); }, "closed", "SOLD"],
    ["never sent: the buyer is owed", (r) => { store.updateResale(r.id, { state: "buyer-owed" }); }, "open", undefined],
    ["called off, buyer refunded", (r) => { const m = moveFor(r); store.moveMade(r.id, m.id); moves.updateMove(m.id, { state: "aborted" }); store.updateResale(r.id, { state: "buyer-owed" }); store.updateResale(r.id, { state: "unwound" }); }, "open", undefined],
    ["moved, but the seller had used it", (r) => { const m = moveFor(r); store.moveMade(r.id, m.id); moves.updateMove(m.id, { state: "delivered" }); store.updateResale(r.id, { state: "buyer-owed" }); }, "closed", "CHECKED_IN"],
    ["its move is lost", (r) => { store.updateResale(r.id, { state: "moving", moveId: "gone" }); store.updateResale(r.id, { state: "buyer-owed" }); }, "closed", "CHECKED_IN"],
  ];
  for (const written of [true, false]) {
    for (const [what, step, state, why] of cases) {
      const i = input();
      const l = put(i.slot);
      const r = store.claimResale({ ...i, listingId: l.id }, T0)!;
      if (written) assert.equal(listings.matchListing(l.id, i.buyer.sessionId), true);
      step(r);
      listings.__restartForTests();
      settleListings();
      const now = listings.getListing(l.id)!;
      assert.deepEqual([now.state, now.closedFor], [state, why], `${what}, match ${written ? "written" : "lost"}`);
      assert.equal(now.matchedBy?.sessionId, state === "matched" ? i.buyer.sessionId : undefined);
      assert.equal(settleListings(), 0, "settled is settled");
      const again = store.claimResale({ ...i, listingId: l.id, buyer: party("b", 900 + n) }, T0);
      assert.equal(!!again, what.startsWith("given up") || what.startsWith("never") || what.startsWith("called"), `${what}: sells again?`);
    }
  }
});

test("a listing whose first buyer fell through follows the second", () => {
  const i = input();
  const l = listings.openListing({ eventId: "ev", seriesId: "s", slot: i.slot, owner: "0xa", sessionId: "cs_s", unitPriceMinor: 2000, currency: "gbp", by: { kind: "payer" } }, T0)!;
  store.dropResale(store.claimResale({ ...i, listingId: l.id }, T0)!.id, "CHECKED_IN");
  listings.matchListing(l.id, i.buyer.sessionId);
  const second = party("b", 990 + n);
  store.claimResale({ ...i, listingId: l.id, buyer: second }, T0);
  settleListings();
  assert.deepEqual([listings.getListing(l.id)!.state, listings.getListing(l.id)!.matchedBy!.sessionId], ["matched", second.sessionId]);
  assert.equal(listings.closeListing(l.id, "WITHDRAWN"), false, "being bought: only its order ends it");
});

test("being bought, and the resale's record is gone: the ticket stays off sale", () => {
  const l = listings.openListing({ eventId: "ev", seriesId: "s", slot: input().slot, owner: "0xa", sessionId: "cs_s", unitPriceMinor: 2000, currency: "gbp", by: { kind: "payer" } }, T0)!;
  listings.matchListing(l.id, "cs_lost");
  assert.equal(settleListings(), 0);
  assert.equal(listings.getListing(l.id)!.state, "matched");
  const { ok, lost } = listingsHealth();
  assert.equal(ok, false, "and somebody is told");
  listings.endMatch(l.id, "TEST");
  assert.equal(listingsHealth().lost, lost - 1);
});

test("a listing closes for the reason one order found, whichever order its own file names", () => {
  const i = input();
  const l = listings.openListing({ eventId: "ev", seriesId: "s", slot: i.slot, owner: "0xa", sessionId: "cs_s", unitPriceMinor: 2000, currency: "gbp", by: { kind: "payer" } }, T0)!;
  store.dropResale(store.claimResale({ ...i, listingId: l.id }, T0)!.id);
  listings.matchListing(l.id, i.buyer.sessionId);
  store.dropResale(store.claimResale({ ...i, listingId: l.id, buyer: party("b", 980 + n) }, T0)!.id, "CHECKED_IN");
  settleListings();
  assert.deepEqual([listings.getListing(l.id)!.state, listings.getListing(l.id)!.closedFor], ["closed", "CHECKED_IN"]);
});

test("asked for many listings in one walk, the answer is the one for each", () => {
  const paths: Array<Array<"moving" | "dropped" | "owed" | "paid" | "buyer-owed" | "unwound">> = [[], ["moving"], ["dropped"], ["moving", "owed"], ["moving", "owed", "paid"], ["buyer-owed"], ["buyer-owed", "unwound"]];
  const rs = paths.map((p) => { const r = claim(); for (const state of p) if (state === "moving") store.moveMade(r.id, `m-${r.id}`); else store.updateResale(r.id, { state }); return got(r.id); });
  const free = store.claimableNow(), seen = new Set<boolean>();
  for (const r of rs) for (const listingId of [r.listingId, "another"]) for (const at of [r, { ...r, eventId: "ev2" }, { ...r, seriesId: "s2" }, { ...r, slot: 9_999 }]) {
    const one = store.isClaimable(listingId, at);
    seen.add(one);
    assert.equal(free(listingId, at), one, `${r.state} ${listingId === "another" ? "another listing" : "its listing"} ${at.eventId} ${at.seriesId} ${at.slot}`);
  }
  assert.equal(seen.size, 2);
});

test("nothing is settled on a record that cannot be read", () => {
  const i = input();
  const l = listings.openListing({ eventId: "ev", seriesId: "s", slot: i.slot, owner: "0xa", sessionId: "cs_s", unitPriceMinor: 2000, currency: "gbp", by: { kind: "payer" } }, T0)!;
  listings.matchListing(l.id, "cs_x");
  const bad = join(DIR, "ev.acct_1.00000000-0000-4000-8000-000000000002.json");
  writeFileSync(bad, "{");
  store.__restartForTests();
  const said: string[] = [], log = console.error;
  console.error = (m: string) => void said.push(m);
  try {
    assert.deepEqual([settleListings(), store.fateOfListing(l), listings.getListing(l.id)!.state], [0, null, "matched"]);
  } finally {
    console.error = log;
  }
  assert.deepEqual(said.filter((m) => m.includes("no record of that resale")), [], "not known is not lost");
  assert.throws(() => store.resalesOfBuyer("cs_x", "ev"));
  rmSync(bad);
  store.__restartForTests();
  // The moves decide whether a refunded buyer's ticket is the seller's again.
  const r = store.claimResale({ ...i, listingId: l.id, buyer: { ...i.buyer, sessionId: "cs_x" } }, T0)!;
  store.updateResale(r.id, { state: "buyer-owed" });
  const badMove = join(process.cwd(), ".data", "ticket-moves", "ev.00000000-0000-4000-8000-000000000003.json");
  writeFileSync(badMove, "{");
  moves.__restartForTests();
  assert.deepEqual([settleListings(), store.fateOfListing(l), listings.getListing(l.id)!.state, store.mayMove(r.id)], [0, null, "matched", false]);
  assert.deepEqual([l.id, "another"].map((id) => store.claimableNow()(id, { ...i, slot: 9_999 })), [false, true], "not known is not free, and holds back no other");
  rmSync(badMove);
  moves.__restartForTests();
  assert.equal(settleListings(), 1);
  assert.deepEqual(store.resalesOfBuyer("cs_x", "ev").map((x) => x.id), [r.id]);
});

test("a claim that does not reach disk is no claim; a step that does not is not taken", () => {
  const r = claim();
  chmodSync(DIR, 0o500);
  try {
    assert.equal(store.claimResale(input(), T0), null);
    assert.throws(() => store.updateResale(r.id, { state: "buyer-owed" }), /persisted/);
    assert.equal(got(r.id).state, "claimed");
  } finally {
    chmodSync(DIR, 0o700);
  }
});

test("an unreadable row is kept, sells nothing, holds payouts and refunds, and alarms", async () => {
  const bad = join(DIR, "ev.acct_1.00000000-0000-4000-8000-000000000000.json");
  writeFileSync(bad, "{ torn");
  store.__restartForTests();
  assert.equal(store.claimResale(input(), T0), null);
  assert.equal(store.resaleReserve("acct_1"), null);
  assert.equal(store.resaleHoldsRefund("cs_any", "ev"), true);
  assert.throws(() => store.resaleOfRefund("re_1", "acct_1"));
  assert.deepEqual([store.resalesHealth(T0).ok, store.resalesHealth(T0).unreadable], [false, 1]);
  assert.equal(readFileSync(bad, "utf-8"), "{ torn");
  rmSync(bad);
  store.__restartForTests();
  const { createdAt: _gone, ...edited } = claim();
  writeFileSync(join(DIR, `ev.acct_1.${edited.id}.json`), JSON.stringify(edited));
  store.__restartForTests();
  assert.equal(store.resalesHealth(T0).unreadable, 1, "a row edited by hand is caught at the door, not in every pass");
});

test("one damaged row stops its own event and its own organiser's money, and nobody else's", () => {
  const mine = claim(), i = input();
  const l = listings.openListing({ eventId: "ev", seriesId: "s", slot: i.slot, owner: "0xa", sessionId: "cs_s", unitPriceMinor: 2000, currency: "gbp", by: { kind: "payer" } }, T0)!;
  /** Event `ev`, account `acct_1`: [can sell (two ways of asking), a fate is known (two ways), this buyer's rows are known, a cancelled event's refund waits, refunds are known, a payout may be worked out]. */
  const state = () => {
    const known = (f: () => unknown): boolean => { try { return f() !== null; } catch { return false; } };
    return [
      store.claimableNow()(l.id, i), store.isClaimable(l.id, i), store.fateOfListing(l) !== null, store.listingFates()(l) !== null,
      known(() => store.resalesOfBuyer(mine.buyer.sessionId, "ev")), store.resaleHoldsRefund("cs_nobody", "ev"),
      known(() => store.resaleOfRefund("re_1", "acct_1")), store.resaleReserve("acct_1") !== null,
    ];
  };
  const fine = [true, true, true, true, true, false, true, true], id = "00000000-0000-4000-8000-000000000004";
  for (const [name, text, want] of [
    [`other.acct_2.${id}.json`, "{", fine],
    [`other.acct_1.${id}.json`, "{", [true, true, true, true, true, false, false, false]],
    [`ev.acct_2.${id}.json`, "{", [false, false, false, false, false, true, true, true]],
    [`ev.acct_1.${id}.json`, "{", [false, false, false, false, false, true, false, false]],
    // Nobody can say what these are about.
    [`${id}.json`, "{", [false, false, false, false, false, true, false, false]],
    [`other.acct_2.${id}.json`, JSON.stringify({ ...mine, id }), [false, false, false, false, false, true, false, false]],
  ] as const) {
    writeFileSync(join(DIR, name), text);
    store.__restartForTests();
    assert.deepEqual([state(), store.resalesHealth(T0).ok, store.resalesHealth(T0).unreadable], [want, false, 1], `${name} ${text.slice(0, 9)}`);
    assert.equal(readFileSync(join(DIR, name), "utf-8"), text, "left alone");
    rmSync(join(DIR, name));
    store.__restartForTests();
    assert.deepEqual(state(), fine, "put right");
  }
  assert.throws(() => { writeFileSync(join(DIR, `other.acct_2.${id}.json`), "{"); store.__restartForTests(); store.resalesOfBuyer("cs_x", undefined); }, /cannot be read/, "a sale that names no event: any row could be its");
});

test("a resale that no file name could place is not made", () => {
  assert.equal(store.claimResale(input({ eventId: "../ev" }), T0), null);
  assert.equal(store.claimResale(input({ eventId: "ev.x" }), T0), null);
  assert.deepEqual(readdirSync(DIR), []);
});
