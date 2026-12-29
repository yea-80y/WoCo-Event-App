/**
 * Finishing a paid order this server stopped in the middle of, on a ledger whose ticket keys can be
 * made again (`lib/ledger3-mint/{look,finish}.ts`). What must never happen: a refund while its tickets
 * exist, whoever holds them; two runs of one order; a key value deleted while it is still needed, or
 * kept once it is not.
 */
import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { Interface } from "ethers";
import { finishOrder, finishPass, FORGET_AFTER_CLOSED_MS, FORGET_AFTER_END_MS, THEN_EVERY, WAITS_AT_EVERY_PASS, type FinishDeps } from "../src/lib/ledger3-mint/finish.js";
import { mintedForOrder, signedBefore, whatBecameOf, MOVED, REPLACED, type Look } from "../src/lib/ledger3-mint/look.js";
import type { OpenMintKeys } from "../src/lib/ledger3-mint/keys.js";
import { forgetPassed, slotsOfOrderAt, type Rpc } from "../src/lib/chain/mint-proof.js";
import type { OrderOnRecord, PaidOrder } from "../src/lib/stripe/paid-orders.js";
import type { TicketSale } from "../src/lib/stripe/ticket-sales.js";

const A = "0x" + "a1".repeat(20), B = "0x" + "b2".repeat(20), OTHER = "0x" + "c3".repeat(20), SENDER = "0x" + "05".repeat(20);
const EVENT = "0x" + "ab".repeat(32), LEDGER = "0x" + "0e".repeat(20), REF = "ef".repeat(32), OTHER_REF = "1f".repeat(32);
const attempt = (nonce: number, over: object = {}) => ({ hash: "0x" + String(nonce).padStart(64, "0"), nonce, from: SENDER, fromBlock: 1, raw: "0x02" + nonce.toString(16).padStart(4, "0"), at: "", ...over });
const order = (over: { id?: string; version?: string; attempts?: unknown[]; landed?: unknown; closed?: { at: string; how: string } } = {}): PaidOrder => ({
  v: 1, id: over.id ?? "cs_1", startedAt: new Date(0).toISOString(), sendBy: new Date(540_000).toISOString(),
  mint: { contract: { chainId: 8453, address: LEDGER, version: over.version ?? "ledger3" }, onChainEventId: EVENT, orderRef: REF, owners: [A, B], attempts: over.attempts ?? [attempt(7)], ...(over.landed ? { landed: over.landed } : {}) },
  ...(over.closed ? { closed: over.closed } : {}),
}) as unknown as PaidOrder;

// ── what the chain says ─────────────────────────────────────────────────────

const L = new Interface([
  "function getEvent(bytes32) view returns (uint64 totalSupply, uint64 nextSlot, address organiser, bytes32 manifestRef)",
  "function slotOwner(bytes32 eventId, uint256 slot) view returns (address)",
  "function getSlotData(bytes32 eventId, uint256 slot) view returns (address holder, address claimer, bytes32 orderRef)",
]);
type Slot = [owner: string, ref: string];
/** One chain, whose blocks each have their own slots and count of used numbers. */
function chain(blocks: Array<{ slots: Slot[]; nonce: number; time?: number }>, at: { latest?: number; safe?: number; finalized?: number } = {}) {
  const top = blocks.length - 1;
  const asked: string[] = [];
  const hash = (n: number) => "0x" + (n + 1).toString(16).padStart(64, "0");
  const rpc: Rpc = async (method, params) => {
    if (method === "eth_getBlockByNumber") {
      const tag = params[0] as "latest" | "safe" | "finalized", n = at[tag] ?? top;
      asked.push(tag);
      return { hash: hash(n), number: "0x" + n.toString(16), timestamp: "0x" + Math.floor((blocks[n]!.time ?? Date.now() + 60_000) / 1000).toString(16) };
    }
    const n = Number(BigInt((params[1] as { blockHash: string }).blockHash)) - 1, b = blocks[n]!;
    if (method === "eth_getTransactionCount") return "0x" + b.nonce.toString(16);
    assert.equal(method, "eth_call");
    const [calls] = MC.decodeFunctionData("aggregate3", (params[0] as { data: string }).data);
    return MC.encodeFunctionResult("aggregate3", [(calls as Array<{ target: string; callData: string }>).map(({ target, callData }) => {
      const sel = callData.slice(0, 10);
      if (target.toLowerCase() !== LEDGER) return { success: true, returnData: "0x" + n.toString(16).padStart(64, "0") };
      if (sel === L.getFunction("getEvent")!.selector) return { success: true, returnData: L.encodeFunctionResult("getEvent", [5000, b.slots.length, OTHER, EVENT]) };
      const owner = sel === L.getFunction("slotOwner")!.selector;
      assert.ok(owner || sel === L.getFunction("getSlotData")!.selector, sel);
      const [, slot] = L.decodeFunctionData(owner ? "slotOwner" : "getSlotData", callData);
      const [who, ref] = b.slots[Number(slot)]!;
      return { success: true, returnData: owner ? L.encodeFunctionResult("slotOwner", [who]) : L.encodeFunctionResult("getSlotData", [who, SENDER, "0x" + ref]) };
    })]);
  };
  return { rpc, asked };
}
const MC = new Interface(["function aggregate3((address target, bool allowFailure, bytes callData)[] calls) payable returns ((bool success, bytes returnData)[])"]);
const said = (r: object) => (async () => r) as unknown as Parameters<typeof whatBecameOf>[2];
const ours: Slot[] = [[OTHER, OTHER_REF], [A, REF], [B, REF]];
beforeEach(() => forgetPassed());

