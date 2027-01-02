/**
 * The list a door phone may work from with no signal (lib/resale/door-list.ts), and resale stopping for good
 * (lib/resale/stops.ts). The phone's half is apps/web/test/scanner-admission.test.ts.
 *
 * What must hold: a ticket not named in such a list can have no other holder later, whatever the organiser, a seller or a
 * buyer does next. Where that is not certain, the phone is told to ask about every ticket.
 */
import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Wallet } from "ethers";
import { Hono } from "hono";
import type { Bee } from "@ethersphere/bee-js";
import { FEATURES, SCANNER_OUTDATED_REASON, type CheckinPack, type CheckinSeries, type EventFeed, type TicketRef } from "@woco/shared";
import { enableFeature } from "./helpers/features.js";
import { noRings } from "./helpers/key-ring.js";
import { signedRequest } from "./helpers/signed-request.js";

process.chdir(mkdtempSync(join(tmpdir(), "woco-door-list-")));
const HOST = "woco.test";
process.env.ALLOWED_HOSTS = HOST;
process.env.CHECKIN_PASS_SECRET = "test-secret-for-door-lists";
process.env.WOCO_EVENT_CHAIN_ID = "42161";
enableFeature("walletLoginAllowed");

const { doorList } = await import("../src/lib/resale/door-list.js");
const stops = await import("../src/lib/resale/stops.js");
const listings = await import("../src/lib/resale/store.js");
const rows = await import("../src/lib/resale/resales.js");
const moves = await import("../src/lib/ticket-move/store.js");
const sales = await import("../src/lib/stripe/ticket-sales.js");
const door = await import("../src/lib/checkin/store.js");
const registry = await import("../src/lib/event/onchain-registry.js");
const service = await import("../src/lib/event/service.js");
const { __setBeeForTests } = await import("../src/config/swarm.js");
const { checkin, checkinOrganiser } = await import("../src/routes/checkin.js");
__setBeeForTests({ makeFeedReader: () => ({ async downloadPayload() { throw Object.assign(new Error("no feed here"), { status: 404 }); } }) } as unknown as Bee);
globalThis.fetch = (() => { throw new Error("unexpected outbound fetch"); }) as unknown as typeof fetch;

const DATA = join(process.cwd(), ".data"), DIR = join(DATA, "resale-stops");
const HOUR = 3_600_000, NOW = Date.parse("2027-02-01T12:00:00.000Z");
const quiet = <T>(f: () => T): T => {
  const was = console.error;
  console.error = () => {};
  const back = () => { console.error = was; };
  let r: T;
  try { r = f(); } catch (err) { back(); throw err; }
  if (r instanceof Promise) return r.finally(back) as T;
  back();
  return r;
};
const flag = (on: boolean) => ((FEATURES as Record<string, boolean>).resaleAllowed = on);
const again = () => { for (const s of [stops, listings, rows, moves]) s.__restartForTests(); };
beforeEach(() => {
  flag(true);
  noRings();
  for (const d of ["resale-stops", "resale-listings", "resales", "ticket-moves"]) if (existsSync(join(DATA, d))) for (const f of readdirSync(join(DATA, d))) rmSync(join(DATA, d, f));
  again();
});

// ── The rules ────────────────────────────────────────────────────────────────

const A = "0x" + "a1".repeat(20), B = "0x" + "b2".repeat(20);
const starting = (inHours: number, resale: unknown = { stopsMinutesAfterStart: -60 }): EventFeed =>
  ({ startDate: new Date(NOW + inHours * HOUR).toISOString(), endDate: new Date(NOW + (inHours + 5) * HOUR).toISOString(), resale }) as unknown as EventFeed;
function world(event: EventFeed | null) {
  const w = {
    event, stopped: false as boolean | null, canStop: true, down: false, changing: [] as TicketRef[] | null, codes: new Map<string, string>(), log: [] as string[],
    owners: [A, A, A] as (string | null)[],
  };
  const list = () => doorList("ev", async () => { w.log.push("chain"); return [{ seriesId: "s", name: "GA", totalSupply: 9, slotOwners: w.owners }] as CheckinSeries[]; }, {
    stopped: () => w.stopped,
    stop: () => { w.log.push("stop"); if (w.canStop) w.stopped = true; return w.canStop; },
    getEvent: async () => { if (w.down) throw new Error("not for certain"); return w.event; },
    changing: () => { w.log.push("names"); return w.changing; },
    newCodes: () => w.codes,
    now: () => NOW,
  });
  const asks = async () => { const { series: _s, ...rest } = await list(); return rest; };
  return { w, list, asks };
}
const t = (edition: number, seriesId = "s") => ({ seriesId, edition });

