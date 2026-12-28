/**
 * One file per hold (reservation-store.ts). What must hold for general admission:
 *  - each hold is its own file under general/; a change writes only the holds it touched;
 *  - a refused hold still writes the holds it ended (replace, same browser);
 *  - an unknown supply refuses as SupplyUnknown, never as a number;
 *  - an ended general hold goes at the first sweep, file and all; a seated one is kept;
 *  - a general file that will not load is skipped, counted, health stays green, and it
 *    goes once older than any hold; one carrying seat fields is not a hold we wrote;
 *  - `.tmp` leftovers and the old single file are not read;
 *  - an ended hold stops counting at once (the memoised expiry follows the value);
 *  - a directory that cannot be listed: nothing written, seated paused, health red.
 *
 * The store resolves `.data` against the working directory, so the suite moves first.
 */

import { test, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let store: typeof import("../src/lib/event/reservation-store.js");
let dataDir: string;
let holdsDir: string;
let generalDir: string;
let seatedDir: string;

const EV = "e0000000-0000-4000-8000-0000000007a1";
const SE = "s0000000-0000-4000-8000-0000000007a1";
const min = 60_000;
const at = (ms: number) => new Date(Date.now() + ms).toISOString();
const plenty = async () => 1000;

before(async () => {
  const dir = mkdtempSync(join(tmpdir(), "woco-hold-files-"));
  dataDir = join(dir, ".data");
  holdsDir = join(dataDir, "reservations");
  generalDir = join(holdsDir, "general");
  seatedDir = join(holdsDir, "seated");
  mkdirSync(dataDir);
  process.chdir(dir);
  store = await import("../src/lib/event/reservation-store.js");
});

beforeEach(() => {
  rmSync(holdsDir, { recursive: true, force: true });
  rmSync(join(dataDir, "reservations.json"), { force: true });
  store.__resetReservationsForTests();
});

let seq = 0;
const reserve = (opts: { qty?: number; key?: string; replace?: string; supply?: () => Promise<number | null>; resale?: boolean } = {}) =>
  store.reserve(EV, SE, opts.qty ?? 1, opts.supply ?? plenty, 30, opts.replace, opts.key ?? `client-key-${++seq}`, `203.0.113.${seq % 250}`, opts.resale ? { pool: "resale", expireSession: async () => "expired" } : undefined);

const fileOf = (id: string) => join(generalDir, `${id}.json`);
const onDisk = (id: string) => JSON.parse(readFileSync(fileOf(id), "utf-8"));
const general = (id: string, over: Record<string, unknown> = {}) => ({
  id, eventId: EV, seriesId: SE, quantity: 1, createdAt: at(-1 * min), expiresAt: at(9 * min), ...over,
});

test("each hold is its own file under general/; ending one rewrites only its file", async () => {
  const a = await reserve();
  const b = await reserve();
  assert.ok(a.ok && b.ok);
  assert.deepEqual(readdirSync(generalDir).sort(), [`${a.reservation.id}.json`, `${b.reservation.id}.json`].sort());
  const bBefore = readFileSync(fileOf(b.reservation.id), "utf-8");
  store.release(a.reservation.id);
  assert.ok(Date.parse(onDisk(a.reservation.id).expiresAt) <= Date.now());
  assert.equal(readFileSync(fileOf(b.reservation.id), "utf-8"), bBefore);
});

test("a refused hold still writes the holds it ended", async () => {
  const first = await reserve({ key: "same-browser" });
  assert.ok(first.ok);
  const refused = await reserve({ key: "same-browser", qty: 2, supply: async () => 1 });
  assert.equal(refused.ok, false);
  assert.ok(Date.parse(onDisk(first.reservation.id).expiresAt) <= Date.now(), "the replaced hold is ended on disk too");
  const again = await reserve({ key: "other-browser" });
  assert.ok(again.ok);
  const replaced = await reserve({ key: "other-browser", replace: again.reservation.id, qty: 3, supply: async () => null });
  assert.deepEqual(replaced, { ok: false, error: "SupplyUnknown" });
  assert.ok(Date.parse(onDisk(again.reservation.id).expiresAt) <= Date.now());
});

test("an unknown supply refuses as SupplyUnknown and holds nothing", async () => {
  const r = await reserve({ supply: async () => null });
  assert.deepEqual(r, { ok: false, error: "SupplyUnknown" });
  assert.equal(store.heldFor(EV, SE, "own"), 0);
  assert.equal(existsSync(generalDir) ? readdirSync(generalDir).length : 0, 0);
});

test("an ended general hold goes at the first sweep, file and all; a seated one is kept", async () => {
  const live = await reserve();
  const done = await reserve();
  assert.ok(live.ok && done.ok);
  store.release(done.reservation.id);
  mkdirSync(seatedDir, { recursive: true });
  const seated = { ...general("seated-1"), expiresAt: at(-1 * min), seats: [3], planDigest: `0x${"5a".repeat(32)}` };
  writeFileSync(join(seatedDir, "seated-1.json"), JSON.stringify(seated));
  store.__resetReservationsForTests();
  await store.__sweepForTests();
  assert.equal(store.getReservation(done.reservation.id), null);
  assert.equal(existsSync(fileOf(done.reservation.id)), false);
  assert.ok(store.getReservation(live.reservation.id));
  assert.ok(existsSync(fileOf(live.reservation.id)));
  assert.ok(store.getReservation("seated-1"), "a seated hold is read for an hour after it ends");
  assert.ok(existsSync(join(seatedDir, "seated-1.json")));
});

test("a payment page that ran out with no word from Stripe: its hold is kept three days, and no longer", async () => {
  const checkout = { sessionId: "cs_1", account: "acct_1", expiresAt: at(-10 * min), sessions: 1 }, ended = { expiresAt: at(-5 * min), pool: "resale" };
  mkdirSync(generalDir, { recursive: true });
  const kept = { a: { checkout, ...ended } };
  const gone = { b: ended, c: { checkout: { ...checkout, closed: true }, ...ended }, d: { checkout, ...ended, releasedBy: "session-expired" }, e: { checkout, expiresAt: at(-store.UNANSWERED_KEEP_MS - min), pool: "resale" } };
  for (const [id, over] of Object.entries({ ...kept, ...gone })) writeFileSync(fileOf(id), JSON.stringify(general(id, over)));
  await store.__sweepForTests();
  assert.deepEqual(["a", "b", "c", "d", "e"].filter((id) => store.getReservation(id)), ["a"]);
  assert.deepEqual([store.heldFor(EV, SE, "resale"), store.holdsOnReturns(EV, SE).seats], [1, 1], "it may have been paid");
  await store.askUnanswered(async () => "expired", { eventId: EV, seriesId: "another-type" });
  assert.equal(store.heldFor(EV, SE, "resale"), 1, "only the ticket type asked about");
  await store.askUnanswered(async () => "expired", { eventId: EV, seriesId: SE });
  assert.deepEqual([store.heldFor(EV, SE, "resale"), store.holdsOnReturns(EV, SE).seats], [0, 0]);
});

test("a page that ran out and WAS paid: its ticket stays its buyer's until the order is done, and Stripe is not asked again", async () => {
  const [id] = await paying(1);
  store.getReservation(id!);
  let asked = 0;
  assert.equal(await store.releasePayingHold(id!, async () => (asked++, "complete")), "paid");
  store.__resetReservationsForTests(); // On disk too.
  assert.equal(await store.releasePayingHold(id!, async () => (asked++, "expired")), "paid");
  assert.deepEqual([asked, store.isHeld(id!), store.releaseForExpiredSession("cs_other")], [1, true, false]);
  store.consume(id!, "cs_0");
  assert.equal(store.heldFor(EV, SE, "own"), 0);
});

test("a paid order that came to nothing lets its hold go; one for a page since replaced leaves the hold alone", async () => {
  const [id] = await paying(1);
  store.markPaid("cs_0", true);
  store.endPaid("cs_elsewhere");
  assert.equal(store.isHeld(id!), true);
  store.endPaid("cs_0");
  assert.equal(store.isHeld(id!), false);
  const [other] = await paying(1);
  assert.equal(store.consume(other!, "cs_old_page"), null);
  store.holdFilled(other!, 1, "cs_old_page");
  assert.equal(store.heldFor(EV, SE, "resale"), 1);
});

test("a page with no hold that could not be closed is tried again each minute until it is", async () => {
  const c = { sessionId: "cs_orphan", account: "acct_1", expiresAt: at(30 * min), sessions: 1 };
  const said: string[] = [];
  store.noteOrphanPage(c);
  for (const answer of ["error", "expired", "expired"] as const) await store.tidyPages(async (x) => (said.push(x.sessionId), answer));
  assert.deepEqual(said, ["cs_orphan", "cs_orphan"]);
});

test("one that has run out by itself is forgotten, unasked", async () => {
  let asked = 0;
  store.noteOrphanPage({ sessionId: "cs_old", account: "acct_1", expiresAt: at(-min), sessions: 1 });
  await store.tidyPages(async () => (asked++, "error"));
  assert.equal(asked, 0);
});

test("one organiser's Stripe account refuses everything: every other's pages are still asked about", async () => {
  mkdirSync(generalDir, { recursive: true });
  const late = (id: string, account: string) => writeFileSync(fileOf(id), JSON.stringify(general(id, { checkout: { sessionId: `cs_${id}`, account, expiresAt: at(-10 * min), sessions: 1 }, expiresAt: at(-5 * min) })));
  for (let i = 0; i < 40; i++) late(`a${i}`, `acct_gone${i % 8}`);
  late("z", "acct_fine");
  await store.tidyPages(async (c) => (c.account === "acct_fine" ? "expired" : "error"));
  assert.deepEqual([store.isHeld("z"), store.heldFor(EV, SE, "own")], [false, 40]);
});

test("a hold that ended never comes back: not by its page being closed for the next, nor by that next page", async () => {
  const [id] = await paying(1);
  assert.equal(await store.releasePayingHold(id!, async () => "expired"), "released");
  store.markCheckoutClosed(id!, "cs_0");
  assert.equal(store.isHeld(id!), false);
  assert.equal(store.bindCheckout(id!, "cs_0", { sessionId: "cs_next", account: "acct_1", expiresAtMs: Date.now() + 30 * min }), false);
});

test("a hold that was paid gets no other page", async () => {
  const [id] = await paying(1);
  store.markPaid("cs_0");
  assert.equal(store.bindCheckout(id!, "cs_0", { sessionId: "cs_next", account: "acct_1", expiresAtMs: Date.now() + 30 * min }), false);
});

test("health: red while a page nobody answered for, or a payment nobody took up, keeps a ticket off sale", async () => {
  mkdirSync(generalDir, { recursive: true });
  const page = (over: Record<string, unknown>) => ({ checkout: { sessionId: "cs_1", account: "acct_1", expiresAt: at(-60 * min), sessions: 1, ...over }, expiresAt: at(-55 * min) });
  const seen = (over: Record<string, unknown>) => {
    writeFileSync(fileOf("a"), JSON.stringify(general("a", page(over))));
    store.__resetReservationsForTests();
    const h = store.reservationsHealth();
    return [h.ok, h.general.unanswered, h.general.paidWaiting];
  };
  assert.deepEqual(seen({}), [false, 1, 0]);
  assert.deepEqual(seen({ paid: { at: at(-40 * min) } }), [false, 0, 1]);
  assert.deepEqual(seen({ paid: { at: at(-5 * min) } }), [true, 0, 0], "the news is on its way");
  assert.deepEqual(seen({ paid: { at: at(-5 * min), minting: true } }), [true, 0, 0]);
});

test("payment pages that ran out with no word: all are asked about, but not one after another while Stripe is down", async () => {
  mkdirSync(generalDir, { recursive: true });
  for (let i = 0; i < 12; i++) writeFileSync(fileOf(`h${i}`), JSON.stringify(general(`h${i}`, { checkout: { sessionId: `cs_${i}`, account: "acct_1", expiresAt: at(-10 * min), sessions: 1 }, expiresAt: at(-5 * min), pool: "resale" })));
  let asked = 0;
  await store.askUnanswered(async () => (asked++, "error"));
  assert.deepEqual([asked, store.holdsOnReturns(EV, SE).seats], [5, 12]);
  await store.askUnanswered(async () => "expired");
  assert.equal(store.holdsOnReturns(EV, SE).seats, 0);
});

test("a hold that ran out unanswered is not replaced before Stripe is asked", async () => {
  const ended = at(-60 * min);
  mkdirSync(generalDir, { recursive: true });
  writeFileSync(fileOf("a"), JSON.stringify(general("a", { checkout: { sessionId: "cs_1", account: "acct_1", expiresAt: at(-65 * min), sessions: 1 }, expiresAt: ended })));
  assert.deepEqual(await reserve({ replace: "a" }), { ok: false, error: "SupplyUnknown" }, "no way to ask was given");
  assert.equal(store.getReservation("a")!.expiresAt, ended);
  const pages = (said: "error" | "expired") => ({ pool: "own" as const, expireSession: async () => said });
  const again = (said: "error" | "expired") => store.reserve(EV, SE, 1, async () => 100, 100, "a", undefined, undefined, pages(said));
  assert.deepEqual(await again("error"), { ok: false, error: "SupplyUnknown" });
  assert.equal((await again("expired")).ok, true);
  assert.equal(store.getReservation("a")!.releasedBy, "replaced");
});

test("a general file that will not load is skipped, counted, green, and goes once older than any hold", async () => {
  mkdirSync(generalDir, { recursive: true });
  const old = join(generalDir, "old-bad.json");
  const fresh = join(generalDir, "fresh-bad.json");
  writeFileSync(old, "");
  writeFileSync(fresh, "{");
  const longAgo = (Date.now() - 2 * store.RESERVATION_TTL_MS) / 1000;
  utimesSync(old, longAgo, longAgo);
  store.__resetReservationsForTests();
  const h = store.reservationsHealth();
  assert.equal(h.ok, true);
  assert.equal(h.unreadable, undefined);
  assert.deepEqual(h.unreadableFiles, { seated: 0, general: 2 });
  assert.equal(store.reservationsPersisting(), true, "seated sales are not paused by a general file");
  await store.__sweepForTests();
  assert.equal(existsSync(old), false);
  assert.equal(readFileSync(fresh, "utf-8"), "{", "younger than a hold: left alone");
  assert.equal(store.reservationsHealth().unreadableFiles.general, 1);
});

test("a general file carrying seat fields is not a hold we wrote: skipped, seated sales unaffected", () => {
  mkdirSync(generalDir, { recursive: true });
  writeFileSync(fileOf("with-seats"), JSON.stringify(general("with-seats", { seats: [4] })));
  store.__resetReservationsForTests();
  assert.equal(store.getReservation("with-seats"), null);
  assert.deepEqual(store.heldSeatsFor(EV, SE), []);
  assert.equal(store.reservationsPersisting(), true);
});

test("leftovers of a crashed write and the old single file are not read", () => {
  mkdirSync(generalDir, { recursive: true });
  writeFileSync(join(generalDir, "tmp-left.json.tmp"), JSON.stringify(general("tmp-left")));
  writeFileSync(join(dataDir, "reservations.json"), JSON.stringify([general("legacy", { quantity: 4 })]));
  store.__resetReservationsForTests();
  assert.equal(store.heldFor(EV, SE, "own"), 0);
  assert.equal(store.getReservation("legacy"), null);
  assert.ok(existsSync(join(dataDir, "reservations.json")), "left where it is");
});

test("an ended hold stops counting at once: the memoised expiry follows the value", async () => {
  const r = await reserve({ qty: 3 });
  assert.ok(r.ok);
  assert.equal(store.heldFor(EV, SE, "own"), 3);
  store.release(r.reservation.id);
  assert.equal(store.heldFor(EV, SE, "own"), 0);
});

test("holds loaded from disk are found by browser and by address; a dropped one is not", async () => {
  const ip = "198.51.100.77";
  const a = await store.reserve(EV, SE, 2, plenty, 3, undefined, "browser-a", ip);
  assert.ok(a.ok);
  store.__resetReservationsForTests(); // a restart: everything comes back from the files
  const again = await store.reserve(EV, SE, 2, plenty, 3, undefined, "browser-a", ip);
  assert.ok(again.ok && again.reused, "the same browser gets its loaded hold back");
  assert.equal(again.reservation.id, a.reservation.id);
  assert.deepEqual(store.heldSeatsByIp(ip, EV), { firm: 2, all: 2 });
  const capped = await store.reserve(EV, SE, 2, plenty, 3, undefined, "browser-b", ip);
  assert.deepEqual(capped, { ok: false, error: "IpCapExceeded" }, "the loaded hold counts against its address");
  store.release(a.reservation.id);
  await store.__sweepForTests();
  assert.equal(store.getReservation(a.reservation.id), null);
  assert.deepEqual(store.heldSeatsByIp(ip, EV), { firm: 0, all: 0 });
  const b = await store.reserve(EV, SE, 2, plenty, 3, undefined, "browser-a", ip);
  assert.ok(b.ok && !b.reused, "a dropped hold is never handed back");
  assert.notEqual(b.reservation.id, a.reservation.id);
});

test("a directory that cannot be listed: nothing written or removed, seated sales paused, health red", async (t) => {
  if (process.getuid?.() === 0) return t.skip("root reads a 000 directory");
  mkdirSync(generalDir, { recursive: true });
  writeFileSync(fileOf("kept"), JSON.stringify(general("kept", { expiresAt: at(-2 * min) })));
  chmodSync(generalDir, 0o000);
  try {
    store.__resetReservationsForTests();
    assert.equal(store.reservationsPersisting(), false);
    const h = store.reservationsHealth();
    assert.equal(h.ok, false);
    assert.ok(h.unreadable);
    const r = await reserve();
    assert.ok(r.ok, "general admission keeps working in memory");
    await store.__sweepForTests();
  } finally {
    chmodSync(generalDir, 0o700);
  }
  assert.deepEqual(readdirSync(generalDir), ["kept.json"]);
});

test("a hold on its payment page comes back after a restart, still bound to it", async () => {
  const r = await reserve({ resale: true });
  assert.ok(r.ok);
  const ends = Date.now() + 30 * min;
  assert.equal(store.bindCheckout(r.reservation.id, null, { sessionId: "cs_1", account: "acct_1", expiresAtMs: ends }), true);
  store.__resetReservationsForTests();
  assert.equal(store.isHeld(r.reservation.id), true);
  assert.equal(store.getReservation(r.reservation.id)!.checkout?.sessionId, "cs_1");
  const shut: string[] = [];
  assert.equal(await store.trimHolds(EV, SE, () => 0, async (c) => { shut.push(c.sessionId); return "expired"; }), 1);
  store.__resetReservationsForTests();
  assert.deepEqual([shut, store.isHeld(r.reservation.id)], [["cs_1"], false], "and one that ended stays ended");
  assert.equal(store.reservationsHealth().unreadableFiles.general, 0, "and is not taken for a damaged file");
});

test("who came first is the same after a restart", () => {
  mkdirSync(generalDir, { recursive: true });
  // Named so that the directory lists them the wrong way round.
  const ids = ["z-first", "m-second", "a-third"];
  ids.forEach((id, i) => writeFileSync(fileOf(id), JSON.stringify({ ...general(id), createdAt: at(i - 5) })));
  store.__resetReservationsForTests();
  assert.deepEqual(ids.map((id) => store.heldBefore(EV, SE, "own", id)), [0, 1, 2]);
});

/** Holds with a payment page each. */
const paying = async (n: number, resale = true) => {
  const ids: string[] = [];
  for (let i = 0; i < n; i++) {
    const r = await reserve({ resale });
    assert.ok(r.ok);
    store.bindCheckout(r.reservation.id, null, { sessionId: `cs_${i}`, account: "acct_1", expiresAtMs: Date.now() + 30 * min });
    ids.push(r.reservation.id);
  }
  return ids;
};

test("the newest turns out paid: it keeps its ticket and the next newest goes", async () => {
  const ids = await paying(3);
  await store.trimHolds(EV, SE, () => 2, async (c) => (c.sessionId === "cs_2" ? "complete" : "expired"));
  assert.deepEqual(ids.map((id) => store.isHeld(id)), [true, false, true]);
});

test("the newest is already known to be paid: the next newest goes in its place", async () => {
  const ids = await paying(3);
  store.markPaid("cs_2");
  assert.equal(await store.trimHolds(EV, SE, () => 2, async () => "expired"), 1);
  assert.deepEqual(ids.map((id) => store.isHeld(id)), [true, false, true]);
});

test("a sale that died half way keeps its ticket through a restart, twenty minutes and no longer; one only paid keeps it", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const [dead, waiting] = await paying(2, false);
  store.markPaid("cs_0");
  store.markPaid("cs_0", true);
  store.markPaid("cs_1");
  store.__resetReservationsForTests();
  t.mock.timers.tick(19 * min);
  assert.deepEqual([store.isHeld(dead!), store.isHeld(waiting!)], [true, true]);
  t.mock.timers.tick(2 * min);
  assert.deepEqual([store.isHeld(dead!), store.isHeld(waiting!)], [false, true]);
});

