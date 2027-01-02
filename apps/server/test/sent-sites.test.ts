/**
 * A finished website on its way to somebody else: who may send one, that nobody reads it half sent,
 * late or after it was turned off, and that it cannot fill the disk the sales are on.
 * MUTATION: drop `requireAuth`, the organiser check, the owner check, a size or count limit, the
 * look at the account's own takedown, or either clock - each fails here.
 */
import { before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { Wallet } from "ethers";
import { enableFeature } from "./helpers/features.js";

enableFeature("walletLoginAllowed");

const HOST = "test.woco.local";
const DAY = 24 * 60 * 60_000;
const TOKEN = "ops-token-sent-sites-0123456789abcdef";
const originalCwd = process.cwd();
let testDir = "";
process.on("exit", () => {
  process.chdir(originalCwd);
  if (testDir) rmSync(testDir, { recursive: true, force: true });
});

let store: typeof import("../src/lib/sent-site/store.js");
let routes: typeof import("../src/routes/sent-sites.js");
let ops: typeof import("../src/routes/ops.js");
let takedowns: typeof import("../src/lib/takedown/store.js");
let keys: typeof import("@woco/shared/site/sent-site-keys");
let signedRequest: typeof import("./helpers/signed-request.js").signedRequest;
let app: Hono;
let verified = true;

const alice = Wallet.createRandom() as unknown as Wallet;
const bob = Wallet.createRandom() as unknown as Wallet;
let made = 0;
const newId = () => (++made).toString(16).padStart(32, "0");
const A = "0xaa", B = "0xbb";
const folder = (id: string) => join(process.cwd(), ".data", "no-backup", "sent-sites", id);

before(async () => {
  process.env.BEE_URL = "http://127.0.0.1:9";
  process.env.POSTAGE_BATCH_ID = "aa".repeat(32);
  process.env.ALLOWED_HOSTS = HOST;
  process.env.EMAIL_HASH_SECRET = "test-secret-sent-sites";
  process.env.FEED_PRIVATE_KEY = Wallet.createRandom().privateKey;
  process.env.OPS_TOKEN = TOKEN;
  testDir = mkdtempSync(join(tmpdir(), "woco-sent-sites-"));
  process.chdir(testDir);
  mkdirSync(join(testDir, ".data"));
  ({ signedRequest } = await import("./helpers/signed-request.js"));
  store = await import("../src/lib/sent-site/store.js");
  routes = await import("../src/routes/sent-sites.js");
  ops = await import("../src/routes/ops.js");
  takedowns = await import("../src/lib/takedown/store.js");
  keys = await import("@woco/shared/site/sent-site-keys");
});

beforeEach(() => {
  verified = true;
  app = new Hono()
    .route("/api/sent-sites", routes.sentSiteRoutes({ refusal: async (_, error) => (verified ? null : { ok: false, error, code: "STRIPE_VERIFICATION_REQUIRED" }) }))
    .route("/api/ops", ops.ops);
  store.sweepSent(Date.now() + 400 * DAY); // whatever the last test left
});

const post = async (who: Wallet, id: string, n: number | string, box: unknown = "AAAA") => {
  const res = await signedRequest(app, HOST, who, "POST", `/api/sent-sites/${id}/${n}`, { box });
  return { status: res.status, ...((await res.json()) as { ok: boolean; error?: string; code?: string; data?: { until: number | null } }) };
};
const get = async (id: string, n: number | string) => {
  const res = await app.request(`/api/sent-sites/${id}/${n}`);
  return { status: res.status, cache: res.headers.get("cache-control"), ...((await res.json()) as { ok: boolean; code?: string; data?: { box: string } }) };
};

test("sent piece by piece, and opened by anyone with the link once the design is there", async () => {
  const id = newId();
  assert.equal((await post(alice, id, 1, "cGhvdG8x")).data!.until, null);
  assert.deepEqual([(await get(id, 1)).status, (await get(id, 1)).code], [410, "SENT_GONE"]);
  const last = await post(alice, id, 0, "ZGVzaWdu");
  assert.ok(Math.abs(last.data!.until! - Date.now() - 30 * DAY) < 60_000);
  const got = await get(id, 1);
  assert.deepEqual([got.status, got.data, got.cache], [200, { box: "cGhvdG8x" }, "no-store"]);
  assert.deepEqual((await get(id, 0)).data, { box: "ZGVzaWdu" });
  assert.equal((await get(id, 2)).status, 410);
});

test("only a signed-in, verified organiser sends one", async () => {
  const id = newId();
  const bare = await app.request(`/api/sent-sites/${id}/0`, { method: "POST", headers: { "Content-Type": "application/json" }, body: '{"box":"AAAA"}' });
  assert.ok(bare.status === 401 || bare.status === 403);
  verified = false;
  const no = await post(alice, id, 0);
  assert.deepEqual([no.status, no.code], [403, "STRIPE_VERIFICATION_REQUIRED"]);
  assert.equal(existsSync(folder(id)), false);
});

test("nobody adds to another's, and nothing changes once it is sent", async () => {
  const id = newId();
  await post(alice, id, 1);
  assert.equal((await post(bob, id, 2)).status, 403);
  assert.deepEqual([(await post(alice, id, 1, "BBBB")).status, (await post(alice, id, 1, "BBBB")).code], [409, "SENT_ALREADY"]);
  await post(alice, id, 0);
  assert.equal((await get(id, 1)).data!.box, "AAAA");
  const late = await post(alice, id, 2);
  assert.deepEqual([late.status, late.code], [409, undefined]);
  // The answer to the last piece may be the one that got lost.
  assert.equal((await post(alice, id, 0)).code, "SENT_ALREADY");
});

test("a malformed id, number or piece is refused and never reaches the disk", async () => {
  for (const [id, n] of [["..%2f..%2fx", 0], ["AB".repeat(16), 0], ["ab".repeat(15), 0], ["ab".repeat(16), 81], ["ab".repeat(16), "1e1"], ["ab".repeat(16), "-1"]] as const) {
    assert.equal((await post(alice, id, n)).status, 404, `${id} ${n}`);
  }
  for (const box of [null, 7, "", "AAA", "<script>", "AA==AAAA", "A".repeat(store.PIECE_MAX_CHARS + 4)]) {
    const res = await post(alice, "cd".repeat(16), 0, box);
    assert.ok(res.status === 400 || res.status === 413, `${String(box).slice(0, 12)}: ${res.status}`);
  }
  assert.equal(existsSync(folder("cd".repeat(16))), false);
});

test("a photo of the largest size still fits", () => {
  assert.equal(store.putPiece(newId(), 1, "A".repeat(store.PIECE_MAX_CHARS), A), "ok");
  assert.ok(store.PIECE_MAX_CHARS * 3 / 4 >= 4 * 1024 * 1024 + 28);
});

test("turned off by who sent it, or by us from the link, and by nobody else", async () => {
  const secret = "5a".repeat(32), { id } = keys.sentSiteKeys(secret), other = newId();
  for (const x of [id, other]) await post(alice, x, 0);
  await signedRequest(app, HOST, bob, "DELETE", `/api/sent-sites/${other}`);
  assert.equal((await get(other, 0)).status, 200);
  await signedRequest(app, HOST, alice, "DELETE", `/api/sent-sites/${other}`);
  assert.equal((await get(other, 0)).status, 410);
  assert.equal(existsSync(folder(other)), false);

  const off = (body: unknown, token = TOKEN) => app.request("/api/ops/sent-sites/turn-off", { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const link = `Look: https://woco.eth.limo/#/creator/sites/sent/${secret} ok?`;
  assert.notEqual((await off({ by: "test", link }, "wrong")).status, 200);
  assert.equal((await off({ link })).status, 400);
  assert.equal((await off({ by: "test", link: "https://woco.eth.limo/#/creator/sites/sent/nope" })).status, 400);
  assert.equal((await get(id, 0)).status, 200);
  assert.equal((await off({ by: "test", link })).status, 200);
  assert.equal((await get(id, 0)).status, 410);
  assert.equal((await off({ by: "test", link })).status, 404);
});

test("the room everybody who asks for help shares says when it is filling, and we can clear it", async () => {
  const clear = (body: unknown) => app.request("/api/ops/sent-sites/clear-help", { method: "POST", headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const mine = newId(), now = Date.now();
  await post(alice, mine, 0);
  for (let i = 0; i < 80; i++) {
    if (i === 79) assert.deepEqual([store.sentSitesHealth(now).ok, store.sentSitesHealth(now).help.full], [true, false]);
    const id = newId(), at = now - (i < 30 ? 3 * DAY : 0);
    assert.equal(store.putPiece(id, 0, "AAAA", store.ASKED_FOR_HELP, at), "ok");
    assert.ok(store.takeForHelp(id, at), "its message came, or it is gone in two hours");
  }
  assert.deepEqual([store.sentSitesHealth(now).ok, store.sentSitesHealth(now).help], [false, { live: 80, megabytes: 0, full: true }]);
  for (const bad of [{ olderThanDays: 1 }, { by: "test" }, { by: "test", olderThanDays: -1 }, { by: "test", olderThanDays: "all" }]) assert.equal((await clear(bad)).status, 400, JSON.stringify(bad));
  assert.equal(((await (await clear({ by: "test", olderThanDays: 2 })).json()) as { data: { deleted: number } }).data.deleted, 30);
  assert.deepEqual([store.sentSitesHealth(now).ok, store.sentSitesHealth(now).help.live], [true, 50]);
  assert.equal(((await (await clear({ by: "test", olderThanDays: 0 })).json()) as { data: { deleted: number } }).data.deleted, 50);
  assert.equal((await get(mine, 0)).status, 200, "a website sent to somebody is not ours to clear");
});

test("a blocked account's links stop", async () => {
  const id = newId(), carol = Wallet.createRandom() as unknown as Wallet;
  await post(carol, id, 0);
  assert.equal((await get(id, 0)).status, 200);
  takedowns.recordTakedown({ kind: "account", id: carol.address.toLowerCase(), reason: "other", by: "test" });
  assert.equal((await get(id, 0)).status, 410);
});

test("a link waits, and is not called over, while nobody can say whether its sender is blocked", async () => {
  const id = newId(), folderOf = join(process.cwd(), ".data", "takedowns");
  await post(alice, id, 0);
  renameSync(folderOf, `${folderOf}-aside`);
  writeFileSync(folderOf, "not a folder");
  takedowns._reloadForTest();
  const got = await get(id, 0);
  assert.deepEqual([got.status, got.code, got.data], [503, undefined, undefined]);
  renameSync(folderOf, `${folderOf}-broken`);
  renameSync(`${folderOf}-aside`, folderOf);
  takedowns._reloadForTest();
  assert.equal((await get(id, 0)).status, 200);
});

test("it runs out after thirty days, and one never finished after a day", () => {
  const now = Date.now(), whole = newId(), half = newId();
  store.putPiece(whole, 0, "AAAA", A, now);
  store.putPiece(half, 1, "AAAA", A, now);
  assert.equal(store.sweepSent(now + DAY - 1), 0);
  assert.equal(store.putPiece(half, 2, "AAAA", A, now + DAY), "finished");
  assert.equal(store.sweepSent(now + DAY), 1);
  assert.ok(store.readPiece(whole, 0, now + 30 * DAY - 1));
  // Past its time it is not read, swept yet or not.
  assert.equal(store.readPiece(whole, 0, now + 30 * DAY), null);
  assert.equal(store.sweepSent(now + 30 * DAY), 1);
  assert.deepEqual(readdirSync(join(process.cwd(), ".data", "no-backup", "sent-sites")), []);
});

test("one website, one account and everybody together each have their limit", () => {
  const big = "A".repeat(store.PIECE_MAX_CHARS), id = newId();
  let n = 1, put: string = "ok";
  while (put === "ok") put = store.putPiece(id, n++, big, A);
  assert.equal(put, "too-big");
  assert.equal(n - 2, 9); // 40 MB holds nine of the largest, sealed
  for (let i = 0; i < 19; i++) assert.equal(store.putPiece(newId(), 0, "AAAA", A), "ok");
  assert.equal(store.putPiece(newId(), 0, "AAAA", A), "too-many");
  assert.equal(store.putPiece(newId(), 0, "AAAA", B), "ok");
  assert.equal(store.putPiece(id, 80, "AAAA", A), "ok"); // one already begun can be finished
});

test("a restart finds them again, and one it cannot read is kept, never written over, and alarms", () => {
  const id = newId(), bad = newId();
  store.putPiece(id, 1, "AAAA", A);
  store.putPiece(id, 0, "BBBB", A);
  mkdirSync(folder(bad), { mode: 0o700 });
  writeFileSync(join(folder(bad), "sent.json"), "{");
  store._reloadSentForTest();
  assert.equal(store.readPiece(id, 1), '{"box":"AAAA"}');
  assert.equal(store.readPiece(bad, 0), null);
  assert.equal(store.putPiece(bad, 0, "AAAA", A), "not-saved");
  assert.equal(readFileSync(join(folder(bad), "sent.json"), "utf-8"), "{");
  const h = store.sentSitesHealth();
  assert.deepEqual([h.ok, h.unreadable, h.live], [false, 1, 1]);
  assert.ok(!JSON.stringify(h).includes(id));
});
