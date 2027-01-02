/**
 * Asking for a hand: nobody is thanked for a request that could be lost, nothing about them stays on
 * the server once it is emailed, and the website they send along is no way to host pictures here.
 * MUTATION: thank before saving, keep the file after the email, open a design before its request
 * came or without its key, drop a limit, or let an old one stay - each fails here.
 */
import { before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";

process.env.EMAIL_HASH_SECRET ??= "test-secret-help";

let store: typeof import("../src/lib/sent-site/store.js");
let box: typeof import("../src/lib/help/outbox.js");
let routes: typeof import("../src/routes/help.js");
let sentRoutes: typeof import("../src/routes/sent-sites.js");
let keys: typeof import("@woco/shared/site/sent-site-keys");

const DAY = 24 * 60 * 60_000;
const originalCwd = process.cwd();
type Mail = Parameters<Parameters<typeof box._setHelpSenderForTest>[0] & object>[0];
let mails: Mail[] = [];
let mailFails = false;
let app: Hono;
let made = 0;
const newSecret = () => (++made).toString(16).padStart(64, "0");
const waiting = () => { try { return readdirSync(join(process.cwd(), ".data", "no-backup", "help-requests")); } catch { return []; } };
const settle = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); };

/** At exit, not in an after(): that runs early when a test outside this file fails first. */
const folders: string[] = [];
const newFolder = (name: string) => { const dir = mkdtempSync(join(tmpdir(), name)); folders.push(dir); return dir; };
process.on("exit", () => {
  process.chdir(originalCwd);
  for (const dir of folders) rmSync(dir, { recursive: true, force: true });
});

before(async () => {
  process.chdir(newFolder("woco-help-"));
  mkdirSync(".data");
  store = await import("../src/lib/sent-site/store.js");
  box = await import("../src/lib/help/outbox.js");
  routes = await import("../src/routes/help.js");
  sentRoutes = await import("../src/routes/sent-sites.js");
  keys = await import("@woco/shared/site/sent-site-keys");
});

beforeEach(() => {
  mails = [];
  mailFails = false;
  box._setHelpSenderForTest(async (m) => { if (mailFails) throw new Error("mail is down for sam@example.test"); mails.push(m); });
  app = new Hono().route("/api/help", routes.helpRoutes()).route("/api/sent-sites", sentRoutes.sentSiteRoutes({ refusal: async () => null }));
});

const post = (path: string, body: unknown, ip = "203.0.113.7") =>
  app.request(path, { method: "POST", headers: { "Content-Type": "application/json", "cf-connecting-ip": ip }, body: JSON.stringify(body) });
const ask = (body: unknown, ip?: string) => post("/api/help", body, ip);
const bring = async (secret: string, ip?: string) => {
  const { id } = keys.sentSiteKeys(secret);
  for (const n of [1, 0]) assert.equal((await post(`/api/help/website/${id}/${n}`, { box: "AAAA" }, ip)).status, 200);
  return id;
};
const open = (id: string, key = "") => app.request(`/api/sent-sites/${id}/0${key ? `?key=${key}` : ""}`);
const good = { name: "Sam", phone: "07700 900123", email: "sam@example.test", when: "after 3", words: "<b>My logo</b>\nis wrong" };

test("no account: emailed to us with everything needed to answer, and nothing left on the server", async () => {
  const res = await ask(good);
  assert.deepEqual([res.status, await res.json()], [200, { ok: true, data: { website: false } }]);
  await settle();
  const m = mails[0]!;
  assert.deepEqual([mails.length, m.to, m.replyTo], [1, ["support@woco-net.com"], ["sam@example.test"]]);
  for (const said of ["Sam", "07700 900123", "sam@example.test", "after 3", "is wrong"]) assert.ok(m.text!.includes(said), said);
  assert.ok(!m.html!.includes("<b>") && m.html!.includes("&lt;b&gt;My logo"));
  assert.ok(!/Sam|0123|sam@/.test(m.subject));
  assert.match(m.text!, /have not sent a website along/);
  assert.match(m.text!, /\n> <b>My logo<\/b>\n> is wrong/, "each line of theirs is marked, so none passes for ours");
  assert.deepEqual(waiting(), []);
});

test("the email counts down the day the form promises, on a UK clock", () => {
  const at = Date.parse("2026-07-01T13:30:00Z");
  const m = box.buildHelpEmail({ v: 1, id: "x", createdAt: at, request: { phone: "07700 900123" } });
  assert.match(m.subject, /Thu.*2 Jul.*14:30/);
  assert.equal(m.replyTo, undefined);
});