test("a listed ticket is gone: no page for the organiser's own is closed for it", async () => {
  const [plain] = await paying(1, false);
  assert.equal(await store.trimHolds(EV, SE, () => 0, async () => "expired"), 0);
  assert.equal(store.isHeld(plain!), true);
});

test("one listed ticket and one buyer of each kind: nobody is closed; the listed one gone, only its own buyer is", async () => {
  const [resale] = await paying(1);
  const [own] = await paying(1, false);
  assert.equal(await store.trimHolds(EV, SE, () => 1, async () => "expired"), 0);
  assert.equal(await store.trimHolds(EV, SE, () => 0, async () => "expired"), 1);
  assert.deepEqual([store.isHeld(resale!), store.isHeld(own!)], [false, true]);
});

test("the two stocks are counted apart, first come first served within each, and the same after a restart", async () => {
  const ids: string[] = [];
  for (const resale of [false, true, false, true]) {
    const r = await reserve({ resale, qty: resale ? 2 : 1 });
    assert.ok(r.ok);
    ids.push(r.reservation.id);
    await new Promise((f) => setTimeout(f, 3)); // Their order after a restart is by the clock.
  }
  for (const when of ["now", "after a restart"]) {
    assert.deepEqual([store.heldFor(EV, SE, "own"), store.heldFor(EV, SE, "resale"), store.heldFor(EV, SE, "both")], [2, 4, 6], when);
    assert.deepEqual([store.heldBefore(EV, SE, "own", ids[2]!), store.heldBefore(EV, SE, "resale", ids[3]!)], [1, 2], when);
    assert.equal(store.holdsOnReturns(EV, SE).seats, 4, when);
    store.__resetReservationsForTests();
  }
  assert.equal(onDisk(ids[0]!).pool, undefined, "an ordinary hold's file is as it always was");
  assert.equal(onDisk(ids[1]!).pool, "resale");
});

