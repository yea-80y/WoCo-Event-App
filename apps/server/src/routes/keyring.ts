/**
 * POST /api/keyring/refresh (#186): "my account's key ring just moved". A device calls
 * it the moment its removal (or its new passkey's keys) landed onchain, so this server
 * reads the account's ring from the chain now instead of when its cache runs out.
 *
 * Nothing is taken from the request but who is asking: the answer is the chain's, the
 * same any reader gets. Authenticated so one caller cannot spend the RPC budget for
 * every account; limited per account and per IP.
 */
import { Hono } from "hono";
import type { AppEnv } from "../types.js";
import { requireAuthEvenIfBlocked } from "../middleware/auth.js";
import { clientIp } from "../lib/http/client-ip.js";
import { SlidingWindowLimiter } from "../lib/http/rate-limit.js";
import { currentRing, MAX_KEY_RING_BYTES } from "../lib/keyring/current-ring.js";
import { jsonBodyLimit } from "../lib/http/body-limit.js";
import { checkAttendeeGate } from "../lib/gate/check.js";
import { safeAccountUnlockedOnce } from "../lib/auth/safe-accounts.js";
import { RedundancyLevel } from "@ethersphere/bee-js";
import { uploadToBytes } from "../lib/swarm/bytes.js";
import { whitelistHashes } from "../lib/swarm/whitelist.js";
import { encodeKeyRing, parseKeyRing } from "@woco/shared/keyring/ring";
import { ORDER_KEY_BYTES, orderKeyRef } from "@woco/shared";
import { bytesTreeChunks } from "@woco/shared/swarm/bytes-tree";
import { isValidXWingPublicKey } from "@woco/shared/crypto/xwing";
import { servesAsPage } from "../lib/swarm/page-shaped.js";

export const keyring = new Hono<AppEnv>();

const PER_ACCOUNT = new SlidingWindowLimiter([{ limit: 10, windowMs: 60_000 }]);
const PER_IP = new SlidingWindowLimiter([{ limit: 30, windowMs: 60_000 }]);

keyring.post("/refresh", requireAuthEvenIfBlocked, async (c) => {
  const account = c.get("parentAddress").toLowerCase();
  const ik = `ip:${clientIp(c)}`;
  if (!PER_ACCOUNT.peek(account) || !PER_IP.peek(ik)) {
    c.header("Retry-After", "60");
    return c.json({ ok: false, error: "Too many requests - wait a minute and try again." }, 429);
  }
  PER_ACCOUNT.record(account);
  PER_IP.record(ik);
  // What the chain says NOW: the device checks it names the ring it just set, so a
  // cached answer from before the move must not pass for one.
  const r = await currentRing(account, { fresh: true, strict: true });
  if (r.status === "unavailable") {
    console.warn(`[keyring] refresh for ${account}: ${r.reason}`);
    return c.json({ ok: false, error: "Couldn't read your account's keys from the network - try again." }, 503);
  }
  return c.json({ ok: true, data: r.status === "ring" ? { ref: r.ref, gen: r.ring.gen } : null });
});

const RING_PER_ACCOUNT = new SlidingWindowLimiter([
  { limit: 10, windowMs: 60 * 60_000 },
  { limit: 30, windowMs: 24 * 60 * 60_000 },
]);
// An account that has locked again stores rings only for the few changes WoCo still pays for it (`lib/safe-gas/policy.ts`),
// and one refunded ticket would otherwise buy the full allowance for ever. Room for a bad connection's tries.
const RING_LOCKED_AGAIN = new SlidingWindowLimiter([
  { limit: 6, windowMs: 60 * 60_000 },
  { limit: 12, windowMs: 24 * 60 * 60_000 },
]);

/**
 * POST /api/keyring/ring {dataB64} - store a key ring so any device can read it back
 * through the gateway (#186). Only a well-formed ring naming the caller's OWN account is
 * taken: this is not a general upload, and the gateway serves exactly its chunks. It is
 * stamped on the platform batch (small, long-lived, ours to keep alive); the account
 * itself then names it onchain. Storing one changes nothing until the anchor does.
 */
