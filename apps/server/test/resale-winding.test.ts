/**
 * A ticket held in time is the buyer's to finish buying (lib/resale/winding.ts), whatever happens to resale meanwhile:
 * through the real hold and checkout routes, the real selling rules and the real claim of a paid order. Stood in for: the
 * chain (a local node), Stripe, and the ticket's move, which here always starts.
 */

import test, { after, beforeEach, mock } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { Interface } from "ethers";
import type { Bee } from "@ethersphere/bee-js";
import { buildEditionTree, bytesToHex0x, issuingAddress, manifestV2Digest, signManifestV2, type EventFeed, type ManifestV2Body } from "@woco/shared";

const CHAIN = 42161, LEDGER2 = "0x" + "2e".repeat(20), SERIES = "series-0001";
const EVENTS = Array.from({ length: 240 }, (_, i) => `e0000000-0000-4000-8000-0000000009${(0x10 + i).toString(16)}`);
const onChainIdOf = (eventId: string) => "0x" + eventId.slice(-2).repeat(32);
const ISSUER_KEY = new Uint8Array(32).fill(7), issuer = issuingAddress(ISSUER_KEY);
const body: ManifestV2Body = {
  format: "woco.manifest.v2", totalSupply: 1, issuer, encoding: "cbor-v1", treeScheme: "oz-simple-v1",
  metadataRoot: buildEditionTree([{ format: "woco.edition.v1", seriesId: SERIES, edition: 1, metadata: { name: "GA" }, issuer }]).root,
};
const DIGEST = bytesToHex0x(manifestV2Digest(body));
const BLOB = new TextEncoder().encode(JSON.stringify({ signedManifest: signManifestV2(body, ISSUER_KEY) }));

const dir = mkdtempSync(join(tmpdir(), "woco-resale-winding-"));
mkdirSync(join(dir, ".data"));
writeFileSync(join(dir, ".data", "onchain-events.json"), JSON.stringify(Object.fromEntries(EVENTS.map((e) => [
  `${e}|${SERIES}`, { onChainEventId: onChainIdOf(e), chainId: CHAIN, contract: LEDGER2, version: "ledger2" },
]))));
process.chdir(dir);
process.env.WOCO_EVENT_CHAIN_ID = String(CHAIN);
process.env.BEE_URL = "http://127.0.0.1:1";
process.env.EMAIL_HASH_SECRET ??= "0".repeat(64);
process.env.PAYMENT_QUOTE_SECRET ??= "5".repeat(64);
process.env.FEED_PRIVATE_KEY ??= "11".repeat(32);
process.env.CHECKIN_PASS_SECRET ??= "test-door-pass-secret";
process.env.STRIPE_SECRET_KEY = "sk_test_not_a_real_key";

const abi = new Interface([
  "function getEvent(bytes32) view returns (uint64, uint64, address, bytes32)",
  "function getEventStatus(bytes32) view returns (uint64, bool)",
  "function getSlotData(bytes32, uint256) view returns (address, address, bytes32)",
]);
const ZERO = "0x" + "00".repeat(32);
const chain = { sold: 50n, ends: 4_070_995_200n, owners: new Map<number, string>(), ownersDown: false, asked: 0, onOwner: null as null | (() => void), onEvent: null as null | (() => void) };
function call(data: string): string | null {
  const f = abi.getFunction(data.slice(0, 10));
  if (f?.name === "getEvent") chain.onEvent?.();
  if (f?.name === "getEvent") return abi.encodeFunctionResult(f, [50n, chain.sold, "0x" + "aa".repeat(20), DIGEST]);
  if (f?.name === "getEventStatus") return abi.encodeFunctionResult(f, [chain.ends, false]);
  if (f?.name === "getSlotData" && !chain.ownersDown) {
    chain.asked++;
    chain.onOwner?.();
    const owner = chain.owners.get(Number(abi.decodeFunctionData(f, data)[1]));
    if (owner) return abi.encodeFunctionResult(f, [owner, owner, ZERO]);
  }
  return null;
}
const rpc = createServer((req, res) => {
  let raw = "";
  req.on("data", (d) => (raw += d));
  req.on("end", () => {
    const one = (m: { id: number; method: string; params: Array<{ data: string }> }) => {
      const result = m.method === "eth_chainId" ? "0xa4b1" : m.method === "eth_blockNumber" ? "0x64" : m.method === "eth_call" ? call(m.params[0]!.data) : null;
      return result ? { jsonrpc: "2.0", id: m.id, result } : { jsonrpc: "2.0", id: m.id, error: { code: -32603, message: "not here" } };
    };
    const q = JSON.parse(raw);
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(Array.isArray(q) ? q.map(one) : one(q)));
  });
});
await new Promise<void>((r) => rpc.listen(0, "127.0.0.1", r));
process.env[`RPC_URL_${CHAIN}`] = `http://127.0.0.1:${(rpc.address() as AddressInfo).port}`;
after(() => { rpc.closeAllConnections(); rpc.close(); });

const { FEATURES } = await import("@woco/shared");
const { __setBeeForTests } = await import("../src/config/swarm.js");
const { stripeRoutes } = await import("../src/routes/stripe.js");
const { reservations } = await import("../src/routes/reservations.js");
const { getStripe } = await import("../src/lib/stripe/client.js");
const record = await import("../src/lib/event/feed-signer-record.js");
const service = await import("../src/lib/event/service.js");
const supply = await import("../src/lib/chain/sale-supply.js");
const accounts = await import("../src/lib/stripe/accounts.js");
const sales = await import("../src/lib/stripe/ticket-sales.js");
const listings = await import("../src/lib/resale/store.js");
const stops = await import("../src/lib/resale/stops.js");
const { askUnanswered, consume, endPaid, getReservation, heldBefore, holdFilled, holdsOnReturns, isHeld, markPaid, releasePayingHold } = await import("../src/lib/event/reservation-store.js");
const resales = await import("../src/lib/resale/resales.js");
const L = await import("../src/lib/resale/list.js");
const M = await import("../src/lib/resale/match.js");
const { liveMatchDeps } = await import("../src/lib/resale/match-live.js");
const { liveListDeps } = await import("../src/lib/resale/live.js");
const { invalidateChainEnd } = await import("../src/lib/event/end-date-guard.js");
const { checkin } = await import("../src/routes/checkin.js");
const door = await import("../src/lib/checkin/store.js");
const moves = await import("../src/lib/ticket-move/store.js");
const { noRings } = await import("./helpers/key-ring.js");
const { confirmedNotices } = await import("./helpers/notice.js");
const { readyAttendeeStore } = await import("./helpers/attendee-store.js");

__setBeeForTests({
  downloadData: async () => ({ toUtf8: () => new TextDecoder().decode(BLOB), toUint8Array: () => BLOB }),
  makeFeedReader: () => ({ async downloadPayload() { throw Object.assign(new Error("no feed here"), { status: 404 }); } }),
} as unknown as Bee);
globalThis.fetch = (async () => new Response(BLOB)) as unknown as typeof fetch;
await readyAttendeeStore();
const app = new Hono();
app.route("/api/stripe", stripeRoutes);
app.route("/api/events", reservations);
app.route("/api/checkin", checkin);

type Sent = Record<string, any>;
let sent: Sent[] = [];
getStripe().checkout.sessions.create = (async (p: Sent) => {
  sent.push(p);
  whileStripeWorks?.();
  return { id: `cs_new_${++made}`, url: "https://checkout.stripe.test/x", expires_at: p.expires_at };
}) as never;
let made = 0;
let whileStripeWorks: null | (() => void) = null;
/** Sessions closed at Stripe, and what Stripe says about one that can no longer be. */
let shut: string[] = [];
let paidAlready: string[] = [];
getStripe().checkout.sessions.expire = (async (id: string) => {
  onShut?.(id);
  if (stripeDown || paidAlready.includes(id) || shut.includes(id)) throw new Error("not open");
  shut.push(id);
}) as never;
let stripeDown = false, onShut: null | ((id: string) => void) = null;
const retrieve = (async (id: string) => { if (stripeDown) throw new Error("no answer"); return { status: paidAlready.includes(id) ? "complete" : "expired" }; }) as never;
getStripe().checkout.sessions.retrieve = retrieve;

const CREATOR = ("0x" + "aa".repeat(20)) as `0x${string}`, KEY = "0a".repeat(32);
accounts.setStripeAccount(CREATOR, "acct_1", true);
let reread = () => {};
const flag = (on: boolean) => ((FEATURES as Record<string, boolean>).resaleAllowed = on);

beforeEach(() => {
  flag(true);
  noRings();
  confirmedNotices();
  supply.__resetSaleSupplyForTests();
  Object.assign(chain, { sold: 50n, ends: 4_070_995_200n, ownersDown: false, asked: 0, onOwner: null, onEvent: null });
  sent = [];
  shut = [];
  paidAlready = [];
  whileStripeWorks = null;
  stripeDown = false;
  onShut = null;
  // A sweep reads the event of every listing that is up, and only the current test's can be read here.
  for (const l of listings.openListings()) listings.closeListing(l.id, "TEST");
});

