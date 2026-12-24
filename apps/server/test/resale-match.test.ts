/**
 * A paid order that takes tickets put up for resale (lib/resale/match.ts in lib/stripe/fulfilment.ts), with the real
 * records, move engine, refund worker and listing repair; only the chain and Stripe are fakes, and both keep accounts.
 *
 * What must never happen: a buyer with a ticket AND its money, or neither; a seller with both, or neither; one ticket
 * sold to two people; an order with no resold ticket that behaves any differently.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Wallet } from "ethers";
import type { FulfilmentDeps, FulfilmentSession } from "../src/lib/stripe/fulfilment.js";
import type { MatchDeps } from "../src/lib/resale/match.js";
import type { MoveDeps } from "../src/lib/ticket-move/engine.js";
import type { ChargeRefund, WorkerDeps } from "../src/lib/resale/worker.js";
process.chdir(mkdtempSync(join(tmpdir(), "woco-resale-match-")));
process.env.EMAIL_HASH_SECRET ??= "0".repeat(64);
process.env.PAYMENT_QUOTE_SECRET ??= "p".repeat(64);
const { fulfilPaidSession } = await import("../src/lib/stripe/fulfilment.js");
const { claimForOrder } = await import("../src/lib/resale/match.js");
const sales = await import("../src/lib/stripe/ticket-sales.js");
const { positionShare, unfilledShare } = await import("../src/lib/stripe/order-counts.js");
const rows = await import("../src/lib/resale/resales.js");
const listings = await import("../src/lib/resale/store.js");
const { settleListings } = await import("../src/lib/resale/settle-listings.js");
const { runResales } = await import("../src/lib/resale/worker.js");
const moves = await import("../src/lib/ticket-move/store.js");
const { startMove, runMove } = await import("../src/lib/ticket-move/engine.js");
const { isAnEnd } = await import("../src/lib/stripe/unfinished-sales.js");

const LEDGER = "0x" + "c1".repeat(20), KEY = `42161:${LEDGER}`, ACCT = "acct_1", ORG = "0x" + "11".repeat(20), BUYER = "0x" + "22".repeat(20);
const contract = { chainId: 42161, address: LEDGER, version: "ledger2" as const };
let n = 0;
const quiet = { log: console.log, warn: console.warn, error: console.error };
console.log = console.warn = console.error = () => {};
/** Each world on records of its own: the workers look at every row there is. */
function clean() {
  for (const d of ["resales", "resale-listings", "ticket-moves"]) {
    const dir = join(process.cwd(), ".data", d);
    if (existsSync(dir)) for (const x of readdirSync(dir)) rmSync(join(dir, x));
  }
  rmSync(join(process.cwd(), ".data", "ticket-sales.json"), { force: true });
  for (const x of [rows, listings, moves]) x.__restartForTests();
  sales.__resetForTests();
}

interface Opts {
  quantity?: number;
  total?: number;
  /** Tickets for sale, each from an order of its own unless `oneSeller`. */
  up?: number;
  oneSeller?: boolean;
  stamped?: boolean;
  wallet?: boolean;
  over?: Partial<MatchDeps>;
  /** Replaces the check of a listing, by its place in the list. */
  check?: (i: number, call: number, w: World) => Promise<"ok" | "later" | string>;
  mint?: "ok" | "fails" | (() => Promise<"ok" | "fails">);
  /** The chain refuses to move this many of the tickets, for good. */
  refuseMoves?: number;
  /** Run at every await of the order. */
  between?: (w: World) => Promise<void>;
}
type World = ReturnType<typeof world>;

