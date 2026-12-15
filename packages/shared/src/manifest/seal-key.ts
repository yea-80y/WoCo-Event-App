/**
 * The user manifest's AEAD key for envelope v2: HKDF-SHA256(S_g, "", "woco/manifest/enc/v2", 32).
 *
 * v1 took its key from the content-feed signer's private key, whose public key anyone can
 * recover from a chunk it signed: v1 was only as secret as secp256k1, for every account. The
 * account secret has no public key, and a passkey account's comes from the passkey's PRF, so v2
 * does not depend on any curve there. An email account's seed is the hash of an ECDSA signature,
 * so for it v2 is no stronger than v1, and no weaker.
 *
 * The CURRENT generation's secret, like the feed signer that owns the manifest: a passkey removed
 * from the account cannot open versions written after the removal.
 *
 * FROZEN once a v2 envelope exists: another label makes every v2 manifest unreadable.
 */

import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";
import { seedBytes } from "../crypto/secp-hkdf.js";
import type { Hex0x } from "../types.js";

export const MANIFEST_SEAL_INFO = "woco/manifest/enc/v2";

/** The v2 manifest key of the account secret `secretHex` (32 bytes, with or without 0x). */
export function deriveManifestSealKey(secretHex: string): Hex0x {
  const secret = seedBytes(secretHex, "account secret");
  const key = hkdf(sha256, secret, new Uint8Array(0), utf8ToBytes(MANIFEST_SEAL_INFO), 32);
  try {
    return `0x${bytesToHex(key)}` as Hex0x;
  } finally {
    key.fill(0);
    secret.fill(0);
  }
}
