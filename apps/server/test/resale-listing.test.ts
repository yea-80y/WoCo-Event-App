/**
 * Putting a ticket up for resale (lib/resale/, routes/resale.ts), with the real listing
 * store, tokens and ticket signatures.
 *
 * MUTATION: let the payer list a ticket saved to an account, let the ticket's code alone
 * list it, put the confirmation link in a reply, drop a check in eligible.ts, or close a
 * listing on a 503, and a case below goes red.
 */
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Wallet, verifyMessage } from "ethers";
import { buildTicketCanonicalMessage, type EventFeed } from "@woco/shared";

process.chdir(mkdtempSync(join(tmpdir(), "woco-resale-")));
process.env.EMAIL_HASH_SECRET = "s".repeat(64);
const store = await import("../src/lib/resale/store.js");
const L = await import("../src/lib/resale/list.js");
const E = await import("../src/lib/resale/eligible.js");
const T = await import("../src/lib/resale/token.js");
const { resaleRoutes } = await import("../src/routes/resale.js");
type Deps = Parameters<typeof L.ticketStatus>[0];

const HOUR = 3_600_000;
const NOW = Date.parse("2027-01-10T12:00:00Z");
const ONCHAIN = "0x" + "0e".repeat(32);
const SLOT = 4;
const key = Wallet.createRandom();
const stranger = Wallet.createRandom();
const KEY = key.address.toLowerCase();
const ALICE = "0x" + "a1".repeat(20), BOB = "0x" + "b0".repeat(20);
const dir = () => join(process.cwd(), ".data", "resale-listings");
let run = 0;

const qrOf = async (w = key, edition = SLOT + 1, eventId = "e1") =>
  `woco://t/${eventId}/s1/${edition}/${await w.signMessage(buildTicketCanonicalMessage({ onChainEventId: ONCHAIN, seriesId: "s1", edition }))}`;

function world() {
  const session = `cs_${++run}`; // its own: the rate limits are per order
  const w = {
    now: NOW,
    sale: {
      sessionId: session, connectedAccountId: "acct_1", eventId: "e1", seriesId: "s1", onChainEventId: ONCHAIN, currency: "gbp", unitPriceMinor: 2500,
      recordedAt: new Date(NOW - 48 * HOUR).toISOString(),
    } as Record<string, unknown> & { sessionId: string },
    owner: KEY,
    event: { eventId: "e1", title: "Gig", startDate: "2027-01-20T20:00:00Z", endDate: "2027-01-21T02:00:00Z", resale: { hoursBefore: 1 }, series: [{ seriesId: "s1", name: "General", payment: { price: "25.00", currency: "GBP" } }] } as unknown as EventFeed,
    account: undefined as string | undefined,
    mail: [] as Array<{ to: string; subject: string; html: string; text: string }>,
    links: [] as string[],
  };
  const deps: Deps = {
    salesReadable: () => true,
    saleHolding: (e, s, slot) => (e === "e1" && s === "s1" && slot === SLOT ? (w.sale as never) : undefined),
    issuedOwner: () => w.owner,
    isSaleVoid: (s) => !!(s as unknown as { voided?: boolean }).voided,
    isOrderErased: () => false,
    cancellationGate: () => "open",
    getEvent: async () => w.event,
    contractFor: () => ({ chainId: 1, address: "0x1", version: "ledger2" }) as never,
    eventEndMs: async () => Date.parse("2027-01-21T02:00:00Z"),
    checkedIn: () => new Set(),
    bindingOf: () => (w.account ? ({ parentAddress: w.account }) as never : undefined),
    hasOpenMove: () => false,
    movesOfSale: () => [],
    now: () => w.now,
    ticketSigner: (t) => { try { return verifyMessage(buildTicketCanonicalMessage(t), t.sig).toLowerCase(); } catch { return null; } },
    buyerEmail: async () => "payer@example.com",
    isUnreachable: () => false,
    maskEmail: (e) => `${e[0]}***`,
    send: async (to, m) => void w.mail.push({ to, ...m }),
    linkFor: (t) => { w.links.push(t); return `https://app/#/resale/${t}`; },
    listingsReadable: store.listingsReadable, listingFor: store.listingFor, getListing: store.getListing,
    openListings: store.openListings, openListing: store.openListing, closeListing: store.closeListing,
  };
  return { w, deps };
}
const code = (v: { ok: boolean; code?: string }) => (v.ok ? "ok" : v.code);
const open = () => store.listingFor("e1", "s1", SLOT);
const quiet = async <R>(f: () => Promise<R> | R): Promise<R> => {
  const was = console.error;
  console.error = () => {};
  try { return await f(); } finally { console.error = was; }
};