test("minted: only while each key still holds the slot it was minted", async () => {
  const minted = said({ kind: "minted", slots: [1, 2] });
  const o = order();
  assert.deepEqual(await whatBecameOf(o, [], minted, chain([{ slots: ours, nonce: 8 }]).rpc), { kind: "minted", slots: [1, 2], mint: o.mint });
  for (const slots of [[[OTHER, OTHER_REF], [OTHER, REF], [B, REF]], [[OTHER, OTHER_REF], [B, REF], [A, REF]], [[OTHER, OTHER_REF]]] as Slot[][]) {
    assert.deepEqual(await whatBecameOf(o, [], minted, chain([{ slots, nonce: 8 }]).rpc), { kind: "unknown", why: REPLACED });
  }
});

test("minted under other numbers than its sale has: a person's, or a refund of it would void a stranger's tickets", async () => {
  const minted = said({ kind: "minted", slots: [1, 2] });
  const ask = async (onSale: number[], landed?: number[]) => (await whatBecameOf(order(landed ? { landed: { slots: landed } } : {}), onSale, minted, chain([{ slots: ours, nonce: 8 }]).rpc));
  for (const [onSale, landed] of [[[5, 6], [5, 6]], [[5, 6], undefined], [[2, 6], [2, 6]]] as Array<[number[], number[]?]>) {
    assert.deepEqual(await ask(onSale, landed), { kind: "unknown", why: MOVED });
  }
  // Seen under other numbers, but never put on the sale; the same ones; and one that came from elsewhere.
  for (const [onSale, landed] of [[[], [5, 6]], [[2, 1], [1, 2]], [[1, 2], undefined], [[40], [1, 2]]] as Array<[number[], number[]?]>) {
    assert.equal((await ask(onSale, landed)).kind, "minted");
  }
});

test("never minted: only when a final block has its number used and no ticket of its order, whoever holds it", async () => {
  const none = said({ kind: "not-minted" });
  const ask = (slots: Slot[], nonce = 8, time?: number) => whatBecameOf(order(), [], none, chain([{ slots, nonce, ...(time ? { time } : {}) }]).rpc);
  assert.deepEqual(await ask([[OTHER, OTHER_REF]]), { kind: "not-minted" });
  for (const held of [[[OTHER, REF], [OTHER, REF]], [[OTHER, OTHER_REF], [B, REF]]] as Slot[][]) {
    assert.deepEqual(await ask(held), { kind: "unknown", why: REPLACED }, "the organiser gave its tickets new keys");
  }
  assert.equal((await ask([[OTHER, OTHER_REF]], 7)).kind, "unknown", "it may still land");
  forgetPassed();
  assert.equal((await ask([[OTHER, OTHER_REF]], 8, Date.now() - 60_000)).kind, "unknown", "a block from before its number was seen used");
});

