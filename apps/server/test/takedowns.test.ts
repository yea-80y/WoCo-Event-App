/**
 * The takedown list and what an operator does with it: nothing taken down comes back by itself,
 * nothing else goes down with it, and an undo puts it back.
 */

import { test, describe, before, beforeEach, after, mock } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TakedownDeps } from "../src/lib/takedown/actions.js";
import type { DenyGateway } from "../src/lib/takedown/gateway-deny.js";

process.env.EMAIL_HASH_SECRET ??= "test-secret-takedowns";
delete process.env.PROXY_URL;

let store: typeof import("../src/lib/takedown/store.js");
let gate: typeof import("../src/lib/takedown/gate.js");
let actions: typeof import("../src/lib/takedown/actions.js");
let deny: typeof import("../src/lib/takedown/gateway-deny.js");
let signers: typeof import("../src/lib/event/feed-signer-record.js");
let cancellations: typeof import("../src/lib/event/cancellations.js");
let listing: typeof import("../src/lib/event/listing-state.js");

const originalCwd = process.cwd();
const EVENT = "3f2b1c9e-1111-4222-8333-444455556666";
const OTHER = "9a9a9a9a-1111-4222-8333-444455556666";
const THIRD = "7c7c7c7c-1111-4222-8333-444455556666";
const CREATOR = "0xabcdef0123456789abcdef0123456789abcdef01";
const PIC = "ab".repeat(32);
const PIC2 = "ba".repeat(32);
const PAGE = "cd".repeat(32);
const FEED = "c1".repeat(32);
const SITE_PAGE = "ef".repeat(32);
const SITE_FEED = "e1".repeat(32);
const APP = "aa".repeat(32);
const MIN = 60_000;

const dir = () => join(process.cwd(), ".data", "takedowns");
const live = () => (existsSync(dir()) ? readdirSync(dir()).filter((n) => n.endsWith(".json")) : []);
const putAside = () => { if (existsSync(join(process.cwd(), ".data"))) renameSync(join(process.cwd(), ".data"), join(process.cwd(), `.data-${Math.random()}`)); };

before(async () => {
  process.chdir(mkdtempSync(join(tmpdir(), "woco-takedowns-")));
  store = await import("../src/lib/takedown/store.js");
  gate = await import("../src/lib/takedown/gate.js");
  actions = await import("../src/lib/takedown/actions.js");
  deny = await import("../src/lib/takedown/gateway-deny.js");
  signers = await import("../src/lib/event/feed-signer-record.js");
  cancellations = await import("../src/lib/event/cancellations.js");
  listing = await import("../src/lib/event/listing-state.js");
});
after(() => process.chdir(originalCwd));

const reload = () => {
  store._reloadForTest();
  signers.__resetFeedSignerRecordForTest();
  cancellations.__resetForTests();
  listing.__resetListingStateForTest();
};
beforeEach(() => {
  putAside();
  mkdirSync(join(process.cwd(), ".data"), { recursive: true, mode: 0o700 });
  writeFileSync(join(process.cwd(), ".data", "event-feed-signers.json"), JSON.stringify({
    [EVENT]: { signer: "0x" + "11".repeat(20), creatorAddress: CREATOR, recordedAt: "2026-12-01T00:00:00.000Z" },
  }));
  reload();
  deny._resetGatewayDenyForTest();
});

const down = (over: Partial<Parameters<typeof store.recordTakedown>[0]> = {}, now?: number) =>
  store.recordTakedown({ kind: "event", id: EVENT, reason: "scam", by: "op", ...over }, now);

