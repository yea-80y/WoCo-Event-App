/**
 * The door and a ticket whose code changed (a replacement, later a resale): somebody let in on
 * the old code never keeps the new holder out, and a ticket changing hands lets in nobody on
 * the old one. Real stores under a temp directory, real routes.
 */
import { test, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import type { CheckinRecord } from "@woco/shared";

let checkins: typeof import("../src/lib/checkin/store.js");
let sales: typeof import("../src/lib/stripe/ticket-sales.js");
let moves: typeof import("../src/lib/ticket-move/store.js");
let app: Hono;
before(async () => {
  process.chdir(mkdtempSync(join(tmpdir(), "woco-door-moved-")));
  process.env.CHECKIN_PASS_SECRET = "test-secret-for-moved-tickets";
  checkins = await import("../src/lib/checkin/store.js");
  sales = await import("../src/lib/stripe/ticket-sales.js");
  moves = await import("../src/lib/ticket-move/store.js");
  const { checkin } = await import("../src/routes/checkin.js");
  app = new Hono();
  app.route("/api/checkin", checkin);
});

const addr = (b: string) => "0x" + b.repeat(20);
const [OLD, NEW, NEWER] = [addr("a1"), addr("b2"), addr("c3")];
const CONTRACT = { chainId: 42161, address: addr("c1"), version: "ledger2" as const };
const KEY = `42161:${CONTRACT.address}`;
const PHONE_A = "phoneaaaaaaaaaaa", PHONE_B = "phonebbbbbbbbbbb";
const SERIES = "s";
let n = 0, eventId = "", token = "";
beforeEach(() => {
  eventId = `ev-${++n}`;
  token = checkins.issueDoorPass(eventId, Math.floor(Date.now() / 1000) + 3600);
});

function sold(slot: number): string {
  const sessionId = `cs_${eventId}_${slot}`;
  const onChainEventId = "0x" + String(n).padStart(64, "0");
  sales.recordSaleStub({ sessionId, paymentIntentId: `pi_${sessionId}`, connectedAccountId: "acct", eventId, seriesId: SERIES, quantity: 1, amountTotal: 1000, currency: "gbp" });
  assert.ok(sales.recordSaleSlots(sessionId, onChainEventId, KEY, [slot], "ab".repeat(32), undefined, [OLD]));
  return sessionId;
}
const startOf = (slot: number, sessionId: string, from = OLD, to = NEW) => moves.createMove({
  eventId, seriesId: SERIES, onChainEventId: "0x" + String(n).padStart(64, "0"), contract: CONTRACT, slot, fromOwner: from, toOwner: to, fromSession: sessionId, toSession: sessionId, qr: "q",
})!;
const finish = (slot: number, sessionId: string, id: string, to = NEW) => {
  assert.ok(sales.moveSaleSlot({ onChainEventId: "0x" + String(n).padStart(64, "0"), contract: KEY, slot, fromSession: sessionId, toSession: sessionId, toOwner: to }));
  moves.updateMove(id, { state: "delivered", qr: undefined });
};
const post = (path: string, body: unknown, device: string) =>
  app.request(`/api/checkin/${eventId}/${path}`, { method: "POST", headers: { "Content-Type": "application/json", "X-Door-Pass": token, "X-Scanner-Device": device, "X-Scanner-Pack": "2" }, body: JSON.stringify(body) });
let claims = 0;
async function scan(edition: number, owner: string | undefined, device = PHONE_A) {
  const r = await post("claim", { seriesId: SERIES, edition, method: "scan", claimId: `c${++claims}`, at: new Date().toISOString(), ...(owner ? { owner } : {}) }, device);
  const b = (await r.json()) as { data?: { status: string }; reason?: string };
  return b.data?.status ?? b.reason ?? r.status;
}
const rec = (edition: number, over: Partial<CheckinRecord> = {}): CheckinRecord => ({ seriesId: SERIES, edition, at: new Date().toISOString(), deviceId: PHONE_A, method: "scan", ...over });
async function upload(device: string, records: CheckinRecord[]) {
  const r = await post("sync", { deviceId: device, checkins: records }, device);
  assert.equal(r.status, 200);
  return ((await r.json()) as { data: { checkins: CheckinRecord[]; conflicts: unknown[] } }).data;
}

test("while a ticket changes hands the old code is refused and the new one let in; called off, the old one works again", async () => {
  const cs = sold(4);
  const m = startOf(4, cs);
  assert.equal(await scan(5, OLD), "ticket-moved");
  assert.equal(await scan(5, undefined), "ticket-moved");
  assert.equal(await scan(6, OLD), "admitted", "another ticket is no matter");
  moves.updateMove(m.id, { state: "aborted", qr: undefined });
  assert.equal(await scan(5, OLD.toUpperCase().replace("0X", "0x")), "admitted");
  assert.equal(checkins.isLetIn(eventId, SERIES, 5, OLD), true);
  assert.equal(checkins.isLetIn(eventId, SERIES, 5, NEW), false);
  assert.equal(checkins.isLetIn(eventId, SERIES, 4, OLD), false, "another ticket");

  const cs2 = sold(7);
  startOf(7, cs2);
  assert.equal(await scan(8, NEW), "admitted");
});

test("somebody let in on the old code with no signal does not keep the new holder out, on any phone", async () => {
  const cs = sold(4);
  finish(4, cs, startOf(4, cs).id);
  const up = await upload(PHONE_A, [rec(5, { owner: OLD, at: "2026-12-29T18:00:00.000Z" })]);
  assert.deepEqual(up, { checkins: [], conflicts: [] }, "and no phone is told the ticket is in");
  assert.equal(await scan(5, OLD, PHONE_B), "ticket-moved");
  assert.equal(await scan(5, NEW, PHONE_B), "admitted");
  assert.equal(await scan(5, NEW, PHONE_A), "already-in");
  assert.deepEqual((await upload(PHONE_A, [])).conflicts, [], "two people with two codes is no conflict");
  assert.deepEqual(checkins.readCheckins(eventId).map((r) => r.owner), [OLD, NEW], "both are on record");
});

test("one phone lets in the old holder, then the new one: both records are kept, one counts", async () => {
  const cs = sold(4);
  finish(4, cs, startOf(4, cs).id);
  const up = await upload(PHONE_A, [rec(5, { owner: OLD, at: "2026-12-29T18:00:00.000Z" }), rec(5, { owner: NEW, at: "2026-12-29T19:00:00.000Z" })]);
  assert.deepEqual(up.checkins.map((r) => r.owner), [NEW]);
  assert.deepEqual(up.conflicts, []);
  assert.equal(checkins.readCheckins(eventId).length, 2);
  // Moved once more: neither counts.
  finish(4, cs, startOf(4, cs, NEW, NEWER).id, NEWER);
  assert.deepEqual((await upload(PHONE_B, [])).checkins, []);
  assert.equal(await scan(5, NEWER, PHONE_B), "admitted");
});

test("two phones that let in one code is still a conflict; a record that names no code counts", async () => {
  sold(4);
  await upload(PHONE_A, [rec(5, { owner: OLD })]);
  assert.equal((await upload(PHONE_B, [rec(5, { owner: OLD, deviceId: PHONE_B })])).conflicts.length, 1);
  await upload(PHONE_A, [rec(9)]);
  assert.equal((await upload(PHONE_A, [rec(9, { owner: OLD })])).conflicts.length, 1, "one phone saying it twice is none: only ticket 5's");
  assert.equal(await scan(9, OLD, PHONE_B), "already-in");
  assert.equal(checkins.isLetIn(eventId, SERIES, 9, NEW), true);
});

test("an owner that is not an address is dropped, never the admission", async () => {
  const up = await upload(PHONE_A, [rec(5, { owner: "nobody" }), rec(6, { owner: 7 as never }), rec(7, { owner: OLD.toUpperCase().replace("0X", "0x") })]);
  assert.deepEqual(up.checkins.map((r) => [r.edition, r.owner]).sort(), [[5, undefined], [6, undefined], [7, OLD]]);
});

test("the door's list of changed codes is the one by one answer, for every ticket", () => {
  const a = sold(1), b = sold(2);
  sold(3);
  finish(1, a, startOf(1, a).id);
  finish(2, b, startOf(2, b).id, NEWER);
  const all = sales.reissuedOwners(eventId, checkins.ticketKey);
  for (const slot of [1, 2, 3]) assert.equal(all.get(checkins.ticketKey({ seriesId: SERIES, edition: slot + 1 })), sales.reissuedOwner(eventId, SERIES, slot));
  assert.equal(all.size, 2);
});

test("a ticket taken back lets nobody in, and only that ticket: the door's list, the claim, the disk", async () => {
  const cs = sold(4);
  assert.ok(sales.recordSaleSlots(cs, "0x" + String(n).padStart(64, "0"), KEY, [4, 5], "ab".repeat(32), undefined, [OLD, OLD]));
  finish(4, cs, startOf(4, cs).id);
  assert.equal(sales.takeBackTicket(cs, 9), false, "not a ticket of this sale");
  assert.equal(sales.takeBackTicket("cs_nobody", 4), false);
  assert.ok(sales.takeBackTicket(cs, 4));
  assert.ok(sales.takeBackTicket(cs, 4), "again");
  assert.deepEqual(sales.getSale(cs)!.takenBack, [4]);
  assert.deepEqual(sales.voidedSlots("0x" + String(n).padStart(64, "0"), KEY), [4]);
  assert.equal(await scan(5, NEW), "ticket-moved");
  assert.equal(await scan(6, OLD), "admitted");
});

test("a new code that cannot be sent keeps the guest out until its time is up, no longer", async () => {
  const { startMove, stepMove } = await import("../src/lib/ticket-move/engine.js");
  const { REPLACE_WITHIN_MS } = await import("../src/lib/ticket-move/replace.js");
  const cs = sold(4);
  let now = Date.now();
  const off: string[] = [];
  const deps = {
    slotOwner: async () => OLD,
    send: async () => { throw new Error("the node is down"); },
    neverLanded: async () => true,
    isOrderErased: () => false, isLetIn: () => false, mayMove: () => true, moveMade: () => {},
    calledOff: (m: { id: string }) => off.push(m.id),
    generateKey: () => ({ address: NEW, signMessage: async () => "0xsig" }),
    now: () => now,
  } as never as Parameters<typeof startMove>[1];
  const s = await startMove({
    eventId, seriesId: SERIES, onChainEventId: "0x" + String(n).padStart(64, "0"), contract: CONTRACT, slot: 4, expectedOwner: OLD,
    fromSession: cs, toSession: cs, to: { email: "a@example.com" }, notAfter: new Date(now + REPLACE_WITHIN_MS).toISOString(),
  }, deps);
  assert.ok(s.ok);
  await stepMove(s.move.id, deps);
  assert.equal(await scan(5, OLD), "ticket-moved");
  now += REPLACE_WITHIN_MS;
  await stepMove(s.move.id, deps);
  assert.deepEqual(off, [s.move.id], "the organiser is told");
  assert.equal(await scan(5, OLD), "admitted");
});
