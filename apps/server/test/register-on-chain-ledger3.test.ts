/**
 * `register-on-chain` on ledger version 3, through the real route: the organiser's own end is
 * judged on the chain's clock and never raised, and a registration goes only through the
 * one-key-per-account rule (`lib/event/account-key-rule.ts`). Nothing here reaches the sponsor.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { TypedDataEncoder, Wallet } from "ethers";
import type { EventFeed } from "@woco/shared";
import { deriveOrganiserKey, signOrganiserKeyBinding } from "@woco/shared";
import { enableFeature } from "./helpers/features.js";

enableFeature("walletLoginAllowed");

const DEAD = "http://127.0.0.1:9";
const HOST = "test.woco.local";
const CHAIN = 31340;
const CHAIN_NOW = 1_900_000_000;
Object.assign(process.env, {
  BEE_URL: DEAD, PROXY_URL: DEAD, ALLOWED_HOSTS: HOST,
  WOCO_SPONSOR_PRIVATE_KEY: Wallet.createRandom().privateKey,
  WOCO_EVENT_CHAIN_ID: String(CHAIN),
  [`WOCO_EVENT_VERSION_${CHAIN}`]: "ledger3",
  [`WOCO_EVENT_ADDRESS_LEDGER3_${CHAIN}`]: "0x" + "3f".repeat(20),
  [`WOCO_EVENT_ADDRESS_LEDGER2_${CHAIN}`]: "0x" + "2f".repeat(20),
});
process.env.EMAIL_HASH_SECRET ??= "test-secret-register-ledger3";

const OWNER = Wallet.createRandom();
const PARENT = OWNER.address.toLowerCase();
const KEY = deriveOrganiserKey("0x" + "ab".repeat(32));
const ends = {
  good: CHAIN_NOW + 5 * 86_400,
  over: CHAIN_NOW - 60,
  far: CHAIN_NOW + 800 * 86_400,
};
const eventIds = Object.fromEntries([...Object.keys(ends), "none"].map((k) => [k, randomUUID()])) as Record<keyof typeof ends | "none", string>;

const originalCwd = process.cwd();
let dir: string;
let app: Hono;
let shared: typeof import("@woco/shared");
let server: Server;
/** JSON-RPC methods the events chain was asked. */
let asked: string[] = [];
let clockUp = true;

const block = () => {
  const zero = "0x" + "00".repeat(32);
  return {
    hash: zero, parentHash: zero, number: "0x9", timestamp: "0x" + CHAIN_NOW.toString(16), nonce: "0x0000000000000000", difficulty: "0x0",
    gasLimit: "0x1c9c380", gasUsed: "0x0", miner: "0x" + "00".repeat(20), extraData: "0x", baseFeePerGas: "0x1", transactions: [],
  };
};

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "woco-register-l3-"));
  process.chdir(dir);
  mkdirSync(join(dir, ".data"));
  server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      type Msg = { id: number; method: string };
      const parsed = JSON.parse(raw) as Msg | Msg[];
      const one = (m: Msg) => {
        if (m.method === "eth_chainId") return { jsonrpc: "2.0", id: m.id, result: "0x" + CHAIN.toString(16) };
        asked.push(m.method);
        if (m.method === "eth_getBlockByNumber" && clockUp) return { jsonrpc: "2.0", id: m.id, result: block() };
        // The registry's own walk: nothing registered here yet.
        if (m.method === "eth_call") return { jsonrpc: "2.0", id: m.id, result: "0x" + "00".repeat(32) };
        return { jsonrpc: "2.0", id: m.id, error: { code: -32000, message: "down" } };
      };
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(Array.isArray(parsed) ? parsed.map(one) : one(parsed)));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  process.env[`RPC_URL_${CHAIN}`] = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  shared = await import("@woco/shared");
  const ring = await import("../src/lib/keyring/current-ring.js");
  ring._setCurrentRingDepsForTests({ readAnchor: async () => "0x" + "00".repeat(32), readAnchorCode: async () => "0x01" });
  const routes = await import("../src/routes/events.js");
  const { primeEventCache } = await import("../src/lib/event/service.js");
  for (const [k, eventId] of Object.entries(eventIds)) {
    const end = ends[k as keyof typeof ends];
    primeEventCache(eventId, {
      v: 1, eventId, title: "Gig", description: "", imageHash: "00".repeat(32),
      startDate: "2026-01-01T00:00:00.000Z", endDate: end ? new Date(end * 1000).toISOString() : "",
      location: "Somewhere", creatorAddress: PARENT, createdAt: "2026-01-01T00:00:00.000Z",
      series: [{ seriesId: "s", name: "Standing", description: "", totalSupply: 5, swarmManifestRef: "aa".repeat(32), manifestRef: "0x" + "4d".repeat(32) }],
    } as unknown as EventFeed);
  }
  app = new Hono();
  app.route("/api/events", routes.events);
});