keyring.post("/ring", jsonBodyLimit(MAX_KEY_RING_BYTES * 2), requireAuthEvenIfBlocked, async (c) => {
  const account = c.get("parentAddress").toLowerCase();
  const body = c.get("body") as { dataB64?: unknown; orderKeyB64?: unknown } | undefined;
  if (typeof body?.dataB64 !== "string") return c.json({ ok: false, error: "Missing dataB64" }, 400);
  const bytes = new Uint8Array(Buffer.from(body.dataB64, "base64"));
  if (bytes.length < 1 || bytes.length > MAX_KEY_RING_BYTES) return c.json({ ok: false, error: "Ring too large" }, 413);
  // The generation's order key travels with its ring: buyers seal to it the moment the
  // ring is named, so it must already be readable through the gateway.
  const orderKey = typeof body.orderKeyB64 === "string" ? new Uint8Array(Buffer.from(body.orderKeyB64, "base64")) : null;
  let ringOrderKeyRef: string;
  try {
    const ring = parseKeyRing(bytes);
    ringOrderKeyRef = ring.orderKeyRef;
    // Byte for byte the canonical encoding, nothing else: JSON.parse forgives duplicate
    // keys and whitespace, and the gateway is about to serve exactly these bytes - a
    // "ring" with anything smuggled beside its fields is not stored.
    if (Buffer.compare(Buffer.from(encodeKeyRing(ring)), Buffer.from(bytes)) !== 0) {
      return c.json({ ok: false, error: "Not a key ring this server reads" }, 400);
    }
    if (ring.parent !== account) return c.json({ ok: false, error: "This ring is for a different account" }, 403);
  } catch {
    return c.json({ ok: false, error: "Not a key ring this server reads" }, 400);
  }
  if (orderKey && (orderKey.length !== ORDER_KEY_BYTES || orderKeyRef(orderKey) !== ringOrderKeyRef)) {
    return c.json({ ok: false, error: "That order key is not this ring's" }, 400);
  }
  // The ring names the key's address, so any 1216 bytes would match one: only a real key is
  // stored, and never one our gateway would serve as a page (it lists what it stores).
  if (orderKey && (!isValidXWingPublicKey(orderKey) || servesAsPage(orderKey))) {
    return c.json({ ok: false, error: "That is not an order key" }, 400);
  }
  if (!RING_PER_ACCOUNT.peek(account)) {
    c.header("Retry-After", "3600");
    return c.json({ ok: false, error: "Too many key changes - try again later." }, 429);
  }
  // The ring rides on a sponsored op, so it is stored for whom that op is paid for (`lib/safe-gas/policy.ts`): an
  // unlocked account, or a Safe one that was unlocked before and is getting back in. The mark is Safe's alone.
  if (!(await checkAttendeeGate(account)).gated) {
    if (!safeAccountUnlockedOnce(account)) return c.json({ ok: false, error: "ticket_required" }, 403);
    if (!RING_LOCKED_AGAIN.allow(account)) {
      c.header("Retry-After", "3600");
      return c.json({ ok: false, error: "Too many key changes - try again later." }, 429);
    }
  }
  RING_PER_ACCOUNT.record(account);
  try {
    const chunks = bytesTreeChunks(bytes);
    const expected = chunks.at(-1)!.address;
    // The plain tree, never erasure-coded: every reader verifies the ring against it.
    const ref = (await uploadToBytes(bytes, undefined, { redundancyLevel: RedundancyLevel.OFF })).toLowerCase().replace(/^0x/, "");
    if (ref !== expected) {
      console.error(`[keyring] ring upload for ${account} returned ${ref}, expected ${expected}`);
      // 503, never 502: Cloudflare replaces an origin 502 with its own page, which has no
      // CORS headers, so the browser would see only "Failed to fetch".
      return c.json({ ok: false, error: "The ring could not be stored - try again." }, 503);
    }
    const whitelist = chunks.map((ch) => ch.address);
    if (orderKey) {
      const keyRef = (await uploadToBytes(orderKey, undefined, { redundancyLevel: RedundancyLevel.OFF })).toLowerCase().replace(/^0x/, "");
      if (keyRef !== ringOrderKeyRef) throw new Error(`order key upload returned ${keyRef}`);
      whitelist.push(keyRef);
    }
    await whitelistHashes(whitelist);
    return c.json({ ok: true, data: { ref } });
  } catch (err) {
    console.error("[keyring] ring store failed:", (err as Error)?.message ?? err);
    return c.json({ ok: false, error: "The ring could not be stored - try again." }, 503);
  }
});

