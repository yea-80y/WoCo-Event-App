/**
 * Tickets put up for resale are stock (lib/resale/stock.ts), through the real routes: a sold-out ticket type can be held
 * again, for as many as an order would really be given, and nothing changes with the switch off or nothing listed.
 */

import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import type { Bee } from "@ethersphere/bee-js";
import { ORGANISER_NOTICE_FORMAT, type EventFeed, type VersionedFeedRead } from "@woco/shared";

const CHAIN = 42161;
const LEDGER2 = "0x" + "2e".repeat(20);
const SERIES = "series-0001";
const EVENTS = Array.from({ length: 30 }, (_, i) => `e0000000-0000-4000-8000-0000000009${(0x10 + i).toString(16)}`);
const onChainIdOf = (eventId: string) => "0x" + eventId.slice(-2).repeat(32);

const dir = mkdtempSync(join(tmpdir(), "woco-resale-stock-"));
mkdirSync(join(dir, ".data"));
writeFileSync(join(dir, ".data", "onchain-events.json"), JSON.stringify(Object.fromEntries(EVENTS.map((e) => [
  `${e}|${SERIES}`, { onChainEventId: onChainIdOf(e), chainId: CHAIN, contract: LEDGER2, version: "ledger2" },
]))));
process.chdir(dir);
process.env.WOCO_EVENT_CHAIN_ID ??= String(CHAIN);

const { reservations } = await import("../src/routes/reservations.js");
const { claims } = await import("../src/routes/claims.js");
const { __setBeeForTests } = await import("../src/config/swarm.js");
const gate = await import("../src/lib/legal/notice-gate.js");
const record = await import("../src/lib/event/feed-signer-record.js");
const service = await import("../src/lib/event/service.js");
const registry = await import("../src/lib/event/onchain-registry.js");
const supply = await import("../src/lib/chain/sale-supply.js");
const { FEATURES } = await import("@woco/shared");
const accounts = await import("../src/lib/stripe/accounts.js");
const sales = await import("../src/lib/stripe/ticket-sales.js");
const listings = await import("../src/lib/resale/store.js");
const rows = await import("../src/lib/resale/resales.js");
const { returnsFor, returnsHeld, wantedFor } = await import("../src/lib/resale/stock.js");
const { noRings } = await import("./helpers/key-ring.js");

__setBeeForTests({
  makeFeedReader() {
    return { async downloadPayload() { throw Object.assign(new Error("no feed here"), { status: 404 }); } };
  },
} as unknown as Bee);
globalThis.fetch = (() => { throw new Error("unexpected outbound fetch"); }) as unknown as typeof fetch;

const app = new Hono();
app.route("/api/events", claims);
app.route("/api/events", reservations);

const CREATOR = "0x" + "aa".repeat(20);
const SIGNER = "0x" + "f0".repeat(20);
const KEY = "0a".repeat(32);
const contract = { version: "ledger2" as const, address: LEDGER2, chainId: CHAIN };

const notice: VersionedFeedRead = {
  status: "found",
  bytes: new TextEncoder().encode(JSON.stringify({
    format: ORGANISER_NOTICE_FORMAT, address: CREATOR, organiserName: "Punk Pub Ltd", sharing: ["venue"],
    orderRetentionMonths: 6, confirmedAt: "2026-10-11T09:00:00.000Z",
  })),
  version: 0,
  scanClean: true,
} as VersionedFeedRead;

let reads = 0;
let chain: () => Promise<{ event: { totalSupply: bigint; nextSlot: bigint } | null; cancelled: boolean | undefined }>;

beforeEach(() => {
  gate.__setNoticeGateForTests({ reader: async () => notice });
  noRings();
  (FEATURES as Record<string, boolean>).resaleAllowed = true;
  for (const d of ["resales", "resale-listings"]) {
    const at = join(process.cwd(), ".data", d);
    if (existsSync(at)) for (const x of readdirSync(at)) rmSync(join(at, x));
  }
  for (const x of [rows, listings]) x.__restartForTests();
  supply.__resetSaleSupplyForTests();
  reads = 0;
  chain = async () => ({ event: { totalSupply: 50n, nextSlot: 50n }, cancelled: false });
  supply.__setSaleSupplyReaderForTests(async () => { reads++; return chain(); });
});