function world(o: Opts = {}) {
  clean();
  const id = ++n, EV = "0x" + id.toString(16).padStart(64, "0"), eventId = `ev${id}`, unit = 2000;
  const quantity = o.quantity ?? 2, total = o.total ?? quantity * 2100;
  let clock = Date.now(), slot = 500, calls = new Map<number, number>(), running = true, refuse = o.refuseMoves ?? 0;
  const w = {
    eventId, EV, cancelled: false, handedOver: false, stopping: false, owner: new Map<number, string>(), charges: new Map<string, { amount: number; refunds: ChargeRefund[] }>(),
    emailed: [] as number[], moved: [] as number[], accounts: [] as Array<[number, string]>, minted: [] as number[][], queued: 0, stored: [] as string[], released: 0, attendees: 0, consents: 0, flagged: 0, orderEmails: 0,
    orderRefunds: [] as Array<number | "full">, pass: async () => {}, tick: (ms: number) => { clock += ms; },
  };
  const left = (pi: string) => { const c = w.charges.get(pi)!; return c.amount - c.refunds.reduce((a, r) => a + r.amount, 0); };
  const refund = (pi: string, amount: number, mark?: ChargeRefund["mark"]) => {
    assert.ok(Number.isSafeInteger(amount) && amount > 0, `a refund of ${amount}`);
    if (amount > left(pi)) throw Object.assign(new Error("greater than unrefunded amount"), { code: "charge_already_refunded" });
    const r: ChargeRefund = { id: `re_${++n}`, amount, status: "succeeded", ...(mark ? { mark } : {}) };
    w.charges.get(pi)!.refunds.push(r);
    return { id: r.id, status: r.status };
  };
  const sale = (sessionId: string, q: number, amount: number) => {
    w.charges.set(`pi_${sessionId}`, { amount, refunds: [] });
    return sales.recordSaleStub({ sessionId, paymentIntentId: `pi_${sessionId}`, connectedAccountId: ACCT, eventId, seriesId: "s", quantity: q, amountTotal: amount, unitPriceMinor: unit, currency: "gbp", fulfilling: true });
  };
  const up = o.up ?? 1, sellers: Array<{ session: string; slot: number; listing: string }> = [];
  for (let i = 0; i < up; i++) {
    const session = o.oneSeller ? `cs_s${id}` : `cs_s${id}_${i}`;
    if (i === 0 || !o.oneSeller) sale(session, o.oneSeller ? up : 1, (o.oneSeller ? up : 1) * 2100);
    const owner = "0x" + (id * 100 + i + 1).toString(16).padStart(40, "0");
    w.owner.set(i, owner);
    sales.recordSaleSlots(session, EV, KEY, [i], undefined, undefined, [owner]);
    const l = listings.openListing({ eventId, seriesId: "s", slot: i, owner, sessionId: session, unitPriceMinor: unit, currency: "gbp", by: { kind: "payer" } }, clock + i)!;
    sellers.push({ session, slot: i, listing: l.id });
  }
  const buyer = `cs_b${id}`;
  sale(buyer, quantity, total);

  const moveDeps: MoveDeps = {
    slotOwner: async (_c, _e, s) => { await step(); return w.owner.get(s)!; },
    send: async (m, onSigned) => {
      onSigned({ hash: `0x${++n}`, nonce: n, from: ORG });
      if (refuse > 0) { refuse--; return { kind: "refused", reason: "AlreadyCancelled", message: "no" }; }
      w.owner.set(m.slot, m.toOwner);
      return { kind: "sent", hash: `0x${n}` };
    },
    txFate: async () => "gone", neverLanded: async (m) => w.owner.get(m.slot) === m.fromOwner, calledOff: () => {}, generateKey: () => Wallet.createRandom(), isOrderErased: () => false,
    settle: async (m) => { if (!sales.moveSaleSlot({ onChainEventId: EV, contract: KEY, slot: m.slot, fromSession: m.fromSession, toSession: m.toSession, toOwner: m.toOwner })) throw new Error("the sales did not take it"); },
    deliver: async (m) => { w.moved.push(m.slot); if (m.account) w.accounts.push([m.slot, m.account]); return true; },
    mayMove: rows.mayMove, moveMade: rows.moveMade, now: () => clock, sleep: async (ms) => { clock += ms; },
  };
  const workerDeps: WorkerDeps = {
    isBeingFulfilled: (s) => running && s === buyer, moveOf: (r) => moves.moveOfResale(r.id), checkins: () => [],
    soldOn: (r) => sales.getSale(r.seller.sessionId)?.released?.[String(r.slot)]?.toSession === r.buyer.sessionId,
    charge: async (pi) => ({ id: pi, amount: w.charges.get(pi)!.amount, disputed: false }), refunds: async (c) => w.charges.get(c)!.refunds, disputes: async () => [],
    refund: async (p) => refund(p.paymentIntentId, p.amount, { kind: p.kind, resaleId: p.resaleId, verified: true }), refunded: async () => {}, now: () => clock,
  };
  w.pass = async () => { await runResales(workerDeps); settleListings(); };
  const step = async () => { await null; if (o.between) await o.between(w); };
  const matchDeps: MatchDeps = {
    on: () => true, isSaleOnDisk: sales.isSaleOnDisk, getSale: sales.getSale, cancellationGate: () => (w.cancelled ? "cancelled" : "open"),
    openListings: () => listings.openListings().filter((l) => l.eventId === eventId), claimResale: rows.claimResale, matchListing: listings.matchListing, dropResale: rows.dropResale, resalesOfBuyer: rows.resalesOfBuyer,
    settleListings: () => void settleListings(),
    sellable: async (l) => {
      const i = l.slot, call = (calls.get(i) ?? 0) + 1;
      calls.set(i, call);
      await step();
      const v = o.check ? await o.check(i, call, w) : "ok";
      if (v === "later") return { ok: false, status: 503, code: "UNREADABLE", error: "" };
      if (v !== "ok" && v !== "no-end") return { ok: false, status: 409, code: v, error: "" };
      return { ok: true, closesAtMs: clock + 3_600_000, endKnown: v === "ok" } as never;
    },
    recordOrderRef: (x, ref) => sales.recordSaleSlots(x.sessionId, x.onChainEventId, KEY, [], ref),
    startMove: (r) => startMove(r, moveDeps), runMove: () => void w.queued++, takingSales: () => !w.stopping, now: () => Date.now(), patienceMs: 60, askAgainMs: 3, ...o.over,
  };
  let burner = 0;
  const deps = {
    hashEmail: (e: string) => `h:${e}`, resolveSiteEventSigner: async () => null, eventKeys: async () => { await step(); return { kind: "record", creator: ORG, feedSigner: ORG, orderKeyRef: "0b".repeat(32) }; },
    getEvent: async () => { await step(); return { title: "T", startDate: "2099-06-01T20:00:00Z", endDate: "2099-06-02T02:00:00Z", creatorAddress: ORG, series: [{ seriesId: "s", name: "G", totalSupply: 50, onChainEventId: EV }] }; },
    chainEventEndMs: async () => { await step(); return null; }, saleContractFor: () => ({ ok: true, contract }), lookupOnChainEventId: () => EV, registrationSeatingFor: () => null,
    recordHeldPayout: () => {}, flagPayoutRecheck: () => { w.flagged++; }, getOrganiserByStripeAccount: () => ORG,
    orderRefInOtherSale: () => false, claimHeldOrder: () => true, isOrderStored: () => true, storeHeldOrder: async (r: string) => { w.stored.push(r); return r; }, releaseHeldOrder: () => { w.released++; return true; },
    generateBurner: () => ({ address: "0x" + (0xb000000 + id * 100 + ++burner).toString(16).padStart(40, "0"), signMessage: async () => "sig" }), onChainBatchMax: 100,
    batchClaimForOnChain: async (_e: string, owners: string[]) => {
      await step();
      const how = typeof o.mint === "function" ? await o.mint() : (o.mint ?? "ok");
      if (how === "fails") throw new Error("Insufficient supply");
      const got = owners.map(() => slot++);
      got.forEach((s, i) => w.owner.set(s, owners[i]!));
      w.minted.push(got);
      return got;
    },
    recordMintSent: sales.recordMintSent, recordSaleSlots: sales.recordSaleSlots, recordTicketsEmailed: sales.recordTicketsEmailed, recordAutoRefund: sales.recordAutoRefund,
    holdingReceiptsOn: () => false, noteHoldingMissed: () => {}, bindTicket: (b: { edition: number; parentAddress: string }) => { w.accounts.push([b.edition - 1, b.parentAddress]); return true; },
    consumeReservation: () => ({ quantity }), cancellationGate: () => (w.cancelled ? "cancelled" : "open"),
    enqueueCancellationRefund: () => { w.handedOver = true; w.orderRefunds.push("full"); refund(`pi_${buyer}`, left(`pi_${buyer}`)); },
    createRefund: async (p: { payment_intent: string; amount?: number }) => { await step(); w.orderRefunds.push(p.amount ?? "full"); return refund(p.payment_intent, p.amount ?? left(p.payment_intent)); },
    recordPendingRefund: (p: { error: string }) => { throw new Error(`Stripe refused a refund: ${p.error}`); },
    captureCheckoutConsent: () => { w.consents++; }, recordAttendeeEmail: () => { w.attendees++; }, holdTicketCopy: async () => true, getSiteTheme: async () => null,
    sendTicketEmail: async (e: { tickets: Array<{ edition: number }> }) => { w.orderEmails++; w.emailed.push(...e.tickets.map((t) => t.edition - 1)); }, sealDoorEntries: async () => true, recordUndeliveredTicket: () => {},
    claimResales: (order: Parameters<typeof claimForOrder>[0]) => claimForOrder(order, matchDeps),
  } as unknown as FulfilmentDeps;
  const session: FulfilmentSession = {
    id: buyer, amount_total: total, currency: "gbp", payment_intent: `pi_${buyer}`, customer_details: { name: "Bo" },
    metadata: { eventId, seriesId: "s", quantity: String(quantity), connectedAccountId: ACCT, onChainEventId: EV, onChainContract: KEY, orderRef: "ef".repeat(32), claimerEmail: "b@example.com", marketingMode: "consent", marketingTicked: "1", marketingVersion: "1", marketingSurface: "order-form", ...(o.stamped === false ? {} : { resale: "1" }), ...(o.wallet ? { claimerAddress: BUYER } : {}) },
  };
  const run = async () => {
    const out = await fulfilPaidSession(session, 1_800_000_000, deps);
    running = false;
    return out;
  };
  /** Everything the workers would do from here, with the clock moving on. */
  const finish = async () => {
    for (let i = 0; i < 6; i++) {
      for (const m of moves.openMoves()) await runMove(m.id, moveDeps);
      await w.pass();
      clock += 61 * 60_000;
    }
  };
  const refunded = (s: string) => w.charges.get(`pi_${s}`)!.refunds.reduce((a, r) => a + r.amount, 0);
  /** The rule, for everybody in it. */
  const check = (what: string) => {
    const got = [...w.emailed, ...w.moved], mine = rows.resalesOfBuyer(buyer);
    assert.equal(new Set(got).size, got.length, `${what}: one ticket twice`);
    assert.ok(got.length <= quantity, `${what}: ${got.length} tickets for ${quantity}`);
    const back = refunded(buyer), missing = quantity - got.length;
    // Whichever places went unfilled, their shares: none short, none over.
    const low = missing === 0 ? 0 : Math.floor((total * missing) / quantity) - missing, high = missing === 0 ? 0 : Math.ceil((total * missing) / quantity) + missing;
    // Handed to the event's cancellation: everything back, whatever they hold. One cancelled later
    // than the order's last look is an ordinary sale, which that job finds by itself.
    if (w.handedOver) assert.equal(back, total, `${what}: cancelled`);
    else assert.ok(back >= low && back <= high && (missing < quantity || back === total) && (missing > 0 || back === 0), `${what}: ${got.length} of ${quantity} tickets and ${back} of ${total} back`);
    for (const r of mine) assert.ok(["dropped", "paid", "unwound"].includes(r.state), `${what}: a row left ${r.state}`);
    for (const s of sellers) {
      const sold = w.moved.includes(s.slot);
      const paid = w.charges.get(`pi_${s.session}`)!.refunds.filter((r) => mine.some((x) => x.slot === s.slot && x.id === r.mark?.resaleId)).reduce((a, r) => a + r.amount, 0);
      assert.equal(paid, sold ? unit : 0, `${what}: seller of ${s.slot} ${sold ? "sold it" : "has it"} and got ${paid}`);
      const l = listings.getListing(s.listing)!;
      if (sold) assert.deepEqual([l.state, l.closedFor], ["closed", "SOLD"], what);
      else assert.notEqual(l.state, "matched", `${what}: a listing left in nobody's hands`);
    }
  };
  return Object.assign(w, { run, finish, check, sellers, buyer, refunded, matchDeps, session, deps });
}

