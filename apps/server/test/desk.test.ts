/**
 * The safety desk behind its lock: what it can do, what only a command can, and that every change is
 * written down and emailed. The lock itself is in `desk-access.test.ts`.
 */

import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair } from "jose";
import { ownedSiteId, type ContentReportInput } from "@woco/shared";
import type { OutboundEmail } from "../src/lib/email/types.js";
import type { TakedownDeps } from "../src/lib/takedown/actions.js";

// The stores keep to the folder they were loaded in.
const DATA = join(mkdtempSync(join(tmpdir(), "woco-desk-")), ".data");
mkdirSync(DATA);
process.chdir(join(DATA, ".."));
const TRAIL = join(DATA, "desk-trail.json");
process.env.EMAIL_HASH_SECRET ??= "0".repeat(64);
process.env.FEED_PRIVATE_KEY ??= "11".repeat(32);
process.env.BEE_URL = "http://127.0.0.1:1";
globalThis.fetch = (() => { throw new Error("no network in this suite"); }) as unknown as typeof fetch;

const { deskConfig, watched } = await import("../src/lib/desk/access.js");
const { deskApp } = await import("../src/lib/desk/app.js");
const trail = await import("../src/lib/desk/trail.js");
const rules = await import("../src/lib/desk/rules.js");
const reports = await import("../src/lib/report/store.js");
const takedowns = await import("../src/lib/takedown/store.js");
const moderation = await import("../src/routes/moderation.js");
const nca = await import("../src/lib/report/nca-record.js");
const names = await import("../src/lib/sub-ens/name-targets.js");
const signers = await import("../src/lib/event/feed-signer-record.js");
const listing = await import("../src/lib/event/listing-state.js");
const opened = await import("../src/lib/report/opened.js");

const AUD = "a".repeat(64), ME = "me@example.com", HOST = "desk.example.com";
const config = deskConfig({ DESK_HOST: HOST, DESK_ACCESS_TEAM: "team", DESK_ACCESS_AUD: AUD, DESK_PEOPLE: ME }).config!;
const pair = await generateKeyPair("RS256");
const keys = watched(createLocalJWKSet({ keys: [{ ...(await exportJWK(pair.publicKey)), kid: "k1", alg: "RS256" }] }));
const jwt = await new SignJWT({ email: ME }).setProtectedHeader({ alg: "RS256", kid: "k1" }).setAudience(AUD).setIssuer("https://team.cloudflareaccess.com").setIssuedAt().setExpirationTime("10m").sign(pair.privateKey);
const app = deskApp(config, keys);

const headers = { host: HOST, "cf-access-jwt-assertion": jwt, "sec-fetch-site": "same-origin", origin: `https://${HOST}`, "content-type": "application/json" };
type Answer = { ok: boolean; error?: string; data: Record<string, never> & { [k: string]: unknown } };
async function call(path: string, body?: unknown): Promise<{ status: number; body: Answer }> {
  const r = await app.request(path, { method: body ? "POST" : "GET", headers, ...(body ? { body: JSON.stringify(body) } : {}) });
  return { status: r.status, body: (await r.json()) as Answer };
}

const ORG = "0x" + "ab".repeat(20);
const EV = "3f2b1c9e-1111-4222-8333-444455556666", EV2 = "3f2b1c9e-1111-4222-8333-777788889999";
const SITE = ownedSiteId(ORG, "0a1b2c3d4e5f");
signers.recordEventFeedSigner(EV, "0x" + "cd".repeat(20), ORG);
const fake = {
  event: async () => ({ title: "A night out", creator: ORG }), creatorOf: () => ORG, signerOf: () => undefined, site: async () => null, stored: () => [],
  creatorEvents: async () => [{ eventId: EV, title: "A night out" }], isListed: () => true, isCancelled: () => false, ticketsSold: () => 2,
  eventMoney: () => ({ heldSales: 2, held: { gbp: 4000 }, paidOutSales: 0 }), accountMoney: () => ({ heldSales: 0, held: {}, paidOutSales: 0 }),
  builds: () => [], pagesUnread: () => false, pictureAt: async () => "picture", eventsShowing: async () => [], appRef: () => null, stripeAccountOf: () => undefined,
  expireSessions: async () => 0, endSends: () => 0, rebuildList: () => {}, syncGateway: async () => true, releaseFromGateway: async (refs: string[]) => refs,
} satisfies TakedownDeps;

const report = (reason: string, more: Partial<ContentReportInput> = {}) =>
  reports.addReport({ target: { kind: "event", id: EV }, reason, details: "secret words", email: "reporter@example.org", ...more } as ContentReportInput)!;
