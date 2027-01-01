/**
 * Moving a sold ticket to a new key (lib/ticket-move). What must never happen: a ticket
 * nobody can show (old QR dead, new one lost), a move called off that then lands, two
 * moves of one ticket, or a crash that leaves either side waiting in silence.
 *
 * The store writes .data/ under process.cwd(), so the suite chdirs before importing it.
 */
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync, mkdirSync, chmodSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Wallet, verifyMessage } from "ethers";
import { buildTicketCanonicalMessage } from "@woco/shared";
import type { MoveDeps, MoveRequest } from "../src/lib/ticket-move/engine.js";

const store = await (async () => {
  process.chdir(mkdtempSync(join(tmpdir(), "woco-ticket-move-")));
  return import("../src/lib/ticket-move/store.js");
})();
const { startMove, stepMove, runMove, resumeMoves, RESEND_AFTER_MS } = await import("../src/lib/ticket-move/engine.js");

const EV = "0x" + "ab".repeat(32);
const SELLER = "0x" + "a1".repeat(20);
const CONTRACT = { chainId: 42161, address: "0x" + "c1".repeat(20), version: "ledger2" as const };
let nextSlot = 0;
const request = (over: Partial<MoveRequest> = {}): MoveRequest => ({
  eventId: "ev", seriesId: "se", onChainEventId: EV, contract: CONTRACT, slot: nextSlot++, expectedOwner: SELLER,
  fromSession: "cs_seller", toSession: "cs_buyer", ...over,
});
const ofResale = (id: string, eventId = "ev") => store.moveOfResale({ id, eventId });
const files = () => readdirSync(join(process.cwd(), ".data", "ticket-moves"));

const SPONSOR = "0x" + "5f".repeat(20);

type SendMode = "lands" | "lost-reply-lands" | "never-lands" | "crash-after-sign" | { refuse: string | null };

function world(o: { send?: SendMode[]; fates?: Record<string, "landed" | "gone" | "open"> } = {}) {
  let clock = Date.now();
  const w = { owner: SELLER, sends: 0, settled: 0, delivered: [] as string[], calls: [] as string[], fates: { ...o.fates } as Record<string, "landed" | "gone" | "open">, deliverOk: true as boolean | "undelivered", settleFails: 0, mayMove: true, letIn: null as string | null };
  const deps: MoveDeps = {
    async slotOwner() { w.calls.push("owner"); return w.owner; },
    async send(m, onSigned) {
      const mode = o.send?.[Math.min(w.sends, o.send.length - 1)] ?? "lands";
      w.sends++;
      if (typeof mode === "object") return { kind: "refused", reason: mode.refuse, message: "refused" };
      const hash = `0x${w.sends}`;
      onSigned({ hash, nonce: w.sends, from: SPONSOR });
      w.calls.push("broadcast");
      if (mode === "crash-after-sign") throw new Error("process died");
      if (mode === "never-lands") { w.fates[hash] ??= "open"; return { kind: "sent", hash }; }
      w.owner = m.toOwner;
      w.fates[hash] = "landed";
      if (mode === "lost-reply-lands") throw new Error("socket hang up");
      return { kind: "sent", hash };
    },
    async txFate(_m, tx) { return w.fates[tx.hash] ?? "open"; },
    async neverLanded(m) { return w.owner === m.fromOwner && m.txs.every((t) => w.fates[t.hash] === "gone"); },
    isOrderErased: () => false,
    calledOff: (m) => { w.calls.push(`off:${m.to?.email ?? "nobody"}`); },
    generateKey: () => Wallet.createRandom(),
    async settle() { w.calls.push("settle"); if (w.settleFails-- > 0) throw new Error("disk full"); w.settled++; },
    async deliver(m) { w.calls.push("deliver"); if (w.deliverOk) w.delivered.push(m.qr!); return w.deliverOk; },
    mayMove: () => w.mayMove,
    isLetIn: (t) => t.owner === w.letIn,
    moveMade: (id, move) => { w.calls.push(`made:${id}:${move}`); },
    now: () => clock,
    async sleep(ms) { clock += ms; },
  };
  return { w, deps, tick: (ms: number) => { clock += ms; } };
}
async function begin(deps: MoveDeps, over: Partial<MoveRequest> = {}) {
  const s = await startMove(request(over), deps);
  assert.ok(s.ok, JSON.stringify(s));
  return s.move;
}