test("a full stock of one kind refuses nobody the other", async () => {
  assert.ok((await reserve({ supply: async () => 1 })).ok);
  assert.equal((await reserve({ supply: async () => 1 })).ok, false);
  assert.ok((await reserve({ resale: true, supply: async () => 1 })).ok);
  assert.equal((await reserve({ resale: true, supply: async () => 1 })).ok, false);
});

test("one browser, a hold of each kind: neither replaces the other, by its key or by naming it", async () => {
  const own = await reserve({ key: "one-browser" }), resale = await reserve({ key: "one-browser", resale: true });
  assert.ok(own.ok && resale.ok);
  assert.notEqual(own.reservation.id, resale.reservation.id);
  const more = await reserve({ key: "one-browser", resale: true, qty: 2, replace: own.reservation.id });
  assert.ok(more.ok);
  assert.deepEqual([own, resale, more].map((r) => r.ok && store.isHeld(r.reservation.id)), [true, false, true], "its own kind's only");
  const same = await reserve({ key: "one-browser" });
  assert.ok(same.ok && same.reused && same.reservation.id === own.reservation.id);
});

test("a hold's file that names a stock there is not is no hold, and stops nothing else", () => {
  mkdirSync(generalDir, { recursive: true });
  for (const [i, pool] of ["own", "x", 1, null].entries()) writeFileSync(fileOf(`bad${i}`), JSON.stringify(general(`bad${i}`, { pool })));
  writeFileSync(fileOf("good"), JSON.stringify(general("good", { pool: "resale" })));
  store.__resetReservationsForTests();
  assert.deepEqual([store.heldFor(EV, SE, "both"), store.heldFor(EV, SE, "resale")], [1, 1]);
  assert.equal(store.reservationsHealth().unreadableFiles.general, 4);
});

