/**
 * What was signed for each paid order (lib/stripe/paid-orders.ts). What must never happen: a
 * signature that is not on disk is sent; an order is signed for twice after a restart; a file we
 * cannot read is written over or read as "nothing was signed"; a sale is taken that could not be
 * written down; a record goes while its mint may still land.
 */
import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import http from "node:http";
import https from "node:https";
import { keccak256 } from "ethers";
import { Hono } from "hono";
import type { PaidOrder } from "../src/lib/stripe/paid-orders.js";
import type { SweepDeps } from "../src/lib/stripe/paid-orders-sweep.js";
import type { TicketSale } from "../src/lib/stripe/ticket-sales.js";

process.chdir(mkdtempSync(join(tmpdir(), "woco-paid-orders-")));
process.env.EMAIL_HASH_SECRET ??= "0".repeat(64);
process.env.FEED_PRIVATE_KEY ??= "11".repeat(32);
process.env.PAYMENT_QUOTE_SECRET = "test-secret-paid-orders-0123456789abcdef";
process.env.STRIPE_SECRET_KEY = "sk_test_route_suite_no_network";
delete process.env.STRIPE_WEBHOOK_SECRET;
delete process.env.STRIPE_WEBHOOK_SECRET_PLATFORM;
if (process.env.NODE_ENV === "production") delete process.env.NODE_ENV;
const refuse = () => { throw new Error("no network in this suite"); };
globalThis.fetch = refuse as unknown as typeof fetch;
(http as unknown as Record<string, unknown>)["request"] = refuse;
(https as unknown as Record<string, unknown>)["request"] = refuse;

const p = await import("../src/lib/stripe/paid-orders.js");
const live = await import("../src/lib/stripe/paid-orders-live.js");
const sweeper = await import("../src/lib/stripe/paid-orders-sweep.js");

const DIR = join(".data", "paid-orders");
const EV = "0x" + "ab".repeat(32), LEDGER = "0x" + "C1".repeat(20), A = "0x" + "A1".repeat(20), B = "0x" + "b2".repeat(20);
const mint = { contract: { chainId: 42161, address: LEDGER, version: "ledger2" as const }, onChainEventId: EV, orderRef: "ef".repeat(32), owners: [A, B] };
const times = { startedAt: 1_000, sendBy: 541_000 };
const tx = (n: number) => { const raw = "0x02" + n.toString(16).padStart(4, "0"); return { hash: keccak256(raw), nonce: n, from: "0x" + "05".repeat(20), fromBlock: 9, raw }; };
const BLOCK = { number: 12, blockHash: "0x" + "bb".repeat(32) };
const onDisk = (id: string) => JSON.parse(readFileSync(join(DIR, `${id}.json`), "utf-8")) as PaidOrder & Record<string, unknown>;
let n = 0;
const fresh = () => `cs_${++n}`;
/** Writes fail: the directory takes no new file. */
const block = () => { mkdirSync(DIR, { recursive: true }); chmodSync(DIR, 0o500); };
const unblock = () => chmodSync(DIR, 0o700);
beforeEach(() => { if (existsSync(DIR)) unblock(); p.__restartForTests(); });

test("every step is on disk before its call returns, and a restart after any of them knows all of it", () => {
  const id = fresh();
  const steps: Array<[string, () => unknown, unknown]> = [
    ["begun", () => p.beginPaidOrder(id, mint, times), "begun"],
    ["signed", () => p.recordAttempt(id, tx(4)), true],
    ["dead", () => p.recordDead(id, tx(4).hash, { count: 5, ...BLOCK }), true],
    ["signed again", () => p.recordAttempt(id, tx(5)), true],
    ["landed", () => p.recordLanded(id, [7, 8], BLOCK), true],
    ["closed", () => p.closePaidOrder(id, "minted"), true],
  ];
  for (const [what, act, said] of steps) {
    assert.equal(act(), said, what);
    const file = onDisk(id);
    p.__restartForTests();
    assert.deepEqual(p.paidOrder(id), { kind: "record", order: file }, what);
  }
  const o = onDisk(id);
  assert.deepEqual([o.startedAt, o.sendBy], [new Date(1_000).toISOString(), new Date(541_000).toISOString()]);
  assert.deepEqual(o.mint.owners, [A.toLowerCase(), B.toLowerCase()]);
  assert.deepEqual(o.mint.attempts.map((a) => [a.hash, a.raw, a.dead?.count]), [[tx(4).hash, tx(4).raw, 5], [tx(5).hash, tx(5).raw, undefined]]);
  assert.deepEqual([o.mint.landed, o.closed!.how], [{ slots: [7, 8], ...BLOCK }, "minted"]);
  assert.equal(statSync(join(DIR, `${id}.json`)).mode & 0o777, 0o600);
});

