/**
 * What a landed move changes for the old holder: their account lets go, their emailed
 * link stops working, and a repeat after a crash never undoes the new holder's own link.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inOrder } from "./order.ts";

process.chdir(mkdtempSync(join(tmpdir(), "woco-move-settle-")));
process.env.EMAIL_HASH_SECRET ??= "0".repeat(64);
process.env.BEE_URL = "http://127.0.0.1:1";
const sales = await import("../src/lib/stripe/ticket-sales.js");
const gate = await import("../src/lib/gate/store.js");
const { mintGateToken, verifyGateToken } = await import("../src/lib/gate/token.js");
const { settleMove } = await import("../src/lib/ticket-move/settle.js");
const { attendeeGate } = await import("../src/routes/attendee-gate.js");
// The link preview also looks the event up; there is none here, and no network.
const { __setBeeForTests } = await import("../src/config/swarm.js");
__setBeeForTests({ makeFeedReader: () => ({ downloadPayload: async () => { throw Object.assign(new Error("no feed"), { status: 404 }); } }) } as never);
globalThis.fetch = (async () => new Response(null, { status: 404 })) as typeof fetch;
// Its retries back off for ~13 s a lookup; nothing here depends on the wait.
const realSetTimeout = globalThis.setTimeout;
globalThis.setTimeout = ((f: () => void, _ms?: number) => realSetTimeout(f, 0)) as typeof setTimeout;
type Move = Parameters<typeof settleMove>[0];

const EV = "0x" + "ab".repeat(32);
const contract = { chainId: 42161, address: "0x" + "C1".repeat(20), version: "ledger2" as const };
const KEY = `42161:${contract.address.toLowerCase()}`;
const OLD = "0x" + "a1".repeat(20), NEW = "0x" + "b2".repeat(20);
const SELLER = "0x" + "11".repeat(20), BUYER = "0x" + "22".repeat(20);

for (const [id, pi] of [["cs_s", "pi_s"], ["cs_b", "pi_b"]]) {
  sales.recordSaleStub({ sessionId: id, paymentIntentId: pi, connectedAccountId: "acct", eventId: "e", seriesId: "s", quantity: 1, amountTotal: 1000, currency: "gbp" });
}
sales.recordSaleSlots("cs_s", EV, KEY, [0], undefined, undefined, [OLD]);

const forgotten: unknown[] = [];
const dropped: unknown[] = [];
const deps = { ...sales, ...gate, blockAfter: async () => 77n, dropDeadCopy: (...a: unknown[]) => { dropped.push(a); }, forgetMovedSlot: (...a: unknown[]) => { forgotten.push(a); } } as Parameters<typeof settleMove>[1];
const move = { eventId: "e", onChainEventId: EV, contract, seriesId: "s", slot: 0, fromSession: "cs_s", toSession: "cs_b", toOwner: NEW } as Move;
const onDisk = () =>
  JSON.parse(readFileSync(join(process.cwd(), ".data", "attendee-gate-bindings.json"), "utf-8")).bindings.map((b: { parentAddress: string }) => b.parentAddress);
const link = (owner?: string) => mintGateToken({ eventId: "e", seriesId: "s", edition: 1, emailHash: "h", ...(owner ? { owner } : {}) });
const info = async (token: string) => (await attendeeGate.request("/token-info", { method: "POST", headers: { "content-type": "application/json", "cf-connecting-ip": "198.51.100.9" }, body: JSON.stringify({ token }) })).status;

test("before the move the seller's link works", async () => {
  assert.equal(await info(link(OLD)), 200);
  assert.equal(await info(link()), 409, "one that names no address, for a ticket that has one");
});

test("an account link that could not be removed on disk is removed by the next try, not forgotten", () => {
  gate.bindTicket({ seriesId: "s", edition: 9, eventId: "e", parentAddress: SELLER, route: "claim", owner: OLD });
  chmodSync(".data", 0o500);
  try {
    assert.throws(() => gate.releaseMovedTicket("e", "s", 9, NEW), /could not be persisted/);
  } finally {
    chmodSync(".data", 0o700);
  }
  assert.equal(gate.isTicketConsumed("e", "s", 9), true);
  assert.equal(gate.releaseMovedTicket("e", "s", 9, NEW), true);
  assert.deepEqual(onDisk(), []);
  assert.deepEqual(gate.getBindingsForParent(SELLER), []);
});

test("the move takes the sale, the account and the link from the seller", async () => {
  gate.bindTicket({ seriesId: "s", edition: 1, eventId: "e", parentAddress: SELLER, route: "claim", owner: OLD });
  await settleMove(move, deps);
  assert.deepEqual(dropped, [[move.fromSession, move.slot + 1, move.qr ?? ""]], "the old sale's copy of the dead code");
  assert.deepEqual(gate.getBindingsForParent(SELLER), []);
  assert.deepEqual(onDisk(), [], "a restart must not hand it back");
  assert.equal(gate.isTicketConsumed("e", "s", 1), false);
  assert.equal(await info(link(OLD)), 409);
  assert.equal(await info(link(NEW)), 200);
  assert.deepEqual(forgotten, [[`${KEY}|${EV}`, 0, 77n]]);
});

test("running it again keeps the buyer's own link", async () => {
  assert.equal(gate.bindTicket({ seriesId: "s", edition: 1, eventId: "e", parentAddress: BUYER, route: "email-link", owner: NEW.toUpperCase().replace("0X", "0x") }), true);
  await settleMove(move, deps);
  assert.equal(gate.getBindingsForParent(BUYER).length, 1);
  assert.deepEqual(onDisk(), [BUYER]);
});

test("a sale record that will not take the move stops there: the account keeps its ticket", async () => {
  await assert.rejects(settleMove({ ...move, toSession: "cs_none", toOwner: OLD } as Move, deps), /sale record/);
  assert.equal(gate.getBindingsForParent(BUYER).length, 1);
});

test("another event using the same ticket type id is not touched by this one's move", async () => {
  sales.recordSaleStub({ sessionId: "cs_x", paymentIntentId: "pi_x", connectedAccountId: "acct2", eventId: "other", seriesId: "s", quantity: 1, amountTotal: 1, currency: "gbp" });
  sales.recordSaleSlots("cs_x", "0x" + "cd".repeat(32), KEY, [0], undefined, undefined, [OLD]);
  assert.equal(sales.issuedOwner("other", "s", 0), OLD);
  assert.equal(sales.issuedOwner("e", "s", 0), NEW);
  assert.equal(sales.reissuedOwner("other", "s", 0), undefined);
  assert.equal(sales.reissuedOwner("e", "s", 0), NEW);
  assert.equal(gate.releaseMovedTicket("other", "s", 1, OLD), false);
  assert.equal(gate.getBindingsForParent(BUYER).length, 1);
});

test("a link whose address was altered is not a link", () => {
  const [v, body, sig] = link(OLD).split(".");
  const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(body, "base64url").toString()), owner: NEW })).toString("base64url");
  assert.deepEqual(verifyGateToken(`${v}.${forged}.${sig}`), { ok: false, reason: "bad-signature" });
});

test("redeem checks the ticket after its last await, right before it binds", () => {
  const src = readFileSync(new URL("../src/routes/attendee-gate.ts", import.meta.url), "utf8");
  const redeem = src.slice(src.indexOf('attendeeGate.post("/redeem"'));
  inOrder(redeem, "await seriesIsPaid(", "movedRefusal(verdict.payload)");
  // Both refusals before the listing is touched: a link that may not save the ticket may not take it off sale.
  inOrder(redeem, "movedRefusal(verdict.payload)", "offSaleFor(");
  inOrder(redeem, "bindingOf(eventId, seriesId, edition)", "offSaleFor(");
  const last = redeem.slice(0, redeem.indexOf("bindTicket({"));
  assert.ok(last.lastIndexOf("movedRefusal(") > last.indexOf("offSaleFor("));
  assert.doesNotMatch(last.slice(last.lastIndexOf("movedRefusal(")), /await/);
});

test("the emailed link names the address on record, and a purchase binding the key it minted to", () => {
  const read = (p: string) => readFileSync(new URL(p, import.meta.url), "utf8");
  assert.match(read("../src/routes/tickets.ts"), /const owner = issuedOwner\(p\.eventId, p\.seriesId, p\.edition - 1\);/);
  assert.match(read("../src/routes/tickets.ts"), /\.\.\.\(owner \? \{ owner \} : \{\}\)/);
  assert.match(read("../src/lib/stripe/fulfilment.ts"), /owner: burners\[0\]\.address/);
});