test("one resold, one minted: each its own way, nothing refunded to the buyer, the seller paid the ticket price", async () => {
  const w = world();
  const out = await w.run();
  assert.deepEqual([out.issued, out.resold, out.email, out.refund.kind, isAnEnd(out, false)], [1, 1, "sent", "not-needed", true]);
  assert.deepEqual([w.minted.map((m) => m.length), w.stored.length, w.attendees, w.consents], [[1], 1, 1, 1]);
  await w.finish();
  w.check("one of each");
  assert.deepEqual([w.moved, w.refunded(w.buyer), w.refunded(w.sellers[0]!.session)], [[0], 0, 2000]);
});

test("all resold: nothing is minted and no order email goes, yet the order is kept", async () => {
  const w = world({ up: 3, wallet: true });
  const out = await w.run();
  assert.deepEqual([out.issued, out.resold, out.email, out.stoppedReason, isAnEnd(out, false)], [0, 2, "moved-only", null, true]);
  assert.deepEqual([w.minted.length, w.orderEmails, w.stored.length, w.released, w.consents, w.attendees], [0, 0, 1, 0, 1, 0], "the move records the attendee when the ticket is there");
  await w.finish();
  w.check("all resold");
  assert.deepEqual(w.accounts, [[0, BUYER]], "one ticket of the order is saved to the account");
  assert.deepEqual(listings.getListing(w.sellers[2]!.listing)!.state, "open", "oldest first, and no more than were bought");
});

