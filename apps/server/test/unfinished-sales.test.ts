/**
 * A paid sale whose fulfilment stopped half way. What must never happen: it goes unseen; its
 * takings are paid out; a healthy slow mint alarms; a buyer is sent tickets AND has their money
 * back; a sale taken while the server stops dies with it.
 */
import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Interface, keccak256 } from "ethers";
process.chdir(mkdtempSync(join(tmpdir(), "woco-unfinished-")));
process.env.EMAIL_HASH_SECRET ??= "0".repeat(64);
const sales = await import("../src/lib/stripe/ticket-sales.js");
const paid = await import("../src/lib/stripe/paid-orders.js");
const flight = await import("../src/lib/stripe/in-flight.js");
const { isAnEnd, isUnfinished, mintVerdict, redeliver, unfinishedSalesHealth, RUNNING_ALARM_MS } = await import("../src/lib/stripe/unfinished-sales.js");
const { contractKey } = await import("../src/lib/chain/event-contract.js");
const { readSentMint } = await import("../src/lib/chain/event-contract-ledger.js");
type Outcome = Parameters<typeof isAnEnd>[0];
type Deps = Parameters<typeof redeliver>[2];

const EV = "0x" + "ab".repeat(32), LEDGER = "0x" + "c1".repeat(20), A = "0x" + "a1".repeat(20), B = "0x" + "b2".repeat(20);
const contract = { chainId: 42161, address: LEDGER, version: "ledger2" as const };
const RAW = "0x02c0", TX = { hash: keccak256(RAW), nonce: 4, from: "0x" + "05".repeat(20), fromBlock: 9 };
/** A mint was signed for the sale, and is on record. */
const signed = (id: string) => {
  assert.equal(paid.beginPaidOrder(id, { contract, onChainEventId: EV, orderRef: "ef".repeat(32), owners: [A, B] }, { startedAt: 0, sendBy: 1 }), "begun");
  assert.equal(paid.recordAttempt(id, { ...TX, raw: RAW }), true);
};
const orderOf = (id: string) => { const r = paid.paidOrder(id); assert.equal(r.kind, "record"); return (r as Extract<typeof r, { kind: "record" }>).order; };
let n = 0;
function stub(over: Partial<Parameters<typeof sales.recordSaleStub>[0]> = {}) {
  const sessionId = `cs_${++n}`;
  return sales.recordSaleStub({ sessionId, paymentIntentId: `pi_${n}`, connectedAccountId: "acct_1", eventId: "e", seriesId: "s", quantity: 2, amountTotal: 4200, currency: "gbp", fulfilling: true, ...over });
}
const onDisk = (id: string) => (JSON.parse(readFileSync(".data/ticket-sales.json", "utf-8")) as Record<string, Record<string, unknown>>)[id]!;
afterEach(() => flight.__resetForTests());

test("only an outcome that leaves the buyer whole, or on another alarm, is an end", () => {
  const o = (over: object): Outcome => ({ sessionId: "x", kind: "processed", quantity: 2, issued: 0, stoppedReason: "why", refund: { kind: "not-needed" }, email: "nothing-issued", ...over }) as Outcome;
  for (const [over, recorded, end] of [
    [{ issued: 2, email: "sent" }, false, true],
    [{ issued: 2, email: "failed" }, false, true],
    [{ issued: 1, refund: { kind: "created", refundId: "re", amount: 5 } }, false, true],
    [{ refund: { kind: "queued-cancellation" } }, false, true],
    // Kept marked: void while that refund stands, on the alarm if it ever fails.
    [{ refund: { kind: "refunded-elsewhere" } }, false, false],
    [{ refund: { kind: "failed", error: "x" } }, true, true],
    [{ refund: { kind: "failed", error: "x" } }, false, false],
    [{ refund: { kind: "no-payment-intent" } }, true, false],
    [{ issued: 1 }, false, false],
    [{ refund: { kind: "left-open" } }, true, false],
    [{ kind: "skipped", skipReason: "no claimer identifier" }, false, false],
  ] as const) assert.equal(isAnEnd(o(over), recorded), end, JSON.stringify(over));
});

test("the mark is on disk with the sale, and goes only when it is finished", () => {
  const s = stub();
  assert.equal(onDisk(s.sessionId).fulfilling, true);
  sales.__resetForTests();
  assert.deepEqual(sales.salesBeingFulfilled().map((x) => x.sessionId), [s.sessionId], "a restart still knows it");
  assert.equal(sales.markFulfilled(s.sessionId, { by: "op", reason: "refunded by bank" }), true);
  assert.equal(onDisk(s.sessionId).fulfilling, undefined);
  assert.equal((onDisk(s.sessionId).fulfilmentResolved as { by: string }).by, "op");
  assert.equal(sales.markFulfilled(s.sessionId), false, "twice is not a finish");
  assert.equal(stub({ fulfilling: false }).fulfilling, undefined);
});

