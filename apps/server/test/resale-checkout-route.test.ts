/**
 * A ticket type sold out but for tickets put up for resale, through the real hold and checkout routes and the real selling
 * rules. Stood in for: the chain (a local node) and Stripe's `sessions.create`, whose request is what is asserted.
 */

import test, { after, beforeEach } from "node:test";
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
const EVENTS = Array.from({ length: 60 }, (_, i) => `e0000000-0000-4000-8000-0000000009${(0x10 + i).toString(16)}`);
const onChainIdOf = (eventId: string) => "0x" + eventId.slice(-2).repeat(32);
const ISSUER_KEY = new Uint8Array(32).fill(7), issuer = issuingAddress(ISSUER_KEY);
const body: ManifestV2Body = {
  format: "woco.manifest.v2", totalSupply: 1, issuer, encoding: "cbor-v1", treeScheme: "oz-simple-v1",
  metadataRoot: buildEditionTree([{ format: "woco.edition.v1", seriesId: SERIES, edition: 1, metadata: { name: "GA" }, issuer }]).root,
};
const DIGEST = bytesToHex0x(manifestV2Digest(body));
const BLOB = new TextEncoder().encode(JSON.stringify({ signedManifest: signManifestV2(body, ISSUER_KEY) }));

const dir = mkdtempSync(join(tmpdir(), "woco-resale-checkout-"));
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
const chain = { sold: 50n, owners: new Map<number, string>(), ownersDown: false, asked: 0, onOwner: null as null | (() => void), onEvent: null as null | (() => void) };
function call(data: string): string | null {
  const f = abi.getFunction(data.slice(0, 10));
  if (f?.name === "getEvent") chain.onEvent?.();
  if (f?.name === "getEvent") return abi.encodeFunctionResult(f, [50n, chain.sold, "0x" + "aa".repeat(20), DIGEST]);
  if (f?.name === "getEventStatus") return abi.encodeFunctionResult(f, [4_070_995_200n, false]);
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

const { COVER_FEE_RATES, FEATURES } = await import("@woco/shared");
const { __setBeeForTests } = await import("../src/config/swarm.js");
const { stripeRoutes } = await import("../src/routes/stripe.js");
const { reservations } = await import("../src/routes/reservations.js");
const { getStripe } = await import("../src/lib/stripe/client.js");
const { verifyCheckoutTag } = await import("../src/lib/stripe/checkout-provenance.js");
const record = await import("../src/lib/event/feed-signer-record.js");
const service = await import("../src/lib/event/service.js");
const supply = await import("../src/lib/chain/sale-supply.js");
const accounts = await import("../src/lib/stripe/accounts.js");
const sales = await import("../src/lib/stripe/ticket-sales.js");
const listings = await import("../src/lib/resale/store.js");
const { getReservation, holdFilled, isHeld, release, releaseForExpiredSession } = await import("../src/lib/event/reservation-store.js");
const resales = await import("../src/lib/resale/resales.js");
const { trimToStock } = await import("../src/lib/resale/trim.js");
const { liveListDeps } = await import("../src/lib/resale/live.js");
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
  if (paidAlready.includes(id) || shut.includes(id)) throw new Error("not open");
  shut.push(id);
}) as never;
getStripe().checkout.sessions.retrieve = (async (id: string) => ({ status: paidAlready.includes(id) ? "complete" : "expired" })) as never;

const CREATOR = ("0x" + "aa".repeat(20)) as `0x${string}`, KEY = "0a".repeat(32);
accounts.setStripeAccount(CREATOR, "acct_1", true);
const flag = (on: boolean) => ((FEATURES as Record<string, boolean>).resaleAllowed = on);

beforeEach(() => {
  flag(true);
  noRings();
  confirmedNotices();
  supply.__resetSaleSupplyForTests();
  Object.assign(chain, { sold: 50n, ownersDown: false, asked: 0, onOwner: null, onEvent: null });
  sent = [];
  shut = [];
  paidAlready = [];
  whileStripeWorks = null;
});

