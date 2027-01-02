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
let queue: typeof import("../src/lib/report/queue.js");
let nca: typeof import("../src/lib/report/nca-record.js");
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
  queue = await import("../src/lib/report/queue.js");
  nca = await import("../src/lib/report/nca-record.js");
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
    const asked: string[] = [];
    const may = (answer: boolean) => (r: { id: string }) => { asked.push(r.id); return answer; };
    store.sweepClosedReports(may(true), now);
    assert.ok(store.getReport(closed.id));
    assert.deepEqual(asked, [], "nothing is asked before its time");
    assert.equal(store.sweepClosedReports(may(false), now + 1_000), 0);
    assert.ok(store.getReport(closed.id), "kept while it may not go");
    assert.ok(files().includes(`${closed.id}.json`));
    assert.equal(store.sweepClosedReports(may(true), now + 1_000), 1);
    assert.deepEqual(asked, [closed.id, closed.id]);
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
    store.sweepClosedReports(() => true, Date.now() + 900 * DAY);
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

  const close = async (id: string, body: Record<string, unknown>) => (await call(`/content-reports/${id}/close`, { method: "POST", body: JSON.stringify({ by: "me", outcome: "removed", ...body }) })).status;
  const post = async (path: string, body: unknown) => (await call(`/content-reports/${path}`, { method: "POST", body: JSON.stringify(body) })).status;

  test("a closed report can be opened again, and says what was decided before", async () => {
    const r = store.addReport(good as never)!;
    assert.equal(await post(`${r.id}/reopen`, { by: "me", note: "x" }), 409, "it is open");
    await close(r.id, { outcome: "nothing-found", note: "looked fine" });
    assert.equal(await post(`${r.id}/reopen`, { by: "me" }), 400, "why is asked for");
    assert.equal(await post(`${r.id}/reopen`, { by: "you", note: "it was not" }), 200);
    const open = store.getReport(r.id)!;
    assert.deepEqual([open.state, open.outcome, open.note, open.closedAt], ["open", undefined, undefined, undefined]);
    assert.deepEqual([open.past?.length, open.past?.[0].outcome, open.past?.[0].note, open.past?.[0].closedBy, open.past?.[0].reopenedBy, open.past?.[0].why], [1, "nothing-found", "looked fine", "me", "you", "it was not"]);
    store._reloadForTest();
    assert.equal(store.getReport(r.id)?.past?.length, 1, "after a restart too");
    await close(r.id, {});
    assert.equal(await post(`${r.id}/reopen`, { by: "me", note: "again" }), 200);
    assert.equal(store.getReport(r.id)?.past?.length, 2);
    assert.equal(await post("NOSUCHREF2/reopen", { by: "me", note: "x" }), 404);
  });

  test("handled as another kind: ours decides the time, the reporter's stays", async () => {
    const at = Date.now(), r = store.addReport({ ...good, reason: "other" } as never, at)!;
    assert.equal(store.dueAt(store.getReport(r.id)!), at + 7 * DAY);
    for (const kind of [undefined, "nonsense"]) assert.equal(await post(`${r.id}/handle-as`, { by: "me", kind }), 400);
    assert.equal(await post(`${r.id}/handle-as`, { kind: "child-abuse" }), 400);
    assert.equal(await post(`${r.id}/handle-as`, { by: "me", kind: "child-abuse" }), 200);
    const now = store.getReport(r.id)!;
    assert.deepEqual([now.reason, now.handledAs, now.regraded?.map((s) => [s.from, s.to, s.by]), store.dueAt(now)], ["other", "child-abuse", [["other", "child-abuse", "me"]], at + DAY]);
    assert.equal(await post(`${r.id}/handle-as`, { by: "me", kind: "intimate-complaint", note: "it is about our answer" }), 200);
    assert.equal(store.dueAt(store.getReport(r.id)!), at + DAY, "how we handled a private image is answered in a day");
    await close(r.id, { ncaNone: "never was" });
    assert.equal(await post(`${r.id}/handle-as`, { by: "me", kind: "scam" }), 409);
    assert.equal(await post("NOSUCHREF2/handle-as", { by: "me", kind: "scam" }), 404);
  });

  test("one about a child closes only with the agency's number, or why nothing was sent, and that is kept on its own", async () => {
    const r = store.addReport({ ...good, reason: "other" } as never)!;
    store.handleReportAs(r.id, "me", "child-abuse");
    const soon = new Date(Date.now() + 2 * DAY).toISOString().slice(0, 10);
    for (const bad of [{}, { note: "done" }, { ncaNumber: "N-1" }, { ncaNumber: "N-1", ncaDate: "yesterday" }, { ncaNumber: "N-1", ncaDate: soon }, { ncaDate: "2026-12-01" }, { ncaNumber: "N-1", ncaDate: "2026-12-01", ncaNone: "both" }]) {
      assert.equal(await close(r.id, bad), 400, JSON.stringify(bad));
    }
    assert.deepEqual([store.getReport(r.id)!.state, nca.ncaRecord(r.id)], ["open", null]);
    const real = Date.now;
    try {
      // Half past midnight on 2 July here is still 1 July in UTC.
      Date.now = () => Date.parse("2026-07-01T23:30:00Z");
      assert.equal(await close(r.id, { ncaNumber: "N-1", ncaDate: "2026-07-03" }), 400);
      const late = store.addReport({ ...good, reason: "child-abuse" } as never)!;
      assert.equal(await close(late.id, { ncaNumber: "N-1", ncaDate: "2026-07-02" }), 200);
    } finally {
      Date.now = real;
    }
    assert.equal(await close(r.id, { ncaNumber: "N-1", ncaDate: "2026-12-01" }), 200);
    const kept = nca.ncaRecord(r.id)!;
    assert.deepEqual(kept.entries.map((e) => [(e as { number: string }).number, e.by]), [["N-1", "me"]]);
    assert.deepEqual(kept.target, good.target);
    assert.ok(!JSON.stringify(kept).includes(good.details), "nothing the reporter wrote");
    assert.equal(statSync(join(process.cwd(), ".data", "nca-reports", `${r.id}.json`)).mode & 0o777, 0o600);
    store.reopenReport(r.id, "me", "more to send");
    await close(r.id, { ncaNumber: "N-1", ncaDate: "2026-12-01" });
    assert.equal(nca.ncaRecord(r.id)!.entries.length, 1, "said twice, kept once");
    store.reopenReport(r.id, "me", "again");
    await close(r.id, { ncaNone: "a mistake: it was a cartoon" });
    assert.equal(nca.ncaRecord(r.id)!.entries.length, 2);
  });

  test("said not to be about a child after all: why is asked for, kept, and the agency's question still has to be answered", async () => {
    for (const [reason, first] of [["child-abuse", null], ["scam", "child-abuse"]] as const) {
      const r = store.addReport({ ...good, reason } as never)!;
      if (first) assert.equal(await post(`${r.id}/handle-as`, { by: "me", kind: first }), 200, "worse needs no reason");
      assert.equal(await post(`${r.id}/handle-as`, { by: "me", kind: "copyright" }), 400);
      assert.equal(await post(`${r.id}/handle-as`, { by: "me", kind: "intimate" }), 400);
      assert.notEqual(store.getReport(r.id)!.handledAs, "copyright");
      assert.equal(await post(`${r.id}/handle-as`, { by: "me", kind: "copyright", note: "a poster of a cartoon" }), 200);
      assert.equal(await post(`${r.id}/handle-as`, { by: "me", kind: "copyright" }), 200, "nothing to change");
      const last = store.getReport(r.id)!.regraded!;
      assert.deepEqual([last.length, last.at(-1)!.from, last.at(-1)!.why], [first ? 2 : 1, "child-abuse", "a poster of a cartoon"]);
      assert.equal(await close(r.id, { note: "done" }), 400);
      assert.equal(await close(r.id, { ncaNone: "a poster of a cartoon" }), 200);
    }
    const image = store.addReport({ ...good, reason: "intimate", reporter: "other" } as never)!;
    assert.equal(await post(`${image.id}/handle-as`, { by: "me", kind: "scam" }), 400);
    assert.equal(await post(`${image.id}/handle-as`, { by: "me", kind: "scam", note: "stock photo" }), 200);
    assert.equal(await close(image.id, {}), 400, "and still a sentence to close it");
    assert.equal(await close(image.id, { note: "stock photo" }), 200);
  });

  test("the agency's record outlives the report by years, and a damaged one is left alone", async () => {
    const r = store.addReport({ ...good, reason: "child-abuse" } as never)!;
    const file = join(process.cwd(), ".data", "nca-reports", `${r.id}.json`);
    await close(r.id, { ncaNumber: "N-2", ncaDate: "2026-12-01" });
    nca.sweepNcaRecords(Date.now() + 5 * 365 * DAY);
    assert.ok(nca.ncaRecord(r.id), "five years on");
    writeFileSync(file, "{ torn");
    assert.equal(nca.ncaRecordsHealth().ok, false);
    store.reopenReport(r.id, "me", "again");
    assert.equal(await close(r.id, { ncaNone: "x" }), 503, "not saved, so it stays open");
    assert.deepEqual([store.getReport(r.id)!.state, readFileSync(file, "utf8")], ["open", "{ torn"]);
    nca.sweepNcaRecords(Date.now() + 9 * 365 * DAY);
    assert.equal(readFileSync(file, "utf8"), "{ torn", "nor swept away unread");
    writeFileSync(file, JSON.stringify({ v: 1, reportId: r.id, target: good.target, entries: [{ none: "x", at: new Date().toISOString(), by: "me" }] }));
    assert.equal(nca.ncaRecordsHealth().ok, true);
    nca.sweepNcaRecords(Date.now() + 6 * 366 * DAY);
    assert.equal(nca.ncaRecord(r.id), null);
  });

  test("a private image is closed with a sentence, never with a press alone", async () => {
    const r = store.addReport({ ...good, reason: "intimate", reporter: "subject" } as never)!;
    assert.equal(await close(r.id, {}), 400);
    assert.equal(await close(r.id, { note: "down at 14:10" }), 200);
  });

  test("the queue goes out with no address and nothing anybody typed", async () => {
    store.addReport({ ...good, details: "SECRET-WORDS", link: "https://typed.example", email: "reporter@example.com" } as never);
    const text = await (await call("/content-reports/queue")).text();
    assert.ok(JSON.parse(text).data.lines.length === 1);
    assert.ok(!/SECRET-WORDS|typed\.example|reporter@/.test(text), text);
    assert.equal((await call("/content-reports/queue", {}, "wrong")).status, 404);
  });
});

