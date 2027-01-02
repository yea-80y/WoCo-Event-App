/**
 * Uploads that our gateway would serve as a page are refused at the two routes that take
 * arbitrary bytes from any unlocked account: the avatar and the raw bytes relay. Our gateway
 * serves `/bzz` for any whitelisted root and checks the root alone,
 * so a manifest stored as an "avatar" was a page on the gateway's shared origin.
 *
 * `servesAsPage` is checked against bee-js's own manifest reader (an implementation we did not
 * write) on keyed nodes, and against bee 2.8.3's rule for both versions (bee-js reads v0.2 only).
 *
 * MUTATION: drop either route check, the key XOR, either version hash, or the 64-byte floor,
 * and a case goes red. So does letting a page through for the wrong account, or one no deploy stored,
 * or letting a built page skip the whole-chunk check.
 */

import { test, before } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { TypedDataEncoder, Wallet, keccak256, toUtf8Bytes } from "ethers";
import { MantarayNode } from "@ethersphere/bee-js";
import { enableFeature } from "./helpers/features.js";

enableFeature("walletLoginAllowed");

const DEAD = "http://127.0.0.1:9";
const HOST = "test.woco.local";

process.env.POSTAGE_BATCH_ID = "aa".repeat(32);
process.env.ETHERNA_GATEWAY_URL = DEAD;
process.env.ETHERNA_TOKEN_ENDPOINT = `${DEAD}/token`;
process.env.BEE_URL = DEAD;
process.env.PROXY_URL = DEAD;
process.env.ALLOWED_HOSTS = HOST;
process.env.EMAIL_HASH_SECRET = "test-secret-page-shaped";
delete process.env.ATTENDEE_GATE_DISABLED;
delete process.env.STRIPE_SECRET_KEY;

let app: Hono;
let servesAsPage: typeof import("../src/lib/swarm/page-shaped.js").servesAsPage;
let isAvatarPicture: typeof import("../src/lib/profile/avatar-picture.js").isAvatarPicture;
let encodeMantarayNode: typeof import("@woco/shared/swarm/mantaray").encodeMantarayNode;
let encodeMantarayFork: typeof import("@woco/shared/swarm/mantaray").encodeMantarayFork;
let setStripeAccount: typeof import("../src/lib/stripe/accounts.js").setStripeAccount;
let SESSION_DOMAIN: typeof import("@woco/shared").SESSION_DOMAIN;
let SESSION_TYPES: typeof import("@woco/shared").SESSION_TYPES;
let SESSION_PURPOSE: typeof import("@woco/shared").SESSION_PURPOSE;
let SESSION_EXPIRY_MS: typeof import("@woco/shared").SESSION_EXPIRY_MS;

before(async () => {
  const dir = mkdtempSync(join(tmpdir(), "woco-page-shaped-"));
  process.chdir(dir);
  mkdirSync(join(dir, ".data"));
  ({ servesAsPage } = await import("../src/lib/swarm/page-shaped.js"));
  ({ isAvatarPicture } = await import("../src/lib/profile/avatar-picture.js"));
  ({ encodeMantarayNode, encodeMantarayFork } = await import("@woco/shared/swarm/mantaray"));
  ({ setStripeAccount } = await import("../src/lib/stripe/accounts.js"));
  ({ SESSION_DOMAIN, SESSION_TYPES, SESSION_PURPOSE, SESSION_EXPIRY_MS } = await import("@woco/shared"));
  const { swarmRoutes } = await import("../src/routes/swarm.js");
  const { profiles } = await import("../src/routes/profiles.js");
  app = new Hono();
  app.route("/api/swarm", swarmRoutes);
  app.route("/api/profile", profiles);
});

// ── Pages, as bee reads them ───────────────────────────────────────────────

/** Bee's version hash for `version`: keccak256 of its name, first 31 bytes, derived here. */
const versionHash = (version: string) => Buffer.from(keccak256(toUtf8Bytes(version)).slice(2, 64), "hex");

/** A one-file website root, laid out as bee writes it (zero key, v0.2). */
function siteRoot(): Uint8Array {
  const fork = encodeMantarayFork({ type: 2 | 16, prefix: "index.html", ref: "ab".repeat(32), metadata: { "Content-Type": "text/html" } });
  return encodeMantarayNode(null, [fork]);
}

