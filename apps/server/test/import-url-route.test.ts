/**
 * `POST /api/events/import-url`, the real route: internal addresses are refused and each account is limited.
 *
 * MUTATION: call `fetch` in the route instead of `fetchPublicPage`, or drop the limiter, and a case goes red.
 */
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { TypedDataEncoder, Wallet } from "ethers";
import { enableFeature } from "./helpers/features.js";

enableFeature("walletLoginAllowed");

const HOST = "test.woco.local";
const PATH = "/api/events/import-url";
let app: Hono;
let shared: typeof import("@woco/shared");

before(async () => {
  process.env.BEE_URL = "http://127.0.0.1:9";
  process.env.POSTAGE_BATCH_ID = "aa".repeat(32);
  process.env.ALLOWED_HOSTS = HOST;
  process.env.EMAIL_HASH_SECRET = "test-secret-import-url";
  process.env.FEED_PRIVATE_KEY = Wallet.createRandom().privateKey;
  const dir = mkdtempSync(join(tmpdir(), "woco-import-url-"));
  process.chdir(dir);
  mkdirSync(join(dir, ".data"));
  shared = await import("@woco/shared");
  const { events } = await import("../src/routes/events.js");
  app = new Hono();
  app.route("/api/events", events);
});

async function importUrl(url: unknown, parent = Wallet.createRandom()): Promise<{ status: number; error: string }> {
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
  const text = JSON.stringify({ url });
  const ts = String(Date.now());
  const n2 = randomUUID();
  const challenge = ["woco-session-v1", "POST", PATH, ts, n2, createHash("sha256").update(text).digest("hex")].join("\n");
  const resp = await app.request(PATH, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Session-Address": session.address,
      "X-Session-Delegation": Buffer.from(JSON.stringify({ message, parentSig })).toString("base64"),
      "X-Session-Sig": await session.signMessage(challenge),
      "X-Session-Nonce": n2,
      "X-Session-Timestamp": ts,
    },
    body: text,
  });
  const json = (await resp.json()) as { error?: string };
  return { status: resp.status, error: json.error ?? "" };
}

test("an address on our own network is refused", async () => {
  for (const url of ["http://169.254.169.254/", "http://bee-node:1633/", "http://localhost./", "http://[::1]/", "http://127.0.0.2/"]) {
    assert.deepEqual(await importUrl(url), { status: 400, error: "No public web page was found at that address" }, url);
  }
});

test("what is not a web address is refused", async () => {
  for (const url of [undefined, 7, "", "  "]) assert.equal((await importUrl(url)).error, "url is required");
  for (const url of ["not a url", `https://woco-net.com/${"a".repeat(2048)}`]) assert.equal((await importUrl(url)).error, "Invalid URL");
  assert.equal((await importUrl("ftp://woco-net.com/")).status, 400);
});

test("one account can import ten times a minute; another is not held up by it", async () => {
  const parent = Wallet.createRandom();
  for (let i = 0; i < 10; i++) assert.equal((await importUrl("http://127.0.0.2/", parent)).status, 400);
  assert.equal((await importUrl("http://127.0.0.2/", parent)).status, 429);
  assert.equal((await importUrl("http://127.0.0.2/")).status, 400);
});