const target = (kind: "event" | "site" | "profile", id: string) => ({ target: { kind, id } }) as Partial<ContentReportInput>;
const preview = async (reportId: string, id = EV, kind = "event") => (await call("/api/takedowns/preview", { kind, id, report: reportId })).body.data as unknown as { confirm: string };
const hide = async (reportId: string, reason = "scam", id = EV, kind = "event") =>
  call("/api/takedowns", { kind, id, report: reportId, reason, confirm: (await preview(reportId, id, kind))?.confirm ?? "none" });
const putBack = async (id = EV, kind = "event") => (await call("/api/takedowns/restore", { kind, id, note: "x" })).status;

/** `clean` false: only what a restart forgets. */
function startAgain(clean = true): void {
  if (clean) for (const f of ["takedowns", "content-reports", "nca-reports", "desk-trail.json"]) rmSync(join(DATA, f), { recursive: true, force: true });
  takedowns._reloadForTest();
  reports._reloadForTest();
  rules._resetDeskLimitsForTest();
}

const LISTINGS = join(DATA, "event-listing-state.json");
/** Whole, and nothing listed. A file that is not there is not whole: the next directory puts back what it lacks. */
function forgetListings(): void {
  rmSync(join(DATA, "event-listing-state.pending.json"), { force: true });
  writeFileSync(LISTINGS, "{}");
  listing.__resetListingStateForTest();
}
forgetListings();

let mails: OutboundEmail[] = [];
beforeEach(() => {
  startAgain();
  trail._reloadTrailForTest();
  mails = [];
  trail._setDeskSenderForTest(async (m) => { mails.push(m); });
  moderation._setTakedownDepsForTest(fake);
});

test("what the desk answers is a list somebody chose", () => {
  // A route added to the shared handlers reaches the desk too. Decide, then add it here.
  const has = [...new Set(app.routes.filter((r) => r.method !== "ALL").map((r) => `${r.method} ${r.path}`))].sort();
  assert.deepEqual(has, [
    "GET /", "GET /api/changes", "GET /api/content-reports/:id", "GET /api/content-reports/queue", "GET /api/me", "GET /api/takedowns", "GET /api/words",
    "GET /desk.css", "GET /desk.js", "POST /api/content-reports/:id/*",
    "POST /api/content-reports/:id/close", "POST /api/content-reports/:id/handle-as", "POST /api/content-reports/:id/reopen", "POST /api/content-reports/:id/tick",
    "POST /api/me", "POST /api/takedowns", "POST /api/takedowns/preview", "POST /api/takedowns/restore",
  ]);
});

test("every reporter's address at once, and a single file at the gateway, need a command", async () => {
  assert.equal((await call("/api/content-reports")).status, 404);
  assert.equal((await call("/api/takedowns/gateway-release", { ref: "ab".repeat(32) })).status, 404);
});

test("the list gives away no address and no words; one report opened gives both, and the page it names", async () => {
  const r = report("scam");
  const list = JSON.stringify((await call("/api/content-reports/queue")).body);
  assert.ok(list.includes(r.id));
  assert.doesNotMatch(list, /secret words|reporter@/);
  const { data } = (await call(`/api/content-reports/${r.id}`)).body as unknown as { data: { report: { details: string; email: string }; links: string[]; takedown: unknown; down: unknown } };
  assert.equal(data.report.details, "secret words");
  assert.equal(data.report.email, "reporter@example.org");
  assert.deepEqual(data.links, [`https://woco.eth.limo/#/event/${EV}`]);
  assert.deepEqual(data.takedown, { kind: "event", id: EV });
  assert.equal(data.down, null);
  assert.equal((await call("/api/content-reports/NOSUCHREF2")).status, 404);
});

test("a link a stranger typed is never one of ours", async () => {
  const r = report("scam", { target: { kind: "other" }, link: "https://evil.example/x" });
  const { data } = (await call(`/api/content-reports/${r.id}`)).body as unknown as { data: { links: string[]; takedown: unknown } };
  assert.deepEqual(data.links, []);
  assert.equal(data.takedown, null);
});

test("a private image shows the law's 48 hours beside our own time, also when only we call it one", async () => {
  const r = report("intimate", { reporter: "subject" }), s = report("scam");
  reports.handleReportAs(s.id, "me", "intimate");
  for (const id of [r.id, s.id]) {
    const { data } = (await call(`/api/content-reports/${id}`)).body as unknown as { data: { legalDueAt: string; report: { createdAt: string } } };
    assert.equal(Date.parse(data.legalDueAt) - Date.parse(data.report.createdAt), 48 * 3600e3);
  }
  assert.equal(((await call(`/api/content-reports/${report("violence").id}`)).body.data as { legalDueAt?: string }).legalDueAt, undefined);
});