test("an order that was signed for, or is closed, is never begun again; one that was only begun is", () => {
  const id = fresh();
  p.beginPaidOrder(id, mint, times);
  assert.equal(live.orderTaken(id), false);
  assert.equal(p.beginPaidOrder(id, { ...mint, owners: [B] }, times), "begun");
  assert.deepEqual(onDisk(id).mint.owners, [B], "the keys that will be signed for");
  p.recordAttempt(id, tx(4));
  const before = readFileSync(join(DIR, `${id}.json`), "utf-8");
  p.__restartForTests();
  assert.equal(live.orderTaken(id), true);
  assert.equal(p.beginPaidOrder(id, mint, times), "taken");
  assert.equal(readFileSync(join(DIR, `${id}.json`), "utf-8"), before);
  const done = fresh();
  p.beginPaidOrder(done, mint, times);
  p.closePaidOrder(done, "not-minted");
  assert.deepEqual([live.orderTaken(done), p.beginPaidOrder(done, mint, times), p.recordAttempt(done, tx(4))], [true, "taken", false]);
  assert.equal(live.orderTaken(fresh()), false);
});

test("bytes that are not the transaction named are not taken, nor a signature for an order never begun", () => {
  const id = fresh();
  p.beginPaidOrder(id, mint, times);
  assert.equal(p.recordAttempt(id, { ...tx(4), raw: tx(5).raw }), false);
  assert.equal(p.recordAttempt(fresh(), tx(4)), false);
  assert.equal(onDisk(id).mint.attempts.length, 0);
});

test("a write that fails says so, changes nothing in memory, and pauses sales until one works", () => {
  const id = fresh(), other = fresh();
  p.beginPaidOrder(id, mint, times);
  block();
  assert.equal(live.mintJournal(id).signed(tx(4)), false);
  assert.deepEqual((p.paidOrder(id) as { order: PaidOrder }).order.mint.attempts, []);
  assert.equal(p.beginPaidOrder(other, mint, times), "not-written");
  assert.deepEqual([p.paidOrder(other).kind, p.paidOrdersWritable(), live.paidOrdersHealth().ok], ["none", false, false]);
  p.tryWritingAgain();
  assert.equal(p.paidOrdersWritable(), false, "still full");
  unblock();
  p.tryWritingAgain();
  assert.deepEqual([p.paidOrdersWritable(), live.paidOrdersHealth().ok], [true, true]);
  p.__restartForTests();
  assert.equal(p.paidOrdersStoreHealth().unreadable, 0, "the test write is not an order");
  // Any good write ends the pause too.
  block();
  p.closePaidOrder(id, "operator");
  unblock();
  assert.equal(p.paidOrdersWritable(), false);
  assert.equal(live.mintJournal(id).signed(tx(4)), true);
  assert.equal(p.paidOrdersWritable(), true);
});

test("written, but its folder could not be synced: a power cut could lose it, so it is not on disk", () => {
  const id = fresh();
  p.beginPaidOrder(id, mint, times);
  // Files can still be made and renamed in it; it cannot be opened.
  chmodSync(DIR, 0o300);
  assert.equal(live.mintJournal(id).signed(tx(4)), false);
  assert.equal(p.paidOrdersWritable(), false);
});