test("while a ticket can still be put up the phone asks about every one, and is told from when it need not", async () => {
  for (const [event, from] of [
    [starting(3), NOW + 2 * HOUR],
    [starting(1.01), NOW + 0.01 * HOUR],
    [starting(30, null), NOW + 6 * HOUR],
    [starting(30, { stopsMinutesAfterStart: "soon" }), NOW + 6 * HOUR],
  ] as const) {
    const { w, asks } = world(event);
    assert.deepEqual(await asks(), { askFor: "all", finalFrom: new Date(from).toISOString() });
    assert.deepEqual([w.stopped, w.log], [false, ["chain"]], "and nothing is stopped");
  }
});

test("once it has stopped: stopped for good first, then the names, then the codes", async () => {
  for (const event of [starting(1), starting(0.5), starting(23.9, null), starting(24, {}), { ...starting(99), startDate: "when?" } as EventFeed]) {
    const { w, asks } = world(event);
    w.changing = [t(2), t(7, "other")];
    assert.deepEqual(await asks(), { askFor: [t(2), t(7, "other")] });
    assert.deepEqual([w.stopped, w.log], [true, ["stop", "names", "chain"]]);
  }
});

test("stopped for good: whatever the event says now, or if it cannot be read at all", async () => {
  for (const event of [starting(500), null]) {
    const { w, asks } = world(event);
    w.stopped = true;
    w.down = event === null;
    assert.deepEqual([await asks(), w.log], [{ askFor: [] }, ["names", "chain"]]);
  }
});

test("anything not certain is every ticket, and resale is not stopped for it", async () => {
  const cases: Array<[string, (w: ReturnType<typeof world>["w"]) => void, string[]]> = [
    ["the stops cannot be read", (w) => { w.stopped = null; }, ["chain"]],
    ["the event was not read for certain", (w) => { w.down = true; }, ["chain"]],
    ["no such event", (w) => { w.event = null; }, ["chain"]],
    ["the stop did not reach disk", (w) => { w.canStop = false; }, ["stop", "chain"]],
    ["who is buying what cannot be read", (w) => { w.changing = null; }, ["stop", "names", "chain"]],
  ];
  for (const [what, set, log] of cases) {
    const { w, asks } = world(starting(0.5));
    set(w);
    assert.deepEqual([await asks(), w.log], [{ askFor: "all" }, log], what);
  }
});

test("a code the chain gives that is not the one on our record is asked about, once", async () => {
  const { w, asks } = world(starting(0.5));
  w.owners = [A, A, B.toUpperCase().replace("0X", "0x"), null, A];
  w.changing = [t(2)];
  for (const edition of [1, 2, 3, 4, 40]) w.codes.set(door.ticketKey(t(edition)), B);
  assert.deepEqual((await asks()).askFor, [t(2), t(1), t(4)]);
});

// ── Stopped for good ─────────────────────────────────────────────────────────

test("stopped is kept, and is that event's only", () => {
  assert.equal(stops.resaleStopped("ev"), false);
  assert.equal(stops.stopResale("ev", "organiser", NOW), true);
  assert.equal(stops.stopResale("ev", "door"), true);
  assert.equal(readdirSync(DIR).length, 1, "one record, whoever asks again");
  again();
  assert.deepEqual([stops.resaleStopped("ev"), stops.resaleStopped("ev2")], [true, false]);
  assert.deepEqual(stops.resaleStopsHealth(), { ok: true, stopped: 1, unreadable: 0, dirUnreadable: false });
  const kept = JSON.parse(readFileSync(join(DIR, readdirSync(DIR)[0]!), "utf-8"));
  assert.deepEqual([kept.eventId, kept.by, kept.at], ["ev", "organiser", new Date(NOW).toISOString()]);
});

test("one that does not reach disk has not stopped anything", () => {
  mkdirSync(DIR, { recursive: true });
  chmodSync(DIR, 0o500);
  try {
    assert.deepEqual([quiet(() => stops.stopResale("ev", "door")), stops.resaleStopped("ev")], [false, false]);
  } finally {
    chmodSync(DIR, 0o700);
  }
  assert.deepEqual([stops.stopResale("../ev", "door"), stops.resaleStopped("../ev")], [false, false], "no file name could say which event");
});

