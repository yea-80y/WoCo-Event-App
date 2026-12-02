/**
 * Every card order carries the buyer's email, signed in or not (owner, 2026-12-02).
 *
 * A ticket's QR exists only in its email and the organiser's held copy (#983),
 * which is kept only with an address; a ticket bound to the account carries no
 * QR. With no address, a signed-in buyer's tickets were paid for, minted and
 * held nowhere (all of them past the first, and the first's QR too).
 * create-checkout refuses that order before it spends anything, so an old
 * client cannot get past the rule.
 *
 * The route runs end to end through Hono with a real signed session. Bee answers
 * every event read with no series, so a request this rule lets through stops at
 * "Series not found" - and a refused one is seen not to read the feed at all.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { TypedDataEncoder, Wallet } from "ethers";
import type { Bee } from "@ethersphere/bee-js";
import { enableFeature } from "./helpers/features.js";

process.chdir(mkdtempSync(join(tmpdir(), "woco-create-checkout-multi-")));
const HOST = "test.woco.local";
process.env.ALLOWED_HOSTS = HOST;
process.env.BEE_URL = "http://127.0.0.1:1";
process.env.EMAIL_HASH_SECRET ??= "0".repeat(64);
process.env.FEED_PRIVATE_KEY ??= "11".repeat(32);
delete process.env.STRIPE_SECRET_KEY;
enableFeature("walletLoginAllowed");

const shared = await import("@woco/shared");
const { stripeRoutes } = await import("../src/routes/stripe.js");
const { __setBeeForTests } = await import("../src/config/swarm.js");

let feedReads = 0;
let feedEventId = "";
__setBeeForTests({
  makeFeedReader() {
    feedReads++;
    return {
      async downloadPayload() {
        return { payload: new TextEncoder().encode(JSON.stringify({ eventId: feedEventId, series: [] })) };
      },
    };
  },
} as unknown as Bee);

const app = new Hono();
app.route("/api/stripe", stripeRoutes);
const { readyAttendeeStore } = await import("./helpers/attendee-store.js");
await readyAttendeeStore();

const PATH = "/api/stripe/create-checkout";
const sha256Hex = (text: string) => createHash("sha256").update(text, "utf-8").digest("hex");
let seq = 0;
let ipSeq = 0;

async function signedHeaders(parent: Wallet, body: string): Promise<Record<string, string>> {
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
  const ts = String(Date.now());
  const reqNonce = randomUUID();
  const challenge = ["woco-session-v1", "POST", PATH, ts, reqNonce, sha256Hex(body)].join("\n");
  return {
    "X-Session-Address": session.address,
    "X-Session-Delegation": Buffer.from(JSON.stringify({ message, parentSig })).toString("base64"),
    "X-Session-Sig": await session.signMessage(challenge),
    "X-Session-Nonce": reqNonce,
    "X-Session-Timestamp": ts,
  };
}

async function checkout(opts: { signedIn: boolean; quantity: number; email?: string }): Promise<{ status: number; error?: string }> {
  feedEventId = `evt-multi-${++seq}`;
  const body = JSON.stringify({
    eventId: feedEventId,
    seriesId: "ser-1",
    quantity: opts.quantity,
    ...(opts.email !== undefined ? { claimerEmail: opts.email } : {}),
  });
  const res = await app.request(PATH, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      // A connection per request: the per-IP limiter is not what this file tests.
      "cf-connecting-ip": `198.51.100.${++ipSeq}`,
      ...(opts.signedIn ? await signedHeaders(Wallet.createRandom(), body) : {}),
    },
    body,
  });
  const json = (await res.json()) as { error?: string };
  return { status: res.status, error: json.error };
}

const NO_EMAIL = "Please enter an email address - your tickets are sent there.";

test("no email: refused before anything is read, signed in or not, one ticket or more", async () => {
  for (const signedIn of [true, false]) {
    for (const quantity of [1, 2, 10]) {
      feedReads = 0;
      const res = await checkout({ signedIn, quantity });
      assert.equal(res.status, 400, `signed in ${signedIn}, quantity ${quantity}`);
      assert.equal(res.error, NO_EMAIL);
      assert.equal(feedReads, 0, "a refused order spends nothing");
    }
  }
});

test("an empty email is no email", async () => {
  const res = await checkout({ signedIn: true, quantity: 1, email: "" });
  assert.equal(res.status, 400);
  assert.equal(res.error, NO_EMAIL);
});

test("with an email: lets it through, signed in or not", async () => {
  for (const signedIn of [true, false]) {
    for (const quantity of [1, 3]) {
      feedReads = 0;
      const res = await checkout({ signedIn, quantity, email: "buyer@example.com" });
      assert.notEqual(res.error, NO_EMAIL);
      assert.ok(feedReads > 0, `signed in ${signedIn}, quantity ${quantity}: went on to read the event`);
    }
  }
});