/** The same node under a key: bytes 32 on are XORed with bytes 0-31, block by block. */
function keyed(node: Uint8Array, key: Uint8Array): Uint8Array {
  const out = new Uint8Array(node);
  out.set(key, 0);
  for (let i = 32; i < out.length; i++) out[i] = node[i]! ^ key[(i - 32) % 32]!;
  return out;
}

/** The same node with the v0.1 version hash, zero key. */
function v01Root(): Uint8Array {
  const node = siteRoot();
  node.set(versionHash("mantaray:0.1"), 32);
  return node;
}

test("the shared encoder writes bee's v0.2 hash, so the root above is a real one", () => {
  assert.deepEqual(Buffer.from(siteRoot().subarray(32, 63)), versionHash("mantaray:0.2"));
});

test("a website root reads as a page, with and without a key, in both versions", () => {
  assert.equal(servesAsPage(siteRoot()), true);
  assert.equal(servesAsPage(v01Root()), true);
  for (let n = 0; n < 20; n++) {
    const key = randomBytes(32);
    assert.equal(servesAsPage(keyed(siteRoot(), key)), true, "keyed v0.2");
    assert.equal(servesAsPage(keyed(v01Root(), key)), true, "keyed v0.1");
  }
});

test("agrees with bee-js's own reader on keyed nodes and near misses", () => {
  const self = new Uint8Array(32);
  const beeJsReads = (data: Uint8Array) => {
    try { MantarayNode.unmarshalFromData(data, self); return true; } catch { return false; }
  };
  for (let n = 0; n < 50; n++) {
    const good = keyed(siteRoot(), randomBytes(32));
    assert.equal(beeJsReads(good), true, "bee-js reads it");
    assert.equal(servesAsPage(good), true);
    // One version-hash byte off, after the key: neither reads it.
    const off = new Uint8Array(good);
    const at = 32 + (n % 31);
    off[at] = off[at]! ^ 0x01;
    assert.equal(beeJsReads(off), false, "bee-js refuses it");
    assert.equal(servesAsPage(off), false, `byte ${at} off`);
  }
});

test("each version-hash byte counts, the 32nd does not, and under 64 bytes is never a node", () => {
  for (const make of [siteRoot, v01Root]) {
    for (let i = 32; i < 63; i++) {
      const node = make();
      node[i] = node[i]! ^ 0x80;
      assert.equal(servesAsPage(node), false, `byte ${i}`);
    }
    const node = make();
    node[63] = node[63]! ^ 0xff; // bee compares 31 bytes; byte 63 is the ref size
    assert.equal(servesAsPage(node), true);
    assert.equal(servesAsPage(make().subarray(0, 63)), false, "63 bytes");
    assert.equal(servesAsPage(make().subarray(0, 64)), true, "64 bytes");
  }
  assert.equal(servesAsPage(new Uint8Array(0)), false);
  assert.equal(servesAsPage(randomBytes(4096)), false);
});

// ── Pictures ───────────────────────────────────────────────────────────────

const JPEG = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, ...randomBytes(200)]);
const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...randomBytes(200)]);
const WEBP = Uint8Array.from([...Buffer.from("RIFF"), 1, 2, 3, 4, ...Buffer.from("WEBP"), ...randomBytes(200)]);
const HTML = Uint8Array.from(Buffer.from("<!doctype html><script>alert(1)</script>"));

test("a picture is a JPEG, PNG or WebP start, nothing else", () => {
  for (const ok of [JPEG, PNG, WEBP]) assert.equal(isAvatarPicture(ok), true);
  const wave = Uint8Array.from([...Buffer.from("RIFF"), 1, 2, 3, 4, ...Buffer.from("WAVE")]);
  const pngOff = new Uint8Array(PNG); pngOff[7] = 0x0b;
  const jpegOff = new Uint8Array(JPEG); jpegOff[2] = 0xfe;
  for (const no of [HTML, wave, pngOff, jpegOff, new Uint8Array(0), Uint8Array.from([0xff, 0xd8])]) {
    assert.equal(isAvatarPicture(no), false);
  }
});