beforeEach(() => store.__restartForTests());

test("a ticket somebody is in on is not moved; one let in on an earlier code is", async () => {
  const { w, deps } = world();
  w.letIn = SELLER;
  const before = store.openMoves().length;
  assert.deepEqual(await startMove(request(), deps), { ok: false, reason: "checked-in" });
  assert.equal(store.openMoves().length, before, "nothing is on disk");
  w.letIn = "0x" + "0d".repeat(20);
  await runMove((await begin(deps)).id, deps);
  w.owner = SELLER;
  await assert.rejects(startMove(request(), { ...deps, isLetIn: () => { throw new Error("unreadable"); } }), /unreadable/);
});

test("a ticket let in while the move is being prepared is not moved", async () => {
  const { w, deps } = world();
  const key = Wallet.createRandom();
  const slow = { ...deps, generateKey: () => ({ address: key.address, signMessage: async (m: string) => { w.letIn = SELLER; return key.signMessage(m); } }) };
  assert.deepEqual(await startMove(request(), slow), { ok: false, reason: "checked-in" });
});

test("the move a ticket is in the middle of is found by its event, series and slot, until it ends", async () => {
  const { deps } = world();
  const m = await begin(deps, { eventId: "ev-open" });
  assert.equal(store.openMoveOf("ev-open", "se", m.slot)?.id, m.id);
  for (const [e, s, n] of [["ev", "se", m.slot], ["ev-open", "other", m.slot], ["ev-open", "se", m.slot + 1]] as const) assert.equal(store.openMoveOf(e, s, n), null);
  await runMove(m.id, deps);
  assert.equal(store.openMoveOf("ev-open", "se", m.slot), null);
});

test("the new ticket verifies against the new owner, goes out once, and its QR leaves the disk", async () => {
  const { w, deps } = world();
  const m = await begin(deps);
  assert.equal(w.sends, 0, "starting sends nothing");
  const end = await runMove(m.id, deps);
  assert.equal(end!.state, "delivered");
  assert.equal(w.delivered.length, 1);
  const [, , , , , edition, sig] = w.delivered[0].split("/");
  const signer = verifyMessage(buildTicketCanonicalMessage({ onChainEventId: EV, seriesId: "se", edition: Number(edition) }), sig);
  assert.equal(signer.toLowerCase(), w.owner);
  assert.equal(Number(edition), m.slot + 1);
  assert.ok(w.calls.indexOf("settle") < w.calls.indexOf("deliver"), "records move before the email");
  const disk = readFileSync(join(process.cwd(), ".data", "ticket-moves", `ev.${m.id}.json`), "utf-8");
  assert.ok(!disk.includes("woco://t/"), "a delivered ticket's QR is not kept");
});

test("the row, its QR and each transaction are on disk before the broadcast, owner-only", async () => {
  const { deps } = world();
  const m = await begin(deps);
  const path = join(process.cwd(), ".data", "ticket-moves", `ev.${m.id}.json`);
  assert.ok(JSON.parse(readFileSync(path, "utf-8")).qr);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  const send = deps.send;
  let atBroadcast: unknown[] = [];
  deps.send = (row, onSigned) => send(row, (tx) => { onSigned(tx); atBroadcast = JSON.parse(readFileSync(path, "utf-8")).txs; });
  await stepMove(m.id, deps);
  assert.equal(atBroadcast.length, 1);
});

test("a crash after the move landed: the restart delivers the same ticket, no second send", async () => {
  const { w, deps } = world({ send: ["lost-reply-lands"] });
  const m = await begin(deps);
  await stepMove(m.id, deps);
  store.__restartForTests();
  await resumeMoves(deps);
  assert.equal(store.getMove(m.id)!.state, "delivered");
  assert.equal(w.sends, 1);
  assert.equal(w.delivered[0], m.qr);
});

test("a crash between signing and sending: sent again to the same key, not at once", async () => {
  const { w, deps, tick } = world({ send: ["crash-after-sign", "lands"] });
  const m = await begin(deps);
  await stepMove(m.id, deps);
  store.__restartForTests();
  await stepMove(m.id, deps);
  assert.equal(w.sends, 1, "the first may still land");
  tick(RESEND_AFTER_MS);
  await runMove(m.id, deps);
  assert.equal(w.sends, 2);
  assert.equal(w.owner, m.toOwner);
  assert.equal(store.getMove(m.id)!.state, "delivered");
});

