/**
 * The server's real routes over a fake bee, Etherna and chain, for tests of what it keeps ready
 * for public pages: websites' events lists and event pages' details. Import it before anything
 * under `src/`: its `before` sets the environment those modules read.
 */
import { before, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { TypedDataEncoder, Wallet, getBytes, keccak256 } from "ethers";
import { Topic } from "@ethersphere/bee-js";
import { enableFeature } from "./features.js";

enableFeature("walletLoginAllowed");

const HOST = "test.woco.local";
export const MIN = 60_000;
export const HOUR = 60 * MIN;
const b2h = (b: Uint8Array) => Buffer.from(b).toString("hex");

/** Server-written feeds: topic hex -> page, or a fault. */
export const feeds = new Map<string, Record<string, unknown> | "error">();
/** Every stored chunk, for bee and Etherna alike. */
export const chunks = new Map<string, Uint8Array>();
/** topic hex -> reads asked of bee's feed lookup. */
export const feedReads = new Map<string, number>();
/** chunk address -> times asked of bee or Etherna. */
const chunkReads = new Map<string, number>();
/** Chunk addresses that answer 500. */
export const faulty = new Set<string>();
/** `held`: while set, every feed lookup and chunk waits for it. `ahead`: of the real clock, for kept copies only. */
export const world: { held: Promise<void> | null; ahead: number } = { held: null, ahead: 0 };

export let shared: typeof import("@woco/shared");
let encodeJsonFeed: (data: unknown) => Uint8Array;
export let list: typeof import("../../src/lib/site/site-events-list.js");
export let details: typeof import("../../src/lib/event/event-details.js");
export let saved: typeof import("../../src/lib/event/organiser-saved.js");
export let service: typeof import("../../src/lib/event/service.js");
let memoHooks: typeof import("../../src/lib/swarm/display-read-memo.js").__displayReadMemoTestHooks;
export let rereads: typeof import("../../src/lib/swarm/rereads.js").__rereadsTestHooks;
let ring: typeof import("../../src/lib/keyring/current-ring.js");
export let recordEventFeedSigner: typeof import("../../src/lib/event/feed-signer-record.js").recordEventFeedSigner;
let setStripeAccount: typeof import("../../src/lib/stripe/accounts.js").setStripeAccount;
export let rememberWrittenEventsIndex: typeof import("../../src/lib/site/events-index.js").rememberWrittenEventsIndex;
export let app: Hono;
let dir: string;
const anchors = new Map<string, string>();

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
      chunkReads.set(chunk[1]!, (chunkReads.get(chunk[1]!) ?? 0) + 1);
      if (world.held) await world.held;
      if (faulty.has(chunk[1]!)) return json(500, { code: 500, message: "read chunk failed" });
      const raw = chunks.get(chunk[1]!);
      return raw ? res.writeHead(200).end(raw) : json(404, { code: 404, message: "chunk not found" });
    }
    const feed = /^\/feeds\/[0-9a-fA-F]{40}\/([0-9a-fA-F]{64})/.exec(url.pathname);
    if (feed) {
      const topic = feed[1]!.toLowerCase();
      feedReads.set(topic, (feedReads.get(topic) ?? 0) + 1);
      if (world.held) await world.held;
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
    PUBLIC_API_BASE: "https://events-api.woco-net.com",
  });
  delete process.env.STRIPE_SECRET_KEY;
  dir = mkdtempSync(join(tmpdir(), "woco-site-list-"));
  process.chdir(dir);
  mkdirSync(join(dir, ".data"));

  shared = await import("@woco/shared");
  const f = await import("../../src/lib/swarm/feeds.js");
  encodeJsonFeed = f.encodeJsonFeed;
  f.__feedWriteTestHooks.setBaseBackoffMs(0);
  ring = await import("../../src/lib/keyring/current-ring.js");
  ring._setCurrentRingDepsForTests({
    readAnchor: async (a) => anchors.get(a.toLowerCase()) ?? `0x${"0".repeat(64)}`,
    fetchChunk: async (a) => chunks.get(a.replace(/^0x/, "")) ?? Promise.reject(new Error("no chunk")),
  });
  list = await import("../../src/lib/site/site-events-list.js");
  details = await import("../../src/lib/event/event-details.js");
  saved = await import("../../src/lib/event/organiser-saved.js");
  service = await import("../../src/lib/event/service.js");
  memoHooks = (await import("../../src/lib/swarm/display-read-memo.js")).__displayReadMemoTestHooks;
  rereads = (await import("../../src/lib/swarm/rereads.js")).__rereadsTestHooks;
  ({ recordEventFeedSigner } = await import("../../src/lib/event/feed-signer-record.js"));
  ({ setStripeAccount } = await import("../../src/lib/stripe/accounts.js"));
  ({ rememberWrittenEventsIndex } = await import("../../src/lib/site/events-index.js"));
  app = new Hono();
  app.route("/api/sites", (await import("../../src/routes/sites.js")).sitesRouter);
  app.route("/api/site", (await import("../../src/routes/site.js")).siteRoute);
  app.route("/api/events", (await import("../../src/routes/events.js")).events);
  app.route("/api/swarm", (await import("../../src/routes/swarm.js")).swarmRoutes);
});