/** A JPEG start whose bytes bee also reads as a manifest: the key is free, so it can be. */
function jpegPage(): Uint8Array {
  const key = new Uint8Array(randomBytes(32));
  key.set([0xff, 0xd8, 0xff, 0xe0], 0);
  return keyed(siteRoot(), key);
}

// ── The routes ─────────────────────────────────────────────────────────────

const sha256Hex = (text: string) => createHash("sha256").update(text, "utf-8").digest("hex");

async function verifiedAccount() {
  const parent = Wallet.createRandom();
  const session = Wallet.createRandom();
  const nonce = randomUUID();
  const message = {
    host: HOST,
    parent: parent.address,
    session: session.address,
    purpose: SESSION_PURPOSE,
    nonce,
    issuedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + SESSION_EXPIRY_MS).toISOString(),
    sessionProof: await session.signMessage(`${HOST}:${nonce}`),
    clientCodeHash: "0x" + "00".repeat(32),
    statement: `Authorize ${session.address} as session key for ${HOST}`,
  };
  const parentSig = await parent.signTypedData(
    SESSION_DOMAIN,
    SESSION_TYPES as unknown as Parameters<typeof TypedDataEncoder.hash>[1],
    message,
  );
  // Stripe-verified: past the attendee unlock both routes ask for.
  setStripeAccount(parent.address.toLowerCase(), `acct_${randomUUID().slice(0, 8)}`, true);
  return { parent: parent.address, session, delegation: { message, parentSig } };
}

async function post(path: string, body: unknown, as?: Awaited<ReturnType<typeof verifiedAccount>>): Promise<{ status: number; error: string }> {
  const a = as ?? (await verifiedAccount());
  const text = JSON.stringify(body);
  const timestamp = String(Date.now());
  const nonce = randomUUID();
  const challenge = ["woco-session-v1", "POST", path, timestamp, nonce, sha256Hex(text)].join("\n");
  const resp = await app.request(path, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Session-Address": a.session.address,
      "X-Session-Delegation": Buffer.from(JSON.stringify(a.delegation), "utf-8").toString("base64"),
      "X-Session-Sig": await a.session.signMessage(challenge),
      "X-Session-Nonce": nonce,
      "X-Session-Timestamp": timestamp,
    },
    body: text,
  });
  const json = (await resp.json().catch(() => ({}))) as { error?: unknown };
  return { status: resp.status, error: String(json.error ?? "") };
}

const b64 = (b: Uint8Array) => Buffer.from(b).toString("base64");
const NOT_A_PICTURE = /isn't a picture/;
const A_PAGE = /would be served as a website/;

test("the avatar route refuses a page, a polyglot and a non-picture; a picture goes on to storage", async () => {
  for (const bad of [siteRoot(), keyed(siteRoot(), randomBytes(32)), jpegPage(), HTML]) {
    const r = await post("/api/profile/avatar", { image: b64(bad) });
    assert.equal(r.status, 400);
    assert.match(r.error, NOT_A_PICTURE);
  }
  assert.equal(isAvatarPicture(jpegPage()), true, "the polyglot passes the start check alone");
  // A data URL, as the app sends it. Storage is a dead host here, so it fails later, not on this.
  const ok = await post("/api/profile/avatar", { image: `data:image/jpeg;base64,${b64(JPEG)}`, clientOwned: true });
  assert.doesNotMatch(ok.error, NOT_A_PICTURE);
  assert.notEqual(ok.status, 400);
});