test("a permanent refusal calls the move off, and only then may the slot move again", async () => {
  const { w, deps } = world({ send: [{ refuse: "AlreadyCancelled" }, "lands"] });
  const m = await begin(deps);
  assert.deepEqual(await startMove(request({ slot: m.slot }), deps), { ok: false, reason: "busy" });
  const end = await stepMove(m.id, deps);
  assert.equal(end!.state, "aborted");
  assert.equal(end!.qr, undefined);
  assert.equal(w.delivered.length + w.settled, 0);
  assert.equal((await startMove(request({ slot: m.slot }), deps)).ok, true);
});

test("a refusal never calls it off while an earlier transaction may still execute", async () => {
  const { w, deps, tick } = world({ send: ["never-lands", { refuse: "SalesClosed" }] });
  const m = await begin(deps);
  await stepMove(m.id, deps);
  tick(RESEND_AFTER_MS);
  assert.equal((await stepMove(m.id, deps))!.state, "moving");
  w.fates["0x1"] = "gone";
  assert.equal((await stepMove(m.id, deps))!.state, "aborted");
});

test("a refusal that hides an earlier landing is not an abort", async () => {
  const { w, deps } = world({ send: [{ refuse: "SalesClosed" }] });
  const m = await begin(deps);
  const send = deps.send;
  deps.send = async (row, s) => { const r = await send(row, s); w.owner = m.toOwner; return r; };
  assert.equal((await stepMove(m.id, deps))!.state, "moving");
  assert.equal((await runMove(m.id, deps))!.state, "delivered");
});

test("the hourly cap, a lost authorisation and an RPC error are waited out, never aborted", async () => {
  for (const refuse of ["MintCapExceeded", "NotAuthorised", "TransferToSelf", null]) {
    const { deps } = world({ send: [{ refuse }, "lands"] });
    const m = await begin(deps);
    assert.equal((await stepMove(m.id, deps))!.state, "moving", String(refuse));
    assert.equal((await runMove(m.id, deps))!.state, "delivered", String(refuse));
  }
});

test("an owner on neither side is never overwritten: nothing is sent, and it alarms", async () => {
  const { w, deps } = world();
  const m = await begin(deps);
  w.owner = "0x" + "ee".repeat(20);
  assert.equal((await stepMove(m.id, deps))!.state, "moving");
  assert.equal(w.sends, 0);
  assert.equal(store.ticketMovesHealth(Date.parse(m.createdAt) + store.STUCK_MS).ok, false);
});

test("settling or sending that fails is retried, with the QR kept", async () => {
  const { w, deps } = world();
  w.settleFails = 1;
  w.deliverOk = false;
  const m = await begin(deps);
  await runMove(m.id, deps);
  store.__restartForTests();
  assert.equal(store.getMove(m.id)!.qr, m.qr);
  await resumeMoves(deps);
  assert.equal(store.getMove(m.id)!.state, "moved");
  w.deliverOk = true;
  await resumeMoves(deps);
  assert.equal(store.getMove(m.id)!.state, "delivered");
  assert.deepEqual(w.delivered, [m.qr]);
});

test("a ticket whose email failed is done with, and says so after a restart", async () => {
  for (const [result, flag] of [["undelivered", true], [true, undefined]] as const) {
    const { w, deps } = world();
    w.deliverOk = result;
    const m = await begin(deps);
    await runMove(m.id, deps);
    store.__restartForTests();
    const end = store.getMove(m.id)!;
    assert.deepEqual([end.state, end.undelivered, end.qr], ["delivered", flag, undefined]);
  }
});

test("a move called off is reported, with who was waiting", async () => {
  const { w, deps } = world({ send: [{ refuse: "BearerMintsOff" }] });
  const m = await begin(deps, { to: { email: "b@example.com" } });
  const end = (await runMove(m.id, deps))!;
  assert.deepEqual([end.state, end.to], ["aborted", undefined]);
  assert.ok(w.calls.includes("off:b@example.com"));
});

test("an erased order's old ticket is never killed: nothing more is sent, and the move ends", async () => {
  const { w, deps, tick } = world({ send: ["never-lands"] });
  const m = await begin(deps, { to: { email: "b@example.com" } });
  await stepMove(m.id, deps);
  store.updateMove(m.id, { erased: true });
  tick(RESEND_AFTER_MS);
  assert.equal((await stepMove(m.id, deps))!.state, "moving", "the one already signed may still land");
  w.fates["0x1"] = "gone";
  assert.equal((await stepMove(m.id, deps))!.state, "aborted");
  assert.deepEqual([w.sends, w.owner, w.delivered.length], [1, SELLER, 0]);
  assert.ok(w.calls.includes("off:nobody"));
});