test("a damaged record: not known for its own event, left alone, and no matter to the others", () => {
  const id = "00000000-0000-4000-8000-000000000001";
  mkdirSync(DIR, { recursive: true });
  for (const [name, text, other] of [
    [`ev.${id}.json`, "{", false],
    [`ev.${id}.json`, JSON.stringify({ v: 1, id, eventId: "ev", at: "x", by: "door" }), false],
    [`ev.${id}.json`, JSON.stringify({ v: 1, id, eventId: "ev", at: "2027-01-01T00:00:00Z", by: "me" }), false],
    ["stop.json", "{}", null],
    [`ev.${id}.json`, JSON.stringify({ v: 1, id, eventId: "ev9", at: "2027-01-01T00:00:00Z", by: "door" }), null],
  ] as const) {
    writeFileSync(join(DIR, name), text);
    again();
    assert.deepEqual(quiet(() => [stops.resaleStopped("ev"), stops.resaleStopped("ev2"), stops.resaleStopsHealth().ok, stops.resaleStopsHealth().unreadable]), [null, other, false, 1], text);
    assert.equal(stops.stopResale("ev", "organiser"), true, "and it can still be stopped");
    assert.equal(stops.resaleStopped("ev"), true);
    assert.equal(readFileSync(join(DIR, name), "utf-8"), text);
    for (const f of readdirSync(DIR)) rmSync(join(DIR, f));
  }
});

// ── Through the routes ───────────────────────────────────────────────────────

const ORG = Wallet.createRandom(), LEDGER2 = { chainId: 42161, address: "0x" + "5c".repeat(20), version: "ledger2" as const };
const app = new Hono();
app.route("/api/events", checkinOrganiser);
app.route("/api/checkin", checkin);
let n = 0;
/** No series here has a manifest, so no list reads the chain. */
function live(over: Record<string, unknown> = {}, series: Array<Record<string, unknown>> = [{ seriesId: "s", name: "GA", totalSupply: 9 }]): string {
  const eventId = `gig-${++n}`;
  prime(eventId, over, series);
  return eventId;
}
function prime(eventId: string, over: Record<string, unknown>, series: Array<Record<string, unknown>>): void {
  service.primeEventCache(eventId, {
    v: 1, eventId, title: "Gig", startDate: new Date(Date.now() + 3 * HOUR).toISOString(), endDate: new Date(Date.now() + 8 * HOUR).toISOString(),
    creatorAddress: ORG.address.toLowerCase(), series, resale: { stopsMinutesAfterStart: -60 }, ...over,
  } as unknown as EventFeed);
}
const SOON = { startDate: new Date(Date.now() + 0.5 * HOUR).toISOString() };
const tokens = new Map<string, string>();
async function pack(eventId: string, { mode = "single", reads = "3" as string | null }: { mode?: "single" | "several"; reads?: string | null } = {}) {
  const key = `${eventId}|${mode}`;
  const token = tokens.get(key) ?? door.issueDoorPass(eventId, Math.floor(Date.now() / 1000) + 3600, undefined, mode);
  tokens.set(key, token);
  const r = await app.request(`/api/checkin/${eventId}/pack`, { headers: { "X-Door-Pass": token, "X-Scanner-Device": "phoneaaaaaaaaaaa", ...(reads ? { "X-Scanner-Pack": reads } : {}) } });
  const b = (await r.json()) as { data?: CheckinPack; reason?: string };
  return { status: r.status, reason: b.reason, pack: b.data };
}
const asked = async (eventId: string) => { const { pack: p } = await pack(eventId); return [p?.askFor, !!p?.finalFrom]; };
const put = (eventId: string, slot: number) => listings.openListing({ eventId, seriesId: "s", slot, owner: A, sessionId: `cs_${slot}`, unitPriceMinor: 1000, currency: "gbp", by: { kind: "payer" } })!;
const buy = (l: ReturnType<typeof put>) => rows.claimResale({
  listingId: l.id, eventId: l.eventId, seriesId: "s", slot: l.slot, seller: { sessionId: l.sessionId, paymentIntentId: "pi", account: "acct_1" },
  buyer: { sessionId: `cs_b${l.slot}`, paymentIntentId: "pi_b", account: "acct_1" }, currency: "gbp", refundMinor: 1000, unwindMinor: 1100,
})!;
const move = (eventId: string, slot: number) => moves.createMove({
  eventId, seriesId: "s", onChainEventId: "0x" + "ab".repeat(32), contract: LEDGER2, slot, fromOwner: A, toOwner: B, fromSession: "cs_1", toSession: "cs_1", qr: "q",
})!;

