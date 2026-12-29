/**
 * The events a website shows are kept ready for a day (`lib/site/site-events-list.ts`), so a
 * visitor does not wait 2-16 s for Swarm. Pinned here, through the real routes against a fake
 * bee and Etherna: an old copy is answered at once and read again behind; every way a list can
 * change replaces it (the site's index, a server edit, an edit signed in the browser, the
 * organiser's keys) and no other organiser's; a list missing an event never replaces a whole
 * one; and one that cannot be read is an error, never "no events".
 */
import { test, before, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { TypedDataEncoder, Wallet, getBytes, keccak256 } from "ethers";
import { Topic } from "@ethersphere/bee-js";
import { enableFeature } from "./helpers/features.js";

enableFeature("walletLoginAllowed");

const HOST = "test.woco.local";
const MIN = 60_000;
const HOUR = 60 * MIN;
const b2h = (b: Uint8Array) => Buffer.from(b).toString("hex");

/** Server-written feeds: topic hex -> page, or a fault. */
const feeds = new Map<string, Record<string, unknown> | "error">();
/** Every stored chunk, for bee and Etherna alike. */
const chunks = new Map<string, Uint8Array>();
/** topic hex -> reads asked of bee's feed lookup. */
const feedReads = new Map<string, number>();
/** Chunk addresses that answer 500. */
const faulty = new Set<string>();
/** While set, every feed lookup waits for it. */
let held: Promise<void> | null = null;

let shared: typeof import("@woco/shared");
let encodeJsonFeed: (data: unknown) => Uint8Array;
let list: typeof import("../src/lib/site/site-events-list.js");
let service: typeof import("../src/lib/event/service.js");
let memoHooks: typeof import("../src/lib/swarm/display-read-memo.js").__displayReadMemoTestHooks;
let ring: typeof import("../src/lib/keyring/current-ring.js");
let recordEventFeedSigner: typeof import("../src/lib/event/feed-signer-record.js").recordEventFeedSigner;
let setStripeAccount: typeof import("../src/lib/stripe/accounts.js").setStripeAccount;
let rememberWrittenEventsIndex: typeof import("../src/lib/site/events-index.js").rememberWrittenEventsIndex;
let app: Hono;
let dir: string;
const anchors = new Map<string, string>();
/** Ahead of the real clock, for the kept lists only. */
let ahead = 0;

const net: Server = createServer((req, res) => {
  const url = new URL(req.url ?? "", "http://x");
  const parts: Buffer[] = [];
  req.on("data", (d: Buffer) => parts.push(d));
  req.on("end", () => void (async () => {
    const json = (status: number, body: unknown) => res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(body));
    if (url.pathname === "/token") return json(200, { access_token: "t", expires_in: 3600 });
    const soc = /^\/soc\/([0-9a-f]{40})\/([0-9a-f]{64})$/.exec(url.pathname);
    if (req.method === "POST" && soc) {
      const id = Buffer.from(soc[2]!, "hex");
      const address = b2h(shared.calculateSocAddress(id, Buffer.from(soc[1]!, "hex")));
      if (!chunks.has(address)) chunks.set(address, Buffer.concat([id, Buffer.from(url.searchParams.get("sig") ?? "", "hex"), ...parts]));
      return json(201, { reference: address });
    }
    if (req.method !== "GET") return json(201, { reference: "ab".repeat(32) });
    const chunk = /^\/chunks\/([0-9a-f]{64})$/.exec(url.pathname);
    if (chunk) {
      if (faulty.has(chunk[1]!)) return json(500, { code: 500, message: "read chunk failed" });
      const raw = chunks.get(chunk[1]!);
      return raw ? res.writeHead(200).end(raw) : json(404, { code: 404, message: "chunk not found" });
    }
    const feed = /^\/feeds\/[0-9a-fA-F]{40}\/([0-9a-fA-F]{64})/.exec(url.pathname);
    if (feed) {
      const topic = feed[1]!.toLowerCase();
      feedReads.set(topic, (feedReads.get(topic) ?? 0) + 1);
      if (held) await held;
      const page = feeds.get(topic);
      if (page === "error") return json(500, { code: 500, message: "down" });
      if (page) {
        return res.writeHead(200, { "Content-Type": "application/octet-stream", "swarm-feed-index": "0".repeat(16), "swarm-feed-index-next": `${"0".repeat(15)}1` })
          .end(Buffer.from(encodeJsonFeed(page)));
      }
      return json(404, { code: 404, message: "no update found" });
    }
    return json(404, { code: 404, message: "Not Found" });
  })());
});