test("a resale past its deadline is called off once nothing signed can land, and one that landed stands", async () => {
  const late = world({ send: ["lands"] });
  const notAfter = new Date(late.deps.now() + 1000).toISOString();
  const m = await begin(late.deps, { resaleId: "r1", notAfter });
  late.tick(1000);
  assert.deepEqual(await startMove(request({ slot: m.slot + 1, resaleId: "r9", notAfter }), late.deps), { ok: false, reason: "too-late" });
  assert.equal(ofResale("r9"), null, "and none is begun after it");
  assert.equal((await stepMove(m.id, late.deps))!.state, "aborted");
  assert.equal(late.w.sends, 0, "nothing is sent after it");
  assert.equal(ofResale("r1")!.id, m.id);

  const { w, deps, tick } = world({ send: ["never-lands"] });
  const open = await begin(deps, { resaleId: "r2", notAfter: new Date(deps.now() + RESEND_AFTER_MS).toISOString() });
  await stepMove(open.id, deps);
  tick(RESEND_AFTER_MS);
  assert.equal((await stepMove(open.id, deps))!.state, "moving", "the one already signed may still land");
  w.owner = open.toOwner;
  const end = (await runMove(open.id, deps))!;
  assert.deepEqual([end.state, w.sends, Number.isNaN(Date.parse(end.movedAt!))], ["delivered", 1, false]);
});

test("a resale's move is found by its resale: the one that stands, before one called off", async () => {
  const off = world({ send: [{ refuse: "AlreadyCancelled" }] });
  const a = await begin(off.deps, { resaleId: "r3" });
  await stepMove(a.id, off.deps);
  assert.equal(ofResale("r3")!.state, "aborted");
  const b = await begin(world().deps, { resaleId: "r3", slot: a.slot });
  assert.equal(ofResale("r3")!.id, b.id);
  assert.equal(ofResale("none"), null);
});

test("a row restored from before the erasure: the record decides, and an unreadable record sends nothing", async () => {
  const to = { email: "b@example.com" };
  const { w, deps } = world();
  const m = await begin(deps, { to });
  assert.equal((await stepMove(m.id, { ...deps, isOrderErased: () => { throw new Error("unreadable"); } }))!.state, "moving");
  assert.deepEqual([w.sends, store.getMove(m.id)!.to], [0, to]);
  const end = (await stepMove(m.id, { ...deps, isOrderErased: () => true }))!;
  assert.deepEqual([end.state, end.to, w.sends], ["aborted", undefined, 0]);
  assert.ok(w.calls.includes("off:nobody"));
});

test("a disk that stops taking writes does not send the ticket again on every pass", async () => {
  const { w, deps } = world();
  const m = await begin(deps);
  await stepMove(m.id, deps);
  await stepMove(m.id, { ...deps, settle: async () => { throw new Error("not yet"); } });
  let clock = deps.now();
  const dir = join(process.cwd(), ".data", "ticket-moves");
  chmodSync(dir, 0o500);
  try {
    for (let i = 0; i < 3; i++) await runMove(m.id, { ...deps, now: () => (clock += 1_000) });
    assert.equal(store.getMove(m.id)!.state, "moved");
    assert.equal(w.delivered.length, 1);
  } finally {
    chmodSync(dir, 0o700);
  }
  assert.equal((await runMove(m.id, deps))!.state, "delivered");
  assert.equal(w.delivered.length, 1);
});

test("a pass whose write fails ends, rather than spin until its deadline", async () => {
  const { w, deps } = world();
  const m = await begin(deps);
  w.owner = m.toOwner;
  store.updateMove(m.id, { state: "moved" });
  let settles = 0;
  let clock = Date.now();
  const dir = join(process.cwd(), ".data", "ticket-moves");
  chmodSync(dir, 0o500);
  try {
    await runMove(m.id, { ...deps, now: () => (clock += 1_000), settle: async () => { settles++; } });
  } finally {
    chmodSync(dir, 0o700);
  }
  assert.ok(settles <= 2, String(settles));
});