test("a node behind the one that proved it cannot turn existing tickets into a refund", async () => {
  // Block 0 is before the mint; block 1 has it, both tickets replaced since.
  const blocks = [{ slots: [[OTHER, OTHER_REF]] as Slot[], nonce: 7 }, { slots: [[OTHER, OTHER_REF], [OTHER, REF], [OTHER, REF]] as Slot[], nonce: 8 }];
  const c = chain(blocks, { finalized: 0 });
  assert.equal((await whatBecameOf(order(), [], said({ kind: "not-minted" }), c.rpc)).kind, "unknown");
  assert.deepEqual(c.asked, ["finalized"]);
});

test("not known stays not known, and a read that fails is no answer", async () => {
  assert.deepEqual(await whatBecameOf(order(), [], said({ kind: "unknown", why: "open" }), chain([{ slots: [], nonce: 0 }]).rpc), { kind: "unknown", why: "open" });
  await assert.rejects(whatBecameOf(order(), [], said({ kind: "minted", slots: [1, 2] }), async () => { throw new Error("rpc"); }));
});

test("only an order signed for on a version whose keys can be made again is looked at", async () => {
  const look = async (o: PaidOrder): Promise<Look> => ({ kind: "minted", slots: [1, 2], mint: o.mint });
  const rec = (o: PaidOrder): OrderOnRecord => ({ kind: "record", order: o });
  assert.equal((await signedBefore(rec(order()), look))!.kind, "minted");
  assert.equal(await signedBefore(rec(order()), async () => ({ kind: "unknown", why: "x" })), null);
  assert.equal(await signedBefore(rec(order()), async () => { throw new Error("https://node.example/key"); }), null);
  const never = async () => assert.fail("looked");
  for (const r of [rec(order({ version: "ledger2" })), rec(order({ version: "ledger" })), rec(order({ version: "ledger9" })), rec(order({ attempts: [] })), { kind: "none" }, { kind: "unreadable" }] as OrderOnRecord[]) {
    assert.equal(await signedBefore(r, never), null);
  }
});

test("tickets are the order's by the reference they carry, read in parts, at the kind of block asked for", async () => {
  const many: Slot[] = Array.from({ length: 1203 }, (_, i) => [OTHER, [3, 499, 500, 1202].includes(i) ? REF : OTHER_REF]);
  const { rpc, asked } = chain([{ slots: many.slice(0, 600), nonce: 8 }, { slots: many, nonce: 8 }], { safe: 0 });
  assert.equal(await mintedForOrder(order(), [3, 500], "safe", rpc), true);
  assert.equal(await mintedForOrder(order(), [3, 1202], "safe", rpc), false, "not in that block yet");
  assert.equal(await mintedForOrder(order(), [3, 1202], "finalized", rpc), true);
  assert.equal(await mintedForOrder(order(), [3, 4], "finalized", rpc), false);
  assert.equal(await mintedForOrder(order(), [], "finalized", rpc), false);
  assert.deepEqual(asked, ["safe", "safe", "finalized", "finalized"]);
  const at = { number: 1, time: 0, ref: { blockHash: "0x" + "2".padStart(64, "0"), requireCanonical: true as const } };
  const q = { chainId: 8453, contract: LEDGER, eventId: EVENT };
  assert.deepEqual(await slotsOfOrderAt(rpc, q, "0x" + REF.toUpperCase(), at), [3, 499, 500, 1202]);
  for (const bad of ["", "0x", "00".repeat(32), "ef".repeat(31)]) await assert.rejects(slotsOfOrderAt(rpc, q, bad, at), /no order reference/);
});

// ── finishing ───────────────────────────────────────────────────────────────

const NOW = 100 * 24 * 60 * 60_000;
const sale = (over: Partial<TicketSale> = {}) => ({ sessionId: "cs_1", quantity: 2, slots: [], fulfilling: true, ...over }) as unknown as TicketSale;
const key = (over: Partial<OpenMintKeys> = {}): OpenMintKeys => ({ id: "cs_1", chainId: 8453, ledger: LEDGER, onChainEventId: EVENT, at: NOW - 60_000, ...over });