let ev = 0;
function liveEvent(over: Record<string, unknown> = {}, type: Record<string, unknown> = {}): string {
  const eventId = EVENTS[ev++]!;
  record.recordEventFeedSigner(eventId, "0x" + "f0".repeat(20) as `0x${string}`, CREATOR, KEY);
  prime(eventId, over, type);
  return eventId;
}
function prime(eventId: string, over: Record<string, unknown>, type: Record<string, unknown>): void {
  service.primeEventCache(eventId, {
    v: 1, eventId, title: "Gig", description: "", imageHash: "00".repeat(32), startDate: "2098-12-01T00:00:00.000Z", endDate: "2098-12-02T00:00:00.000Z",
    location: "Pub", creatorAddress: CREATOR, createdAt: "2026-01-01T00:00:00.000Z", encryptionKeyRef: KEY, creatorFeedSigner: "0x" + "f0".repeat(20),
    series: [{
      seriesId: SERIES, name: "GA", description: "", totalSupply: 50, onChainEventId: onChainIdOf(eventId), swarmManifestRef: "02".repeat(32), manifestRef: DIGEST,
      payment: { price: "10", currency: "GBP", stripeEnabled: true }, ...type,
    }],
    resale: { stopsMinutesAfterStart: -60 }, ...over,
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
const hold = async (eventId: string, quantity = 1, browser?: string, replaceReservationId?: string, resale = true): Promise<string> => {
  const r = await post(`/api/events/${eventId}/series/${SERIES}/reserve`, { quantity, ...(resale ? { resale } : {}), ...(replaceReservationId ? { replaceReservationId } : {}) }, browser);
  assert.equal(r.status, 200, JSON.stringify(r.json));
  return (r.json.data ?? r.json).reservationId as string;
};
const own = (eventId: string, quantity = 1, browser?: string) => hold(eventId, quantity, browser, undefined, false);
const checkout = (eventId: string, reservationId?: string, quantity = 1, resale = true) =>
  post("/api/stripe/create-checkout", { eventId, seriesId: SERIES, claimerEmail: "buyer@example.com", quantity, ...(resale ? { resale } : {}), ...(reservationId ? { reservationId } : {}) });
const total = (p: Sent) => p.line_items.reduce((n: number, l: Sent) => n + l.price_data.unit_amount * l.quantity, 0);
const minutes = (p: Sent) => (p.expires_at - Date.now() / 1000) / 60;

test("sold out but for one put up: held, charged, stamped, and the bank is asked", async () => {
  const id = liveEvent();
  up(id);
  const r = await checkout(id, await hold(id));
  assert.equal(r.status, 200, JSON.stringify(r.json));
  const p = sent[0]!;
  assert.equal(p.metadata.resale, "1");
  assert.deepEqual(p.payment_method_options, { card: { request_three_d_secure: "any" } });
  assert.ok(minutes(p) > 30 && minutes(p) < 33, "Stripe's shortest life");
  assert.equal(chain.asked, 1, "its holder was read on chain");
});

test("it goes away while the buyer fills the form in: refused before a card is charged", async () => {
  const id = liveEvent();
  const l = up(id), held = await hold(id);
  listings.closeListing(l.id, "TAKEN_DOWN");
  const r = await checkout(id, held);
  assert.deepEqual([r.status, r.json.error, sent.length], [409, "Sold out", 0]);
});

test("switched off between the hold and the checkout: the same", async () => {
  const id = liveEvent();
  up(id);
  const held = await hold(id);
  flag(false);
  const r = await checkout(id, held);
  assert.deepEqual([r.status, r.json.error, sent.length], [409, "Resale isn't available for these tickets.", 0]);
});

test("the hold lapses while the ticket is being looked at: refused, not charged as an ordinary one", async () => {
  const id = liveEvent();
  up(id);
  const held = await hold(id);
  chain.onOwner = () => release(held);
  assert.deepEqual([(await checkout(id, held)).status, sent.length], [410, 0]);
});

test("part of the order was refunded since: comes off sale there and then", async () => {
  const id = liveEvent();
  const l = up(id), held = await hold(id);
  sales.getSale(l.sessionId)!.partialRefund = { at: new Date().toISOString() } as never;
  assert.equal((await checkout(id, held)).status, 409);
  assert.deepEqual([listings.getListing(l.id)!.state, listings.getListing(l.id)!.closedFor, sent.length], ["closed", "PART_REFUNDED", 0]);
});

test("the chain says somebody else holds it: refused; the chain cannot be asked: try again, still listed", async () => {
  const id = liveEvent();
  const l = up(id), held = await hold(id);
  chain.owners.set(l.slot, "0x" + "ee".repeat(20));
  assert.equal((await checkout(id, held)).status, 409);
  chain.ownersDown = true;
  const r = await checkout(id, held);
  assert.deepEqual([r.status, sent.length, listings.getListing(l.id)!.state], [503, 0, "open"]);
  assert.doesNotMatch(r.json.error, /sold out/i);
});

test("without a hold: given one there and then, and refused while somebody holds it", async () => {
  const id = liveEvent();
  up(id);
  assert.equal((await checkout(id)).status, 200);
  assert.equal(isHeld(sent[0]!.metadata.reservationId), true);
  const r = await checkout(id);
  assert.deepEqual([r.status, /Other buyers are holding/.test(r.json.error), sent.length], [409, true, 1]);
});

/** Resale started before the organiser had sold out. */
const EARLY = { resale: { stopsMinutesAfterStart: -60, beforeSoldOut: true } };

test("the organiser still has tickets: a resale order is stamped and held to its times, one for their own says nothing of it", async () => {
  chain.sold = 40n;
  const id = liveEvent(EARLY);
  up(id);
  const held = await hold(id);
  assert.equal((await checkout(id, held)).status, 200);
  const m = sent[0]!.metadata;
  assert.deepEqual([m.resale, m.resaleHeldAt], ["1", getReservation(held)!.createdAt]);
  assert.ok(Date.parse(m.resaleBy) > sent[0]!.expires_at * 1000 && Date.parse(m.resaleBy) < sent[0]!.expires_at * 1000 + 10 * 60_000);
  assert.equal((await checkout(id, await own(id), 1, false)).status, 200);
  assert.doesNotMatch(JSON.stringify(sent[1]), /resale|request_three_d_secure/i);
});

test("the organiser adds tickets while somebody is buying a resold one: theirs still sells, and nobody new may begin", async () => {
  const id = liveEvent();
  up(id);
  up(id);
  const held = await hold(id);
  chain.sold = 40n;
  supply.__resetSaleSupplyForTests();
  const late = await post("/api/stripe/create-checkout", { eventId: id, seriesId: SERIES, claimerEmail: "late@example.com", quantity: 1, resale: true });
  assert.deepEqual([late.status, sent.length], [409, 0], "one who comes with no hold is new");
  assert.equal((await checkout(id, held)).status, 200);
});

test("ten minutes on, with the organiser's tickets on sale again: no second payment page, and the first still sells", async (t) => {
  const id = liveEvent();
  up(id);
  const held = await hold(id);
  assert.equal((await checkout(id, held)).status, 200);
  chain.sold = 40n;
  supply.__resetSaleSupplyForTests();
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 11 * 60_000 });
  prime(id, {}, {}); // what was read of the event is older than it is kept
  const again = await checkout(id, held);
  assert.deepEqual([again.status, sent.length], [409, 1], JSON.stringify(again.json));
  assert.match(again.json.error, /haven't been charged/);
  assert.deepEqual([shut, isHeld(held)], [[], true], "the page they have is left alone");
});

test("another number while the organiser has tickets again, or that is not known: a no that leaves the hold they have", async () => {
  for (const [what, status] of [["tickets added", 409], ["no answer", 503]] as const) {
    chain.sold = 50n;
    supply.__resetSaleSupplyForTests();
    const id = liveEvent();
    up(id);
    up(id);
    const held = await hold(id);
    if (what === "tickets added") chain.sold = 40n;
    supply.__resetSaleSupplyForTests();
    if (what === "no answer") supply.__setSaleSupplyReaderForTests(async () => { throw new Error("rpc"); });
    const r = await post(`/api/events/${id}/series/${SERIES}/reserve`, { quantity: 2, resale: true, replaceReservationId: held });
    supply.__setSaleSupplyReaderForTests(null);
    assert.deepEqual([r.status, isHeld(held)], [status, true], what);
  }
});

test("the hold is of one kind and the request of the other: hold again, either way round", async () => {
  chain.sold = 40n;
  const id = liveEvent(EARLY);
  up(id);
  for (const resale of [true, false]) {
    const r = await checkout(id, await hold(id, 1, undefined, undefined, resale), 1, !resale);
    assert.deepEqual([r.status, r.json.code, sent.length], [409, "HOLD_AGAIN", 0], `resale ${resale}`);
  }
});

test("a request that does not say which is for the organiser's own: sold out, never a listed one", async () => {
  const id = liveEvent();
  up(id);
  for (const resale of [undefined, false, "true", 1]) {
    const r = await post("/api/stripe/create-checkout", { eventId: id, seriesId: SERIES, claimerEmail: "buyer@example.com", quantity: 1, resale });
    assert.deepEqual([r.status, sent.length], [409, 0], String(resale));
  }
});

test("the organiser's last is sold while its buyer fills the form in: sold out, though one is put up", async () => {
  chain.sold = 49n;
  const id = liveEvent(), held = await own(id);
  up(id);
  chain.sold = 50n;
  supply.__resetSaleSupplyForTests();
  const r = await checkout(id, held, 1, false);
  assert.deepEqual([r.status, r.json.error, sent.length], [409, "Sold out", 0]);
});

test("an order for the organiser's own: with one put up, none, or resale off, Stripe is asked for the same, field for field", async () => {
  chain.sold = 40n;
  const id = liveEvent();
  const ask = async () => {
    sent = [];
    assert.equal((await checkout(id, undefined, 1, false)).status, 200);
    // Each its own hold and moment, and the tag over them.
    const { expires_at: _at, client_reference_id: _tag, metadata: { reservationId: _hold, ...metadata }, ...rest } = sent[0]!;
    return JSON.stringify({ ...rest, metadata });
  };
  const none = await ask();
  up(id);
  const on = await ask();
  flag(false);
  const off = await ask();
  assert.deepEqual([off, on], [none, none]);
  assert.doesNotMatch(none, /resale|request_three_d_secure/);
});

test("the stamp is under our tag: nobody can add it or take it off afterwards", async () => {
  const id = liveEvent();
  up(id);
  await checkout(id, await hold(id));
  const p = sent[0]!;
  const { resale: _gone, ...without } = p.metadata;
  const tagged = (metadata: Record<string, string>) => verifyCheckoutTag(p.client_reference_id, {
    account: "acct_1", currency: "gbp", amountSubtotal: total(p), amountTotal: total(p), applicationFee: p.payment_intent_data.application_fee_amount, metadata,
  });
  assert.deepEqual([tagged(p.metadata), tagged(without)], [true, false]);
});

test("resold: the buyer pays the booking fee where the organiser pays it on their own; the seller's money and our fee are on the ticket price alone", async () => {
  const price = { price: "10", currency: "GBP", stripeEnabled: true };
  for (const [what, payment, orig, again] of [
    ["the organiser pays the fees", price, 1000, 1069],
    ["their own %", { ...price, feePassedToCustomer: true, buyerFeePercent: 10 }, 1100, 1100],
    ["their own %, too low to cover a second sale", { ...price, feePassedToCustomer: true, buyerFeePercent: 4.5 }, 1045, 1069],
    ["the fees covered", { ...price, feePassedToCustomer: true, coverFees: COVER_FEE_RATES }, 1069, 1069],
  ] as const) {
    chain.sold = 40n;
    supply.__resetSaleSupplyForTests();
    const id = liveEvent({}, { payment });
    assert.equal((await checkout(id, undefined, 1, false)).status, 200, what);
    chain.sold = 50n;
    supply.__resetSaleSupplyForTests();
    up(id);
    assert.equal((await checkout(id, await hold(id))).status, 200, what);
    assert.deepEqual(sent.map(total), [orig, again], what);
    assert.deepEqual(sent.map((p) => [p.metadata.unitPriceMinor, p.payment_intent_data.application_fee_amount]), [["1000", sent[0]!.payment_intent_data.application_fee_amount], ["1000", sent[0]!.payment_intent_data.application_fee_amount]], what);
    sent = [];
  }
});

const letGo = (eventId: string, reservationId: string) => post(`/api/events/${eventId}/series/${SERIES}/reserve/release`, { reservationId });
const lasts = (id: string) => (Date.parse(getReservation(id)!.expiresAt) - Date.now()) / 60_000;
const settled = async (done: () => boolean) => { for (let i = 0; i < 100 && !done(); i++) await new Promise((r) => setTimeout(r, 10)); };
const last = () => `cs_new_${made}`;

test("resold, two at once: the booking fee is the order's, and the higher of the two is taken on the order", async () => {
  const id = liveEvent({}, { payment: { price: "10", currency: "GBP", stripeEnabled: true, feePassedToCustomer: true, buyerFeePercent: 6 } });
  up(id);
  up(id);
  assert.equal((await checkout(id, await hold(id, 2), 2)).status, 200);
  assert.deepEqual(sent.map(total), [2120], "not twice what one ticket pays (1069)");
});

test("the hold lasts as long as the payment page, and ends with it", async (t) => {
  const id = liveEvent();
  up(id);
  const held = await hold(id);
  assert.ok(lasts(held) < 11);
  await checkout(id, held);
  assert.ok(lasts(held) > 35 && lasts(held) < 38, String(lasts(held)));
  assert.equal(getReservation(held)!.checkout!.sessionId, last());
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 33 * 60_000 });
  assert.equal(releaseForExpiredSession(last()), true);
  assert.equal(isHeld(held), false);
});

