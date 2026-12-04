/**
 * Encrypt-to-self guarantees for the user manifest (Recovery Increment 3a).
 *
 * The manifest is the user's OWN private data, bound (AAD) to their account address.
 * Written only as v2, under a key from the account secret; v1 envelopes (key from the
 * feed-signer private key) still open, since older versions stay in the feed.
 *   1. Round-trip: seal → open with the SAME key + account returns the exact body.
 *   2. Confidentiality: a WRONG key cannot open — and for v2 that includes the
 *      feed-signer key, whose public half is in every chunk it signs.
 *   3. Anti-transplant: an envelope sealed for account A does not open under
 *      account B (the address is AEAD additional-data, not just a label).
 *   4. Tamper-evidence: flipping a ciphertext byte makes `open` throw (Poly1305).
 *   5. Versions: a v1 envelope still opens; neither version opens relabelled as the other.
 *
 * Runs against the REAL self-seal code (WebCrypto/noble are available in Node).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { Wallet } from "ethers";
import { xchacha20poly1305 } from "@noble/ciphers/chacha.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, hexToBytes, utf8ToBytes } from "@noble/hashes/utils.js";
import { sealToSelf, openFromSelf } from "../src/lib/manifest/self-seal.js";
import { deriveManifestSealKey, type SelfSealedEnvelope, type UserManifest } from "@woco/shared";

const feedA = new Wallet(`0x${"11".repeat(32)}`).privateKey;
const sealA = deriveManifestSealKey(`0x${"33".repeat(32)}`); // SECRET_A below
const sealB = deriveManifestSealKey(`0x${"44".repeat(32)}`);
const acctA = "0xAAaaAAaaAAaaAAaaAAaaAAaaAAaaAAaaAAaaAAaa";
const acctB = "0xBBbbBBbbBBbbBBbbBBbbBBbbBBbbBBbbBBbbBBbb";

const sample: UserManifest = {
  v: 1,
  updatedAt: 1_700_000_000_000,
  backups: [
    { method: "email", providerLabel: "google", guardianAddress: "0x1234", addedAt: 1 },
    { method: "passkey", guardianAddress: "0x5678", addedAt: 2 },
  ],
};

const open = (envelope: SelfSealedEnvelope, o: { sealKey?: string; feed?: string; acct?: string } = {}) =>
  openFromSelf<UserManifest>({
    feedSignerPrivKey: o.feed ?? feedA,
    sealKey: o.sealKey ?? sealA,
    parentAddress: o.acct ?? acctA,
    envelope,
  });

/** A v1 envelope built here from the v1 construction, not by the code under test. */
function v1Envelope(feedPriv: string, acct: string, data: unknown): SelfSealedEnvelope {
  const key = hkdf(sha256, hexToBytes(feedPriv.slice(2)), undefined, utf8ToBytes("woco/manifest/enc/v1"), 32);
  const nonce = new Uint8Array(24).fill(7);
  const aad = utf8ToBytes(`woco/manifest/v1:${acct.toLowerCase()}`);
  const ct = xchacha20poly1305(key, nonce, aad).encrypt(utf8ToBytes(JSON.stringify(data)));
  return { v: 1, nonce: bytesToHex(nonce), ct: bytesToHex(ct) };
}

/** The v2 construction from its spec (key from the account secret, label, AAD), not from the code under test. */
const SECRET_A = `0x${"33".repeat(32)}`;
function v2KeyFromSpec(secretHex: string): Uint8Array {
  return hkdf(sha256, hexToBytes(secretHex.slice(2)), new Uint8Array(0), utf8ToBytes("woco/manifest/enc/v2"), 32);
}
const v2Aad = (acct: string) => utf8ToBytes(`woco/manifest/v2:${acct.toLowerCase()}`);