test("with a ticket minted, that one is saved to the account and no other", async () => {
  const w = world({ quantity: 3, wallet: true });
  await w.run();
  await w.finish();
  assert.deepEqual(w.accounts, [[500, BUYER]]);
});

test("the mint fails beside a resold ticket: only the other share goes back, never the whole order", async () => {
  for (const total of [4101, 4200]) {
    const w = world({ total, mint: "fails" });
    const out = await w.run();
    assert.deepEqual([out.issued, out.resold, isAnEnd(out, false), w.flagged], [0, 1, true, 0]);
    assert.deepEqual(w.orderRefunds, [positionShare(total, 2, 1)]);
    await w.finish();
    w.check(`total ${total}`);
  }
});

test("a move called off while the mint runs, then the mint fails: the parts add up to what was paid", async () => {
  for (const [quantity, total] of [[2, 4101], [3, 6100], [3, 6001], [4, 8003]] as const) {
    let w!: World;
    w = world({ quantity, total, refuseMoves: 1, mint: async () => { await w.finish(); return "fails"; } });
    await w.run();
    await w.finish();
    assert.deepEqual([w.moved, w.refunded(w.buyer)], [[], total]);
    w.check(`${quantity} for ${total}`);
  }
});

test("the second ticket's share is its own, not a rounded half: sent back first, it leaves the order's refund whole", async () => {
  let w!: World;
  w = world({ total: 4101, up: 2, refuseMoves: 1, check: async (i) => (i === 0 ? "CHECKED_IN" : "ok"), mint: async () => { await w.finish(); return "fails"; } });
  await w.run();
  assert.deepEqual([w.orderRefunds, w.refunded(w.buyer)], [[2051], 4101]);
  w.check("second place");
});