test("a file that cannot be read: that order alone signs nothing, the file is left as it is, health is red", () => {
  for (const bytes of ["", '{"v":1,"id":"cs_', "{}", '{"v":2}', JSON.stringify({ v: 1, id: `cs_${n + 5}`, startedAt: new Date(0).toISOString(), sendBy: "soon", mint: { ...mint, attempts: [] } })]) {
    const id = fresh();
    mkdirSync(DIR, { recursive: true });
    writeFileSync(join(DIR, `${id}.json`), bytes);
    p.__restartForTests();
    assert.deepEqual([p.paidOrder(id).kind, live.orderTaken(id), p.beginPaidOrder(id, mint, times), p.closePaidOrder(id, "operator"), p.dropPaidOrder(id)], ["unreadable", true, "taken", false, false]);
    assert.equal(readFileSync(join(DIR, `${id}.json`), "utf-8"), bytes);
    assert.deepEqual([live.paidOrdersHealth().ok, p.paidOrdersWritable()], [false, true], "other orders go on");
    writeFileSync(join(DIR, `${id}.json`), JSON.stringify({ v: 1, id, startedAt: new Date(0).toISOString(), sendBy: new Date(0).toISOString(), mint: { ...mint, attempts: [] } }));
  }
});

test("a folder that cannot be listed: nothing is known, nothing is written, sales are paused", () => {
  const id = fresh();
  p.beginPaidOrder(id, mint, times);
  renameSync(DIR, `${DIR}-aside`);
  writeFileSync(DIR, "not a folder");
  p.__restartForTests();
  assert.deepEqual([p.paidOrder(id).kind, live.orderTaken(fresh()), p.beginPaidOrder(fresh(), mint, times), p.paidOrdersWritable()], ["unreadable", true, "taken", false]);
  p.tryWritingAgain();
  assert.equal(p.paidOrdersWritable(), false);
  renameSync(DIR, `${DIR}-file`);
  renameSync(`${DIR}-aside`, DIR);
});

test("a folder that cannot be looked at is not an empty one", () => {
  const id = fresh();
  p.beginPaidOrder(id, mint, times);
  p.recordAttempt(id, tx(4));
  p.__restartForTests();
  chmodSync(".data", 0o000);
  try {
    assert.deepEqual([p.paidOrder(id).kind, live.orderTaken(id), p.paidOrdersWritable(), live.paidOrdersHealth().ok], ["unreadable", true, false, false]);
  } finally {
    chmodSync(".data", 0o700);
  }
});

test("a record that could not be read back is never written", () => {
  const id = fresh();
  assert.equal(p.beginPaidOrder(id, { ...mint, onChainEventId: "0x12" }, times), "not-written");
  assert.deepEqual([existsSync(join(DIR, `${id}.json`)), p.paidOrdersWritable()], [false, true], "the disk is not at fault: other orders go on");
});

test("health tells how long the oldest ended order has been kept", () => {
  const id = fresh();
  p.beginPaidOrder(id, mint, times);
  p.closePaidOrder(id, "minted", 0);
  assert.equal(p.paidOrdersStoreHealth(50 * 3_600_000).oldestClosedHours, 50);
});

test("a field this build does not know survives every rewrite", () => {
  const id = fresh();
  p.beginPaidOrder(id, mint, times);
  p.recordAttempt(id, tx(4));
  const o = onDisk(id);
  writeFileSync(join(DIR, `${id}.json`), JSON.stringify({ ...o, later: 1, mint: { ...o.mint, fingerprint: "0xf", attempts: [{ ...o.mint.attempts[0], more: 2 }] } }));
  p.__restartForTests();
  p.recordDead(id, tx(4).hash, { count: 5, ...BLOCK });
  p.recordAttempt(id, tx(5));
  p.closePaidOrder(id, "minted");
  const now = onDisk(id) as unknown as { later: number; mint: { fingerprint: string; attempts: Array<{ more?: number }> } };
  assert.deepEqual([now.later, now.mint.fingerprint, now.mint.attempts[0]!.more], [1, "0xf", 2]);
});

// ── while sales are paused ──────────────────────────────────────────────────

