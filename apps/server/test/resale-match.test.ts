/**
 * A paid order that takes tickets put up for resale (lib/resale/match.ts in lib/stripe/fulfilment.ts), with the real
 * records, move engine, refund worker and listing repair; only the chain and Stripe are fakes, and both keep accounts.
 *
 * What must never happen: a buyer with a ticket AND its money, or neither; a seller with both, or neither; one ticket
 * sold to two people; an order with no resold ticket that behaves any differently.
 */
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { keccak256, Wallet } from "ethers";
import type { MintJournal } from "../src/lib/chain/event-contract-ledger.js";
import type { FulfilmentDeps, FulfilmentSession } from "../src/lib/stripe/fulfilment.js";
import type { MatchDeps } from "../src/lib/resale/match.js";
import type { MoveDeps, MoveRequest } from "../src/lib/ticket-move/engine.js";
import type { ChargeRefund, WorkerDeps } from "../src/lib/resale/worker.js";
process.chdir(mkdtempSync(join(tmpdir(), "woco-resale-match-")));
process.env.EMAIL_HASH_SECRET ??= "0".repeat(64);
process.env.PAYMENT_QUOTE_SECRET ??= "p".repeat(64);
const { fulfilPaidSession } = await import("../src/lib/stripe/fulfilment.js");
const { claimForOrder } = await import("../src/lib/resale/match.js");
const sales = await import("../src/lib/stripe/ticket-sales.js");
const paid = await import("../src/lib/stripe/paid-orders.js");
const live = await import("../src/lib/stripe/paid-orders-live.js");
const { positionShare, unfilledShare } = await import("../src/lib/stripe/order-counts.js");
const rows = await import("../src/lib/resale/resales.js");
const listings = await import("../src/lib/resale/store.js");
const { settleListings } = await import("../src/lib/resale/settle-listings.js");
const { runResales } = await import("../src/lib/resale/worker.js");
const moves = await import("../src/lib/ticket-move/store.js");
const { startMove, runMove } = await import("../src/lib/ticket-move/engine.js");
const { isAnEnd, redeliver } = await import("../src/lib/stripe/unfinished-sales.js");

const LEDGER = "0x" + "c1".repeat(20), KEY = `42161:${LEDGER}`, ACCT = "acct_1", ORG = "0x" + "11".repeat(20), BUYER = "0x" + "22".repeat(20);
const contract = { chainId: 42161, address: LEDGER, version: "ledger2" as const };
const { sellable } = await import("../src/lib/resale/eligible.js");
/** When every buyer here was given their hold, and until about when they could pay. */
const HELD = Date.now(), BY = HELD + 40 * 60_000;
let n = 0;
/** A stopped server's order waits here for ever, until the tests are done. */
let done = false;
after(() => { done = true; });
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
  /** The real rules for what may sell (eligible.ts), on the real records. */
  rules?: boolean;
  /** The server dies at this await. */
  dieAt?: number;
  /** Run at every await of the order. */
  between?: (w: World) => Promise<void>;
}
type World = ReturnType<typeof world>;