test("an ordinary order's hold has its page too, and is of the organiser's own", async () => {
  chain.sold = 40n;
  const id = liveEvent();
  const held = await own(id);
  await checkout(id, held, 1, false);
  assert.deepEqual([getReservation(held)!.checkout?.sessionId, getReservation(held)!.pool], [last(), undefined]);
  await letGo(id, held);
  assert.deepEqual([isHeld(held), shut], [false, [last()]]);
});

test("the seller takes it down while the buyer is on the payment page: the page is closed", async () => {
  const id = liveEvent();
  const l = up(id), held = await hold(id);
  await checkout(id, held);
  liveListDeps.closeListing(l.id, "WITHDRAWN", Date.now());
  await settled(() => shut.length > 0);
  assert.deepEqual([shut, isHeld(held)], [[last()], false]);
});

test("two buyers paying, one ticket taken down: the one who came last loses the page", async () => {
  const id = liveEvent();
  up(id);
  const l = up(id), first = await hold(id), second = await hold(id);
  await checkout(id, first);
  const firstPage = last();
  await checkout(id, second);
  liveListDeps.closeListing(l.id, "WITHDRAWN", Date.now());
  await settled(() => shut.length > 0);
  assert.deepEqual([shut, isHeld(first), isHeld(second)], [[last()], true, false]);
  assert.notEqual(firstPage, last());
});