describe("the list", () => {
  test("down on disk before it is down in memory, owner-only, and still down after a restart", () => {
    assert.equal(gate.eventVerdict(EVENT), "open");
    const r = down({ note: "fake venue", report: "ABCDEFGH23", refs: [PIC.toUpperCase()] });
    assert.ok(r.ok && r.created);
    const [file] = live();
    assert.match(file, /^event-[0-9a-f]{64}\.json$/);
    assert.equal(statSync(join(dir(), file)).mode & 0o777, 0o600);
    const saved = JSON.parse(readFileSync(join(dir(), file), "utf8"));
    assert.deepEqual([saved.by, saved.reason, saved.note, saved.report, saved.refs], ["op", "scam", "fake venue", "ABCDEFGH23", [PIC]]);
    reload();
    assert.equal(gate.eventVerdict(EVENT), "removed");
    assert.equal(gate.eventVerdict(OTHER), "open", "and nothing else is");
    assert.ok(store.isRefDenied(PIC));
  });

  test("an id is filed under one spelling: an address in any case, a file with or without 0x", () => {
    down({ kind: "account", id: CREATOR.toUpperCase().replace("0X", "0x") });
    assert.equal(gate.accountVerdict(CREATOR), "removed");
    down({ kind: "ref", id: "0x" + PIC.toUpperCase() });
    assert.equal(store.verdictOf("ref", PIC), "removed");
    for (const [kind, id] of [["event", "../../etc"], ["account", "0x12"], ["ref", "xyz"], ["event", ""]] as const) {
      assert.deepEqual(down({ kind, id }), { ok: false, why: "bad-id" }, `${kind} ${id}`);
    }
  });

  test("a second press changes neither who decided nor why, and adds only addresses it did not have", () => {
    down({ refs: [PIC] });
    const again = down({ by: "someone else", reason: "other", refs: [PAGE] });
    assert.ok(again.ok && !again.created);
    assert.deepEqual([again.ok && again.row.by, again.ok && again.row.reason], ["op", "scam"]);
    assert.deepEqual(store.deniedRefs().sort(), [PIC, PAGE].sort());
    assert.equal(live().length, 1);
  });

  test("a damaged file: what it names stays down, the file is left alone, and health is red", () => {
    down();
    const file = join(dir(), live()[0]);
    writeFileSync(file, "{ torn");
    reload();
    assert.equal(gate.eventVerdict(EVENT), "removed");
    assert.equal(gate.eventVerdict(OTHER), "open", "one damaged file does not take the rest down");
    assert.deepEqual(down(), { ok: false, why: "unreadable" });
    assert.deepEqual(store.restoreTakedown("event", EVENT, "op", "why"), { ok: false, why: "unreadable" });
    assert.equal(readFileSync(file, "utf8"), "{ torn");
    assert.deepEqual([store.takedownsHealth().ok, store.takedownsHealth().unreadable, store.takedownsHealth().down], [false, 1, 1]);
  });

  test("a file renamed onto another thing's name is not believed about either", () => {
    down();
    const from = join(dir(), live()[0]);
    down({ id: OTHER });
    const to = join(dir(), live().find((n) => join(dir(), n) !== from)!);
    writeFileSync(to, readFileSync(from));
    reload();
    assert.equal(gate.eventVerdict(OTHER), "removed", "its own file is still there, by name");
    assert.equal(store.takedownsHealth().unreadable, 1);
  });

  test("a folder that cannot be listed: nobody can say, so 503, and nothing is written", () => {
    down();
    renameSync(dir(), `${dir()}-aside`);
    writeFileSync(dir(), "not a folder");
    reload();
    assert.equal(gate.eventVerdict(OTHER), "unknown");
    assert.equal(gate.eventRefusal(OTHER)?.status, 503);
    assert.equal(gate.listRefusal()?.status, 503);
    assert.deepEqual(down({ id: OTHER }), { ok: false, why: "folder" });
    assert.deepEqual(store.restoreTakedown("event", EVENT, "op", "why"), { ok: false, why: "folder" });
    assert.deepEqual(store.takedownsHealth(), { ok: false, down: 0, unfinished: 0, unreadable: "all" });
  });

  test("a folder this server may not open is not a missing one", { skip: process.getuid?.() === 0 }, () => {
    down();
    const data = join(process.cwd(), ".data");
    chmodSync(data, 0o000);
    try {
      reload();
      assert.equal(store.verdictOf("event", EVENT), "unknown");
      assert.equal(store.takedownsHealth().unreadable, "all");
    } finally {
      chmodSync(data, 0o700);
    }
  });

  test("a write that fails takes nothing down, and says so", { skip: process.getuid?.() === 0 }, () => {
    down();
    chmodSync(dir(), 0o500);
    try {
      assert.deepEqual(down({ id: OTHER }), { ok: false, why: "not-saved" });
      assert.equal(gate.eventVerdict(OTHER), "open");
      assert.deepEqual(store.restoreTakedown("event", EVENT, "op", "why"), { ok: false, why: "not-saved" });
      assert.equal(gate.eventVerdict(EVENT), "removed", "a put back that did not finish leaves it down");
    } finally {
      chmodSync(dir(), 0o700);
    }
  });

  test("put back: open again, the record kept apart, and damage to that record takes nothing down", () => {
    down({ refs: [PIC] });
    const r = store.restoreTakedown("event", EVENT, "op2", "it was real");
    assert.ok(r.ok);
    assert.deepEqual(r.ok && r.freedRefs, [PIC]);
    assert.equal(gate.eventVerdict(EVENT), "open");
    assert.ok(!store.isRefDenied(PIC));
    assert.deepEqual(live(), []);
    const [kept] = readdirSync(join(dir(), "restored"));
    const row = JSON.parse(readFileSync(join(dir(), "restored", kept), "utf8"));
    assert.deepEqual([row.by, row.restoredBy, row.restoreNote], ["op", "op2", "it was real"]);
    writeFileSync(join(dir(), "restored", kept), "{ torn");
    reload();
    assert.equal(gate.eventVerdict(EVENT), "open");
    assert.ok(store.takedownsHealth().ok);
    assert.deepEqual(store.restoreTakedown("event", EVENT, "op2", "again"), { ok: false, why: "not-down" });
    assert.ok(down().ok, "and it can be taken down again");
  });

  test("a picture two takedowns name stays refused until both are gone, or while a record cannot be read", () => {
    down({ refs: [PIC] });
    down({ id: OTHER, refs: [PIC, PAGE] });
    const first = store.restoreTakedown("event", OTHER, "op", "ok");
    assert.deepEqual(first.ok && [first.freedRefs, first.refsUncertain], [[PAGE], false]);
    assert.ok(store.isRefDenied(PIC));
    down({ id: OTHER });
    writeFileSync(join(dir(), live().find((n) => !readFileSync(join(dir(), n), "utf8").includes(EVENT))!), "torn");
    reload();
    const second = store.restoreTakedown("event", EVENT, "op", "ok");
    assert.deepEqual(second.ok && [second.freedRefs, second.refsUncertain], [[], true]);
  });
});