test("the SOC relay refuses a payload bee could serve as a page, before anything else is checked", async () => {
  const soc = (payload: Uint8Array) => ({
    owner: "0x" + "11".repeat(20),
    identifier: "22".repeat(32),
    signature: "33".repeat(65),
    span: "0000000000000000",
    payload: Buffer.from(payload).toString("hex"),
  });
  for (const bad of [siteRoot(), keyed(v01Root(), randomBytes(32))]) {
    const r = await post("/api/swarm/soc", soc(bad));
    assert.equal(r.status, 400);
    assert.match(r.error, /would be served as a website/);
  }
  const prefixed = await post("/api/swarm/soc", { ...soc(siteRoot()), payload: "0x" + Buffer.from(siteRoot()).toString("hex") });
  assert.match(prefixed.error, /would be served as a website/, "a 0x prefix changes nothing");
  // The SOC itself read as a node (its first 8 bytes taken as the span): identifier bytes 8-31,
  // then the signature, the span and the payload carry the node; the payload alone does not.
  const node = keyed(siteRoot(), randomBytes(32));
  const whole = {
    owner: "0x" + "11".repeat(20),
    identifier: Buffer.concat([randomBytes(8), node.subarray(0, 24)]).toString("hex"),
    signature: Buffer.from(node.subarray(24, 89)).toString("hex"),
    span: Buffer.from(node.subarray(89, 97)).toString("hex"),
    payload: Buffer.from(node.subarray(97)).toString("hex"),
  };
  assert.equal(servesAsPage(node.subarray(97)), false, "the payload alone is no page");
  const asSoc = await post("/api/swarm/soc", whole);
  assert.equal(asSoc.status, 400);
  assert.match(asSoc.error, /would be served as a website/);
  // A JSON payload, as WoCo writes them, gets past this check (and stops later, on the made-up signature).
  const json = await post("/api/swarm/soc", soc(Buffer.from(JSON.stringify({ format: "woco.profile.v1", name: "x" }))));
  assert.doesNotMatch(json.error, /would be served as a website/);
});

test("the SOC relay takes the root of a page this server built for the same account, and no other page", async () => {
  const { recordUpload } = await import("../src/lib/swarm/storage-ledger.js");
  const { mantarayNodeAddress } = await import("@woco/shared/swarm/mantaray");
  const root = siteRoot(), other = v01Root();
  const soc = (payload: Uint8Array) => ({ owner: "0x" + "11".repeat(20), identifier: "22".repeat(32), signature: "33".repeat(65), span: "0000000000000000", payload: Buffer.from(payload).toString("hex") });
  const record = (who: string, kind: string, node: Uint8Array) => recordUpload(who, { ref: mantarayNodeAddress(node), bytes: 1, kind, batchId: "aa".repeat(32), target: "etherna" });
  const [owner, stranger, uploader] = [await verifiedAccount(), await verifiedAccount(), await verifiedAccount()];
  for (const kind of ["site-deploy", "event-site-deploy"]) {
    const who = await verifiedAccount();
    record(who.parent, kind, root);
    // Past this check, and stopped later on the made-up signature.
    assert.doesNotMatch((await post("/api/swarm/soc", soc(root), who)).error, A_PAGE, kind);
  }
  record(owner.parent, "site-deploy", root);
  assert.match((await post("/api/swarm/soc", soc(root), stranger)).error, A_PAGE, "another account's page");
  assert.match((await post("/api/swarm/soc", soc(other), owner)).error, A_PAGE, "a page no deploy stored");
  const altered = new Uint8Array(root);
  altered[altered.length - 1]! ^= 1;
  assert.equal(servesAsPage(altered), true);
  assert.match((await post("/api/swarm/soc", soc(altered), owner)).error, A_PAGE, "one byte off the page that was stored");
  record(uploader.parent, "site-image", root);
  assert.match((await post("/api/swarm/soc", soc(root), uploader)).error, A_PAGE, "an upload that is no deploy");
  // The raw bytes relay has no such step to finish: it takes no page at all.
  assert.match((await post("/api/swarm/bytes", { dataB64: b64(root) }, owner)).error, A_PAGE);
});