test("the newest hold has no page yet: nobody else's is closed for it, and it is refused at checkout", async () => {
  const id = liveEvent();
  up(id);
  const l = up(id), first = await hold(id), second = await hold(id);
  await checkout(id, first);
  liveListDeps.closeListing(l.id, "WITHDRAWN", Date.now());
  await new Promise((r) => setTimeout(r, 80));
  assert.deepEqual([shut, isHeld(first)], [[], true]);
  assert.equal((await checkout(id, second)).status, 409);
  assert.equal((await checkout(id, first)).status, 200, "a newer hold takes nothing from an older one");
});

test("paid before the page could be closed: the order stands", async () => {
  const id = liveEvent();
  const l = up(id), held = await hold(id);
  await checkout(id, held);
  paidAlready = [last()];
  liveListDeps.closeListing(l.id, "WITHDRAWN", Date.now());
  await new Promise((r) => setTimeout(r, 80));
  assert.deepEqual([shut, isHeld(held)], [[], true]);
  assert.equal((await letGo(id, held)).status, 409);
});

test("the listings cannot be read once the page is made: try again with the same hold, never sold out", async () => {
  const id = liveEvent();
  up(id);
  const r = await post(`/api/events/${id}/series/${SERIES}/reserve`, { quantity: 1, resale: true }), hold = (r.json.data ?? r.json).reservationId as string, bad = join(process.cwd(), ".data", "resale-listings", `${id}.${EVENTS[0]!.replace(/^e/, "0")}.json`);
  whileStripeWorks = () => { writeFileSync(bad, "{x"); listings.__restartForTests(); };
  const out = await checkout(id, hold);
  rmSync(bad);
  listings.__restartForTests();
  whileStripeWorks = null;
  assert.deepEqual([out.status, out.json.url, isHeld(hold)], [503, undefined, true], JSON.stringify(out.json));
  assert.equal((await checkout(id, hold)).status, 200);
  assert.deepEqual(shut, ["cs_new_" + (made - 1)], "one page at a time can be paid");
});