describe("whose event", () => {
  test("a blocked account takes down everything it made, by the server's record of who made it", () => {
    down({ kind: "account", id: CREATOR });
    assert.equal(gate.eventVerdict(EVENT), "removed");
    assert.equal(gate.eventVerdict(OTHER), "open", "no record of who made it: not guessed");
    assert.equal(gate.showable({ eventId: OTHER, creatorAddress: CREATOR.toUpperCase().replace("0X", "0x") }), false, "a list that says who made it is asked too");
    assert.equal(gate.buildVerdict({ kind: "site", id: "s2-site-one", owner: CREATOR }), "removed");
    store.restoreTakedown("account", CREATOR, "op", "ok");
    assert.equal(gate.eventVerdict(EVENT), "open");
  });

  test("an event with no record of who made it goes down with the account whose list has it, and comes back with it", () => {
    down({ kind: "account", id: CREATOR, events: [OTHER, "../x"] });
    assert.deepEqual(store.getTakedown("account", CREATOR)?.events, [OTHER], "only what is an event id");
    assert.equal(gate.eventVerdict(OTHER), "removed");
    assert.equal(gate.eventVerdict(THIRD), "open");
    reload();
    assert.equal(gate.eventVerdict(OTHER), "removed", "after a restart too");
    const more = down({ kind: "account", id: CREATOR, events: [THIRD] });
    assert.ok(more.ok && !more.created);
    assert.deepEqual([gate.eventVerdict(OTHER), gate.eventVerdict(THIRD)], ["removed", "removed"], "pressed again, it adds and drops nothing");
    writeFileSync(join(process.cwd(), ".data", "event-feed-signers.json"), "torn");
    signers.__resetFeedSignerRecordForTest();
    assert.equal(gate.eventVerdict(OTHER), "removed", "known, whatever else cannot be read");
    store.restoreTakedown("account", CREATOR, "op", "ok");
    assert.equal(gate.eventVerdict(OTHER), "open");
  });

  test("its own list never got the event: the listing written when it was made says whose it is", () => {
    listing.setListed(OTHER, false, { eventId: OTHER, title: "x", creatorAddress: CREATOR.toUpperCase().replace("0X", "0x") } as never);
    assert.equal(gate.eventVerdict(OTHER), "open");
    down({ kind: "account", id: CREATOR });
    assert.deepEqual([gate.eventVerdict(OTHER), gate.eventVerdict(THIRD)], ["removed", "open"]);
    // The maker of one listed from elsewhere is its own word: naming somebody in good standing opens nothing.
    listing.setListed(THIRD, true, { eventId: THIRD, title: "x", creatorAddress: "0x" + "66".repeat(20) } as never);
    down({ kind: "account", id: CREATOR, events: [THIRD] });
    assert.equal(gate.eventVerdict(THIRD), "removed");
  });

  test("a list with something in it that is not an id takes the account down all the same", () => {
    assert.ok(down({ kind: "account", id: CREATOR, events: [7, null, {}, OTHER] as never }).ok);
    assert.deepEqual(store.getTakedown("account", CREATOR)?.events, [OTHER]);
  });

  test("only an account's row takes events with it", () => {
    down({ id: EVENT, events: [OTHER] });
    down({ kind: "account", id: "0x" + "55".repeat(20) });
    assert.equal(gate.eventVerdict(OTHER), "open");
  });

  test("a blocked account's file cannot be read: whether an unrecorded event is its own is not known", () => {
    down({ kind: "account", id: CREATOR, events: [OTHER] });
    writeFileSync(join(dir(), live()[0]), "{ torn");
    reload();
    assert.deepEqual([gate.eventVerdict(EVENT), gate.eventVerdict(OTHER)], ["removed", "unknown"]);
  });

  test("a row whose events are not event ids is not read", () => {
    down({ kind: "account", id: CREATOR, events: [OTHER] });
    const file = join(dir(), live()[0]);
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), events: "all" }));
    reload();
    assert.deepEqual([store.takedownsHealth().unreadable, gate.accountVerdict(CREATOR)], [1, "removed"]);
  });

  test("who made it cannot be read while an account is blocked: nobody can say", () => {
    writeFileSync(join(process.cwd(), ".data", "event-feed-signers.json"), "torn");
    signers.__resetFeedSignerRecordForTest();
    assert.equal(gate.eventVerdict(EVENT), "open", "no account is blocked, so it does not matter");
    down({ kind: "account", id: CREATOR });
    assert.equal(gate.eventVerdict(EVENT), "unknown");
  });

  test("a payout waits while it is down, and stops waiting when it is put back or cancelled", () => {
    assert.equal(gate.takedownHoldsPayout(EVENT), false);
    down();
    assert.equal(gate.takedownHoldsPayout(EVENT), true);
    cancellations.recordCancellation({ eventId: EVENT, by: "op", feeReturned: true });
    assert.equal(gate.takedownHoldsPayout(EVENT), false, "the refunds own the money now");
  });
});

// ---------------------------------------------------------------------------

function world(over: Partial<TakedownDeps> = {}) {
  const w = {
    expired: [] as Array<[string, string | null]>, ended: [] as Array<[string, string | null]>, rebuilt: [] as Array<string | null>,
    synced: 0, released: [] as string[], stripeDown: false, title: "Big Night",
  };
  const deps: TakedownDeps = {
    event: async (id) => (id === EVENT ? { title: w.title, creator: CREATOR, imageHash: PIC } : null),
    creatorOf: (id) => (id === EVENT ? CREATOR : undefined),
    signerOf: (id) => (id === EVENT ? "0x" + "11".repeat(20) : undefined),
    site: async (id) => (id === "s2-site-one" ? { owner: CREATOR, name: "Big Venue", feedSigner: "0x" + "22".repeat(20), pictures: [PIC, PIC2, PIC, "0".repeat(64), "blob:x"] } : null),
    creatorEvents: async () => [{ eventId: EVENT, title: w.title }],
    stored: () => [],
    isListed: () => true,
    isCancelled: () => false,
    ticketsSold: () => 7,
    eventMoney: () => ({ heldSales: 3, held: { gbp: 9_000 }, paidOutSales: 1 }),
    accountMoney: () => ({ heldSales: 5, held: { gbp: 12_000 }, paidOutSales: 1 }),
    builds: () => [
      { kind: "event", id: EVENT, owner: CREATOR, latestRef: PAGE, manifest: FEED },
      { kind: "site", id: "s2-site-one", owner: CREATOR, latestRef: SITE_PAGE, manifest: SITE_FEED },
    ],
    pagesUnread: () => false,
    pictureAt: async () => "picture",
    eventsShowing: async () => [{ eventId: EVENT, title: w.title }],
    appRef: () => APP,
    stripeAccountOf: (a) => (a === CREATOR ? "acct_1" : undefined),
    expireSessions: async (account, eventId) => { if (w.stripeDown) throw new Error("stripe is down"); w.expired.push([account, eventId]); return 2; },
    endSends: (org, eventId) => { w.ended.push([org, eventId]); return 1; },
    rebuildList: (eventId) => { w.rebuilt.push(eventId); },
    syncGateway: async () => { w.synced++; return true; },
    releaseFromGateway: async (refs) => { w.released.push(...refs); return refs; },
    ...over,
  };
  return { w, deps };
}
const press = async (deps: TakedownDeps, over: Partial<Parameters<typeof actions.takeDown>[0]> = {}) => {
  const kind = over.kind ?? "event";
  const id = over.id ?? EVENT;
  const p = await actions.previewTakedown(kind, id, deps, actions.cleanRefs(over.refs ?? []) ?? []);
  return actions.takeDown({ kind, id, by: "op", reason: "scam", picture: "down", confirm: p?.confirm ?? "", ...over }, deps);
};