test("a page's update is taken for the build it was last handed out for, however late the other's signature", async () => {
  const { recordUpload } = await import("../src/lib/swarm/storage-ledger.js");
  const { mantarayNodeAddress } = await import("@woco/shared/swarm/mantaray");
  const { beeFeedUpdateIdentifier } = await import("@woco/shared");
  const { beginDeploy, updateAddress, updateTaken } = await import("../src/lib/site/deploy-guard.js");
  const who = await verifiedAccount();
  const [older, newer] = [siteRoot(), v01Root()];
  for (const root of [older, newer]) recordUpload(who.parent, { ref: mantarayNodeAddress(root), bytes: 1, kind: "site-deploy", batchId: "aa".repeat(32), target: "etherna" });
  const owner = "0x" + "11".repeat(20);
  const at = (index: number) => ({ owner, topic: "late", index });
  const handOut = (root: Uint8Array, key: string) =>
    beginDeploy(key)!({ ...at(3), build: { manifest: "ab".repeat(32), latestRef: mantarayNodeAddress(root), words: "", dest: "etherna" } });
  const sign = (root: Uint8Array, index = 3) => {
    const span = Buffer.alloc(8);
    span.writeUInt32LE(root.length, 0);
    return post("/api/swarm/soc", { owner, identifier: Buffer.from(beeFeedUpdateIdentifier("late", index)).toString("hex"), signature: "33".repeat(65), span: span.toString("hex"), payload: Buffer.from(root).toString("hex") }, who);
  };
  /** Past this check, and stopped later on the made-up signature. */
  const taken = async (r: ReturnType<typeof sign>) => assert.match((await r).error, /signature/i);
  const SINCE = { status: 409, error: "This page was published again meanwhile, in another tab or on another device, so this version did not go out. Publish again to put it online." };

  handOut(older, "late:1");
  await taken(sign(older));
  handOut(newer, "late:2");
  assert.deepEqual(await sign(older), SINCE, "before the newer one is signed");
  await taken(sign(newer));
  assert.ok(updateTaken(updateAddress(at(3))));
  assert.deepEqual(await sign(older), SINCE, "and after it is stored");
  await taken(sign(newer)); // sent once more
  await taken(sign(older, 4)); // nothing was handed out there: as after a restart
});

test("a page this server built does not carry a chunk that reads as a page as a whole", async () => {
  const { recordUpload } = await import("../src/lib/swarm/storage-ledger.js");
  const { mantarayNodeAddress } = await import("@woco/shared/swarm/mantaray");
  const owner = await verifiedAccount();
  const root = siteRoot();
  recordUpload(owner.parent, { ref: mantarayNodeAddress(root), bytes: 1, kind: "site-deploy", batchId: "aa".repeat(32), target: "etherna" });
  // The chunk as bee reads it: identifier bytes 8-31, signature, span, payload. Its bytes 0-31 are
  // a free key, and bytes 32-62 (in the signature) are made the version hash under that key.
  const key = randomBytes(32);
  const hash = versionHash("mantaray:0.2");
  const signature = new Uint8Array(65);
  signature.set(key.subarray(24), 0);
  for (let i = 0; i < 31; i++) signature[8 + i] = key[i]! ^ hash[i]!;
  const span = Buffer.alloc(8);
  span.writeUInt32LE(root.length, 0);
  const chunk = {
    owner: "0x" + "11".repeat(20),
    identifier: Buffer.concat([randomBytes(8), key.subarray(0, 24)]).toString("hex"),
    signature: Buffer.from(signature).toString("hex"),
    span: span.toString("hex"),
    payload: Buffer.from(root).toString("hex"),
  };
  assert.equal(servesAsPage(Uint8Array.from([...key.subarray(0, 24), ...signature, ...span, ...root])), true);
  const ordinary = { ...chunk, identifier: "22".repeat(32), signature: "33".repeat(65) };
  assert.doesNotMatch((await post("/api/swarm/soc", ordinary, owner)).error, A_PAGE, "the same payload in an ordinary chunk is taken");
  assert.match((await post("/api/swarm/soc", chunk, owner)).error, A_PAGE);
});

test("the raw bytes relay refuses a page and takes other bytes", async () => {
  for (const bad of [siteRoot(), v01Root(), keyed(v01Root(), randomBytes(32)), jpegPage()]) {
    const r = await post("/api/swarm/bytes", { dataB64: b64(bad) });
    assert.equal(r.status, 400);
    assert.match(r.error, A_PAGE);
  }
  for (const fine of [randomBytes(64), HTML, JPEG]) {
    const r = await post("/api/swarm/bytes", { dataB64: b64(fine) });
    assert.doesNotMatch(r.error, A_PAGE);
    assert.notEqual(r.status, 400);
  }
});