test("nobody working on it: red at once. Somebody is: red only past what a slow mint may take", () => {
  const s = stub();
  const at = Date.parse(s.recordedAt);
  assert.deepEqual(unfinishedSalesHealth([s], () => false, at + 60_000), { ok: false, unfinished: 1, oldestMinutes: 1 });
  assert.equal(unfinishedSalesHealth([s], () => true, at + RUNNING_ALARM_MS - 1).ok, true);
  assert.equal(unfinishedSalesHealth([s], () => true, at + RUNNING_ALARM_MS).ok, false);
  assert.deepEqual(unfinishedSalesHealth([], () => false), { ok: true, unfinished: 0, oldestMinutes: 0 });
});

test("a full refund ends the alarm, and one that fails brings it back", () => {
  const s = stub();
  sales.applyRefundState(s.sessionId, 4200, 4200);
  assert.equal(isUnfinished(s), false);
  sales.applyRefundState(s.sessionId, 0, 4200);
  assert.equal(isUnfinished(s), true);
  sales.applyRefundState(s.sessionId, 2100, 4200);
  assert.equal(isUnfinished(s), true, "a part refund is not an end");
});

// ── what the chain says ─────────────────────────────────────────────────────

const claimed = new Interface(["event SlotClaimed(bytes32 indexed eventId, uint256 indexed slot, address indexed owner, address claimer, bytes32 orderRef)"]);
const log = (slot: number, owner: string) => ({ address: LEDGER, ...claimed.encodeEventLog("SlotClaimed", [EV, slot, owner, owner, "0x" + "ef".repeat(32)]) });
const q = { txs: [TX], owners: [A, B], eventId: EV, contract: LEDGER, chainId: 42161 };
const io = (over: object = {}) => ({ getReceipt: async () => null, getLogs: async () => [], sleep: async () => { throw new Error("must not wait"); }, now: () => 0, ...over }) as never;

test("a mint is read once: its logs first, in the order of its keys", async () => {
  const never = (async () => { throw new Error("not asked"); }) as never;
  // Logs in the other order: slot i must be owner i's. What the chain proves is in mint-one-live.test.ts.
  assert.deepEqual(await readSentMint(q, io({ getLogs: async () => [log(8, B), log(7, A)] }), never), { kind: "minted", slots: [7, 8] });
  // A reverted receipt alone is not final: the proof is asked.
  await assert.rejects(readSentMint(q, io({ getReceipt: async () => ({ status: 0, logs: [] }) }), never), /not asked/);
  await assert.rejects(readSentMint(q, io({ getLogs: async () => [log(7, A)] }), never), /not asked/, "one ticket of two is not an answer");
});

test("the verdict: on record, found, never sent, or unread", async () => {
  const no = async () => { throw new Error("rpc"); };
  const s = stub();
  const look = (read: Parameters<typeof mintVerdict>[2]) => mintVerdict(s, paid.paidOrder(s.sessionId), read);
  assert.deepEqual(await look(no), { kind: "none-sent" });
  s.mintSent = { hash: "0x1" };
  const old = await look(no);
  assert.ok(old.kind === "unknown" && /before mints were kept/.test(old.why), "never called unsent");
  delete s.mintSent;
  assert.equal((await mintVerdict(s, { kind: "unreadable" }, no)).kind, "unknown");
  paid.beginPaidOrder(s.sessionId, { contract, onChainEventId: EV, orderRef: "ef".repeat(32), owners: [A, B] }, { startedAt: 0, sendBy: 1 });
  assert.deepEqual(await look(no), { kind: "none-sent" }, "begun, and nothing signed");
  signed(s.sessionId);
  assert.equal((await look(no)).kind, "unknown");
  const order = orderOf(s.sessionId);
  assert.deepEqual(await look(async (o) => { assert.deepEqual(o, order); return { kind: "minted", slots: [1, 2] }; }), { kind: "minted", slots: [1, 2], order });
  const older = await mintVerdict(s, { kind: "record", order: { ...order, mint: { ...order.mint, attempts: [], contract: { ...contract, version: "v2" } } } }, no);
  assert.ok(older.kind === "unknown" && /older than the ledger/.test(older.why));
  sales.recordSaleSlots(s.sessionId, EV, `42161:${LEDGER}`, [21, 22], undefined, undefined, [A, B]);
  assert.deepEqual(await look(no), { kind: "recorded", slots: [21, 22] });
});

// ── sending new codes ───────────────────────────────────────────────────────

