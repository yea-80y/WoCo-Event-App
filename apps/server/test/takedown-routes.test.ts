/**
 * Something WoCo has taken down, asked for at every public door: refused before any read, with the
 * same words, and let through again once it is put back. Outbound HTTP is a tripwire.
 */

import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import http from "node:http";
import https from "node:https";
import { Hono } from "hono";
import { Wallet } from "ethers";
import { newOwnedSiteId } from "@woco/shared";
import { enableFeature } from "./helpers/features.js";
import { signedRequest } from "./helpers/signed-request.js";

enableFeature("walletLoginAllowed");
const dir = mkdtempSync(join(tmpdir(), "woco-takedown-routes-"));
process.chdir(dir);
mkdirSync(join(dir, ".data"), { recursive: true });
const HOST = "test.woco.local";
process.env.ALLOWED_HOSTS = HOST;
process.env.PUBLIC_API_BASE = "https://api.test.example";
process.env.BEE_URL = "http://127.0.0.1:1";
process.env.EMAIL_HASH_SECRET ??= "0".repeat(64);
process.env.FEED_PRIVATE_KEY ??= "11".repeat(32);
process.env.OPS_TOKEN = "ops-token-for-this-suite";
delete process.env.PROXY_URL;
delete process.env.STRIPE_SECRET_KEY;

const outbound: string[] = [];
const refuse = (what: unknown) => {
  outbound.push(String(what));
  throw new Error("no network in this suite");
};
globalThis.fetch = refuse as unknown as typeof fetch;
(http as unknown as Record<string, unknown>)["request"] = refuse;
(https as unknown as Record<string, unknown>)["request"] = refuse;

const EV = "3f2b1c9e-1111-4222-8333-444455556666";
const OPEN = "9a9a9a9a-1111-4222-8333-444455556666";
const ORG = Wallet.createRandom() as unknown as Wallet;
const me = ORG.address.toLowerCase();
const PIC = "ab".repeat(32);

const { recordEventFeedSigner } = await import("../src/lib/event/feed-signer-record.js");
recordEventFeedSigner(EV, "0x" + "22".repeat(20), me);
const { setStripeAccount } = await import("../src/lib/stripe/accounts.js");
setStripeAccount(me, "acct_1", true);

const store = await import("../src/lib/takedown/store.js");
const targets = await import("../src/lib/sub-ens/name-targets.js");
const SITE = newOwnedSiteId(me);

const app = new Hono();
for (const [path, mod, name] of [
  ["/api/events", "events", "events"], ["/api/events", "claims", "claims"], ["/api/events", "reservations", "reservations"],
  ["/api/stripe", "stripe", "stripeRoutes"], ["/api/privacy-notice", "privacy-notice", "privacyNotice"], ["/api/site", "site", "siteRoute"],
  ["/api/sites", "sites", "sitesRouter"], ["/api/broadcasts", "broadcast-jobs", "broadcastJobs"], ["/api/sub-ens", "sub-ens", "subEnsRoutes"],
  ["/api/verdict", "verdict", "verdictRoute"], ["/api/ops", "ops", "ops"],
] as const) {
  const m = (await import(`../src/routes/${mod}.js`)) as Record<string, Hono>;
  app.route(path, m[name]);
}
const ops = (await import("../src/routes/ops.js"));