function world(o: Opts = {}) {
  clean();
  const id = ++n, EV = "0x" + id.toString(16).padStart(64, "0"), eventId = `ev${id}`, unit = 2000;
  const quantity = o.quantity ?? 2, total = o.total ?? quantity * 2100;
  let clock = Date.now(), slot = 500, calls = new Map<number, number>(), steps = 0, dead = false, died = () => {}, refuse = o.refuseMoves ?? 0;
  const running = new Set<string>(), death = new Promise<"died">((r) => (died = () => r("died")));
  const w = {
    eventId, EV, to: new Map<number, string>(), orders: [] as Array<{ session: string; quantity: number; total: number; emailed: number[]; handedOver: boolean }>, cancelled: false, stopping: false, owner: new Map<number, string>(), charges: new Map<string, { amount: number; refunds: ChargeRefund[] }>(),
    moved: [] as number[], accounts: [] as Array<[number, string]>, minted: [] as number[][], queued: 0, hold: [] as Array<string | number>, stored: [] as string[], released: 0, attendees: 0, consents: 0, flagged: 0, orderEmails: 0,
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
    const l = listings.openListing({ eventId, seriesId: "s", slot: i, owner, sessionId: session, unitPriceMinor: unit, currency: "gbp", by: { kind: "payer" }, sellerCard: `card${i}` }, clock + i)!;
    sellers.push({ session, slot: i, listing: l.id });
  }
  const buyer = `cs_b${id}`;
  sale(buyer, quantity, total);
  w.orders.push({ session: buyer, quantity, total, emailed: [], handedOver: false });
  running.add(buyer);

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
    deliver: async (m) => { w.moved.push(m.slot); w.to.set(m.slot, m.toSession); if (m.account) w.accounts.push([m.slot, m.account]); return true; },
    mayMove: rows.mayMove, isLetIn: () => false, moveMade: rows.moveMade, now: () => clock, sleep: async (ms) => { clock += ms; },
  };
  const workerDeps: WorkerDeps = {
    isBeingFulfilled: (s) => running.has(s), moveOf: moves.moveOfResale, movesOfSale: moves.movesOfSale, checkins: () => [], takeBack: () => true,
    soldOn: (r) => sales.getSale(r.seller.sessionId)?.released?.[String(r.slot)]?.toSession === r.buyer.sessionId,
    charge: async (pi) => ({ id: pi, amount: w.charges.get(pi)!.amount, disputed: false }), refunds: async (c) => w.charges.get(c)!.refunds, disputes: async () => [],
    refund: async (p) => refund(p.paymentIntentId, p.amount, { kind: p.kind, resaleId: p.resaleId, verified: true }), refunded: async () => {}, now: () => clock,
  };
  w.pass = async () => { await runResales(workerDeps); settleListings(); };
  const step = async () => {
    await null;
    if (++steps === o.dieAt) { dead = true; died(); }
    if (dead) await new Promise(() => {});
    if (o.between) await o.between(w);
  };
  const rules: Parameters<typeof sellable>[0] = {
    salesReadable: () => true, saleHolding: sales.saleHolding, issuedOwner: sales.issuedOwner, isSaleVoid: sales.isSaleVoid, isOrderErased: () => false, contentVerdict: () => "open", resaleStopped: () => false, cancellationGate: () => (w.cancelled ? "cancelled" : "open"),
    getEvent: async () => { await step(); return { startDate: "2099-06-01T20:00:00Z", resale: { stopsMinutesAfterStart: -60 }, series: [{ seriesId: "s", name: "G", payment: { price: "20.00", currency: "GBP" } }] } as never; },
    contractFor: () => contract, eventEndMs: async () => { await step(); return Date.parse("2099-06-02T02:00:00Z"); }, isLetIn: () => false, bindingOf: () => undefined,
    ticketMoving: moves.ticketMoving, movesOfSale: moves.movesOfSale, now: () => clock + 3_600_000,
  };
  const matchDeps: MatchDeps = {
    on: () => true, isSaleOnDisk: sales.isSaleOnDisk, getSale: sales.getSale, cancellationGate: () => (w.cancelled ? "cancelled" : "open"),
    openListings: () => listings.openListings().filter((l) => l.eventId === eventId), claimResale: rows.claimResale, matchListing: listings.matchListing, isLetIn: () => false, dropResale: rows.dropResale, resalesOfBuyer: rows.resalesOfBuyer,
    settleListings: () => void settleListings(),
    sellable: async (l) => {
      if (o.rules) return sellable(rules, l);
      const i = l.slot, call = (calls.get(i) ?? 0) + 1;
      calls.set(i, call);
      await step();
      const v = o.check ? await o.check(i, call, w) : "ok";
      if (v === "later") return { ok: false, status: 503, code: "UNREADABLE", error: "" };
      if (v !== "ok" && v !== "no-end") return { ok: false, status: 409, code: v, error: "" };
      return { ok: true, closesAtMs: clock + 3_600_000, endKnown: v === "ok" } as never;
    },
    holdLive: () => false, promisedToOthers: () => [],
    recordOrderRef: (x, ref) => sales.recordSaleSlots(x.sessionId, x.onChainEventId, KEY, [], ref) && sales.isSaleOnDisk(x.sessionId),
    startMove: (r) => startMove(r, moveDeps), runMove: () => void w.queued++, takingSales: () => dead || !w.stopping, now: () => (dead && !done ? 0 : Date.now()), patienceMs: 60, askAgainMs: 3, ...o.over,
  };
  let burner = 0;
  const deps = {
    hashEmail: (e: string) => `h:${e}`, resolveSiteEventSigner: async () => null, eventKeys: async () => { await step(); return { kind: "record", creator: ORG, feedSigner: ORG, orderKeyRef: "0b".repeat(32) }; },
    getEvent: async () => { await step(); return { title: "T", startDate: "2099-06-01T20:00:00Z", endDate: "2099-06-02T02:00:00Z", creatorAddress: ORG, series: [{ seriesId: "s", name: "G", totalSupply: 50, onChainEventId: EV }] }; },
    chainEventEndMs: async () => { await step(); return null; }, saleContractFor: () => ({ ok: true, contract }), lookupOnChainEventId: () => EV, registrationSeatingFor: () => null,
    takingSales: () => true, saleRefunded: () => false, now: () => Date.now(), sleep: async () => {},
    recordHeldPayout: () => {}, flagPayoutRecheck: () => { w.flagged++; }, getOrganiserByStripeAccount: () => ORG,
    orderRefInOtherSale: () => false, claimHeldOrder: () => true, isOrderStored: () => true, storeHeldOrder: async (r: string) => { w.hold.push("box"); w.stored.push(r); return r; }, releaseHeldOrder: () => { w.released++; return true; },
    generateBurner: () => ({ address: "0x" + (0xb000000 + id * 100 + ++burner).toString(16).padStart(40, "0"), signMessage: async () => "sig" }), orderBurners: () => assert.fail("not on this version"), onChainBatchMax: 100,
    batchClaimForOnChain: async (_e: string, owners: string[], _r: string, _c: unknown, journal?: MintJournal) => {
      await step();
      const raw = "0x" + (++n).toString(16).padStart(8, "0");
      assert.equal(journal!.signed({ hash: keccak256(raw), nonce: n, from: ORG, fromBlock: 1, raw }), true);
      const how = typeof o.mint === "function" ? await o.mint() : (o.mint ?? "ok");
      if (how === "fails") throw new Error("Insufficient supply");
      const got = owners.map(() => slot++);
      got.forEach((s, i) => w.owner.set(s, owners[i]!));
      w.minted.push(got);
      await step();
      return got;
    },
    orderTaken: live.orderTaken, beginPaidOrder: paid.beginPaidOrder, mintJournal: live.mintJournal, closePaidOrder: paid.closePaidOrder, recordSaleSlots: sales.recordSaleSlots, recordTicketsEmailed: sales.recordTicketsEmailed, recordAutoRefund: sales.recordAutoRefund,
    holdingReceiptsOn: () => false, noteHoldingMissed: () => {}, bindTicket: (b: { edition: number; parentAddress: string }) => { w.accounts.push([b.edition - 1, b.parentAddress]); return true; },
    consumeReservation: () => { w.hold.push("over"); return { quantity }; }, holdFilled: (_id: string, k: number) => void w.hold.push(k), trimToStock: () => void w.hold.push("trim"), cancellationGate: () => (w.cancelled ? "cancelled" : "open"),
    enqueueCancellationRefund: () => { w.orders[0]!.handedOver = true; w.orderRefunds.push("full"); refund(`pi_${buyer}`, left(`pi_${buyer}`)); },
    createRefund: async (p: { payment_intent: string; amount?: number }) => { await step(); w.orderRefunds.push(p.amount ?? "full"); return refund(p.payment_intent, p.amount ?? left(p.payment_intent)); },
    recordPendingRefund: (p: { error: string }) => { throw new Error(`Stripe refused a refund: ${p.error}`); },
    captureCheckoutConsent: () => { w.consents++; }, recordAttendeeEmail: () => { w.attendees++; }, holdTicketCopy: async () => true, getSiteTheme: async () => null,
    sendTicketEmail: async (e: { tickets: Array<{ edition: number }> }) => { w.orderEmails++; w.orders[0]!.emailed.push(...e.tickets.map((t) => t.edition - 1)); }, sealDoorEntries: async () => true, recordUndeliveredTicket: () => {},
    claimResales: (order: Parameters<typeof claimForOrder>[0], count: (k: number) => void) => claimForOrder(order, matchDeps, count),
  } as unknown as FulfilmentDeps;
  const session: FulfilmentSession = {
    id: buyer, amount_total: total, currency: "gbp", payment_intent: `pi_${buyer}`, customer_details: { name: "Bo" },
    metadata: { eventId, seriesId: "s", quantity: String(quantity), connectedAccountId: ACCT, onChainEventId: EV, onChainContract: KEY, reservationId: "r1", orderRef: "ef".repeat(32), claimerEmail: "b@example.com", marketingMode: "consent", marketingTicked: "1", marketingVersion: "1", marketingSurface: "order-form", ...(o.stamped === false ? {} : { resale: "1", resaleHeldAt: new Date(HELD).toISOString(), resaleBy: new Date(BY).toISOString() }), ...(o.wallet ? { claimerAddress: BUYER } : {}) },
  };
  const run = async () => {
    const out = await fulfilPaidSession(session, 1_800_000_000, deps);
    running.delete(buyer);
    return out;
  };
  /** Somebody else's order, to run beside the first. */
  const another = (q: number, amount: number) => {
    const mine = { session: `${buyer}_${w.orders.length}`, quantity: q, total: amount, emailed: [] as number[], handedOver: false }, pi = `pi_${mine.session}`;
    sale(mine.session, q, amount);
    w.orders.push(mine);
    running.add(mine.session);
    const theirs = { ...deps, consumeReservation: () => ({ quantity: q }),
      enqueueCancellationRefund: () => { mine.handedOver = true; refund(pi, left(pi)); },
      sendTicketEmail: async (e: { tickets: Array<{ edition: number }> }) => { mine.emailed.push(...e.tickets.map((t) => t.edition - 1)); } } as unknown as FulfilmentDeps;
    return async () => {
      const out = await fulfilPaidSession({ ...session, id: mine.session, payment_intent: pi, amount_total: amount, metadata: { ...session.metadata, quantity: String(q) } }, 1_800_000_000, theirs);
      running.delete(mine.session);
      return out;
    };
  };
  /** The order up to where the server died, and the server started again on what reached the disk. False: it got to its end. */
  const runUntilItDies = async () => {
    if ((await Promise.race([run(), death])) !== "died") return false;
    running.clear();
    for (const x of [rows, listings, moves]) x.__restartForTests();
    sales.__resetForTests();
    return true;
  };
  /** Everything the workers would do from here, with the clock moving on. */
  const finish = async () => {
    for (let i = 0; i < 6; i++) {
      for (const m of moves.openMoves()) await runMove(m.id, { ...moveDeps, slotOwner: async (_c, _e, s) => w.owner.get(s)! });
      await w.pass();
      clock += 61 * 60_000;
    }
  };
  const refunded = (s: string) => w.charges.get(`pi_${s}`)!.refunds.reduce((a, r) => a + r.amount, 0);
  /** The rule, for everybody in it. */
  const check = (what: string) => {
    const all = [...w.orders.flatMap((x) => x.emailed), ...w.moved], everyRow = w.orders.flatMap((x) => rows.resalesOfBuyer(x.session, eventId));
    assert.equal(new Set(all).size, all.length, `${what}: one ticket twice`);
    for (const x of w.orders) checkOrder(x, what);
    for (const r of everyRow) assert.ok(["dropped", "paid", "unwound"].includes(r.state), `${what}: a row left ${r.state}`);
    checkSellers(everyRow, what);
  };
  const checkOrder = ({ session: buyer, quantity, total, emailed, handedOver }: (typeof w.orders)[number], what: string) => {
    const got = [...emailed, ...w.moved.filter((s) => w.to.get(s) === buyer)];
    assert.ok(got.length <= quantity, `${what}: ${got.length} tickets for ${quantity}`);
    const back = refunded(buyer), missing = quantity - got.length;
    // Whichever places went unfilled, their shares: none short, none over.
    const low = missing === 0 ? 0 : Math.floor((total * missing) / quantity) - missing, high = missing === 0 ? 0 : Math.ceil((total * missing) / quantity) + missing;
    // Handed to the event's cancellation: everything back, whatever they hold. One cancelled later
    // than the order's last look is an ordinary sale, which that job finds by itself.
    if (handedOver) assert.equal(back, total, `${what}: cancelled`);
    else assert.ok(back >= low && back <= high && (missing < quantity || back === total) && (missing > 0 || back === 0), `${what}: ${got.length} of ${quantity} tickets and ${back} of ${total} back`);
  };
  const checkSellers = (mine: ReturnType<typeof rows.resalesOfBuyer>, what: string) => {
    for (const s of sellers) {
      const sold = w.moved.includes(s.slot);
      const paid = w.charges.get(`pi_${s.session}`)!.refunds.filter((r) => mine.some((x) => x.slot === s.slot && x.id === r.mark?.resaleId)).reduce((a, r) => a + r.amount, 0);
      assert.equal(paid, sold ? unit : 0, `${what}: seller of ${s.slot} ${sold ? "sold it" : "has it"} and got ${paid}`);
      const l = listings.getListing(s.listing)!;
      if (sold) assert.deepEqual([l.state, l.closedFor], ["closed", "SOLD"], what);
      else assert.notEqual(l.state, "matched", `${what}: a listing left in nobody's hands`);
    }
  };
  return Object.assign(w, { run, another, runUntilItDies, refund, finish, check, sellers, buyer, refunded, matchDeps, session, deps });
}

