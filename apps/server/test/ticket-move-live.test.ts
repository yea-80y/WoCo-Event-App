/** The production wiring of ticket moves loads as one graph, and its route is closed to anyone not signed in. */
import { Interface } from "ethers";
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
process.chdir(mkdtempSync(join(tmpdir(), "woco-move-live-")));
process.env.EMAIL_HASH_SECRET ??= "0".repeat(64);
process.env.FEED_PRIVATE_KEY ??= "11".repeat(32);
process.env.CHECKIN_PASS_SECRET ??= "test-door-pass-secret";
globalThis.fetch = (async () => { throw new Error("no network in tests"); }) as unknown as typeof fetch;
/** A node on which slot 3 belongs to `slotOwner` and every wallet has sent nine transactions. */
let slotOwner = "";
const MC = new Interface(["function aggregate3((address target, bool allowFailure, bytes callData)[] calls) payable returns ((bool success, bytes returnData)[])"]);
const rpc = createServer((req, res) => {
  let raw = "";
  req.on("data", (d) => (raw += d));
  req.on("end", () => {
    const answer = ({ id, method }: { id: number; method: string }) => ({
      jsonrpc: "2.0", id,
      result: method === "eth_getBlockByNumber" ? { hash: "0x" + "64".repeat(32), number: "0x64", timestamp: "0x" + Math.floor(Date.now() / 1000 + 7).toString(16) } : ({ eth_chainId: "0xa4b1", net_version: "42161", eth_blockNumber: "0x64", eth_getTransactionCount: "0x9", eth_call: MC.encodeFunctionResult("aggregate3", [["0x64", slotOwner].map((v) => ({ success: true, returnData: "0x" + v.slice(2).padStart(64, "0") }))]) } as Record<string, string>)[method],
    });
    const q = JSON.parse(raw);
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(Array.isArray(q) ? q.map(answer) : answer(q)));
  });
});
await new Promise<void>((r) => rpc.listen(0, "127.0.0.1", r));
rpc.unref();
process.env.RPC_URL_42161 = `http://127.0.0.1:${(rpc.address() as AddressInfo).port}`;
after(() => { rpc.closeAllConnections(); rpc.close(); });
const live = await import("../src/lib/ticket-move/live.js");
const { replaceTicketRoutes } = await import("../src/routes/replace-ticket.js");
const { ticketMovesHealth } = await import("../src/lib/ticket-move/store.js");

test("every dependency is wired", () => {
  for (const deps of [live.liveMoveDeps, live.liveReplaceDeps]) {
    for (const [name, fn] of Object.entries(deps)) assert.equal(typeof fn, "function", name);
  }
});

const A = "0x" + "a1".repeat(20), B = "0x" + "b2".repeat(20);
const row = (over = {}) => ({
  id: "m1", eventId: "ev-off", seriesId: "s", slot: 3, onChainEventId: "0x" + "ab".repeat(32), contract: { chainId: 42161, address: "0x" + "c1".repeat(20), version: "ledger2" },
  fromOwner: A, toOwner: B, fromSession: "cs_1", toSession: "cs_1", to: { email: "b@example.com" }, txs: [{ hash: "0x1", nonce: 7, from: A, at: "" }], ...over,
}) as never;

test("a ticket is saved to its buyer's account once, and never over somebody else's", async () => {
  const gate = await import("../src/lib/gate/store.js");
  const m = (over = {}) => row({ eventId: "ev-acct", account: A, ...over });
  const { saveToAccount } = live.deliverDeps;
  assert.equal(saveToAccount(m()), true);
  const b = gate.bindingOf("ev-acct", "s", 4)!;
  assert.deepEqual([b.parentAddress, b.owner, b.paid, b.route], [A, B, true, "claim"]);
  assert.equal(saveToAccount(m()), true, "a retry finds it there");
  assert.equal(saveToAccount(m({ account: B })), false, "somebody else has it");
  assert.equal(gate.bindingOf("ev-acct", "s", 4)!.parentAddress, A);
});

test("a move that landed is never taken for one that did not: the OLD owner is the one compared", async () => {
  slotOwner = A;
  assert.equal(await live.liveMoveDeps.neverLanded(row()), true);
  slotOwner = B;
  assert.equal(await live.liveMoveDeps.neverLanded(row()), false);
});

test("a replacement called off reaches the organiser's list; a resale, or an erased order's, does not", async () => {
  const { unresolvedTicketFailures } = await import("../src/lib/email/failure-ledger.js");
  live.liveMoveDeps.calledOff(row({ toSession: "cs_2" }));
  live.liveMoveDeps.calledOff(row({ to: undefined }));
  assert.equal(unresolvedTicketFailures("ev-off").length, 0);
  live.liveMoveDeps.calledOff(row());
  assert.deepEqual(unresolvedTicketFailures("ev-off").map((r) => [r.code, r.context?.ticketMove, r.recipients[0].address]), [["NotReplaced", "m1", "b@example.com"]]);
});

test("no session, no replacement", async () => {
  const app = new Hono();
  app.route("/api/events", replaceTicketRoutes() as never);
  const res = await app.request("/api/events/e/tickets/replace", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seriesId: "s", edition: 1, to: "a@example.com" }) });
  assert.equal(res.status, 401);
});

test("an erasure record that cannot be read stops replacements: an erased order would look live", async () => {
  assert.equal(live.liveReplaceDeps.salesReadable(), true);
  assert.throws(() => live.liveMoveDeps.isOrderErased({ toSession: "cs_gone" } as never), /could not be read/, "no such sale");
  const { getSale, recordSaleStub, recordResend, salesResentTo, withdrawResend } = await import("../src/lib/stripe/ticket-sales.js");
  recordSaleStub({ sessionId: "cs_live", paymentIntentId: "pi", connectedAccountId: "acct", eventId: "e", seriesId: "s", quantity: 1, amountTotal: 1, currency: "gbp" });
  assert.equal(live.liveMoveDeps.isOrderErased({ toSession: "cs_live" } as never), false);
  assert.ok(recordResend("cs_live", { at: "t1", toHash: "h", by: "me", accepted: true }));
  assert.equal(salesResentTo("h").length, 1);
  assert.ok(withdrawResend("cs_live", "t1"));
  assert.deepEqual([salesResentTo("h").length, getSale("cs_live")!.resends!.length], [0, 1]);
  const { _resetAttendeeLedgerForTests } = await import("../src/lib/attendee-batch/ledger.js");
  mkdirSync(".data", { recursive: true });
  writeFileSync(".data/attendee-slots.json", "{ torn");
  _resetAttendeeLedgerForTests();
  assert.equal(live.liveReplaceDeps.salesReadable(), false);
  assert.throws(() => live.liveMoveDeps.isOrderErased({ toSession: "cs_live" } as never), /could not be read/);
});

test("a pass over nothing is quiet and healthy", async () => {
  await live.resumeTicketMoves();
  assert.equal(ticketMovesHealth().ok, true);
});
