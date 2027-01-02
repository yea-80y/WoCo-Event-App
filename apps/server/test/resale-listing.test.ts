/**
 * Putting a ticket up for resale (lib/resale/, routes/resale.ts), with the real listing
 * store, tokens and ticket signatures.
 *
 * MUTATION: let a link list twice (also while its ticket is coming down) or outlive a correction of the inbox, tell a stranger more than "not yours", take an
 * unreadable record for a no, take down or resell a ticket somebody is buying, or let the payer list a ticket saved to an account, let the ticket's code alone
 * list it, put the confirmation link in a reply, drop a check in eligible.ts, or close a
 * listing on a 503, and a case below goes red.
 */
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { Wallet, verifyMessage, type TypedDataField } from "ethers";
import { buildTicketCanonicalMessage, FEATURES, SESSION_DOMAIN, SESSION_EXPIRY_MS, SESSION_PURPOSE, SESSION_TYPES, type EventFeed } from "@woco/shared";

process.chdir(mkdtempSync(join(tmpdir(), "woco-resale-")));
process.env.EMAIL_HASH_SECRET = "s".repeat(64);
process.env.PAYMENT_QUOTE_SECRET ??= "p".repeat(64);
const HOST = "localhost:5173";
process.env.ALLOWED_HOSTS = HOST;
// The signed-in test signs with plain wallets.
(FEATURES as Record<string, boolean>).walletLoginAllowed = true;
const store = await import("../src/lib/resale/store.js");
const rows = await import("../src/lib/resale/resales.js");
const C = await import("../src/lib/resale/card-limit.js");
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
    event: { eventId: "e1", title: "Gig", startDate: "2027-01-20T20:00:00Z", endDate: "2027-01-21T02:00:00Z", resale: { stopsMinutesAfterStart: -60 }, series: [{ seriesId: "s1", name: "General", payment: { price: "25.00", currency: "GBP" } }] } as unknown as EventFeed,
    account: undefined as string | undefined,
    mail: [] as Array<{ to: string; subject: string; html: string; text: string }>,
    links: [] as string[],
    stopped: false as boolean | null, card: `card-${run}`, cardReads: 0, cardDown: false, whileCard: null as null | (() => void),
  };
  const deps: Deps = {
    salesReadable: () => true,
    saleHolding: (e, s, slot) => (e === "e1" && s === "s1" && slot === SLOT ? (w.sale as never) : undefined),
    issuedOwner: () => w.owner,
    isSaleVoid: (s) => !!(s as unknown as { voided?: boolean }).voided,
    isOrderErased: () => false,
    cancellationGate: () => "open",
    contentVerdict: () => "open",
    resaleStopped: () => w.stopped,
    getEvent: async () => w.event,
    contractFor: () => ({ chainId: 1, address: "0x1", version: "ledger2" }) as never,
    eventEndMs: async () => Date.parse("2027-01-21T02:00:00Z"),
    isLetIn: () => false,
    bindingOf: () => (w.account ? ({ parentAddress: w.account }) as never : undefined),
    ticketMoving: () => false,
    fateOfListing: () => ({ kind: "free" }),
    resalesReadable: () => true,
    cardLimit: null,
    movesOfSale: () => [],
    now: () => w.now,
    ticketSigner: (t) => { try { return verifyMessage(buildTicketCanonicalMessage(t), t.sig).toLowerCase(); } catch { return null; } },
    buyerEmail: async () => "payer@example.com",
    isUnreachable: () => false,
    maskEmail: (e) => `${e[0]}***`,
    send: async (to, m) => void w.mail.push({ to, ...m }),
    linkFor: (t) => { w.links.push(t); return `https://app/#/resale/${t}`; },
    listingsReadable: store.listingsReadable, listingFor: store.listingFor, getListing: store.getListing,
    openListings: store.openListings, newestListing: store.newestListing, pruneListings: store.pruneListings, openListing: store.openListing, closeListing: store.closeListing,
    setWinding: store.setWinding, settleWinding: async () => {}, holdsOnReturns: () => ({ seats: 0, until: 0 }), sellerCard: async () => { w.cardReads++; if (w.cardDown) throw new Error("stripe"); w.whileCard?.(); return w.card; }, liveListings: store.liveListings, soldForCard: rows.soldForCard, dropCardTags: rows.dropCardTags,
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

beforeEach(() => { for (const l of store.openListings()) store.closeListing(l.id, "TEST"); store.pruneListings(Infinity); });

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
  assert.equal(code(await L.withdrawFromAccount(deps, BOB, at)), "NOT_YOURS");
  assert.ok(open());
  assert.ok((await L.withdrawFromAccount(deps, ALICE, at)).ok);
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
    ["UNREADABLE", 503, (_w, d) => { d.contractFor = () => undefined; }],
    ["UNREADABLE", 503, (_w, d) => { d.eventEndMs = boom; }],
    ["RESALE_CLOSED", 409, (w) => { w.now = Date.parse("2027-01-20T19:00:00Z"); }],
    ["RESALE_CLOSED", 409, (w) => { w.event.startDate = "soon"; }],
    ["NO_TICKET", 404, (_w, d) => { d.saleHolding = () => undefined; }],
    ["SALE_VOID", 409, (w) => { w.sale.voided = true; }],
    ["SALE_VOID", 409, (w) => { (w.sale as { takenBack?: number[] }).takenBack = [SLOT]; }],
    ["DISPUTED", 409, (w) => { w.sale.dispute = { state: "open" }; }],
    ["PART_REFUNDED", 409, (w) => { w.sale.partialRefund = { amount: 1, seenAt: "t" }; }],
    ["ORDER_ERASED", 409, (_w, d) => { d.isOrderErased = () => true; }],
    ["NOT_RESELLABLE", 409, (w) => { w.sale.receipts = { 4: {} }; }],
    ["NOT_RESELLABLE", 409, (w) => { delete w.sale.unitPriceMinor; }],
    ["PRICE_CHANGED", 409, (w) => { w.event.series[0].payment!.price = "30.00"; }],
    ["PRICE_CHANGED", 409, (w) => { w.event.series[0].payment!.currency = "EUR" as never; }],
    ["TOO_NEW", 503, (_w, d) => { d.ticketMoving = () => true; }],
    ["TOO_NEW", 503, (w) => { w.sale.recordedAt = new Date(NOW - 60_000).toISOString(); }],
    ["UNREADABLE", 503, (_w, d) => { d.isLetIn = () => { throw new Error("x"); }; }],
    ["CHECKED_IN", 409, (_w, d) => { d.isLetIn = (_e, _s, n) => [5].includes(n); }],
  ];
  for (const [want, status, change] of cases) {
    const { w, deps } = world();
    change(w, deps);
    const r = await E.resellable(deps, "e1", "s1", SLOT);
    assert.deepEqual([r.ok, "code" in r && r.code, "status" in r && r.status], [false, want, status]);
  }
  const { w, deps } = world();
  w.sale.dispute = { state: "closed" };
  deps.isLetIn = (_e, _s, n) => [4, 6].includes(n);
  w.now = Date.parse("2027-01-20T18:59:59Z");
  assert.ok((await E.resellable(deps, "e1", "s1", SLOT)).ok, "a settled dispute, someone else at the door, one second to go");
});

