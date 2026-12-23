/**
 * A queued retry must never deliver a dead code, or write to a buyer whose order was erased.
 * The worker itself is run: a retry it does not drop reaches the mailer and is counted.
 */
import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
process.chdir(mkdtempSync(join(tmpdir(), "woco-stale-email-")));
process.env.EMAIL_HASH_SECRET = "0".repeat(64);
process.env.EMAIL_PROVIDER = "resend";
process.env.RESEND_API_KEY = "re_test";
let mailed = 0;
globalThis.fetch = (async () => {
  mailed++;
  return new Response(JSON.stringify({ name: "validation_error", message: "no" }), { status: 422, headers: { "content-type": "application/json" } });
}) as typeof fetch;

const ERASED = "ee".repeat(32), KEPT = "dd".repeat(32);
mkdirSync(".data", { recursive: true });
const order = (state: string) => ({ state, batchId: "b", storedAt: "", chunks: [] });
writeFileSync(".data/attendee-slots.json", JSON.stringify({ v: 1, active: null, batches: {}, orders: { [ERASED]: order("burned"), [KEPT]: order("stored") } }));
const sale = (sessionId: string, orderRef: string) => ({ sessionId, eventId: "e", seriesId: "s", quantity: 1, slots: [0], orderRef });
writeFileSync(".data/ticket-sales.json", JSON.stringify({ cs_1: sale("cs_1", KEPT), cs_erased: sale("cs_erased", ERASED) }));

const store = await import("../src/lib/ticket-move/store.js");
const ledger = await import("../src/lib/email/failure-ledger.js");
const queue = await import("../src/lib/email/retry-queue.js");
const { _pumpOnceForTest } = await import("../src/lib/email/drain-worker.js");

let n = 0;
const addr = () => "0x" + (++n).toString(16).padStart(40, "0");
function move(state: "moving" | "moved" | "aborted" | "delivered", over: Partial<Parameters<typeof store.createMove>[0]> = {}) {
  const m = store.createMove({
    eventId: "e", seriesId: "s", onChainEventId: "0x" + "ab".repeat(32), contract: { chainId: 1, address: "0x" + "c1".repeat(20), version: "ledger2" },
    slot: ++n, fromOwner: addr(), toOwner: addr(), fromSession: "cs_1", toSession: "cs_1", qr: "q", ...over,
  })!;
  return state === "moving" ? m : store.updateMove(m.id, { state });
}
/** Queue one failed email of `context`, let the worker reach it, and say whether it was sent again. */
async function retried(context: Record<string, string>): Promise<boolean> {
  const e = ledger.recordFailure({ kind: "transactional", recipients: ["a@example.com"], recipientHashes: ["h"], subject: "t", provider: "ses", error: "down", attempts: 1, retryable: true, context });
  return pump(e.id);
}
async function pump(id: string): Promise<boolean> {
  queue.enqueueRetry(id, { from: "x@example.com", to: ["a@example.com"], subject: "t", html: "t" }, "transactional", 0);
  const before = mailed;
  await _pumpOnceForTest();
  assert.equal(queue.retryQueueStats().pending, 0);
  assert.ok(ledger.listFailures().some((e) => e.id === id), "the organiser still sees it");
  return mailed > before;
}
beforeEach(() => {
  for (const m of store.liveMoves()) store.updateMove(m.id, { state: "aborted" });
});

test("an email whose tickets still stand is retried", async () => {
  assert.equal(await retried({ stripeSessionId: "cs_1", eventId: "e" }), true);
  assert.equal(await retried({}), true, "an email about no order at all");
  move("aborted");
  move("delivered", { fromSession: "cs_other", toSession: "cs_1" });
  assert.equal(await retried({ stripeSessionId: "cs_1", eventId: "e" }), true, "a move called off, and a ticket bought from someone else");
});

test("an order's first email is dropped once any of its tickets has, or may get, a new code", async () => {
  for (const state of ["moving", "moved", "delivered"] as const) {
    const m = move(state);
    assert.equal(await retried({ stripeSessionId: "cs_1", eventId: "e" }), false, `${state}, though it failed after the move began`);
    store.updateMove(m.id, { state: "aborted" });
  }
});

test("a replaced ticket's own email is retried until that ticket is replaced again", async () => {
  const first = move("delivered");
  move("delivered");
  const ctx = { stripeSessionId: "cs_1", eventId: "e", ticketMove: first.id };
  assert.equal(await retried(ctx), true, "another ticket of the order moving is not this one");
  move("delivered", { slot: first.slot, fromOwner: first.toOwner });
  assert.equal(await retried(ctx), false);
});

test("a resend made after a replacement carries the new codes; one made before does not", async () => {
  move("delivered");
  await new Promise((r) => setTimeout(r, 5));
  const ctx = { stripeSessionId: "cs_1", eventId: "e", resentBy: "0x" };
  const e = ledger.recordFailure({ kind: "transactional", recipients: [], recipientHashes: ["h"], subject: "t", provider: "ses", error: "down", attempts: 1, retryable: true, context: ctx });
  assert.equal(await pump(e.id), true);
  await new Promise((r) => setTimeout(r, 5));
  move("delivered");
  assert.equal(await pump(e.id), false);
});

test("an erased order's emails are dropped, its replacements included", async () => {
  assert.equal(await retried({ stripeSessionId: "cs_erased", eventId: "e" }), false);
  const m = move("moved");
  store.updateMove(m.id, { erased: true });
  assert.equal(await retried({ stripeSessionId: "cs_1", eventId: "e", ticketMove: m.id }), false);
});