test("a phone that may work alone asks about every ticket until resale stops, then about those changing hands", async () => {
  const id = live();
  assert.deepEqual(await asked(id), ["all", true]);
  assert.equal(stops.resaleStopped(id), false);

  const up = put(id, 1), bought = put(id, 2), moving = put(id, 3), gone = put(id, 4), other = live();
  put(other, 8), move(other, 9);
  buy(bought);
  rows.updateResale(buy(moving).id, { state: "moving", moveId: "m" });
  listings.closeListing(gone.id, "WITHDRAWN");
  listings.matchListing(moving.id, "cs_b3");
  move(id, 5);
  moves.updateMove(move(id, 6).id, { state: "aborted", qr: undefined });
  prime(id, SOON, [{ seriesId: "s", name: "GA", totalSupply: 9 }]);
  const list = (await pack(id)).pack!;
  assert.deepEqual([list.v, (list.askFor as TicketRef[]).map((x) => x.edition).sort(), list.finalFrom], [3, [2, 3, 4, 6], undefined]);
  assert.deepEqual([stops.resaleStopped(id), stops.resaleStopped(other)], [true, false]);

  listings.closeListing(up.id, "RESALE_CLOSED");
  assert.deepEqual(((await pack(id)).pack!.askFor as TicketRef[]).map((x) => x.edition).sort(), [3, 4, 6]);
  // The event is put off for months, and resale is set to go on until then. That phone may be anywhere.
  prime(id, { startDate: "2099-01-01T00:00:00.000Z" }, [{ seriesId: "s", name: "GA", totalSupply: 9 }]);
  tokens.clear();
  assert.equal((await asked(id))[0]!.length, 3, "a new door pass changes nothing either");
  again();
  assert.equal(stops.resaleStopped(id), true, "nor a restart");
});

test("a bought ticket is named by its order alone, whatever became of its listing", async () => {
  const id = live(SOON), l = put(id, 2);
  buy(l);
  for (const f of readdirSync(join(DATA, "resale-listings"))) rmSync(join(DATA, "resale-listings", f));
  listings.__restartForTests();
  assert.deepEqual(await asked(id), [[t(3)], false]);
});

test("one damaged file of this event: every ticket is asked about; of another event: no matter", async () => {
  const id = live(SOON), file = "00000000-0000-4000-8000-000000000001.json";
  await pack(id);
  for (const [dir, mine, theirs] of [["resale-stops", "", ""], ["resale-listings", "", ""], ["resales", ".acct_1", ".acct_1"], ["ticket-moves", "", ""]] as const) {
    mkdirSync(join(DATA, dir), { recursive: true });
    writeFileSync(join(DATA, dir, `other${theirs}.${file}`), "{");
    again();
    assert.deepEqual(await quiet(() => asked(id)), [[], false], dir);
    writeFileSync(join(DATA, dir, `${id}${mine}.${file}`), "{");
    again();
    // Known to have stopped by its other file: a damaged second one says nothing new.
    assert.deepEqual(await quiet(() => asked(id)), dir === "resale-stops" ? [[], false] : ["all", false], dir);
    rmSync(join(DATA, dir, `${id}${mine}.${file}`));
    rmSync(join(DATA, dir, `other${theirs}.${file}`));
  }
});

test("the record of who has which code cannot be read: every ticket is asked about", async () => {
  const id = live(SOON), file = join(DATA, "ticket-sales.json");
  assert.deepEqual(await asked(id), [[], false]);
  writeFileSync(file, "{");
  sales.__resetForTests();
  assert.deepEqual(await quiet(() => asked(id)), ["all", false]);
  rmSync(file);
  sales.__resetForTests();
  assert.deepEqual(await asked(id), [[], false]);
});

