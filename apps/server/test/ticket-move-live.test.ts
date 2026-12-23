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
  const { _resetAttendeeLedgerForTests } = await import("../src/lib/attendee-batch/ledger.js");
  mkdirSync(".data", { recursive: true });
  writeFileSync(".data/attendee-slots.json", "{ torn");
  _resetAttendeeLedgerForTests();
  assert.equal(live.liveReplaceDeps.salesReadable(), false);
});

test("a pass over nothing is quiet and healthy", async () => {
  await live.resumeTicketMoves();
  assert.equal(ticketMovesHealth().ok, true);
});