test("taken down while Stripe was making the page: closed at once, and no address is given out", async () => {
  const id = liveEvent();
  const l = up(id), held = await hold(id);
  whileStripeWorks = () => void listings.closeListing(l.id, "WITHDRAWN");
  const r = await checkout(id, held);
  assert.deepEqual([r.status, r.json.url, shut, isHeld(held)], [409, undefined, [last()], false]);
});

test("one page at a time, three in all", async () => {
  const id = liveEvent();
  up(id);
  const held = await hold(id, 1, "same-browser-key");
  for (let i = 0; i < 3; i++) assert.equal((await checkout(id, held)).status, 200);
  assert.equal(shut.length, 2);
  const r = await checkout(id, held);
  assert.deepEqual([r.status, r.json.code], [409, "HOLD_AGAIN"]);
  const again = await hold(id, 1, "same-browser-key");
  assert.notEqual(again, held);
  assert.equal(shut.length, 3, "the last page is closed before its ticket is held again");
  assert.equal((await checkout(id, again)).status, 200);
});

test("the same browser again: its hold back, or its page closed when it wants another number", async () => {
  const id = liveEvent();
  up(id);
  up(id);
  const held = await hold(id, 1, "browser-two-key");
  await checkout(id, held);
  assert.equal(await hold(id, 1, "browser-two-key"), held);
  assert.deepEqual(shut, []);
  const two = await hold(id, 2, "browser-two-key");
  assert.deepEqual([shut, isHeld(held), isHeld(two)], [[last()], false, true]);
  assert.equal((await checkout(id, two, 2)).status, 200);
  const one = await hold(id, 1, undefined, two);
  assert.deepEqual([shut.length, isHeld(two), isHeld(one)], [2, false, true], "named by the page, not by the browser's key");
});