function setUp(over: Partial<FinishDeps> & { o?: PaidOrder | null; s?: TicketSale | undefined; seen?: Look } = {}) {
  const did: string[] = [];
  const o = over.o === undefined ? order() : over.o;
  const state = { sale: "s" in over ? over.s : sale() };
  const d: FinishDeps = {
    orders: () => (o ? [o] : []),
    order: () => (o ? { kind: "record", order: o } : { kind: "none" }),
    getSale: () => state.sale,
    unfinished: (s) => s.fulfilling === true && !s.voids,
    beingFulfilled: () => false,
    takingSales: () => true,
    look: async () => { did.push("look"); return over.seen ?? { kind: "minted", slots: [1, 2], mint: o!.mint }; },
    sendAgain: async () => { did.push("send"); },
    refundedNow: async () => { did.push("refunds"); return 0; },
    fulfil: async () => { did.push("fulfil"); state.sale = sale({ fulfilling: undefined, slots: [1, 2], emailed: true }); },
    finished: () => { did.push("mark"); return true; },
    undelivered: (s) => !s.emailed,
    keys: () => [key()],
    safe: async (_o, slots) => { did.push(`safe ${slots.join()}`); return true; },
    endMs: async () => { did.push("end"); return NOW + 1; },
    forget: () => { did.push("forget"); return true; },
    now: () => NOW,
    ...over,
  };
  return { d, did, state };
}

test("an order whose mint is known, either way, is run again; one that is not known waits, its mint handed to the node", async () => {
  for (const seen of [undefined, { kind: "not-minted" }] as Array<Look | undefined>) {
    const { d, did } = setUp(seen ? { seen } : {});
    assert.deepEqual(await finishOrder("cs_1", d), { kind: "done" });
    assert.deepEqual(did, seen ? ["look", "refunds", "fulfil"] : ["look", "refunds", "end", "fulfil"]);
  }
  const { d, did } = setUp({ seen: { kind: "unknown", why: "open" } });
  assert.deepEqual(await finishOrder("cs_1", d), { kind: "waiting", why: "open" });
  assert.deepEqual(did, ["look", "refunds", "send"]);
});

test("what this cannot finish is the operator's: null, and nothing is read or run", async () => {
  for (const [what, over] of [
    ["no sale", { s: undefined }], ["a sale that ended", { s: sale({ fulfilling: undefined }) }], ["a void one", { s: sale({ voids: { refund: {} as never } }) }],
    ["its refund was begun", { s: sale({ autoRefunded: 100 }) }], ["emailed and its refund begun", { s: sale({ autoRefunded: 100, emailed: true, slots: [1, 2] }) }],
    ["nothing signed", { o: order({ attempts: [] }) }], ["another version", { o: order({ version: "ledger2" }) }],
    ["no record", { o: null }], ["an unreadable one", { order: () => ({ kind: "unreadable" }) as OrderOnRecord }],
    ["emailed, but not for each", { s: sale({ emailed: true, slots: [1] }) }],
  ] as Array<[string, Parameters<typeof setUp>[0]]>) {
    const { d, did } = setUp(over);
    assert.equal(await finishOrder("cs_1", d), null, what);
    assert.deepEqual(did, [], what);
  }
});

test("stopped after its email: only its mark goes, no second email", async () => {
  const { d, did } = setUp({ s: sale({ emailed: true, slots: [1, 2] }) });
  assert.deepEqual(await finishOrder("cs_1", d), { kind: "done" });
  assert.deepEqual(did, ["mark"]);
  assert.equal(await finishOrder("cs_1", { ...d, finished: () => false }), null);
});

test("never two runs of one order, none while it is being fulfilled or the server is stopping", async () => {
  let go!: () => void;
  const { d, did } = setUp();
  const slow = { ...d, look: () => new Promise<Look>((r) => (go = () => r({ kind: "not-minted" }))) };
  const first = finishOrder("cs_1", slow);
  assert.equal((await finishOrder("cs_1", d))!.kind, "waiting");
  assert.deepEqual(did, []);
  go();
  assert.deepEqual(await first, { kind: "done" });
  for (const over of [{ beingFulfilled: () => true }, { takingSales: () => false }]) {
    const busy = setUp(over);
    assert.equal((await finishOrder("cs_1", busy.d))!.kind, "waiting");
    assert.deepEqual(busy.did, []);
  }
});

test("money that went back in Stripe without us hearing of it: no tickets and no second refund, nor when that cannot be read", async () => {
  for (const seen of [undefined, { kind: "not-minted" }, { kind: "unknown", why: "open" }] as Array<Look | undefined>) {
    for (const refundedNow of [async () => 1, async () => { throw new Error("stripe"); }]) {
      const { d, did } = setUp({ refundedNow, ...(seen ? { seen } : {}) });
      assert.equal((await finishOrder("cs_1", d))!.kind, "waiting");
      assert.deepEqual(did, ["look"]);
    }
  }
});

