/** The operator's side of a resold ticket nobody could be paid back for automatically. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
process.env.EMAIL_HASH_SECRET = "test-secret-ops-resales";
process.env.OPS_TOKEN = "test-operator-token-0123456789";
process.chdir(mkdtempSync(join(tmpdir(), "woco-ops-resales-")));
const { ops } = await import("../src/routes/ops.js");
const store = await import("../src/lib/resale/resales.js");

const call = (path: string, body?: object, token = process.env.OPS_TOKEN) =>
  ops.request(path, { method: body ? "POST" : "GET", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
const side = (n: string) => ({ sessionId: `cs_${n}`, paymentIntentId: `pi_${n}`, account: "acct_1" });
let n = 0;
function stuck() {
  const r = store.claimResale({ listingId: `l${++n}`, eventId: "ev", seriesId: "s", slot: n, seller: side(`s${n}`), buyer: side(`b${n}`), currency: "gbp", refundMinor: 2000, unwindMinor: 2100 })!;
  store.updateResale(r.id, { state: "buyer-owed" });
  store.updateResale(r.id, { state: "manual", owes: "buyer" });
  return r.id;
}

test("only an operator; it lists what is owed and to whom", async () => {
  const id = stuck();
  assert.equal((await call("/resales", undefined, "wrong")).status, 404, "as if it were not there");
  const { data } = (await (await call("/resales")).json()) as { data: { health: { ok: boolean }; resales: Array<{ id: string; owes: string; needsOperator: boolean }> } };
  assert.equal(data.health.ok, false);
  assert.deepEqual(data.resales.map((r) => [r.id, r.owes, r.needsOperator]), [[id, "buyer", true]]);
});

test("a refund that can never be made is taken over, then resolved", async () => {
  const r = store.claimResale({ listingId: `l${++n}`, eventId: "ev", seriesId: "s", slot: n, seller: side(`s${n}`), buyer: side(`b${n}`), currency: "gbp", refundMinor: 2000, unwindMinor: 2100 }, Date.now() - 3 * 60 * 60_000)!;
  const why = { by: "op", reason: "account disconnected" };
  assert.equal((await call(`/resales/${r.id}/take-over`, why)).status, 404, "nobody is owed yet");
  store.updateResale(r.id, { state: "buyer-owed" }, Date.now() - 2 * 60 * 60_000);
  assert.equal((await call(`/resales/${r.id}/resolve`, why)).status, 404, "still ours");
  assert.equal((await call(`/resales/${r.id}/take-over`, { ...why, refundId: "re_1" })).status, 400);
  assert.equal((await call(`/resales/${r.id}/take-over`, why)).status, 200);
  assert.deepEqual([store.getResale(r.id)!.state, store.getResale(r.id)!.owes], ["manual", "buyer"]);
  assert.equal((await call(`/resales/${r.id}/resolve`, why)).status, 200);
});

test("retry and resolve say who and why, act once, and refuse what they cannot use", async () => {
  const id = stuck();
  const why = { by: "op", reason: "r" };
  for (const bad of [{ by: "op" }, { reason: "r" }, { ...why, refundId: "pi_1" }]) assert.equal((await call(`/resales/${id}/resolve`, bad)).status, 400);
  assert.equal((await call(`/resales/${id}/retry`, { ...why, refundId: "re_1" })).status, 400);
  assert.equal((await call(`/resales/${id}/delete`, why)).status, 404);
  assert.equal(store.getResale(id)!.state, "manual");
  assert.equal((await call(`/resales/${id}/resolve`, { ...why, refundId: "re_1" })).status, 200);
  assert.deepEqual([store.getResale(id)!.resolved!.by, store.getResale(id)!.refund!.id], ["op", "re_1"]);
  assert.equal((await call(`/resales/${id}/retry`, why)).status, 404, "already dealt with");
  const again = stuck();
  assert.equal((await call(`/resales/${again}/retry`, why)).status, 200);
  assert.equal(store.getResale(again)!.state, "buyer-owed");
});
