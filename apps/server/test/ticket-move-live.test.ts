/** The production wiring of ticket moves loads as one graph, and its route is closed to anyone not signed in. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
process.chdir(mkdtempSync(join(tmpdir(), "woco-move-live-")));
process.env.EMAIL_HASH_SECRET ??= "0".repeat(64);
process.env.FEED_PRIVATE_KEY ??= "11".repeat(32);
process.env.CHECKIN_PASS_SECRET ??= "test-door-pass-secret";
globalThis.fetch = (async () => { throw new Error("no network in tests"); }) as unknown as typeof fetch;
const live = await import("../src/lib/ticket-move/live.js");
const { replaceTicketRoutes } = await import("../src/routes/replace-ticket.js");
const { ticketMovesHealth } = await import("../src/lib/ticket-move/store.js");

test("every dependency is wired", () => {
  for (const deps of [live.liveMoveDeps, live.liveReplaceDeps]) {
    for (const [name, fn] of Object.entries(deps)) assert.equal(typeof fn, "function", name);
  }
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