test("phones that ask the server anyway, and events whose tickets cannot be resold, get the list as before", async () => {
  const id = live(SOON);
  const several = (await pack(id, { mode: "several" })).pack!;
  assert.deepEqual([several.askFor, several.finalFrom, several.doorMode], [undefined, undefined, "several"]);
  assert.equal(stops.resaleStopped(id), false, "and stop nothing");

  const seat = { planRef: "ab".repeat(32) };
  for (const series of [[{ seriesId: "seated", name: "Stalls", totalSupply: 9, seating: seat }], [{ seriesId: "three", name: "GA", totalSupply: 9 }], [{ seriesId: "seated", name: "Stalls", totalSupply: 9, seating: seat }, { seriesId: "three", name: "GA", totalSupply: 9 }]]) {
    const none = live(SOON, series);
    registry.recordOnChainEventId(none, "seated", "0x" + `${n}`.padStart(64, "0"), LEDGER2, { planDigest: "0x" + "ab".repeat(32) });
    registry.recordOnChainEventId(none, "three", "0x" + `9${n}`.padStart(64, "0"), { ...LEDGER2, version: "ledger3" });
    const got = await pack(none, { reads: "2" });
    assert.deepEqual([got.status, got.pack?.askFor, got.pack?.v, stops.resaleStopped(none)], [200, undefined, 2, false]);
  }
  // One ticket type that can be is enough.
  const both = live({}, [{ seriesId: "seated", name: "Stalls", totalSupply: 9, seating: seat }, { seriesId: "two", name: "GA", totalSupply: 9 }]);
  registry.recordOnChainEventId(both, "seated", "0x" + "71".repeat(32), LEDGER2, { planDigest: "0x" + "ab".repeat(32) });
  registry.recordOnChainEventId(both, "two", "0x" + "72".repeat(32), LEDGER2);
  assert.deepEqual(await asked(both), ["all", true]);
});

test("a scanner from before this is told to update, before anything is stopped", async () => {
  for (const mode of ["single", "several"] as const) {
    const id = live(SOON);
    for (const reads of ["2", "1", null]) {
      const r = await pack(id, { reads, mode });
      assert.deepEqual([r.status, r.reason], [400, SCANNER_OUTDATED_REASON], `${reads} ${mode}`);
    }
    assert.equal(stops.resaleStopped(id), false);
    assert.equal((await pack(id, { reads: "4", mode })).pack?.v, 3, "a newer one gets what there is");
  }
});

const status = async (id: string) => {
  const r = await signedRequest(app, HOST, ORG, "GET", `/api/events/${id}/checkin-status`);
  assert.equal(r.status, 200);
  return ((await r.json()) as { data: { checkedIn: number; resale?: { stopped: boolean | null; listed: number | null; buying: number } } }).data;
};

test("with resale switched off for WoCo the list is the one there was before it", async () => {
  flag(false);
  const id = live(SOON);
  put(id, 1);
  for (const [reads, v] of [["3", 3], ["2", 2], [null, 1]] as const) {
    const { status, pack: p } = await pack(id, { reads });
    assert.deepEqual([status, p?.v, Object.keys(p!).sort()], [200, v, ["checkins", "doorMode", "eventDate", "eventId", "eventTitle", "generatedAt", "series", "v"]]);
  }
  assert.equal(stops.resaleStopped(id), false);
  assert.equal("resale" in (await status(id)), false, "the dashboard is told nothing of it");
  assert.equal((await signedRequest(app, HOST, ORG, "POST", `/api/events/${id}/resale/stop`, {})).status, 404);
  assert.equal(stops.resaleStopped(id), false);
});

test("the organiser is told how many are up and how many are being paid for now", async () => {
  const { reserve, release } = await import("../src/lib/event/reservation-store.js");
  const id = live(), other = live();
  assert.deepEqual((await status(id)).resale, { stopped: false, waitsFor: [], listed: 0, buying: 0 });
  put(id, 1);
  put(id, 2);
  listings.setWinding(put(id, 3).id, "WITHDRAWN");
  put(other, 4);
  const hold = async (pool: "own" | "resale", n: number) => {
    const r = await reserve(id, "s", n, async () => 9, 10, undefined, undefined, undefined, { pool, expireSession: async () => "expired" });
    assert.ok(r.ok, JSON.stringify(r));
    return r.reservation.id;
  };
  await hold("own", 4);
  const theirs = await hold("resale", 2);
  assert.deepEqual((await status(id)).resale, { stopped: false, waitsFor: [], listed: 2, buying: 2 }, "one coming down is not up, and the organiser's own sales are not resale");
  release(theirs);
  assert.equal((await status(id)).resale?.buying, 0);
  const file = join(DATA, "resale-listings", `${id}.0f8fad5b-d9cb-469f-a165-70867728950e.json`);
  writeFileSync(file, "{");
  listings.__restartForTests();
  assert.deepEqual(await quiet(async () => [(await status(id)).resale?.listed, (await status(other)).resale?.listed]), [null, 1], "not known is said, for this event only");
  rmSync(file);
  listings.__restartForTests();
});