function rig(over: Partial<Deps> = {}) {
  const log = { replaced: [] as unknown[], finished: 0 };
  const deps: Deps = {
    getSale: sales.getSale, beingFulfilled: () => false, paidOrder: paid.paidOrder, readMint: async () => ({ kind: "minted", slots: [31, 32] }),
    resold: () => [], refundedNow: async () => 0, buyerEmail: async () => "buyer@example.com",
    recordSlots: (s, slots, { mint: m }) => sales.recordSaleSlots(s.sessionId, m.onChainEventId, contractKey(m.contract), slots, m.orderRef, m.seats, m.owners),
    replaceOrder: async (s, to, by, only) => { log.replaced.push([s.sessionId, to, by, ...(only ? [only] : [])]); return { ok: true, data: { sentTo: to, tickets: 2, pending: 0, notSent: 0, notStarted: 0 } }; },
    finished: (id) => { log.finished++; return sales.markFulfilled(id); }, ...over,
  };
  return { deps, log };
}

test("minted but never recorded: the slots are taken from the chain, and new codes go to the buyer", async () => {
  const s = stub();
  signed(s.sessionId);
  const { deps, log } = rig();
  assert.deepEqual(await redeliver(s.sessionId, "op", deps), { ok: true, data: { tickets: 2, pending: 0, notSent: 0, notStarted: 0, finished: true } });
  assert.deepEqual([s.slots, s.issuedTo, s.orderRef, s.fulfilling], [[31, 32], [A, B], "ef".repeat(32), undefined]);
  assert.deepEqual(log.replaced, [[s.sessionId, "buyer@example.com", "op"]]);
});

test("part resold, part minted: the mint is judged alone, and only its tickets get new codes", async () => {
  const s = stub({ quantity: 3 });
  signed(s.sessionId);
  const resold = [{ slot: 90, state: "paid", unwindMinor: 2101 }, { slot: 91, state: "dropped", unwindMinor: 2101 }];
  s.slots.push(90); // it arrived by its own move
  assert.equal((await mintVerdict(s, paid.paidOrder(s.sessionId), async () => ({ kind: "minted", slots: [31, 32] }), resold)).kind, "minted", "a resold ticket on the sale is not a mint");
  const { deps, log } = rig({ resold: () => resold });
  assert.equal((await redeliver(s.sessionId, "op", deps)).ok, true);
  assert.deepEqual(log.replaced, [[s.sessionId, "buyer@example.com", "op", [31, 32]]]);
  assert.deepEqual(await mintVerdict(s, paid.paidOrder(s.sessionId), deps.readMint, resold), { kind: "recorded", slots: [31, 32] });
});

test("all resold: nothing was to be minted, so there is nothing to send and the alarm ends", async () => {
  const resold = [{ slot: 95, state: "moving", unwindMinor: 2101 }, { slot: 96, state: "unwound", unwindMinor: 2101 }];
  const s = stub();
  const { deps, log } = rig({ resold: () => resold });
  assert.deepEqual(await redeliver(s.sessionId, "op", deps), { ok: true, data: { tickets: 0, pending: 0, notSent: 0, notStarted: 0, finished: true } });
  assert.deepEqual([log.replaced.length, s.fulfilling], [0, undefined]);
  const part = stub();
  const one = rig({ resold: () => [resold[0]!, { slot: 97, state: "dropped", unwindMinor: 2101 }] });
  const r = await redeliver(part.sessionId, "op", one.deps);
  assert.equal(!r.ok && r.code, "NOTHING_MINTED", "the other ticket was never made");
  assert.match(r.ok ? "" : r.error, /refund only 2099 \(minor units\) of 4200/, "the buyer may hold the resold one");
  signed(part.sessionId);
  const never = await redeliver(part.sessionId, "op", { ...one.deps, readMint: async () => ({ kind: "not-minted" }) });
  assert.match(never.ok ? "" : never.error, /refund only 2099/);
  const plain = await redeliver(stub().sessionId, "op", rig().deps);
  assert.match(plain.ok ? "" : plain.error, /: refund it in Stripe$/);
  const blind = await redeliver(part.sessionId, "op", rig({ resold: () => { throw new Error("torn"); } }).deps);
  assert.equal(!blind.ok && blind.code, "RESALES_UNREAD");
});

test("a ticket that could not be given a code keeps the sale on the alarm", async () => {
  const s = stub();
  signed(s.sessionId);
  const { deps, log } = rig({ replaceOrder: async () => ({ ok: true, data: { sentTo: "x", tickets: 1, pending: 0, notSent: 0, notStarted: 1 } }) });
  const r = await redeliver(s.sessionId, "op", deps);
  assert.deepEqual([r.ok && r.data.finished, log.finished, s.fulfilling], [false, 0, true]);
});