test("a paid order that could not be written down is left for Stripe to bring again, and then taken", async () => {
  const { liveProvenanceReads } = await import("../src/lib/stripe/checkout-provenance-live.js");
  const { signCheckoutTag } = await import("../src/lib/stripe/checkout-provenance.js");
  const { stripeRoutes } = await import("../src/routes/stripe.js");
  const flight = await import("../src/lib/stripe/in-flight.js");
  const { getSale } = await import("../src/lib/stripe/ticket-sales.js");
  const app = new Hono();
  app.route("/api/stripe", stripeRoutes);
  liveProvenanceReads.chargeFeeForPaymentIntent = async () => ({ requested: true, feeId: "fee_1" });
  liveProvenanceReads.retrievePlatformFee = async () => ({ amount: 100, account: "acct_1" });
  const metadata: Record<string, string> = { eventId: "e", seriesId: "s", quantity: "1", claimerEmail: "buyer@example.com", connectedAccountId: "acct_1" };
  const tag = signCheckoutTag({ account: "acct_1", currency: "gbp", amountSubtotal: 2100, amountTotal: 2100, applicationFee: 100, metadata });
  const session = { id: "cs_pause", payment_status: "paid", payment_intent: "pi_pause", client_reference_id: tag, currency: "gbp", amount_subtotal: 2100, amount_total: 2100, metadata };
  const pay = () => app.request("/api/stripe/webhook", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: "evt_1", type: "checkout.session.completed", created: 1_800_000_000, account: "acct_1", data: Object.fromEntries([["object", session]]) }),
  });
  block();
  assert.equal(p.paidOrdersWritable(), true, "nobody has tried to write yet: the first to pay must not be the one to find out");
  const no = await pay();
  assert.deepEqual([no.status, await no.text(), getSale("cs_pause")], [503, "Order record unavailable", undefined]);
  unblock();
  p.tryWritingAgain();
  assert.equal((await pay()).status, 200);
  assert.ok(getSale("cs_pause"), "not skipped as already processed");
  await flight.waitForFulfilments(20_000);
});

test("checkout refuses while paused before Stripe is asked for a session, and health carries the record", () => {
  const route = readFileSync(new URL("../src/routes/stripe.ts", import.meta.url), "utf-8");
  const refusal = route.indexOf("[stripe/create-checkout] refused: the paid-order record cannot be written");
  assert.ok(refusal > 0 && refusal < route.indexOf("s.checkout.sessions.create("));
  assert.match(route.slice(refusal, refusal + 160), /SALES_PAUSED \}, 503/);
  const index = readFileSync(new URL("../src/index.ts", import.meta.url), "utf-8");
  assert.match(index, /paidOrders: paidOrdersHealth\(\)/);
  assert.match(index, /^startPaidOrders\(\);/m);
});

// ── when a record may go ────────────────────────────────────────────────────

const DAY = sweeper.KEEP_CLOSED_MS;
type Final = Awaited<ReturnType<SweepDeps["finalMint"]>>;
const dead: Final = { kind: "dead", next: 9, at: BLOCK };
const landed = (slots: number[], twice = false): Final => ({ kind: "minted", slots, at: BLOCK, twice });

function setUp(o: { sign?: number; landed?: number[]; closed?: "minted" | "not-minted" | "unresolved" | "operator"; dead?: boolean } = {}) {
  const id = fresh();
  p.beginPaidOrder(id, mint, times);
  for (let i = 0; i < (o.sign ?? 1); i++) {
    p.recordAttempt(id, tx(i + 1));
    if (o.dead) p.recordDead(id, tx(i + 1).hash, { count: 9, ...BLOCK });
  }
  if (o.landed) p.recordLanded(id, o.landed, BLOCK);
  if (o.closed) p.closePaidOrder(id, o.closed, 0);
  return id;
}
async function sweep(id: string, over: Partial<SweepDeps> & { slots?: number[] | null; sale?: Partial<TicketSale>; final?: Final } = {}) {
  let asked = 0;
  await sweeper.sweepPaidOrders({
    orders: () => p.paidOrdersOnRecord().filter((o) => o.id === id),
    getSale: () => (over.slots === null ? undefined : ({ slots: over.slots ?? [], ...over.sale } as unknown as TicketSale)),
    unfinished: () => false, beingFulfilled: () => false, provable: () => true,
    finalMint: async () => { asked++; if (!over.final) throw new Error("rpc"); return over.final; }, mintedFor: async () => false,
    close: p.closePaidOrder, drop: p.dropPaidOrder, now: () => DAY, ...over,
  });
  return { asked, there: existsSync(join(DIR, `${id}.json`)), wrong: sweeper.paidOrderProblems().find((x) => x.sessionId === id)?.why };
}