test("hide, and put back: by the person signed in, whatever the request says", async () => {
  const r = report("scam");
  const done = await call("/api/takedowns", { kind: "event", id: EV, report: r.id, reason: "scam", by: "somebody else", confirm: (await preview(r.id)).confirm });
  assert.equal(done.status, 200, done.body.error);
  assert.equal(takedowns.getTakedown("event", EV)?.by, `desk:${ME}`);
  const q = (await call("/api/content-reports/queue")).body.data as unknown as { lines: { hidden: boolean; reports: string[] }[]; open: number };
  assert.deepEqual([q.open, q.lines[0]!.hidden, q.lines[0]!.reports], [1, true, [r.id]], "hiding does not close it");
  assert.equal((await call("/api/takedowns/restore", { kind: "event", id: EV, note: "wrong one" })).status, 200);
  assert.equal(takedowns.getTakedown("event", EV), null);
});

test("hiding starts from a report, and only whole things: never a file, never files beside it", async () => {
  const r = report("scam"), { confirm } = await preview(r.id);
  const ask = { kind: "event", id: EV, report: r.id, reason: "scam", confirm };
  assert.equal((await call("/api/takedowns", { ...ask, report: undefined })).status, 400);
  assert.equal((await call("/api/takedowns", { ...ask, report: "NOSUCHREF2" })).status, 400);
  assert.equal((await call("/api/takedowns", { ...ask, report: report("scam", target("event", EV2)).id })).status, 400, "a report about something else");
  assert.equal((await call("/api/takedowns", { ...ask, report: report("scam", target("profile", ORG)).id })).status, 400, "a report about its maker is not about it");
  assert.equal((await call("/api/takedowns", { ...ask, refs: ["ab".repeat(32)] })).status, 400);
  assert.equal((await call("/api/takedowns", { ...ask, kind: "ref", id: "ab".repeat(32) })).status, 400);
  assert.equal((await call("/api/takedowns/preview", { kind: "ref", id: "ab".repeat(32) })).status, 400);
  const look = (body: object) => call("/api/takedowns/preview", body).then((x) => x.status);
  assert.equal(await look({ kind: "event", id: EV, report: r.id, refs: [] }), 400);
  assert.equal(await look({ kind: "event", id: EV }), 400, "nor is anything looked up without one");
  assert.equal(await look({ kind: "event", id: EV2, report: r.id }), 400);
  assert.equal(await look({ kind: "account", id: ORG, report: r.id }), 200);
  assert.equal(takedowns.listTakedowns().length, 0);
  const file = "ab".repeat(32);
  takedowns.recordTakedown({ kind: "ref", id: file, reason: "scam", by: "a command" });
  assert.equal(await putBack(file, "ref"), 400, "nor is one put back");
  assert.ok(takedowns.getTakedown("ref", file));
});

test("about a child or a private image: never put back from the desk, however it was filed", async () => {
  const cases: Array<[string, () => Promise<unknown>]> = [
    ["hidden as one", async () => hide(report("scam").id, "child-abuse")],
    ["the report it answers was one", async () => hide(report("intimate", { reporter: "other" }).id)],
    ["another report about it was one, and is closed", async () => {
      const other = report("child-abuse");
      reports.closeReport(other.id, "me", "nothing-found");
      await hide(report("scam").id);
    }],
    ["we called it one, then thought better of it", async () => {
      const r = report("scam");
      reports.handleReportAs(r.id, "me", "intimate");
      reports.handleReportAs(r.id, "me", "scam", "it was a poster");
      await hide(r.id);
    }],
  ];
  for (const [what, make] of cases) {
    await make();
    assert.equal((await call("/api/takedowns/restore", { kind: "event", id: EV, note: "x" })).status, 403, what);
    assert.equal(await putBack(` ${EV} `), 403, `${what}, with space around it`);
    assert.equal(await putBack(EV + " ".repeat(64) + "x"), 400, `${what}, too long to be an id`);
    assert.ok(takedowns.getTakedown("event", EV), what);
    startAgain();
  }
});

test("a worse reason given later counts, and the first decision still stands", async () => {
  await hide(report("scam").id);
  assert.equal((await hide(report("violence").id, "child-abuse")).status, 200);
  assert.equal(takedowns.getTakedown("event", EV)!.reason, "scam");
  startAgain(false);
  assert.equal(await putBack(), 403);
});