test("found minted only after the event is over: no ticket is sent as if all were well; never minted is still refunded", async () => {
  const asked: unknown[] = [];
  const end = (ms: number | null) => ({ endMs: async (e: unknown) => { asked.push(e); return ms; } });
  for (const [ms, kind] of [[NOW, "waiting"], [NOW - 1, "waiting"], [NOW + 1, "done"], [null, "done"]] as const) {
    const { d, did } = setUp(end(ms));
    assert.equal((await finishOrder("cs_1", d))!.kind, kind, String(ms));
    assert.equal(did.includes("fulfil"), kind === "done");
  }
  assert.deepEqual(asked[0], { chainId: 8453, ledger: LEDGER, onChainEventId: EVENT });
  const unread = setUp({ endMs: async () => { throw new Error("rpc"); } });
  assert.equal((await finishOrder("cs_1", unread.d))!.kind, "waiting");
  assert.ok(!unread.did.includes("fulfil"));
  assert.deepEqual(await finishOrder("cs_1", setUp({ ...end(NOW - 1), seen: { kind: "not-minted" } }).d), { kind: "done" });
});

test("a run that throws, or that reaches no end, waits for the next pass and is taken up again", async () => {
  const { d } = setUp();
  for (const over of [{ look: async () => { throw new Error("https://secret.example/key"); } }, { fulfil: async () => { throw new Error("stripe"); } }, { fulfil: async () => {} }]) {
    const r = await finishOrder("cs_1", { ...d, ...over });
    assert.equal(r!.kind, "waiting");
    assert.doesNotMatch((r as { why: string }).why, /secret/);
  }
  assert.deepEqual(await finishOrder("cs_1", d), { kind: "done" });
});

// ── forgetting the value its keys come from ─────────────────────────────────

const over = { s: sale({ fulfilling: undefined, slots: [1, 2], emailed: true }) };
const forgets = async (o: Parameters<typeof setUp>[0]) => { const { d, did } = setUp(o); await finishPass(d); return did; };

test("delivered: forgotten once its tickets are at a safe block, not before", async () => {
  assert.deepEqual(await forgets(over), ["safe 1,2", "forget"]);
  assert.deepEqual(await forgets({ ...over, safe: async () => false }), []);
  assert.deepEqual(await forgets({ ...over, safe: async () => { throw new Error("rpc"); } }), [], "unread is not safe");
});

test("kept while its sale is unfinished, unknown, or its record unreadable", async () => {
  assert.deepEqual(await forgets({ seen: { kind: "unknown", why: "open" } }), ["look", "refunds", "send"]);
  assert.deepEqual(await forgets({ ...over, s: undefined }), []);
  assert.deepEqual(await forgets({ ...over, s: undefined, o: null }), [], "nothing on record is not a sale that is over");
  assert.deepEqual(await forgets({ ...over, order: () => ({ kind: "unreadable" }) as OrderOnRecord }), []);
  assert.deepEqual(await forgets({ ...over, beingFulfilled: () => true }), []);
  let busy = 0;
  assert.deepEqual(await forgets({ ...over, beingFulfilled: () => ++busy > 1 }), ["safe 1,2"], "taken up while the chain was read");
});

test("tickets no email took and no copy is held of: kept, whatever else is true, until two days after the event", async () => {
  const s = sale({ fulfilling: undefined, slots: [1, 2] });
  for (const o of [order(), null, order({ closed: { at: new Date(0).toISOString(), how: "minted" } })]) assert.deepEqual(await forgets({ s, o }), []);
  assert.deepEqual(await forgets({ s, undelivered: () => { throw new Error("unreadable"); } }), []);
  assert.deepEqual(await forgets({ s, undelivered: () => false }), ["safe 1,2", "forget"], "a copy is held, or its money goes back");
  assert.deepEqual(await forgets({ s, keys: () => [key({ at: 0 })], endMs: async () => NOW - FORGET_AFTER_END_MS }), ["forget"]);
});

test("over with nothing minted: forgotten when it can never land, or nothing was ever signed", async () => {
  const refunded = { s: sale({ fulfilling: undefined }) };
  assert.deepEqual(await forgets({ ...refunded, seen: { kind: "not-minted" } }), ["look", "forget"]);
  assert.deepEqual(await forgets({ ...refunded, seen: { kind: "unknown", why: "open" } }), ["look"]);
  assert.deepEqual(await forgets({ ...refunded, o: order({ attempts: [] }) }), ["forget"]);
  assert.deepEqual(await forgets({ ...refunded, o: null }), ["forget"]);
});