test("Stripe slow or down: nobody else's hold waits for it, and nothing is let go", async () => {
  const ids = await paying(2);
  let answer!: (v: "error") => void;
  const trimming = store.trimHolds(EV, SE, () => 1, () => new Promise((r) => (answer = r)));
  const other = await Promise.race([reserve(), new Promise((r) => setTimeout(() => r("waited"), 300))]);
  assert.notEqual(other, "waited");
  answer("error");
  assert.equal(await trimming, 0);
  assert.deepEqual(ids.map((id) => store.isHeld(id)), [true, true]);
});

test("a paid hold does not count the tickets a seller gave it", async () => {
  const r = await reserve({ qty: 3 }), next = await reserve();
  assert.ok(r.ok && next.ok);
  store.holdFilled(r.reservation.id, 2);
  assert.deepEqual([store.heldFor(EV, SE, "own"), store.heldBefore(EV, SE, "own", next.reservation.id)], [2, 1]);
  store.holdFilled(r.reservation.id, 0);
  assert.equal(store.heldFor(EV, SE, "own"), 4, "given up again");
});

test("a new page opened while the old one was being closed is closed as well", async () => {
  const [id] = await paying(1);
  const shut: string[] = [];
  await store.trimHolds(EV, SE, () => 0, async (c) => {
    shut.push(c.sessionId);
    if (c.sessionId === "cs_0") store.bindCheckout(id!, "cs_0", { sessionId: "cs_new", account: "acct_1", expiresAtMs: Date.now() + 30 * min });
    return "expired";
  });
  assert.deepEqual([shut, store.isHeld(id!)], [["cs_0", "cs_new"], false]);
});