test("an account: what it made counts as about it, for hiding it and for never putting it back", async () => {
  for (const [what, about] of [["its event", target("event", EV)], ["its website", target("site", SITE)], ["itself, in capitals", target("profile", ORG.toUpperCase().replace("0X", "0x"))]] as const) {
    startAgain();
    const r = report("scam", about);
    assert.equal((await hide(r.id, "scam", ORG, "account")).status, 200, what);
    assert.equal(await putBack(ORG, "account"), 200, what);
    await hide(r.id, "scam", ORG, "account");
    report("intimate", { ...about, reporter: "other" });
    assert.equal(await putBack(ORG, "account"), 403, `${what}, reported as a private image`);
  }
  startAgain();
  for (const about of [target("event", EV2), target("site", ownedSiteId("0x" + "99".repeat(20), "0a1b2c3d4e5f")), target("profile", "0x" + "99".repeat(20)), { target: { kind: "other" as const }, link: "https://x.example" }]) {
    assert.equal((await hide(report("scam", about).id, "scam", ORG, "account")).status, 400, JSON.stringify(about));
  }
  // Somebody else's worst kind does not hold this one down.
  await hide(report("scam", target("profile", ORG)).id, "scam", ORG, "account");
  report("child-abuse", target("event", EV2));
  assert.equal(await putBack(ORG, "account"), 200);
});

test("an event whose maker only its listing names: a reason to keep the account down, never to hide it", async () => {
  const listed = (eventId: string, creatorAddress: string) => listing.setListed(eventId, true, { eventId, creatorAddress } as never);
  try {
    listed(EV2, ORG.toUpperCase().replace("0X", "0x"));
    assert.equal((await hide(report("scam", target("event", EV2)).id, "scam", ORG, "account")).status, 400, "a listing can name anyone");
    const own = report("scam", target("profile", ORG));
    await hide(own.id, "scam", ORG, "account");
    assert.equal(await putBack(ORG, "account"), 200, "a scam alone does not");
    await hide(own.id, "scam", ORG, "account");
    const worst = report("intimate", target("event", EV2));
    const { down } = (await call(`/api/content-reports/${worst.id}`)).body.data as unknown as { down: { own: boolean; id: string } | null };
    assert.deepEqual([down?.own, down?.id], [false, ORG], "hidden with its account");
    assert.equal(await putBack(ORG, "account"), 403);
    // Our own record of who made it comes before what a listing says.
    startAgain();
    const another = "0x" + "99".repeat(20);
    listed(EV, another);
    takedowns.recordTakedown({ kind: "account", id: another, reason: "scam", by: "a command" });
    report("intimate");
    assert.equal(await putBack(another, "account"), 200);
  } finally {
    forgetListings();
  }
});

test("who made which event cannot be read: an account needs a command, an event does not", async () => {
  const file = join(DATA, "event-feed-signers.json"), whole = readFileSync(file, "utf-8");
  for (const [what, damaged] of [["the file", "{broken"], ["one record", JSON.stringify({ ...JSON.parse(whole), [EV2]: "?" })]] as const) {
    startAgain();
    await hide(report("scam", target("profile", ORG)).id, "scam", ORG, "account");
    await hide(report("scam").id);
    try {
      writeFileSync(file, damaged);
      signers.__resetFeedSignerRecordForTest();
      assert.equal(signers.feedSignerRecordHealth().ok, false, what);
      assert.equal(await putBack(ORG, "account"), 403, what);
      assert.equal(await putBack(), 200, what);
    } finally {
      writeFileSync(file, whole);
      signers.__resetFeedSignerRecordForTest();
    }
    assert.equal(await putBack(ORG, "account"), 200, `${what}, mended`);
  }
  for (const [what, damage] of [
    ["the listings", () => writeFileSync(LISTINGS, "{broken")],
    ["the listings, not there and not restored yet", () => rmSync(LISTINGS)],
    ["what changed in them meanwhile", () => writeFileSync(join(DATA, "event-listing-state.pending.json"), "{broken")],
    ["the listings, mended beside what changed meanwhile", () => writeFileSync(join(DATA, "event-listing-state.pending.json"), "{}")],
  ] as const) {
    startAgain();
    await hide(report("scam", target("profile", ORG)).id, "scam", ORG, "account");
    await hide(report("scam").id);
    const worst = report("intimate", target("event", EV2));
    reports.closeReport(worst.id, "me", "nothing-found");
    try {
      damage();
      listing.__resetListingStateForTest();
      assert.equal(await putBack(ORG, "account"), 403, what);
      assert.equal(await putBack(), 200, what);
      assert.equal(reports.sweepClosedReports(opened.leaveItsMark, Date.now() + reports.CLOSED_RETENTION_MS + 60_000), 0, what);
    } finally {
      forgetListings();
    }
    assert.equal(await putBack(ORG, "account"), 200, `${what}, whole again`);
  }
});