test("the account goes with a resold ticket, and the one minted in another's place is not saved as well", async () => {
  const w = world({ up: 2, wallet: true, check: async (i) => (i === 1 ? "CHECKED_IN" : "ok") });
  assert.deepEqual([(await w.run()).issued, w.accounts], [1, []]);
  await w.finish();
  assert.deepEqual(w.accounts, [[0, BUYER]]);
});

test("a listing that may not sell is closed for the reason, and the next one is taken", async () => {
  const w = world({ quantity: 1, up: 3, check: async (i) => (i === 0 ? "CHECKED_IN" : i === 1 ? "RESALE_CLOSED" : "ok") });
  const out = await w.run();
  assert.equal(out.resold, 1);
  await w.finish();
  w.check("third time lucky");
  assert.deepEqual(w.sellers.map((s) => listings.getListing(s.listing)!.closedFor), ["CHECKED_IN", "RESALE_CLOSED", "SOLD"]);
});

test("a ticket that cannot be checked is asked about again, and in the end minted; its listing stays up", async () => {
  const w = world({ check: async (_i, call) => (call < 3 ? "later" : "ok") });
  assert.equal((await w.run()).resold, 1);
  for (const answer of ["later", "no-end"]) {
    const never = world({ check: async () => answer });
    const out = await never.run();
    assert.deepEqual([out.issued, out.resold, never.orderRefunds], [2, undefined, []], answer);
    await never.finish();
    never.check(answer);
    assert.equal(listings.getListing(never.sellers[0]!.listing)!.state, "open");
  }
});