test("no new code while money may have gone back, or when it is not known that a ticket exists", async () => {
  const cases: Array<[string, Partial<Deps>, ((s: ReturnType<typeof stub>) => void)?]> = [
    ["STILL_RUNNING", { beingFulfilled: () => true }],
    ["REFUND_BEGUN", {}, (s) => sales.recordAutoRefund(s.sessionId, 4200)],
    ["ALREADY_SENT", {}, (s) => void sales.recordTicketsEmailed(s.sessionId)],
    ["REFUNDED", { refundedNow: async () => 1 }],
    ["STRIPE_UNREAD", { refundedNow: async () => { throw new Error("down"); } }],
    ["MINT_UNKNOWN", { readMint: async () => ({ kind: "unknown", why: "open" }) }],
    ["NOTHING_MINTED", { readMint: async () => ({ kind: "not-minted" }) }],
    ["NOTHING_MINTED", { paidOrder: () => ({ kind: "none" }) }],
    ["MINT_UNKNOWN", { paidOrder: () => ({ kind: "unreadable" }) }],
    ["NOT_RECORDED", { recordSlots: () => false }],
    ["NO_ADDRESS", { buyerEmail: async () => null }],
    ["NOT_UNFINISHED", {}, (s) => void sales.markFulfilled(s.sessionId)],
    ["NOT_UNFINISHED", {}, (s) => void sales.applyRefundState(s.sessionId, 4200, 4200)],
    ["TOO_NEW", { replaceOrder: async () => ({ ok: false, status: 409, code: "TOO_NEW", error: "" }) }],
  ];
  for (const [code, over, change] of cases) {
    const s = stub();
    signed(s.sessionId);
    change?.(s);
    const { deps, log } = rig(over);
    const r = await redeliver(s.sessionId, "op", deps);
    assert.equal(!r.ok && r.code, code);
    assert.deepEqual([log.replaced.length, log.finished], [0, 0], code);
  }
});

test("two presses give one set of codes, and a later one finds nothing to do", async () => {
  const s = stub();
  signed(s.sessionId);
  let go!: () => void;
  const { deps, log } = rig({ refundedNow: () => new Promise((r) => (go = () => r(0))) });
  const first = redeliver(s.sessionId, "op", deps);
  const second = await redeliver(s.sessionId, "op", deps);
  assert.equal(!second.ok && second.code, "IN_PROGRESS");
  go();
  assert.equal((await first).ok, true);
  const third = await redeliver(s.sessionId, "op", deps);
  assert.equal(!third.ok && third.code, "NOT_UNFINISHED");
  assert.equal(log.replaced.length, 1);
});

test("stopped after any step and started again: it alarms, and the operator is told the right thing", async () => {
  const mint = (s: { sessionId: string }) => signed(s.sessionId);
  const slots = (s: { sessionId: string }) => void sales.recordSaleSlots(s.sessionId, EV, `42161:${LEDGER}`, [41, 42], undefined, undefined, [A, B]);
  const steps: Array<[string, Array<(s: { sessionId: string }) => void>, string, string]> = [
    ["paid", [], "none-sent", "NOTHING_MINTED"],
    ["mint sent", [mint], "minted", "ok"],
    ["slots recorded", [mint, slots], "recorded", "ok"],
    ["emailed", [mint, slots, (s) => void sales.recordTicketsEmailed(s.sessionId)], "recorded", "ALREADY_SENT"],
    ["refund begun", [(s) => sales.recordAutoRefund(s.sessionId, 4200)], "none-sent", "REFUND_BEGUN"],
  ];
  for (const [step, done, verdict, answer] of steps) {
    const { sessionId } = stub();
    for (const f of done) f({ sessionId });
    paid.__restartForTests();
    sales.__resetForTests(); // the restart: only the disk is left
    const s = sales.getSale(sessionId)!;
    const { deps } = rig();
    assert.equal(unfinishedSalesHealth([s], flight.isBeingFulfilled).ok, false, step);
    assert.equal((await mintVerdict(s, paid.paidOrder(sessionId), deps.readMint)).kind, verdict, step);
    const r = await redeliver(sessionId, "op", deps);
    assert.equal(r.ok ? "ok" : r.code, answer, step);
  }
});

// ── stopping ────────────────────────────────────────────────────────────────

test("stopping waits for the sales in hand, whatever becomes of them, and not for ever", async () => {
  let done!: () => void;
  flight.trackFulfilment("a", new Promise<void>((r) => (done = r)));
  flight.trackFulfilment("b", Promise.reject(new Error("x")));
  assert.equal(await flight.waitForFulfilments(20), 1, "gives up at the bound, and says so");
  assert.deepEqual([flight.isBeingFulfilled("a"), flight.isBeingFulfilled("b")], [true, false]);
  const wait = flight.waitForFulfilments(5_000);
  done();
  assert.equal(await wait, 0);
  assert.equal(flight.isBeingFulfilled("a"), false);
  assert.equal(await flight.waitForFulfilments(5_000), 0, "nothing in hand: no wait");
});