let ev = 0;
/** One test's own, read by several of its helpers. */
const SHARED = EVENTS.at(-1)!;
function liveEvent(over: Record<string, unknown> = {}, type: Record<string, unknown> = {}): string {
  const eventId = EVENTS[ev++]!;
  assert.ok(eventId && eventId !== SHARED, "out of events: two tests would share one");
  record.recordEventFeedSigner(eventId, "0x" + "f0".repeat(20) as `0x${string}`, CREATOR, KEY);
  prime(eventId, over, type);
  return eventId;
}
function prime(eventId: string, over: Record<string, unknown>, type: Record<string, unknown>): void {
  reread = () => prime(eventId, over, type);
  service.primeEventCache(eventId, {
    v: 1, eventId, title: "Gig", description: "", imageHash: "00".repeat(32), startDate: "2098-12-01T00:00:00.000Z", endDate: "2098-12-02T00:00:00.000Z",
    location: "Pub", creatorAddress: CREATOR, createdAt: "2026-01-01T00:00:00.000Z", encryptionKeyRef: KEY, creatorFeedSigner: "0x" + "f0".repeat(20),
    series: [{
      seriesId: SERIES, name: "GA", description: "", totalSupply: 50, onChainEventId: onChainIdOf(eventId), swarmManifestRef: "02".repeat(32), manifestRef: DIGEST,
      payment: { price: "10", currency: "GBP", stripeEnabled: true }, ...type,
    }],
    // Started before the organiser sold out: what is asked here is who keeps a ticket, with both kinds on sale at once.
    resale: { stopsMinutesAfterStart: -60, beforeSoldOut: true }, ...over,
  } as unknown as EventFeed);
}

let k = 0;
/** A ticket somebody bought at this event an hour ago, put up. */
function up(eventId: string) {
  const slot = k++, sessionId = `cs_${slot}`, owner = "0x" + (slot + 1).toString(16).padStart(40, "0");
  sales.recordSaleStub({ sessionId, paymentIntentId: `pi_${slot}`, connectedAccountId: "acct_1", eventId, seriesId: SERIES, quantity: 1, amountTotal: 1100, unitPriceMinor: 1000, currency: "gbp" });
  sales.recordSaleSlots(sessionId, onChainIdOf(eventId), `${CHAIN}:${LEDGER2}`, [slot], undefined, undefined, [owner]);
  sales.getSale(sessionId)!.recordedAt = new Date(Date.now() - 3_600_000).toISOString();
  chain.owners.set(slot, owner);
  return listings.openListing({ eventId, seriesId: SERIES, slot, owner, sessionId, unitPriceMinor: 1000, currency: "gbp", by: { kind: "payer" } })!;
}

let ip = 0;
async function post(path: string, body: unknown, browser?: string): Promise<{ status: number; json: Record<string, any> }> {
  const n = ++ip;
  const res = await app.request(path, {
    method: "POST", headers: { "content-type": "application/json", "cf-connecting-ip": `198.51.100.${n}`, "x-client-key": browser ?? `buyer-key-${n}` }, body: JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json()) as Record<string, any> };
}
const hold = async (eventId: string, quantity = 1, resale = true): Promise<string> => {
  const r = await post(`/api/events/${eventId}/series/${SERIES}/reserve`, { quantity, ...(resale ? { resale } : {}) });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  return (r.json.data ?? r.json).reservationId as string;
};
/** One of the organiser's own. */
const own = (eventId: string, quantity = 1) => hold(eventId, quantity, false);
const checkout = (eventId: string, reservationId?: string, quantity = 1, resale = true) =>
  post("/api/stripe/create-checkout", { eventId, seriesId: SERIES, claimerEmail: "buyer@example.com", quantity, ...(resale ? { resale } : {}), ...(reservationId ? { reservationId } : {}) });
const total = (p: Sent) => p.line_items.reduce((n: number, l: Sent) => n + l.price_data.unit_amount * l.quantity, 0);
const _minutes = (p: Sent) => (p.expires_at - Date.now() / 1000) / 60;

const last = () => `cs_new_${made}`;

const MIN = 60_000, T0 = Date.now() + 60 * MIN;
const at = (l: { eventId: string; slot: number }) => ({ eventId: l.eventId, seriesId: SERIES, edition: l.slot + 1 });
const withdraw = async (l: ReturnType<typeof up>) => {
  const { mintResaleToken } = await import("../src/lib/resale/token.js");
  const r = await L.followLink(liveListDeps, mintResaleToken({ act: "withdraw", listingId: l.id }));
  assert.ok(r.ok || ["BEING_BOUGHT", "SOLD"].includes(r.code), JSON.stringify(r));
  return r.ok ? r.data.comesDownBy : r.code;
};
const sweep = () => L.closeStaleListings(liveListDeps);
const state = (l: { id: string }) => { const x = listings.getListing(l.id)!; return x.state === "open" && x.winding ? "coming down" : x.state === "closed" ? x.closedFor : x.state; };
const over = (eventId: string) => prime(eventId, { resale: undefined }, {});
const refused = async (eventId: string) => (await post(`/api/events/${eventId}/series/${SERIES}/reserve`, { quantity: 1, resale: true })).status === 409;

/** A session as Stripe has it: payable until its time, unless closed. */
interface Page { id: string; eventId: string; holdId?: string; quantity: number; p: Sent; until: number }
/** What the last page was refused with. */
let why = "";
async function page(eventId: string, holdId?: string, quantity = 1, resale = true): Promise<Page | null> {
  const before = sent.length, r = await checkout(eventId, holdId, quantity, resale);
  why = r.json.error ?? "";
  if (r.status !== 200) return null;
  assert.equal(sent.length, before + 1);
  const p = sent.at(-1)!;
  return { id: last(), eventId, holdId, quantity, p, until: p.expires_at ? p.expires_at * 1000 : Date.now() + 24 * 60 * MIN };
}
const ownPage = (eventId: string, holdId: string, quantity = 1) => page(eventId, holdId, quantity, false);
/** For one of the organiser's own. */
const ordinary = (g: Page) => g.p.metadata.resale !== "1";
const payable = (g: Page) => !shut.includes(g.id) && !paidAlready.includes(g.id) && Date.now() < g.until;
/** When Stripe took the money. The order may reach us much later. */
const charge = (g: Page): void => void paidAlready.push(g.id);
/** The paid order, as fulfilment does it: a resale order from the listings only, another minted, and the hold let go. Returns the tickets it is short of. */
async function pay(g: Page): Promise<number> {
  busy = 0;
  if (!paidAlready.includes(g.id)) charge(g);
  // As the webhook does, before and as fulfilment takes it.
  markPaid(g.id);
  markPaid(g.id, true);
  const m = g.p.metadata as Record<string, string>, amount = total(g.p);
  sales.recordSaleStub({ sessionId: g.id, paymentIntentId: `pi_${g.id}`, connectedAccountId: "acct_1", eventId: g.eventId, seriesId: SERIES, quantity: g.quantity, amountTotal: amount, unitPriceMinor: 1000, currency: "gbp" });
  const order = m.resale !== "1" ? null : M.claimForOrder({
    sessionId: g.id, paymentIntentId: `pi_${g.id}`, account: "acct_1", eventId: g.eventId, seriesId: SERIES, onChainEventId: onChainIdOf(g.eventId),
    contract: { version: "ledger2", address: LEDGER2, chainId: CHAIN }, quantity: g.quantity, amountTotal: amount, currency: "gbp", to: { email: "b@example.com" },
    ...(m.reservationId ? { holdId: m.reservationId } : {}), heldAt: Date.parse(m.resaleHeldAt!), resaleBy: Date.parse(m.resaleBy!),
  }, {
    ...liveMatchDeps, isSaleOnDisk: () => true, recordOrderRef: () => true, runMove: () => {}, askAgainMs: 1, // The clock stands still here: a ticket never sold for "try again" ends by count, not by time.
    takingSales: () => busy < 200,
    sellable: async (l, held) => { const r = await liveMatchDeps.sellable(l, held); if (!r.ok) said.push(r.code); if (!r.ok && r.status === 503) busy++; return r; },
    startMove: async (r) => {
      onMove?.(r.slot, g);
      assert.ok(Date.parse(r.notAfter!) > Date.now(), "its deadline is not already past");
      moved.push(r.slot);
      resales.moveMade(r.resaleId!, `move-${r.slot}`);
      return { ok: true, move: { id: `move-${r.slot}` } as never };
    },
  }, (n) => m.reservationId && holdFilled(m.reservationId, n, g.id));
  if (order) await order.take("ab".repeat(32));
  let short = g.quantity - (order?.kept().length ?? 0);
  if (!order) while (short > 0 && chain.sold < 50n) { chain.sold++; short--; }
  supply.__resetSaleSupplyForTests();
  if (m.reservationId) consume(m.reservationId, g.id);
  endPaid(g.id);
  return short;
}
let onMove: null | ((slot: number, g: Page) => void) = null;
let moved: number[] = [];
/** What the selling rules refused, for a failure to be read. */
let said: string[] = [], busy = 0;
const clock = async (t: { after(f: () => void): void }, now = T0) => {
  mock.timers.enable({ apis: ["Date"], now });
  t.after(() => mock.timers.reset());
  moved = [];
  onMove = null;
};
/** The feed read again, as it was last: a cached event is read again after ten minutes, and there is no Swarm here. */
const pass = (min: number) => { mock.timers.tick(min * MIN); reread(); };