describe("taking it down", () => {
  test("the preview says what is at stake and changes nothing", async () => {
    const { w, deps } = world();
    const p = (await actions.previewTakedown("event", EVENT, deps))!;
    assert.deepEqual([p.title, p.owner, p.ticketsSold, p.money?.held.gbp, p.verdict, p.found], ["Big Night", CREATOR, 7, 9_000, "open", true]);
    assert.deepEqual([p.refs.sort(), p.pictures, p.files], [[PAGE, FEED].sort(), [{ ref: PIC }], []]);
    assert.equal(live().length, 0);
    assert.deepEqual([w.expired, w.ended, w.rebuilt, w.synced], [[], [], [], 0]);
    const account = (await actions.previewTakedown("account", CREATOR, deps))!;
    assert.deepEqual([account.sites, account.events?.length, account.money?.heldSales], [["s2-site-one"], 1, 5]);
  });

  test("down first, then the list, the emails, the payment pages and the gateway", async () => {
    const { w, deps } = world();
    const r = await press(deps, { note: "n" });
    assert.ok(r.ok && r.created && r.gatewayTold);
    assert.equal(gate.eventVerdict(EVENT), "removed");
    assert.deepEqual([w.rebuilt, w.ended, w.expired, w.synced], [[EVENT], [[CREATOR, EVENT]], [["acct_1", EVENT]], 1]);
    assert.equal(r.ok && r.row.sessions?.done, true);
  });

  test("a blocked account: all its emails and all its payment pages, not one event's", async () => {
    const { w, deps } = world();
    assert.ok((await press(deps, { kind: "account", id: CREATOR })).ok);
    assert.deepEqual([w.rebuilt, w.ended, w.expired], [[null], [[CREATOR, null]], [["acct_1", null]]]);
    assert.deepEqual(store.deniedRefs().sort(), [PAGE, FEED, SITE_PAGE, SITE_FEED].sort());
  });

  test("an event's picture: the operator says whether it comes down, and is told what is known about it", async () => {
    const cases: Array<[Partial<TakedownDeps>, RegExp | null]> = [
      [{}, null],
      [{ eventsShowing: async () => [{ eventId: EVENT, title: "Big Night" }, { eventId: OTHER, title: "The Real One" }] }, /The Real One/],
      [{ eventsShowing: async () => { throw new Error("no list"); } }, /could not be checked/],
      [{ pictureAt: async () => "other" }, /not a picture/],
      [{ pictureAt: async () => "unreadable" }, /could not be checked/],
      [{ pictureAt: async () => { throw new Error("down"); } }, /could not be checked/],
      [{ appRef: () => PIC }, /a page or the app/],
      [{ builds: () => [{ kind: "site", id: "s2-theirs", owner: "0x" + "77".repeat(20), latestRef: SITE_PAGE, manifest: PIC }] }, /a page or the app/],
    ];
    for (const [over, warning] of cases) {
      const p = (await actions.previewTakedown("event", EVENT, world(over).deps))!;
      assert.equal(p.pictures[0]?.ref, PIC);
      assert.ok(!p.refs.includes(PIC));
      if (warning) assert.match(p.pictures[0].warning ?? "", warning);
      else assert.equal(p.pictures[0].warning, undefined);
      assert.ok(p.notes.some((n) => /public events only/.test(n)), "and what the check cannot see");
    }
    const { deps } = world();
    for (const picture of [undefined, "", "yes"]) {
      const r = await press(deps, { picture });
      assert.equal(!r.ok && r.status, 400, String(picture));
    }
    assert.equal(live().length, 0);
    assert.ok((await press(deps, { picture: "leave" })).ok);
    assert.ok(!store.isRefDenied(PIC));
    assert.ok((await press(deps, { picture: "down" })).ok);
    assert.ok(store.isRefDenied(PIC));
  });

  test("\"down\" takes only what was seen to be a picture: its maker chose the address, and could name anybody's file", async () => {
    for (const over of [
      { appRef: () => PIC }, { pictureAt: async () => "other" as const }, { pictureAt: async () => "unreadable" as const },
      { pictureAt: async () => { throw new Error("slow"); } },
    ]) {
      const r = await press(world(over).deps);
      assert.deepEqual([r.ok, r.ok && r.picturesLeft], [true, [PIC]], "the event comes down all the same, and what did not is said");
      assert.ok(!store.isRefDenied(PIC));
      store.restoreTakedown("event", EVENT, "op", "next");
    }
    const { deps } = world({ pictureAt: async () => "unreadable" });
    const named = await press(deps, { refs: [PIC] });
    assert.deepEqual([named.ok && named.picturesLeft, store.isRefDenied(PIC)], [[], true], "named by hand it does");
  });

  test("whatever its maker wrote in it, it can be taken down", async () => {
    for (const junk of [7, {}, [], true, null, { toLowerCase: 1 }]) {
      const { deps } = world({
        creatorOf: () => undefined,
        event: async () => ({ title: junk, creator: junk, imageHash: junk }),
        site: async () => ({ owner: CREATOR, name: junk, pictures: [junk, PIC] }),
      });
      const p = (await actions.previewTakedown("event", EVENT, deps))!;
      assert.deepEqual([p.title, p.owner, p.pictures], [undefined, undefined, []], JSON.stringify(junk));
      assert.ok((await press(deps)).ok);
      assert.equal(store.getTakedown("event", EVENT)?.sessions?.done, true, "and its open payment pages are not asked about for ever");
      assert.deepEqual((await actions.previewTakedown("site", "s2-site-one", deps))!.pictures.map((f) => f.ref), [PIC]);
      assert.ok((await press(deps, { kind: "site", id: "s2-site-one" })).ok);
      for (const [kind, id] of [["event", EVENT], ["site", "s2-site-one"]] as const) store.restoreTakedown(kind, id, "op", "next");
    }
  });

  test("a website's pictures: listed, asked about, and each looked at - one that is not a picture stays up", async () => {
    const site = { kind: "site" as const, id: "s2-site-one" };
    const { deps } = world({ pictureAt: async (ref) => (ref === PIC2 ? "other" : "picture") });
    const p = (await actions.previewTakedown("site", site.id, deps))!;
    assert.deepEqual([p.title, p.owner, p.pictures.map((f) => [f.ref, !!f.notPicture])], ["Big Venue", CREATOR, [[PIC, false], [PIC2, true]]]);
    assert.match(p.pictures[0].warning ?? "", /Big Night/, "an event of theirs shows it too");
    const unsaid = await press(deps, { ...site, picture: undefined });
    assert.equal(!unsaid.ok && unsaid.status, 400);
    const r = await press(deps, site);
    assert.ok(r.ok);
    assert.deepEqual(store.deniedRefs().sort(), [SITE_PAGE, SITE_FEED, PIC].sort());
    assert.deepEqual([r.ok && r.picturesLeft, r.ok && r.row.about], [[PIC2], { owner: CREATOR, feedSigner: "0x" + "22".repeat(20), picturesLeft: [PIC2] }]);
  });

  test("a picture its saved design no longer has is shown to the operator, never taken unasked", async () => {
    const site = { kind: "site" as const, id: "s2-site-one" };
    const older = "0a".repeat(32), many = Array.from({ length: 101 }, (_, i) => (i + 1).toString(16).padStart(64, "f"));
    const has = (refs: string[]) => world({ stored: (a) => (a === CREATOR ? refs.map((ref) => ({ kind: "picture" as const, ref })) : []) }).deps;
    const p = (await actions.previewTakedown("site", site.id, has([older, PIC, older])))!;
    assert.deepEqual(p.pictures.map((f) => [f.ref, !!f.notInDesign]), [[PIC, false], [PIC2, false], [older, true]]);
    assert.match(p.pictures[2].warning ?? "", /not in this one's saved design/);
    const r = await actions.takeDown({ ...site, by: "op", reason: "scam", picture: "down", confirm: p.confirm }, has([many[0], older, PIC]));
    assert.deepEqual([r.ok, r.ok && r.picturesLeft], [true, [many[0], older]], "one more stored since does not refuse it, and what stays up is said");
    assert.ok(!store.isRefDenied(older));
    const named = await press(has([older]), { ...site, refs: [older] });
    assert.deepEqual([named.ok && named.picturesLeft, store.isRefDenied(older)], [[], true]);
    const lots = (await actions.previewTakedown("site", site.id, has(many)))!;
    assert.deepEqual([lots.pictures.filter((f) => f.notInDesign).length, lots.notes.some((n) => /^1 older pictures/.test(n))], [100, true]);
    // Nothing in the design to say "down" or "leave" about: not asked.
    const bare = world({ site: async () => ({ owner: CREATOR, pictures: [] }), stored: () => [{ kind: "picture", ref: older }] }).deps;
    store.restoreTakedown("site", site.id, "op", "next");
    assert.ok((await press(bare, { ...site, picture: undefined })).ok);
  });

  test("every page the server built for it comes down, also one its record of pages no longer names", async () => {
    const [mine, others, event] = ["1b".repeat(32), "2b".repeat(32), "3b".repeat(32)];
    const { deps } = world({ stored: () => [
      { kind: "page", of: "site", id: "s2-site-one", ref: mine }, { kind: "page", of: "site", id: "s2-other-1", ref: others }, { kind: "page", of: "event", id: EVENT, ref: event },
      { kind: "page", of: "event", id: "s2-site-one", ref: others }, { kind: "page", of: "site", id: EVENT, ref: others },
    ] });
    const refs = async (kind: "site" | "event" | "account", id: string) => (await actions.previewTakedown(kind, id, deps))!.refs.filter((h) => [mine, others, event].includes(h));
    assert.deepEqual(await refs("site", "s2-site-one"), [mine]);
    assert.deepEqual(await refs("event", EVENT), [event]);
    assert.deepEqual([...new Set(await refs("account", CREATOR))], [mine, others, event]);
  });

  test("a picture written another way still shows on the page, so it is found, and the operator is told to look", async () => {
    const odd = (n: string) => /not written as a plain address/.test(n);
    for (const [signed, ref] of [[`${PIC}?x`, PIC], [`../bytes/${PIC.toUpperCase()}`, PIC], [`${PIC}${PIC2}`, PIC], ["blob:x", null], [7, null], [{ a: 1 }, null]] as const) {
      const p = (await actions.previewTakedown("event", EVENT, world({ event: async () => ({ title: "t", creator: CREATOR, imageHash: signed }) }).deps))!;
      assert.deepEqual([p.pictures.map((f) => f.ref), p.notes.filter(odd).length], [ref ? [ref] : [], 1], String(signed));
    }
    for (const none of [undefined, "", "0".repeat(64), PIC, `0x${PIC}`]) {
      const p = (await actions.previewTakedown("event", EVENT, world({ event: async () => ({ title: "t", creator: CREATOR, imageHash: none }) }).deps))!;
      assert.ok(!p.notes.some(odd), String(none));
    }
  });

  test("pressed again: what an earlier press took is never said to be up", async () => {
    const { deps } = world();
    const left = async (picture: string) => { const r = await press(deps, { picture }); return r.ok && [r.picturesLeft, store.getTakedown("event", EVENT)?.about?.picturesLeft]; };
    assert.deepEqual(await left("leave"), [[PIC], [PIC]]);
    assert.deepEqual(await left("down"), [[], undefined], "taken now, and the record no longer says it was left");
    assert.deepEqual(await left("leave"), [[], undefined], "a repeat only adds: it is still refused");
    assert.ok(store.isRefDenied(PIC));
    assert.equal(store.getTakedown("event", EVENT)?.about?.owner, CREATOR);
    store.restoreTakedown("event", EVENT, "op", "next");
    down({ kind: "ref", id: PIC });
    assert.deepEqual(await left("leave"), [[], [PIC]], "another takedown refuses it now; this one did leave it");
    const later = world({ event: async () => ({ title: "t", creator: CREATOR, imageHash: PIC2 }) }).deps;
    const r = await press(later, { picture: "leave" });
    assert.deepEqual([r.ok && r.picturesLeft, r.ok && r.row.about?.picturesLeft], [[PIC2], [PIC, PIC2]], "it shows another one now: the first is still named");
  });

  test("a store that does not answer holds nobody up: it goes on without, and says so", async () => {
    const never = () => new Promise<never>(() => {});
    mock.timers.enable({ apis: ["setTimeout"] });
    try {
      for (const [kind, id, over] of [
        ["event", EVENT, { event: never }], ["site", "s2-site-one", { site: never }], ["account", CREATOR, { creatorEvents: never }],
      ] as const) {
        let p: Awaited<ReturnType<typeof actions.previewTakedown>> | undefined;
        void actions.previewTakedown(kind, id, world(over).deps).then((x) => { p = x; });
        for (let i = 0; i < 20; i++) await Promise.resolve();
        mock.timers.tick(14_999);
        for (let i = 0; i < 20; i++) await Promise.resolve();
        assert.equal(p, undefined, `${kind}: a slow one is still waited for`);
        mock.timers.tick(1);
        for (let i = 0; i < 200 && !p; i++) await Promise.resolve();
        assert.ok(p?.notes.some((n) => /could not be read/.test(n)), kind);
      }
    } finally {
      mock.timers.reset();
    }
  });

  test("a website that cannot be read still comes down, and the preview says its pictures do not", async () => {
    const { deps } = world({ site: async () => { throw new Error("swarm is down"); } });
    const p = (await actions.previewTakedown("site", "s2-site-one", deps))!;
    assert.deepEqual([p.found, p.pictures], [true, []]);
    assert.ok(p.notes.some((n) => /pictures are not listed here and stay up/.test(n)));
    const r = await press(deps, { kind: "site", id: "s2-site-one" });
    assert.ok(r.ok && r.notes.length > 0);
    assert.equal(gate.siteVerdict("s2-site-one"), "removed");
  });

  test("a file named by hand is looked at too: the preview says what shows it, and the code covers what was said", async () => {
    let shows: Array<{ eventId: string; title: string }> = [];
    const { deps } = world({ eventsShowing: async (ref) => (ref === PIC2 ? shows : []) });
    for (const [kind, id, refs] of [["ref", PIC2, []], ["account", CREATOR, [PIC2]], ["event", EVENT, [PIC2]]] as const) {
      shows = [];
      const seen = (await actions.previewTakedown(kind, id, deps, [...refs]))!;
      assert.deepEqual(seen.files, [{ ref: PIC2 }], kind);
      shows = [{ eventId: OTHER, title: "The Real One" }];
      assert.match((await actions.previewTakedown(kind, id, deps, [...refs]))!.files[0].warning ?? "", /The Real One/);
      const r = await press(deps, { kind, id, refs: [...refs], confirm: seen.confirm });
      assert.equal(!r.ok && r.status, 409, `${kind}: somebody else started showing it since`);
    }
    const plain = (await actions.previewTakedown("account", CREATOR, deps))!;
    assert.equal((await press(deps, { kind: "account", id: CREATOR, refs: [PIC2], confirm: plain.confirm })).ok, false, "a file the preview never looked at");
    assert.equal(live().length, 0);
    assert.ok((await press(deps, { kind: "account", id: CREATOR, refs: [PIC2] })).ok);
    assert.ok(store.isRefDenied(PIC2));
  });

  test("a check that could not finish refuses nothing: the same code before and after", async () => {
    let slow = false;
    const { deps } = world({ pictureAt: async () => (slow ? "unreadable" : "picture") });
    const seen = (await actions.previewTakedown("event", EVENT, deps))!;
    slow = true;
    assert.match((await actions.previewTakedown("event", EVENT, deps))!.pictures[0].warning ?? "", /could not be checked/);
    const r = await press(deps, { confirm: seen.confirm });
    assert.deepEqual([r.ok, r.ok && r.picturesLeft], [true, [PIC]]);
  });

  test("something illegal need not be a picture: named by hand it comes down, with the warning first", async () => {
    const { deps } = world({ pictureAt: async () => "other" });
    assert.match((await actions.previewTakedown("ref", PIC2, deps))!.files[0].warning ?? "", /not a picture/);
    assert.ok((await press(deps, { kind: "ref", id: PIC2 })).ok);
    assert.ok(store.isRefDenied(PIC2));
  });

  test("a blocked account's events go on its row; when the list cannot be read the operator is told", async () => {
    const { deps } = world({ creatorEvents: async () => [{ eventId: EVENT, title: "a" }, { eventId: OTHER, title: "b" }] });
    assert.ok((await press(deps, { kind: "account", id: CREATOR })).ok);
    assert.equal(gate.eventVerdict(OTHER), "removed", "no feed-signer record names who made this one");
    const blind = (await actions.previewTakedown("account", CREATOR, world({ creatorEvents: async () => { throw new Error("swarm"); } }).deps))!;
    assert.ok(blind.notes.some((n) => /may stay up/.test(n)));
  });

  test("the preview says when nothing knows the id, and when the record of pages cannot be read", async () => {
    const { deps } = world();
    assert.ok((await actions.previewTakedown("site", "s2-nobody-x", deps))!.notes.some((n) => /Nothing here knows/.test(n)));
    assert.ok(!(await actions.previewTakedown("event", EVENT, deps))!.notes.some((n) => /Nothing here knows|published pages/.test(n)));
    const torn = world({ builds: () => [], pagesUnread: () => true });
    assert.ok((await actions.previewTakedown("site", "s2-site-one", torn.deps))!.notes.some((n) => /published pages cannot be read/.test(n)));
  });

  test("the preview of an event says its words stay in a website's files, and names its organiser's websites only", async () => {
    const said = async (over = {}) => (await actions.previewTakedown("event", EVENT, world(over).deps))!.notes.filter((n) => /until that website is published again/.test(n));
    const [theirs] = await said();
    assert.match(theirs ?? "", /s2-site-one/);
    const [elsewhere] = await said({ builds: () => [{ kind: "site", id: "s2-theirs", owner: "0x" + "77".repeat(20), latestRef: SITE_PAGE, manifest: SITE_FEED }] });
    assert.ok(elsewhere && !elsewhere.includes("s2-theirs"));
  });

  test("the row says where to find what was judged, also when the picture was left up", async () => {
    const { deps } = world();
    assert.ok((await press(deps, { picture: "leave" })).ok);
    assert.deepEqual(store.getTakedown("event", EVENT)?.about, { owner: CREATOR, feedSigner: "0x" + "11".repeat(20), picturesLeft: [PIC] });
  });

  test("the folder cannot be read: told plainly that nothing came down and what is still up", async () => {
    const { w, deps } = world();
    mkdirSync(join(process.cwd(), ".data"), { recursive: true });
    writeFileSync(dir(), "not a folder");
    reload();
    for (const [kind, id] of [["site", "s2-site-one"], ["account", CREATOR], ["ref", PIC], ["event", EVENT]] as const) {
      const r = await press(deps, { kind, id });
      assert.equal(!r.ok && r.status, 503);
      assert.match(!r.ok ? r.error : "", /nothing can be taken down.*STILL UP/s, kind);
    }
    const back = await actions.putBack("site", "s2-site-one", "op", "why", deps, () => false);
    assert.match(!back.ok ? back.error : "", /nothing was changed/);
    assert.deepEqual([w.synced, w.ended, w.rebuilt], [0, [], []]);
  });

  test("its own record cannot be read: that one is down, and it says so", async () => {
    const { deps } = world();
    down();
    writeFileSync(join(dir(), live()[0]), "{ torn");
    reload();
    const r = await press(deps);
    assert.match(!r.ok ? r.error : "", /already down/);
  });

  test("republished between the look and the press: look again, or the new page would stay up unseen", async () => {
    const pages = { latestRef: PAGE };
    const { deps } = world({ builds: () => [{ kind: "event", id: EVENT, owner: CREATOR, latestRef: pages.latestRef, manifest: FEED }] });
    const seen = (await actions.previewTakedown("event", EVENT, deps))!;
    pages.latestRef = SITE_PAGE;
    const r = await press(deps, { confirm: seen.confirm });
    assert.equal(!r.ok && r.status, 409);
    assert.equal(live().length, 0);
  });

  test("one file, already refused with the event that showed it, says so", async () => {
    const { deps } = world();
    assert.equal((await actions.previewTakedown("ref", PIC, deps))!.verdict, "open");
    assert.ok((await press(deps)).ok);
    assert.equal((await actions.previewTakedown("ref", PIC, deps))!.verdict, "removed");
  });

  test("a page's earlier builds come down with it, and nobody else's takedown can name one", async () => {
    const OLD = "0d".repeat(32);
    const { deps } = world({ builds: () => [{ kind: "event", id: EVENT, owner: CREATOR, latestRef: PAGE, past: [OLD], manifest: FEED }] });
    assert.equal((await press(deps, { kind: "ref", id: OLD })).ok, false);
    assert.ok((await press(deps)).ok);
    for (const ref of [OLD, PAGE, FEED]) assert.ok(store.isRefDenied(ref), ref);
  });

  test("the app and somebody else's page cannot be named, by an event or by hand", async () => {
    const theirs = { kind: "site" as const, id: "s2-theirs", owner: "0x" + "77".repeat(20), latestRef: SITE_PAGE, manifest: SITE_FEED };
    const { deps } = world({ builds: () => [theirs] });
    for (const over of [{ refs: [APP] }, { refs: [SITE_PAGE] }, { refs: ["0x" + SITE_FEED.toUpperCase()] }, { kind: "ref" as const, id: APP }, { kind: "ref" as const, id: SITE_PAGE }]) {
      const r = await press(deps, over);
      assert.equal(!r.ok && r.status, 400, JSON.stringify(over));
    }
    assert.equal(live().length, 0);
    assert.ok((await press(deps, { kind: "ref", id: PIC })).ok);
  });

  test("what comes down changed since the preview: pressed on nothing", async () => {
    const { deps } = world();
    const p = (await actions.previewTakedown("event", EVENT, deps))!;
    const swapped: TakedownDeps = { ...deps, event: async () => ({ title: "Big Night", creator: CREATOR, imageHash: "99".repeat(32) }) };
    const r = await press(swapped, { confirm: p.confirm });
    assert.equal(!r.ok && r.status, 409);
    assert.equal(live().length, 0);
  });

  test("refused, with nothing done: no confirm, an old confirm, a made-up reason, a bad address", async () => {
    const { w, deps } = world();
    const p = (await actions.previewTakedown("event", EVENT, deps))!;
    assert.equal((await press(deps, { confirm: "" })).ok, false);
    w.title = "Something else entirely";
    const stale = await press(deps, { confirm: p.confirm });
    assert.deepEqual([stale.ok, !stale.ok && stale.status], [false, 409]);
    for (const over of [{ reason: "because" }, { reason: "decision" }, { refs: ["nope"] }, { id: "x" }]) {
      const r = await press(deps, over);
      assert.equal(!r.ok && r.status, 400, JSON.stringify(over));
    }
    assert.equal(live().length, 0);
    assert.deepEqual([w.expired, w.synced], [[], 0]);
  });

  test("an event nobody can read is still taken down", async () => {
    const { deps } = world({ event: async () => { throw new Error("swarm is down"); }, creatorOf: () => undefined });
    const r = await press(deps, { id: OTHER });
    assert.ok(r.ok);
    assert.equal(gate.eventVerdict(OTHER), "removed");
  });

  test("Stripe down: it is down all the same, health goes red after ten minutes, and the minute job finishes it", async () => {
    const { w, deps } = world();
    w.stripeDown = true;
    const r = await press(deps);
    assert.ok(r.ok && r.row.sessions && !r.row.sessions.done);
    assert.equal(gate.eventVerdict(EVENT), "removed");
    const asked = Date.parse(r.ok ? r.row.sessions!.at : "");
    assert.equal(store.takedownsHealth(asked + 9 * MIN).ok, true);
    assert.deepEqual([store.takedownsHealth(asked + 11 * MIN).ok, store.takedownsHealth(asked + 11 * MIN).unfinished], [false, 1]);
    await actions.finishTakedowns(deps);
    assert.equal(Date.parse(store.getTakedown("event", EVENT)!.sessions!.at), asked, "a retry does not restart the clock");
    reload();
    w.stripeDown = false;
    await actions.finishTakedowns(deps);
    assert.deepEqual(w.expired, [["acct_1", EVENT]], "after a restart too");
    assert.ok(store.takedownsHealth(asked + 11 * MIN).ok);
    await actions.finishTakedowns(deps);
    assert.equal(w.expired.length, 1, "once");
  });

  test("a follow-up step that throws undoes nothing and stops none of the others", async () => {
    const { w, deps } = world({ rebuildList: () => { throw new Error("no"); }, endSends: () => { throw new Error("no"); }, syncGateway: async () => { throw new Error("no"); } });
    const r = await press(deps);
    assert.ok(r.ok && !r.gatewayTold);
    assert.equal(w.expired.length, 1);
    assert.equal(gate.eventVerdict(EVENT), "removed");
  });

  test("put back: the list is rebuilt and the gateway serves its files again; under a blocked account it stays hidden", async () => {
    const { w, deps } = world();
    await press(deps);
    await press(deps, { kind: "account", id: CREATOR });
    w.rebuilt.length = 0;
    const hidden = (id: string) => gate.eventVerdict(id) !== "open";
    const r = await actions.putBack("event", EVENT, "op", "real after all", deps, hidden);
    assert.deepEqual({ ...r, stillRefused: r.ok ? r.stillRefused.sort() : [] }, { ok: true, stillRefused: [FEED, PAGE], stillHidden: true });
    assert.deepEqual([w.rebuilt, w.released], [[EVENT], [PIC]], "the page is still the account's");
    const acc = await actions.putBack("account", CREATOR, "op", "ok", deps, hidden);
    assert.ok(acc.ok);
    assert.equal(gate.eventVerdict(EVENT), "open");
    const twice = await actions.putBack("event", EVENT, "op", "again", deps, hidden);
    assert.equal(!twice.ok && twice.status, 404);
  });
});

describe("the gateway's never-show list", () => {
  const gateway = (theirs: string[] = []) => {
    const g = { set: new Set(theirs), added: [] as string[][], broken: false, setAside: null as string | null };
    const io: DenyGateway = {
      list: async () => { if (g.broken) throw new Error("no gateway"); return { refs: new Set(g.set), setAside: g.setAside }; },
      add: async (refs) => { g.added.push(refs); refs.forEach((r) => g.set.add(r)); },
      remove: async (r) => { if (g.broken) throw new Error("no gateway"); g.set.delete(r); },
    };
    return { g, io };
  };

  test("sends what it lacks, once", async () => {
    down({ refs: [PIC, PAGE] });
    const { g, io } = gateway([PIC]);
    assert.ok(await deny.syncDenied(io));
    assert.ok(await deny.syncDenied(io));
    assert.deepEqual(g.added, [[PAGE]]);
    assert.ok(deny.gatewayDenyHealth().ok);
  });

  test("a long list goes in calls the gateway can take, and all of it", async () => {
    const many = Array.from({ length: 2_001 }, (_, i) => i.toString(16).padStart(64, "0"));
    down({ refs: many });
    const { g, io } = gateway();
    assert.ok(await deny.syncDenied(io));
    assert.deepEqual(g.added.map((a) => a.length), [1_000, 1_000, 1]);
    assert.deepEqual(g.added.flat().sort(), many);
    assert.ok(g.added.every((hashes) => JSON.stringify({ hashes }).length < 100 * 1024));
  });

  test("one refused there and denied by nothing here is reported, never released by itself", async () => {
    const { g, io } = gateway([PIC]);
    await deny.syncDenied(io);
    assert.ok(g.set.has(PIC));
    assert.deepEqual([deny.gatewayDenyHealth().ok, deny.gatewayDenyHealth().extra, deny.gatewayExtras()], [false, 1, [PIC]]);
    assert.deepEqual(await deny.releaseDenied([PIC], io), [PIC]);
    assert.ok(deny.gatewayDenyHealth().ok);
  });

  test("a file a takedown still needs is never released", async () => {
    down({ refs: [PIC] });
    const { g, io } = gateway([PIC]);
    assert.deepEqual(await deny.releaseDenied([PIC], io), []);
    assert.ok(g.set.has(PIC));
  });

  test("a gateway that could not read its own copy: the whole list goes again, and it is red for a day", async () => {
    down({ refs: [PIC] });
    const { g, io } = gateway();
    g.setAside = "/data/never-show.json.unreadable-1";
    assert.ok(await deny.syncDenied(io, 0));
    assert.deepEqual(g.added, [[PIC]]);
    assert.deepEqual([deny.gatewayDenyHealth(MIN).ok, deny.gatewayDenyHealth(MIN).lostItsList], [false, true]);
    await deny.syncDenied(io, 23 * 60 * MIN);
    assert.equal(deny.gatewayDenyHealth(23 * 60 * MIN).ok, false, "the same one is not a new alarm, nor a cleared one");
    await deny.syncDenied(io, 25 * 60 * MIN);
    assert.ok(deny.gatewayDenyHealth(25 * 60 * MIN).ok);
    g.setAside = "/data/never-show.json.unreadable-2";
    await deny.syncDenied(io, 26 * 60 * MIN);
    assert.equal(deny.gatewayDenyHealth(26 * 60 * MIN).ok, false, "another one is");
  });

  test("a gateway whose list is gone altogether says nothing itself: seen by what it no longer has", async () => {
    down({ refs: [PIC] });
    const { g, io } = gateway([PAGE]);
    await deny.syncDenied(io, 0);
    await deny.syncDenied(io, MIN);
    assert.equal(deny.gatewayDenyHealth(MIN).lostItsList, false, "the first time it is sent is no loss");
    g.set.clear();
    await deny.syncDenied(io, 2 * MIN);
    assert.ok(g.set.has(PIC));
    assert.deepEqual([deny.gatewayDenyHealth(3 * MIN).ok, deny.gatewayDenyHealth(3 * MIN).lostItsList], [false, true]);
    await deny.syncDenied(io, 25 * 60 * MIN);
    assert.ok(deny.gatewayDenyHealth(25 * 60 * MIN).ok);
    // Put back and taken down again between two rounds: it was let go on purpose.
    store.restoreTakedown("event", EVENT, "op", "ok");
    await deny.releaseDenied([PIC], io);
    down({ refs: [PIC] });
    await deny.syncDenied(io, 26 * 60 * MIN);
    assert.ok(deny.gatewayDenyHealth(26 * 60 * MIN).ok);
  });

  test("a gateway that does not answer: red after ten minutes, and tried again until it does", async () => {
    down({ refs: [PIC] });
    const { g, io } = gateway();
    g.broken = true;
    assert.equal(await deny.syncDenied(io, 0), false);
    assert.ok(deny.denySyncDue());
    assert.ok(deny.gatewayDenyHealth(9 * MIN).ok);
    assert.equal(deny.gatewayDenyHealth(11 * MIN).ok, false);
    g.broken = false;
    assert.ok(await deny.syncDenied(io, 12 * MIN));
    assert.ok(deny.gatewayDenyHealth(13 * MIN).ok && !deny.denySyncDue());
  });
});
