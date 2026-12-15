import test from "node:test";
import assert from "node:assert/strict";
import {
  MANIFEST_SEAL_INFO,
  SELF_SEALED_ENVELOPE_LATEST,
  deriveFeedSignerKey,
  deriveManifestSealKey,
  isSelfSealedEnvelope,
  looksLikeNewerSelfSealedEnvelope,
} from "../src/index.js";

const SECRET = "0x" + "33".repeat(32);

test("the v2 manifest key is pinned: label, salt and length are frozen", () => {
  assert.equal(MANIFEST_SEAL_INFO, "woco/manifest/enc/v2");
  // RFC 5869 HKDF-SHA256(ikm = 0x33 x 32, salt = "", info = label, 32), checked against Python's hmac/hashlib.
  assert.equal(deriveManifestSealKey(SECRET), "0x3f35b32de8490b0bec727faee967a0614e413d1ef37cf74196fc01dbcf389f9a");
  assert.equal(deriveManifestSealKey(SECRET.slice(2)), deriveManifestSealKey(SECRET), "with or without 0x");
});

test("the v2 key belongs to its secret, and is not the feed signer's key", () => {
  assert.notEqual(deriveManifestSealKey("0x" + "34".repeat(32)), deriveManifestSealKey(SECRET));
  assert.notEqual(deriveManifestSealKey(SECRET), deriveFeedSignerKey(SECRET).privKey);
});

test("a malformed secret is refused", () => {
  assert.throws(() => deriveManifestSealKey("0x1234"), /account secret: expected 32 bytes/);
});

test("envelopes: v1 and v2 are read, anything later reads as a newer format", () => {
  assert.equal(SELF_SEALED_ENVELOPE_LATEST, 2);
  for (const v of [1, 2]) {
    assert.equal(isSelfSealedEnvelope({ v, nonce: "00", ct: "00" }), true);
    assert.equal(looksLikeNewerSelfSealedEnvelope({ v, nonce: "00", ct: "00" }), false);
  }
  assert.equal(isSelfSealedEnvelope({ v: 3, nonce: "00", ct: "00" }), false);
  assert.equal(looksLikeNewerSelfSealedEnvelope({ v: 3, nonce: "00", ct: "00" }), true);
  assert.equal(isSelfSealedEnvelope({ v: 0, nonce: "00", ct: "00" }), false);
});
