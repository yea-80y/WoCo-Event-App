/**
 * An ordinary sale through the real hold, release and checkout routes: a ticket is the buyer's for ten minutes, then
 * theirs only until somebody else wants it, and is never sold to two people. Stood in for: the chain (a local node) and Stripe.
 */

import test, { after, beforeEach, mock } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { Interface } from "ethers";
import type { Bee } from "@ethersphere/bee-js";
import { buildEditionTree, bytesToHex0x, issuingAddress, manifestV2Digest, signManifestV2, type EventFeed, type ManifestV2Body } from "@woco/shared";

const CHAIN = 42161, LEDGER2 = "0x" + "2e".repeat(20), SERIES = "series-0001", MIN = 60_000;
const EVENTS = Array.from({ length: 80 }, (_, i) => `e0000000-0000-4000-8000-0000000009${(0x10 + i).toString(16)}`);
const onChainIdOf = (eventId: string) => "0x" + eventId.slice(-2).repeat(32);
const ISSUER_KEY = new Uint8Array(32).fill(7), issuer = issuingAddress(ISSUER_KEY);
const body: ManifestV2Body = {
  format: "woco.manifest.v2", totalSupply: 1, issuer, encoding: "cbor-v1", treeScheme: "oz-simple-v1",
  metadataRoot: buildEditionTree([{ format: "woco.edition.v1", seriesId: SERIES, edition: 1, metadata: { name: "GA" }, issuer }]).root,
};
const DIGEST = bytesToHex0x(manifestV2Digest(body));
const BLOB = new TextEncoder().encode(JSON.stringify({ signedManifest: signManifestV2(body, ISSUER_KEY) }));

