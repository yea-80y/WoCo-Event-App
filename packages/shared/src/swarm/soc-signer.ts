/**
 * Who signed a stored SOC, as Bee settles it: an EIP-191 personal signature over
 * keccak256(identifier || cacAddress).
 *
 * Its last byte is 27 or 28 as we sign it. Bee takes 27 to 34 (2.8.3, `crypto.Recover`), and what is
 * stored at an address can be replaced by the same signature under another of those, by anybody with
 * a stamp: refused here, that chunk could no longer be read.
 *
 * Every read of a signed feed asks this, on the server and in the browser. bee-js answers the same
 * (`test/swarm/soc-signer.test.ts`) in 66 ms where this takes 2.5 (2026-12-31, one laptop core), and
 * nothing else runs on that thread meanwhile.
 */
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { bytesToHex, concatBytes, utf8ToBytes } from "@noble/hashes/utils.js";
import { SOC_SIGNATURE_SIZE, socSignDigest } from "./soc.js";

const PERSONAL_PREFIX = utf8ToBytes("\x19Ethereum Signed Message:\n32");

/** The signer's address (40 lowercase hex, no 0x), or null for bytes that are no signature. */
export function socSigner(identifier: Uint8Array, cacAddress: Uint8Array, signature: Uint8Array): string | null {
  if (signature.length !== SOC_SIGNATURE_SIZE) return null;
  const code = signature[64]! - 27;
  if (code < 0 || code > 7) return null;
  const compact = new Uint8Array(SOC_SIGNATURE_SIZE);
  compact[0] = code & 3; // the bit of 4 says how the signer wrote their key down, not whose it is
  compact.set(signature.subarray(0, 64), 1);
  const digest = keccak_256(concatBytes(PERSONAL_PREFIX, keccak_256(socSignDigest(identifier, cacAddress))));
  try {
    const key = secp256k1.Signature.fromBytes(compact, "recovered").recoverPublicKey(digest).toBytes(false);
    return bytesToHex(keccak_256(key.subarray(1)).subarray(12));
  } catch {
    return null;
  }
}
