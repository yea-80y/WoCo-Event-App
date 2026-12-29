/**
 * The recovery code's door-kind record through the real relay route (two doors PR 3; plan check 12-29 "Also owed").
 *
 * The chunk is owned by the CODE's owner key, sent under a session that key never signed - the person's own passkey
 * session. The relay binds a chunk to its owner's signature and never to the session (soc-upload.ts), which is what
 * lets this work with no server change; a later "owner must be the session's account" check would break it, and this
 * is where that shows. The record reuses the recovery envelope's feed row, so it goes where that goes: Etherna.
 *
 * Bee, Etherna and the proxy are a stubbed `fetch`.
 */
import { test, before, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { TypedDataEncoder, Wallet } from "ethers";
import { PrivateKey } from "@ethersphere/bee-js";
import { ETHERNA_GATEWAY_URL, FEED_FAMILY_STORES, calculateCacAddress, calculateSocAddress, encodeSpan } from "@woco/shared";
import { recoveryCodeDoorKeys } from "@woco/shared/crypto/recovery-code";
import { doorKindRecordBytes, doorKindSocIdentifier } from "@woco/shared/keyring/door-kind";
import { enableFeature } from "./helpers/features.js";

enableFeature("walletLoginAllowed");

const HOST = "test.woco.local";
const BEE = "http://bee.test";
const ETH = "http://etherna.test";
const PROXY = "http://proxy.test";

process.env.POSTAGE_BATCH_ID = "ab".repeat(32);
process.env.ETHERNA_PLATFORM_BATCH = "cd".repeat(32);
process.env.ETHERNA_GATEWAY_URL = ETH;
process.env.ETHERNA_TOKEN_ENDPOINT = `${ETH}/token`;
process.env.ETHERNA_ENABLED = "true";
process.env.ETHERNA_API_KEY = "id.secret";
process.env.BEE_URL = BEE;
process.env.PROXY_URL = PROXY;
process.env.UPLOAD_SECRET = "s";
process.env.ALLOWED_HOSTS = HOST;
process.env.EMAIL_HASH_SECRET = "test-secret-door-kind-relay";
delete process.env.ETHERNA_FAILOVER;

const calls: Array<{ url: string; method: string; body: string }> = [];
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input);
  const method = init?.method ?? "GET";
  const raw = init?.body;
  const body = raw instanceof Uint8Array ? Buffer.from(raw).toString("hex") : typeof raw === "string" ? raw : "";
  calls.push({ url, method, body });
  if (url === `${ETH}/token`) return new Response(JSON.stringify({ access_token: "t", expires_in: 3600 }), { status: 200 });
  if (url === `${PROXY}/admin/whitelist`) return new Response("{}", { status: 200 });
  if (url.startsWith(`${ETH}/soc/`)) return new Response("{}", { status: 201 });
  if (url.startsWith(`${ETH}/api/v0.3/resources/`)) return new Response(null, { status: 200 });
  throw new Error(`unexpected fetch ${method} ${url}`);
}) as typeof fetch;

let app: Hono;
let shared: typeof import("@woco/shared");
let originalCwd: string;

before(async () => {
  originalCwd = process.cwd();
  process.chdir(mkdtempSync(join(tmpdir(), "woco-door-kind-relay-")));
  shared = await import("@woco/shared");
  const { swarmRoutes } = await import("../src/routes/swarm.js");
  app = new Hono();
  app.route("/api/swarm", swarmRoutes);
});

after(() => {
  process.chdir(originalCwd);
  globalThis.fetch = realFetch;
});

beforeEach(() => {
  calls.length = 0;
});

const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
const sha256Hex = (text: string) => createHash("sha256").update(text, "utf-8").digest("hex");

const PARENT = "0x" + "a7".repeat(20);
const DOOR = recoveryCodeDoorKeys(new Uint8Array(20).fill(9));