beforeEach(() => { for (const l of store.openListings()) store.closeListing(l.id, "TEST"); });

test("a guest: the ticket's code only asks; the purchase inbox answers, and may take it back", async () => {
  const { w, deps } = world();
  const qr = await qrOf();
  assert.deepEqual(await L.ticketStatus(deps, qr), {
    ok: true, data: { eventId: "e1", seriesId: "s1", edition: 5, listed: false, via: "email", refundMinor: 2500, currency: "gbp", closesAt: "2027-01-20T19:00:00.000Z" },
  });
  const asked = await L.requestListing(deps, qr);
  assert.deepEqual(asked, { ok: true, data: { sentTo: "p***" } });
  assert.equal(open(), null, "asking lists nothing");
  assert.equal(JSON.stringify(asked).includes(w.links[0]), false, "the asker never gets the link");
  assert.equal(w.mail[0].to, "payer@example.com");
  assert.ok(w.mail[0].text.includes(w.links[0]) && /£25\.00/.test(w.mail[0].text) && /booking fee isn't returned/.test(w.mail[0].text));

  const done = await L.followLink(deps, w.links[0]);
  assert.ok(done.ok && done.data.ticket?.listed && done.data.withdraw);
  const l = open()!;
  assert.deepEqual([l.owner, l.sessionId, l.unitPriceMinor, l.currency, l.by], [KEY, w.sale.sessionId, 2500, "gbp", { kind: "payer" }]);
  await new Promise((r) => setImmediate(r));
  assert.match(w.mail[1].subject, /is up for resale/);
  assert.equal(code(await L.requestListing(deps, qr)), "ALREADY_LISTED");
  assert.ok((await L.followLink(deps, w.links[0])).ok);
  assert.equal(store.openListings().length, 1, "pressing twice lists once");
  assert.deepEqual(await L.followLink(deps, done.data.withdraw), { ok: true, data: { act: "withdraw" } });
  assert.equal(open(), null);
});

test("only the ticket's current code counts", async () => {
  const { w, deps } = world();
  for (const [raw, want] of [[await qrOf(stranger), "NO_TICKET"], [await qrOf(key, 6), "NO_TICKET"], ["hello", "BAD_TICKET"], [{ ticket: 1 }, "BAD_TICKET"], ["woco://t/e1/s1/5/0xzz", "NO_TICKET"]] as const) {
    assert.equal(code(await L.requestListing(deps, raw)), want);
    assert.equal(code(await L.ticketStatus(deps, raw)), want);
  }
  w.owner = stranger.address.toLowerCase();
  assert.equal(code(await L.requestListing(deps, await qrOf())), "NO_TICKET", "replaced since");
  assert.equal(w.mail.length, 0);
});

test("a ticket saved to an account is that account's to sell, never the payer's", async () => {
  const { w, deps } = world();
  await L.requestListing(deps, await qrOf());
  w.account = ALICE;
  assert.equal(code(await L.requestListing(deps, await qrOf())), "SAVED_TO_ACCOUNT");
  assert.equal(code(await L.followLink(deps, w.links[0])), "SAVED_TO_ACCOUNT", "saved after the email went");
  const at = { eventId: "e1", seriesId: "s1", edition: 5 };
  assert.equal(code(await L.listFromAccount(deps, BOB, at)), "NOT_YOURS");
  assert.equal(open(), null);
  assert.ok((await L.listFromAccount(deps, ALICE.toUpperCase().replace("0X", "0x"), at)).ok);
  assert.deepEqual(open()!.by, { kind: "account", account: ALICE });
  assert.equal(code(L.withdrawFromAccount(deps, BOB, at)), "NOT_YOURS");
  assert.ok(open());
  assert.ok(L.withdrawFromAccount(deps, ALICE, at).ok);
  assert.equal(open(), null);
  w.account = undefined;
  assert.equal(code(await L.listFromAccount(deps, ALICE, at)), "NOT_YOURS", "saved to nobody");
});

test("every reason a ticket cannot be resold, and what could not be checked is never a no", async () => {
  const boom = async () => { throw new Error("x"); };
  type W = ReturnType<typeof world>["w"];
  const cases: Array<[string, number, (w: W, d: Deps) => void]> = [
    ["UNREADABLE", 503, (_w, d) => { d.salesReadable = () => false; }],
    ["EVENT_CANCELLED", 409, (_w, d) => { d.cancellationGate = () => "cancelled"; }],
    ["UNREADABLE", 503, (_w, d) => { d.cancellationGate = () => "unknown"; }],
    ["UNREADABLE", 503, (_w, d) => { d.getEvent = boom; }],
    ["UNREADABLE", 503, (_w, d) => { d.getEvent = async () => null; }],
    ["RESALE_OFF", 409, (w) => { delete w.event.resale; }],
    ["NOT_RESELLABLE", 409, (w) => { w.event.series[0].seating = { bands: [] }; }],
    ["NOT_RESELLABLE", 409, (_w, d) => { d.contractFor = () => ({ chainId: 1, address: "0x1", version: "v2" }) as never; }],
    ["UNREADABLE", 503, (_w, d) => { d.eventEndMs = boom; }],
    ["RESALE_CLOSED", 409, (w) => { w.now = Date.parse("2027-01-20T19:00:00Z"); }],
    ["RESALE_CLOSED", 409, (w) => { w.event.startDate = "soon"; }],
    ["NO_TICKET", 404, (_w, d) => { d.saleHolding = () => undefined; }],
    ["SALE_VOID", 409, (w) => { w.sale.voided = true; }],
    ["DISPUTED", 409, (w) => { w.sale.dispute = { state: "open" }; }],
    ["PART_REFUNDED", 409, (w) => { w.sale.partialRefund = { amount: 1, seenAt: "t" }; }],
    ["ORDER_ERASED", 409, (_w, d) => { d.isOrderErased = () => true; }],
    ["NOT_RESELLABLE", 409, (w) => { w.sale.receipts = { 4: {} }; }],
    ["NOT_RESELLABLE", 409, (w) => { delete w.sale.unitPriceMinor; }],
    ["PRICE_CHANGED", 409, (w) => { w.event.series[0].payment!.price = "30.00"; }],
    ["PRICE_CHANGED", 409, (w) => { w.event.series[0].payment!.currency = "EUR" as never; }],
    ["TOO_NEW", 503, (_w, d) => { d.hasOpenMove = () => true; }],
    ["TOO_NEW", 503, (w) => { w.sale.recordedAt = new Date(NOW - 60_000).toISOString(); }],
    ["UNREADABLE", 503, (_w, d) => { d.checkedIn = () => { throw new Error("x"); }; }],
    ["CHECKED_IN", 409, (_w, d) => { d.checkedIn = () => new Set([5]); }],
  ];
  for (const [want, status, change] of cases) {
    const { w, deps } = world();
    change(w, deps);
    const r = await E.resellable(deps, "e1", "s1", SLOT);
    assert.deepEqual([r.ok, "code" in r && r.code, "status" in r && r.status], [false, want, status]);
  }
  const { w, deps } = world();
  w.sale.dispute = { state: "closed" };
  deps.checkedIn = () => new Set([4, 6]);
  w.now = Date.parse("2027-01-20T18:59:59Z");
  assert.ok((await E.resellable(deps, "e1", "s1", SLOT)).ok, "a settled dispute, someone else at the door, one second to go");
});

test("a ticket bought as a resale waits a day; one only given a new code does not", async () => {
  const { w, deps } = world();
  const mv = (over: object) => [{ slot: SLOT, fromSession: "cs_old", toSession: w.sale.sessionId, state: "delivered", createdAt: new Date(NOW - 23 * HOUR).toISOString(), ...over }] as never;
  const at = async (over: object) => { deps.movesOfSale = () => mv(over); return code(await E.resellable(deps, "e1", "s1", SLOT)); };
  assert.equal(await at({}), "BOUGHT_RECENTLY");
  assert.equal(await at({ createdAt: new Date(NOW - 24 * HOUR).toISOString() }), "ok");
  assert.equal(await at({ fromSession: w.sale.sessionId }), "ok");
  assert.equal(await at({ slot: 1 }), "ok");
  assert.equal(await at({ state: "aborted" }), "ok");
});

test("resale closes an hour before the start at the latest, never after the fixed end", () => {
  const at = (hoursBefore: unknown, end: number | null = null) => E.resaleClosesAt({ startDate: "2027-01-20T20:00:00Z", resale: { hoursBefore } as never }, end);
  const start = Date.parse("2027-01-20T20:00:00Z");
  assert.equal(at(1), start - HOUR);
  assert.equal(at(24), start - 24 * HOUR);
  for (const low of [0, -5, 0.5]) assert.equal(at(low), start - HOUR);
  assert.ok(Number.isNaN(at("2")) && Number.isNaN(at(NaN)) && Number.isNaN(at(undefined)));
  assert.equal(at(1, start - 10 * HOUR), start - 11 * HOUR, "a start edited past the onchain end");
});

test("a link: 15 minutes, this ticket only, unforgeable, and the two kinds never stand in for each other", async () => {
  const { w, deps } = world();
  await L.requestListing(deps, await qrOf());
  const link = w.links[0];
  w.now = NOW + T.LIST_TTL_MS + 1;
  assert.equal(code(await L.followLink(deps, link)), "EXPIRED");
  w.now = NOW;
  w.owner = stranger.address.toLowerCase();
  assert.equal(code(await L.followLink(deps, link)), "TICKET_CHANGED");
  w.owner = KEY;
  const [v, , sig] = link.split(".");
  const forged = Buffer.from(JSON.stringify({ act: "withdraw", listingId: "x" })).toString("base64url");
  for (const bad of [`${v}.${forged}.${sig}`, `${link}00`, `${link}.x`, "rs1.a.b", "", null, 7]) assert.equal(code(await L.followLink(deps, bad)), "BAD_LINK");
  assert.equal(open(), null);
});

test("an inbox that cannot be reached or read lists nothing, and is not mailed for ever", async () => {
  const { w, deps } = world();
  const qr = await qrOf();
  assert.equal(code(await L.requestListing({ ...deps, buyerEmail: async () => null }, qr)), "NO_INBOX");
  assert.equal(code(await L.requestListing({ ...deps, isUnreachable: () => true }, qr)), "NO_INBOX");
  await quiet(async () => {
    assert.equal(code(await L.requestListing({ ...deps, buyerEmail: async () => { throw new Error("x"); } }, qr)), "UNREADABLE");
    assert.equal(code(await L.requestListing({ ...deps, send: async () => { throw new Error("x"); } }, qr)), "SEND_FAILED");
  });
  assert.ok((await L.requestListing(deps, qr)).ok);
  assert.ok((await L.requestListing(deps, qr)).ok);
  assert.equal(code(await L.requestListing(deps, qr)), "RATE_LIMITED");
  assert.equal(w.mail.length, 2);
});

test("a listing comes down when it may no longer sell, and stays when that could not be checked", async () => {
  const { w, deps } = world();
  w.account = ALICE;
  const put = async () => { const v = await L.listFromAccount(deps, ALICE, { eventId: "e1", seriesId: "s1", edition: 5 }); assert.ok(v.ok); return open()!.id; };
  let id = await put();
  assert.equal(await L.closeStaleListings(deps), 0);
  assert.equal(await L.closeStaleListings({ ...deps, getEvent: async () => null }), 0);
  assert.ok(open());
  assert.equal(await L.closeStaleListings({ ...deps, checkedIn: () => new Set([5]) }), 1);
  assert.equal(store.getListing(id)!.closedFor, "CHECKED_IN");
  id = await put();
  w.account = BOB;
  assert.equal(await L.closeStaleListings(deps), 1);
  assert.equal(store.getListing(id)!.closedFor, "NOT_YOURS");
  w.account = ALICE;
  id = await put();
  for (const change of [() => { w.owner = BOB; }, () => { w.owner = KEY; w.sale = { ...w.sale, sessionId: "cs_other" }; }]) {
    change();
    assert.equal(code((await E.listingRefusal(deps, store.getListing(id)!))!), "TICKET_CHANGED");
  }
});

test("the store: survives a restart, oldest first, and an unreadable file stops new listings but is left alone", async () => {
  const base = { eventId: "e1", seriesId: "s1", owner: KEY, sessionId: "cs", unitPriceMinor: 1, currency: "gbp", by: { kind: "payer" as const } };
  const b = store.openListing({ ...base, slot: 2 }, NOW + 5)!, a = store.openListing({ ...base, slot: 1 }, NOW)!;
  store.__restartForTests();
  assert.deepEqual(store.openListings().map((l) => l.id), [a.id, b.id]);
  chmodSync(dir(), 0o500);
  await quiet(() => {
    assert.equal(store.closeListing(a.id, "WITHDRAWN"), false);
    assert.equal(store.openListing({ ...base, slot: 3 }, NOW), null);
  });
  chmodSync(dir(), 0o700);
  assert.deepEqual(store.openListings().map((l) => l.id), [a.id, b.id], "what did not reach disk did not happen");
  const bad = join(dir(), `${"0".repeat(8)}-0000-4000-8000-${"0".repeat(12)}.json`);
  writeFileSync(bad, "{");
  store.__restartForTests();
  await quiet(() => assert.equal(store.openListing({ ...base, slot: 3 }, NOW), null));
  assert.deepEqual([store.resaleListingsHealth().ok, store.resaleListingsHealth().unreadable], [false, 1]);
  assert.ok(store.closeListing(a.id, "WITHDRAWN"), "one can still be taken down");
  assert.equal(readFileSync(bad, "utf-8"), "{");
  writeFileSync(bad, JSON.stringify({ ...b, id: bad.slice(-41, -5), state: "closed" }));
  store.__restartForTests();
  assert.ok(store.listingsReadable());
  for (const f of readdirSync(dir())) assert.doesNotMatch(readFileSync(join(dir(), f), "utf-8"), /@/, "no email address on disk");
});

test("switched off, no route does anything; signed-in ones need a session", async () => {
  const { w, deps } = world();
  const post = (on: boolean, path: string, body: unknown) =>
    resaleRoutes(deps, on).request(path, { method: "POST", headers: { "content-type": "application/json", "cf-connecting-ip": "1.1.1.1" }, body: JSON.stringify(body) });
  const qr = await qrOf();
  for (const p of ["/ticket", "/request", "/follow", "/list", "/withdraw"]) assert.equal((await post(false, p, { ticket: qr })).status, 404);
  assert.equal((await resaleRoutes(deps).request("/mine")).status, 404, "off by default");
  assert.equal(w.mail.length, 0);
  assert.equal((await post(true, "/ticket", { ticket: qr })).status, 200);
  assert.equal((await post(true, "/ticket", null)).status, 400);
  for (const p of ["/list", "/withdraw"]) assert.equal((await post(true, p, { eventId: "e1", seriesId: "s1", edition: 5 })).status, 401);
  assert.equal((await resaleRoutes(deps, true).request("/mine")).status, 401);
});
