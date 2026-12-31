/**
 * Reports and complaints: what is taken, what is refused, and that none is lost without an alarm.
 */

import { test, describe, before, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";

process.env.EMAIL_HASH_SECRET ??= "test-secret-content-reports";

let store: typeof import("../src/lib/report/store.js");
let notify: typeof import("../src/lib/report/notify.js");
let routes: typeof import("../src/routes/reports.js");
let ops: typeof import("../src/routes/ops.js");

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
const ADDR = "0xAbCdEf0123456789aBcDeF0123456789abcdef01";
const EVENT = "3f2b1c9e-1111-4222-8333-444455556666";
const originalCwd = process.cwd();
const originalToken = process.env.OPS_TOKEN;

type Mail = Parameters<Parameters<typeof notify._setReportSenderForTest>[0] & object>[0];
let mails: Mail[] = [];
let mailFails = false;

const dir = () => join(process.cwd(), ".data", "content-reports");
const files = () => { try { return readdirSync(dir()); } catch { return []; } };

before(async () => {
  process.chdir(mkdtempSync(join(tmpdir(), "woco-content-reports-")));
  store = await import("../src/lib/report/store.js");
  notify = await import("../src/lib/report/notify.js");
  routes = await import("../src/routes/reports.js");
  ops = await import("../src/routes/ops.js");
});

after(() => {
  process.chdir(originalCwd);
  if (originalToken === undefined) delete process.env.OPS_TOKEN;
  else process.env.OPS_TOKEN = originalToken;
});

beforeEach(() => {
  // The store fixed its directory when it loaded, so each test starts by closing what is open.
  for (const r of store.listReports("open")) store.closeReport(r.id, "test", "duplicate");
  mails = [];
  mailFails = false;
  notify._setReportSenderForTest(async (m) => {
    if (mailFails) throw new Error("mail is down");
    mails.push(m);
  });
});

const app = () => new Hono().route("/api/reports", routes.reportsRoutes());
const send = (a: Hono, body: unknown, ip = "203.0.113.7") =>
  a.request("/api/reports", {
    method: "POST",
    headers: { "Content-Type": "application/json", "cf-connecting-ip": ip },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
const good = { target: { kind: "event", id: EVENT }, reason: "scam", details: "Sold out, but the venue has never heard of it." };

describe("taking a report", () => {
  test("no account, no name, no email: saved, answered with a reference, and emailed to us", async () => {
    const res = await send(app(), good);
    assert.equal(res.status, 200);
    const { data } = (await res.json()) as { data: { reference: string; dueHours: number } };
    assert.match(data.reference, /^[2-9A-HJ-NP-Z]{10}$/);
    assert.equal(data.dueHours, 24);
    const saved = store.getReport(data.reference)!;
    assert.equal(saved.state, "open");
    assert.equal(saved.details, good.details);
    assert.equal(saved.email, undefined);
    await new Promise((r) => setImmediate(r));
    assert.equal(mails.length, 1);
    assert.ok(store.getReport(data.reference)!.sentAt);
  });

  test("the file is owner-only and says nothing about the visitor's address", async () => {
    await send(app(), good, "198.51.100.99");
    const name = files().at(-1)!;
    assert.equal(statSync(join(dir(), name)).mode & 0o777, 0o600);
    for (const f of files()) assert.doesNotMatch(readFileSync(join(dir(), f), "utf-8"), /198\.51\.100\.99/);
  });

  test("a report that did not reach the disk is never thanked", async () => {
    // A file where the directory goes: every write fails.
    const elsewhere = mkdtempSync(join(tmpdir(), "woco-content-reports-full-"));
    mkdirSync(join(elsewhere, ".data"));
    writeFileSync(join(elsewhere, ".data", "content-reports"), "");
    const back = process.cwd();
    process.chdir(elsewhere);
    try {
      // A copy of its own, bound to the broken folder.
      const broken = (await import(`../src/lib/report/store.js?broken`)) as typeof store;
      assert.equal(broken.addReport({ target: { kind: "other" }, reason: "woco", details: "x" }), null);
      assert.equal(broken.contentReportsHealth().ok, false);
    } finally {
      process.chdir(back);
    }
  });

  test("a folder that lists fine but cannot be written to is no thank you either", async () => {
    const elsewhere = mkdtempSync(join(tmpdir(), "woco-content-reports-nowrite-"));
    writeFileSync(join(elsewhere, ".data"), "");
    const back = process.cwd();
    process.chdir(elsewhere);
    try {
      const broken = (await import(`../src/lib/report/store.js?nowrite`)) as typeof store;
      assert.equal(broken.contentReportsHealth().ok, true);
      assert.equal(broken.addReport({ target: { kind: "other" }, reason: "woco", details: "x" }), null);
    } finally {
      process.chdir(back);
    }
  });

  test("the reporter is told when it could not be saved, and where to write", async () => {
    const a = new Hono().route("/api/reports", routes.reportsRoutes({ save: () => null }));
    const res = await send(a, good);
    assert.equal(res.status, 503);
    assert.match(((await res.json()) as { error: string }).error, /could not be saved.*support@woco-net\.com/);
    assert.equal(mails.length, 0);
  });

  test("bad input is refused in words, and does not use up the visitor's allowance", async () => {
    const a = app();
    for (let i = 0; i < 15; i++) assert.equal((await send(a, { ...good, reason: "nope" })).status, 400);
    assert.equal((await send(a, "{not json")).status, 400);
    assert.equal((await send(a, { ...good, email: "a@b.example, c@d.example" })).status, 400);
    assert.equal((await send(a, { ...good, email: "x@1.2.3.4" })).status, 400);
    assert.equal((await send(a, good)).status, 200);
  });

  test("one visitor is limited, another is not, and the refusal says where to write", async () => {
    const a = app();
    for (let i = 0; i < 10; i++) assert.equal((await send(a, good)).status, 200);
    const res = await send(a, good);
    assert.equal(res.status, 429);
    assert.match(((await res.json()) as { error: string }).error, /support@woco-net\.com/);
    assert.equal((await send(a, good, "203.0.113.8")).status, 200);
  });

  test("a flood from many visitors stops nobody else reporting, and does not bury the inbox", async () => {
    const a = app();
    const count = files().length;
    const small = { target: { kind: "other" }, reason: "other", details: "x" };
    for (let i = 0; i < 305; i++) assert.equal((await send(a, small, `10.0.${i >> 8}.${i & 255}`)).status, 200);
    assert.equal((await send(a, good)).status, 200);
    assert.equal(files().length, count + 306);
    await new Promise((r) => setImmediate(r));
    assert.equal(mails.length, 60);
    // Over the hourly bound, so it waits - but at the head of the queue, not behind 245 small complaints.
    assert.equal(store.unsentReports()[0]!.reason, "scam");
    assert.equal(store.contentReportsHealth(Date.now() + 31 * 60_000).ok, false);
    await notify.retryUnsentReports();
    assert.equal(mails.length, 60);
  });

  test("changing address inside one IPv6 network runs out, and the network next door is not affected", async () => {
    const a = app();
    let taken = 0;
    for (let i = 0; i < 130; i++) if ((await send(a, good, `2001:db8:7:${i.toString(16)}::1`)).status === 200) taken++;
    assert.equal(taken, 120);
    assert.equal((await send(a, good, "2001:db8:8:1::1")).status, 200);
  });

  test("the inbox bound counts the emails still on their way", async () => {
    let started = 0;
    const release: (() => void)[] = [];
    notify._setReportSenderForTest(() => { started++; return new Promise((r) => release.push(r)); });
    const all = Array.from({ length: 70 }, () => notify.notifyReport(store.addReport(good as never)!));
    assert.equal(started, 60);
    for (const r of release) r();
    assert.equal((await Promise.all(all)).filter(Boolean).length, 60);
  });

  test("the store alarms at half full, while it still takes reports, and stops at its limit", () => {
    const now = Date.now();
    const half = store.MAX_OPEN / 2;
    for (let i = store.listReports("open").length; i < half - 1; i++) assert.ok(store.addReport(good as never, now));
    assert.deepEqual([store.contentReportsHealth(now).ok, store.contentReportsHealth(now).filling], [true, false]);
    assert.ok(store.addReport(good as never, now));
    assert.deepEqual([store.contentReportsHealth(now).ok, store.contentReportsHealth(now).filling], [false, true]);
    for (let i = half; i < store.MAX_OPEN; i++) assert.ok(store.addReport(good as never, now));
    assert.equal(store.addReport(good as never, now), null);
  });

  test("an oversized body is refused before it is read", async () => {
    assert.equal((await send(app(), JSON.stringify({ ...good, details: "x".repeat(60_000) }))).status, 413);
  });

  test("the longest report the form allows fits, whatever it is written in", async () => {
    const res = await send(app(), { ...good, details: "\u{1F6A8}".repeat(2_000) });
    assert.equal(res.status, 200);
  });
});

describe("the email to us", () => {
  const base = { v: 1 as const, id: "ABCDEFGH23", createdAt: "2026-12-29T10:00:00.000Z", state: "open" as const };

  test("what a stranger typed is escaped, stays out of the subject, and can be answered", () => {
    const m = notify.buildReportEmail({
      ...base, target: { kind: "profile", id: ADDR.toLowerCase() }, reason: "violence",
      details: `<img src=x onerror=alert(1)> "quoted"`, link: "https://evil.example/<b>", email: "a@b.example",
    });
    assert.doesNotMatch(m.html!, /<img|<b>|<a /);
    assert.match(m.html!, /&lt;img src=x/);
    assert.doesNotMatch(m.subject, /img|evil/);
    assert.deepEqual(m.replyTo, ["a@b.example"]);
    assert.deepEqual(m.to, ["support@woco-net.com"]);
    assert.match(m.text!, new RegExp(`#/profile/${ADDR.toLowerCase()}`));
  });

  test("a private image report says 48 hours; one missing a declaration says so too", () => {
    const full = { ...base, target: { kind: "site" as const, id: "s2-abcdefgh-tag" }, reason: "intimate" as const, details: "", reporter: "subject" as const, declared: true as const, email: "a@b.example" };
    assert.match(notify.buildReportEmail(full).text!, /By law this must be down within 48 hours/);
    const { declared: _d, ...partial } = full;
    assert.match(notify.buildReportEmail(partial).text!, /missing something the law asks for/);
  });

  test("a child abuse report tells the reader not to keep a copy and who to tell", () => {
    const text = notify.buildReportEmail({ ...base, target: { kind: "event", id: EVENT }, reason: "child-abuse", details: "" }).text!;
    assert.match(text, /Do not save, copy or forward/);
    assert.match(text, /National Crime Agency/);
  });

  test("a failed email leaves the report saved, alarms after half an hour, and goes out on the retry", async () => {
    mailFails = true;
    const res = await send(app(), good);
    assert.equal(res.status, 200);
    const { data } = (await res.json()) as { data: { reference: string } };
    await new Promise((r) => setImmediate(r));
    const now = Date.now();
    assert.equal(store.contentReportsHealth(now).ok, true);
    const late = store.contentReportsHealth(now + 31 * 60_000);
    assert.deepEqual([late.ok, late.unsent], [false, 1]);
    mailFails = false;
    await notify.retryUnsentReports();
    assert.equal(mails.length, 1);
    assert.ok(store.getReport(data.reference)!.sentAt);
    await notify.retryUnsentReports();
    assert.equal(mails.length, 1);
  });
});

describe("nothing waits unseen", () => {
  test("an urgent report alarms after a day, an ordinary one after a week, and closing clears it", () => {
    const now = Date.now();
    const urgent = store.addReport({ target: { kind: "event", id: EVENT }, reason: "intimate", details: "" }, now)!;
    const slow = store.addReport({ target: { kind: "other" }, reason: "woco", details: "slow answers" }, now)!;
    store.markSent(urgent.id, now);
    store.markSent(slow.id, now);
    assert.equal(store.contentReportsHealth(now + DAY - 1).overdue, 0);
    assert.equal(store.contentReportsHealth(now + DAY).overdue, 1);
    assert.equal(store.contentReportsHealth(now + DAY).ok, false);
    assert.equal(store.contentReportsHealth(now + 7 * DAY).overdue, 2);
    assert.equal(store.closeReport(urgent.id, "me", "removed", "taken down").ok, true);
    assert.equal(store.contentReportsHealth(now + 2 * DAY).ok, true);
    assert.deepEqual(store.closeReport(urgent.id, "me", "removed"), { ok: false, why: "closed" });
  });

  test("open reports come back after a restart", () => {
    const r = store.addReport({ target: { kind: "profile", id: ADDR.toLowerCase() }, reason: "personal", details: "my address", email: "a@b.example" })!;
    store._reloadForTest();
    assert.deepEqual(store.getReport(r.id), r);
  });

  test("a closed report goes a year after it was closed, an open one never", () => {
    const now = Date.now();
    const closed = store.addReport(good as never, now - 800 * DAY)!;
    const open = store.addReport(good as never, now - 800 * DAY)!;
    store.closeReport(closed.id, "me", "nothing-found", "", now - store.CLOSED_RETENTION_MS + 1_000);
    store.sweepClosedReports(now);
    assert.ok(store.getReport(closed.id));
    store.sweepClosedReports(now + 1_000);
    assert.equal(store.getReport(closed.id), null);
    assert.ok(!files().includes(`${closed.id}.json`));
    assert.ok(store.getReport(open.id));
  });

  test("a damaged file is left as it is, alarms, and does not stop new reports", () => {
    const path = join(dir(), "DAMAGED234.json");
    writeFileSync(path, "{\"v\":1,");
    store._reloadForTest();
    assert.deepEqual([store.contentReportsHealth().ok, store.contentReportsHealth().unreadable], [false, 1]);
    assert.ok(store.addReport(good as never));
    store.sweepClosedReports(Date.now() + 900 * DAY);
    assert.equal(readFileSync(path, "utf-8"), "{\"v\":1,");
  });

  test("the public health answer counts and never describes", () => {
    store.addReport({ target: { kind: "profile", id: ADDR.toLowerCase() }, reason: "personal", details: "my address", email: "a@b.example" });
    assert.deepEqual(Object.keys(store.contentReportsHealth()).sort(), ["filling", "ok", "overdue", "unreadable", "unsent"]);
  });
});

describe("the operator's side", () => {
  const TOKEN = "test-operator-token-0123456789";
  const call = (path: string, init: RequestInit = {}, token = TOKEN) =>
    new Hono().route("/api/ops", ops.ops).request(`/api/ops${path}`, { ...init, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" } });

  beforeEach(() => { ops._resetOpsLockoutForTest(); process.env.OPS_TOKEN = TOKEN; });

  test("needs the operator token", async () => {
    assert.equal((await call("/content-reports", {}, "wrong")).status, 404);
  });

  test("lists open reports, and closing one needs a name and a known outcome", async () => {
    const r = store.addReport(good as never)!;
    const list = (await (await call("/content-reports?state=open")).json()) as { data: { reports: { id: string }[] } };
    assert.deepEqual(list.data.reports.map((x) => x.id), [r.id]);
    const close = (body: unknown) => call(`/content-reports/${r.id}/close`, { method: "POST", body: JSON.stringify(body) });
    assert.equal((await close({ outcome: "removed" })).status, 400);
    assert.equal((await close({ by: "me", outcome: "whatever" })).status, 400);
    assert.equal(store.getReport(r.id)!.state, "open");
    assert.equal((await close({ by: "me", outcome: "removed", note: "scam" })).status, 200);
    const done = store.getReport(r.id)!;
    assert.deepEqual([done.state, done.outcome, done.closedBy, done.note], ["closed", "removed", "me", "scam"]);
    assert.equal((await close({ by: "me", outcome: "removed" })).status, 409);
    assert.equal((await call("/content-reports/NOSUCHREF2/close", { method: "POST", body: JSON.stringify({ by: "me", outcome: "removed" }) })).status, 404);
  });
});