describe("the order they are met in", () => {
  const NOW = Date.parse("2026-12-30T12:00:00Z");
  let n = 0;
  const report = (reason: string, hoursAgo: number, over: Record<string, unknown> = {}) => ({
    v: 1, id: `R${String(n++).padStart(9, "0")}`, state: "open", details: "", reason, target: { kind: "event", id: `event-${n}` },
    createdAt: new Date(NOW - hoursAgo * HOUR).toISOString(), ...over,
  }) as never as Parameters<typeof queue.reportQueue>[0][number];
  const same = { target: { kind: "event", id: EVENT } };
  const order = (rs: ReturnType<typeof report>[]) => queue.reportQueue(rs, () => false, NOW).lines.map((l) => l.kind);

  test("by what it is, then by time: one about a child never waits behind scams that came first", () => {
    assert.deepEqual(order([report("copyright", 160), report("scam", 30), report("scam", 50), report("intimate", 1), report("child-abuse", 0)]), ["child-abuse", "intimate", "scam", "scam", "copyright"]);
    const [a, b] = [report("scam", 2), report("violence", 5)];
    assert.deepEqual(order([a, b]), ["violence", "scam"], "the same day for both: the longest waiting first");
    assert.deepEqual(order([report("scam", 9), report("other", 1, { handledAs: "child-abuse" })]), ["child-abuse", "scam"]);
    assert.deepEqual(order([report("copyright", 1), report("a-kind-since-retired", 1)]), ["a-kind-since-retired", "copyright"]);
  });

  test("one line for a page, standing where its worst report does and naming every kind", () => {
    const { lines } = queue.reportQueue([...Array.from({ length: 14 }, () => report("scam", 3, same)), report("violence", 20), report("child-abuse", 1, same)], () => false, NOW);
    assert.deepEqual(lines.map((l) => [l.kind, l.reports.length]), [["child-abuse", 15], ["violence", 1]]);
    assert.deepEqual(lines[0].kinds, [{ kind: "child-abuse", count: 1 }, { kind: "scam", count: 14 }]);
    assert.equal(lines[0].dueAt, new Date(NOW + 23 * HOUR).toISOString());
    assert.deepEqual([lines[0].firstAt, lines[0].lastAt], [new Date(NOW - 3 * HOUR).toISOString(), new Date(NOW - HOUR).toISOString()]);
  });

  test("a late one is seen, whichever report on the line it is", () => {
    const { lines, overdue } = queue.reportQueue([report("child-abuse", 1, same), report("scam", 25, same), report("scam", 1)], () => false, NOW);
    assert.deepEqual([lines.map((l) => l.overdue), overdue], [[true, false], 1]);
  });

  test("closed together only when they are one complaint, and never the two kinds looked at one by one", () => {
    const together = (...rs: ReturnType<typeof report>[]) => queue.reportQueue(rs, () => false, NOW).lines[0].closeTogether;
    assert.equal(together(report("scam", 1, same), report("scam", 2, same)), true);
    assert.equal(together(report("scam", 1, same), report("violence", 2, same)), false);
    assert.equal(together(report("child-abuse", 1, same), report("child-abuse", 2, same)), false);
    assert.equal(together(report("intimate", 1, same), report("intimate", 2, same)), false);
    assert.equal(together(report("scam", 1, same)), false);
  });

  test("reports that name no page are never taken for one another", () => {
    const other = { target: { kind: "other" } };
    assert.equal(queue.reportQueue([report("scam", 1, other), report("scam", 1, other)], () => false, NOW).lines.length, 2);
  });

  test("the counts at the top: every kind, the late ones, and those nobody was emailed about", () => {
    const q = queue.reportQueue([report("scam", 25), report("scam", 1, { sentAt: "2026-12-30T11:00:00Z" }), report("intimate", 1), report("scam", 99, { state: "closed" })], () => false, NOW);
    assert.deepEqual([q.open, q.overdue, q.unsent, q.kinds], [3, 1, 2, [{ kind: "intimate", count: 1 }, { kind: "scam", count: 2 }]]);
  });

  test("opened again: a day to look, and never more time than it still had", () => {
    const again = (hoursAgo: number) => ({ past: [{ outcome: "removed", closedAt: "2026-12-01T00:00:00Z", closedBy: "a", reopenedBy: "a", why: "x", reopenedAt: new Date(NOW - hoursAgo * HOUR).toISOString() }] });
    assert.equal(store.dueAt(report("copyright", 3 * 24, again(1))), NOW + 4 * DAY, "closed by mistake: its own time runs on");
    assert.equal(store.dueAt(report("copyright", 30 * 24, again(1))), NOW + 23 * HOUR);
  });

  test("the hour's emails go to the worst first", async () => {
    mailFails = true;
    const scam = store.addReport(good as never, Date.now() - 5 * HOUR)!, child = store.addReport({ ...good, reason: "child-abuse" } as never)!;
    assert.deepEqual(store.unsentReports().map((r) => r.id), [child.id, scam.id]);
  });
});