const ip = { "cf-connecting-ip": "203.0.113.50" };
const get = (path: string) => app.request(path, { headers: ip });
const post = (path: string, body: unknown, headers: Record<string, string> = ip) =>
  app.request(path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
const mine = (method: string, path: string, body?: unknown) => signedRequest(app, HOST, ORG, method, path, body);
const down = (kind: "event" | "site" | "account" | "ref", id: string) => assert.ok(store.recordTakedown({ kind, id, reason: "scam", by: "op" }).ok);

beforeEach(() => {
  for (const r of store.listTakedowns()) store.restoreTakedown(r.kind, r.id, "op", "next test");
  outbound.length = 0;
});

/** A refusal comes before any read, so whatever is still reading after a moment was let through. */
const letThrough = async (asked: Response | Promise<Response>, what: string): Promise<void> => {
  const body = await Promise.race([Promise.resolve(asked).then((r) => r.text()), new Promise<string>((r) => setTimeout(r, 400, "reading").unref())]);
  // By its code: a sale is refused here for want of Stripe too.
  assert.doesNotMatch(body, /CONTENT_(REMOVED|UNCHECKED)|EVENT_GONE/, what);
};

/** Everywhere a stranger or a buyer can ask for one event. */
const DOORS: Array<[string, (id: string) => Response | Promise<Response>]> = [
  ["the event", (id) => get(`/api/events/${id}`)],
  ["hold a ticket", (id) => post(`/api/events/${id}/series/ser-1/reserve`, { quantity: 1 })],
  ["pay", (id) => post("/api/stripe/create-checkout", { eventId: id, seriesId: "ser-1", claimerEmail: "buyer@example.com" })],
  ["its privacy notice", (id) => get(`/api/privacy-notice/event/${id}`)],
  ["a page built for it", (id) => mine("GET", `/api/site/${id}/page-config`)],
];

/** The event read says it in the one word every published page knows (shared `EVENT_GONE`). */
const codeOf = (name: string) => (name === "the event" ? "EVENT_GONE" : "CONTENT_REMOVED");

for (const [name, ask] of DOORS) {
  test(`${name}: 410 while it is down, before anything is read, and not for another event`, async () => {
    down("event", EV);
    const res = await ask(EV);
    assert.equal(res.status, 410);
    assert.deepEqual(await res.json(), { ok: false, error: "This event has been removed.", code: codeOf(name) });
    assert.deepEqual(outbound, []);
    await letThrough(ask(OPEN), name);
  });

  test(`${name}: down with the account that made it, and back with it`, async () => {
    down("account", me);
    const res = await ask(EV);
    // Building a page is signed in, and that is refused before the event is asked about.
    const building = name === "a page built for it";
    assert.deepEqual([res.status, ((await res.json()) as { code?: string }).code], building ? [403, "ACCOUNT_BLOCKED"] : [410, codeOf(name)]);
    store.restoreTakedown("account", me, "op", "ok");
    await letThrough(ask(EV), name);
  });
}

test("a published buy button reads it as nothing left, and is told why", async () => {
  down("event", EV);
  const res = await get(`/api/events/${EV}/series/ser-1/claim-status`);
  assert.equal(res.status, 200);
  const { data } = (await res.json()) as { data: Record<string, unknown> };
  assert.deepEqual([data.available, data.removed, data.totalSupply], [0, true, 0]);
  assert.deepEqual(outbound, []);
});

test("the organiser cannot list it again, name it or email its guests, but still has it on their own screens", async () => {
  down("event", EV);
  assert.equal((await mine("POST", `/api/events/${EV}/list`, {})).status, 410);
  const stamp = await mine("POST", "/api/sub-ens/stamp-event", { eventId: EV, label: "bignight", feedManifestHash: "cd".repeat(32) });
  assert.equal(stamp.status, 410);
  await letThrough(mine("GET", `/api/events/${EV}/owned`), "their own copy");
});

test("the question the app asks: one thing at a time, never kept, and it reads nothing", async () => {
  down("event", EV);
  down("site", SITE);
  const ask = async (q: string) => {
    const res = await get(`/api/verdict?${q}`);
    return [res.status, ((await res.json()) as { data?: { verdict: string } }).data?.verdict, res.headers.get("cache-control")];
  };
  assert.deepEqual(await ask(`event=${EV}`), [200, "removed", "no-store"]);
  assert.deepEqual(await ask(`event=${OPEN}`), [200, "open", "no-store"]);
  assert.deepEqual(await ask(`site=${SITE}`), [200, "removed", "no-store"]);
  assert.deepEqual(await ask(`account=${ORG.address}`), [200, "open", "no-store"]);
  down("account", me);
  assert.deepEqual(await ask(`account=${ORG.address}`), [200, "removed", "no-store"]);
  for (const q of ["", "event=../x", `event=${EV}&account=${me}`, "account=0x12"]) assert.equal((await ask(q))[0], 400, q);
  assert.deepEqual(outbound, []);
});

test("a website that is down: not read, not saved, not deployed; its owner sees the mark", async () => {
  down("site", SITE);
  for (const path of [`/api/sites/${SITE}/events`, `/api/sites/${SITE}/events-full`]) {
    const res = await get(path);
    assert.equal(res.status, 410, path);
    assert.equal(((await res.json()) as { error: string }).error, "This website has been removed.");
  }
  assert.equal((await mine("POST", `/api/sites/${SITE}/deploy`, { apiUrl: "https://api.test.example" })).status, 410);
  assert.equal((await mine("POST", "/api/sites", { site: { siteId: SITE } })).status, 410);
  assert.deepEqual(outbound.filter((u) => u.includes("127.0.0.1:1")), []);
});

test("a name or a domain stops showing a page that is down, and shows it again after", async () => {
  const { domainTakenDown } = await import("../src/lib/domains/deploy-record.js");
  const MANIFEST = "cd".repeat(32);
  const BUILD = "ef".repeat(32);
  assert.ok(targets.recordNameTarget(MANIFEST, { kind: "site", id: SITE, owner: me, latestRef: BUILD }));
  const shows = () => [targets.lookupNameTarget(MANIFEST), domainTakenDown({ feedManifestHash: MANIFEST })];
  assert.deepEqual(shows(), [BUILD, false]);
  down("site", SITE);
  assert.deepEqual(shows(), [null, true]);
  store.restoreTakedown("site", SITE, "op", "ok");
  assert.deepEqual(shows(), [BUILD, false]);
  down("account", me);
  assert.deepEqual(shows(), [null, true]);
});

test("the ops routes: look, take down, put back - and nothing without the token, a name or the code from the preview", async () => {
  const auth = { authorization: `Bearer ${process.env.OPS_TOKEN}`, ...ip };
  const asked: string[] = [];
  ops._setTakedownDepsForTest({
    event: async () => ({ title: "Big Night", creator: me, imageHash: PIC }), creatorOf: () => me, creatorEvents: async () => [],
    isListed: () => true, isCancelled: () => false, ticketsSold: () => 3,
    eventMoney: () => ({ heldSales: 0, held: {}, paidOutSales: 0 }), accountMoney: () => ({ heldSales: 0, held: {}, paidOutSales: 0 }),
    builds: () => [], pictureAt: async () => "picture", eventsShowing: async () => [], appRef: () => null, stripeAccountOf: () => undefined, expireSessions: async () => 0, endSends: () => 0,
    rebuildList: (id) => { asked.push(`list ${id}`); }, syncGateway: async () => true, releaseFromGateway: async (r) => r,
  });
  try {
    assert.equal((await post("/api/ops/takedowns/preview", { kind: "event", id: EV })).status, 404, "no token");
    const looked = await post("/api/ops/takedowns/preview", { kind: "event", id: EV }, auth);
    assert.equal(looked.status, 200);
    const { data } = (await looked.json()) as { data: { confirm: string; title: string; picture: { ref: string } } };
    assert.deepEqual([data.title, data.picture.ref], ["Big Night", PIC]);
    const good = { kind: "event", id: EV, by: "op", reason: "scam", picture: "down", confirm: data.confirm };
    for (const [bad, status] of [[{ ...good, by: "" }, 400], [{ ...good, confirm: "00000000" }, 409], [{ ...good, kind: "thing" }, 400], [{ ...good, report: "ABCDEFGH23" }, 404], [{ ...good, refs: "x" }, 400], [{ ...good, picture: undefined }, 400]] as const) {
      assert.equal((await post("/api/ops/takedowns", bad, auth)).status, status, JSON.stringify(bad));
    }
    assert.equal(store.listTakedowns().length, 0);
    assert.equal((await post("/api/ops/takedowns", good, auth)).status, 200);
    assert.equal((await get(`/api/events/${EV}`)).status, 410);
    const listed = (await (await app.request("/api/ops/takedowns", { headers: auth })).json()) as { data: { takedowns: Array<{ id: string }> } };
    assert.deepEqual(listed.data.takedowns.map((t) => t.id), [EV]);
    assert.equal((await post("/api/ops/takedowns/restore", { kind: "event", id: EV, by: "op" }, auth)).status, 400, "why is asked for");
    assert.equal((await post("/api/ops/takedowns/restore", { kind: "event", id: EV, by: "op", note: "real" }, auth)).status, 200);
    await letThrough(get(`/api/events/${EV}`), "put back");
    assert.deepEqual(asked, [`list ${EV}`, `list ${EV}`]);
  } finally {
    ops._setTakedownDepsForTest(null);
  }
});

// Last: it breaks the folder.
test("the list cannot be read: events are neither shown nor sold, websites and names go on", async () => {
  down("event", EV);
  renameSync(join(dir, ".data", "takedowns"), join(dir, ".data", "takedowns-aside"));
  writeFileSync(join(dir, ".data", "takedowns"), "not a folder");
  store._reloadForTest();
  for (const [name, ask] of DOORS) {
    const res = await ask(OPEN);
    assert.equal(res.status, 503, name);
    assert.equal(((await res.json()) as { code?: string }).code, "CONTENT_UNCHECKED", name);
  }
  for (const path of ["/api/events", `/api/events/by-creator/${me}`, `/api/events/${OPEN}/series/ser-1/claim-status`]) {
    assert.equal((await get(path)).status, 503, path);
  }
  assert.deepEqual(await (await get(`/api/verdict?event=${EV}`)).json(), { ok: true, data: { verdict: "unknown" } });
  assert.equal(targets.lookupNameTarget("cd".repeat(32)), "ef".repeat(32));
  const { siteRefusal } = await import("../src/lib/takedown/gate.js");
  assert.equal(siteRefusal(SITE, me), null);
});