test("a ticket bought as a resale a minute ago can go straight back up", async () => {
  const { w, deps } = world();
  deps.movesOfSale = () => [{ slot: SLOT, fromSession: "cs_old", toSession: w.sale.sessionId, state: "delivered", createdAt: new Date(NOW - 60_000).toISOString() }] as never;
  assert.equal(code(await E.resellable(deps, "e1", "s1", SLOT)), "ok");
});

test("somebody in on a code this order had before the last one: not for sale", async () => {
  const { w, deps } = world();
  const mv = (over: object) => [{ slot: SLOT, fromSession: w.sale.sessionId, toSession: w.sale.sessionId, fromOwner: "0xold", state: "delivered", createdAt: new Date(NOW).toISOString(), ...over }] as never;
  deps.isLetIn = (_e, _s, _n, owner) => owner === "0xold";
  const at = async (over: object) => { deps.movesOfSale = () => mv(over); return code(await E.resellable(deps, "e1", "s1", SLOT)); };
  assert.equal(await at({}), "CHECKED_IN");
  assert.equal(await at({ slot: 1 }), "ok");
  assert.equal(await at({ state: "aborted" }), "ok");
  assert.equal(await at({ fromSession: "cs_old", createdAt: new Date(NOW - 25 * HOUR).toISOString() }), "ok", "another order's holder, before");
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
  assert.equal(await L.closeStaleListings({ ...deps, isLetIn: (_e, _s, n) => [5].includes(n) }), 1);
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

test("an order has the ticket, and the listing does not say so yet: it is neither taken down, swept nor put up again", async () => {
  const { w, deps } = world();
  w.account = ALICE;
  const at = { eventId: "e1", seriesId: "s1", edition: SLOT + 1 };
  assert.equal((await L.listFromAccount(deps, ALICE, at)).ok, true);
  const id = open()!.id;
  for (const [fate, answer] of [[{ kind: "buying", buyer: "cs_b" }, "BEING_BOUGHT"], [{ kind: "gone", why: "SOLD" }, "SOLD"], [null, "UNREADABLE"]] as const) {
    const d = { ...deps, fateOfListing: () => fate };
    assert.equal(code(await L.withdrawFromAccount(d, ALICE, at)), answer);
    assert.equal(code(await L.listFromAccount(d, ALICE, at)), answer);
    assert.equal(await L.closeStaleListings({ ...d, isLetIn: (_e, _s, n) => [SLOT + 1].includes(n) }), 0);
    assert.equal(store.getListing(id)!.state, "open");
  }
  assert.equal((await L.withdrawFromAccount(deps, ALICE, at)).ok, true);
});

test("a ticket for sale comes with its closing time, and whether the onchain end was read", async () => {
  const { w, deps } = world();
  w.account = ALICE;
  await L.listFromAccount(deps, ALICE, { eventId: "e1", seriesId: "s1", edition: SLOT + 1 });
  const l = open()!;
  const t = await E.sellable(deps, l);
  assert.deepEqual(t.ok && [new Date(t.closesAtMs).toISOString(), t.endKnown, t.owner], ["2027-01-20T19:00:00.000Z", true, KEY]);
  const sooner = await E.sellable({ ...deps, eventEndMs: async () => Date.parse("2027-01-20T19:30:00Z") }, l);
  assert.equal(sooner.ok && new Date(sooner.closesAtMs).toISOString(), "2027-01-20T18:30:00.000Z", "the fixed onchain end wins where it is sooner");
  const unread = await E.sellable({ ...deps, eventEndMs: async () => null }, l);
  assert.equal(unread.ok && unread.endKnown, false);
  w.account = BOB;
  assert.equal(code(await E.sellable(deps, l)), "NOT_YOURS");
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
  const badId = `${"0".repeat(8)}-0000-4000-8000-${"0".repeat(12)}`, bad = join(dir(), `e1.${badId}.json`);
  writeFileSync(bad, "{");
  store.__restartForTests();
  await quiet(() => assert.equal(store.openListing({ ...base, slot: 3 }, NOW), null));
  const elsewhere = store.openListing({ ...base, eventId: "e2", slot: 3 }, NOW)!;
  assert.ok(elsewhere, "another event's tickets still go up");
  assert.ok(store.closeListing(elsewhere.id, "WITHDRAWN"));
  assert.deepEqual([store.resaleListingsHealth().ok, store.resaleListingsHealth().unreadable], [false, 1]);
  assert.ok(store.closeListing(a.id, "WITHDRAWN"), "one can still be taken down");
  assert.equal(readFileSync(bad, "utf-8"), "{");
  writeFileSync(bad, JSON.stringify({ ...b, id: badId, state: "closed" }));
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

const AT = { eventId: "e1", seriesId: "s1", edition: 5 };

test("a link lists once: after a withdrawal only a new email puts the ticket back", async () => {
  const { w, deps } = world();
  await L.requestListing(deps, await qrOf());
  w.now += 60_000;
  const up = await L.followLink(deps, w.links[0]);
  assert.ok(up.ok && up.data.withdraw);
  await L.followLink(deps, up.data.withdraw);
  w.now += 60_000;
  assert.equal(code(await L.followLink(deps, w.links[0])), "LINK_USED");
  assert.equal(open(), null);
  await L.requestListing(deps, await qrOf());
  assert.ok((await L.followLink(deps, w.links.at(-1))).ok);
});

test("a link lists once while a withdrawn ticket is still coming down for a buyer: the used one never puts it back, a new email does", async () => {
  const { w, deps } = world();
  let seats = 1;
  deps.holdsOnReturns = () => ({ seats, until: w.now + 60 * 60_000 });
  const qr = await qrOf();
  await L.requestListing(deps, qr);
  assert.equal(code(await L.followLink(deps, w.links[0])), "ok");
  const withdraw = async () => {
    w.now += 60_000;
    assert.equal(code(await L.withdrawFromAccount({ ...deps, bindingOf: () => ({ parentAddress: ALICE }) as never }, ALICE, AT)), "ok");
  };
  await withdraw();
  assert.equal(open()!.winding?.why, "WITHDRAWN");
  w.now += 60_000;
  assert.equal(code(await L.followLink(deps, w.links[0])), "LINK_USED");
  assert.equal(open()!.winding?.why, "WITHDRAWN", "still coming down");

  assert.equal(code(await L.requestListing(deps, qr)), "ok", "a new email may be asked for");
  const again = w.links.at(-1)!, id = open()!.id;
  w.now += 60_000;
  assert.equal(code(await L.followLink(deps, again)), "ok");
  assert.ok(open()!.id === id && !open()!.winding, "the same listing, up again");
  assert.equal(code(await L.followLink(deps, again)), "ok", "pressed twice, still up");
  assert.equal(code(await L.requestListing(deps, qr)), "ALREADY_LISTED");

  await withdraw();
  assert.equal(code(await L.followLink(deps, again)), "LINK_USED", "nor does the second link work twice");
  store.closeListing(id, "WITHDRAWN", w.now);
  assert.equal(code(await L.followLink(deps, again)), "LINK_USED", "nor once it has come down");
});

test("a new email asked for while a ticket is coming down still works if it comes down first", async () => {
  const { w, deps } = world();
  deps.holdsOnReturns = () => ({ seats: 1, until: w.now + 60 * 60_000 });
  const qr = await qrOf();
  await L.requestListing(deps, qr);
  const up = await L.followLink(deps, w.links[0]);
  assert.ok(up.ok);
  w.now += 60_000;
  await L.followLink(deps, up.data.withdraw);
  w.now += 60_000;
  assert.equal(code(await L.requestListing(deps, qr)), "ok");
  w.now += 60_000;
  store.closeListing(open()!.id, "WITHDRAWN", w.now);
  assert.equal(code(await L.followLink(deps, w.links.at(-1))), "ok");
});

test("a link sent before the inbox was corrected lists nothing", async () => {
  const { w, deps } = world();
  await L.requestListing(deps, await qrOf());
  w.sale.contact = { toHash: "h", at: "t" };
  assert.equal(code(await L.followLink(deps, w.links[0])), "INBOX_CHANGED");
  await L.requestListing(deps, await qrOf());
  assert.ok((await L.followLink(deps, w.links[1])).ok);
});

test("a corrected address that is missing is an inbox we cannot reach, not a blip", async () => {
  const { deps } = world();
  const { CorrectedAddressMissing } = await import("../src/lib/ticket-hold/contact.js");
  await quiet(async () => assert.equal(code(await L.requestListing({ ...deps, buyerEmail: async () => { throw new CorrectedAddressMissing(); } }, await qrOf())), "NO_INBOX"));
});

test("a stranger learns nothing; whoever holds the code learns nothing of the payer's money", async () => {
  const { w, deps } = world();
  w.account = ALICE;
  deps.isLetIn = (_e, _s, n) => [5].includes(n);
  assert.equal(code(await L.listFromAccount(deps, BOB, AT)), "NOT_YOURS");
  assert.equal(code(await L.listFromAccount(deps, ALICE, AT)), "CHECKED_IN");
  assert.equal(code(await L.listFromAccount({ ...deps, salesReadable: () => false }, BOB, AT)), "UNREADABLE");
  assert.equal(code(await L.withdrawFromAccount({ ...deps, salesReadable: () => false }, ALICE, AT)), "UNREADABLE");
  for (const change of [(x: typeof w) => { x.sale.dispute = { state: "open" }; }, (x: typeof w) => { x.sale.partialRefund = { amount: 1 }; }]) {
    const o = world();
    change(o.w);
    const st = await L.ticketStatus(o.deps, await qrOf());
    assert.equal(st.ok && st.data.refusal?.code, "NOT_RESELLABLE");
    assert.equal(code(await L.requestListing(o.deps, await qrOf())), "NOT_RESELLABLE");
    o.w.account = ALICE;
    assert.equal((await L.accountTickets(o.deps, [AT]))[0].refusal?.code, "NOT_RESELLABLE", "an account it was passed to neither");
    assert.equal(code(await L.listFromAccount(o.deps, ALICE, AT)), "NOT_RESELLABLE");
  }
});

test("a listing by somebody who no longer decides makes way for one that can sell", async () => {
  const { w, deps } = world();
  await L.requestListing(deps, await qrOf());
  await L.followLink(deps, w.links[0]);
  const old = open()!.id;
  w.account = ALICE;
  assert.ok((await L.listFromAccount(deps, ALICE, AT)).ok);
  assert.notEqual(open()!.id, old);
  assert.equal(store.getListing(old)!.closedFor, "REPLACED");
  assert.equal(await L.closeStaleListings(deps), 0, "and it stays up");
  const again = open()!.id;
  await L.listFromAccount(deps, ALICE, AT);
  assert.equal(open()!.id, again);
});

test("each ticket of an order has its own emails; the order has a ceiling", async () => {
  const { w, deps } = world();
  deps.saleHolding = () => w.sale as never;
  for (let e = 1; e <= 10; e++) assert.ok((await L.requestListing(deps, await qrOf(key, e))).ok, `ticket ${e}`);
  let sent = 10;
  for (let e = 1; e <= 10; e++) if ((await L.requestListing(deps, await qrOf(key, e))).ok) sent++;
  assert.equal(sent, 20);
  assert.equal(code(await L.requestListing(deps, await qrOf(key, 1))), "RATE_LIMITED");
});

test("a ticket being bought: not taken down, not listed again, not swept, and read back after a restart", async () => {
  const { w, deps } = world();
  w.account = ALICE;
  await L.listFromAccount(deps, ALICE, AT);
  const l = open()!;
  const file = join(dir(), `e1.${l.id}.json`);
  writeFileSync(file, JSON.stringify({ ...l, state: "matched", matchedBy: { sessionId: "cs_buyer", at: "t" } }));
  store.__restartForTests();
  assert.ok(store.listingsReadable());
  assert.deepEqual(store.openListings(), [], "never matched twice");
  assert.equal(code(await L.withdrawFromAccount(deps, ALICE, AT)), "BEING_BOUGHT");
  assert.equal(code(await L.followLink(deps, T.mintResaleToken({ act: "withdraw", listingId: l.id }))), "BEING_BOUGHT");
  assert.equal(code(await L.listFromAccount(deps, ALICE, AT)), "BEING_BOUGHT");
  assert.equal(await L.closeStaleListings({ ...deps, isLetIn: (_e, _s, n) => [5].includes(n) }), 0);
  writeFileSync(file, JSON.stringify({ ...l, state: "matched" }));
  store.__restartForTests();
  await quiet(() => assert.equal(store.listingsReadable(), false, "matched by nobody is not a listing"));
  writeFileSync(file, JSON.stringify({ ...l, state: "closed", updatedAt: undefined }));
  store.__restartForTests();
  await quiet(() => assert.equal(store.listingsReadable(), false, "no date: never taken for an old one and deleted"));
  writeFileSync(file, JSON.stringify({ ...l, state: "closed" }));
  store.__restartForTests();
});

test("taken by an order while the sweep was looking: left to that order", async () => {
  const { w, deps } = world();
  w.account = ALICE;
  await L.listFromAccount(deps, ALICE, AT);
  const l = open()!;
  assert.equal(await L.closeStaleListings({ ...deps, isLetIn: (_e, _s, n) => [5].includes(n), getListing: () => ({ ...l, state: "matched" }) }), 0);
  assert.ok(open());
});

test("with a listing file unreadable, a ticket is never said to be down when it may be up", async () => {
  const { w, deps } = world();
  w.account = ALICE;
  const blind = { ...deps, listingsReadable: () => false };
  assert.equal(code(await L.withdrawFromAccount(blind, ALICE, AT)), "UNREADABLE");
  assert.equal(code(await L.followLink(blind, T.mintResaleToken({ act: "withdraw", listingId: "gone" }))), "UNREADABLE");
  assert.ok((await L.withdrawFromAccount(deps, ALICE, AT)).ok);
  // Nor is one put up, or the one there is replaced.
  assert.equal(code(await L.listFromAccount(blind, ALICE, AT)), "UNREADABLE");
  assert.equal(open(), null);
});

test("resale has stopped for good, or nobody can say: nothing goes up, and what is up is over", async () => {
  const { w, deps } = world();
  w.account = ALICE;
  for (const [stopped, want] of [[true, "RESALE_CLOSED"], [null, "UNREADABLE"]] as const) {
    w.stopped = stopped;
    assert.equal(code(await L.listFromAccount(deps, ALICE, AT)), want);
    assert.equal(code(await E.resellable(deps, "e1", "s1", SLOT, true)), "ok", "a buyer who held it in time still gets it");
    // A door list goes out between the look and the record.
    let asked = 0;
    const late = { ...deps, resaleStopped: () => (asked++ === 0 ? false : stopped) };
    assert.deepEqual([code(await L.listFromAccount(late, ALICE, AT)), asked, open()], [want, 2, null]);
  }
  w.stopped = false;
  assert.ok((await L.listFromAccount(deps, ALICE, AT)).ok);
  const l = open()!;
  w.stopped = true;
  await L.closeStaleListings(deps);
  await L.closeStaleListings(deps);
  assert.equal(store.getListing(l.id)!.winding?.why, "RESALE_CLOSED");
  // Its seller wants it back up.
  let asked = 0;
  assert.equal(code(await L.listFromAccount({ ...deps, resaleStopped: () => asked++ > 0 }, ALICE, AT)), "RESALE_CLOSED");
  assert.ok(store.getListing(l.id)!.winding);
});

test("the sweep reads each event once, ends listings nobody can check for ever, and forgets old closed ones", async () => {
  const { w, deps } = world();
  const base = { eventId: "e1", seriesId: "s1", owner: KEY, sessionId: "cs", unitPriceMinor: 1, currency: "gbp", by: { kind: "payer" as const } };
  const a = store.openListing({ ...base, slot: 1 }, NOW)!;
  store.openListing({ ...base, slot: 2 }, NOW);
  let reads = 0;
  const blind = { ...deps, getEvent: async () => { reads++; return null; } };
  assert.equal(await L.closeStaleListings(blind), 0);
  assert.equal(reads, 1);
  w.now = NOW + L.MAX_LISTED_MS + 1;
  assert.equal(await L.closeStaleListings(blind), 2);
  w.now += store.KEEP_CLOSED_MS - 1;
  await L.closeStaleListings(blind);
  assert.ok(store.getListing(a.id));
  w.now += 1;
  await L.closeStaleListings(blind);
  assert.equal(store.getListing(a.id), null);
  assert.equal(existsSync(join(dir(), `e1.${a.id}.json`)), false);
});

test("signed in: the account in the signed request decides, never one in the body", async () => {
  const { w, deps } = world();
  const alice = Wallet.createRandom(), bob = Wallet.createRandom();
  w.account = alice.address.toLowerCase();
  const asked: string[] = [];
  const app = resaleRoutes(deps, true, (a) => { asked.push(a); return a.toLowerCase() === w.account ? [AT] : []; });
  const as = async (who: { address: string; signTypedData: Wallet["signTypedData"] }, method: string, path: string, body: string) => {
    const session = Wallet.createRandom(), nonce = randomUUID(), reqNonce = randomUUID(), timestamp = String(Date.now());
    const message = {
      host: HOST, parent: who.address, session: session.address, purpose: SESSION_PURPOSE, nonce,
      issuedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + SESSION_EXPIRY_MS).toISOString(),
      sessionProof: await session.signMessage(`${HOST}:${nonce}`), clientCodeHash: "0x" + "00".repeat(32),
      statement: `Authorize ${session.address} as session key for ${HOST}`,
    };
    const parentSig = await who.signTypedData(SESSION_DOMAIN, SESSION_TYPES as unknown as Record<string, TypedDataField[]>, message);
    const res = await app.request(path, {
      method,
      headers: {
        "content-type": "application/json", "cf-connecting-ip": "1.1.1.2",
        "X-Session-Address": session.address, "X-Session-Delegation": Buffer.from(JSON.stringify({ message, parentSig })).toString("base64"),
        "X-Session-Sig": await session.signMessage(["woco-session-v1", method, path, timestamp, reqNonce, createHash("sha256").update(body).digest("hex")].join("\n")),
        "X-Session-Nonce": reqNonce, "X-Session-Timestamp": timestamp,
      },
      ...(method === "GET" ? {} : { body }),
    });
    return { status: res.status, body: (await res.json()) as { ok: boolean; code?: string; data?: unknown } };
  };
  const mine = JSON.stringify({ ...AT, account: alice.address, parentAddress: alice.address });
  const no = await as(bob, "POST", "/list", mine);
  assert.deepEqual([no.status, no.body.code], [403, "NOT_YOURS"]);
  assert.equal(open(), null);
  assert.equal((await as(alice, "POST", "/list", mine)).status, 200);
  assert.deepEqual(open()!.by, { kind: "account", account: alice.address.toLowerCase() });
  const list = await as(alice, "GET", "/mine", "");
  assert.deepEqual([list.status, (list.body.data as Array<{ listed: boolean }>).map((t) => t.listed)], [200, [true]]);
  assert.deepEqual((await as(bob, "GET", "/mine", "")).body.data, []);
  deps.salesReadable = () => false;
  assert.equal((await as(alice, "GET", "/mine", "")).status, 503);
  deps.salesReadable = () => true;
  assert.equal((await as(bob, "POST", "/withdraw", mine)).status, 403);
  assert.ok(open());
  assert.equal((await as(alice, "POST", "/withdraw", mine)).status, 200);
  assert.equal(open(), null);
  assert.equal((await as(alice, "POST", "/list", JSON.stringify({ ...AT, edition: "5" }))).status, 400);
});

/** The limit switched on, as a law might have it. */
const limited = () => { const r = world(); r.deps.cardLimit = 10; return r; };
/** Another ticket the same card has up. */
const upBy = (sellerCard: string, slot: number) => store.openListing({ eventId: "e9", seriesId: "s1", slot, owner: KEY, sessionId: "cs_o", unitPriceMinor: 2500, currency: "gbp", by: { kind: "payer" }, sellerCard }, NOW)!;
/** And one it has sold. */
function sold(sellerCard: string, slot: number, at = NOW) {
  const p = (x: string) => ({ sessionId: `cs_${x}${slot}`, paymentIntentId: `pi_${x}${slot}`, account: "acct_1" });
  return rows.claimResale({ listingId: randomUUID(), eventId: "e9", seriesId: "s2", slot, seller: p("s"), buyer: p("b"), currency: "gbp", refundMinor: 2500, unwindMinor: 2600, sellerCard }, at)!;
}

test("no limit: an eleventh goes up like the first, no card is read and no tag is kept", async () => {
  assert.equal(C.CARD_LIMIT, null);
  const { w, deps } = world();
  await L.requestListing(deps, await qrOf());
  for (let i = 0; i < 10; i++) upBy(w.card, i);
  for (let i = 0; i < 10; i++) sold(w.card, 50_000 + i);
  assert.equal(code(await L.followLink(deps, w.links[0])), "ok");
  assert.deepEqual([w.cardReads, "sellerCard" in open()!], [0, false]);
});

test("who bought whose ticket cannot be read: nothing goes up, limit or not", async () => {
  for (const { w, deps } of [world(), limited()]) {
    await L.requestListing(deps, await qrOf());
    deps.resalesReadable = (e) => e !== "e1";
    assert.deepEqual([code(await L.followLink(deps, w.links[0])), open()], ["UNREADABLE", null]);
  }
});

test("the limit on: ten tickets of one card up or sold, and the next is refused, and told why", async () => {
  const { w, deps } = limited();
  await L.requestListing(deps, await qrOf());
  for (let i = 0; i < 5; i++) upBy(w.card, i);
  for (let i = 0; i < 5; i++) sold(w.card, run * 100 + i);
  const r = await L.followLink(deps, w.links[0]);
  assert.deepEqual([code(r), open()], ["CARD_LIMIT", null]);
  assert.match((r as { error: string }).error, /10 tickets .* one event/);
  store.closeListing(store.listingFor("e9", "s1", 0)!.id, "WITHDRAWN", NOW);
  assert.equal(code(await L.followLink(deps, w.links[0])), "ok", "one down, one up");
  assert.equal(open()!.sellerCard, w.card);
});

test("another card's tickets do not count, nor a sale that never paid the seller", async () => {
  const { w, deps } = limited();
  await L.requestListing(deps, await qrOf());
  for (let i = 0; i < 9; i++) upBy(w.card, i);
  for (let i = 9; i < 20; i++) upBy("somebody-else", i);
  rows.dropResale(sold(w.card, run * 100).id);
  assert.equal(code(await L.followLink(deps, w.links[0])), "ok");
});

test("the holder of a ticket somebody else paid for is not told about that card", async () => {
  const { w, deps } = limited();
  w.account = ALICE;
  for (let i = 0; i < 10; i++) upBy(w.card, i);
  const r = await L.listFromAccount(deps, ALICE, { eventId: "e1", seriesId: "s1", edition: SLOT + 1 });
  assert.deepEqual([code(r), (r as { error: string }).error], ["NOT_RESELLABLE", "This ticket can't be resold."], "as for anything else that is the payer's business");
});

test("Stripe down, or the ticket changed while it was asked: nothing goes up", async () => {
  const { w, deps } = limited();
  await L.requestListing(deps, await qrOf());
  w.cardDown = true;
  assert.equal(code(await quiet(() => L.followLink(deps, w.links[0]))), "UNREADABLE");
  w.cardDown = false;
  w.whileCard = () => { w.sale.voided = true; };
  assert.equal(code(await L.followLink(deps, w.links[0])), "SALE_VOID");
  assert.equal(open(), null);
});

test("sales that cannot be read: nothing goes up on this card's word", async () => {
  const { w, deps } = limited();
  await L.requestListing(deps, await qrOf());
  deps.soldForCard = () => null;
  assert.equal(code(await L.followLink(deps, w.links[0])), "UNREADABLE");
});

test("the tag goes when it stops counting: from a listing as it closes, from a sale once its event is long over", () => {
  const l = upBy("t1", 50);
  store.matchListing(l.id, "cs_x", NOW);
  store.endMatch(l.id, null, NOW);
  assert.equal(store.getListing(l.id)!.sellerCard, "t1", "back up: still counts");
  store.closeListing(l.id, "WITHDRAWN", NOW);
  assert.equal("sellerCard" in store.getListing(l.id)!, false);
  assert.equal(readFileSync(join(dir(), `e9.${l.id}.json`), "utf-8").includes("t1"), false);

  const r = sold("t2", 9_001), DAYS = 24 * HOUR;
  assert.equal(rows.soldForCard("t2", "e9", NOW + 900 * DAYS)!.length, 1, "being bought: counts however long it takes");
  rows.dropCardTags(NOW + 900 * DAYS);
  assert.equal(rows.soldForCard("t2", "e9", NOW)!.length, 1);
  rows.dropResale(r.id);
  assert.equal(rows.soldForCard("t2", "e9", NOW)!.length, 0);
  assert.equal(rows.dropCardTags(NOW), 1);
  assert.equal(rows.getResale(r.id)!.sellerCard, undefined);
});

test("a tag says nothing about the card, and is another one at another event", () => {
  const a = C.cardTag("e1", { fingerprint: "Xt5EWLLDS7FJjR1c" });
  assert.match(a, /^[0-9a-f]{64}$/);
  assert.equal(a, C.cardTag("e1", { fingerprint: "Xt5EWLLDS7FJjR1c" }));
  assert.notEqual(a, C.cardTag("e2", { fingerprint: "Xt5EWLLDS7FJjR1c" }));
  assert.notEqual(C.cardTag("e1", { paymentIntentId: "pi_1" }), C.cardTag("e1", { paymentIntentId: "pi_2" }));
});

test("a ticket being bought is one ticket, though the listing and the sale both name the card", () => {
  assert.equal(C.cardUse("t", [{ id: "a", sellerCard: "t" }, { id: "b", sellerCard: "u" }], [{ listingId: "a" }, { listingId: "c" }]), 2);
  assert.equal(C.cardUse("t", [{ id: "a", sellerCard: "t" }], [], "a"), 0, "the one being replaced");
});

test("a sale the seller was paid for counts for the window, and keeps its tag no longer", () => {
  const r = sold("t3", 9_002), DAYS = 24 * HOUR;
  rows.updateResale(r.id, { state: "moving", moveId: "m1" }, NOW);
  rows.updateResale(r.id, { state: "owed" }, NOW);
  rows.updateResale(r.id, { state: "paid", refund: { id: "re_1", to: "seller", amount: 2500, status: "succeeded", at: new Date(NOW).toISOString() } }, NOW);
  assert.equal(rows.soldForCard("t3", "e9", NOW + 399 * DAYS)!.length, 1);
  assert.equal(rows.dropCardTags(NOW + 399 * DAYS), 0);
  assert.equal(rows.soldForCard("t3", "e9", NOW + 401 * DAYS)!.length, 0);
  assert.equal(rows.dropCardTags(NOW + 401 * DAYS), 1);
  assert.equal(rows.getResale(r.id)!.sellerCard, undefined);
});