before(async () => {
  await new Promise<void>((r) => net.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(net.address() as AddressInfo).port}`;
  Object.assign(process.env, {
    BEE_URL: base, PROXY_URL: base, UPLOAD_SECRET: "s", ETHERNA_GATEWAY_URL: base, ETHERNA_TOKEN_ENDPOINT: `${base}/token`,
    ETHERNA_ENABLED: "true", ETHERNA_API_KEY: "id.secret", FEED_PRIVATE_KEY: Wallet.createRandom().privateKey,
    POSTAGE_BATCH_ID: "aa".repeat(32), ETHERNA_PLATFORM_BATCH: "bb".repeat(32), ALLOWED_HOSTS: HOST, EMAIL_HASH_SECRET: "test-secret-site-events-list",
  });
  delete process.env.STRIPE_SECRET_KEY;
  dir = mkdtempSync(join(tmpdir(), "woco-site-list-"));
  process.chdir(dir);
  mkdirSync(join(dir, ".data"));

  shared = await import("@woco/shared");
  const f = await import("../src/lib/swarm/feeds.js");
  encodeJsonFeed = f.encodeJsonFeed;
  f.__feedWriteTestHooks.setBaseBackoffMs(0);
  ring = await import("../src/lib/keyring/current-ring.js");
  ring._setCurrentRingDepsForTests({
    readAnchor: async (a) => anchors.get(a.toLowerCase()) ?? `0x${"0".repeat(64)}`,
    fetchChunk: async (a) => chunks.get(a.replace(/^0x/, "")) ?? Promise.reject(new Error("no chunk")),
  });
  list = await import("../src/lib/site/site-events-list.js");
  service = await import("../src/lib/event/service.js");
  memoHooks = (await import("../src/lib/swarm/display-read-memo.js")).__displayReadMemoTestHooks;
  ({ recordEventFeedSigner } = await import("../src/lib/event/feed-signer-record.js"));
  ({ setStripeAccount } = await import("../src/lib/stripe/accounts.js"));
  ({ rememberWrittenEventsIndex } = await import("../src/lib/site/events-index.js"));
  app = new Hono();
  app.route("/api/sites", (await import("../src/routes/sites.js")).sitesRouter);
  app.route("/api/swarm", (await import("../src/routes/swarm.js")).swarmRoutes);
});

beforeEach(() => {
  ahead = 0;
  held = null;
  faulty.clear();
  memoHooks.setClock(() => Date.now() + ahead);
  list.__siteEventsListTestHooks.setRereadAfterMs(60 * MIN); // off, but where a test turns it on
});

after(async () => {
  memoHooks.setClock(null);
  ring._setCurrentRingDepsForTests(null);
  net.closeAllConnections(); // a failed test can leave one waiting for good
  await new Promise<void>((r) => net.close(() => r()));
  rmSync(dir, { recursive: true, force: true });
});

/** Swarm answers nothing meanwhile: only a kept list can. */
async function withoutSwarm<T>(ask: () => Promise<T>): Promise<T> {
  let release!: () => void;
  held = new Promise((r) => (release = r));
  try {
    return await Promise.race([ask(), new Promise<never>((_, no) => setTimeout(() => no(new Error("the visitor waited for Swarm")), 3000).unref())]);
  } finally {
    held = null;
    release();
  }
}

const topicHex = (topic: string) => Topic.fromString(topic).toHex().replace(/^0x/, "").toLowerCase();
const indexTopic = (siteId: string) => topicHex(shared.siteEventsIndexTopic(siteId));

interface Organiser { account: Wallet; signer: Wallet; versions: Map<string, number> }
function organiser(): Organiser {
  const account = new Wallet(Wallet.createRandom().privateKey);
  setStripeAccount(account.address.toLowerCase(), `acct_${randomUUID().slice(0, 8)}`, true);
  return { account, signer: new Wallet(Wallet.createRandom().privateKey), versions: new Map() };
}

/** The next version of an event's feed, signed as the app signs it. */
async function signed(o: Organiser, eventId: string, change: Record<string, unknown>) {
  const version = o.versions.get(eventId) ?? 0;
  o.versions.set(eventId, version + 1);
  const feed = { eventId, creatorAddress: o.account.address.toLowerCase(), creatorFeedSigner: o.signer.address.toLowerCase(), title: "First title", series: [], ...change };
  const payload = new TextEncoder().encode(JSON.stringify(feed));
  const span = shared.encodeSpan(payload.length);
  const identifier = shared.versionedSocIdentifier(shared.contentFeedSocIdentifier(shared.eventContentTopic(eventId)), version);
  const signature = await o.signer.signMessage(getBytes(keccak256(shared.socSignDigest(identifier, shared.calculateCacAddress(span, payload)))));
  const address = b2h(shared.calculateSocAddress(identifier, getBytes(o.signer.address)));
  return { address, raw: Buffer.concat([identifier, getBytes(signature), span, payload]), body: { owner: o.signer.address.slice(2).toLowerCase(), identifier: b2h(identifier), signature: signature.slice(2), span: b2h(span), payload: b2h(payload) } };
}

async function event(o: Organiser): Promise<string> {
  const eventId = randomUUID();
  recordEventFeedSigner(eventId, o.signer.address, o.account.address);
  const soc = await signed(o, eventId, {});
  chunks.set(soc.address, soc.raw);
  return eventId;
}

const indexOf = (siteId: string, o: Organiser, eventIds: string[]) =>
  ({ siteId, schemaVersion: 1, updatedAt: 1, events: eventIds.map((eventId) => ({ eventId, featured: false, addedAt: 1, creatorFeedSigner: o.signer.address.toLowerCase() })) });

function site(o: Organiser, eventIds: string[]): string {
  const siteId = shared.newOwnedSiteId(o.account.address);
  feeds.set(indexTopic(siteId), indexOf(siteId, o, eventIds));
  return siteId;
}

async function visit(siteId: string) {
  const resp = await app.request(`/api/sites/${siteId}/events-full`);
  const json = (await resp.json()) as { ok: boolean; data?: { index: { events: { eventId: string }[] }; events: { eventId: string; title: string }[] } };
  return { status: resp.status, ok: json.ok, listed: json.data?.index.events.map((e) => e.eventId), titles: json.data?.events.map((e) => e.title) };
}
const reads = (siteId: string) => feedReads.get(indexTopic(siteId)) ?? 0;
/** Until `done`, or it fails: background reads have no promise to wait for. */
async function until(done: () => boolean | Promise<boolean>, what: string) {
  for (let i = 0; i < 3000; i++) {
    if (await done()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.fail(`never happened: ${what}`);
}

async function save(o: Organiser, body: Record<string, string>) {
  const session = Wallet.createRandom();
  const nonce = randomUUID();
  const message = {
    host: HOST, parent: o.account.address, session: session.address, purpose: shared.SESSION_PURPOSE, nonce,
    issuedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + shared.SESSION_EXPIRY_MS).toISOString(),
    sessionProof: await session.signMessage(`${HOST}:${nonce}`), clientCodeHash: "0x" + "00".repeat(32),
    statement: `Authorize ${session.address} as session key for ${HOST}`,
  };
  const parentSig = await o.account.signTypedData(shared.SESSION_DOMAIN, shared.SESSION_TYPES as unknown as Parameters<typeof TypedDataEncoder.hash>[1], message);
  const text = JSON.stringify(body);
  const ts = String(Date.now());
  const reqNonce = randomUUID();
  const resp = await app.request("/api/swarm/soc", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Session-Address": session.address,
      "X-Session-Delegation": Buffer.from(JSON.stringify({ message, parentSig })).toString("base64"),
      "X-Session-Sig": await session.signMessage(["woco-session-v1", "POST", "/api/swarm/soc", ts, reqNonce, createHash("sha256").update(text).digest("hex")].join("\n")),
      "X-Session-Nonce": reqNonce,
      "X-Session-Timestamp": ts,
    },
    body: text,
  });
  return { status: resp.status, json: await resp.json() };
}

test("a copy older than 5 minutes is answered at once and read again behind; after a day the visitor waits", async () => {
  const o = organiser();
  const [a, b] = [await event(o), await event(o)];
  const siteId = site(o, [a]);
  assert.deepEqual((await visit(siteId)).listed, [a]);
  feeds.set(indexTopic(siteId), indexOf(siteId, o, [a, b])); // as if written elsewhere: nothing tells this server

  ahead = 5 * MIN - 1000;
  await visit(siteId);
  assert.equal(reads(siteId), 1, "within 5 minutes nothing is read");

  ahead = 23 * HOUR;
  let release!: () => void;
  held = new Promise((r) => (release = r));
  assert.deepEqual((await visit(siteId)).listed, [a], "answered while Swarm has not");
  release();
  held = null;
  await until(async () => (await visit(siteId)).listed?.length === 2, "the list read behind the answer");

  feeds.set(indexTopic(siteId), indexOf(siteId, o, [b]));
  ahead += 24 * HOUR + 6 * MIN;
  assert.deepEqual((await visit(siteId)).listed, [b], "past a day it is read first");
});

test("an edit the organiser signs in the browser replaces the kept list, even one read a moment before it", async () => {
  const o = organiser();
  const eventId = await event(o);
  const siteId = site(o, [eventId]);
  assert.deepEqual((await visit(siteId)).titles, ["First title"]);

  // The server's part of an edit comes first; a visitor in between still reads the version before.
  service.invalidateEventCache(eventId);
  assert.deepEqual((await visit(siteId)).titles, ["First title"]);

  const { status, json } = await save(o, (await signed(o, eventId, { title: "New date" })).body);
  assert.equal(status, 200, JSON.stringify(json));
  assert.deepEqual((await visit(siteId)).titles, ["New date"]);
});

test("a save by someone else, and a like, leave the list alone", async () => {
  const [o, other] = [organiser(), organiser()];
  const siteId = site(o, [await event(o)]);
  await visit(siteId);
  list.organiserSaved(other.account.address.toLowerCase());
  await visit(siteId);
  assert.equal(reads(siteId), 1);

  const like = await signed(o, randomUUID(), { format: "woco.like.v1" });
  assert.equal((await save(o, like.body)).status, 200);
  await visit(siteId);
  assert.equal(reads(siteId), 1, "a like changes no event");
});

test("an event that does not say who made it fails nobody's save", async () => {
  const [o, other] = [organiser(), organiser()];
  for (const creatorAddress of [undefined, null, 5, {}]) {
    const odd = randomUUID(); // never created on this server, so there is no record to check its feed against
    const soc = await signed(o, odd, { creatorAddress });
    chunks.set(soc.address, soc.raw);
    const [bad, good] = [site(o, [odd]), site(other, [await event(other)])];
    assert.equal((await visit(bad)).titles?.length, 1, "it is on the page, so the list holds it");
    await visit(good);
    const mine = await signed(other, randomUUID(), {});
    assert.equal((await save(other, mine.body)).status, 200, `creatorAddress ${JSON.stringify(creatorAddress)}`);
    await visit(good);
    await visit(bad);
    assert.deepEqual([reads(good), reads(bad)], [2, 1], "the saver's list is read again, the odd one is left alone");
  }
});

test("a list being read when its organiser saves is not kept", async () => {
  const [o, other] = [organiser(), organiser()];
  const [siteId, otherSite] = [site(o, [await event(o)]), site(other, [await event(other)])];
  let release!: () => void;
  held = new Promise((r) => (release = r));
  const reading = [visit(siteId), visit(otherSite)];
  await until(() => reads(siteId) === 1 && reads(otherSite) === 1, "both reads under way");
  list.organiserSaved(o.account.address.toLowerCase());
  release();
  held = null;
  await Promise.all(reading);
  await Promise.all([visit(siteId), visit(otherSite)]);
  assert.deepEqual([reads(siteId), reads(otherSite)], [2, 1]);
});

test("an event this server changes, or confirms on chain, drops the lists that show it and no other", async () => {
  const o = organiser();
  const [a, b] = [await event(o), await event(o)];
  const [withA, withB] = [site(o, [a]), site(o, [b])];
  await Promise.all([visit(withA), visit(withB)]);
  service.invalidateEventCache(a);
  await Promise.all([visit(withA), visit(withB)]);
  assert.deepEqual([reads(withA), reads(withB)], [2, 1]);
  service.primeEventCache(a, { eventId: a, title: "On sale", creatorAddress: o.account.address.toLowerCase(), creatorFeedSigner: o.signer.address.toLowerCase(), series: [] } as never);
  assert.deepEqual((await visit(withA)).titles, ["On sale"]);
  assert.deepEqual([reads(withA), reads(withB)], [3, 1]);
});

test("a changed list is read again by itself, so the next visitor finds it ready", async () => {
  const o = organiser();
  const [a, b] = [await event(o), await event(o)];
  const siteId = site(o, [a]);
  await visit(siteId);
  list.__siteEventsListTestHooks.setRereadAfterMs(5);
  feeds.set(indexTopic(siteId), indexOf(siteId, o, [a, b]));
  list.siteEventsChanged(siteId);
  await until(() => reads(siteId) === 2, "a read no visitor asked for");
  assert.deepEqual((await visit(siteId)).listed, [a, b]);
  assert.equal(reads(siteId), 2, "the visitor's answer came from it");

  service.invalidateEventCache(a);
  await until(() => reads(siteId) === 3, "the same after an event changed");
  list.organiserSaved(o.account.address.toLowerCase());
  await until(() => reads(siteId) === 4, "and after its organiser saved");
});

test("a passkey removed (a new key ring) drops the organiser's lists", async () => {
  const { newAccountSecret } = await import("@woco/shared/keyring/account-secret");
  const { buildKeyRing, encodeKeyRing, boxKeyRefOf, NO_RING } = await import("@woco/shared/keyring/ring");
  const { passkeyBoxKeypair } = await import("@woco/shared/keyring/passkey-box");
  const { signBoxKeyStatement } = await import("@woco/shared/keyring/box-key");
  const { bytesTreeChunks, bytesTreeRoot } = await import("@woco/shared/swarm/bytes-tree");
  const o = organiser();
  const siteId = site(o, [await event(o)]);
  await visit(siteId);
  const parent = o.account.address.toLowerCase();
  const priv = new Uint8Array(32).fill(9);
  const box = passkeyBoxKeypair(new Uint8Array(32).fill(4));
  const statement = signBoxKeyStatement({ parent, coOwner: new Wallet(`0x${b2h(priv)}`).address.toLowerCase(), boxKeyRef: boxKeyRefOf(box.publicKey), issuedAt: 1 }, priv);
  const bytes = encodeKeyRing(await buildKeyRing({ parent, gen: 1, prev: NO_RING, secret: newAccountSecret(), prior: [newAccountSecret()], members: [{ statement, boxPublicKey: box.publicKey }] }));
  for (const c of bytesTreeChunks(bytes)) chunks.set(c.address, c.chunk);
  anchors.set(parent, `0x${bytesTreeRoot(bytes)}`);
  assert.equal((await ring.currentRing(parent, { fresh: true })).status, "ring");
  await visit(siteId);
  assert.equal(reads(siteId), 2);
});

test("an event that cannot be read is left out, but never out of a whole list still kept", async () => {
  const o = organiser();
  const [a, b] = [await event(o), await event(o)];
  const siteId = site(o, [a, b]);
  const broken = [...chunks].find(([, raw]) => Buffer.from(raw).includes(b))![0];

  faulty.add(broken);
  const asked = Date.now();
  assert.equal((await visit(siteId)).titles?.length, 1, "the rest is shown");
  assert.ok(Date.now() - asked < 10_000, "tried once: the retries for one event took 13 s, and the whole list waited");
  await visit(siteId);
  assert.equal(reads(siteId), 1, "not read again for each visitor");
  faulty.clear();
  ahead = 6 * MIN;
  assert.equal((await visit(siteId)).titles?.length, 2, "after 5 minutes the visitor waits for a read, and is not shown it again");

  faulty.add(broken);
  chunks.delete([...chunks].find(([, raw]) => Buffer.from(raw).includes(a))![0]);
  ahead = 40 * MIN;
  const before = reads(siteId);
  assert.equal((await visit(siteId)).titles?.length, 2);
  await until(() => reads(siteId) === before + 1, "the read behind it");
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 50));
    assert.equal((await visit(siteId)).titles?.length, 2, "the whole list stays, also once that read has ended");
  }
});

test("a deleted event is not a missing one: the list without it is kept as whole", async () => {
  const o = organiser();
  const [a, b] = [await event(o), await event(o)];
  const gone = await signed(o, b, { deleted: true });
  chunks.set(gone.address, gone.raw);
  const siteId = site(o, [a, b]);
  assert.equal((await visit(siteId)).titles?.length, 1);
  ahead = 20 * MIN;
  assert.equal((await withoutSwarm(() => visit(siteId))).titles?.length, 1, "answered from the kept list");
});

test("an event with nothing stored may only be late: the list without it is not kept as whole", async () => {
  const o = organiser();
  const [a, b] = [await event(o), await event(o)];
  const siteId = site(o, [a, b]);
  const [address, raw] = [...chunks].find(([, c]) => Buffer.from(c).includes(b))!;
  chunks.delete(address);
  assert.equal((await visit(siteId)).titles?.length, 1);
  chunks.set(address, raw);
  const { invalidateContentFeedVersion } = await import("../src/lib/swarm/soc-upload.js");
  invalidateContentFeedVersion(o.signer.address, shared.eventContentTopic(b)); // "nothing stored" is remembered 5 real seconds
  ahead = 6 * MIN;
  assert.equal((await visit(siteId)).titles?.length, 2, "the visitor waits for a read, and is not shown it again");
});

test("a list that cannot be read is an error, not kept; a site without events is an empty list", async () => {
  const o = organiser();
  const siteId = site(o, [await event(o)]);
  const page = feeds.get(indexTopic(siteId))!;
  feeds.set(indexTopic(siteId), "error");
  const bad = await visit(siteId);
  assert.deepEqual([bad.status, bad.ok], [503, false]);
  feeds.set(indexTopic(siteId), page);
  assert.equal((await visit(siteId)).listed?.length, 1);

  const none = site(o, []);
  assert.deepEqual([(await visit(none)).status, (await visit(none)).listed], [200, []]);
  assert.equal(reads(none), 1, "and it is kept");

  const never = shared.newOwnedSiteId(o.account.address);
  assert.deepEqual([(await visit(never)).status, (await visit(never)).listed], [200, []]);
  assert.equal(reads(never), 2, "one never published is not");
});

test("after a restart the published websites are read, the latest first, and event pages are not", async () => {
  const o = organiser();
  const [older, newer] = [site(o, [await event(o)]), site(o, [await event(o)])];
  const target = (kind: string, id: string, at: string) => ({ kind, id, owner: o.account.address.toLowerCase(), latestRef: "cd".repeat(32), at });
  writeFileSync(join(dir, ".data", "name-targets.json"), JSON.stringify({
    ["01".repeat(32)]: target("site", older, "2026-12-01T00:00:00.000Z"),
    ["02".repeat(32)]: target("site", newer, "2026-12-02T00:00:00.000Z"),
    ["03".repeat(32)]: target("event", randomUUID(), "2026-12-03T00:00:00.000Z"),
  }));
  const names = await import("../src/lib/sub-ens/name-targets.js");
  names.__resetNameTargetsForTest();
  assert.deepEqual(names.publishedSiteIds(), [newer, older]);
  assert.equal(await list.warmSiteEventsLists(), 2);
  await withoutSwarm(async () => {
    assert.deepEqual([(await visit(older)).titles?.length, (await visit(newer)).titles?.length], [1, 1]);
  });
});