const feeds = new Map<string, EventFeed>();
let ev = 0;
function liveEvent(over: Record<string, unknown> = {}, type: Record<string, unknown> = {}): string {
  const eventId = EVENTS[ev++]!;
  record.recordEventFeedSigner(eventId, SIGNER, CREATOR, KEY);
  const event = {
    v: 1, eventId, title: "Gig", description: "", imageHash: "00".repeat(32),
    startDate: "2099-01-01T00:00:00.000Z", endDate: "2099-01-02T00:00:00.000Z", location: "Pub",
    creatorAddress: CREATOR, createdAt: "2026-01-01T00:00:00.000Z", encryptionKeyRef: KEY, creatorFeedSigner: SIGNER,
    series: [{
      seriesId: SERIES, name: "GA", description: "", totalSupply: 1000,
      onChainEventId: onChainIdOf(eventId), swarmManifestRef: "02".repeat(32), manifestRef: "03".repeat(32),
      payment: { price: "10", currency: "GBP", stripeEnabled: true }, ...type,
    }],
    resale: { stopsMinutesAfterStart: -60 }, ...over,
  } as unknown as EventFeed;
  service.primeEventCache(eventId, event);
  feeds.set(eventId, event);
  return eventId;
}

let ipSeq = 0;
async function reserve(eventId: string, quantity = 1, resale = true): Promise<{ status: number; json: Record<string, unknown> }> {
  const n = ++ipSeq;
  const res = await app.request(`/api/events/${eventId}/series/${SERIES}/reserve`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "cf-connecting-ip": `198.51.${(n >> 8) & 255}.${n & 255}`,
      "x-client-key": `buyer-key-${n}`,
    },
    body: JSON.stringify({ quantity, ...(resale ? { resale } : {}) }),
  });
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
}
async function claimStatus(eventId: string): Promise<{ status: number; json: Record<string, any> }> {
  const res = await app.request(`/api/events/${eventId}/series/${SERIES}/claim-status`);
  return { status: res.status, json: (await res.json()) as Record<string, any> };
}

accounts.setStripeAccount(CREATOR, "acct_1", true);
let k = 0;
/** A ticket somebody bought at this event, put up again. */
function up(eventId: string, over: { sale?: Record<string, unknown>; contract?: string; price?: number } = {}) {
  const slot = k++, sessionId = `cs_${slot}`, owner = "0x" + (slot + 1).toString(16).padStart(40, "0");
  sales.recordSaleStub({ sessionId, paymentIntentId: `pi_${slot}`, connectedAccountId: "acct_1", eventId, seriesId: SERIES, quantity: 1, amountTotal: 1100, unitPriceMinor: 1000, currency: "gbp", ...over.sale });
  sales.recordSaleSlots(sessionId, onChainIdOf(eventId), over.contract ?? `${CHAIN}:${LEDGER2}`, [slot], undefined, undefined, [owner]);
  return listings.openListing({ eventId, seriesId: SERIES, slot, owner, sessionId, unitPriceMinor: over.price ?? 1000, currency: "gbp", by: { kind: "payer" } }, 1_800_000_000_000 - k)!;
}
const buyer = (n: number) => ({ sessionId: `cs_b${n}`, paymentIntentId: `pi_b${n}`, account: "acct_1" });
const take = (l: NonNullable<ReturnType<typeof up>>, n = 1) => rows.claimResale({
  listingId: l.id, eventId: l.eventId, seriesId: l.seriesId, slot: l.slot, seller: { sessionId: l.sessionId, paymentIntentId: `pi_${l.slot}`, account: "acct_1" }, buyer: buyer(n), currency: "gbp", refundMinor: 1000, unwindMinor: 1100,
})!;
const available = async (eventId: string) => (await claimStatus(eventId)).json.data.resale?.available ?? 0;

test("sold out, then one ticket is put up: it shows as available and one buyer can hold it", async () => {
  const id = liveEvent();
  assert.deepEqual([await available(id), (await reserve(id)).status], [0, 409]);
  up(id);
  const seen = (await claimStatus(id)).json.data;
  assert.deepEqual([seen.available, seen.resale, seen.claimed, seen.totalSupply], [0, { available: 1 }, 50, 50], "still sold as far as the counts go");
  assert.equal((await reserve(id, 1, false)).status, 409, "never one of the organiser's own");
  assert.equal((await reserve(id)).status, 200);
  const second = await reserve(id);
  assert.deepEqual([second.status, second.json.available, second.json.physicalAvailable], [409, 0, 1], "held by somebody, not sold out");
  assert.equal(await available(id), 1, "a page never reads a hold as sold out");
});

const EARLY = { resale: { stopsMinutesAfterStart: -60, beforeSoldOut: true } };