test("the seller changes their mind while somebody is paying: that buyer gets it, and nobody new is given it", async (t) => {
  await clock(t);
  const id = liveEvent(), l = up(id), g = (await page(id, await hold(id)))!;
  const by = await withdraw(l);
  assert.deepEqual([state(l), await refused(id), shut], ["coming down", true, []]);
  assert.ok(Date.parse(by!) - Date.now() <= 47 * MIN && Date.parse(by!) > Date.now());
  assert.deepEqual([await pay(g), moved], [0, [l.slot]]);
});

test("nobody is paying: down there and then; the organiser's own unsold tickets cover nobody who is", async (t) => {
  await clock(t);
  const alone = liveEvent(), a = up(alone);
  assert.deepEqual([await withdraw(a), state(a)], [undefined, "WITHDRAWN"]);
  chain.sold = 40n;
  const id = liveEvent(), l = up(id);
  await hold(id);
  assert.deepEqual([typeof (await withdraw(l)), state(l)], ["string", "coming down"]);
  pass(11);
  await sweep();
  assert.equal(state(l), "WITHDRAWN");
});

test("two are up and one is held: the one taken down goes, and the other is the buyer's", async (t) => {
  await clock(t);
  const id = liveEvent(), a = up(id), b = up(id), g = (await page(id, await hold(id)))!;
  assert.deepEqual([await withdraw(a), state(a), state(b)], [undefined, "WITHDRAWN", "open"]);
  assert.deepEqual([await pay(g), moved], [0, [b.slot]]);
});

test("resale is switched off, with a hold and no page yet: they may still pay, and it comes down after them", async (t) => {
  await clock(t);
  const id = liveEvent(), l = up(id), held = await hold(id);
  over(id);
  assert.equal(await refused(id), true);
  await sweep();
  assert.equal(state(l), "open", "one read may be of an older event");
  await sweep();
  assert.equal(state(l), "coming down");
  pass(9);
  const g = (await page(id, held))!;
  pass(31);
  await sweep();
  assert.deepEqual([payable(g), await pay(g), moved], [true, 0, [l.slot]]);
});

test("switched off with one of two held: the other is no new buyer's", async (t) => {
  await clock(t);
  const id = liveEvent();
  up(id), up(id);
  await hold(id);
  over(id);
  assert.equal(await refused(id), true);
});