test("a report deleted on time leaves its kind on what is still hidden, and nothing else of it", async () => {
  const later = Date.now() + reports.CLOSED_RETENTION_MS + 60_000;
  const closed = (r: { id: string }) => { assert.equal(reports.closeReport(r.id, "me", "nothing-found").ok, true); return r.id; };
  const sweep = () => reports.sweepClosedReports(opened.leaveItsMark, later);
  for (const [id, kind, about] of [[EV, "event", target("event", EV)], [ORG, "account", target("event", EV)], [ORG, "account", target("profile", ORG)]] as const) {
    startAgain();
    await hide(report("scam", about).id, "scam", id, kind);
    const other = closed(report("scam", about)), elsewhere = closed(report("intimate", target("event", EV2)));
    // Said to be one of the two worst, and made something less afterwards.
    const worst = report("intimate", about);
    assert.equal(reports.handleReportAs(worst.id, "me", "scam", "not one").ok, true);
    closed(worst);
    const before = takedowns.getTakedown(kind, id)!;
    const another = "3f2b1c9e-1111-4222-8333-000000000000";
    takedowns.recordTakedown({ kind: "event", id: another, reason: "scam", by: "a command" });
    assert.equal(sweep(), 3);
    assert.equal(takedowns.getTakedown("event", another)!.also, undefined, "only on what it was about");
    for (const gone of [other, elsewhere, worst.id]) assert.equal(reports.getReport(gone), null);
    takedowns._reloadForTest();
    assert.deepEqual(takedowns.getTakedown(kind, id), { ...before, also: [{ reason: "intimate" }] });
    assert.equal(await putBack(id, kind), 403, `${kind}, a year on`);
  }
});

test("a report whose kind cannot be left anywhere is kept until it can", async () => {
  await hide(report("scam").id);
  const worst = report("intimate"), plain = report("scam", target("event", EV2));
  for (const r of [worst, plain]) reports.closeReport(r.id, "me", "nothing-found");
  const sweep = () => reports.sweepClosedReports(opened.leaveItsMark, Date.now() + reports.CLOSED_RETENTION_MS + 60_000);
  const damaged = join(DATA, "takedowns", `event-${"0".repeat(64)}.json`);
  writeFileSync(damaged, "{broken");
  takedowns._reloadForTest();
  assert.equal(sweep(), 1, "one that is not about the worst goes on time");
  assert.ok(reports.getReport(worst.id));
  rmSync(damaged);
  takedowns._reloadForTest();
  const file = join(DATA, "event-feed-signers.json"), whole = readFileSync(file, "utf-8");
  try {
    writeFileSync(file, "{broken");
    signers.__resetFeedSignerRecordForTest();
    assert.equal(sweep(), 0);
  } finally {
    writeFileSync(file, whole);
    signers.__resetFeedSignerRecordForTest();
  }
  assert.equal(sweep(), 1);
  assert.equal(await putBack(), 403);
});

test("the report behind it is gone, or one cannot be read: a command", async () => {
  await hide(report("scam").id);
  rmSync(join(DATA, "content-reports"), { recursive: true });
  reports._reloadForTest();
  assert.equal(await putBack(), 403, "gone");
  startAgain();
  await hide(report("scam").id);
  writeFileSync(join(DATA, "content-reports", "ABCDEFGH23.json"), "{broken");
  reports._reloadForTest();
  assert.equal(await putBack(), 403, "another one unreadable");
});

test("reports opened are counted, the list is not, and running into the limit is emailed once", async () => {
  const r = report("scam");
  for (let i = 0; i < rules.AN_HOUR.reads; i++) assert.equal((await call(`/api/content-reports/${r.id}`)).status, 200);
  for (let i = 0; i < 3; i++) assert.equal((await call(`/api/content-reports/${r.id}`)).status, 429);
  assert.equal((await call("/api/content-reports/queue")).status, 200);
  assert.deepEqual(trail.lastChanges().map((l) => l.by), [`desk:${ME}`]);
  assert.match(trail.lastChanges()[0]!.what, /the limit was reached: 100 reports opened/);
});

test("so many of each in an hour, tries included, and the first time is emailed", async () => {
  const r = report("scam"), n = rules.AN_HOUR;
  const hides = () => call("/api/takedowns", { kind: "event", id: EV, report: r.id, reason: "scam", confirm: "no" }).then((x) => x.status);
  const looks = () => call("/api/takedowns/preview", { kind: "event", id: EV, report: r.id }).then((x) => x.status);
  const ticks = () => call(`/api/content-reports/${r.id}/tick`, { step: "copies", done: false }).then((x) => x.status);
  const closes = () => call(`/api/content-reports/${r.id}/close`, { outcome: "nonsense" }).then((x) => x.status);
  const said: string[] = [];
  for (const [press, limit, last] of [[hides, n.hides, "20 things hidden"], [putBack, n.putBacks, "5 things put back"], [looks, n.looks, "60 pages looked up"], [ticks, n.changes, "200 changes to reports"]] as const) {
    for (let i = 0; i < limit; i++) assert.notEqual(await press(), 429, last);
    assert.equal(await press(), 429, last);
    assert.equal(await press(), 429, last);
    said.unshift(last);
  }
  assert.equal(await closes(), 429, "one count for all that changes a report");
  assert.deepEqual(trail.lastChanges().map((l) => /: (.*), or tried/.exec(l.what)?.[1]), said);
  assert.equal(takedowns.listTakedowns().length, 0);
});