test("the organiser is told which of their own tickets resale waits for, while it can still open", async () => {
  const supply = await import("../src/lib/chain/sale-supply.js");
  const left: Record<string, bigint | null> = { early: 0n, standard: 4n, vip: 2n };
  supply.__setSaleSupplyReaderForTests(async (_c: unknown, id: string) => {
    const n = left[["early", "standard", "vip"][Number(id.slice(-1))]!]!;
    if (n === null) throw new Error("rpc");
    return { event: { totalSupply: 10n, nextSlot: 10n - n }, cancelled: false };
  });
  const types = ["early", "standard", "vip"].map((seriesId) => ({ seriesId, name: seriesId, totalSupply: 10, tierId: seriesId === "vip" ? "t2" : "t1", payment: { price: "10", currency: "GBP", stripeEnabled: true } }));
  const made = (over: Record<string, unknown> = {}) => {
    const id = live(over, types);
    types.forEach((t, i) => registry.recordOnChainEventId(id, t.seriesId, `0x${n.toString(16).padStart(63, "0")}${i}`, { version: "ledger2", address: `0x${"2e".repeat(20)}`, chainId: 42161 } as never));
    return id;
  };
  const waits = async (id: string) => { supply.__resetSaleSupplyForTests(); return (await status(id)).resale?.waitsFor; };
  const id = made();
  assert.deepEqual(await waits(id), ["standard", "vip"], "each once, though two types wait for it");
  Object.assign(left, { standard: 0n, vip: 0n });
  assert.deepEqual(await waits(made()), []);
  left.vip = null;
  assert.deepEqual(await quiet(() => waits(made())), null, "not known is not none");
  left.standard = 1n;
  assert.deepEqual(await quiet(() => waits(made())), ["standard"], "what is known is said");
  left.vip = 2n;
  for (const over of [{ resale: undefined }, SOON]) assert.equal(await waits(made(over)), null, "off, or over: it waits for nothing");
  assert.deepEqual(await waits(made({ resale: { stopsMinutesAfterStart: -60, beforeSoldOut: true } })), []);
  const ended = made();
  assert.ok(stops.stopResale(ended, "organiser"));
  assert.equal(await waits(ended), null);
  supply.__setSaleSupplyReaderForTests(null);
});

test("Stop resale now: the organiser only, for good, and the next list is the last", async () => {
  const id = live(), off = live({ resale: undefined, startDate: "2099-01-01T00:00:00.000Z" });
  assert.equal((await signedRequest(app, HOST, Wallet.createRandom(), "POST", `/api/events/${id}/resale/stop`, {})).status, 403);
  assert.equal((await app.request(`/api/events/${id}/resale/stop`, { method: "POST" })).status, 401);
  assert.deepEqual(await asked(id), ["all", true]);
  for (const e of [id, off]) {
    assert.equal((await status(e)).resale?.stopped, false);
    const r = await signedRequest(app, HOST, ORG, "POST", `/api/events/${e}/resale/stop`, {});
    assert.deepEqual([r.status, await r.json()], [200, { ok: true, data: { stopped: true } }]);
    assert.equal((await status(e)).resale?.stopped, true);
    assert.deepEqual(await asked(e), [[], false]);
  }
  const seats = live({}, [{ seriesId: "seated", name: "Stalls", totalSupply: 9, seating: { planRef: "ab".repeat(32) } }]);
  registry.recordOnChainEventId(seats, "seated", "0x" + "73".repeat(32), LEDGER2, { planDigest: "0x" + "ab".repeat(32) });
  assert.equal("resale" in (await status(seats)), false, "none of its tickets can be resold: nothing to stop");
  const hurt = live(), file = join(DIR, `${hurt}.0f8fad5b-d9cb-469f-a165-70867728950e.json`);
  writeFileSync(file, "{");
  stops.__restartForTests();
  assert.deepEqual(await quiet(async () => [(await status(hurt)).resale?.stopped, (await status(id)).resale?.stopped]), [null, true], "not known is said, never read as no");
  rmSync(file);
  stops.__restartForTests();
  mkdirSync(DIR, { recursive: true });
  chmodSync(DIR, 0o500);
  const unsaved = live();
  try {
    const r = await quiet(() => signedRequest(app, HOST, ORG, "POST", `/api/events/${unsaved}/resale/stop`, {}));
    assert.deepEqual([r.status, stops.resaleStopped(unsaved)], [503, false]);
  } finally {
    chmodSync(DIR, 0o700);
  }
});
