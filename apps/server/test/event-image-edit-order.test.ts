/**
 * An event image edit stores nothing until the caller is known to own the event: it used to
 * store and list the bytes on our gateway first, so anyone signed in could have any 8 MB stored
 * under a made-up event id. Bytes our gateway would serve as a page are refused outright.
 *
 * Runs the real route against a fake bee and a fake gateway proxy that records what it lists.
 *
 * MUTATION: store the image before the owner check, or drop the page check, and a case goes red.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { TypedDataEncoder, Wallet } from "ethers";
import { enableFeature } from "./helpers/features.js";
import { startFakeBee, type FakeBee } from "./helpers/fake-bee.js";

enableFeature("walletLoginAllowed");

const HOST = "test.woco.local";
const listed: string[] = [];
let proxy: Server;
let bee: FakeBee;
let app: Hono;
let shared: typeof import("@woco/shared");
let mantaray: typeof import("@woco/shared/swarm/mantaray");
let setStripeAccount: typeof import("../src/lib/stripe/accounts.js").setStripeAccount;

before(async () => {
  proxy = createServer((req, res) => {
    const parts: Buffer[] = [];
    req.on("data", (c: Buffer) => parts.push(c));
    req.on("end", () => {
      if (req.url === "/admin/whitelist") listed.push(...(JSON.parse(Buffer.concat(parts).toString()) as { hashes: string[] }).hashes);
      res.writeHead(200, { "content-type": "application/json" }).end("{}");
    });
  });
  await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", () => r()));
  bee = await startFakeBee();
  process.env.BEE_URL = bee.url;
  process.env.PROXY_URL = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
  process.env.UPLOAD_SECRET = "test-upload-secret";
  process.env.POSTAGE_BATCH_ID = "aa".repeat(32);
  process.env.ETHERNA_GATEWAY_URL = "http://127.0.0.1:9";
  process.env.ETHERNA_TOKEN_ENDPOINT = "http://127.0.0.1:9/token";
  process.env.ALLOWED_HOSTS = HOST;
  process.env.EMAIL_HASH_SECRET = "test-secret-event-image";
  process.env.FEED_PRIVATE_KEY = Wallet.createRandom().privateKey;
  delete process.env.STRIPE_SECRET_KEY;
  const dir = mkdtempSync(join(tmpdir(), "woco-event-image-"));
  process.chdir(dir);
  mkdirSync(join(dir, ".data"));
  shared = await import("@woco/shared");
  mantaray = await import("@woco/shared/swarm/mantaray");
  ({ setStripeAccount } = await import("../src/lib/stripe/accounts.js"));
  const { events } = await import("../src/routes/events.js");
  app = new Hono();
  app.route("/api/events", events);
});

after(async () => {
  await bee.close();
  proxy.close();
});

/** Signed by `parent`, a Stripe-verified organiser unless `verified` is false. */
async function post(path: string, body: unknown, parent = Wallet.createRandom(), verified = true): Promise<{ status: number; error: string; code?: string; imageHash?: string }> {
  if (verified) setStripeAccount(parent.address.toLowerCase(), `acct_${randomUUID().slice(0, 8)}`, true);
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
  const text = JSON.stringify(body);
  const ts = String(Date.now());
  const n2 = randomUUID();
  const challenge = ["woco-session-v1", "POST", path, ts, n2, createHash("sha256").update(text).digest("hex")].join("\n");
  const resp = await app.request(path, {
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
  const json = (await resp.json().catch(() => ({}))) as { error?: unknown; code?: string; data?: { eventFeed?: { imageHash?: string } } };
  return { status: resp.status, error: String(json.error ?? ""), code: json.code, imageHash: json.data?.eventFeed?.imageHash };
}

test("an image from an account that is not a verified organiser is refused, and nothing stored", async () => {
  const picture = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from("unverified ".repeat(8))]);
  const [blobs, lists] = [bee.blobs.size, listed.length];
  const r = await post(`/api/events/no-such-event-${randomUUID()}/update-meta`, { image: picture.toString("base64") }, Wallet.createRandom(), false);
  assert.equal(r.status, 403, r.error);
  assert.equal(r.code, "STRIPE_VERIFICATION_REQUIRED");
  assert.equal(bee.blobs.size, blobs);
  assert.equal(listed.length, lists);
});

test("an image for an event a verified organiser does not own is never stored or listed", async () => {
  const picture = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from("any bytes at all ".repeat(8))]);
  const [blobs, lists] = [bee.blobs.size, listed.length];
  const r = await post(`/api/events/no-such-event-${randomUUID()}/update-meta`, { image: picture.toString("base64") });
  assert.equal(r.status, 404, r.error);
  assert.equal(bee.blobs.size, blobs, "nothing reached our bee");
  assert.equal(listed.length, lists, "nothing was listed on the gateway");
});

test("the event's own organiser still changes its image: stored, listed, and named in the feed", async () => {
  const { writeFeedPage, encodeJsonFeed } = await import("../src/lib/swarm/feeds.js");
  const { topicEvent } = await import("../src/lib/swarm/topics.js");
  const organiser = Wallet.createRandom();
  const eventId = `evt-own-${randomUUID()}`;
  // A platform-written (legacy) event feed: the one basis this test can write without a client signer.
  await writeFeedPage(topicEvent(eventId), encodeJsonFeed({
    eventId,
    title: "Test Night",
    description: "",
    startDate: "2099-01-01T00:00:00.000Z",
    endDate: "2099-01-02T00:00:00.000Z",
    location: "The Venue",
    geo: { lat: 52.2, lng: -0.9 },
    creatorAddress: organiser.address.toLowerCase(),
    series: [],
    createdAt: new Date().toISOString(),
  }));
  const [blobs, lists] = [bee.blobs.size, listed.length];
  const picture = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from("the organiser's new cover ".repeat(8))]);
  const r = await post(`/api/events/${eventId}/update-meta`, { image: picture.toString("base64") }, organiser);
  assert.equal(r.status, 200, r.error);
  assert.equal(bee.blobs.size, blobs + 1, "the image reached our bee");
  assert.ok([...bee.blobs.values()].some((b) => Buffer.from(b).equals(picture)));
  assert.equal(listed.length, lists + 1, "and was listed on the gateway");
  assert.equal(r.imageHash, listed.at(-1), "the feed names what was listed");
});

test("an image our gateway would serve as a page is refused before anything else", async () => {
  const fork = mantaray.encodeMantarayFork({ type: 2 | 16, prefix: "index.html", ref: "ab".repeat(32), metadata: { "Content-Type": "text/html" } });
  const page = mantaray.encodeMantarayNode(null, [fork]);
  const [blobs, lists] = [bee.blobs.size, listed.length];
  const r = await post(`/api/events/no-such-event-${randomUUID()}/update-meta`, { image: Buffer.from(page).toString("base64") });
  assert.equal(r.status, 400);
  assert.match(r.error, /isn't a picture/);
  assert.equal(bee.blobs.size, blobs);
  assert.equal(listed.length, lists);
});