after(async () => {
  server?.close();
  server?.closeAllConnections?.();
  process.chdir(originalCwd);
  rmSync(dir, { recursive: true, force: true });
});

const sha256Hex = (text: string) => createHash("sha256").update(text, "utf-8").digest("hex");

async function register(which: keyof typeof eventIds, binding: unknown = signOrganiserKeyBinding(KEY, PARENT, 0)) {
  asked = [];
  const path = `/api/events/${eventIds[which]}/register-on-chain`;
  const session = Wallet.createRandom();
  const nonce = randomUUID();
  const message = {
    host: HOST, parent: OWNER.address, session: session.address, purpose: shared.SESSION_PURPOSE, nonce,
    issuedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + shared.SESSION_EXPIRY_MS).toISOString(),
    sessionProof: await session.signMessage(`${HOST}:${nonce}`),
    clientCodeHash: "0x" + "00".repeat(32),
    statement: `Authorize ${session.address} as session key for ${HOST}`,
  };
  const parentSig = await OWNER.signTypedData(shared.SESSION_DOMAIN, shared.SESSION_TYPES as unknown as Parameters<typeof TypedDataEncoder.hash>[1], message);
  const body = JSON.stringify({ seriesId: "s", organiserKeyBinding: binding });
  const ts = String(Date.now());
  const reqNonce = randomUUID();
  const resp = await app.request(path, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Session-Address": session.address,
      "X-Session-Delegation": Buffer.from(JSON.stringify({ message, parentSig })).toString("base64"),
      "X-Session-Sig": await session.signMessage(["woco-session-v1", "POST", path, ts, reqNonce, sha256Hex(body)].join("\n")),
      "X-Session-Nonce": reqNonce,
      "X-Session-Timestamp": ts,
    },
    body,
  });
  return { status: resp.status, json: (await resp.json()) as { error?: string; message?: string } };
}

/** What the sponsor asks the chain on the way to sending. */
const SENDING = ["eth_getTransactionCount", "eth_estimateGas", "eth_sendRawTransaction"];

test("an event that has ended, ends too far ahead, or has no end: refused, never raised to an hour from now", async () => {
  for (const [which, status, error] of [["over", 409, "event_ended"], ["far", 409, "event_end_too_far"], ["none", 400, "event_end_missing"]] as const) {
    const r = await register(which);
    assert.deepEqual([r.status, r.json.error], [status, error], which);
    assert.ok(r.json.message, which);
    assert.ok(!SENDING.some((m) => asked.includes(m)), which);
  }
});

/** ethers answers a repeated read itself for 250 ms. */
const cacheGone = () => new Promise((r) => setTimeout(r, 300));

test("a clock that cannot be read refuses with another try, and sends nothing", async () => {
  clockUp = false;
  await cacheGone();
  try {
    const r = await register("good");
    assert.deepEqual([r.status, r.json.error], [503, "event_end_unavailable"]);
  } finally {
    clockUp = true;
    await cacheGone();
  }
});

test("the organiser key is still asked for, and proved", async () => {
  const missing = await register("good", null);
  assert.deepEqual([missing.status, missing.json.error], [409, "organiser_key_required"]);
  const other = await register("good", signOrganiserKeyBinding(KEY, "0x" + "2b".repeat(20), 0));
  assert.deepEqual([other.status, other.json.error], [400, "organiser_key_invalid"]);
});

test("a proved key still has to pass the one-key rule: a wallet is no account of ours, so nothing is sent", async () => {
  const r = await register("good");
  assert.deepEqual([r.status, r.json.error], [409, "organiser_not_account"]);
  assert.ok(!SENDING.some((m) => asked.includes(m)), `the chain was asked for ${asked.join()}`);
});

test("the owner's signature reaches the rule as it was sent", () => {
  // A source scan: this file's session is a wallet's, which the rule refuses before it reads the signature.
  const src = readFileSync(new URL("../src/routes/events.ts", import.meta.url), "utf-8");
  assert.match(src, /ownerSig: \(body\.organiserKeyBinding as \{ ownerSig\?: unknown \}\)\.ownerSig,/);
  assert.match(src, /registerUnderAccountKey\(\{ target, organiser: parentAddress, parentKind: c\.get\("parentKind"\), \.\.\.organiserKey \}, send\)/);
});

test("on version 2 the same request goes on to the chain: no such rule there", async () => {
  process.env[`WOCO_EVENT_VERSION_${CHAIN}`] = "ledger2";
  try {
    const r = await register("over");
    assert.notEqual(r.json.error, "organiser_not_account");
    assert.notEqual(r.json.error, "event_ended");
    assert.ok(asked.includes("eth_getTransactionCount"), "the registration was not attempted");
  } finally {
    process.env[`WOCO_EVENT_VERSION_${CHAIN}`] = "ledger3";
  }
});