test("hidden with its account: its report says so, and what is left to do", async () => {
  const r = report("scam");
  await hide(r.id, "scam", ORG, "account");
  const opened = async (id: string) => (await call(`/api/content-reports/${id}`)).body.data as unknown as { down: { own: boolean; kind: string; id: string; onlyByCommand: boolean } | null };
  const { down } = await opened(r.id);
  assert.deepEqual([down?.own, down?.kind, down?.id, down?.onlyByCommand], [false, "account", ORG, false]);
  assert.equal(((await call("/api/content-reports/queue")).body.data as unknown as { lines: { hidden: boolean }[] }).lines[0]!.hidden, true);
  assert.equal((await opened(report("scam", target("event", EV2)).id)).down, null, "somebody else's is not");
  assert.equal((await hide(r.id)).status, 200, "it can still be hidden itself");
  assert.equal((await opened(r.id)).down?.own, true, "its own takedown comes first");
});

test("a page is treated as the worst any report about it says", async () => {
  const scam = report("scam"), child = report("child-abuse");
  reports.closeReport(child.id, "me", "nothing-found");
  await hide(scam.id);
  const { data } = (await call(`/api/content-reports/${scam.id}`)).body as unknown as { data: { worstRank: number; pageRank: number; down: { onlyByCommand: boolean } } };
  assert.deepEqual([data.worstRank, data.pageRank, data.down.onlyByCommand], [2, 0, true]);
  const { takedowns: rows } = (await call("/api/takedowns")).body.data as unknown as { takedowns: { onlyByCommand: boolean }[] };
  assert.deepEqual(rows.map((t) => t.onlyByCommand), [true]);
});

test("the agency's record outlives the report, and still keeps it down", async () => {
  await hide(report("scam").id);
  assert.equal(nca.recordNca("ABCDEFGH23", { kind: "event", id: EV }, "me", { none: "a drawing" }), true);
  assert.equal(await putBack(), 403);
  assert.equal(nca.recordNca("ABCDEFGH23", { kind: "event", id: EV }, "me", { number: "1", reportedOn: "2026-12-30" }), true);
  writeFileSync(join(DATA, "nca-reports", "ABCDEFGH23.json"), "{broken");
  assert.equal(await putBack(), 403, "nor when it cannot be read");
  writeFileSync(join(DATA, "nca-reports", "ABCDEFGH23.json"), JSON.stringify({ v: 1, reportId: "ABCDEFGH23", entries: [] }));
  assert.equal(await putBack(), 403, "nor when it does not say what it was about");
  startAgain();
  await hide(report("scam").id);
  nca.recordNca("ABCDEFGH23", { kind: "event", id: EV2 }, "me", { none: "a drawing" });
  assert.equal(await putBack(), 200, "one about something else does not");
});