test("a resend waits while a ticket of the order changes hands, whichever side the order is on", async () => {
  const { deps } = world({ send: ["never-lands"] });
  await begin(deps, { fromSession: "cs_a", toSession: "cs_b" });
  assert.deepEqual(["cs_a", "cs_b", "cs_c"].map(store.hasOpenMove), [true, true, false]);
});

test("tickets of one order sell side by side; a ticket on the move, or an order getting new codes, waits", async () => {
  const { deps } = world({ send: ["never-lands"] });
  const m = await begin(deps, { fromSession: "cs_sib", toSession: "cs_new" });
  assert.deepEqual([store.ticketMoving("cs_sib", m.slot), store.ticketMoving("cs_new", m.slot), store.ticketMoving("cs_sib", m.slot + 100), store.ticketMoving("cs_else", m.slot)], [true, true, false, false]);
  await begin(deps, { fromSession: "cs_repl", toSession: "cs_repl" });
  assert.equal(store.ticketMoving("cs_repl", 9_999), true);
});

test("a resale given up while its move was being prepared never moves; one that starts is marked in the same step", async () => {
  const { w, deps } = world();
  const owner = deps.slotOwner;
  const slot = nextSlot;
  assert.deepEqual(await startMove(request({ resaleId: "r1" }), { ...deps, slotOwner: async (...a) => { const o = await owner(...a); w.mayMove = false; return o; } }), { ok: false, reason: "resale-over" });
  assert.equal(store.openMoves().some((m) => m.slot === slot), false);
  w.mayMove = true;
  const m = await begin(deps, { resaleId: "r2", account: "0xABC", to: { email: "b@example.com" } });
  assert.deepEqual(w.calls.filter((c) => c.startsWith("made:")), [`made:r2:${m.id}`]);
  assert.equal(m.account, "0xabc");
  const end = await runMove(m.id, deps);
  assert.deepEqual([end!.state, end!.to, end!.account], ["delivered", undefined, undefined], "the account goes with the address");
  w.mayMove = false;
  w.owner = SELLER;
  assert.equal((await startMove(request(), deps)).ok, true, "a replacement is nobody's resale");
});

test("the caller and the worker at once send one transaction", async () => {
  const { w, deps } = world();
  const m = await begin(deps);
  await Promise.all([stepMove(m.id, deps), stepMove(m.id, deps), resumeMoves(deps)]);
  assert.equal(w.sends, 1);
});

test("refused before any row: a contract without reissue, a slot someone else holds", async () => {
  const { w, deps } = world();
  const before = store.openMoves().length;
  assert.deepEqual(await startMove(request({ contract: { ...CONTRACT, version: "ledger" } }), deps), { ok: false, reason: "contract" });
  w.owner = "0x" + "ee".repeat(20);
  assert.deepEqual(await startMove(request(), deps), { ok: false, reason: "owner-changed" });
  assert.equal(store.openMoves().length, before);
});

test("a transaction that cannot be written down is never broadcast", async () => {
  const { w, deps } = world();
  const m = await begin(deps);
  const dir = join(process.cwd(), ".data", "ticket-moves");
  chmodSync(dir, 0o500);
  try {
    await stepMove(m.id, deps);
    assert.deepEqual(await startMove(request(), { ...deps, slotOwner: async () => SELLER }), { ok: false, reason: "busy" });
  } finally {
    chmodSync(dir, 0o700);
  }
  assert.ok(!w.calls.includes("broadcast"));
  assert.equal(w.owner, SELLER);
});

test("an unreadable row is left alone, stops its own event's new moves and alarms", async () => {
  const { deps } = world();
  mkdirSync(join(process.cwd(), ".data", "ticket-moves"), { recursive: true });
  const bad = join(process.cwd(), ".data", "ticket-moves", "ev.00000000-0000-4000-8000-000000000000.json");
  writeFileSync(bad, "{ torn");
  store.__restartForTests();
  assert.deepEqual(await startMove(request(), deps), { ok: false, reason: "busy" });
  assert.equal(store.ticketMovesHealth().ok, false);
  assert.equal(readFileSync(bad, "utf-8"), "{ torn");
  assert.ok(files().includes("ev.00000000-0000-4000-8000-000000000000.json"));
  assert.throws(() => ofResale("r1"), /cannot be read/);
  assert.ok((await startMove(request({ eventId: "another" }), world().deps)).ok);
  assert.equal(ofResale("r1", "another")?.resaleId, "r1", "found by its id, wherever it can be looked for");
});