test("coming down, and the hold is too old for another page: refused, though resale is open", async (t) => {
  await clock(t);
  const id = liveEvent(), l = up(id), held = await hold(id);
  await page(id, held);
  await withdraw(l);
  pass(12);
  const r = await checkout(id, held);
  assert.deepEqual([r.status, /haven't been charged/.test(r.json.error)], [409, true]);
});

test("a hold of the organiser's own keeps nobody's up; those staying up sell first", async (t) => {
  await clock(t);
  chain.sold = 40n;
  const id = liveEvent();
  const a = up(id), b = up(id);
  await own(id);
  assert.equal(holdsOnReturns(id, SERIES).seats, 0);
  listings.setWinding(a.id, "WITHDRAWN");
  assert.deepEqual(listings.openListingsOf(id, SERIES).map((l) => l.id), [b.id, a.id]);
});

test("an order has it and only its record says so yet: not taken down under it", async (t) => {
  await clock(t);
  const id = liveEvent(), l = up(id);
  listings.setWinding(l.id, "WITHDRAWN");
  assert.ok(resales.claimResale({ listingId: l.id, eventId: id, seriesId: SERIES, slot: l.slot, seller: { sessionId: l.sessionId, paymentIntentId: `pi_${l.slot}`, account: "acct_1" }, buyer: { sessionId: "cs_x", paymentIntentId: "pi_x", account: "acct_1" }, currency: "gbp", refundMinor: 1000, unwindMinor: 1100 }));
  await liveListDeps.settleWinding(id, SERIES);
  assert.equal(state(l), "coming down");
});

test("saved to an account, or given a new code: at once when nobody is paying, not while somebody is", async (t) => {
  await clock(t);
  const id = liveEvent(), a = up(id), off = (l: typeof a) => L.offSaleFor(liveListDeps, l, "SAVED_TO_ACCOUNT");
  assert.deepEqual([await off(a), state(a), await off(a)], [true, "SAVED_TO_ACCOUNT", true]);
  const b = up(id), g = (await page(id, await hold(id)))!;
  assert.deepEqual([await off(b), state(b)], [false, "coming down"]);
  assert.deepEqual([await pay(g), await off(b), moved], [0, false, [b.slot]]);
});

test("when a move may no longer begin", () => {
  const stop = T0, h = 60 * MIN;
  assert.equal(M.moveBy({ closesAtMs: stop - 9 * h }, stop), stop + 3 * MIN, "stopped early: the buyer's own time");
  assert.equal(M.moveBy({ closesAtMs: NaN }, stop), stop + 3 * MIN, "switched off");
  assert.equal(M.moveBy({ closesAtMs: stop }, stop - h), stop + 50 * MIN);
  assert.equal(M.moveBy({ closesAtMs: stop, endMs: stop + 20 * MIN }, stop), stop + 15 * MIN, "never into the event's end");
});

test("they never pay: it is down once their time is up", async (t) => {
  await clock(t);
  const id = liveEvent(), l = up(id);
  await page(id, await hold(id));
  await withdraw(l);
  pass(36);
  await sweep();
  assert.equal(state(l), "coming down");
  pass(12);
  await sweep();
  assert.equal(state(l), "WITHDRAWN");
});

test("held a minute before resale stops, paid 40 minutes after: theirs; a second page then is refused with nothing charged", async (t) => {
  await clock(t);
  const id = liveEvent({ startDate: new Date(T0 + 61 * MIN).toISOString() }), l = up(id), held = await hold(id);
  pass(9);
  const g = (await page(id, held))!;
  assert.equal(await refused(id), true, "stopped for everybody else");
  pass(3);
  const again = await checkout(id, held);
  assert.deepEqual([again.status, /haven't been charged/.test(again.json.error), sent.length], [409, true, 1]);
  pass(28);
  assert.deepEqual([payable(g), await pay(g), moved], [true, 0, [l.slot]]);
});

test("the seller puts it back up while it is coming down: on sale to everybody again", async (t) => {
  await clock(t);
  const id = liveEvent(), l = up(id);
  await hold(id);
  await withdraw(l);
  pass(1);
  const r = await L.followLink({ ...liveListDeps, cardLimit: 10, sellerCard: async () => "card" }, (await import("../src/lib/resale/token.js")).mintResaleToken({
    act: "list", eventId: id, seriesId: SERIES, slot: l.slot, owner: l.owner, inbox: "", exp: Date.now() + 15 * MIN }));
  assert.ok(r.ok, JSON.stringify(r));
  assert.equal(state(l), "open");
});

test("past its ten minutes, and somebody else wants the last one: its page is closed before they are given it", async (t) => {
  await clock(t);
  const id = liveEvent(), l = up(id), late = (await page(id, await hold(id)))!;
  pass(11);
  const g = (await page(id, await hold(id)))!;
  assert.deepEqual([shut, payable(late)], [[late.id], false], "nothing to refund: it can no longer be paid");
  assert.deepEqual([await pay(g), moved], [0, [l.slot]]);
});

test("the seller got in, or their payment was sent back: no hold keeps that one", async (t) => {
  await clock(t);
  const id = liveEvent(), l = up(id), held = await hold(id);
  await withdraw(l);
  sales.getSale(l.sessionId)!.partialRefund = { at: new Date().toISOString() } as never;
  assert.deepEqual([(await checkout(id, held)).status, state(l)], [409, "PART_REFUNDED"]);
});

/** Two buyers at the last of the organiser's own and one listed: a slow one on the organiser's, another on the listed ticket. */
async function slowPayer() {
  chain.sold = 49n;
  const id = liveEvent(), l = up(id), slow = (await ownPage(id, await own(id)))!, g = (await page(id, await hold(id)))!;
  pass(11);
  return { id, l, slow, g };
}

for (const [how, end] of [["withdrawn", withdraw], ["switched off", async (_l: unknown, id: string) => { over(id); await sweep(); await sweep(); }]] as const) {
  test(`${how} while somebody pays, and a slow buyer then takes the organiser's last own: both are served`, async (t) => {
    await clock(t);
    const { id, l, slow, g } = await slowPayer();
    await end(l, id);
    assert.equal(state(l), "coming down");
    assert.deepEqual([await pay(slow), await pay(g), moved], [0, 0, [l.slot]]);
  });
}

test("coming down: nobody who comes after counts on it, and a hold of the organiser's own does not keep it up", async (t) => {
  await clock(t);
  chain.sold = 49n;
  const id = liveEvent(), l = up(id);
  await hold(id);
  await withdraw(l);
  assert.equal(await refused(id), true);
  pass(11);
  const first = await own(id);
  assert.equal(await refused(id), true, "one of the organiser's own is left, and it is not a resale one");
  await sweep();
  assert.equal(state(l), "WITHDRAWN");
  assert.deepEqual([await pay((await ownPage(id, first))!), moved], [0, []]);
});

test("coming down: a buyer who came after, on another listed ticket, does not keep it up", async (t) => {
  await clock(t);
  const id = liveEvent(), l = up(id);
  await hold(id);
  await withdraw(l);
  pass(11);
  up(id);
  await hold(id);
  assert.equal(holdsOnReturns(id, SERIES).seats, 1);
  await sweep();
  assert.equal(state(l), "WITHDRAWN");
});

test("past the closing time, before any sweep: nobody new counts on it", async (t) => {
  await clock(t);
  chain.sold = 49n;
  const id = liveEvent({ startDate: new Date(T0 + 65 * MIN).toISOString() });
  up(id);
  await own(id);
  pass(6);
  assert.equal(await refused(id), true);
});

test("paid in time, and we hear of it an hour late: still theirs, withdrawn or closed", async (t) => {
  await clock(t);
  for (const end of [withdraw, async (l: ReturnType<typeof up>) => { over(l.eventId); }]) {
    const id = liveEvent(), l = up(id), g = (await page(id, await hold(id)))!;
    await end(l);
    pass(31);
    assert.ok(payable(g));
    charge(g);
    for (let i = 0; i < 6; i++) { pass(10); await sweep(); }
    assert.equal(state(l), "coming down", "Stripe says it was paid");
    assert.deepEqual([await pay(g), moved.at(-1)], [0, l.slot]);
  }
});

test("a page that ran out unpaid, and Stripe cannot be asked: it stays until Stripe answers", async (t) => {
  await clock(t);
  const id = liveEvent(), l = up(id);
  await page(id, await hold(id));
  await withdraw(l);
  pass(48);
  const api = getStripe().checkout.sessions, { expire, retrieve } = api;
  api.expire = api.retrieve = (async () => { throw new Error("down"); }) as never;
  await sweep();
  Object.assign(api, { expire, retrieve });
  assert.equal(state(l), "coming down");
  await sweep();
  assert.equal(state(l), "WITHDRAWN");
});

test("held on the organiser's own, which then sell out: refused, never moved to a listed ticket", async (t) => {
  await clock(t);
  chain.sold = 49n;
  const id = liveEvent(), held = await own(id), l = up(id);
  chain.sold = 50n;
  supply.__resetSaleSupplyForTests();
  assert.equal(await ownPage(id, held), null);
  await withdraw(l);
  assert.equal(state(l), "WITHDRAWN", "nor does it keep one up");
});

test("a listing file cannot be read: none that a buyer needs comes down", async (t) => {
  await clock(t);
  const id = liveEvent(), l = up(id), g = (await page(id, await hold(id)))!;
  await withdraw(l);
  const bad = join(process.cwd(), ".data", "resale-listings", `${id}.00000000-0000-4000-8000-000000000000.json`);
  writeFileSync(bad, "{not json");
  t.after(() => { rmSync(bad, { force: true }); listings.__restartForTests(); });
  listings.__restartForTests();
  assert.equal(listings.listingsReadable(), false);
  await liveListDeps.settleWinding(id, SERIES);
  assert.deepEqual([state(l), await pay(g), moved], ["coming down", 0, [l.slot]]);
});

test("switched off and on again: what was coming down for that is up again; what its seller took down is not", async (t) => {
  await clock(t);
  const id = liveEvent(), a = up(id), b = up(id);
  await hold(id, 2);
  await withdraw(b);
  over(id);
  await sweep(); await sweep();
  assert.deepEqual([state(a), state(b)], ["coming down", "coming down"]);
  prime(id, {}, {});
  await sweep();
  assert.deepEqual([state(a), state(b)], ["open", "coming down"]);
});

test("resale is stopped for good while somebody is paying and somebody else holds one: both get theirs, and nobody new does", async (t) => {
  await clock(t);
  const id = liveEvent(), a = up(id), b = up(id), c = up(id);
  const paying = (await page(id, await hold(id)))!, held = await hold(id);
  assert.equal(stops.stopResale(id, "organiser"), true);
  assert.equal(await refused(id), true);
  await sweep(); await sweep();
  const then = (await page(id, held))!;
  assert.deepEqual([await pay(paying), await pay(then), moved.length], [0, 0, 2]);
  await sweep();
  assert.deepEqual([a, b, c].filter((l) => state(l) === "RESALE_CLOSED").length, 1, "and the third never sells");
  assert.equal(await refused(id), true);
});

test("its seller takes it down while the sweep is looking: that is why it comes down, and resale opening again does not put it back", async (t) => {
  await clock(t);
  const id = liveEvent(), l = up(id);
  await hold(id);
  over(id);
  await sweep();
  let during = async () => { during = async () => {}; await withdraw(l); };
  await L.closeStaleListings({ ...liveListDeps, eventEndMs: async (...a) => { await during(); return liveListDeps.eventEndMs(...a); }, getEvent: async (e) => { await during(); return liveListDeps.getEvent(e); } });
  assert.equal(listings.getListing(l.id)!.winding?.why, "WITHDRAWN");
  prime(id, {}, {});
  await sweep();
  assert.equal(state(l), "coming down");
});

test("an order on an ordinary page and one on the listed ticket, paid in one moment after resale stops: both are served", async (t) => {
  await clock(t);
  chain.sold = 49n;
  const id = liveEvent({ startDate: new Date(T0 + 65 * MIN).toISOString() });
  up(id);
  const x = (await ownPage(id, await own(id)))!, b = (await page(id, await hold(id)))!;
  pass(6);
  assert.deepEqual([await Promise.all([pay(x), pay(b)]), moved.length], [[0, 0], 1]);
});

test("the event's end onchain is earlier than its page says: no new hold after the true closing time", async (t) => {
  await clock(t);
  const id = liveEvent({ startDate: new Date(T0 + 24 * 60 * MIN).toISOString() });
  up(id);
  assert.equal(await refused(id), false);
  chain.ends = BigInt(Math.floor((T0 + 65 * MIN) / 1000));
  invalidateChainEnd({ version: "ledger2", address: LEDGER2, chainId: CHAIN }, onChainIdOf(id));
  await sweep();
  pass(11);
  assert.equal(await refused(id), true);
});

test("a trim leaves alone the page of somebody paying for one that is coming down", async (t) => {
  await clock(t);
  const { trimToStock } = await import("../src/lib/resale/trim.js");
  const id = liveEvent(), l = up(id), g = (await page(id, await hold(id)))!;
  await withdraw(l);
  await trimToStock(id, SERIES);
  assert.deepEqual([state(l), shut, payable(g)], ["coming down", [], true]);
});

test("held on one listed ticket, which then goes: not given another that was already coming down", async (t) => {
  await clock(t);
  const id = liveEvent(), l = up(id);
  await hold(id);
  await withdraw(l);
  pass(5);
  const m = up(id);
  pass(6);
  const held = await hold(id);
  listings.closeListing(m.id, "TEST");
  assert.equal(state(l), "coming down");
  assert.equal((await checkout(id, held)).status, 409);
});

test("an order for the organiser's own and one for those put up: each gets its own", async (t) => {
  await clock(t);
  chain.sold = 48n;
  const id = liveEvent();
  up(id), up(id);
  const x = (await ownPage(id, await own(id, 2), 2))!, b = (await page(id, await hold(id, 2), 2))!;
  assert.deepEqual([ordinary(x), ordinary(b)], [true, false]);
  assert.deepEqual([await pay(x), moved.length, await pay(b), moved.length], [0, 0, 0, 2]);
});

test("taken off sale for a second reason: it began to come down at the first", () => {
  const l = up(liveEvent()), first = Date.now();
  assert.ok(listings.setWinding(l.id, "RESALE_OFF", first) && listings.setWinding(l.id, "WITHDRAWN", first + MIN));
  assert.deepEqual(listings.getListing(l.id)!.winding, { why: "WITHDRAWN", at: new Date(first).toISOString() });
});

test("a buyer who may have either gets the one coming down: the other can serve somebody new", async (t) => {
  await clock(t);
  const id = liveEvent(), l = up(id), g = (await page(id, await hold(id)))!;
  await withdraw(l);
  pass(1);
  const m = up(id);
  assert.deepEqual([await pay(g), moved, state(m)], [0, [l.slot], "open"]);
});

test("the organiser's own sales have closed, and the listed ticket is coming down: its holder can still pay", async (t) => {
  await clock(t);
  chain.sold = 40n;
  const id = liveEvent({}, { saleEnd: "2026-01-01T00:00:00Z" }), l = up(id), held = await hold(id);
  await withdraw(l);
  assert.equal(await refused(id), true);
  const g = (await page(id, held))!;
  assert.deepEqual([await pay(g), moved], [0, [l.slot]]);
});

test("two coming down and two held, one of whom may only have the second: neither goes", async (t) => {
  await clock(t);
  chain.sold = 49n;
  const id = liveEvent(), slow = (await ownPage(id, await own(id)))!;
  pass(11);
  const w = up(id), h1 = await hold(id);
  pass(1);
  await withdraw(w);
  pass(1);
  const l = up(id), other = up(id), h2 = await hold(id), g2 = (await page(id, h2))!, g1 = (await page(id, h1))!;
  listings.closeListing(other.id, "TEST");
  pass(1);
  await withdraw(l);
  assert.deepEqual([state(w), state(l)], ["coming down", "coming down"]);
  assert.deepEqual([await pay(slow), await pay(g2), await pay(g1), moved], [0, 0, 0, [l.slot, w.slot]]);
});

test("paid in time and heard of late: given the one kept for them, which nobody after them may have", async (t) => {
  await clock(t);
  chain.sold = 49n;
  const id = liveEvent(), w = up(id);
  await own(id);
  const g = (await page(id, await hold(id)))!;
  pass(1);
  await withdraw(w);
  pass(30);
  charge(g);
  pass(9);
  await sweep();
  const l = up(id);
  assert.equal(await refused(id), true, "the paid one still counts");
  mock.timers.tick(1); // Two put up in one millisecond sell in either order.
  up(id);
  const later = (await page(id, await hold(id)))!;
  assert.deepEqual([await pay(g), await pay(later), moved], [0, 0, [w.slot, l.slot]]);
});

test("their page has run out and it was paid: letting go of the hold is refused, and the ticket stays theirs", async (t) => {
  await clock(t);
  const id = liveEvent(), w = up(id), held = await hold(id), g = (await page(id, held))!;
  pass(1);
  await withdraw(w);
  pass(30);
  charge(g);
  pass(9);
  assert.equal((await post(`/api/events/${id}/series/${SERIES}/reserve/release`, { reservationId: held })).status, 409);
  await sweep();
  assert.deepEqual([state(w), await pay(g), moved], ["coming down", 0, [w.slot]]);
});

test("a page that ran out unpaid: the hold is let go of, and nothing is kept for it", async (t) => {
  await clock(t);
  const id = liveEvent(), w = up(id), held = await hold(id);
  await page(id, held);
  await withdraw(w);
  pass(40);
  assert.equal((await post(`/api/events/${id}/series/${SERIES}/reserve/release`, { reservationId: held })).status, 200);
  assert.equal(holdsOnReturns(id, SERIES).seats, 0);
});

test("two coming down, and a buyer who may have either: given the first, the other is somebody's only one", async (t) => {
  await clock(t);
  const { trimToStock } = await import("../src/lib/resale/trim.js");
  const id = liveEvent(), b = up(id);
  pass(1);
  const a = up(id), h1 = await hold(id), gone = await hold(id);
  await withdraw(a);
  await post(`/api/events/${id}/series/${SERIES}/reserve/release`, { reservationId: gone });
  pass(1);
  const c = up(id), h2 = await hold(id), g1 = (await page(id, h1))!, g2 = (await page(id, h2))!;
  listings.closeListing(c.id, "TEST");
  await withdraw(b);
  assert.deepEqual([state(a), state(b)], ["coming down", "coming down"]);
  await trimToStock(id, SERIES);
  assert.deepEqual(shut, [], "there is one for each of them");
  assert.deepEqual([await pay(g1), await pay(g2), moved], [0, 0, [a.slot, b.slot]]);
});

test("a ticket that goes leaves one coming down: the page of a buyer who may not have that one is closed", async (t) => {
  await clock(t);
  const { trimToStock } = await import("../src/lib/resale/trim.js");
  const id = liveEvent(), w = up(id), g1 = (await page(id, await hold(id)))!;
  await withdraw(w);
  pass(1);
  const others = [up(id), up(id)], g2 = (await page(id, await hold(id)))!;
  // The first lets go, and those that covered the second go too.
  const first = g1.holdId!;
  for (const l of others) listings.closeListing(l.id, "TEST");
  assert.equal((await post(`/api/events/${id}/series/${SERIES}/reserve/release`, { reservationId: first })).status, 200);
  await trimToStock(id, SERIES);
  assert.deepEqual([shut.includes(g2.id), isHeld(g2.holdId!)], [true, false]);
});

test("the last listed ticket is held: a slow buyer's page for one of the organiser's own is not closed for the next resale buyer, nor the other way", async (t) => {
  await clock(t);
  chain.sold = 49n;
  const id = liveEvent(), slow = (await ownPage(id, await own(id)))!;
  pass(11);
  up(id);
  const g = (await page(id, await hold(id)))!;
  assert.equal(await refused(id), true);
  assert.deepEqual([shut, payable(slow)], [[], true]);
  const next = await own(id);
  assert.deepEqual([shut, payable(g), isHeld(next)], [[slow.id], true, true], "its own kind's page is");
});

test("paid, and its hold is gone: the ticket somebody else holds now stays theirs", async (t) => {
  await clock(t);
  const id = liveEvent(), l = up(id), g = (await page(id, await hold(id)))!;
  await releasePayingHold(g.holdId!, async () => "expired");
  const later = (await page(id, await hold(id)))!;
  assert.deepEqual([await pay(g), await pay(later), moved], [1, 0, [l.slot]]);
});

test("any order of events: a page begun in time, and paid while Stripe lets it be, never ends in a refund", async (t) => {
  await clock(t);
  const seeds = Number(process.env.WINDING_SEEDS ?? 60), first = Number(process.env.WINDING_FIRST ?? 1);
  assert.ok(seeds <= 300, "the clock runs on from seed to seed: past this the order storage has expired, and nothing is sold");
  record.recordEventFeedSigner(SHARED, "0x" + "f0".repeat(20) as `0x${string}`, CREATOR, KEY);
  let paid = 0, wound = 0, refusals = 0, late = 0, plain = 0, slowNews = 0, windingSold = 0, veryLate = 0, letGo = 0, gone = 0, opened = 0, shutOut = 0;
  let due: Array<{ g: Page; at: number; paidAt: number }> = [];
  onMove = (slot, g) => {
    const l = listings.listingFor(g.eventId, SERIES, slot);
    if (!l?.winding) return;
    windingSold++;
    assert.ok(givenAt.get(g.holdId!)! <= Date.parse(l.winding.at), "a ticket coming down went to somebody who came after");
  };
  const givenAt = new Map<string, number>();
  const codes: Record<string, number> = {};
  const { readSale } = await import("../src/lib/resale/trim.js"), { returnsHeld } = await import("../src/lib/resale/stock.js");
  /** Tickets left for this hold once those before it have theirs; with none named, those no hold needs. */
  const spare = async (holdId?: string) => {
    const s = (await readSale(SHARED, SERIES))!;
    return returnsHeld(s.event, s.series, s.onChainEventId, s.contract)! - heldBefore(SHARED, SERIES, "resale", holdId);
  };
  for (let seed = first; seed < first + seeds; seed++) {
    let x = seed * 2654435761 >>> 0;
    const rnd = (n: number) => ((x = Math.imul(x ^ (x >>> 15), 2246822519) + 0x9e3779b9 >>> 0) >>> 4) % n;
    mock.timers.setTime(T0 + (seed - first) * 120 * MIN);
    chain.sold = BigInt(48 + rnd(3));
    // Every other event waits for the organiser to sell out, and they add tickets half-way, then sell out again.
    const waits = seed % 2 === 1;
    const organiserHas = (n: number) => { chain.sold = BigInt(50 - n); supply.__resetSaleSupplyForTests(); };
    if (waits) chain.sold = 50n;
    supply.__resetSaleSupplyForTests();
    sent = []; shut = []; paidAlready = []; moved = []; said = []; due = [];
    const id = SHARED;
    // One event for all: its records start clean each time.
    for (const l of listings.liveListings()) if (l.eventId === id) listings.closeListing(l.id, "TEST");
    const ups = Array.from({ length: 1 + rnd(3) }, () => up(id));
    const stops = 20 + rnd(60);
    let isOver = false;
    const startDate = new Date(Date.now() + (stops + 60) * MIN).toISOString();
    const setting = (on: boolean) => prime(id, on ? { startDate, ...(waits ? { resale: { stopsMinutesAfterStart: -60 } } : {}) } : { resale: undefined }, {});
    setting(true);
    const stopAt = Date.now() + stops * MIN, trail: string[] = [], holds: Array<{ id: string; q: number; resale: boolean }> = [], pages: Page[] = [], asked = new Map<string, number>();
    const say = (s: string) => trail.push(`${Math.round((Date.now() - stopAt) / MIN)}:${s}`);
    // By step, not by the clock: it stands still between two of them.
    const served = async (g: Page) => {
      const short = await pay(g);
      say(`pay ${g.id} short ${short}`);
      // No excuse, however long ago its ten minutes ran out or the money was taken: a page that can be paid has its tickets.
      assert.equal(short, 0, `seed ${seed}: a buyer whose payment Stripe took is refunded (${said}): ${trail.join(" | ")}`);
      paid++;
      if (Date.now() > givenAt.get(g.holdId!)! + 10 * MIN) late++;
      if (ordinary(g)) plain++;
      for (const c of said.splice(0)) codes[c] = (codes[c] ?? 0) + 1;
    };
    const news = async () => {
      const now = due.filter((d) => d.at <= Date.now());
      due = due.filter((d) => d.at > Date.now());
      slowNews += now.length;
      for (const d of now) if (Date.now() > d.g.until + 5 * MIN) veryLate++;
      // Two may reach us in the same moment.
      await Promise.all(now.map((d) => served(d.g)));
    };
    for (let step = 0; step < 26; step++) {
      await news();
      if (waits && step === 9) { organiserHas(2); say("more added"); }
      const wanted = holds.some((h) => !h.resale && isHeld(h.id)) || due.some((d) => ordinary(d.g));
      if (waits && step >= 15 && chain.sold !== 50n && !wanted) { organiserHas(0); say("sold out again"); }
      const what = rnd(10);
      const shutNow = isOver || Date.now() >= stopAt;
      if (what <= 1) {
        const q = 1 + rnd(2), resale = rnd(3) > 0, r = await post(`/api/events/${id}/series/${SERIES}/reserve`, { quantity: q, ...(resale ? { resale } : {}) });
        say(`hold ${resale ? "resale" : "own"} ${q} ${r.status}`);
        if (r.status !== 200 && resale && waits && chain.sold !== 50n && !shutNow) shutOut++;
        if (r.status === 200) {
          holds.push({ id: (r.json.data ?? r.json).reservationId, q, resale });
          givenAt.set(holds.at(-1)!.id, Date.now());
          assert.ok(!resale || !shutNow, `seed ${seed}: held a resale one after resale stopped: ${trail}`);
          assert.ok(!resale || !waits || chain.sold === 50n, `seed ${seed}: held a resale one while the organiser had their own: ${trail}`);
          if (resale && waits) opened++;
          const taken = holds.reduce((n, h) => n + (h.resale === resale && isHeld(h.id) ? h.q : 0), 0), stock = resale ? ups.filter((l) => ["open", "coming down"].includes(state(l)!)).length : 50 - Number(chain.sold);
          assert.ok(taken <= stock, `seed ${seed}: ${taken} held of ${stock}: ${trail}`);
        }
      } else if (what <= 3 && holds.length) {
        const h = holds[rnd(holds.length)]!;
        if (!isHeld(h.id)) continue;
        const left = h.resale ? await spare(h.id) : 0;
        const g = await page(id, h.id, h.q, h.resale);
        say(`page ${h.q} ${g ? g.id : `refused ${why}`}`);
        assert.ok(g || !h.resale || !/^(Sold out|Resale)/.test(why) || Date.now() >= givenAt.get(h.id)! + 10 * MIN || left < h.q, `seed ${seed}: refused (${why}) with ${left} for it: ${trail.join(" | ")}`);
        if (g) pages.push(g); else refusals++;
      } else if (what === 4 && pages.length) {
        const g = pages[rnd(pages.length)]!;
        if (!payable(g)) continue;
        if (rnd(2)) {
          charge(g);
          due.push({ g, at: Date.now() + (rnd(3) ? rnd(5) : 20 + rnd(60)) * MIN });
          say(`charged ${g.id}`);
        } else await served(g);
      } else if (what === 5) {
        const l = ups[rnd(ups.length)]!;
        if (state(l) !== "open") continue;
        await withdraw(l);
        say(`withdraw ${l.slot} ${state(l)}`);
        if (state(l) === "coming down") { wound++; asked.set(l.id, Date.now()); }
      } else if (what === 6 && !isOver && rnd(3) === 0) {
        isOver = true;
        setting(false);
        say("off");
      } else if (what === 7 && holds.length && rnd(6) === 0) {
        // Lets go of it: refused once paid, however long ago the page ran out.
        const h = holds[rnd(holds.length)]!, r = await post(`/api/events/${id}/series/${SERIES}/reserve/release`, { reservationId: h.id });
        say(`let go ${r.status}`);
        assert.ok(r.status !== 200 || !due.some((d) => d.g.holdId === h.id), `seed ${seed}: let go of a paid one: ${trail.join(" | ")}`);
        if (r.status === 200) letGo++;
      } else if (what === 7) {
        await sweep();
      } else if (what === 8) {
        // One more is put up, or one that nobody needs turns out not to be its seller's to sell.
        const l = ups.find((l) => state(l) === "open");
        if (rnd(2) && !shutNow) { ups.push(up(id)); say("one more"); }
        else if (l && (await spare()) > 0) { liveListDeps.closeListing(l.id, "TICKET_CHANGED", Date.now()); say(`gone ${l.slot}`); gone++; }
      } else {
        for (let left = 1 + rnd(12); left > 0; left--) { pass(1); await news(); }
      }
    }
    while (due.length) { pass(1); await news(); }
    pass(48);
    await sweep();
    await sweep();
    for (const l of ups) assert.ok(!asked.has(l.id) || !["open", "coming down"].includes(state(l)!), `seed ${seed}: still up: ${trail.join(" | ")}`);
    assert.equal(new Set(moved).size, moved.length, `seed ${seed}: one ticket sold twice`);
    await askUnanswered(async () => "expired", { eventId: id, seriesId: SERIES });
    assert.equal(holdsOnReturns(id, SERIES).seats, 0, `seed ${seed}`);
  }
  if (process.env.WINDING_TELL) console.log(JSON.stringify({ paid, wound, refusals, late, plain, slowNews, windingSold, veryLate, letGo, gone, opened, shutOut, codes }));
  assert.ok(seeds < 60 || first !== 1 || (paid > 15 && wound > 5 && refusals > 3 && slowNews > 5 && windingSold > 3 && veryLate > 0 && letGo > 3 && late > 5 && plain > 3 && gone > 3 && opened > 5 && shutOut > 5), `it did happen: ${paid} paid, ${wound} coming down, ${refusals} refused, ${opened} once sold out, ${shutOut} not`);
});

test("the first buyer has one that is coming down: the next, who may only have the other, gets their payment page too", async (t) => {
  await clock(t);
  const { trimToStock } = await import("../src/lib/resale/trim.js");
  const id = liveEvent(), kept = up(id), first = (await page(id, await hold(id)))!;
  await withdraw(kept);
  pass(1);
  const other = up(id), bad = up(id), second = await hold(id);
  liveListDeps.closeListing(bad.id, "TICKET_CHANGED", Date.now());
  await trimToStock(id, SERIES);
  assert.deepEqual([state(kept), state(other), isHeld(second), shut], ["coming down", "open", true, []]);
  const g = await page(id, second);
  assert.ok(g, "there is one for each of them");
  assert.deepEqual([await pay(g), await pay(first), moved], [0, 0, [other.slot, kept.slot]]);
});

test("paid, its hold gone: one too late for it still serves the buyer who may have it, so this order gets the other", async (t) => {
  await clock(t);
  const id = liveEvent(), kept = up(id), first = await hold(id);
  await withdraw(kept);
  pass(1);
  const other = up(id), bad = up(id), g = (await page(id, await hold(id)))!;
  liveListDeps.closeListing(bad.id, "TICKET_CHANGED", Date.now());
  await releasePayingHold(g.holdId!, async () => "expired");
  assert.ok(isHeld(first));
  assert.deepEqual([await pay(g), moved], [0, [other.slot]]);
});

// ── The seller at the door (lib/resale/door.ts) ─────────────────────────────

let scans = 0;
const passes = new Map<string, string>();
type Listed = ReturnType<typeof up>;
/** The ticket's code shown at the door: what the phone hears. */
async function scan(l: Pick<Listed, "eventId" | "slot" | "owner">, over: Record<string, unknown> = {}): Promise<string> {
  let token = passes.get(l.eventId);
  if (!token) passes.set(l.eventId, (token = door.issueDoorPass(l.eventId, Math.floor(Date.now() / 1000) + 90 * 86_400)));
  const res = await app.request(`/api/checkin/${l.eventId}/claim`, {
    method: "POST", headers: { "content-type": "application/json", "x-door-pass": token, "x-scanner-device": "phoneaaaaaaaaaaa", "x-scanner-pack": "2" },
    body: JSON.stringify({ seriesId: SERIES, edition: l.slot + 1, method: "scan", claimId: `c${++scans}`, at: new Date().toISOString(), owner: l.owner, ...over }),
  });
  const b = (await res.json()) as { data?: { status: string }; error?: string; reason?: string };
  assert.ok(res.status === 200 || (res.status === 409 && b.error), JSON.stringify(b));
  return b.data?.status ?? (b.reason ?? (/being sold/.test(b.error!) ? "selling" : "scan again"));
}
const SHORT = () => { const was = console.warn, err = console.error; console.warn = console.error = () => {}; return () => { console.warn = was; console.error = err; }; };

test("the door: a listed ticket nobody is buying lets its seller in, and comes off sale", async (t) => {
  await clock(t);
  const id = liveEvent(), l = up(id), other = up(id);
  assert.deepEqual([await scan(l), state(l), state(other), shut], ["admitted", "CHECKED_IN", "open", []]);
  assert.deepEqual([await scan(l), await refused(id)], ["already-in", false]);
});

test("the door: another one covers the buyer, whose page stays open", async (t) => {
  await clock(t);
  const id = liveEvent(), l = up(id), other = up(id), g = (await page(id, await hold(id)))!;
  assert.deepEqual([await scan(l), payable(g)], ["admitted", true]);
  assert.deepEqual([await pay(g), moved], [0, [other.slot]]);
});

const aMove = (o: Listed, fromSession: string) => moves.createMove({
  eventId: o.eventId, seriesId: SERIES, onChainEventId: onChainIdOf(o.eventId), contract: { version: "ledger2", address: LEDGER2, chainId: CHAIN }, slot: o.slot, fromOwner: "0x" + "77".repeat(20), toOwner: o.owner, fromSession, toSession: o.sessionId, qr: "q",
})!;
test("the door: somebody buying the organiser's own ticket has nothing to do with it", async (t) => {
  await clock(t);
  chain.sold = 40n;
  const id = liveEvent(), l = up(id), g = (await ownPage(id, await own(id)))!;
  assert.deepEqual([await scan(l), payable(g)], ["admitted", true]);
  const m = up(id);
  chain.sold = 50n;
  const r = (await page(id, await hold(id)))!;
  chain.sold = 40n;
  const newest = (await ownPage(id, await own(id)))!;
  assert.deepEqual([await scan(m), payable(r), payable(newest)], ["admitted", false, true], "only the resale buyer's page is closed");
});

test("the door: another ticket whose lost code was let in still covers the buyer", async (t) => {
  await clock(t);
  const id = liveEvent(), l = up(id), other = up(id), g = (await page(id, await hold(id)))!;
  door.mergeCheckins(id, [{ seriesId: SERIES, edition: other.slot + 1, at: new Date().toISOString(), deviceId: "phonebbbbbbbbbbb", method: "scan", owner: "0x" + "99".repeat(20) }], new Map());
  assert.deepEqual([await scan(l), payable(g)], ["admitted", true]);
});

test("the door: a listed ticket no order could be given keeps nobody's page from them", async (t) => {
  await clock(t);
  const id = liveEvent(), other = up(id), g = (await page(id, await hold(id)))!, l = up(id);
  sales.getSale(other.sessionId)!.dispute = { state: "open" } as never;
  listings.closeListing(l.id, "TEST");
  const dear = listings.openListing({ eventId: id, seriesId: SERIES, slot: l.slot, owner: l.owner, sessionId: l.sessionId, unitPriceMinor: 900, currency: "gbp", by: { kind: "payer" } })!;
  assert.deepEqual([await scan(dear), payable(g)], ["admitted", true]);
});

test("the door: a cover that could not be sold is none", async (t) => {
  await clock(t);
  for (const spoil of [
    (o: Listed) => { sales.getSale(o.sessionId)!.dispute = { state: "open" } as never; },
    (o: Listed) => { sales.getSale(o.sessionId)!.takenBack = [o.slot]; },
    (o: Listed) => void aMove(o, o.sessionId),
    (o: Listed) => { sales.getSale(o.sessionId)!.released = { [String(o.slot)]: "cs_later" } as never; },
    (o: Listed) => { sales.getSale(o.sessionId)!.reissued = { [String(o.slot)]: "0x" + "88".repeat(20) }; },
    (o: Listed) => { door.mergeCheckins(o.eventId, [{ seriesId: SERIES, edition: o.slot + 1, at: new Date().toISOString(), deviceId: "phonebbbbbbbbbbb", method: "scan", owner: o.owner }], new Map()); },
  ]) {
    const id = liveEvent(), l = up(id), other = up(id), g = (await page(id, await hold(id)))!;
    spoil(other);
    assert.deepEqual([await scan(l), payable(g)], ["admitted", false], "nothing was paid: the page is closed, not left to end in a refund");
  }
});

test("the door: a ticket bought as a resale a moment ago covers a buyer like any other", async (t) => {
  await clock(t);
  const id = liveEvent(), l = up(id), other = up(id), g = (await page(id, await hold(id)))!;
  moves.updateMove(aMove(other, "cs_before").id, { state: "delivered", qr: undefined });
  assert.deepEqual([await scan(l), payable(g)], ["admitted", true]);
});

test("the door: somebody is only on the payment page, so it is closed and the seller goes in", async (t) => {
  await clock(t);
  const id = liveEvent(), l = up(id), held = await hold(id), g = (await page(id, held))!;
  assert.deepEqual([await scan(l), payable(g), isHeld(held), state(l)], ["admitted", false, false, "CHECKED_IN"]);
});

test("the door: a hold with no page ends, a checkout on its way for it leaves nothing payable, and holding again keeps nobody out", async (t) => {
  await clock(t);
  const id = liveEvent(), l = up(id), held = await hold(id);
  let said = "";
  whileStripeWorks = () => { whileStripeWorks = null; onDoor = scan(l).then((s) => void (said = s)); };
  let onDoor: Promise<void> | null = null;
  const g = await page(id, held);
  await onDoor;
  assert.equal(said, "admitted");
  assert.ok(g === null || !payable(g));
  assert.ok(shut.includes(last()), "the page made meanwhile was closed at Stripe");

  const two = liveEvent(), m = up(two);
  await hold(two);
  stripeDown = false;
  assert.equal(await scan(m), "admitted");
});

test("the door: already paid is the buyer's, and nobody else's page is closed for nothing", async (t) => {
  await clock(t);
  const id = liveEvent(), a = up(id), b = up(id), g = (await page(id, await hold(id)))!, h = (await page(id, await hold(id)))!;
  charge(g), charge(h);
  assert.deepEqual([await scan(a), await scan(b)], ["selling", "selling"]);
  assert.deepEqual([await pay(g), await pay(h), moved.length], [0, 0, 2]);
});

test("the door: known to be paid for, no other hold is ended in vain", async (t) => {
  await clock(t);
  const id = liveEvent(), a = up(id), b = up(id), g = (await page(id, await hold(id)))!, h = (await page(id, await hold(id)))!;
  charge(g), markPaid(g.id);
  assert.equal(await scan(a), "admitted", "the other page is closed, and the ticket left is the payer's");
  assert.deepEqual([payable(h), await scan(b)], [false, "selling"]);
  assert.deepEqual([await pay(g), moved], [0, [b.slot]]);

  const two = liveEvent(), l = up(two), paid = (await page(two, await hold(two)))!;
  markPaid(paid.id);
  shut = [];
  assert.deepEqual([await scan(l), shut], ["selling", []]);

  const three = liveEvent(), m = up(three), gone = up(three), p = (await page(three, await hold(three)))!, q = (await page(three, await hold(three)))!;
  charge(p), markPaid(p.id);
  sales.getSale(gone.sessionId)!.dispute = { state: "open" } as never;
  assert.deepEqual([await scan(m), payable(q)], ["selling", true], "closing the other page would not free it");
});

test("the door: a payment lands while its page is being closed", async (t) => {
  await clock(t);
  const id = liveEvent(), l = up(id), g = (await page(id, await hold(id)))!;
  onShut = () => { onShut = null; charge(g); };
  assert.equal(await scan(l), "selling");
  assert.deepEqual([await pay(g), moved], [0, [l.slot]]);
});

test("the door: Stripe gives no answer, so nothing is decided; when it does, the same scan works and nobody new was given the ticket", async (t) => {
  t.after(SHORT());
  await clock(t);
  const id = liveEvent(), l = up(id), g = (await page(id, await hold(id)))!;
  stripeDown = true;
  assert.deepEqual([await scan(l), state(l), door.isLetIn(id, SERIES, l.slot + 1, l.owner)], ["scan again", "open", false]);
  assert.ok(payable(g));
  stripeDown = false;
  const other = up(id);
  assert.equal(await refused(id), true, "the one just put up is the payer's: the ticket at the door is not offered");
  assert.deepEqual([await scan(l), payable(g), await pay(g), moved], ["admitted", true, 0, [other.slot]]);
});

test("the door: who goes first - no payment page, then a page past its ten minutes, then the newest; one at a time", async (t) => {
  await clock(t);
  const id = liveEvent(), up4 = [up(id), up(id), up(id), up(id)] as const;
  const soft = await hold(id), softPage = (await page(id, soft))!;
  pass(11);
  const bare = await hold(id), firm = await hold(id), firmPage = (await page(id, firm))!, newest = await hold(id), newestPage = (await page(id, newest))!;
  const left = () => [isHeld(bare), payable(softPage), payable(newestPage), payable(firmPage)];
  assert.deepEqual([await scan(up4[0]), left()], ["admitted", [false, true, true, true]]);
  assert.deepEqual([await scan(up4[1]), left()], ["admitted", [false, false, true, true]]);
  assert.deepEqual([await scan(up4[2]), left()], ["admitted", [false, false, false, true]]);
  assert.deepEqual([await pay(firmPage), moved], [0, [up4[3].slot]]);
});

test("the door: a paid order that has the ticket, before it changes hands", async (t) => {
  await clock(t);
  const id = liveEvent(), l = up(id), g = (await page(id, await hold(id)))!;
  let said = "";
  onMove = () => { onMove = null; };
  const row = resales.claimResale({ listingId: l.id, eventId: id, seriesId: SERIES, slot: l.slot, seller: { sessionId: l.sessionId, paymentIntentId: "pi_x", account: "acct_1" }, buyer: { sessionId: g.id, paymentIntentId: "pi_y", account: "acct_1" }, currency: "gbp", refundMinor: 1000, unwindMinor: 1000 })!;
  said = await scan(l);
  assert.equal(said, "selling");
  resales.dropResale(row.id);
  assert.notEqual(await scan(l), "selling", "it fell through: the seller's again");
});

test("the door: an old code, or resale switched off in the build, closes no page", async (t) => {
  await clock(t);
  const id = liveEvent(), l = up(id), g = (await page(id, await hold(id)))!;
  const code = "0x" + "99".repeat(20);
  sales.getSale(l.sessionId)!.reissued = { [String(l.slot)]: code };
  assert.equal(await scan({ ...l, owner: code }), "admitted", "a listing for another code is not this ticket's");
  assert.ok(payable(g));
  const two = liveEvent(), m = up(two), h = (await page(two, await hold(two)))!;
  flag(false);
  assert.deepEqual([await scan(m), payable(h)], ["admitted", true]);
});

test("the door: whatever code the phone names, a paid buyer is looked for", async (t) => {
  await clock(t);
  for (const owner of ["not-an-address", "0x" + "99".repeat(20), undefined]) {
    const id = liveEvent(), l = up(id), g = (await page(id, await hold(id)))!;
    charge(g);
    assert.equal(await scan(l, { owner }), "selling", String(owner));
    assert.deepEqual([await pay(g), moved.at(-1)], [0, l.slot]);
  }
});

test("the door: records that cannot be read close nobody's page", async (t) => {
  t.after(SHORT());
  await clock(t);
  const id = liveEvent(), l = up(id), other = up(id), g = (await page(id, await hold(id)))!;
  mkdirSync(join(dir, ".data", "checkins"), { recursive: true });
  writeFileSync(join(dir, ".data", "checkins", `${door.eventKey(id)}.json`), "{broken");
  assert.deepEqual([await scan(l), payable(g), state(l), state(other)], ["scan again", true, "open", "open"]);
});

test("the door: no answer from Stripe for one buyer closes no other's page", async (t) => {
  t.after(SHORT());
  await clock(t);
  const id = liveEvent(), ups = [up(id), up(id), up(id)], pages: Page[] = [];
  for (const _ of ups) pages.push((await page(id, await hold(id)))!);
  stripeDown = true;
  onShut = () => { onShut = () => { stripeDown = false; }; };
  assert.deepEqual([await scan(ups[0]!), pages.map(payable)], ["scan again", [true, true, true]]);
  onShut = null, stripeDown = false;
  assert.deepEqual([await scan(ups[0]!), pages.map(payable)], ["admitted", [true, true, false]], "the newest's, once Stripe answers");

  // Two pages have to go, and Stripe answers for one: the third buyer's is not closed for the other's silence.
  const two = liveEvent(), more = [up(two), up(two), up(two)], three: Page[] = [];
  for (const _ of more) three.push((await page(two, await hold(two)))!);
  sales.getSale(more[2]!.sessionId)!.dispute = { state: "open" } as never;
  onShut = (s) => { stripeDown = s === three[2]!.id; };
  getStripe().checkout.sessions.retrieve = (async (s: string) => { if (s === three[2]!.id) throw new Error("no answer"); return { status: "expired" }; }) as never;
  t.after(() => { getStripe().checkout.sessions.retrieve = retrieve; });
  assert.deepEqual([await scan(more[0]!), three.map(payable)], ["scan again", [true, false, true]]);
});

test("the door: two phones on one listed ticket, one gets in", async (t) => {
  await clock(t);
  const id = liveEvent(), l = up(id);
  await page(id, await hold(id));
  assert.deepEqual((await Promise.all([scan(l), scan(l)])).sort(), ["admitted", "already-in"]);
  assert.equal(shut.length, 1, "Stripe asked once");
});

test("the door, at random: nobody is let in on a ticket that sells, and everybody who paid gets one", async (t) => {
  t.after(SHORT());
  let seed = 20261229;
  const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return (seed >> 8) % n; };
  await clock(t);
  const seen = { admitted: 0, selling: 0, sold: 0 };
  for (let run = 0; run < 40; run++) {
    const id = liveEvent(), all = Array.from({ length: 1 + rnd(3) }, () => up(id));
    const holds: string[] = [], pages: Page[] = [], charged: Page[] = [], inside = new Set<number>(), log: string[] = [];
    moved = [];
    const maybeCharge = () => { const can = pages.filter(payable), g = can[rnd(Math.max(1, can.length))]; if (g) { charge(g); charged.push(g); log.push(`charge ${g.id}`); } };
    onShut = () => { if (rnd(3) === 0) maybeCharge(); };
    const done = new Set<string>();
    const settle = async (g: Page) => { done.add(g.id); assert.equal(await pay(g), 0, `run ${run}: ${log.join(", ")} | ${said.slice(-4)}`); };
    const show = async (l: Listed) => {
      if (moved.includes(l.slot)) return;
      const s = await scan(l);
      log.push(`scan ${l.slot} ${s}`);
      if (s === "admitted") { inside.add(l.slot); seen.admitted++; }
      if (s === "selling") seen.selling++;
    };
    for (let i = 0; i < 18; i++) {
      const what = rnd(12);
      if (what <= 2) { const r = await post(`/api/events/${id}/series/${SERIES}/reserve`, { quantity: 1, resale: true }); if (r.status === 200) { holds.push((r.json.data ?? r.json).reservationId); log.push("hold"); } }
      else if (what <= 4 && holds.length) { const g = await page(id, holds[rnd(holds.length)]); if (g) { pages.push(g); log.push(`page ${g.id}`); } }
      else if (what <= 6) maybeCharge();
      else if (what === 7) { const g = charged.find((x) => !done.has(x.id)); if (g) { log.push(`pay ${g.id}`); await settle(g); } }
      else if (what === 8) { stripeDown = rnd(4) === 0; }
      else if (what === 9) { pass(rnd(6)); log.push("time"); }
      else await show(all[rnd(all.length)]!);
    }
    stripeDown = false;
    // The doors open with some orders still on their way to us.
    for (const l of all) await show(l);
    for (const g of charged) if (!done.has(g.id)) await settle(g);
    seen.sold += moved.length;
    for (const s of moved) assert.ok(!inside.has(s), `run ${run}: ${s} let in and sold: ${log.join(", ")}`);
  }
  assert.ok(seen.admitted > 8 && seen.selling > 2 && seen.sold > 5, JSON.stringify(seen));
});
