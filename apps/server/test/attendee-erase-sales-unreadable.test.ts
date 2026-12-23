/**
 * With the sale records unreadable, an order's corrected address, held tickets and door
 * entries cannot be found: nothing is erased, by request or by the retention sweep.
 *
 * MUTATION: drop the check from `eraseOrder`, the ops route or `storesRefusal` and it goes red.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";

process.chdir(mkdtempSync(join(tmpdir(), "woco-erase-sales-")));
process.env.BEE_URL = "http://127.0.0.1:1";
process.env.EMAIL_HASH_SECRET ??= "0".repeat(64);
process.env.FEED_PRIVATE_KEY ??= "11".repeat(32);
process.env.OPS_TOKEN = "t".repeat(40);
process.env.CHECKIN_PASS_SECRET ??= "test-door-pass-secret";
mkdirSync(".data", { mode: 0o700 });
writeFileSync(".data/ticket-sales.json", "{");
globalThis.fetch = (async () => { throw new Error("offline"); }) as unknown as typeof fetch;

const { ops } = await import("../src/routes/ops.js");
const { eraseOrder } = await import("../src/lib/attendee-batch/erase.js");
const { orderRetentionHealth } = await import("../src/lib/attendee-batch/retention.js");
const ROOT = "ab".repeat(32);

test("no erasure while the sale records cannot be read", async () => {
  await assert.rejects(eraseOrder(ROOT, { by: "request" }), /sale records are unreadable/);
  const app = new Hono();
  app.route("/api/ops", ops);
  const res = await app.request(`/api/ops/attendee-batch/orders/${ROOT}/burn`, {
    method: "POST",
    headers: { authorization: `Bearer ${"t".repeat(40)}`, "content-type": "application/json" },
    body: JSON.stringify({ by: "test", reason: "erasure request" }),
  });
  assert.equal(res.status, 503);
  assert.match(((await res.json()) as { error: string }).error, /sale records/);
  assert.match(JSON.stringify(orderRetentionHealth()), /the sale records are unreadable/);
});