test("mail is down: saved, owner-only, thanked, red after half an hour, and sent later", async () => {
  mailFails = true;
  assert.equal((await ask(good, "198.51.100.99")).status, 200);
  await settle();
  const [name] = waiting();
  const file = join(process.cwd(), ".data", "no-backup", "help-requests", name!);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.doesNotMatch(readFileSync(file, "utf-8"), /198\.51\.100/);
  assert.equal(box.helpRequestsHealth().ok, true);
  assert.deepEqual([box.helpRequestsHealth(Date.now() + 31 * 60_000).ok, box.helpRequestsHealth(Date.now() + 31 * 60_000).unsent], [false, 1]);
  box._reloadHelpForTest();
  mailFails = false;
  await box.retryHelpRequests();
  assert.equal(mails.length, 1);
  assert.ok(mails[0]!.text!.includes("07700 900123"));
  assert.deepEqual(waiting(), []);
});

test("one that can never be sent holds nobody else up", async () => {
  box._setHelpSenderForTest(async (m) => { if (m.text!.includes("poison")) throw new Error("refused"); mails.push(m); });
  for (let i = 0; i < 61; i++) assert.ok(box.addHelpRequest({ phone: "07700 900123", words: "poison" }, null, Date.now() - 1000));
  assert.ok(box.addHelpRequest({ phone: "07700 900124" }, null));
  await box.retryHelpRequests();
  await box.retryHelpRequests();
  assert.equal(mails.length, 1);
  assert.equal(waiting().length, 61);
  box._setHelpSenderForTest(async () => {});
  await box.retryHelpRequests();
  await box.retryHelpRequests();
  box._setHelpSenderForTest(async () => {});
  await box.retryHelpRequests();
  assert.equal(waiting().length, 0);
});

test("one that could not be saved is not thanked, and is told where to write", async () => {
  app = new Hono().route("/api/help", routes.helpRoutes({ save: () => null }));
  const res = await ask(good);
  assert.equal(res.status, 503);
  assert.match(((await res.json()) as { error: string }).error, /could not be saved.*support@woco-net\.com/);
  assert.equal(mails.length, 0);
});

test("a mistyped one is sent back and costs nothing; one visitor is limited, another is not", async () => {
  for (let i = 0; i < 12; i++) assert.equal((await ask({ ...good, phone: "12" })).status, 400);
  assert.equal((await ask({ ...good, email: "sam@1.2.3.4" })).status, 400);
  for (let i = 0; i < 5; i++) assert.equal((await ask(good)).status, 200);
  const res = await ask(good);
  assert.equal(res.status, 429);
  assert.match(((await res.json()) as { error: string }).error, /support@woco-net\.com/);
  assert.equal((await ask(good, "203.0.113.8")).status, 200);
});

test("a flood does not bury the inbox: the rest waits", async () => {
  for (let i = 0; i < 70; i++) assert.equal((await ask(good, `198.51.100.${i}`)).status, 200);
  await settle();
  assert.equal(mails.length, 60);
  assert.equal(waiting().length, 10);
  box._setHelpSenderForTest(async (m) => { mails.push(m); });
  await box.retryHelpRequests();
  assert.deepEqual([mails.length, waiting().length], [70, 0]);
});

test("their website: nobody opens it before the request comes, and then only with the key in our inbox", async () => {
  const secret = newSecret();
  const id = await bring(secret);
  assert.equal((await open(id)).status, 410);
  assert.deepEqual(await (await ask({ ...good, design: secret })).json(), { ok: true, data: { website: true } });
  await settle();
  const link = new RegExp(`#/creator/sites/sent/${secret}-([0-9a-f]{32})`).exec(mails[0]!.text!);
  assert.ok(link, mails[0]!.text!);
  assert.equal((await open(id)).status, 410);
  assert.equal((await open(id, "0".repeat(32))).status, 410);
  assert.equal((await open(id, link[1]!.slice(0, 31))).status, 410);
  const got = await open(id, link[1]!);
  assert.deepEqual([got.status, await got.json()], [200, { ok: true, data: { box: "AAAA" } }]);
  // Asked again after an answer that never arrived: the link we already have goes on working.
  await ask({ ...good, design: secret });
  await settle();
  assert.ok(mails[1]!.text!.includes(link[0]));
  store._reloadSentForTest();
  assert.equal((await open(id, link[1]!)).status, 200);
  assert.equal((await post(`/api/help/website/${id}/2`, { box: "AAAA" })).status, 409);
});

test("a website that did not get here is said, and somebody else's is not taken for it", async () => {
  const unfinished = newSecret(), senders = newSecret();
  const { id } = keys.sentSiteKeys(unfinished);
  await post(`/api/help/website/${id}/1`, { box: "AAAA" });
  const theirs = keys.sentSiteKeys(senders).id;
  assert.equal(store.putPiece(theirs, 0, "AAAA", "0xaa"), "ok");
  for (const extra of [{ design: unfinished }, { design: senders }, { design: newSecret() }, { designMissed: true }]) {
    assert.deepEqual(await (await ask({ ...good, ...extra }, `198.51.100.${++made}`)).json(), { ok: true, data: { website: false } });
  }
  await settle();
  assert.equal(mails.length, 4);
  for (const m of mails) assert.match(m.text!, /did not come along/);
  assert.equal(store.sentInfo(theirs)!.owner, "0xaa");
  assert.equal((await post(`/api/help/website/${theirs}/1`, { box: "AAAA" })).status, 403);
});