test("a record goes only on proof at a final block, a day after it closed", async () => {
  const kept = { there: true, wrong: undefined };
  const id = setUp({ closed: "not-minted" });
  assert.deepEqual(await sweep(id, { now: () => DAY - 1, final: dead }), { asked: 0, ...kept });
  assert.deepEqual(await sweep(id), { asked: 1, ...kept }, "unread is not an answer");
  assert.deepEqual(await sweep(id, { final: { kind: "unknown", why: "open" } }), { asked: 1, ...kept }, "it may still land");
  assert.deepEqual(await sweep(id, { final: dead, unfinished: () => true }), { asked: 0, ...kept }, "its sale is not over");
  assert.deepEqual(await sweep(id, { final: dead, beingFulfilled: () => true }), { asked: 0, ...kept });
  assert.deepEqual(await sweep(id, { final: dead }), { asked: 1, there: false, wrong: undefined });
  p.__restartForTests();
  assert.equal(p.paidOrder(id).kind, "none");
  assert.deepEqual(await sweep(setUp({ closed: "minted", landed: [7, 8] }), { final: landed([7, 8]), slots: [7, 8] }), { asked: 1, there: false, wrong: undefined });
});

test("nothing signed, or a contract the proof cannot read: a day is enough", async () => {
  assert.deepEqual(await sweep(setUp({ sign: 0, closed: "not-minted" })), { asked: 0, there: false, wrong: undefined });
  assert.deepEqual(await sweep(setUp({ closed: "minted" }), { provable: () => false }), { asked: 0, there: false, wrong: undefined });
});

test("a mint that turns out otherwise stays and alarms, until an operator resolves it", async () => {
  for (const [final, slots, o, why] of [
    [landed([7, 8]), [], { closed: "unresolved" }, /minted slots 7,8, which its sale does not have/],
    [landed([7, 8]), [7], { closed: "minted", landed: [7, 8] }, /does not have/],
    [landed([7, 8]), null, { closed: "minted" }, /does not have/],
    [landed([7, 8], true), [7, 8], { closed: "minted", landed: [7, 8] }, /two sets/],
    [dead, [7, 8], { closed: "minted", landed: [7, 8] }, /does not have them/],
  ] as Array<[Final, number[] | null, Parameters<typeof setUp>[0], RegExp]>) {
    const id = setUp(o);
    const r = await sweep(id, { final, slots });
    assert.equal(r.there, true);
    assert.match(r.wrong ?? "", why);
    assert.deepEqual([live.paidOrdersHealth().ok, live.paidOrdersHealth().problems], [false, 1]);
    assert.equal(live.resolvePaidOrder(id), true);
    assert.deepEqual([live.paidOrdersHealth().ok, onDisk(id).closed!.how], [true, "operator"]);
    assert.equal(live.resolvePaidOrder(id), false, "nothing is wrong any more");
    p.closePaidOrder(id, "operator", 0);
    assert.deepEqual(await sweep(id, { final, slots }), { asked: 1, there: false, wrong: undefined });
  }
});

test("a ticket given a new key since is not a ticket the chain lost", async () => {
  const partly: Final = { kind: "unknown", why: "only some", partly: true };
  const gone = { asked: 1, there: false, wrong: undefined }, kept = { asked: 1, there: true, wrong: undefined };
  const id = () => setUp({ closed: "minted", landed: [7, 8] });
  const replaced = { reissued: { "8": A } }, resold = { released: { "7": { toSession: "cs_x", at: "" } } };
  for (const sale of [replaced, resold]) {
    assert.deepEqual(await sweep(id(), { final: partly, slots: [7, 8], sale }), gone);
    assert.deepEqual(await sweep(id(), { final: dead, slots: [7, 8], sale }), gone);
  }
  assert.deepEqual(await sweep(setUp({ closed: "minted" }), { final: partly, slots: [7, 8], sale: replaced }), gone, "the note that it landed was lost");
  // Everything else is judged as before.
  assert.deepEqual(await sweep(id(), { final: partly, slots: [7, 8] }), kept);
  assert.deepEqual(await sweep(id(), { final: partly, slots: [7, 8], sale: { reissued: { "3": A } } }), kept, "another order's ticket");
  assert.deepEqual(await sweep(id(), { final: partly, slots: [8], sale: replaced }), kept, "the sale lacks one");
  assert.deepEqual(await sweep(id(), { final: { kind: "unknown", why: "open" }, slots: [7, 8], sale: replaced }), kept, "one may still land");
  const two = id();
  assert.match((await sweep(two, { final: landed([9, 10]), slots: [7, 8], sale: replaced })).wrong ?? "", /minted slots 9,10/, "a second set is still seen");
  live.resolvePaidOrder(two);
});