test("v2 known answer: an envelope built from the spec opens, and what sealToSelf writes opens under the spec", () => {
  assert.equal(sealA, `0x${bytesToHex(v2KeyFromSpec(SECRET_A))}`, "sealA is the spec key of SECRET_A");
  const nonce = new Uint8Array(24).fill(5);
  const ct = xchacha20poly1305(v2KeyFromSpec(SECRET_A), nonce, v2Aad(acctA)).encrypt(utf8ToBytes(JSON.stringify(sample)));
  assert.deepEqual(open({ v: 2, nonce: bytesToHex(nonce), ct: bytesToHex(ct) }), sample);

  const env = sealToSelf({ sealKey: sealA, parentAddress: acctA, data: sample });
  const plain = xchacha20poly1305(v2KeyFromSpec(SECRET_A), hexToBytes(env.nonce), v2Aad(acctA)).decrypt(hexToBytes(env.ct));
  assert.deepEqual(JSON.parse(new TextDecoder().decode(plain)), sample);
});

test("seals as v2 and round-trips the manifest body with the same key + account", () => {
  const env = sealToSelf({ sealKey: sealA, parentAddress: acctA, data: sample });
  assert.equal(env.v, 2);
  assert.deepEqual(open(env), sample);
});

test("account-address casing does not break the AAD bind", () => {
  const env = sealToSelf({ sealKey: sealA, parentAddress: acctA.toLowerCase(), data: sample });
  assert.deepEqual(open(env, { acct: acctA.toUpperCase() }), sample);
});

test("a wrong manifest key cannot open a v2 envelope", () => {
  const env = sealToSelf({ sealKey: sealA, parentAddress: acctA, data: sample });
  assert.throws(() => open(env, { sealKey: sealB }));
});

test("the feed-signer key alone opens no v2 envelope: it is not the key, and nothing derives it", () => {
  const env = sealToSelf({ sealKey: sealA, parentAddress: acctA, data: sample });
  // The right feed signer, any other manifest key: refused.
  assert.throws(() => open(env, { sealKey: sealB }));
  // The feed signer's own v1 key, offered as the v2 key: refused.
  const v1Key = `0x${bytesToHex(hkdf(sha256, hexToBytes(feedA.slice(2)), undefined, utf8ToBytes("woco/manifest/enc/v1"), 32))}`;
  assert.throws(() => open(env, { sealKey: v1Key }));
});

test("an envelope sealed for account A does not open under account B (anti-transplant)", () => {
  const env = sealToSelf({ sealKey: sealA, parentAddress: acctA, data: sample });
  assert.throws(() => open(env, { acct: acctB }));
});

test("tampering with the ciphertext is detected", () => {
  const env = sealToSelf({ sealKey: sealA, parentAddress: acctA, data: sample });
  // Flip the last ciphertext byte (hex nibble) — Poly1305 must reject it.
  const flipped = { ...env, ct: env.ct.slice(0, -1) + (env.ct.at(-1) === "0" ? "1" : "0") };
  assert.throws(() => open(flipped));
});

test("fresh nonce per seal — same input yields different ciphertext", () => {
  const a = sealToSelf({ sealKey: sealA, parentAddress: acctA, data: sample });
  const b = sealToSelf({ sealKey: sealA, parentAddress: acctA, data: sample });
  assert.notEqual(a.nonce, b.nonce);
  assert.notEqual(a.ct, b.ct);
});

test("a v1 envelope still opens with the feed-signer key, and only for its account", () => {
  const env = v1Envelope(feedA, acctA, sample);
  assert.deepEqual(open(env), sample);
  assert.deepEqual(open(env, { sealKey: sealB }), sample, "v1 never reads the manifest key");
  assert.throws(() => open(env, { feed: new Wallet(`0x${"22".repeat(32)}`).privateKey }));
  assert.throws(() => open(env, { acct: acctB }));
});

test("neither version opens relabelled as the other", () => {
  const v2 = sealToSelf({ sealKey: sealA, parentAddress: acctA, data: sample });
  assert.throws(() => open({ ...v2, v: 1 }));
  assert.throws(() => open({ ...v1Envelope(feedA, acctA, sample), v: 2 }));
});

test("an unknown version is refused, never opened under a guessed key", () => {
  const v2 = sealToSelf({ sealKey: sealA, parentAddress: acctA, data: sample });
  assert.throws(() => open({ ...v2, v: 3 as never }), /unknown manifest envelope version 3/);
});

test("a malformed manifest key is refused before any decrypt", () => {
  assert.throws(() => sealToSelf({ sealKey: "0x1234", parentAddress: acctA, data: sample }), /manifest key must be 32 bytes/);
});