test("letting go of a hold closes its page first", async () => {
  const id = liveEvent();
  up(id);
  const held = await hold(id);
  await checkout(id, held);
  assert.equal((await letGo(id, held)).status, 200);
  assert.deepEqual([shut, isHeld(held)], [[last()], false]);
});

const CLOSED = { saleEnd: "2026-01-01T00:00:00Z" };
test("the organiser's own sales have closed: only tickets put up are sold", async () => {
  chain.sold = 40n;
  const id = liveEvent({}, CLOSED);
  assert.equal((await post(`/api/events/${id}/series/${SERIES}/reserve`, { quantity: 1, resale: true })).status, 409, "nothing put up");
  assert.equal((await checkout(id)).status, 409);
  up(id);
  assert.equal((await checkout(id, undefined, 1, false)).status, 409, "none of the organiser's own");
  assert.deepEqual([(await post(`/api/events/${id}/series/${SERIES}/reserve`, { quantity: 2, resale: true })).json.physicalAvailable], [1], "ten unsold, none of them for sale");
  const held = await hold(id);
  assert.equal((await checkout(id, held)).status, 200);
  assert.deepEqual([sent[0]!.metadata.resale, sent.length], ["1", 1]);
  assert.ok(minutes(sent[0]!) < 33);
});

test("the organiser's own sales have closed, and the ticket is gone since the hold: refused", async () => {
  chain.sold = 40n;
  const id = liveEvent({}, CLOSED);
  const l = up(id), held = await hold(id);
  listings.closeListing(l.id, "WITHDRAWN");
  assert.deepEqual([(await checkout(id, held)).status, sent.length], [409, 0]);
});