test("the organiser's own and those put up are two stocks: counted, held and sold out apart", async () => {
  chain = async () => ({ event: { totalSupply: 50n, nextSlot: 49n }, cancelled: false });
  const id = liveEvent(EARLY);
  up(id);
  const seen = (await claimStatus(id)).json.data;
  assert.deepEqual([seen.available, seen.resale], [1, { available: 1 }]);
  for (const resale of [true, false]) {
    assert.deepEqual([(await reserve(id, 2, resale)).status, (await reserve(id, 1, resale)).status, (await reserve(id, 1, resale)).status], [409, 200, 409], `resale ${resale}`);
  }
  assert.equal((await claimStatus(id)).json.data.held, 1, "the organiser's own only");
});

test("the organiser still has tickets: nobody new is shown or given one, and whoever was buying carries on", async () => {
  let sold = 50n;
  chain = async () => ({ event: { totalSupply: 50n, nextSlot: sold }, cancelled: false });
  const id = liveEvent();
  up(id);
  up(id);
  const ask = (key: string) => app.request(`/api/events/${id}/series/${SERIES}/reserve`, {
    method: "POST", headers: { "content-type": "application/json", "cf-connecting-ip": `203.0.113.${++ipSeq % 250}`, "x-client-key": key }, body: JSON.stringify({ quantity: 1, resale: true }),
  });
  const mine = (await (await ask("first-buyer")).json()).data;
  assert.ok(mine.reservationId);
  sold = 49n;
  supply.__resetSaleSupplyForTests();
  supply.__setSaleSupplyReaderForTests(async () => chain());
  assert.deepEqual([await available(id), (await ask("second-buyer")).status, (await reserve(id, 1, false)).status], [0, 409, 200]);
  assert.equal((await (await ask("first-buyer")).json()).data.reservationId, mine.reservationId, "theirs already");
  const event = feeds.get(id)!;
  assert.equal(returnsHeld(event, event.series[0]!, onChainIdOf(id), contract), 2, "counted for those there are, as before");
});

test("waves of one ticket: resale of a sold-out one waits for the next, and while that is not known a new buyer is asked to try again", async () => {
  const both = (id: string) => [
    { seriesId: SERIES, name: "GA - Early", totalSupply: 50, tierId: "t1", onChainEventId: onChainIdOf(id), payment: { price: "10", currency: "GBP", stripeEnabled: true } },
    { seriesId: "series-0002", name: "GA - Standard", totalSupply: 50, tierId: "t1", onChainEventId: `0x${id.slice(-2)}${"77".repeat(31)}`, payment: { price: "15", currency: "GBP", stripeEnabled: true } },
  ];
  for (const [next, seen, status, code] of [[0n, 1, 200, undefined], [5n, 0, 409, undefined], [null, 0, 503, "SUPPLY_UNKNOWN"]] as const) {
    const id = liveEvent(), event = feeds.get(id)!;
    registry.recordOnChainEventId(id, "series-0002", both(id)[1]!.onChainEventId, contract);
    service.primeEventCache(id, { ...event, series: both(id) } as unknown as EventFeed);
    supply.__resetSaleSupplyForTests();
    supply.__setSaleSupplyReaderForTests(async (_c, on) => {
      if (on === onChainIdOf(id)) return chain();
      if (next === null) throw new Error("rpc");
      return { event: { totalSupply: 50n, nextSlot: 50n - next }, cancelled: false };
    });
    up(id);
    const r = await reserve(id);
    assert.deepEqual([await available(id), r.status, r.json.code], [seen, status, code], `left of the next: ${next}`);
  }
});

test("a request that does not say which is for the organiser's own, whatever else it says", async () => {
  const id = liveEvent();
  up(id);
  for (const resale of [undefined, false, "true", 1, null]) {
    const res = await app.request(`/api/events/${id}/series/${SERIES}/reserve`, {
      method: "POST", headers: { "content-type": "application/json", "cf-connecting-ip": `203.0.113.${++ipSeq % 250}`, "x-client-key": `odd-key-${ipSeq}` }, body: JSON.stringify({ quantity: 1, resale }),
    });
    assert.equal(res.status, 409, String(resale));
  }
});

test("switched off, on a ticket type that cannot resell, or too late: only the organiser's own tickets", async () => {
  const cases: Array<[string, () => string]> = [
    ["flag", () => { const id = liveEvent(); (FEATURES as Record<string, boolean>).resaleAllowed = false; return id; }],
    ["organiser", () => liveEvent({ resale: undefined })],
    ["closed", () => liveEvent({ startDate: new Date(Date.now() + 30 * 60_000).toISOString() })],
    ["no start", () => liveEvent({ startDate: "" })],
  ];
  for (const [what, make] of cases) {
    const id = make();
    up(id);
    assert.deepEqual([await available(id), (await reserve(id)).status], [0, 409], what);
    (FEATURES as Record<string, boolean>).resaleAllowed = true;
  }
});

