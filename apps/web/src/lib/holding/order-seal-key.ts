/**
 * The account key a signed-in checkout seals the order's secret to (spec-receipt-note
 * 5.1), found WITHOUT asking anyone: sealing needs only the PUBLIC half, so a passkey
 * account whose seed has locked again still has it, from the record its last confirmed
 * unlock on this device left (`writePublicKeys`, `_commitSigner`).
 *
 * The rule (Fable condition 4): a key is accepted only when a FRESH read of the account's
 * key-ring anchor equals the ring it was confirmed under - a record stamped "no ring"
 * only when the anchor also says none, never "the anchor cannot be read". Stricter than
 * the cached feed signer's rule (`_feedSignerIfPresent` accepts any stamp under a null
 * anchor), deliberately: a secret sealed to a key the account has left is a receipt
 * nobody can collect. An email or Google account has no ring and needs no read.
 *
 * Loaded on use, never by the store at boot: X-Wing and the content address stay out of
 * the eager bundle.
 */
import type { PublicOrderKeyRecord } from "../auth/identity-seed.js";

function bytesOf(hex: string, hexToBytes: (h: string) => Uint8Array): Uint8Array {
  return hexToBytes(hex.startsWith("0x") ? hex.slice(2) : hex);
}

/** The record an unlock leaves: the given generation's order key, public half, stamped with its ring. */
export async function publicOrderRecordOf(secretHex: string, ringRef: string | null): Promise<PublicOrderKeyRecord> {
  const [{ accountKeysOf }, { bytesToHex, hexToBytes }] = await Promise.all([
    import("@woco/shared/keyring/account-secret"),
    import("@noble/hashes/utils.js"),
  ]);
  const secret = bytesOf(secretHex, hexToBytes);
  try {
    const keys = accountKeysOf(secret);
    keys.orderKey.secretKey.fill(0);
    return { orderPub: bytesToHex(keys.orderKey.publicKey), orderKeyRef: keys.orderKeyRef, ringRef };
  } finally {
    secret.fill(0);
  }
}

/**
 * The public key to seal to, or null. `anchor`: a fresh read of the account's ring
 * anchor (null = no ring, "error" = no answer); "none" for a kind that has no ring.
 * The record must also agree with itself (its key's content address), so a damaged one
 * is never sealed to.
 */
export async function acceptOrderSealKey(record: PublicOrderKeyRecord, anchor: string | null | "error" | "none"): Promise<Uint8Array | null> {
  if (anchor === "error") return null;
  if (anchor !== "none" && anchor !== record.ringRef) return null;
  const [{ orderKeyRef }, { hexToBytes }] = await Promise.all([import("@woco/shared/event/order-key"), import("@noble/hashes/utils.js")]);
  let pub: Uint8Array;
  try {
    pub = bytesOf(record.orderPub, hexToBytes);
    if (orderKeyRef(pub) !== record.orderKeyRef) return null;
  } catch {
    return null;
  }
  return pub;
}