test("a restart forgets what a seller's ticket covered: the hold counts whole", async () => {
  const r = await reserve({ qty: 2 });
  assert.ok(r.ok);
  store.holdFilled(r.reservation.id, 1);
  store.__resetReservationsForTests();
  assert.equal(store.heldFor(EV, SE, "own"), 2);
});

test("what a capacity cut must leave room for: the holds on the stock asked about, and when the last of them ends", async () => {
  mkdirSync(generalDir, { recursive: true });
  for (const [id, over] of Object.entries({ a: { quantity: 2 }, b: { quantity: 3, pool: "resale", expiresAt: at(20 * min) }, c: { expiresAt: at(-min) } })) writeFileSync(fileOf(id), JSON.stringify(general(id, over)));
  store.__resetReservationsForTests();
  const ends = (id: string) => Date.parse(onDisk(id).expiresAt);
  assert.deepEqual([store.holdsFor(EV, SE, "own"), store.holdsFor(EV, SE, "resale")], [{ held: 2, expiresBy: ends("a") }, { held: 3, expiresBy: ends("b") }]);
  const { liveLedger2RelayDeps } = await import("../src/lib/event/ledger2-relay-live.js");
  assert.equal(liveLedger2RelayDeps.holds(EV, SE).held, 2, "the organiser's own only");
});