beforeEach(() => {
  world.ahead = 0;
  world.held = null;
  faulty.clear();
  memoHooks.setClock(() => Date.now() + world.ahead);
  rereads.setWaits(HOUR, [HOUR]); // off, but where a test turns them on
});

after(async () => {
  memoHooks.setClock(null);
  ring._setCurrentRingDepsForTests(null);
  net.closeAllConnections(); // a failed test can leave one waiting for good
  await new Promise<void>((r) => net.close(() => r()));
  rmSync(dir, { recursive: true, force: true });
});

/** Swarm answers nothing meanwhile: only a kept list can. */
export async function withoutSwarm<T>(ask: () => Promise<T>): Promise<T> {
  let release!: () => void;
  world.held = new Promise((r) => (release = r));
  try {
    return await Promise.race([ask(), new Promise<never>((_, no) => setTimeout(() => no(new Error("the visitor waited for Swarm")), 3000).unref())]);
  } finally {
    world.held = null;
    release();
  }
}

export const topicHex = (topic: string) => Topic.fromString(topic).toHex().replace(/^0x/, "").toLowerCase();
export const indexTopic = (siteId: string) => topicHex(shared.siteEventsIndexTopic(siteId));

/** Not `Wallet.createRandom()`: its recovery phrase takes 20 times as long as the key. */
const newWallet = () => new Wallet(`0x${b2h(randomBytes(32))}`);
export interface Organiser { account: Wallet; signer: Wallet; versions: Map<string, number> }
export function organiser({ verified = true } = {}): Organiser {
  const account = newWallet();
  if (verified) setStripeAccount(account.address.toLowerCase(), `acct_${randomUUID().slice(0, 8)}`, true);
  return { account, signer: newWallet(), versions: new Map() };
}

