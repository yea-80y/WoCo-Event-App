/**
 * Encrypt-to-SELF for the user manifest (Recovery Increment 3a).
 *
 * The manifest is the user's OWN private data — only they ever read it — so this
 * is symmetric AEAD, not public-key crypto: a fresh single-recipient HPKE seal
 * would be gratuitous when the only recipient is the sealer. Construction, every
 * step a single vetted-library call (no hand-rolled crypto):
 *
 *  - KEY, v2 (the only one written): HKDF-SHA256 of the CURRENT account secret
 *    (`deriveManifestSealKey`, @woco/shared). The auth store derives it beside the
 *    feed signer and keeps it in the same device-key-sealed cache, so reading the
 *    manifest still never asks for the passkey.
 *  - KEY, v1 (read only — older versions stay in the feed): HKDF-SHA256 of the
 *    feed-signer PRIVATE key. Never written again: that key's public half can be
 *    recovered from any chunk it signs, so v1 was only as secret as the curve.
 *  - AEAD = XChaCha20-Poly1305 (`@noble/ciphers`), random 24-byte nonce, with the
 *    account (parent/Kernel) address bound as additional-data, under a label of
 *    its own per version, so a copied envelope cannot be replayed or misread under
 *    another account.
 *
 * Whoever holds the account secret (the user on any device, or a guardian who
 * restored it from escrow) can read the manifest — nobody else, and never the
 * server, which sees ciphertext only.
 */

import { xchacha20poly1305 } from "@noble/ciphers/chacha.js";
import { bytesToHex, hexToBytes } from "@noble/ciphers/utils.js";
import { randomBytes } from "@noble/ciphers/utils.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import type { SelfSealedEnvelope } from "@woco/shared";

/** XChaCha20-Poly1305 nonce length (bytes). */
const XNONCE_LEN = 24;

/** v1's HKDF `info` over the feed-signer key. FROZEN: v1 envelopes stay readable. */
const V1_HKDF_INFO = new TextEncoder().encode("woco/manifest/enc/v1");

/**
 * The AEAD additional-data binding the envelope to one account. Namespaced +
 * lowercased so casing variation cannot break the bind; MUST be byte-identical at
 * seal and open. FROZEN per version.
 */
function aadBytes(v: 1 | 2, parentAddress: string): Uint8Array {
  return new TextEncoder().encode(`woco/manifest/v${v}:${parentAddress.toLowerCase()}`);
}

function key32(hex0x: string, what: string): Uint8Array {
  const hex = hex0x.startsWith("0x") ? hex0x.slice(2) : hex0x;
  const bytes = hexToBytes(hex);
  if (bytes.length !== 32) {
    bytes.fill(0);
    throw new Error(`${what} must be 32 bytes`);
  }
  return bytes;
}

/** v1's AEAD key. The caller MUST zero it; the IKM copy is zeroed here. */
function deriveV1Key(feedSignerPrivKey: string): Uint8Array {
  const ikm = key32(feedSignerPrivKey, "feed-signer key");
  try {
    return hkdf(sha256, ikm, undefined, V1_HKDF_INFO, 32);
  } finally {
    ikm.fill(0);
  }
}

/** Seal a JSON-serialisable manifest body to self, as a v2 envelope. */
export function sealToSelf(args: {
  /** `deriveManifestSealKey` of the current account secret (0x-prefixed). */
  sealKey: string;
  parentAddress: string;
  data: unknown;
}): SelfSealedEnvelope {
  const key = key32(args.sealKey, "manifest key");
  try {
    const nonce = randomBytes(XNONCE_LEN);
    const plaintext = new TextEncoder().encode(JSON.stringify(args.data));
    const ciphertext = xchacha20poly1305(key, nonce, aadBytes(2, args.parentAddress)).encrypt(plaintext);
    return { v: 2, nonce: bytesToHex(nonce), ct: bytesToHex(ciphertext) };
  } finally {
    key.fill(0);
  }
}

/** Open a self-sealed envelope of either version. Throws on a wrong key, tampered ciphertext, or account mismatch. */
export function openFromSelf<T>(args: {
  /** Opens v1 envelopes. */
  feedSignerPrivKey: string;
  /** Opens v2 envelopes. */
  sealKey: string;
  parentAddress: string;
  envelope: SelfSealedEnvelope;
}): T {
  const v = args.envelope.v;
  if (v !== 1 && v !== 2) throw new Error(`unknown manifest envelope version ${String(v)}`);
  const key = v === 2 ? key32(args.sealKey, "manifest key") : deriveV1Key(args.feedSignerPrivKey);
  try {
    const plaintext = xchacha20poly1305(key, hexToBytes(args.envelope.nonce), aadBytes(v, args.parentAddress)).decrypt(
      hexToBytes(args.envelope.ct),
    );
    return JSON.parse(new TextDecoder().decode(plaintext)) as T;
  } finally {
    key.fill(0);
  }
}