test("the chain read hangs past the order's patience: minted instead, and the move can no longer start", async () => {
  let go!: () => void;
  const hang = new Promise<void>((r) => (go = r));
  let late: Promise<unknown> | undefined;
  const w = world();
  const start = w.matchDeps.startMove;
  w.matchDeps.startMove = (r) => (late = hang.then(() => start(r))) as never;
  const out = await w.run();
  assert.deepEqual([out.issued, out.resold], [2, undefined]);
  go();
  assert.deepEqual(await late, { ok: false, reason: "resale-over" });
  assert.equal(moves.openMoves().length, 0);
  await w.finish();
  w.check("late");
});

test("a move written at the last moment stands: it is not minted as well", async () => {
  const w = world();
  const start = w.matchDeps.startMove;
  // On record, and its answer never comes.
  w.matchDeps.startMove = async (r) => { await start(r); return new Promise(() => {}); };
  const out = await w.run();
  assert.deepEqual([out.issued, out.resold], [1, 1]);
  await w.finish();
  w.check("last moment");
});

test("a ticket that could not be given up is neither minted nor refunded by the order: the worker sends its share back", async () => {
  for (const mint of ["ok", "fails"] as const) {
    const w = world({ total: 4101, mint, over: { startMove: async () => { throw new Error("rpc"); }, dropResale: () => false } });
    const out = await w.run();
    assert.deepEqual([out.issued, out.resold], [mint === "ok" ? 1 : 0, 1]);
    await w.finish();
    w.check(`unwritable, mint ${mint}`);
    assert.equal(w.refunded(w.buyer), mint === "ok" ? positionShare(4101, 2, 0) : 4101);
  }
});

test("the event is cancelled while a ticket is being checked: nothing is minted, and nothing moves", async () => {
  for (const says of ["EVENT_CANCELLED", "ok", "later"]) {
    const w = world({ check: async (_i, _c, x) => { x.cancelled = true; return says; } });
    const out = await w.run();
    assert.deepEqual([w.minted.length, moves.openMoves().length, out.refund.kind, out.resold], [0, 0, "queued-cancellation", undefined], says);
    await w.finish();
    w.check(says);
  }
});

test("whether it is cancelled stops being readable: the order still ends", async () => {
  let asked = 0;
  const w = world({ over: { cancellationGate: () => { if (asked++) throw new Error("torn"); return "open"; } } });
  const out = await w.run();
  assert.equal(out.issued + (out.resold ?? 0), 2);
  await w.finish();
  w.check("unreadable");
  assert.ok(asked > 2);
});

test("cancelled before anything: no listing is touched", async () => {
  const w = world();
  w.cancelled = true;
  await w.run();
  assert.deepEqual([rows.resalesOfBuyer(w.buyer), w.orderRefunds], [[], ["full"]]);
});