/** The next version of an event's feed, signed as the app signs it. */
export async function signed(o: Organiser, eventId: string, change: Record<string, unknown>) {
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

export async function event(o: Organiser): Promise<string> {
  const eventId = randomUUID();
  recordEventFeedSigner(eventId, o.signer.address, o.account.address);
  const soc = await signed(o, eventId, {});
  chunks.set(soc.address, soc.raw);
  return eventId;
}

export const indexOf = (siteId: string, o: Organiser, eventIds: string[]) =>
  ({ siteId, schemaVersion: 1, updatedAt: 1, events: eventIds.map((eventId) => ({ eventId, featured: false, addedAt: 1, creatorFeedSigner: o.signer.address.toLowerCase() })) });

export function site(o: Organiser, eventIds: string[]): string {
  const siteId = shared.newOwnedSiteId(o.account.address);
  feeds.set(indexTopic(siteId), indexOf(siteId, o, eventIds));
  return siteId;
}

/** The organiser removes a passkey: their account gets a new key ring, and this server learns of it. */
export async function passkeyRemoved(o: Organiser): Promise<void> {
  const { newAccountSecret } = await import("@woco/shared/keyring/account-secret");
  const { buildKeyRing, encodeKeyRing, boxKeyRefOf, NO_RING } = await import("@woco/shared/keyring/ring");
  const { passkeyBoxKeypair } = await import("@woco/shared/keyring/passkey-box");
  const { signBoxKeyStatement } = await import("@woco/shared/keyring/box-key");
  const { bytesTreeChunks, bytesTreeRoot } = await import("@woco/shared/swarm/bytes-tree");
  const parent = o.account.address.toLowerCase();
  const priv = new Uint8Array(32).fill(9);
  const box = passkeyBoxKeypair(new Uint8Array(32).fill(4));
  const statement = signBoxKeyStatement({ parent, coOwner: new Wallet(`0x${b2h(priv)}`).address.toLowerCase(), boxKeyRef: boxKeyRefOf(box.publicKey), issuedAt: 1 }, priv);
  const bytes = encodeKeyRing(await buildKeyRing({ parent, gen: 1, prev: NO_RING, secret: newAccountSecret(), prior: [newAccountSecret()], members: [{ statement, boxPublicKey: box.publicKey }] }));
  for (const c of bytesTreeChunks(bytes)) chunks.set(c.address, c.chunk);
  anchors.set(parent, `0x${bytesTreeRoot(bytes)}`);
  assert.equal((await ring.currentRing(parent, { fresh: true })).status, "ring");
}

/** What this server published last, as its record on disk says. Read again at the next question. */
export async function publishedPages(pages: { kind: "site" | "event"; id: string; o: Organiser; at: string; words?: { at: number; mark: string } }[]) {
  writeFileSync(join(dir, ".data", "name-targets.json"), JSON.stringify(Object.fromEntries(pages.map((p, i) =>
    [String(i + 1).padStart(2, "0").repeat(32), { kind: p.kind, id: p.id, owner: p.o.account.address.toLowerCase(), latestRef: "cd".repeat(32), at: p.at, words: p.words }]))));
  const names = await import("../../src/lib/sub-ens/name-targets.js");
  names.__resetNameTargetsForTest();
  return names;
}

export async function visit(siteId: string) {
  const resp = await app.request(`/api/sites/${siteId}/events-full`);
  const json = (await resp.json()) as { ok: boolean; data?: { index: { events: { eventId: string }[] }; events: { eventId: string; title: string }[] } };
  return { status: resp.status, ok: json.ok, listed: json.data?.index.events.map((e) => e.eventId), titles: json.data?.events.map((e) => e.title) };
}
/** One event's details, as its page asks for them. */
export async function openEvent(eventId: string, signer?: string) {
  const resp = await app.request(`/api/events/${eventId}${signer ? `?signer=${signer}` : ""}`);
  const json = (await resp.json()) as { ok: boolean; data?: { title: string; cancelledAt?: string } };
  return { status: resp.status, title: json.data?.title, cancelledAt: json.data?.cancelledAt };
}
/** Times the first version of an event's feed was asked for: once per read of its details. */
export function eventReads(o: Organiser, eventId: string): number {
  const id = shared.versionedSocIdentifier(shared.contentFeedSocIdentifier(shared.eventContentTopic(eventId)), 0);
  return chunkReads.get(b2h(shared.calculateSocAddress(id, getBytes(o.signer.address)))) ?? 0;
}
export const reads = (siteId: string) => feedReads.get(indexTopic(siteId)) ?? 0;
/** Until `done`, or it fails: background reads have no promise to wait for. */
export async function until(done: () => boolean | Promise<boolean>, what: string) {
  for (let i = 0; i < 3000; i++) {
    if (await done()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.fail(`never happened: ${what}`);
}

export const save = (o: Organiser, body: Record<string, string>) => send(o, "/api/swarm/soc", body);
async function newSession(o: Organiser) {
  const session = newWallet();
  const nonce = randomUUID();
  const message = {
    host: HOST, parent: o.account.address, session: session.address, purpose: shared.SESSION_PURPOSE, nonce,
    issuedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + shared.SESSION_EXPIRY_MS).toISOString(),
    sessionProof: await session.signMessage(`${HOST}:${nonce}`), clientCodeHash: "0x" + "00".repeat(32),
    statement: `Authorize ${session.address} as session key for ${HOST}`,
  };
  const parentSig = await o.account.signTypedData(shared.SESSION_DOMAIN, shared.SESSION_TYPES as unknown as Parameters<typeof TypedDataEncoder.hash>[1], message);
  return { session, delegation: Buffer.from(JSON.stringify({ message, parentSig })).toString("base64") };
}
/** One each, as a browser keeps it: making one takes longer than most requests. */
const sessions = new WeakMap<Organiser, ReturnType<typeof newSession>>();

/** A signed-in request of the organiser's. */
export async function send(o: Organiser, path: string, body: unknown, method: "POST" | "GET" = "POST") {
  if (!sessions.has(o)) sessions.set(o, newSession(o));
  const { session, delegation } = await sessions.get(o)!;
  const text = method === "GET" ? "" : JSON.stringify(body);
  const ts = String(Date.now());
  const reqNonce = randomUUID();
  const resp = await app.request(path, {
    method,
    headers: {
      "Content-Type": "application/json",
      "X-Session-Address": session.address,
      "X-Session-Delegation": delegation,
      "X-Session-Sig": await session.signMessage(["woco-session-v1", method, path, ts, reqNonce, createHash("sha256").update(text).digest("hex")].join("\n")),
      "X-Session-Nonce": reqNonce,
      "X-Session-Timestamp": ts,
    },
    ...(method === "GET" ? {} : { body: text }),
  });
  return { status: resp.status, json: await resp.json() };
}
