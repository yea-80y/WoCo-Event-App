/**
 * Replacing an order's tickets (#983 step 5) and sending the new ones. What must never
 * happen: someone other than the organiser voids a ticket; a refunded, cancelled, ended or
 * already admitted ticket gets a fresh code; the only copy of a new ticket is dropped
 * because an email failed.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
process.chdir(mkdtempSync(join(tmpdir(), "woco-replace-")));
process.env.EMAIL_HASH_SECRET ??= "0".repeat(64);
const { allowReplacement, replaceOrder, replaceTickets, REPLACE_WITHIN_MS } = await import("../src/lib/ticket-move/replace.js");
const { deliverMove, remediedRows, RETRY_EMAIL_MS } = await import("../src/lib/ticket-move/deliver.js");
const holds = await import("../src/lib/ticket-hold/store.js");
const store = await import("../src/lib/ticket-move/store.js");
const { deriveXWingKeypairFromSeed } = await import("@woco/shared/crypto/xwing");
type RDeps = Parameters<typeof replaceTickets>[0];
type DDeps = Parameters<typeof deliverMove>[1];
type Move = Parameters<typeof deliverMove>[0];

const ME = "0x" + "0a".repeat(20), KEY = "0x" + "a1".repeat(20), EV = "0x" + "ab".repeat(32);
const contract = { chainId: 42161, address: "0x" + "c1".repeat(20), version: "ledger2" as const };
const sale = () => ({ sessionId: "cs_1", eventId: "e", seriesId: "s", recordedAt: "1969-01-01T00:00:00.000Z", onChainEventId: EV, contract: "c", slots: [0, 1, 2], released: { "1": { toSession: "cs_2", at: "" } } }) as never as ReturnType<RDeps["saleHolding"]> & object;

function rdeps(over: Partial<RDeps> = {}) {
  const log = { started: [] as Array<Parameters<RDeps["start"]>[0]>, recorded: 0, withdrawn: 0, ran: 0 };
  const deps: RDeps = {
    eventKeys: async () => ({ kind: "record", creator: ME, feedSigner: "0x", orderKeyRef: "ab".repeat(32) }),
    salesReadable: () => true, saleHolding: () => sale(), issuedOwner: () => KEY, isSaleVoid: () => false, isOrderErased: () => false,
    cancellationGate: () => "open", contractFor: () => contract, eventEndMs: async () => 2_000, isLetIn: () => false,
    hashEmail: (e) => `h:${e}`, suppressionUnreadable: () => false, isGloballySuppressed: () => false,
    allowReplacement: () => true,
    hasOpenMove: () => false, offSale: async () => true,
    recordResend: (_s, e) => { assert.equal(e.accepted, true); log.recorded++; return true; },
    withdrawResend: () => { log.withdrawn++; return true; },
    start: async (r) => { log.started.push(r); return { ok: true, move: { id: `m${r.slot}` } as Move }; },
    run: async () => { log.ran++; return { state: "delivered" } as Move; },
    now: () => 1_000, ...over,
  };
  return { deps, log };
}
const ask = (deps: RDeps, over: Record<string, unknown> = {}, who = ME) => replaceTickets(deps, "e", who, { seriesId: "s", edition: 1, to: " right@example.com ", buyerName: "Ada", ...over });

test("every ticket the order still holds is replaced, from its known address, to the one given", async () => {
  const { deps, log } = rdeps();
  assert.deepEqual(await ask(deps), { ok: true, data: { sentTo: "right@example.com", tickets: 2, pending: 0, notSent: 0, notStarted: 0 } });
  assert.deepEqual(log.started.map((r) => r.slot), [0, 2], "never one that moved to another buyer");
  for (const r of log.started) {
    assert.equal(r.expectedOwner, KEY);
    assert.equal(r.notAfter, new Date(1_000 + REPLACE_WITHIN_MS).toISOString(), "the door waits for it no longer than that");
    assert.deepEqual([r.fromSession, r.toSession, r.to], ["cs_1", "cs_1", { email: "right@example.com", buyerName: "Ada" }]);
  }
  assert.deepEqual([log.recorded, log.withdrawn], [1, 0], "one send of the order, whatever its size");
});

test("refused, with nothing changed", async () => {
  const cases: Array<[string, Partial<RDeps>, Record<string, unknown>?, string?]> = [
    ["NOT_ORGANISER", {}, {}, "0x" + "0b".repeat(20)],
    ["NOT_ORGANISER", { eventKeys: async () => ({ kind: "legacy" }) as never }],
    ["BAD_TICKET", {}, { edition: 0 }], ["BAD_TICKET", {}, { seriesId: 4 }], ["BAD_ADDRESS", {}, { to: "nope" }],
    ["SALES_UNREADABLE", { salesReadable: () => false }],
    ["NO_SALE", { saleHolding: () => undefined }],
    ["SALE_VOID", { isSaleVoid: () => true }],
    ["SALE_VOID", { saleHolding: () => ({ ...sale(), takenBack: [...sale().slots] }) }],
    ["ORDER_ERASED", { isOrderErased: () => true }],
    ["TOO_NEW", { saleHolding: () => ({ ...sale(), recordedAt: new Date(1_000 - 4 * 60_000).toISOString() }) }],
    ["HAS_RECEIPT", { saleHolding: () => ({ ...sale(), receipts: { "0": "d" } }) }],
    ["EVENT_CANCELLED", { cancellationGate: () => "cancelled" }],
    ["CANCELLATIONS_UNREADABLE", { cancellationGate: () => "unknown" }],
    ["NOT_REPLACEABLE", { contractFor: () => ({ ...contract, version: "ledger" }) }],
    ["EVENT_ENDED", { eventEndMs: async () => 999 }],
    ["CHECKED_IN", { isLetIn: (_e, _s, n) => [3].includes(n) }],
    ["NOT_REPLACEABLE", { issuedOwner: (_e, _s, slot) => (slot === 2 ? undefined : KEY) }],
    ["SUPPRESSION_UNREADABLE", { suppressionUnreadable: () => true }],
    ["ADDRESS_SUPPRESSED", { isGloballySuppressed: () => true }],
    ["RESEND_LIMIT", { saleHolding: () => ({ ...sale(), resends: [1, 2, 3].map(() => ({ at: "", toHash: "", by: "", accepted: true })) }) }],
    ["IN_PROGRESS", { hasOpenMove: () => true }],
    ["BEING_BOUGHT", { offSale: async () => false }],
    ["RATE_LIMITED", { allowReplacement: () => false }],
    ["NOT_RECORDED", { recordResend: () => false }],
  ];
  for (const [code, over, body, who] of cases) {
    const { deps, log } = rdeps(over);
    const r = await ask(deps, body, who);
    assert.equal(!r.ok && r.code, code);
    assert.deepEqual([log.started.length, log.recorded, log.withdrawn], [0, 0, 0], code);
  }
});

test("an order that is already getting new codes keeps its tickets on sale", async () => {
  let taken = 0;
  const { deps } = rdeps({ hasOpenMove: () => true, offSale: async () => { taken++; return true; } });
  const r = await ask(deps);
  assert.deepEqual([!r.ok && r.code, taken], ["IN_PROGRESS", 0]);
});

test("an operator is not held to the organiser's allowances, but to every other rule", async () => {
  const spent = { ...sale(), resends: [1, 2, 3].map(() => ({ at: "", toHash: "", by: "", accepted: true })) };
  const by: string[] = [];
  const { deps, log } = rdeps({ allowReplacement: () => false, recordResend: (_s, e) => { by.push(e.by); return true; } });
  assert.equal((await replaceOrder(deps, spent, { email: "b@example.com" }, { operator: "ann" })).ok, true);
  assert.deepEqual([by, log.started.map((r) => r.slot)], [["ops:ann"], [0, 2]]);
  for (const [code, over] of [["CHECKED_IN", { isLetIn: (_e, _s, n) => [1].includes(n) }], ["SALE_VOID", { isSaleVoid: () => true }], ["SALES_UNREADABLE", { salesReadable: () => false }], ["ORDER_ERASED", { isOrderErased: () => true }]] as Array<[string, Partial<RDeps>]>) {
    const r = await replaceOrder(rdeps(over).deps, sale(), { email: "b@example.com" }, { operator: "ann" });
    assert.equal(!r.ok && r.code, code);
  }
});

test("an operator can name the tickets: the rest of the order is left as it is", async () => {
  const { deps, log } = rdeps({ isLetIn: (_e, _s, n) => [1].includes(n) });
  assert.equal((await replaceOrder(deps, sale(), { email: "b@example.com" }, { operator: "ann" }, [2, 1])).ok, true);
  assert.deepEqual(log.started.map((r) => r.slot), [2], "nor does another ticket's check-in matter");
});

test("a ticket already let in that belongs to someone else now does not stop this order", async () => {
  assert.equal((await ask(rdeps({ isLetIn: (_e, _s, n) => [2].includes(n) }).deps)).ok, true);
});

test("what could not start or finish is said, never counted as sent", async () => {
  const part = await ask(rdeps({ start: async (r) => (r.slot === 0 ? { ok: false, reason: "busy" } : { ok: true, move: { id: "m" } as Move }), run: async () => ({ state: "moving" }) as Move }).deps);
  assert.deepEqual(part.ok && [part.data.tickets, part.data.pending, part.data.notStarted], [1, 1, 1]);
  const bounced = await ask(rdeps({ run: async (id) => ({ state: "delivered", ...(id === "m0" ? { undelivered: true } : {}) }) as Move }).deps);
  assert.deepEqual(bounced.ok && [bounced.data.tickets, bounced.data.pending, bounced.data.notSent], [2, 0, 1]);
  const off = await ask(rdeps({ run: async (id) => ({ state: id === "m0" ? "aborted" : "delivered" }) as Move }).deps);
  assert.deepEqual(off.ok && [off.data.tickets, off.data.pending, off.data.notStarted], [1, 0, 1], "called off: the old ticket still works");
  const allOff = rdeps({ run: async () => ({ state: "aborted" }) as Move });
  const none = await ask(allOff.deps);
  assert.deepEqual(none.ok && [none.data.tickets, none.data.notStarted, allOff.log.withdrawn], [0, 2, 1], "the old tickets can still be sent");
  const untouched = rdeps({ start: async () => ({ ok: false, reason: "owner-changed" }) });
  const gone = await ask(untouched.deps);
  assert.equal(untouched.log.withdrawn, 1, "nothing was sent, so nothing is spent");
  assert.equal(!gone.ok && gone.code, "OWNER_CHANGED");
  const down = await ask(rdeps({ start: async () => { throw new Error("rpc"); } }).deps);
  assert.equal(!down.ok && down.code, "NOT_STARTED");
});

test("a slow chain does not hold the organiser's request: the rest is left to the worker", async () => {
  let clock = 1_000;
  const { deps, log } = rdeps({ now: () => clock });
  deps.run = async () => { log.ran++; clock += 60_000; return { state: "delivered" } as Move; };
  const r = await ask(deps);
  assert.deepEqual(r.ok && [r.data.tickets, r.data.pending, log.ran], [2, 1, 1]);
});

test("two replacements of one order at once: the second is refused", async () => {
  const { deps } = rdeps({ run: () => new Promise((r) => setTimeout(() => r({ state: "delivered" } as Move), 60)), saleHolding: () => ({ ...sale(), slots: [0] }) });
  const first = ask(deps);
  await new Promise((r) => setTimeout(r, 5));
  const second = await ask(deps);
  assert.equal(!second.ok && second.code, "IN_PROGRESS");
  assert.equal((await first).ok, true);
});

// ── sending ─────────────────────────────────────────────────────────────────

let n = 0;
const move = (over: Partial<Move> = {}) => ({ id: `m-${n++}`, eventId: "e", seriesId: "s", onChainEventId: EV, contract, slot: 4, toOwner: "0xnew", fromSession: "cs_1", toSession: "cs_1", qr: "woco://t/new", to: { email: "b@example.com", buyerName: "Bo" }, ...over }) as Move;
function ddeps(over: Partial<DDeps> = {}) {
  const w = { calls: [] as string[], mail: [] as Array<Parameters<DDeps["sendTicketEmail"]>[0]>, clock: 1e9 };
  const deps: DDeps = {
    orderKeyRef: async () => "ab".repeat(32),
    holdMovedTicket: async (i) => { w.calls.push(`hold:${i.sessionId}:${i.ticket.edition}`); return true; },
    getEvent: async () => null, currentSeats: async () => ({ kind: "unseated" }),
    sendTicketEmail: async (o) => { w.calls.push("mail"); w.mail.push(o); },
    alreadyLedgered: () => false,
    recordUndelivered: () => { w.calls.push("undelivered"); },
    resolveFailures: () => { w.calls.push("resolve"); },
    replaceDoorEntries: async (_e, t, who) => { assert.equal(t[0]!.owner, "0xnew"); w.calls.push(`door:${t[0].edition}:${who.email}:${who.buyerName}`); },
    saveToAccount: (m) => { w.calls.push(`account:${m.account}`); return true; },
    recordAttendeeEmail: (_e, email) => { w.calls.push(`attendee:${email}`); },
    correctContact: async (s, email) => { w.calls.push(`contact:${s}:${email}`); },
    now: () => w.clock, ...over,
  };
  return { w, deps };
}

test("bought with an account: saved there before the email, which offers it only when that failed", async () => {
  const { w, deps } = ddeps();
  assert.equal(await deliverMove(move({ account: ME }), deps), true);
  assert.ok(w.calls.indexOf(`account:${ME}`) >= 0 && w.calls.indexOf(`account:${ME}`) < w.calls.indexOf("mail"));
  assert.equal(w.mail[0].profileCta, false);
  const failed = ddeps({ saveToAccount: () => false });
  await deliverMove(move({ account: ME }), failed.deps);
  assert.equal(failed.w.mail[0].profileCta, true);
  const guest = ddeps();
  await deliverMove(move(), guest.deps);
  assert.equal(guest.w.mail[0].profileCta, true);
  assert.ok(!guest.w.calls.some((c) => c.startsWith("account:")), "nobody's account");
});

test("the copy is kept before the email goes; the door list names the new holder", async () => {
  const { w, deps } = ddeps();
  assert.equal(await deliverMove(move(), deps), true);
  assert.deepEqual(w.calls, ["hold:cs_1:5", "door:5:b@example.com:Bo", "mail", "contact:cs_1:b@example.com", "resolve", "attendee:b@example.com"], "the address is on record before anything else can stop");
  assert.deepEqual(w.mail[0].tickets, [{ edition: 5, qrContent: "woco://t/new" }]);
  assert.equal(w.mail[0].failureContext?.stripeSessionId, "cs_1");
});

test("a resale leaves the seller's own failed emails alone", async () => {
  const { w, deps } = ddeps();
  await deliverMove(move({ toSession: "cs_2" }), deps);
  assert.ok(!w.calls.includes("resolve"));
  assert.ok(!w.calls.some((c) => c.startsWith("contact:")), "the buyer's sale has the buyer's own address");
});

test("a failed email is finished only when a copy exists to resend; otherwise it is tried again, not at once", async () => {
  const boom = async () => { throw new Error("mailer down"); };
  const kept = ddeps({ sendTicketEmail: boom });
  assert.equal(await deliverMove(move(), kept.deps), "undelivered");
  assert.ok(kept.w.calls.includes("undelivered") && !kept.w.calls.includes("resolve"));
  assert.ok(!kept.w.calls.some((c) => c.startsWith("contact:")), "an address the ticket never reached is not made the buyer's");
  for (const over of [{ holdMovedTicket: async () => false }, { orderKeyRef: async () => null }, { orderKeyRef: async () => { throw new Error("x"); } }]) {
    let tries = 0;
    const only = ddeps({ ...over, sendTicketEmail: async () => { tries++; throw new Error("mailer down"); } });
    const m = move();
    assert.equal(await deliverMove(m, only.deps), false);
    assert.equal(await deliverMove(m, only.deps), false);
    assert.equal(tries, 1);
    only.w.clock += RETRY_EMAIL_MS;
    await deliverMove(m, only.deps);
    assert.equal(tries, 2);
  }
  const ledgered = ddeps({ sendTicketEmail: boom, alreadyLedgered: () => true });
  await deliverMove(move(), ledgered.deps);
  assert.ok(!ledgered.w.calls.includes("undelivered"), "never recorded twice");
});

test("a seated ticket waits rather than go out without its seat", async () => {
  for (const s of [{ kind: "unreadable" }, { kind: "seats", seats: new Map([[4, "none"]]) }, { kind: "seats", seats: new Map() }]) {
    const { w, deps } = ddeps({ currentSeats: async () => s as never });
    assert.equal(await deliverMove(move(), deps), false);
    assert.ok(!w.calls.includes("mail"));
  }
});

test("the address leaves the disk with the ticket, delivered or called off", () => {
  for (const state of ["delivered", "aborted"] as const) {
    const m = store.createMove({ eventId: "e", seriesId: "s", onChainEventId: EV, contract, slot: n++, fromOwner: KEY, toOwner: ME, fromSession: "cs_1", toSession: "cs_1", qr: "q", to: { email: "b@example.com" } })!;
    assert.equal(store.updateMove(m.id, { state: "moved" }).to?.email, "b@example.com");
    assert.equal("to" in store.updateMove(m.id, { state, qr: undefined }), false);
  }
});

test("an erased order's ticket is finished without a copy, a list entry or an email", async () => {
  const { w, deps } = ddeps();
  assert.equal(await deliverMove(move({ erased: true, to: undefined }), deps), true);
  assert.deepEqual(w.calls, []);
});

test("one ticket's arrival never hides another that is still missing", () => {
  const at = (min: number) => new Date(Date.UTC(2026, 11, 22, 10, min)).toISOString();
  const mv = (id: string, slot: number, state: Move["state"], min = 5) => ({ ...move(), id, slot, state, createdAt: at(min) }) as Move;
  const order = { id: "order", ts: at(0), context: {} }, own = { id: "own", ts: at(6), context: { ticketMove: "a0" } }, other = { id: "other", ts: at(6), context: { ticketMove: "b" } };
  const a = mv("a", 0, "moved");
  assert.deepEqual(remediedRows(a, [order, own, other], [mv("a0", 0, "delivered", 1), a, mv("b", 2, "moved")], [0, 2]), ["own"]);
  assert.deepEqual(remediedRows(a, [order, other], [a, mv("b", 2, "delivered")], [0, 2]), ["order"], "every ticket replaced: the order's row is answered");
  assert.deepEqual(remediedRows(a, [{ ...order, ts: at(9) }], [a, mv("b", 2, "delivered")], [0, 2]), [], "a failure after the replacement is a new one");
});

test("an organiser's allowance counts tickets, and is shared with resends", () => {
  const me = "0x" + "01".repeat(20), you = "0x" + "02".repeat(20), t = 1e12;
  assert.equal(allowReplacement(me, 30, t), true);
  assert.equal(allowReplacement(me, 21, t), false);
  assert.equal(allowReplacement(me, 20, t), true);
  for (let i = 0; i < 10; i++) assert.equal(allowReplacement(you, 1, t), true);
  assert.equal(allowReplacement(you, 1, t), false, "ten orders an hour, as for resends");
});

// ── the held copy ───────────────────────────────────────────────────────────

const pk = deriveXWingKeypairFromSeed("07".repeat(32)).publicKey;
const SID = "cs_test_" + "a".repeat(20);
const base = { sessionId: SID, eventId: "e", seriesId: "s", orderKeyRef: "ab".repeat(32) };

test("a replaced ticket's copy takes the dead one's place, beside the order's others", async () => {
  await holds.holdTickets({ ...base, tickets: [{ edition: 1, qrContent: "old1" }, { edition: 2, qrContent: "old2" }] }, async () => pk);
  assert.equal(await holds.holdMovedTicket({ ...base, ticket: { edition: 1, qrContent: "new1" } }, async () => pk), true);
  holds._dropTicketHoldCacheForTests();
  assert.deepEqual(holds.getTicketHold(SID)!.tickets.map((t) => [t.edition, t.qrHash]), [[1, holds.ticketQrHash("new1")], [2, holds.ticketQrHash("old2")]]);
  const before = JSON.stringify(holds.getTicketHold(SID));
  assert.equal(await holds.holdMovedTicket({ ...base, ticket: { edition: 1, qrContent: "new1" } }, async () => pk), true);
  assert.equal(JSON.stringify(holds.getTicketHold(SID)), before, "repeating it writes nothing");
});

test("after the organiser's key changed: the dead copy goes, the others stay openable, and none is claimed", async () => {
  const ref2 = "cd".repeat(32);
  assert.equal(await holds.holdMovedTicket({ ...base, orderKeyRef: ref2, ticket: { edition: 1, qrContent: "new2" } }, async () => pk), false);
  assert.deepEqual([holds.getTicketHold(SID)!.orderKeyRef, holds.getTicketHold(SID)!.tickets.map((t) => t.edition)], [base.orderKeyRef, [2]]);
  assert.equal(await holds.holdMovedTicket({ ...base, orderKeyRef: ref2, ticket: { edition: 2, qrContent: "new3" } }, async () => pk), true, "the last one: a fresh file under the new key");
  assert.equal(holds.getTicketHold(SID)!.orderKeyRef, ref2);
});

test("a dead copy goes before the new one is made; the new one stays when the step runs again", async () => {
  const sid = "cs_test_" + "c".repeat(20), b = { ...base, sessionId: sid };
  await holds.holdTickets({ ...b, tickets: [{ edition: 1, qrContent: "old1" }, { edition: 2, qrContent: "old2" }] }, async () => pk);
  holds.dropDeadCopy(sid, 1, "new1");
  holds._dropTicketHoldCacheForTests();
  assert.deepEqual(holds.getTicketHold(sid)!.tickets.map((t) => t.edition), [2]);
  await holds.holdMovedTicket({ ...b, ticket: { edition: 1, qrContent: "new1" } }, async () => pk);
  holds.dropDeadCopy(sid, 1, "new1");
  assert.deepEqual(holds.getTicketHold(sid)!.tickets.map((t) => t.edition), [1, 2]);
  holds.dropDeadCopy(sid, 1, "x");
  holds.dropDeadCopy(sid, 2, "x");
  assert.equal(holds.getTicketHold(sid), null);
});

test("an order erased while the checks ran is not replaced", async () => {
  let asked = 0;
  const { deps, log } = rdeps({ isOrderErased: () => ++asked > 1 });
  const r = await ask(deps);
  assert.equal(!r.ok && r.code, "ORDER_ERASED");
  assert.equal(log.started.length, 0);
});

test("no copy when the key cannot be fetched", async () => {
  assert.equal(await holds.holdMovedTicket({ ...base, sessionId: "cs_test_" + "b".repeat(20), ticket: { edition: 1, qrContent: "x" } }, async () => { throw new Error("bee"); }), false);
});

test("a ticket taken back gets no new code; the rest of its order does", async () => {
  const s = sale();
  const { deps } = rdeps({ saleHolding: () => ({ ...s, takenBack: [s.slots[0]!] }) });
  const r = await ask(deps);
  assert.ok(r.ok, JSON.stringify(r));
  assert.equal(r.data.tickets, 1, "of the two it still holds");
});