test("the server stops while a ticket is being checked: the order gives it up at once and mints", async () => {
  const w = world({ over: { patienceMs: 60_000 }, check: async (_i, _c, x) => { x.stopping = true; return "later"; } });
  const at = Date.now();
  assert.equal((await w.run()).issued, 2);
  assert.ok(Date.now() - at < 5_000);
});

test("both tickets of one seller's order, bought together and by two people moments apart", async () => {
  const w = world({ up: 2, oneSeller: true });
  assert.equal((await w.run()).resold, 2);
  await w.finish();
  w.check("together");
  assert.equal(w.refunded(w.sellers[0]!.session), 4000);
});

test("two orders for one ticket: one gets it, the other is minted its own", async () => {
  const w = world({ quantity: 1 });
  const first = claimForOrder({ sessionId: w.buyer, paymentIntentId: `pi_${w.buyer}`, account: ACCT, eventId: w.eventId, seriesId: "s", onChainEventId: w.EV, contract, quantity: 1, amountTotal: 2100, currency: "gbp", to: { email: "x" } }, w.matchDeps);
  assert.ok(first);
  const second = { ...w.session, id: `${w.buyer}x`, payment_intent: `pi_${w.buyer}x` };
  w.charges.set(`pi_${w.buyer}x`, { amount: 2100, refunds: [] });
  sales.recordSaleStub({ sessionId: second.id, paymentIntentId: second.payment_intent, connectedAccountId: ACCT, eventId: w.eventId, seriesId: "s", quantity: 1, amountTotal: 2100, unitPriceMinor: 2000, currency: "gbp" });
  const out = await fulfilPaidSession(second, 1_800_000_000, w.deps);
  assert.deepEqual([out.issued, out.resold], [1, undefined]);
});

test("not taken: unstamped, switched off, another price, account, contract or event, or a sale a restart would forget", async () => {
  const cases: Array<[string, Opts, ((w: World) => void)?]> = [
    ["unstamped", { stamped: false }],
    ["off", { over: { on: () => false } }],
    ["not on disk", { over: { isSaleOnDisk: () => false } }],
    ["cancellations unreadable", { over: { cancellationGate: () => "unknown" } }],
    ["price", {}, (w) => { sales.getSale(w.buyer)!.unitPriceMinor = 1999; }],
    ["no price", {}, (w) => { delete sales.getSale(w.buyer)!.unitPriceMinor; }],
    ["account", {}, (w) => { sales.getSale(w.sellers[0]!.session)!.connectedAccountId = "acct_2"; }],
    ["contract", {}, (w) => { sales.getSale(w.sellers[0]!.session)!.contract = "1:0xother"; }],
    ["onchain event", {}, (w) => { sales.getSale(w.sellers[0]!.session)!.onChainEventId = "0xother"; }],
    ["no email", {}, (w) => { delete w.session.metadata!.claimerEmail; w.session.metadata!.claimerAddress = BUYER; }],
    ["registration changed", {}, (w) => { w.session.metadata!.onChainContract = "1:0xother"; }],
  ];
  for (const [what, o, change] of cases) {
    const w = world(o);
    change?.(w);
    const out = await w.run();
    assert.deepEqual([rows.resalesOfBuyer(w.buyer).length, out.resold, listings.getListing(w.sellers[0]!.listing)!.state], [0, undefined, "open"], what);
  }
});

test("claiming breaks off half way: what was claimed is still counted", async () => {
  const w = world({ up: 2 });
  let calls = 0;
  const get = w.matchDeps.getSale;
  w.matchDeps.getSale = (s) => { if (s === w.sellers[1]!.session && ++calls) throw new Error("torn"); return get(s); };
  const out = await w.run();
  assert.deepEqual([calls, out.issued, out.resold], [1, 1, 1]);
  await w.finish();
  w.check("half way");
});

test("the disk fails for the listing's own file: the ticket still sells once", async () => {
  const w = world({ over: { matchListing: () => false } });
  await w.run();
  await w.finish();
  w.check("match not written");
});

test("the order cannot be written down: no ticket is moved for it", async () => {
  const w = world({ over: { recordOrderRef: () => false } });
  assert.deepEqual([(await w.run()).issued, moves.openMoves().length], [2, 0]);
  await w.finish();
  w.check("no order ref");
});