test("no Swarm address leaves the desk: what was hidden can still be fetched by one elsewhere", async () => {
  const file = "ab12".repeat(16), r = report("scam");
  moderation._setTakedownDepsForTest({ ...fake, event: async () => ({ title: "A night out", creator: ORG, imageHash: file }), signerOf: () => "0x" + "cd".repeat(20), eventsShowing: async () => [{ eventId: EV2, title: "Theirs" }] });
  const seen: unknown[] = [];
  const { body } = await call("/api/takedowns/preview", { kind: "event", id: EV, report: r.id });
  const p = body.data as unknown as { confirm: string; pictures: { warning: string }[] };
  assert.match(p.pictures[0]!.warning, /"Theirs" \(3f2b/);
  const done = await call("/api/takedowns", { kind: "event", id: EV, report: r.id, reason: "scam", picture: "leave", confirm: p.confirm });
  assert.equal(done.status, 200, done.body.error);
  assert.equal((done.body.data as unknown as { picturesLeft: string[] }).picturesLeft.length, 1);
  assert.ok(takedowns.getTakedown("event", EV)!.about?.picturesLeft?.includes(file));
  const opened = await call(`/api/content-reports/${r.id}`);
  assert.equal((opened.body.data as unknown as { down: { picturesLeft: number } }).down.picturesLeft, 1);
  seen.push(body, done.body, opened.body, (await call("/api/takedowns")).body, (await call("/api/takedowns/restore", { kind: "event", id: EV, note: "x" })).body);
  assert.doesNotMatch(JSON.stringify(seen), /[0-9a-f]{64}|feedSigner|cdcdcd/i);
});

test("a website opens by what was last published, not by its feed", async () => {
  const [feed, latest] = ["cd".repeat(32), "ef".repeat(32)];
  names.recordNameTarget(feed, { kind: "site", id: SITE, owner: ORG, latestRef: latest });
  const { data } = (await call(`/api/content-reports/${report("scam", target("site", SITE)).id}`)).body as unknown as { data: { links: string[] } };
  assert.deepEqual(data.links, [`https://gateway.woco-net.com/bzz/${latest}/`]);
  // Hidden, itself or with its account: the files are still out there, so nothing here says where.
  for (const [id, kind] of [[SITE, "site"], [ORG, "account"]] as const) {
    startAgain();
    const r = report("scam", target("site", SITE));
    assert.equal((await hide(r.id, "scam", id, kind)).status, 200, kind);
    assert.doesNotMatch(JSON.stringify((await call(`/api/content-reports/${r.id}`)).body), /[0-9a-f]{64}/, kind);
  }
});

test("each change is on the list of changes and in one email, with nothing anybody typed", async () => {
  const r = report("scam"), id = r.id;
  await hide(id);
  await call(`/api/content-reports/${id}/tick`, { step: "copies", done: true });
  await call(`/api/content-reports/${id}/handle-as`, { kind: "violence", note: "typed one" });
  await call(`/api/content-reports/${id}/close`, { outcome: "removed", note: "typed two" });
  await call(`/api/content-reports/${id}/reopen`, { note: "typed three" });
  await call("/api/takedowns/restore", { kind: "event", id: EV, note: "typed four" });
  const { changes } = (await call("/api/changes")).body.data as unknown as { changes: { what: string; by: string }[] };
  assert.deepEqual(changes.map((l) => l.what).reverse(), [
    `event ${EV} hidden: scam, report ${id}`, `report ${id}: "copies" ticked`, `report ${id} is now handled as violence`, `report ${id} closed: removed`,
    `report ${id} opened again`, `event ${EV} put back`,
  ]);
  assert.ok(changes.every((l) => l.by === `desk:${ME}`));
  await trail.tellOfChanges();
  await trail.tellOfChanges();
  assert.equal(mails.length, 1);
  for (const l of changes) assert.ok(mails[0]!.text.includes(l.what), l.what);
  assert.doesNotMatch(JSON.stringify(mails), /typed|secret words|reporter@/);
});

test("no answer but the one that is counted holds the reporter's address or words", async () => {
  const id = report("scam").id, all: unknown[] = [];
  const press = async (path: string, body: unknown) => { const r = await call(path, body); assert.equal(r.status, 200, path); all.push(r.body); };
  await press(`/api/content-reports/${id}/tick`, { step: "copies", done: true });
  await press(`/api/content-reports/${id}/handle-as`, { kind: "violence" });
  await press("/api/takedowns/preview", { kind: "event", id: EV, report: id });
  all.push((await hide(id)).body, (await call("/api/takedowns")).body, (await call("/api/content-reports/queue")).body, (await call("/api/changes")).body);
  await press("/api/takedowns/restore", { kind: "event", id: EV, note: "x" });
  await press(`/api/content-reports/${id}/close`, { outcome: "answered" });
  await press(`/api/content-reports/${id}/reopen`, { note: "x" });
  assert.doesNotMatch(JSON.stringify(all), /reporter@|secret words/);
});

test("what changes nothing is not on the list", async () => {
  const r = report("scam");
  await call(`/api/content-reports/${r.id}/tick`, { step: "copies", done: false });
  await call(`/api/content-reports/${r.id}/handle-as`, { kind: "scam" });
  await preview(r.id);
  await call("/api/me", {});
  await call(`/api/content-reports/${r.id}`);
  await call(`/api/content-reports/${r.id}/close`, { outcome: "nonsense" });
  await call("/api/takedowns", { kind: "event", id: EV, report: r.id, reason: "scam", confirm: "stale" });
  assert.deepEqual(trail.lastChanges(), []);
});

test("an email that did not go is tried again, also after a restart, and health says so", async () => {
  trail._setDeskSenderForTest(async () => { throw new Error("no mail"); });
  trail.noteChange("desk:me", "one", Date.now() - 31 * 60_000);
  await trail.tellOfChanges();
  assert.deepEqual(trail.deskTrailHealth(), { ok: false, unreadable: false, unsaved: false, untold: true });
  trail._reloadTrailForTest();
  trail._setDeskSenderForTest(async (m) => { mails.push(m); });
  await trail.tellOfChanges();
  assert.match(mails[0]!.text, /one/);
  assert.equal(trail.deskTrailHealth().ok, true);
  trail._reloadTrailForTest();
  await trail.tellOfChanges();
  assert.equal(mails.length, 1, "it is remembered as told");
});

test("a list that cannot be read is left alone, and the emails still go", async () => {
  writeFileSync(TRAIL, "{broken");
  trail._reloadTrailForTest();
  assert.equal(trail.deskTrailHealth().ok, false, "said before anything new happens");
  trail.noteChange("desk:me", "two");
  assert.equal(readFileSync(TRAIL, "utf-8"), "{broken");
  assert.equal(trail.deskTrailHealth().unreadable, true);
  await trail.tellOfChanges();
  assert.match(mails[0]!.text, /two/);
});

test("old changes make room, one not emailed yet never does", () => {
  const at = "2026-12-30T00:00:00.000Z", by = "desk:me";
  writeFileSync(TRAIL, JSON.stringify({ v: 1, changes: Array.from({ length: 1_000 }, (_, i) => ({ at, by, what: `n${i}`, ...(i === 0 ? {} : { told: true }) })) }));
  trail._reloadTrailForTest();
  trail.noteChange(by, "new");
  trail.noteChange(by, "newer");
  const kept = trail.lastChanges(5_000).map((l) => l.what);
  assert.deepEqual([kept[0], kept[1], kept.at(-1), kept.includes("n1"), kept.length], ["newer", "new", "n0", false, 1_001], "the one still owed its email is on top of the thousand");
});

test("a tick is kept with who and when, comes off again, and goes on a closed report too", async () => {
  const r = report("scam");
  const tick = (body: unknown) => call(`/api/content-reports/${r.id}/tick`, body);
  assert.equal((await tick({ step: "copies", done: true })).status, 200);
  reports._reloadForTest();
  const first = reports.getReport(r.id)!.ticks!.copies!;
  assert.equal(first.by, `desk:${ME}`);
  reports.tickReport(r.id, "copies", true, "somebody else", Date.now() + 60_000);
  assert.deepEqual(reports.getReport(r.id)!.ticks!.copies, first, "the first press stands");
  reports.closeReport(r.id, "me", "removed");
  assert.equal((await tick({ step: "reporter-told", done: true })).status, 200);
  assert.deepEqual(Object.keys(reports.getReport(r.id)!.ticks!).sort(), ["copies", "reporter-told"]);
  assert.equal((await tick({ step: "copies", done: false })).status, 200);
  assert.deepEqual(Object.keys(reports.getReport(r.id)!.ticks!), ["reporter-told"]);
  assert.equal((await tick({ step: "nonsense", done: true })).status, 400);
  assert.equal((await tick({ step: "copies", done: "yes" })).status, 400);
});

test("the page: nothing is ever written as markup, and it asks for nothing from elsewhere", async () => {
  const get = async (path: string) => { const r = await app.request(path, { headers }); return { type: r.headers.get("content-type"), csp: r.headers.get("content-security-policy"), text: await r.text() }; };
  const [html, js, css] = [await get("/"), await get("/desk.js"), await get("/desk.css")];
  assert.deepEqual([html.type, js.type, css.type], ["text/html; charset=UTF-8", "text/javascript; charset=utf-8", "text/css; charset=utf-8"]);
  for (const r of [html, js, css]) assert.match(r.csp!, /^default-src 'none'/);
  assert.doesNotMatch(js.text, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|setHTML|DOMParser|createContextualFragment|\beval\b|new Function|srcdoc|localStorage|sessionStorage|indexedDB|"img"/);
  assert.doesNotMatch(html.text, /<script(?! src="\/desk\.js" defer><\/script>)|<style|\sstyle=|\son\w+=|https?:|<img/);
  assert.doesNotMatch(css.text, /url\(|@import/);
});

test("every kind, outcome and step the server knows has words on the page", async () => {
  const js = readFileSync(new URL("../src/lib/desk/page/desk.js", import.meta.url), "utf-8");
  const { data } = (await call("/api/words")).body as unknown as { data: { kinds: { id: string; label: string }[]; outcomes: string[]; reasons: string[] } };
  assert.ok(data.reasons.every((r) => data.kinds.some((k) => k.id === r)));
  const block = (name: string) => js.slice(js.indexOf(`const ${name} = {`), js.indexOf("\n};", js.indexOf(`const ${name} = {`)));
  for (const o of data.outcomes) assert.match(block("OUTCOMES"), new RegExp(`(^|[\\s{,"])${o}"?:`), o);
  for (const s of reports.FOLLOW_UPS) assert.match(block("STEPS"), new RegExp(`(^|[\\s{,"])${s}"?:`), s);
});