const dir = mkdtempSync(join(tmpdir(), "woco-sale-holds-"));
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
]);
const chain = { sold: 49n };
function call(data: string): string | null {
  const f = abi.getFunction(data.slice(0, 10));
  if (f?.name === "getEvent") return abi.encodeFunctionResult(f, [50n, chain.sold, "0x" + "aa".repeat(20), DIGEST]);
  if (f?.name === "getEventStatus") return abi.encodeFunctionResult(f, [4_070_995_200n, false]);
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

const { __setBeeForTests } = await import("../src/config/swarm.js");
const { stripeRoutes } = await import("../src/routes/stripe.js");
const { reservations } = await import("../src/routes/reservations.js");
const { getStripe } = await import("../src/lib/stripe/client.js");
const record = await import("../src/lib/event/feed-signer-record.js");
const service = await import("../src/lib/event/service.js");
const supply = await import("../src/lib/chain/sale-supply.js");
const accounts = await import("../src/lib/stripe/accounts.js");
const store = await import("../src/lib/event/reservation-store.js");
const { signCheckoutTag } = await import("../src/lib/stripe/checkout-provenance.js");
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
let sent: Sent[] = [], made = 0, shut: string[] = [], paid: string[] = [], stripeDown = false, createFails = false;
getStripe().checkout.sessions.create = (async (p: Sent) => {
  if (createFails) throw new Error("stripe says no");
  sent.push(p);
  return { id: `cs_new_${++made}`, url: "https://checkout.stripe.test/x", expires_at: p.expires_at };
}) as never;
let beforeExpire = async (): Promise<void> => {}, expireCalls = 0;
getStripe().checkout.sessions.expire = (async (id: string) => {
  expireCalls++;
  await beforeExpire();
  if (stripeDown) throw new Error("unreachable");
  if (paid.includes(id) || shut.includes(id)) throw new Error("not open");
  shut.push(id);
}) as never;
getStripe().checkout.sessions.retrieve = (async (id: string) => {
  if (stripeDown) throw new Error("unreachable");
  return { status: paid.includes(id) ? "complete" : "expired" };
}) as never;

const CREATOR = ("0x" + "aa".repeat(20)) as `0x${string}`, KEY = "0a".repeat(32);
accounts.setStripeAccount(CREATOR, "acct_1", true);
let reread = () => {};

beforeEach(() => {
  mock.timers.reset();
  mock.timers.enable({ apis: ["Date"], now: Date.now() });
  noRings();
  confirmedNotices();
  supply.__resetSaleSupplyForTests();
  chain.sold = 49n;
  sent = [], shut = [], paid = [], stripeDown = false, createFails = false;
});

let ev = 0;
function liveEvent(): string {
  const eventId = EVENTS[ev++];
  assert.ok(eventId, "every test has an event of its own");
  record.recordEventFeedSigner(eventId, "0x" + "f0".repeat(20) as `0x${string}`, CREATOR, KEY);
  reread = () => service.primeEventCache(eventId, {
    v: 1, eventId, title: "Gig", description: "", imageHash: "00".repeat(32), startDate: "2098-12-01T00:00:00.000Z", endDate: "2098-12-02T00:00:00.000Z",
    location: "Pub", creatorAddress: CREATOR, createdAt: "2026-01-01T00:00:00.000Z", encryptionKeyRef: KEY, creatorFeedSigner: "0x" + "f0".repeat(20),
    series: [{
      seriesId: SERIES, name: "GA", description: "", totalSupply: 50, onChainEventId: onChainIdOf(eventId), swarmManifestRef: "02".repeat(32), manifestRef: DIGEST,
      payment: { price: "10", currency: "GBP", stripeEnabled: true },
    }],
  } as unknown as EventFeed);
  reread();
  return eventId;
}
/** Minutes go by. A cached event is read again after ten, and there is no Swarm here. */
const pass = (min: number) => { mock.timers.tick(min * MIN); reread(); };

let n = 0;
type Who = { key: string; ip: string };
const buyer = (ip?: string): Who => ({ key: `buyer-key-${++n}`, ip: ip ?? `198.51.${100 + (n >> 8)}.${n & 255}` });
async function post(path: string, body: unknown, who: Who): Promise<{ status: number; json: Record<string, any> }> {
  const res = await app.request(path, { method: "POST", headers: { "content-type": "application/json", "cf-connecting-ip": who.ip, "x-client-key": who.key }, body: JSON.stringify(body) });
  return { status: res.status, json: (await res.json()) as Record<string, any> };
}
const ask = (id: string, who: Who, quantity = 1) => post(`/api/events/${id}/series/${SERIES}/reserve`, { quantity }, who);
const hold = async (id: string, who: Who, quantity = 1): Promise<string> => {
  const r = await ask(id, who, quantity);
  assert.equal(r.status, 200, JSON.stringify(r.json));
  return r.json.data.reservationId as string;
};
const checkout = (id: string, who: Who, reservationId?: string, quantity = 1) =>
  post("/api/stripe/create-checkout", { eventId: id, seriesId: SERIES, claimerEmail: "buyer@example.com", quantity, clientKey: who.key, ...(reservationId ? { reservationId } : {}) }, who);
/** On the payment page. Returns its session. */
const page = async (id: string, who: Who, quantity = 1): Promise<string> => {
  const r = await checkout(id, who, await hold(id, who, quantity), quantity);
  assert.equal(r.status, 200, JSON.stringify(r.json));
  return `cs_new_${made}`;
};
const minutesLeft = (iso: string) => (Date.parse(iso) - Date.now()) / MIN;

test("the last ticket, left on the payment page: after ten minutes the next buyer gets it, that page closed first", async () => {
  const id = liveEvent(), a = await page(id, buyer());
  pass(10.1);
  const b = buyer();
  await hold(id, b);
  assert.deepEqual(shut, [a]);
  assert.equal((await checkout(id, b, undefined)).status, 200, "and may pay for it");
});

test("inside the ten minutes nobody can take it, and its page is left alone", async () => {
  const id = liveEvent();
  await page(id, buyer());
  pass(9);
  const r = await ask(id, buyer());
  assert.deepEqual([r.status, r.json.available, r.json.physicalAvailable, shut], [409, 0, 1, []]);
});

test("nobody else wants it: the buyer may still pay after the ten minutes", async () => {
  const id = liveEvent(), a = await page(id, buyer());
  pass(25);
  assert.deepEqual([shut.includes(a), store.heldFor(id, SERIES)], [false, 1]);
});

test("it was paid and the news is late: never sold again, however long that takes", async () => {
  const id = liveEvent(), a = await page(id, buyer());
  paid.push(a);
  for (const min of [11, 30, 60, 600]) {
    pass(min);
    assert.equal((await ask(id, buyer())).status, 409, `${min} minutes on`);
  }
});

test("Stripe cannot be asked: try again, never sold out, and the first buyer keeps it", async () => {
  const id = liveEvent(), first = buyer();
  await page(id, first);
  pass(11);
  stripeDown = true;
  const r = await ask(id, buyer());
  assert.deepEqual([r.status, r.json.code, store.heldFor(id, SERIES)], [503, "SUPPLY_UNKNOWN", 1]);
});

test("closing pages would not free enough: none is closed", async () => {
  chain.sold = 48n;
  const id = liveEvent();
  await page(id, buyer());
  pass(11);
  await page(id, buyer());
  const r = await ask(id, buyer(), 2);
  assert.deepEqual([r.status, shut], [409, []]);
});

test("only as many pages are closed as are needed, the oldest first", async () => {
  chain.sold = 47n;
  const id = liveEvent(), pages: string[] = [];
  for (let i = 0; i < 3; i++) { pages.push(await page(id, buyer())); pass(0.1); }
  pass(11);
  await hold(id, buyer(), 2);
  assert.deepEqual(shut.sort(), pages.slice(0, 2).sort());
});

test("back from the payment page: what is left of the ten minutes, never the page's own time", async () => {
  const id = liveEvent(), who = buyer();
  await page(id, who);
  pass(4);
  const r = await ask(id, who);
  assert.equal(r.status, 200);
  assert.ok(Math.abs(minutesLeft(r.json.data.expiresAt) - 6) < 0.1, r.json.data.expiresAt);
  assert.deepEqual(shut, []);
});

test("back after the ten minutes: a fresh hold, the old page closed first", async () => {
  const id = liveEvent(), who = buyer(), a = await page(id, who);
  pass(12);
  const r = await ask(id, who);
  assert.equal(r.status, 200);
  assert.ok(minutesLeft(r.json.data.expiresAt) > 9.9);
  assert.deepEqual([shut, store.heldFor(id, SERIES)], [[a], 1]);
});

test("cancelled: the page is closed and the ticket back on sale at once", async () => {
  const id = liveEvent(), who = buyer(), held = await hold(id, who);
  await checkout(id, who, held);
  const r = await post(`/api/events/${id}/series/${SERIES}/reserve/release`, { reservationId: held }, who);
  assert.deepEqual([r.status, shut.length], [200, 1]);
  assert.equal((await ask(id, buyer())).status, 200);
});

test("no hold: checkout makes one, so the last ticket has one buyer", async () => {
  const id = liveEvent(), who = buyer();
  assert.equal((await checkout(id, who)).status, 200);
  assert.ok(sent[0]!.metadata.reservationId);
  const r = await checkout(id, buyer());
  assert.deepEqual([r.status, sent.length], [409, 1]);
  assert.match(r.json.error, /try again/i);
});

test("a hold whose answer was lost is the same buyer's at checkout", async () => {
  const id = liveEvent(), who = buyer(), held = await hold(id, who);
  assert.equal((await checkout(id, who)).status, 200);
  assert.equal(sent[0]!.metadata.reservationId, held);
});

test("checkout is no way round the limit on one network", async () => {
  chain.sold = 0n;
  const id = liveEvent(), ip = "203.0.113.9";
  await hold(id, buyer(ip), 10);
  const r = await checkout(id, buyer(ip));
  assert.deepEqual([r.status, sent.length], [429, 0]);
});

test("a hold checkout made is let go when the payment page cannot be", async () => {
  const id = liveEvent();
  createFails = true;
  assert.equal((await checkout(id, buyer())).status, 500);
  createFails = false;
  await new Promise((r) => setTimeout(r, 20));
  assert.equal((await ask(id, buyer())).status, 200);
});

test("every payment page is short: Stripe's half hour, not a day", async () => {
  const id = liveEvent();
  await page(id, buyer());
  const min = sent[0]!.expires_at / 60 - Date.now() / MIN;
  assert.ok(min > 30 && min < 33, String(min));
});

test("many buyers after one abandoned ticket: one gets it, Stripe is asked once", async () => {
  const id = liveEvent();
  await page(id, buyer());
  pass(11);
  const before = expireCalls;
  beforeExpire = () => new Promise((r) => setTimeout(r, 20));
  const all = await Promise.all(Array.from({ length: 20 }, () => ask(id, buyer())));
  beforeExpire = async () => {};
  assert.equal(all.filter((r) => r.status === 200).length, 1);
  assert.deepEqual([shut.length, expireCalls - before], [1, 1]);
});

test("the first buyer pays again just as the next is given the ticket: one of them has it, never both", async () => {
  for (let k = 0; k < 12; k++) {
    chain.sold = 49n;
    const id = liveEvent(), first = buyer(), held = await hold(id, first);
    await checkout(id, first, held);
    pass(11);
    // Stripe answers each of the two in its own time.
    let turn = 0;
    beforeExpire = () => new Promise((r) => setTimeout(r, [0, 5, 15][(k + turn++) % 3]));
    const before = sent.length, next = buyer();
    const [again, other] = await Promise.all([
      new Promise((r) => setTimeout(r, k % 4)).then(() => checkout(id, first, held)),
      new Promise((r) => setTimeout(r, (k >> 2) * 3)).then(() => ask(id, next)),
    ]);
    beforeExpire = async () => {};
    const open = again.status === 200 && !shut.includes(`cs_new_${made}`);
    assert.ok(!(open && other.status === 200), `${k}: both have it`);
    assert.ok(store.heldFor(id, SERIES) <= 1, `${k}: ${sent.length - before} pages`);
  }
});

test("the next page cannot be made: a hold past its ten minutes keeps the ticket two minutes, not ten more", async () => {
  const id = liveEvent(), who = buyer(), held = await hold(id, who);
  await checkout(id, who, held);
  pass(12);
  createFails = true;
  assert.equal((await checkout(id, who, held)).status, 500);
  createFails = false;
  pass(3);
  assert.equal((await ask(id, buyer())).status, 200);
});

test("a network's abandoned pages stop counting against it, up to three times its limit", async () => {
  chain.sold = 0n;
  const id = liveEvent(), ip = "203.0.113.10";
  for (let i = 0; i < 3; i++) { await page(id, buyer(ip), 10); pass(11); }
  assert.equal((await ask(id, buyer(ip))).status, 429);
  assert.equal((await ask(id, buyer())).status, 200);
});

/** Stripe's notice of a paid session, as it is delivered. */
const notice = (sessionId: string, paymentIntent: string | null) => app.request("/api/stripe/webhook", {
  method: "POST", headers: { "content-type": "application/json" },
  body: JSON.stringify({ id: `evt_${sessionId}`, type: "checkout.session.completed", created: 1, account: "acct_1", data: { object: { id: sessionId, payment_status: "paid", payment_intent: paymentIntent, metadata: {} } } }),
});

test("paid, and Stripe cannot yet say more: the ticket is nobody else's while the notice is sent again", async () => {
  const id = liveEvent(), a = await page(id, buyer());
  getStripe().paymentIntents.retrieve = (async () => { throw new Error("unreachable"); }) as never;
  assert.equal((await notice(a, "pi_1")).status, 500);
  pass(45);
  assert.equal((await ask(id, buyer())).status, 409);
  assert.deepEqual(shut, [], "nor is its page asked about");
});

test("paid, and it turns out not to be a sale of ours: the ticket goes back on sale", async () => {
  const id = liveEvent(), a = await page(id, buyer());
  assert.equal((await notice(a, null)).status, 200);
  assert.equal((await ask(id, buyer())).status, 200);
});

/** Stripe's notice that a page ran out or was closed. */
const expiredNotice = (sessionId: string) => app.request("/api/stripe/webhook", {
  method: "POST", headers: { "content-type": "application/json" },
  body: JSON.stringify({ id: `evt_x_${sessionId}`, type: "checkout.session.expired", created: 1, account: "acct_1", data: { object: { id: sessionId, status: "expired", metadata: {} } } }),
});

test("pays again inside the ten minutes, and Stripe's notice of the closed page is heard before its answer: the ticket stays theirs", async () => {
  const id = liveEvent(), who = buyer(), held = await hold(id, who);
  await checkout(id, who, held);
  const old = `cs_new_${made}`;
  pass(1);
  beforeExpire = async () => void (await expiredNotice(old));
  const again = await checkout(id, who, held);
  beforeExpire = async () => {};
  assert.equal(again.status, 200, JSON.stringify(again.json));
  assert.deepEqual([shut, store.getReservation(held)!.checkout!.sessionId], [[old], `cs_new_${made}`]);
  assert.equal((await ask(id, buyer())).status, 409);
});

test("the old page was closed but Stripe's answer was lost: its notice takes nothing from the buyer's ten minutes, and no more", async () => {
  const id = liveEvent(), who = buyer(), held = await hold(id, who);
  await checkout(id, who, held);
  const old = `cs_new_${made}`;
  pass(1);
  beforeExpire = async () => { shut.push(old); stripeDown = true; };
  assert.equal((await checkout(id, who, held)).status, 503);
  beforeExpire = async () => {};
  stripeDown = false;
  await expiredNotice(old);
  assert.equal((await ask(id, buyer())).status, 409);
  assert.ok(minutesLeft(store.getReservation(held)!.expiresAt) <= 9);
  assert.equal((await checkout(id, who, held)).status, 200);
});

test("the page ran out unpaid: Stripe's notice puts the ticket back on sale", async () => {
  const id = liveEvent(), a = await page(id, buyer());
  pass(33);
  stripeDown = true;
  assert.equal((await expiredNotice(a)).status, 200);
  assert.equal((await ask(id, buyer())).status, 200);
});

test("a notice that a page ran out never lets go of one known to be paid", async () => {
  const id = liveEvent(), a = await page(id, buyer());
  store.markPaid(a);
  pass(33);
  await expiredNotice(a);
  assert.equal((await ask(id, buyer())).status, 409);
});

/** Both presses reach us with no hold; the first one's page is slow to be made. */
const pressedTwice = async (id: string, who: Who) => {
  const create = getStripe().checkout.sessions.create as unknown as (p: Sent) => Promise<unknown>;
  let calls = 0;
  getStripe().checkout.sessions.create = (async (p: Sent) => {
    if (++calls === 1) await new Promise((r) => setTimeout(r, 40));
    return create(p);
  }) as never;
  try {
    const both = await Promise.all([checkout(id, who), checkout(id, who)]);
    await new Promise((r) => setTimeout(r, 30));
    return both.map((r) => r.status).sort();
  } finally {
    getStripe().checkout.sessions.create = create as never;
  }
};

test("pay pressed twice at once with no hold: the page the buyer was sent to stays open", async () => {
  const id = liveEvent();
  assert.deepEqual(await pressedTwice(id, buyer()), [200, 410]);
  assert.deepEqual([store.heldFor(id, SERIES), shut], [1, [`cs_new_${made}`]], "only the one nobody was sent to is closed");
});

test("a page nobody was sent to that Stripe did not close is asked about again", async () => {
  const id = liveEvent();
  stripeDown = true;
  await pressedTwice(id, buyer());
  stripeDown = false;
  const asked: string[] = [];
  await store.tidyPages(async (c) => { asked.push(c.sessionId); return "expired"; });
  assert.deepEqual(asked, [`cs_new_${made}`]);
});

test("a hold the buyer already had is not let go when the payment page cannot be made", async () => {
  const id = liveEvent(), who = buyer(), held = await hold(id, who);
  createFails = true;
  assert.equal((await checkout(id, who)).status, 500);
  createFails = false;
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual([store.isHeld(held), (await ask(id, buyer())).status], [true, 409]);
});

test("a network at its limit cannot have other buyers' pages closed", async () => {
  chain.sold = 39n;
  const id = liveEvent(), ip = "203.0.113.11";
  await page(id, buyer());
  pass(11);
  await hold(id, buyer(ip), 10);
  assert.equal((await ask(id, buyer(ip))).status, 429);
  assert.deepEqual(shut, []);
});

/** A paid notice for a page we made: our fee on the charge, and the session as Stripe holds it. */
const ourNotice = async (sid: string, p: Sent, metadata: Record<string, string>, tag: string) => {
  const fee = p.payment_intent_data.application_fee_amount, amount = p.line_items.reduce((k: number, l: Sent) => k + l.price_data.unit_amount * l.quantity, 0);
  getStripe().paymentIntents.retrieve = (async () => ({ latest_charge: { id: "ch_1", amount, currency: "gbp", application_fee_amount: fee, application_fee: "fee_1", disputed: false } })) as never;
  getStripe().applicationFees.retrieve = (async () => ({ amount: fee, account: "acct_1" })) as never;
  const refunds: string[] = [];
  getStripe().refunds.create = (async (r: Sent) => { refunds.push(r.payment_intent); return { id: "re_1" }; }) as never;
  const res = await app.request("/api/stripe/webhook", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: `evt_o_${sid}`, type: "checkout.session.completed", created: 1, account: "acct_1", data: { object: {
      id: sid, payment_status: "paid", payment_intent: `pi_${sid}`, currency: "gbp", amount_subtotal: amount, amount_total: amount, client_reference_id: tag, metadata,
    } } }),
  });
  await new Promise((r) => setTimeout(r, 50));
  return { status: res.status, refunds, amount, fee };
};