test("the production wiring is whole, and with the switch off no order takes a listing", async () => {
  const { liveMatchDeps } = await import("../src/lib/resale/match-live.js");
  for (const [name, f] of Object.entries(liveMatchDeps)) assert.equal(typeof f, "function", name);
  const w = world();
  const { liveFulfilmentDeps } = await import("../src/lib/stripe/fulfilment-live.js");
  const order = { sessionId: w.buyer, paymentIntentId: `pi_${w.buyer}`, account: ACCT, eventId: w.eventId, seriesId: "s", onChainEventId: w.EV, contract, quantity: 1, amountTotal: 2100, currency: "gbp", to: { email: "x" } };
  assert.equal(liveMatchDeps.on(), false);
  assert.equal(liveFulfilmentDeps.claimResales!(order), null);
  assert.ok(claimForOrder(order, { ...liveMatchDeps, on: () => true }), "the switch is all that stopped it");
});

test("shares: whatever was filled, the parts are the whole and none is below the ticket price", () => {
  for (let q = 1; q <= 10; q++) {
    for (const total of [q * 2000, q * 2000 + 1, q * 2100 - 1, 10_007 * q + 3]) {
      const each = Array.from({ length: q }, (_, i) => positionShare(total, q, i));
      assert.equal(each.reduce((a, b) => a + b, 0), total);
      assert.ok(each.every((s) => s >= Math.floor(total / q)));
      for (let bits = 0; bits < 1 << Math.min(q, 6); bits++) {
        const at = each.map((_, i) => i).filter((i) => bits & (1 << i));
        assert.equal(unfilledShare(total, q, at, 0) + at.reduce((a, i) => a + each[i]!, 0), total);
        assert.equal(unfilledShare(total, q, at, q - at.length), 0);
      }
    }
  }
});

test("anything failing anywhere, with the worker looking in at every step: everybody ends with one thing", async () => {
  let seed = 7;
  const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  const seen: Record<string, number> = {};
  for (let i = 0; i < 150; i++) {
    const quantity = 1 + Math.floor(rnd() * 4), up = Math.floor(rnd() * 5), answers = Array.from({ length: 40 }, () => rnd());
    let k = 0;
    const flaky = answers[0]! < 0.25, w = world({
      quantity, up, total: quantity * 2000 + Math.floor(rnd() * 400), oneSeller: rnd() < 0.3, wallet: rnd() < 0.5, refuseMoves: rnd() < 0.3 ? 1 : 0, mint: rnd() < 0.35 ? "fails" : "ok",
      between: (x) => x.pass(),
      check: async (_s, _c, x) => { const a = answers[++k % 40]!; if (a > 0.97) x.cancelled = true; return a < 0.12 ? "later" : a < 0.2 ? "CHECKED_IN" : a < 0.25 ? "no-end" : "ok"; },
    });
    if (flaky) {
      const { startMove: start, dropResale: drop } = w.matchDeps;
      w.matchDeps.startMove = async (r) => { const a = answers[++k % 40]!; if (a < 0.4) throw new Error("rpc"); const s = await start(r); if (a < 0.55) throw new Error("lost answer"); return s; };
      w.matchDeps.dropResale = (id, why) => (answers[++k % 40]! < 0.4 ? false : drop(id, why));
    }
    const out = await w.run();
    await w.finish();
    w.check(`case ${i}`);
    for (const key of [out.resold ? "resold" : "", out.refund.kind, w.moved.length ? "moved" : "", rows.resalesOfBuyer(w.buyer).some((r) => r.state === "unwound") ? "unwound" : "", rows.resalesOfBuyer(w.buyer).some((r) => r.state === "dropped") ? "dropped" : ""]) if (key) seen[key] = (seen[key] ?? 0) + 1;
  }
  for (const key of ["resold", "moved", "unwound", "dropped", "created", "queued-cancellation"]) assert.ok((seen[key] ?? 0) >= 5, `${key} hardly happened: ${JSON.stringify(seen)}`);
});