test("one whose request never came goes after two hours, one that was asked about after thirty days", async () => {
  const left = await bring(newSecret()), asked = newSecret();
  const id = await bring(asked);
  const key = store.takeForHelp(id)!;
  const now = Date.now();
  assert.ok(store.isStarted(left));
  // Starting another is enough to clear it away.
  store.putPiece("e".repeat(32), 1, "AAAA", "0xcc", now + store.HELP_UNASKED_MS + 1000);
  assert.ok(!store.isStarted(left));
  assert.equal(store.takeForHelp(left), null);
  assert.ok(store.sentInfo(id, now + 30 * DAY - 1000, key));
  assert.equal(store.sentInfo(id, now + 30 * DAY + 1000, key), null);
  assert.equal(store.takeForHelp(id, now + 31 * DAY), null);
});

test("one visitor starts three websites a day, and one network six", async () => {
  const start = (ip: string) => post(`/api/help/website/${keys.sentSiteKeys(newSecret()).id}/1`, { box: "AAAA" }, ip).then((r) => r.status);
  for (const want of [200, 200, 200, 429]) assert.equal(await start("203.0.113.20"), want);
  const at = (i: number) => `2001:db8:5:${i.toString(16)}::1`;
  const got: number[] = [];
  for (let i = 1; i <= 7; i++) got.push(await start(at(i)));
  assert.deepEqual(got, [200, 200, 200, 200, 200, 200, 429]);
  // What they already started still goes through.
  const { id } = keys.sentSiteKeys(newSecret());
  assert.equal((await post(`/api/help/website/${id}/1`, { box: "AAAA" }, "203.0.113.21")).status, 200);
  for (let i = 0; i < 2; i++) await start("203.0.113.21");
  assert.equal(await start("203.0.113.21"), 429);
  assert.equal((await post(`/api/help/website/${id}/0`, { box: "AAAA" }, "203.0.113.21")).status, 200);
});

test("pieces are limited too, all of them together leave room for the senders, and bad pieces are refused", async () => {
  const { id } = keys.sentSiteKeys(newSecret());
  assert.equal((await post(`/api/help/website/${id}/81`, { box: "AAAA" })).status, 404);
  assert.equal((await post(`/api/help/website/nope/1`, { box: "AAAA" })).status, 404);
  for (const bad of ["", "AAA", "!!!!", 7, null]) assert.equal((await post(`/api/help/website/${id}/1`, { box: bad })).status, 400);
  let last = 200;
  for (let i = 0; i < 200 && last !== 429; i++) last = (await post(`/api/help/website/${id}/${(i % 80) + 1}`, { box: "AAAA" })).status;
  assert.equal(last, 429);
  const many = "A".repeat(4 * 1024 * 1024);
  let put = "ok", sent = 0;
  for (let s = 0; s < 40 && put !== "too-many"; s++) for (let n = 1; n <= 9 && put !== "too-many"; n++) {
    const site = (0xabc000 + s).toString(16).padStart(32, "0");
    put = store.putPiece(site, n, many, store.ASKED_FOR_HELP);
    if (put !== "ok") break;
    sent++;
    // Counted already. Kept at its size but empty on disk, or this one test takes 670 MB.
    const file = join(process.cwd(), ".data", "no-backup", "sent-sites", site, `${n}.json`), { size } = statSync(file);
    truncateSync(file);
    truncateSync(file, size);
  }
  assert.equal(put, "too-many");
  assert.ok(sent * 3 <= 500, `${sent * 3} MB`);
  assert.equal(store.putPiece("f".repeat(32), 1, many, "0xbb"), "ok");
});

test("one that cannot be read is left alone and red; a folder that cannot be written to thanks nobody", async () => {
  const dir = join(process.cwd(), ".data", "no-backup", "help-requests"), bad = join(dir, `${"a".repeat(24)}.json`);
  writeFileSync(bad, "{");
  box._reloadHelpForTest();
  assert.deepEqual([box.helpRequestsHealth().ok, box.helpRequestsHealth().unreadable], [false, 1]);
  await box.retryHelpRequests();
  assert.equal(readFileSync(bad, "utf-8"), "{");
  const elsewhere = newFolder("woco-help-nowrite-"), back = process.cwd();
  writeFileSync(join(elsewhere, ".data"), "");
  process.chdir(elsewhere);
  try {
    const broken = (await import(`../src/lib/help/outbox.js?nowrite`)) as typeof box;
    assert.equal(broken.addHelpRequest({ phone: "07700 900123" }, null), null);
  } finally {
    process.chdir(back);
  }
});