test("ours, but altered after we made it: refunded, and the ticket goes back on sale", async () => {
  const id = liveEvent(), a = await page(id, buyer()), p = sent.at(-1)!;
  const r = await ourNotice(a, p, { ...p.metadata, quantity: "9" }, p.client_reference_id);
  assert.deepEqual([r.status, r.refunds], [200, [`pi_${a}`]]);
  assert.equal((await ask(id, buyer())).status, 200);
});

test("an order that ends before it comes to its hold does not keep the ticket", async () => {
  const id = liveEvent(), a = await page(id, buyer()), p = sent.at(-1)!;
  // Names no event: there is nothing for it to make.
  const amount = p.line_items.reduce((k: number, l: Sent) => k + l.price_data.unit_amount * l.quantity, 0);
  const tag = signCheckoutTag({ account: "acct_1", currency: "gbp", amountSubtotal: amount, amountTotal: amount, applicationFee: p.payment_intent_data.application_fee_amount, metadata: { quantity: "1" } });
  assert.equal((await ourNotice(a, p, { quantity: "1" }, tag)).status, 200);
  assert.equal((await ask(id, buyer())).status, 200);
});

test("any order of events: no payment without its tickets, nobody's ten minutes cut short, nobody kept waiting longer", async () => {
  const seeds = Number(process.env.HOLD_SEEDS ?? 60), first = Number(process.env.HOLD_FIRST ?? 1);
  const seen = { paid: 0, late: 0, veryLate: 0, reclaimed: 0, waits: 0, cancels: 0, noHold: 0, soldOut: 0, back: 0 };
  for (let seed = first; seed < first + seeds; seed++) {
    let x = seed * 2654435761 >>> 0;
    const rnd = (k: number) => ((x = Math.imul(x ^ (x >>> 15), 2246822519) + 0x9e3779b9 >>> 0) >>> 4) % k;
    store.__resetReservationsForTests();
    supply.__resetSaleSupplyForTests();
    for (const h of [...given.keys()]) given.delete(h);
    chain.sold = BigInt(46 + rnd(4));
    sent = [], shut = [], paid = [], stripeDown = false;
    const id = EVENTS.at(-1)!;
    if (seed === first) { ev = EVENTS.length - 1; liveEvent(); }
    type P = { sid: string; hold: string; q: number; until: number };
    const people = Array.from({ length: 6 }, () => ({ who: buyer(), hold: null as string | null, q: 1 }));
    const pages: P[] = [];
    /** Money taken, tickets not made yet. */
    let due: Array<P & { at: number; minted: number }> = [];
    let wasDown = -Infinity;
    const trail: string[] = [], say = (s: string) => void trail.push(s);
    const why = (s: string) => `seed ${seed}: ${s}: ${trail.join(" | ")}`;
    const open = (p: P) => !shut.includes(p.sid) && !paid.includes(p.sid) && Date.now() < p.until;
    const owed = () => due.reduce((k, d) => k + d.q - d.minted, 0);
    const firm = () => [...given].filter(([h, g]) => !g.over && Date.now() < g.at + 10 * MIN && !paid.includes(g.sid ?? "") && store.isHeld(h)).reduce((k, [, g]) => k + g.q, 0);
    const check = () => {
      assert.ok(Number(chain.sold) + owed() <= 50, why("more paid for than there are"));
      for (const [h, g] of given) if (!g.over && Date.now() < g.at + 10 * MIN) assert.ok(store.isHeld(h), why(`${h.slice(0, 4)} lost its ticket inside its ten minutes`));
      for (const p of pages) if (open(p)) assert.ok(store.isHeld(p.hold), why(`${p.sid} can be paid and has no ticket`));
    };
    const fulfil = (d: (typeof due)[number]) => {
      store.markPaid(d.sid);
      store.markPaid(d.sid, true);
      // In two lots, with others asking between them.
      const lot = Math.min(d.q - d.minted, 1 + rnd(2));
      d.minted += lot;
      chain.sold += BigInt(lot);
      supply.__resetSaleSupplyForTests();
      store.holdFilled(d.hold, d.minted, d.sid);
      if (d.minted < d.q) return false;
      store.consume(d.hold, d.sid);
      store.endPaid(d.sid);
      given.get(d.hold)!.over = true;
      seen.paid++;
      say(`made ${d.sid}`);
      return true;
    };
    const minute = async () => {
      pass(1);
      const ready = due.filter((d) => d.at <= Date.now());
      for (const d of ready) if (fulfil(d)) due = due.filter((o) => o !== d);
      for (const p of pages) if (!paid.includes(p.sid) && !shut.includes(p.sid) && p.until <= Date.now() && rnd(2)) store.releaseForExpiredSession(p.sid);
      const down = stripeDown;
      if (rnd(2)) await store.tidyPages(async (c) => (down ? "error" : paid.includes(c.sessionId) ? "complete" : "expired"));
    };
    for (let step = 0; step < 40; step++) {
      const p = people[rnd(people.length)]!, what = rnd(12);
      if (what <= 3) {
        const q = 1 + rnd(2), before = shut.length, free = 50 - Number(chain.sold) - owed() - firm();
        const mine = [...given].filter(([, g]) => g.who === p.who.key && !g.over);
        const r = await ask(id, p.who, q);
        say(`${p.who.key} asks ${q}: ${r.status}`);
        if (r.status === 200) {
          const h = r.json.data.reservationId as string;
          for (const [o, g] of mine) if (o !== h && !paid.includes(g.sid ?? "")) g.over = true;
          if (given.has(h)) seen.back++; else given.set(h, { who: p.who.key, at: Date.now(), q, over: false });
          p.hold = h;
          p.q = q;
          if (shut.length > before) seen.reclaimed++;
          assert.ok(Date.parse(r.json.data.expiresAt) <= Date.now() + 10 * MIN, why("shown more than ten minutes"));
        } else {
          // Asked for another number: the holds this browser had are let go either way, unless Stripe could not be asked.
          for (const [o, g] of mine) if (!store.isHeld(o)) g.over = true;
          if (r.status === 409) { seen.soldOut++; assert.ok(free < q, why(`refused ${q} with ${free} that nobody has a claim on`)); }
          else { seen.waits++; assert.ok(stripeDown || performance.now() < wasDown + 5_000, why(`told to wait: ${JSON.stringify(r.json)}`)); }
        }
      } else if (what <= 6) {
        const bare = rnd(4) === 0, h = p.hold;
        if (!bare && !h) continue;
        const mine = [...given].filter(([, g]) => g.who === p.who.key && !g.over);
        const r = await checkout(id, p.who, bare ? undefined : h!, p.q);
        say(`${p.who.key} pays ${bare ? "without a hold " : ""}${r.status}`);
        if (r.status !== 200) { for (const [o, g] of mine) if (!store.isHeld(o)) g.over = true; continue; }
        const s = sent.at(-1)!, got = s.metadata.reservationId as string;
        for (const [o, g] of mine) if (o !== got && !paid.includes(g.sid ?? "")) g.over = true;
        if (!given.has(got)) { seen.noHold++; given.set(got, { who: p.who.key, at: Date.now(), q: p.q, over: false }); }
        given.get(got)!.sid = `cs_new_${made}`;
        p.hold = got;
        pages.push({ sid: `cs_new_${made}`, hold: got, q: p.q, until: s.expires_at * 1000 });
      } else if (what <= 8 && pages.length) {
        const g = pages[rnd(pages.length)]!;
        if (!open(g)) continue;
        paid.push(g.sid);
        const wait = rnd(3) ? rnd(4) : 20 + rnd(60);
        due.push({ ...g, at: Date.now() + wait * MIN, minted: 0 });
        if (Date.now() > given.get(g.hold)!.at + 10 * MIN) seen.late++;
        if (Date.now() + wait * MIN > g.until + 5 * MIN) seen.veryLate++;
        say(`charged ${g.sid}`);
      } else if (what === 9 && p.hold) {
        const r = await post(`/api/events/${id}/series/${SERIES}/reserve/release`, { reservationId: p.hold }, p.who);
        say(`${p.who.key} cancels ${r.status}`);
        const sid = given.get(p.hold)?.sid;
        if (r.status === 200 && !store.isHeld(p.hold)) { given.get(p.hold)!.over = true; seen.cancels++; assert.ok(!due.some((d) => d.sid === sid), why("let go of one that was paid")); }
      } else if (what === 10 && seed % 2 && rnd(3) === 0) {
        // A page it gave no answer about is not asked about again for five seconds.
        if (stripeDown) wasDown = performance.now();
        stripeDown = !stripeDown;
        say(stripeDown ? "Stripe down" : "Stripe back");
      } else {
        for (let k = 1 + rnd(9); k > 0; k--) { await minute(); check(); }
        say(`${Math.round(Date.now() / MIN) % 1000}m`);
      }
      check();
    }
    stripeDown = false;
    for (let k = 0; k < 130; k++) await minute();
    await store.tidyPages(async (c) => (paid.includes(c.sessionId) ? "complete" : "expired"));
    assert.deepEqual([due.length, store.heldFor(id, SERIES)], [0, 0], why("something is still held at the end"));
  }
  if (process.env.HOLD_TELL) console.log(JSON.stringify(seen));
  assert.ok(seeds < 60 || Object.values(seen).every((k) => k > 5), `it did happen: ${JSON.stringify(seen)}`);
});
/** Every hold given in the test above: when, to whom, its last page, and whether its buyer is done with it. */
const given = new Map<string, { who: string; at: number; q: number; sid?: string; over: boolean }>();