/** The record as the app writes it: version 0 at the code's owner key, signed by that key. */
function doorKindChunk(signerHex: string, claimedOwner?: string) {
  const signer = new PrivateKey(signerHex);
  const payload = doorKindRecordBytes(PARENT);
  const span = encodeSpan(payload.length);
  const identifier = doorKindSocIdentifier();
  const sig = (signer.sign(new Uint8Array([...identifier, ...calculateCacAddress(span, payload)])) as unknown as {
    toUint8Array(): Uint8Array;
  }).toUint8Array();
  const owner = claimedOwner ?? signer.publicKey().address().toHex().replace(/^0x/, "").toLowerCase();
  return {
    body: { owner, identifier: hex(identifier), signature: hex(sig), span: hex(span), payload: hex(payload) },
    address: hex(calculateSocAddress(identifier, new Uint8Array(Buffer.from(owner, "hex")))),
  };
}

/** A signed relay request from a fresh account's session: neither the account nor the session is the code's key. */
async function relay(body: Record<string, string>) {
  const parent = Wallet.createRandom();
  const session = Wallet.createRandom();
  const nonce = randomUUID();
  const message = {
    host: HOST,
    parent: parent.address,
    session: session.address,
    purpose: shared.SESSION_PURPOSE,
    nonce,
    issuedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + shared.SESSION_EXPIRY_MS).toISOString(),
    sessionProof: await session.signMessage(`${HOST}:${nonce}`),
    clientCodeHash: "0x" + "00".repeat(32),
    statement: `Authorize ${session.address} as session key for ${HOST}`,
  };
  const parentSig = await parent.signTypedData(
    shared.SESSION_DOMAIN,
    shared.SESSION_TYPES as unknown as Parameters<typeof TypedDataEncoder.hash>[1],
    message,
  );
  const path = "/api/swarm/soc";
  const text = JSON.stringify({ ...body, gatewayUrl: ETHERNA_GATEWAY_URL });
  const timestamp = String(Date.now());
  const requestNonce = randomUUID();
  const challenge = ["woco-session-v1", "POST", path, timestamp, requestNonce, sha256Hex(text)].join("\n");
  const resp = await app.request(path, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Session-Address": session.address,
      "X-Session-Delegation": Buffer.from(JSON.stringify({ message, parentSig }), "utf-8").toString("base64"),
      "X-Session-Sig": await session.signMessage(challenge),
      "X-Session-Nonce": requestNonce,
      "X-Session-Timestamp": timestamp,
    },
    body: text,
  });
  return { status: resp.status, json: (await resp.json()) as Record<string, unknown> };
}

const socPosts = () => calls.filter((c) => c.method === "POST" && c.url.includes("/soc/"));

test("the relay stores a record owned by the code's key under another key's session, unlock or not", async () => {
  const ownerKey = new PrivateKey(hex(DOOR.ownerKey));
  const chunk = doorKindChunk(hex(DOOR.ownerKey));
  const r = await relay(chunk.body);
  assert.equal(r.status, 200, JSON.stringify(r.json));
  const data = r.json.data as { owner: string; address: string };
  assert.equal(data.address, chunk.address);
  assert.equal(data.owner, ownerKey.publicKey().address().toHex().replace(/^0x/, "").toLowerCase());
  // Sent once, to the store the recovery envelope lives on (the reused feed row), and listed for our gateway first.
  assert.equal(FEED_FAMILY_STORES.recoveryPortability, "etherna");
  const posts = socPosts();
  assert.equal(posts.length, 1);
  assert.ok(posts[0]!.url.startsWith(`${ETH}/soc/${data.owner}/${hex(doorKindSocIdentifier())}`), posts[0]!.url);
  const listed = calls.findIndex((c) => c.url === `${PROXY}/admin/whitelist` && c.body.includes(chunk.address));
  assert.ok(listed >= 0 && listed < calls.indexOf(posts[0]!), "whitelisted before it is stored");
});

test("only the code's key can write its record: another key naming that owner is refused, nothing stored", async () => {
  const codeOwner = new PrivateKey(hex(DOOR.ownerKey)).publicKey().address().toHex().replace(/^0x/, "").toLowerCase();
  const forged = doorKindChunk("0x" + "42".repeat(32), codeOwner);
  const r = await relay(forged.body);
  assert.equal(r.status, 400, JSON.stringify(r.json));
  assert.equal(socPosts().length, 0);
});