test("not on sale yet, an unreadable date, a holders-only ticket, or resale off: closed is closed", async () => {
  chain.sold = 40n;
  for (const [what, type] of Object.entries({
    early: { saleStart: "2097-01-01T00:00:00Z" }, unreadable: { saleEnd: "soon" }, gated: { ...CLOSED, gate: { kind: "x" } }, off: CLOSED,
  })) {
    const id = liveEvent({}, type);
    up(id);
    flag(what !== "off");
    assert.deepEqual([(await post(`/api/events/${id}/series/${SERIES}/reserve`, { quantity: 1, resale: true })).status, (await checkout(id)).status, sent.length], [409, 409, 0], what);
  }
});

test("the ticket put up goes while the chain is read: refused, not charged", async () => {
  chain.sold = 40n;
  const id = liveEvent(EARLY), l = up(id), held = await hold(id);
  chain.onEvent = () => void listings.closeListing(l.id, "WITHDRAWN");
  const r = await checkout(id, held);
  assert.deepEqual([r.status, sent.length], [409, 0]);
});

/** A paid order has this ticket. */
function takenBy(eventId: string, l: ReturnType<typeof up>, held: string, holdSays = true) {
  const row = resales.claimResale({
    listingId: l.id, eventId, seriesId: SERIES, slot: l.slot, currency: "gbp", refundMinor: 1000, unwindMinor: 1000,
    seller: { sessionId: l.sessionId, paymentIntentId: `pi_${l.slot}`, account: "acct_1" }, buyer: { sessionId: `cs_b${l.slot}`, paymentIntentId: `pi_b${l.slot}`, account: "acct_1" },
  });
  assert.ok(row);
  listings.matchListing(l.id, `cs_b${l.slot}`);
  if (holdSays) holdFilled(held, 1);
}

test("two tickets, two buyers, the first one's order being filled: the second still gets theirs", async () => {
  const id = liveEvent();
  const l = up(id);
  up(id);
  const first = await hold(id), second = await hold(id);
  await checkout(id, first);
  takenBy(id, l, first);
  assert.equal((await checkout(id, second)).status, 200);
  await trimToStock(id, SERIES);
  assert.deepEqual([shut, isHeld(second)], [[], true]);
});

test("a ticket taken by an order whose hold ran out long ago: the page it no longer stretches to is closed", async () => {
  const id = liveEvent();
  const l = up(id), held = await hold(id);
  await checkout(id, held);
  takenBy(id, l, held, false);
  await trimToStock(id, SERIES);
  assert.deepEqual([shut, isHeld(held)], [[last()], false]);
});
