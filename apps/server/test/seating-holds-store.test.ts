/**
 * Allocated seating S4: seated holds in the reservation store (docs/SEATING.md "Selling a
 * seat"; Fable S4 consult Q1-Q3, Q7). What must hold:
 *  - nobody else's live hold names a seat; the same browser asking for the same seats gets
 *    its hold back unchanged; its other holds end first, an open Stripe page closed at
 *    Stripe before its seats return ("complete" = a sale, kept; Stripe unreachable = 503);
 *  - a hold has at most one payable session, bound in one synchronous step, and runs to that
 *    session's expiry plus the grace;
 *  - fulfilment claims only the hold its session was made from, keeps it in force while it
 *    mints (bounded), and takes an expired one only if nobody else held or bought its seats;
 *  - `checkout.session.expired` ends only the hold waiting on that session;
 *  - a file that exists but cannot be read is never overwritten and pauses seated sales.
 *
 * The store resolves `.data` against the working directory, so the suite moves first.
 */

import { test, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let store: typeof import("../src/lib/event/reservation-store.js");
/** `.data/reservations`: one file per hold, seated holds under `seated/`. */
let holdsDir: string;
let seatedDir: string;

const EV = "e0000000-0000-4000-8000-0000000005e4";
const SE = "s0000000-0000-4000-8000-0000000005e4";
const DIGEST = `0x${"5a".repeat(32)}`;
const min = 60_000;
const at = (ms: number) => new Date(Date.now() + ms).toISOString();

before(async () => {
  const dir = mkdtempSync(join(tmpdir(), "woco-seated-holds-"));
  mkdirSync(join(dir, ".data"));
  holdsDir = join(dir, ".data", "reservations");
  seatedDir = join(holdsDir, "seated");
  process.chdir(dir);
  store = await import("../src/lib/event/reservation-store.js");
});

beforeEach(() => {
  rmSync(holdsDir, { recursive: true, force: true });
  store.__resetReservationsForTests();
});

const info = (seats: number[]) => seats.map((k) => ({ band: "b1", bandName: "Stalls", label: `Stalls, Row A, seat ${k}`, priceMinor: 2200 }));
const verifyOk = (seats: number[], remaining = 50) => async () => ({ ok: true as const, remaining, seats: info(seats) });
const neverExpire = async () => { throw new Error("no session should be closed here"); };

function hold(seats: number[], over: Partial<Parameters<typeof store.reserveSeats>[0]> = {}) {
  return store.reserveSeats({
    eventId: EV, seriesId: SE, seats, planDigest: DIGEST, perIpSeatCap: 30,
    clientKey: "buyer-a-key", ip: "203.0.113.1", verify: verifyOk(seats), expireSession: neverExpire, ...over,
  });
}

/** Persist seated records, one file each, then reload the store from them (how time-shifted state is set up). */
function seed(records: Array<{ id: string }>): void {
  rmSync(holdsDir, { recursive: true, force: true });
  mkdirSync(seatedDir, { recursive: true });
  for (const r of records) writeFileSync(join(seatedDir, `${r.id}.json`), JSON.stringify(r));
  store.__resetReservationsForTests();
}

/** Every seated hold as the store last wrote it. */
function onDisk(): Array<Record<string, any>> {
  return readdirSync(seatedDir).filter((n) => n.endsWith(".json")).map((n) => JSON.parse(readFileSync(join(seatedDir, n), "utf-8")));
}

const seatedRecord = (id: string, seats: number[], over: Record<string, unknown> = {}) => ({
  id, eventId: EV, seriesId: SE, quantity: seats.length, createdAt: at(-2 * min), expiresAt: at(8 * min),
  seats, planDigest: DIGEST, seatInfo: info(seats), clientKey: `key-${id}`, ...over,
});

test("a seat in someone else's live hold is a conflict; free ones are held", async () => {
  const a = await hold([3, 4]);
  assert.ok(a.ok);
  const b = await hold([4, 5], { clientKey: "buyer-b-key", ip: "203.0.113.2" });
  assert.ok(!b.ok);
  assert.equal(b.status, 409);
  assert.deepEqual(b.conflicts, [4]);
  const c = await hold([5, 6], { clientKey: "buyer-b-key", ip: "203.0.113.2" });
  assert.ok(c.ok);
  assert.deepEqual(store.heldSeatsFor(EV, SE), [3, 4, 5, 6]);
});

test("the same browser asking for the same seats gets its hold back, clock unchanged", async () => {
  const a = await hold([3, 4]);
  assert.ok(a.ok);
  const again = await hold([3, 4], { verify: async () => { throw new Error("no read for a reused hold"); } });
  assert.ok(again.ok);
  assert.equal(again.reused, true);
  assert.equal(again.reservation.id, a.reservation.id);
  assert.equal(again.reservation.expiresAt, a.reservation.expiresAt);
});

test("other seats from the same browser end its earlier hold first", async () => {
  const a = await hold([3, 4]);
  assert.ok(a.ok);
  const b = await hold([4, 9]);
  assert.ok(b.ok, "its own earlier hold does not conflict");
  assert.deepEqual(store.heldSeatsFor(EV, SE), [4, 9]);
  assert.equal(store.getReservation(a.reservation.id)!.releasedBy, "replaced");
});

test("an earlier hold with a Stripe page open is closed at Stripe before its seats return", async () => {
  seed([seatedRecord("paying", [3, 4], { clientKey: "buyer-a-key", checkout: { sessionId: "cs_test_1", account: "acct_1", expiresAt: at(30 * min), sessions: 1 } })]);
  const closed: string[] = [];
  const ok = await hold([7], { expireSession: async (c) => { closed.push(c.sessionId); return "expired"; } });
  assert.ok(ok.ok);
  assert.deepEqual(closed, ["cs_test_1"]);
  assert.deepEqual(store.heldSeatsFor(EV, SE), [7]);
});

test("Stripe says the earlier page was paid: that order stands, and stays held", async () => {
  seed([seatedRecord("paying", [3, 4], { clientKey: "buyer-a-key", checkout: { sessionId: "cs_test_1", account: "acct_1", expiresAt: at(30 * min), sessions: 1 } })]);
  const ok = await hold([7], { expireSession: async () => "complete" });
  assert.ok(ok.ok);
  assert.deepEqual(store.heldSeatsFor(EV, SE), [3, 4, 7]);
});

test("Stripe unreachable: nothing is released and the new hold is refused with 503", async () => {
  seed([seatedRecord("paying", [3, 4], { clientKey: "buyer-a-key", checkout: { sessionId: "cs_test_1", account: "acct_1", expiresAt: at(30 * min), sessions: 1 } })]);
  const r = await hold([7], { expireSession: async () => "error" });
  assert.ok(!r.ok);
  assert.equal(r.status, 503);
  assert.deepEqual(store.heldSeatsFor(EV, SE), [3, 4]);
});

test("a newer session bound while Stripe closed the old one keeps the hold: it can still be paid", async () => {
  seed([seatedRecord("paying", [3, 4], { clientKey: "buyer-a-key", checkout: { sessionId: "cs_old", account: "acct_1", expiresAt: at(30 * min), sessions: 1 } })]);
  const rebind = async () => {
    // A checkout for the same hold binds its new session while this call is out at Stripe.
    assert.ok(store.bindCheckout("paying", "cs_old", { sessionId: "cs_new", account: "acct_1", expiresAtMs: Date.now() + 32 * min }));
    return "expired" as const;
  };
  const r = await hold([7], { expireSession: rebind });
  assert.ok(!r.ok);
  assert.equal(r.status, 503);
  assert.deepEqual(store.heldSeatsFor(EV, SE), [3, 4]);
  seed([seatedRecord("paying2", [5], { checkout: { sessionId: "cs_old2", account: "acct_1", expiresAt: at(30 * min), sessions: 1 } })]);
  const out = await store.releasePayingHold("paying2", async () => {
    store.bindCheckout("paying2", "cs_old2", { sessionId: "cs_new2", account: "acct_1", expiresAtMs: Date.now() + 32 * min });
    return "expired";
  });
  assert.equal(out, "error");
  assert.deepEqual(store.heldSeatsFor(EV, SE), [5]);
});

test("the count must fit what the chain has left less what others hold; the IP cap counts seats", async () => {
  assert.ok((await hold([1, 2], { clientKey: "other-key", ip: "198.51.100.9" })).ok);
  const tooMany = await hold([5, 6, 7], { verify: verifyOk([5, 6, 7], 4) });
  assert.ok(!tooMany.ok);
  assert.equal(tooMany.available, 2);
  const capped = await hold([5, 6, 7], { perIpSeatCap: 2 });
  assert.ok(!capped.ok);
  assert.equal(capped.status, 429);
});

test("a refusal from the plan/chain checks is passed through, and holds nothing", async () => {
  const r = await hold([5], { verify: async () => ({ ok: false, status: 409, error: "taken", conflicts: [5] }) });
  assert.ok(!r.ok);
  assert.deepEqual(r.conflicts, [5]);
  assert.deepEqual(store.heldSeatsFor(EV, SE), []);
});

test("one payable session per hold: bound in one step, clock to session expiry + grace, at most 3", async () => {
  const a = await hold([3]);
  assert.ok(a.ok);
  const id = a.reservation.id;
  const exp1 = Date.now() + 32 * min;
  assert.ok(store.bindCheckout(id, null, { sessionId: "cs_test_a", account: "acct_1", expiresAtMs: exp1 }));
  assert.equal(Date.parse(store.getReservation(id)!.expiresAt), exp1 + store.SEATED_HOLD_GRACE_MS);
  // A caller that did not close the bound session cannot bind over it.
  assert.ok(!store.bindCheckout(id, null, { sessionId: "cs_test_x", account: "acct_1", expiresAtMs: exp1 }));
  assert.ok(store.bindCheckout(id, "cs_test_a", { sessionId: "cs_test_b", account: "acct_1", expiresAtMs: exp1 }));
  assert.ok(store.bindCheckout(id, "cs_test_b", { sessionId: "cs_test_c", account: "acct_1", expiresAtMs: exp1 }));
  assert.ok(!store.bindCheckout(id, "cs_test_c", { sessionId: "cs_test_d", account: "acct_1", expiresAtMs: exp1 }), "a fourth is refused");
  assert.equal(store.getReservation(id)!.checkout!.sessionId, "cs_test_c");
});

test("a lapsed or paid hold takes no session", () => {
  seed([seatedRecord("gone", [3], { expiresAt: at(-1 * min) }), seatedRecord("paid", [4], { consumedAt: at(-1 * min) })]);
  for (const id of ["gone", "paid"]) {
    assert.ok(!store.bindCheckout(id, null, { sessionId: "cs_test_z", account: "acct_1", expiresAtMs: Date.now() + 32 * min }), id);
  }
});

const bound = (id: string, seats: number[], over: Record<string, unknown> = {}) =>
  seatedRecord(id, seats, { checkout: { sessionId: `cs_${id}`, account: "acct_1", expiresAt: at(25 * min), sessions: 1 }, ...over });

test("fulfilment claims only the hold its own session was made from", () => {
  seed([bound("h1", [3, 4]), bound("h2", [8], { consumedAt: at(-1 * min) })]);
  assert.ok(!store.claimSeatedHold("h1", "cs_someone_else", EV, SE, new Set()).ok, "another session");
  assert.ok(!store.claimSeatedHold("h1", "cs_h1", EV, "other-series", new Set()).ok, "another series");
  assert.ok(!store.claimSeatedHold("h2", "cs_h2", EV, SE, new Set()).ok, "already used");
  assert.ok(!store.claimSeatedHold("nope", "cs_h1", EV, SE, new Set()).ok, "gone");
  const c = store.claimSeatedHold("h1", "cs_h1", EV, SE, new Set());
  assert.ok(c.ok);
  assert.deepEqual(c.seats, [3, 4]);
  assert.equal(c.planDigest, DIGEST);
  assert.ok(!store.claimSeatedHold("h1", "cs_other", EV, SE, new Set()).ok);
});

test("an expired hold is still the buyer's while nobody else held or bought its seats", () => {
  const lapsed = (id: string, seats: number[]) => bound(id, seats, { expiresAt: at(-3 * min) });
  seed([lapsed("late", [3, 4]), lapsed("late2", [6]), seatedRecord("rival", [6], { clientKey: "rival" }), lapsed("late3", [9])]);
  assert.ok(store.claimSeatedHold("late", "cs_late", EV, SE, new Set()).ok);
  assert.ok(!store.claimSeatedHold("late2", "cs_late2", EV, SE, new Set()).ok, "a live hold took a seat");
  assert.ok(!store.claimSeatedHold("late3", "cs_late3", EV, SE, new Set([9])).ok, "our sales minted a seat");
});

test("a claimed hold stays in force while it mints, for a bounded time", async () => {
  seed([bound("mid", [3], { expiresAt: at(-3 * min) })]);
  assert.ok(store.claimSeatedHold("mid", "cs_mid", EV, SE, new Set()).ok);
  assert.deepEqual(store.heldSeatsFor(EV, SE), [3]);
  const rival = await hold([3], { clientKey: "rival", ip: "198.51.100.3" });
  assert.ok(!rival.ok, "nobody can hold a seat being minted");
  // A process that died mid-sale: the pin runs out.
  const stale = onDisk();
  assert.equal(stale.length, 1);
  stale[0].fulfilling.at = at(-store.FULFIL_PIN_MS - min);
  seed(stale as Array<{ id: string }>);
  assert.deepEqual(store.heldSeatsFor(EV, SE), []);
});

test("settling: minted or unresolved consumes; definitely not minted returns the seats at once", async () => {
  seed([bound("m", [3]), bound("u", [4]), bound("x", [5])]);
  for (const id of ["m", "u", "x"]) assert.ok(store.claimSeatedHold(id, `cs_${id}`, EV, SE, new Set()).ok);
  store.settleSeatedHold("m", "cs_m", "minted");
  store.settleSeatedHold("u", "cs_u", "unresolved");
  store.settleSeatedHold("x", "cs_x", "not-minted");
  assert.ok(store.getReservation("m")!.consumedAt);
  assert.ok(store.getReservation("u")!.consumedAt);
  // The payment that used it up, run again to be finished, is told what it bought; nobody else is.
  for (const [id, seat] of [["m", 3], ["u", 4]] as const) {
    const again = store.claimSeatedHold(id, `cs_${id}`, EV, SE, new Set([seat]));
    assert.deepEqual(again.ok && [again.seats, again.planDigest, again.seatInfo], [[seat], DIGEST, store.getReservation(id)!.seatInfo]);
    const used = store.getReservation(id)!.consumedAt;
    store.settleSeatedHold(id, `cs_${id}`, "not-minted");
    assert.equal(store.getReservation(id)!.consumedAt, used, "its seats stay sold");
    assert.ok(!store.claimSeatedHold(id, "cs_other", EV, SE, new Set()).ok);
  }
  assert.equal(store.getReservation("x")!.releasedBy, "not-minted");
  // Recently paid seats stay listed for a lagging map; the unminted one is free.
  assert.deepEqual(store.heldSeatsFor(EV, SE), [3, 4]);
  // And a hold refuses them too: an unresolved mint may still land (#994).
  const rival = await hold([4], { clientKey: "rival", ip: "198.51.100.4" });
  assert.ok(!rival.ok);
  assert.equal(rival.status, 409);
  assert.deepEqual(rival.conflicts, [4]);
  assert.ok((await hold([5], { clientKey: "rival", ip: "198.51.100.4" })).ok);
  // Past the window, an unresolved mint that never landed frees its seat (the chain decides).
  const later = onDisk();
  for (const r of later) if (r.consumedAt) r.consumedAt = at(-store.RESERVATION_TTL_MS - min);
  seed(later as Array<{ id: string }>);
  assert.ok((await hold([4], { clientKey: "rival2", ip: "198.51.100.5" })).ok);
});

test("a hold that checkout would refuse is not handed back: the buyer told to hold again gets a fresh one", async () => {
  const exp = Date.now() + 32 * min;
  const capped = await hold([3]);
  assert.ok(capped.ok);
  const id = capped.reservation.id;
  let prev: string | null = null;
  for (const s of ["cs_1", "cs_2", "cs_3"]) {
    assert.ok(store.bindCheckout(id, prev, { sessionId: s, account: "acct_1", expiresAtMs: exp }));
    prev = s;
  }
  const closedAtStripe: string[] = [];
  const expire = async (c: { sessionId: string }) => { closedAtStripe.push(c.sessionId); return "expired" as const; };
  const again = await hold([3], { expireSession: expire });
  assert.ok(again.ok);
  assert.notEqual(again.reservation.id, id, "at its session cap");
  assert.equal(again.reused, undefined);
  assert.deepEqual(closedAtStripe, ["cs_3"], "the old page closed before its seat was re-held");
  assert.equal(store.getReservation(id)!.releasedBy, "replaced");

  const priced = await hold([7]);
  assert.ok(priced.ok);
  const repriced = await hold([7], { reusable: () => false });
  assert.ok(repriced.ok);
  assert.notEqual(repriced.reservation.id, priced.reservation.id, "prices or fees changed");
  const same = await hold([7], { reusable: () => true });
  assert.ok(same.ok && same.reused);

  // A record whose pinned prices did not load cannot be shown or sold: replaced, never a 500.
  seed([seatedRecord("bare", [9], { clientKey: "buyer-a-key", seatInfo: "not prices" })]);
  const fresh = await hold([9]);
  assert.ok(fresh.ok);
  assert.notEqual(fresh.reservation.id, "bare");
  assert.ok(fresh.reservation.seatInfo);
});

test("holding again seats this browser has just paid for (another tab) says they are paid, not taken", async () => {
  const a = await hold([3, 4]);
  assert.ok(a.ok);
  assert.ok(store.bindCheckout(a.reservation.id, null, { sessionId: "cs_paid", account: "acct_1", expiresAtMs: Date.now() + 32 * min }));
  const paid = async () => "complete" as const;
  const again = await hold([3, 4], { expireSession: paid, reusable: () => false });
  assert.ok(!again.ok);
  assert.equal(again.status, 409);
  assert.equal(again.error, store.SEATS_PAID);
  assert.equal(store.getReservation(a.reservation.id)!.releasedBy, undefined, "the paid hold is kept");
  // Other seats while that one is paid: a new hold as usual.
  seed([]);
  const b = await hold([5]);
  assert.ok(b.ok);
  store.bindCheckout(b.reservation.id, null, { sessionId: "cs_b", account: "acct_1", expiresAtMs: Date.now() + 32 * min });
  const other = await hold([6], { expireSession: paid });
  assert.ok(other.ok, "a different seat set is not the paid one");
});

test("the fee settings a hold was priced under are recorded with it", async () => {
  const a = await hold([3], { feeKey: '["GBP",true,10,null]' });
  assert.ok(a.ok);
  assert.equal(store.getReservation(a.reservation.id)!.feeKey, '["GBP",true,10,null]');
  seed([seatedRecord("odd", [4], { feeKey: 42 })]);
  assert.equal(store.getReservation("odd")!.feeKey, undefined, "a bad one is dropped alone");
  assert.ok(store.getReservation("odd")!.seats);
});

test("a session checkout closed itself: its expiry event does not end the hold being paid", () => {
  // Bound to a session, a hold runs ~35 min; with that session closed it may not keep that long.
  seed([bound("h", [3], { expiresAt: at(35 * min) })]);
  store.markCheckoutClosed("h", "cs_other");
  assert.equal(store.getReservation("h")!.checkout!.closed, undefined, "only the recorded session");
  store.markCheckoutClosed("h", "cs_h");
  const r = store.getReservation("h")!;
  assert.equal(r.checkout!.closed, true);
  assert.ok(Date.parse(r.checkout!.expiresAt) <= Date.now(), "nothing payable any more");
  assert.ok(Date.parse(r.expiresAt) <= Date.now() + store.RESERVATION_TTL_MS + 1000, "a fresh hold's time at most");
  // Stripe's event for it arrives before the new session is bound.
  assert.equal(store.releaseForExpiredSession("cs_h"), false);
  assert.equal(store.getReservation("h")!.releasedBy, undefined);
  assert.ok(store.bindCheckout("h", "cs_h", { sessionId: "cs_h2", account: "acct_1", expiresAtMs: Date.now() + 32 * min }));
  assert.equal(store.getReservation("h")!.checkout!.closed, undefined);
  // The next one's expiry, which we did not cause, ends it as usual.
  assert.equal(store.releaseForExpiredSession("cs_h2"), true);
});

test("a hold left with a session we closed is not a missed expiry event (health)", () => {
  const closedOne = { sessionId: "cs_c", account: "acct_1", expiresAt: at(-2 * min), sessions: 1, closed: true };
  seed([bound("c", [3], { expiresAt: at(-1 * min), checkout: closedOne }), bound("o", [4], { expiresAt: at(-1 * min) })]);
  assert.equal(store.getReservation("c")!.checkout!.closed, true, "loads");
  store.__sweepForTests();
  assert.equal(store.getReservation("c")!.ttlLapsed, undefined);
  assert.equal(store.getReservation("o")!.ttlLapsed, true, "one we did not close still counts");
  assert.equal(store.reservationsHealth().seated.lapsedWithSession, 1);
  seed([bound("bad", [5], { checkout: { ...closedOne, closed: "yes" } })]);
  assert.equal(store.getReservation("bad")!.checkout, undefined, "a malformed flag drops the checkout");
});

test("checkout.session.expired ends only the hold waiting on that session", () => {
  seed([bound("w", [3]), bound("p", [4], { consumedAt: at(-1 * min) }), bound("f", [5], { fulfilling: { sessionId: "cs_f", at: at(0) } })]);
  assert.equal(store.releaseForExpiredSession("cs_unknown"), false);
  assert.equal(store.releaseForExpiredSession("cs_p"), false);
  assert.equal(store.releaseForExpiredSession("cs_f"), false);
  assert.equal(store.releaseForExpiredSession("cs_w"), true);
  assert.equal(store.getReservation("w")!.releasedBy, "session-expired");
  assert.deepEqual(store.heldSeatsFor(EV, SE), [4, 5]);
});

test("the buyer's release closes an open Stripe page first; a paid one is not released", async () => {
  seed([bound("open", [3]), bound("done", [4])]);
  assert.equal(await store.releasePayingHold("open", async () => "expired"), "released");
  assert.equal(await store.releasePayingHold("done", async () => "complete"), "paid");
  assert.equal(await store.releasePayingHold("done", async () => "error"), "error");
  assert.deepEqual(store.heldSeatsFor(EV, SE), [4]);
  assert.equal(await store.releasePayingHold("open", neverExpire), "released", "idempotent");
});

test("an unreadable seated hold file is never overwritten, pauses seated holds, and alarms", async () => {
  mkdirSync(seatedDir, { recursive: true });
  const bad = join(seatedDir, "broken.json");
  writeFileSync(bad, "{not json");
  store.__resetReservationsForTests();
  assert.equal(store.reservationsPersisting(), false);
  const r = await hold([3]);
  assert.ok(!r.ok);
  assert.equal(r.status, 503);
  // General admission keeps working, and keeps persisting, without touching the file.
  const ga = await store.reserve(EV, "ga-series", 1, async () => 10, 30, undefined, "k-ga", "203.0.113.9");
  assert.ok(ga.ok);
  assert.ok(readdirSync(join(holdsDir, "general")).includes(`${ga.reservation.id}.json`));
  await store.__sweepForTests();
  assert.equal(readFileSync(bad, "utf-8"), "{not json");
  const h = store.reservationsHealth();
  assert.equal(h.ok, false);
  assert.ok(h.unreadable);
  assert.deepEqual(h.unreadableFiles, { seated: 1, general: 0 });
});

test("a seated file that parses but is not a hold is unreadable too, never half-loaded", () => {
  mkdirSync(seatedDir, { recursive: true });
  writeFileSync(join(seatedDir, "odd.json"), JSON.stringify({ id: "odd", eventId: EV, seriesId: SE, quantity: "2" }));
  // Its name must match its id: a record copied under another name is not trusted either.
  writeFileSync(join(seatedDir, "renamed.json"), JSON.stringify(seatedRecord("other", [7])));
  store.__resetReservationsForTests();
  assert.equal(store.reservationsPersisting(), false);
  assert.equal(store.getReservation("odd"), null);
  assert.equal(store.getReservation("other"), null);
  assert.deepEqual(store.reservationsHealth().unreadableFiles, { seated: 2, general: 0 });
});

test("a seated hold's changes are written to its own file only", async () => {
  seed([seatedRecord("one", [3]), seatedRecord("two", [4])]);
  const before = readFileSync(join(seatedDir, "two.json"), "utf-8");
  assert.ok(store.bindCheckout("one", null, { sessionId: "cs_one", account: "acct_1", expiresAtMs: Date.now() + 30 * min }));
  assert.equal(JSON.parse(readFileSync(join(seatedDir, "one.json"), "utf-8")).checkout.sessionId, "cs_one");
  assert.equal(readFileSync(join(seatedDir, "two.json"), "utf-8"), before);
});

test("health: holds that carried a session and ran out by time, with no expiry event, alarm", () => {
  const lapsed = bound("l", [3], { expiresAt: at(-2 * min), ttlLapsed: true });
  seed([lapsed]);
  assert.equal(store.reservationsHealth().ok, false);
  seed([lapsed, bound("e", [4], { releasedBy: "session-expired", expiresAt: at(-1 * min) })]);
  assert.equal(store.reservationsHealth().ok, true, "expiry events are arriving: a late one is not an alarm");
});

test("a malformed seated field is dropped alone; the hold keeps its seats held", () => {
  seed([bound("bad", [3, 4], { checkout: { sessionId: "nope", account: "acct_1", expiresAt: at(25 * min), sessions: 1 }, seatInfo: [{}] })]);
  const r = store.getReservation("bad")!;
  assert.deepEqual(r.seats, [3, 4]);
  assert.equal(r.checkout, undefined);
  assert.equal(r.seatInfo, undefined);
  assert.equal(r.planDigest, DIGEST);
  assert.ok(!store.claimSeatedHold("bad", "nope", EV, SE, new Set()).ok, "no session bound: no sale from it");
  assert.deepEqual(store.heldSeatsFor(EV, SE), [3, 4]);
});

test("S5: a hold's seat parts survive a reload; malformed parts drop its seat info like any bad field", () => {
  const parts = (k: number) => ({ area: "Stalls", row: "A", seat: k });
  seed([seatedRecord("good", [3], { seatInfo: [{ ...info([3])[0], ticketSeat: parts(3) }] })]);
  assert.deepEqual(store.getReservation("good")!.seatInfo![0].ticketSeat, parts(3));
  seed([seatedRecord("old", [3])]);
  assert.ok(store.getReservation("old")!.seatInfo, "a hold from before S5 (no parts) still loads");
  seed([seatedRecord("bad", [3], { seatInfo: [{ ...info([3])[0], ticketSeat: { area: " Stalls", seat: 3 } }] })]);
  assert.equal(store.getReservation("bad")!.seatInfo, undefined);
  assert.deepEqual(store.heldSeatsFor(EV, SE), [3]);
});

// ── Seats a relayed seat move aims at (S6) ──────────────────────────────────

test("a move's target seats: refused when a buyer holds one, else off sale to buyers and on the map's list", async () => {
  assert.ok((await hold([3])).ok);
  const blocked = await store.claimRelaySeats(EV, SE, [3, 9]);
  assert.deepEqual(blocked, { ok: false, conflicts: [3] });
  const claim = await store.claimRelaySeats(EV, SE, [9, 10]);
  assert.ok(claim.ok);
  const buyer = await hold([10, 11], { clientKey: "buyer-b-key", ip: "203.0.113.2" });
  assert.ok(!buyer.ok);
  assert.deepEqual(buyer.conflicts, [10]);
  assert.deepEqual(store.heldSeatsFor(EV, SE), [3, 9, 10]);
  assert.deepEqual(await store.claimRelaySeats(EV, SE, [9]), { ok: false, conflicts: [9] }, "two moves cannot aim at one seat");
  claim.release();
  assert.deepEqual(store.heldSeatsFor(EV, SE), [3]);
  assert.ok((await hold([10, 11], { clientKey: "buyer-b-key", ip: "203.0.113.2" })).ok, "given back");
});

test("a seat paid for minutes ago is off sale to a move too; a move's claim lapses after its window", async (t) => {
  seed([seatedRecord("paid", [7], { consumedAt: at(-1 * min) })]);
  assert.deepEqual(await store.claimRelaySeats(EV, SE, [7]), { ok: false, conflicts: [7] });
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const claim = await store.claimRelaySeats(EV, SE, [12]);
  assert.ok(claim.ok);
  t.mock.timers.tick(store.RELAY_SEAT_HOLD_MS - 1);
  assert.ok(store.heldSeatsFor(EV, SE).includes(12));
  t.mock.timers.tick(1);
  assert.ok(!store.heldSeatsFor(EV, SE).includes(12), "a landed or unconfirmed move holds them for the window only");
});