test("one of two was there: that one is theirs, the other's share goes back, and nothing is ever minted", async () => {
  const w = world({ total: 4101 });
  const out = await w.run();
  assert.deepEqual([out.issued, out.resold, isAnEnd(out, false)], [0, 1, true]);
  assert.deepEqual([w.minted, w.stored.length, w.consents, w.orderRefunds], [[], 1, 1, [positionShare(4101, 2, 1)]]);
  assert.equal(rows.resalesOfBuyer(w.buyer, undefined)[0]!.sellerCard, "card0", "the sale counts against the seller's card");
  await w.finish();
  w.check("one of two");
  assert.deepEqual([w.moved, w.refunded(w.sellers[0]!.session)], [[0], 2000]);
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

test("an order without the stamp is minted its tickets as ever, whatever is put up", async () => {
  const w = world({ up: 2, stamped: false, wallet: true });
  const out = await w.run();
  assert.deepEqual([out.issued, out.resold, w.minted.map((m) => m.length), w.accounts], [2, undefined, [2], [[500, BUYER]]]);
  assert.equal(listings.openListings().filter((l) => l.eventId === w.eventId).length, 2);
  await w.finish();
  w.check("ordinary");
});

test("its hold gone and somebody else holding the ticket: left for them; with its own hold live, it is theirs", async () => {
  for (const [live, resold] of [[false, undefined], [true, 1]] as const) {
    const w = world({ quantity: 1, over: { holdLive: () => live, promisedToOthers: () => [{ at: HELD, seats: 1 }] as never } });
    assert.equal((await w.run()).resold, resold);
    await w.finish();
    w.check(`live ${live}`);
  }
});

test("its hold gone and two others waiting: a ticket is theirs while either would go without, and no longer", async () => {
  const later = HELD + 60_000;
  for (const [up, resold] of [[2, undefined], [3, 1]] as const) {
    const w = world({ quantity: 1, up, over: { holdLive: () => false, promisedToOthers: () => [{ at: HELD, seats: 1 }, { at: later, seats: 1 }] as never } });
    assert.equal((await w.run()).resold, resold, `${up} up`);
    await w.finish();
    w.check(`${up} up`);
  }
});

test("the first waiting has two only they may have: the only other one is still the second's", async () => {
  const later = HELD + 60_000;
  for (const [up, resold] of [[3, undefined], [4, 1]] as const) {
    const w = world({ quantity: 1, up, over: { holdLive: () => false, promisedToOthers: () => [{ at: HELD - 60_000, seats: 1 }, { at: later, seats: 1 }] as never } });
    for (const s of w.sellers.slice(0, 2)) assert.ok(listings.setWinding(s.listing, "WITHDRAWN", HELD - 30_000));
    assert.equal((await w.run()).resold, resold, `${up} up`);
    await w.finish();
    w.check(`${up} up`);
  }
});

test("a stamp without its times: refunded, not guessed at", async () => {
  for (const k of ["resaleHeldAt", "resaleBy"]) {
    const w = world({ up: 2 });
    delete (w.session.metadata as Record<string, string>)[k];
    assert.deepEqual([(await w.run()).resold, w.minted], [undefined, []], k);
    await w.finish();
    w.check(k);
  }
});

test("a move called off after the order's own refund: the parts add up to what was paid", async () => {
  for (const [quantity, total] of [[2, 4101], [3, 6100], [3, 6001], [4, 8003]] as const) {
    const w = world({ quantity, total, refuseMoves: 1 });
    await w.run();
    await w.finish();
    assert.deepEqual([w.moved, w.refunded(w.buyer)], [[], total]);
    w.check(`${quantity} for ${total}`);
  }
});

test("the second ticket's share is its own, not a rounded half: sent back too, it leaves the order's refund whole", async () => {
  const w = world({ total: 4101, up: 2, refuseMoves: 1, check: async (i) => (i === 0 ? "CHECKED_IN" : "ok") });
  await w.run();
  await w.finish();
  assert.deepEqual([w.orderRefunds, w.refunded(w.buyer)], [[2051], 4101]);
  w.check("second place");
});

test("one of two falls through, whichever and however: the account goes with the one that did sell, and with one only", async () => {
  for (const bad of [0, 1]) {
    const w = world({ up: 2, wallet: true, check: async (i) => (i === bad ? "CHECKED_IN" : "ok") });
    await w.run();
    await w.finish();
    assert.deepEqual(w.accounts, [[1 - bad, BUYER]], `not checked in: ${1 - bad}`);
  }
  // Refused only as its move begins, before the other is as far, or after.
  for (const [slow, saved] of [[1, [[1, BUYER]]], [0, [[1, BUYER]]]] as const) {
    const w = world({ up: 2, wallet: true, over: { patienceMs: 5_000 }, check: async (i) => (i === slow ? (await new Promise((f) => setTimeout(f, 15)), "ok") : "ok") }), start = w.matchDeps.startMove;
    w.matchDeps.startMove = async (r) => (r.slot === 0 ? { ok: false, reason: "owner-changed" } : start(r));
    await w.run();
    await w.finish();
    assert.deepEqual(w.accounts, saved, `slow: ${slow}`);
  }
});

test("a listing that may not sell is closed for the reason, and the next one is taken", async () => {
  const w = world({ quantity: 1, up: 3, check: async (i) => (i === 0 ? "CHECKED_IN" : i === 1 ? "PRICE_CHANGED" : "ok") });
  const out = await w.run();
  assert.equal(out.resold, 1);
  await w.finish();
  w.check("third time lucky");
  assert.deepEqual(w.sellers.map((s) => listings.getListing(s.listing)!.closedFor), ["CHECKED_IN", "PRICE_CHANGED", "SOLD"]);
});

test("a ticket that cannot be checked is asked about again, and in the end refunded; its listing stays up", async () => {
  const w = world({ over: { patienceMs: 5_000 }, check: async (_i, call) => (call < 3 ? "later" : "ok") });
  assert.equal((await w.run()).resold, 1);
  for (const answer of ["later", "no-end"]) {
    const never = world({ check: async () => answer });
    const out = await never.run();
    assert.deepEqual([out.issued, out.resold, never.orderRefunds], [0, undefined, ["full"]], answer);
    await never.finish();
    never.check(answer);
    assert.equal(listings.getListing(never.sellers[0]!.listing)!.state, "open");
  }
});

test("the chain read hangs past the order's patience: refunded instead, and the move can no longer start", async () => {
  let go!: () => void;
  const hang = new Promise<void>((r) => (go = r));
  let late: Promise<unknown> | undefined;
  const w = world();
  const start = w.matchDeps.startMove;
  w.matchDeps.startMove = (r) => (late = hang.then(() => start(r))) as never;
  const out = await w.run();
  assert.deepEqual([out.issued, out.resold], [0, undefined]);
  go();
  assert.deepEqual(await late, { ok: false, reason: "resale-over" });
  assert.equal(moves.openMoves().length, 0);
  await w.finish();
  w.check("late");
});

test("a move written at the last moment stands: it is not refunded as well", async () => {
  const w = world();
  const start = w.matchDeps.startMove;
  // On record, and its answer never comes.
  w.matchDeps.startMove = async (r) => { await start(r); return new Promise(() => {}); };
  const out = await w.run();
  assert.deepEqual([out.issued, out.resold], [0, 1]);
  await w.finish();
  w.check("last moment");
});

test("a ticket that could not be given up is not refunded by the order: the worker sends its share back", async () => {
  const w = world({ total: 4101, over: { startMove: async () => { throw new Error("rpc"); }, dropResale: () => false } });
  const out = await w.run();
  assert.deepEqual([out.issued, out.resold, w.orderRefunds], [0, 1, [positionShare(4101, 2, 1)]]);
  await w.finish();
  w.check("unwritable");
  assert.equal(w.refunded(w.buyer), 4101);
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
  assert.equal(out.issued, 0);
  await w.finish();
  w.check("unreadable");
  assert.ok(asked > 2);
});

test("cancelled before anything: no listing is touched", async () => {
  const w = world();
  w.cancelled = true;
  await w.run();
  assert.deepEqual([rows.resalesOfBuyer(w.buyer, undefined), w.orderRefunds], [[], ["full"]]);
});

test("the server stops while a ticket is being checked: the order gives it up at once", async () => {
  const w = world({ over: { patienceMs: 60_000 }, check: async (_i, _c, x) => { x.stopping = true; return "later"; } });
  const at = Date.now();
  assert.equal((await w.run()).resold, undefined);
  assert.ok(Date.now() - at < 5_000);
});

test("a ticket whose seller is inside is not given to an order; the next one is", async () => {
  const w = world({ up: 2, over: { isLetIn: (l) => l.slot === 0 } });
  await w.run();
  await w.finish();
  assert.deepEqual(w.moved, [1]);
  const unread = world({ up: 1, over: { isLetIn: () => { throw new Error("unreadable"); } } });
  await unread.run();
  await unread.finish();
  assert.deepEqual(unread.moved, [0], "not known is asked again before it moves, not a refund");
});

test("its seller got in as it was about to move: off sale for that, and the next one is found", async () => {
  let first = true;
  const w = world({ up: 2, over: {} });
  const real = w.matchDeps.startMove;
  w.matchDeps.startMove = async (r) => { if (first) { first = false; return { ok: false, reason: "checked-in" }; } return real(r); };
  await w.run();
  await w.finish();
  assert.deepEqual([w.moved, listings.getListing(w.sellers[0]!.listing)!.closedFor], [[1], "CHECKED_IN"]);
});

test("both tickets of one seller's order, bought together", async () => {
  const w = world({ up: 2, oneSeller: true, rules: true });
  assert.equal((await w.run()).resold, 2);
  await w.finish();
  w.check("together");
  assert.equal(w.refunded(w.sellers[0]!.session), 4000);
});

test("both tickets of one seller's order, bought by two people at the same moment: each gets one", async () => {
  const w = world({ quantity: 1, up: 2, oneSeller: true, rules: true });
  const other = w.another(1, 2150);
  const [a, b] = await Promise.all([w.run(), other()]);
  assert.deepEqual([a.resold, b.resold, w.minted.length], [1, 1, 0]);
  await w.finish();
  w.check("two buyers");
  assert.deepEqual([w.to.get(0), w.to.get(1), w.refunded(w.sellers[0]!.session)], [w.orders[0]!.session, w.orders[1]!.session, 4000]);
});

test("the server dies at any step: the records finish what was begun, and the operator is told what is left to do", async () => {
  const saw: Record<string, number> = {};
  const shapes: Array<[string, Opts]> = [
    ["one of each", { total: 4101 }],
    ["all resold", { up: 2, total: 4101 }],
    ["one refused", { quantity: 3, up: 3, total: 6301, check: async (i) => (i === 0 ? "CHECKED_IN" : "ok") }],
    ["none left", { total: 4101, up: 0 }],
    ["ordinary", { total: 4101, stamped: false }],
    ["ordinary, and the mint fails", { total: 4101, stamped: false, mint: "fails" }],
    ["the move is refused", { total: 4101, refuseMoves: 1 }],
  ];
  for (const [name, o] of shapes) {
    for (let at = 1; ; at++) {
      const what = `${name}, dead at ${at}`, w = world({ ...o, dieAt: at });
      assert.ok(at < 40, `${what}: never ends`);
      if (!(await w.runUntilItDies())) break;
      await w.finish();
      const sale = sales.getSale(w.buyer)!, order = w.orders[0]!, own = () => w.charges.get(`pi_${w.buyer}`)!.refunds.filter((r) => !r.mark).reduce((a, r) => a + r.amount, 0);
      assert.equal(sale.fulfilling, true, `${what}: nobody is told`);
      const r = await redeliver(w.buyer, "op", {
        getSale: sales.getSale, beingFulfilled: () => false, paidOrder: paid.paidOrder, readMint: async () => (w.minted.length ? { kind: "minted", slots: w.minted.flat() } : { kind: "not-minted" }),
        resold: (s) => rows.resalesOfBuyer(s.sessionId, s.eventId).map((x) => ({ slot: x.slot, state: x.state, unwindMinor: x.unwindMinor })), refundedNow: async () => own(), buyerEmail: async () => "b@example.com",
        recordSlots: (s, slots, { mint }) => sales.recordSaleSlots(s.sessionId, mint.onChainEventId, KEY, slots),
        replaceOrder: async (_s, _to, _by, only) => { const slots = only ?? w.minted.flat(); order.emailed.push(...slots); return { ok: true, data: { tickets: slots.length, pending: 0, notSent: 0, notStarted: 0, sentTo: "" } as never }; },
        finished: () => true,
      });
      const said = r.ok ? "" : r.error, amount = /refund only (\d+)/.exec(said)?.[1];
      saw[r.ok ? "ok" : r.code] = (saw[r.ok ? "ok" : r.code] ?? 0) + 1;
      // The operator does as told.
      if (!r.ok && r.code === "NOTHING_MINTED") w.refund(`pi_${w.buyer}`, amount ? Number(amount) : order.total);
      if (!r.ok && r.code === "REFUND_BEGUN" && own() === 0) w.refund(`pi_${w.buyer}`, order.total - rows.resalesOfBuyer(w.buyer, undefined).filter((x) => x.state !== "dropped").reduce((a, x) => a + x.unwindMinor, 0));
      w.check(`${what}, told ${r.ok ? "ok" : r.code}`);
    }
  }
  for (const k of ["ok", "NOTHING_MINTED", "REFUND_BEGUN"]) assert.ok(saw[k], `${k} never happened: ${JSON.stringify(saw)}`);
});

test("two orders for one ticket: one gets it, the other its money back", async () => {
  const w = world({ quantity: 1 });
  const first = claimForOrder({ sessionId: w.buyer, paymentIntentId: `pi_${w.buyer}`, account: ACCT, eventId: w.eventId, seriesId: "s", onChainEventId: w.EV, contract, quantity: 1, amountTotal: 2100, currency: "gbp", to: { email: "x" }, heldAt: HELD, resaleBy: BY }, w.matchDeps);
  assert.ok(first);
  const second = { ...w.session, id: `${w.buyer}x`, payment_intent: `pi_${w.buyer}x` };
  w.charges.set(`pi_${w.buyer}x`, { amount: 2100, refunds: [] });
  sales.recordSaleStub({ sessionId: second.id, paymentIntentId: second.payment_intent, connectedAccountId: ACCT, eventId: w.eventId, seriesId: "s", quantity: 1, amountTotal: 2100, unitPriceMinor: 2000, currency: "gbp" });
  const out = await fulfilPaidSession(second, 1_800_000_000, w.deps);
  assert.deepEqual([out.issued, out.resold, w.refunded(second.id)], [0, undefined, 2100]);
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
    assert.deepEqual([rows.resalesOfBuyer(w.buyer, undefined).length, out.resold, listings.getListing(w.sellers[0]!.listing)!.state], [0, undefined, "open"], what);
  }
});

test("claiming breaks off half way: what was claimed is still counted", async () => {
  const w = world({ up: 2 });
  let calls = 0;
  const get = w.matchDeps.getSale;
  w.matchDeps.getSale = (s) => { if (s === w.sellers[1]!.session && ++calls) throw new Error("torn"); return get(s); };
  const out = await w.run();
  assert.deepEqual([calls, out.issued, out.resold], [1, 0, 1]);
  await w.finish();
  w.check("half way");
});

test("one listing cannot be claimed: the next one is tried", async () => {
  const w = world({ quantity: 1, up: 2 }), claim = w.matchDeps.claimResale;
  w.matchDeps.claimResale = (r) => (r.slot === 0 ? null : claim(r));
  assert.equal((await w.run()).resold, 1);
  await w.finish();
  w.check("next one");
  assert.deepEqual(w.moved, [1]);
});

test("the disk fails for the listing's own file: the ticket still sells once", async () => {
  const w = world({ over: { matchListing: () => false } });
  await w.run();
  await w.finish();
  w.check("match not written");
});

test("the order cannot be written down: no ticket is moved for it", async () => {
  const w = world({ over: { recordOrderRef: () => false } });
  assert.deepEqual([(await w.run()).resold, moves.openMoves().length], [undefined, 0]);
  await w.finish();
  w.check("no order ref");
});

test("the order's own record cannot be written: that counts as not recorded", async () => {
  const { liveMatchDeps } = await import("../src/lib/resale/match-live.js");
  const w = world(), file = join(process.cwd(), ".data", "ticket-sales.json");
  const order = { sessionId: w.buyer, paymentIntentId: `pi_${w.buyer}`, account: ACCT, eventId: w.eventId, seriesId: "s", onChainEventId: w.EV, contract, quantity: 1, amountTotal: 2100, currency: "gbp", to: { email: "x" }, heldAt: HELD, resaleBy: BY };
  assert.equal(liveMatchDeps.recordOrderRef(order, "ab".repeat(32)), true);
  rmSync(file, { force: true });
  mkdirSync(join(file, "x"), { recursive: true });
  assert.equal(liveMatchDeps.recordOrderRef(order, "ab".repeat(32)), false);
  rmSync(file, { recursive: true });
});

test("the production wiring is whole, and with the switch off no order takes a listing", async () => {
  const { liveMatchDeps } = await import("../src/lib/resale/match-live.js");
  for (const [name, f] of Object.entries(liveMatchDeps)) assert.equal(typeof f, "function", name);
  const w = world();
  const { liveFulfilmentDeps } = await import("../src/lib/stripe/fulfilment-live.js");
  const order = { sessionId: w.buyer, paymentIntentId: `pi_${w.buyer}`, account: ACCT, eventId: w.eventId, seriesId: "s", onChainEventId: w.EV, contract, quantity: 1, amountTotal: 2100, currency: "gbp", to: { email: "x" }, heldAt: HELD, resaleBy: BY };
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

test("two people buying at once, the workers looking in at every step: one ticket, one buyer", async () => {
  let seed = 11, both = 0, busy = false;
  const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  for (let i = 0; i < 80; i++) {
    const q = 1 + Math.floor(rnd() * 3), q2 = 1 + Math.floor(rnd() * 3), cancelAt = rnd() < 0.15 ? Math.floor(rnd() * 20) : -1;
    let k = 0;
    const w = world({
      quantity: q, total: q * 2000 + Math.floor(rnd() * 300), up: 1 + Math.floor(rnd() * 4), oneSeller: rnd() < 0.4, rules: true, refuseMoves: rnd() < 0.3 ? 1 : 0, mint: rnd() < 0.3 ? "fails" : "ok",
      between: async (x) => {
        if (k++ === cancelAt) x.cancelled = true;
        if (busy) return;
        busy = true;
        try { await x.pass(); } finally { busy = false; }
      },
    });
    const other = w.another(q2, q2 * 2000 + Math.floor(rnd() * 300));
    const [a, b] = await Promise.all([w.run(), other()]);
    if (a.resold && b.resold) both++;
    await w.finish();
    w.check(`pair ${i}`);
  }
  assert.ok(both >= 10, `both took a resold one only ${both} times`);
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
    for (const key of [out.resold ? "resold" : "", out.refund.kind, w.moved.length ? "moved" : "", rows.resalesOfBuyer(w.buyer, undefined).some((r) => r.state === "unwound") ? "unwound" : "", rows.resalesOfBuyer(w.buyer, undefined).some((r) => r.state === "dropped") ? "dropped" : ""]) if (key) seen[key] = (seen[key] ?? 0) + 1;
  }
  for (const key of ["resold", "moved", "unwound", "dropped", "created", "queued-cancellation"]) assert.ok((seen[key] ?? 0) >= 5, `${key} hardly happened: ${JSON.stringify(seen)}`);
});

test("a resale order is never minted, whatever became of the tickets put up, and every penny accounted for", async () => {
  const cases: Array<[string, Opts, number]> = [
    ["all there", { up: 2 }, 2],
    ["one gone", { up: 1, total: 4101 }, 1],
    ["none left", { up: 0, total: 4101 }, 0],
    ["one may not sell", { up: 2, check: async (i) => (i === 0 ? "CHECKED_IN" : "ok") }, 1],
    ["none can be checked", { up: 2, check: async () => "later" }, 0],
    ["switched off since", { up: 2, over: { on: () => false } }, 0],
    ["the records throw", { up: 2, over: { openListings: () => { throw new Error("disk"); } } }, 0],
  ];
  for (const [what, o, resold] of cases) {
    const w = world(o);
    const out = await w.run();
    await w.finish();
    assert.deepEqual([w.minted, out.issued, out.resold ?? 0, isAnEnd(out, false)], [[], 0, resold, true], what);
    w.check(what);
  }
});

test("the buyer's hold stops counting a ticket the moment a seller's takes its place, and ends with the order", async () => {
  const w = world({ quantity: 2, up: 1 });
  await w.run();
  assert.deepEqual([w.hold[0], w.hold.includes("over")], [1, true]);
  const lost = world({ quantity: 1, up: 1, check: async () => "CHECKED_IN" });
  await lost.run();
  assert.deepEqual(lost.hold.slice(0, 3), [1, "trim", 0], "given up: it counts again");
  const slow = world({ quantity: 2, up: 2, check: async (i) => (i === 0 ? "CHECKED_IN" : "later") });
  const running = slow.run();
  await new Promise((r) => setTimeout(r, 30));
  const seen = [...slow.hold];
  await running;
  assert.deepEqual(seen, [1, 2, "trim", 1], "at once, not when the slow one is settled too");
});

test("a move's deadline is when the last purchase can end, and one asked for after it leaves the listing alone", async () => {
  const asked: MoveRequest[] = [];
  let closesAtMs = 0;
  const w = world({ quantity: 1, up: 1, over: {
    sellable: async () => ({ ok: true, closesAtMs, endKnown: true }) as never,
    startMove: async (r) => { asked.push(r); return { ok: false, reason: "too-late" }; },
  } });
  const now = Date.now();
  for (const [closed, last] of [[now, now + 50 * 60_000], [now - 49 * 60_000, BY + 3 * 60_000]] as const) {
    closesAtMs = closed;
    asked.length = 0;
    await w.run();
    assert.deepEqual(asked.map((r) => r.notAfter), [new Date(last).toISOString()]);
  }
  assert.equal(listings.openListings().filter((l) => l.eventId === w.eventId).length, 1, "left for those who held one in time");
});

test("resale is over for this order: it asks for no other listing, and leaves them all up", async () => {
  let asked = 0;
  const w = world({ quantity: 1, up: 3, check: async () => { asked++; return "RESALE_CLOSED"; } });
  await w.run();
  assert.deepEqual([asked, listings.openListings().filter((l) => l.eventId === w.eventId).length], [1, 3]);
});