test("cancelled on chain, or an event the chain does not know: a listing is no stock", async () => {
  for (const answer of [{ event: { totalSupply: 50n, nextSlot: 50n }, cancelled: true }, { event: null, cancelled: false }]) {
    supply.__resetSaleSupplyForTests();
    supply.__setSaleSupplyReaderForTests(async () => answer);
    const id = liveEvent();
    up(id);
    assert.equal((await reserve(id)).status, 409);
    if (answer.event) assert.equal(await available(id), 0);
  }
});

test("only a listing an order would be given counts", async () => {
  const id = liveEvent();
  up(id, { price: 900 });
  up(id, { sale: { connectedAccountId: "acct_2" } });
  up(id, { contract: "1:0xother" });
  assert.equal(await available(id), 0);
  const l = up(id);
  assert.equal(await available(id), 1);
  // The listing's own file still says open: the row decides.
  const r = take(l);
  assert.deepEqual([listings.getListing(l.id)!.state, await available(id)], ["open", 0]);
  rows.dropResale(r.id);
  assert.equal(await available(id), 1, "given up: stock again");
});

test("the resale records cannot be read: the organiser's own tickets still sell, and none of the others", async () => {
  chain = async () => ({ event: { totalSupply: 50n, nextSlot: 49n }, cancelled: false });
  for (const d of ["resales", "resale-listings"]) {
    const id = liveEvent(EARLY), another = liveEvent(EARLY), file = `${id}.${d === "resales" ? "acct_1." : ""}00000000-0000-4000-8000-00000000000f.json`;
    up(id);
    up(another);
    assert.deepEqual([await available(id), await available(another)], [1, 1]);
    mkdirSync(join(process.cwd(), ".data", d), { recursive: true });
    writeFileSync(join(process.cwd(), ".data", d, file), "{ torn");
    for (const x of [rows, listings]) x.__restartForTests();
    assert.deepEqual([await available(id), (await claimStatus(id)).json.data.available, (await reserve(id)).status, (await reserve(id, 1, false)).status], [0, 1, 503, 200], d);
    assert.deepEqual([await available(another), (await reserve(another)).status], [1, 200], `${d}: another event is none the wiser`);
    rmSync(join(process.cwd(), ".data", d, file));
    for (const x of [rows, listings]) x.__restartForTests();
  }
});

test("what is counted is what orders are given, oldest first", () => {
  const id = liveEvent();
  const all = [up(id), up(id), up(id, { price: 900 }), up(id)];
  const event = feeds.get(id)!, w = wantedFor(event, event.series[0]!, onChainIdOf(id), contract)!;
  const seen = returnsFor(w).map((l) => l.id);
  assert.deepEqual(seen, [all[3]!.id, all[1]!.id, all[0]!.id]);
  let given = 0;
  for (const l of listings.openListings()) if (w.unitPriceMinor === l.unitPriceMinor && take(l, ++given)) assert.ok(seen.includes(l.id));
  assert.deepEqual([given, returnsFor(w).length], [3, 0]);
});

test("the ticket type's own sales have closed: those put up are still on sale, on their own line", async () => {
  chain = async () => ({ event: { totalSupply: 50n, nextSlot: 45n }, cancelled: false });
  const id = liveEvent({}, { saleEnd: "2026-01-01T00:00:00Z" });
  assert.equal(await available(id), 0);
  up(id);
  assert.deepEqual([await available(id), (await reserve(id, 1, false)).status, (await reserve(id)).status], [1, 409, 200]);
  for (const type of [{ saleStart: "2098-01-01T00:00:00Z" }, { gate: { kind: "x" } }]) {
    const no = liveEvent({}, type);
    up(no);
    assert.deepEqual([await available(no), (await reserve(no)).status], [0, 409], JSON.stringify(type));
  }
});

test("one coming down is kept for resale buyers who held before, never because of a hold on the organiser's own", async () => {
  chain = async () => ({ event: { totalSupply: 50n, nextSlot: 40n }, cancelled: false });
  const id = liveEvent(EARLY), l = up(id), event = feeds.get(id)!;
  const held = () => returnsHeld(event, event.series[0]!, onChainIdOf(id), contract);
  assert.equal((await reserve(id, 1, false)).status, 200);
  assert.ok(listings.setWinding(l.id, "WITHDRAWN", Date.now() + 1000));
  assert.equal(held(), 0);
  const other = liveEvent(EARLY), m = up(other), e2 = feeds.get(other)!;
  assert.equal((await reserve(other)).status, 200);
  assert.ok(listings.setWinding(m.id, "WITHDRAWN", Date.now() + 1000));
  assert.equal(returnsHeld(e2, e2.series[0]!, onChainIdOf(other), contract), 1);
});