test("a ticket the organiser replaced without us hearing of it is known by the order it carries", async () => {
  const partly: Final = { kind: "unknown", why: "only some", partly: true };
  const id = () => setUp({ closed: "minted", landed: [7, 8] });
  for (const final of [partly, dead]) {
    const asked: unknown[] = [];
    assert.deepEqual(await sweep(id(), { final, slots: [7, 8], mintedFor: async (o, slots) => { asked.push([o.id.startsWith("cs_"), slots]); return true; } }), { asked: 1, there: false, wrong: undefined });
    assert.deepEqual(asked, [[true, [7, 8]]]);
  }
  // A slot that went to another order after all is still an alarm, and so is one its sale does not have.
  for (const over of [{ slots: [7, 8], mintedFor: async () => false }, { slots: [7], mintedFor: async () => true }]) {
    const one = id();
    assert.match((await sweep(one, { final: dead, ...over })).wrong ?? "", /does not have them/);
    live.resolvePaidOrder(one);
  }
  const unread = id();
  assert.deepEqual(await sweep(unread, { final: dead, slots: [7, 8], mintedFor: async () => { throw new Error("rpc"); } }), { asked: 1, there: true, wrong: undefined }, "unread is not an answer");
  // Asked only where the first keys no longer have it.
  let asked = 0;
  await sweep(id(), { final: landed([7, 8]), slots: [7, 8], mintedFor: async () => { asked++; return true; } });
  assert.equal(asked, 0);
});

test("resolve silences only what is wrong: a mint that lands afterwards still alarms", async () => {
  for (const [o, how] of [[{}, "unresolved"], [{ closed: "unresolved" }, "unresolved"], [{ closed: "not-minted" }, "not-minted"], [{ landed: [7, 8] }, "minted"]] as Array<[Parameters<typeof setUp>[0], string]>) {
    const id = setUp(o);
    const at = onDisk(id).closed?.at;
    assert.equal(live.resolvePaidOrder(id), false);
    assert.equal(onDisk(id).closed!.how, how);
    if (at) assert.equal(onDisk(id).closed!.at, at);
    p.closePaidOrder(id, onDisk(id).closed!.how, 0);
    assert.match((await sweep(id, { final: landed([7, 8]), slots: [] })).wrong ?? "", /does not have/);
    assert.equal(live.resolvePaidOrder(id), true);
  }
});

test("a record left open by a sale that has ended is closed, once a healthy order would be long over", async () => {
  const late = () => Date.parse(new Date(times.sendBy).toISOString()) + 60 * 60_000;
  for (const [o, how] of [[{ landed: [7, 8] }, "minted"], [{ dead: true, sign: 2 }, "not-minted"], [{ sign: 0 }, "not-minted"], [{}, "unresolved"]] as const) {
    const id = setUp(o as Parameters<typeof setUp>[0]);
    await sweep(id, { now: () => late() - 1 });
    assert.equal(onDisk(id).closed, undefined);
    await sweep(id, { now: late, unfinished: () => true });
    assert.equal(onDisk(id).closed, undefined, "an operator still has it");
    await sweep(id, { now: late });
    assert.equal(onDisk(id).closed?.how, how);
  }
});

test("one order that cannot be swept does not stop the rest", async () => {
  const bad = setUp({ closed: "not-minted" }), good = setUp({ closed: "not-minted" });
  await sweep(bad, { orders: () => p.paidOrdersOnRecord().filter((o) => o.id === bad || o.id === good), finalMint: async (o) => { if (o.id === bad) throw new Error("rpc"); return dead; } });
  assert.deepEqual([existsSync(join(DIR, `${bad}.json`)), existsSync(join(DIR, `${good}.json`))], [true, false]);
  assert.ok(readdirSync(DIR).length > 0);
});