test("with no tickets a day after its record closed, and always two days after the event, it goes whatever else is true", async () => {
  const closed = (ago: number) => order({ closed: { at: new Date(NOW - ago).toISOString(), how: "operator" } });
  const stuck = { s: sale({ fulfilling: undefined }), seen: { kind: "unknown", why: REPLACED } as Look };
  assert.deepEqual(await forgets({ ...stuck, o: closed(FORGET_AFTER_CLOSED_MS) }), ["forget"]);
  assert.deepEqual(await forgets({ ...stuck, o: closed(FORGET_AFTER_CLOSED_MS - 1) }), ["look"]);
  // Tickets that are not at a safe block after a day still need it.
  assert.deepEqual(await forgets({ ...over, o: closed(FORGET_AFTER_CLOSED_MS), safe: async () => false }), []);
  // The event's end is asked only of a value old enough for it to matter.
  const old = { ...stuck, s: sale(), keys: () => [key({ at: NOW - FORGET_AFTER_END_MS })] };
  assert.deepEqual(await forgets({ ...old, endMs: async () => NOW - FORGET_AFTER_END_MS }), ["look", "refunds", "send", "forget"]);
  assert.deepEqual(await forgets({ ...old, endMs: async () => NOW - FORGET_AFTER_END_MS + 1 }), ["look", "refunds", "send"]);
  assert.deepEqual(await forgets({ ...old, endMs: async () => null }), ["look", "refunds", "send"]);
  assert.deepEqual(await forgets({ ...old, endMs: async () => { throw new Error("rpc"); } }), ["look", "refunds", "send"]);
});

test("one that fails does not stop the rest, and a pass already running is not joined", async () => {
  const keys = [key({ id: "cs_bad" }), key()];
  const gone: string[] = [];
  let go!: () => void;
  const gate = new Promise<void>((r) => (go = r));
  const { d, did } = setUp({ ...over, keys: () => keys, order: (id) => { if (id === "cs_bad") throw new Error("disk"); return { kind: "record", order: order() }; }, safe: async () => { await gate; return true; }, forget: (id) => { gone.push(id); return true; } });
  const first = finishPass(d);
  const joined = setUp(over);
  await finishPass(joined.d);
  assert.deepEqual(joined.did, []);
  go();
  await first;
  assert.deepEqual([gone, did], [["cs_1"], []]);
  await finishPass({ ...d, orders: () => { throw new Error("unlistable"); } });
  assert.deepEqual(await forgets(over), ["safe 1,2", "forget"], "the next pass runs");
});

test("one order that cannot be looked at stops neither the others nor the forgetting", async () => {
  const seen: string[] = [];
  const { d, did } = setUp({ s: sale({ fulfilling: undefined, slots: [1, 2], emailed: true }) });
  await finishPass({ ...d, orders: () => [order({ id: "cs_bad" }), order()], getSale: (id) => { seen.push(id); if (id === "cs_bad") throw new TypeError("x"); return d.getSale(id); } });
  assert.deepEqual(seen, ["cs_bad", "cs_1", "cs_1"]);
  assert.deepEqual(did, ["safe 1,2", "forget"]);
});

test("an order that has waited an hour of passes is looked at every half hour, by its button at once, and afresh once it moved on", async () => {
  const id = "cs_parked";
  let looks = 0, seen: Look = { kind: "unknown", why: REPLACED };
  const { d } = setUp({ keys: () => [] });
  const parked = { ...d, orders: () => [order({ id })], look: async () => { looks++; return seen; } };
  for (let i = 0; i < WAITS_AT_EVERY_PASS; i++) await finishPass(parked);
  assert.equal(looks, WAITS_AT_EVERY_PASS);
  for (let i = 0; i < 2 * THEN_EVERY; i++) await finishPass(parked);
  assert.equal(looks, WAITS_AT_EVERY_PASS + 2);
  await finishOrder(id, parked);
  assert.equal(looks, WAITS_AT_EVERY_PASS + 3);
  await finishPass({ ...parked, orders: () => [] });
  await finishPass(parked);
  await finishPass(parked);
  assert.equal(looks, WAITS_AT_EVERY_PASS + 5, "gone from the record and back: counted afresh");
});
