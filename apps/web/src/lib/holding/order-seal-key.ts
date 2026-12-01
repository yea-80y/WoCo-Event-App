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

/** What the store hands `orderSealKeyFor`: its live state, read at each call, never a copy. */
export interface OrderSealKeyDeps<U extends { seedAddress: string; parent: string }> {
  /** Who is signed in now. */
  account(): { kind: string | null; parent: string | null; seedAddress: string | null };
  /** Email/Google: the seed on the device, or null. */
  seedIfPresent(): Promise<string | null>;
  /** Email/Google: the store's own silent step that brings a just-signed-in seed. Asks nothing. */
  bringSeed(): Promise<unknown>;
  /** Passkey: the unlock now (a new object at every change), or null when locked. */
  unlocked(): U | null;
  /** Passkey: the unlock's generation is confirmed current. */
  keysConfirmed(): Promise<boolean>;
  /** The unlock's current-generation secret and the ring it was confirmed under. */
  secretOf(u: U): { secretHex: string; ringRef: string | null };
  /** The record the last confirmed unlock on this device left. */
  readRecord(seedAddress: string, parent: string): Promise<PublicOrderKeyRecord | null>;
  /** A FRESH read of the account's ring anchor, never a cached one. */
  readAnchor(parent: string): Promise<string | null | "error">;
}

/**
 * The account's CURRENT order public key for a signed-in checkout, asking NOTHING, or
 * null and the sale goes on as before. Email/Google: from the seed on the device. Passkey:
 * from the unlock when its generation is confirmed and it is still the same unlock after
 * that wait, else the record; either way only through `acceptOrderSealKey` with a fresh
 * anchor. Never another account's: the account is re-checked after every wait.
 */
export async function orderSealKeyFor<U extends { seedAddress: string; parent: string }>(d: OrderSealKeyDeps<U>): Promise<Uint8Array | null> {
  const start = d.account();
  const kind = start.kind;
  const parent = start.parent?.toLowerCase();
  const seedAddr = start.seedAddress?.toLowerCase();
  if (!parent || !seedAddr || (kind !== "passkey" && kind !== "web3auth")) return null;
  const same = (): boolean => {
    const a = d.account();
    return a.kind === kind && a.parent?.toLowerCase() === parent && a.seedAddress?.toLowerCase() === seedAddr;
  };

  if (kind === "web3auth") {
    let seed = await d.seedIfPresent();
    // Right after a sign-in its seed may still be on the way.
    if (!seed && same()) {
      await d.bringSeed().catch(() => null);
      seed = await d.seedIfPresent();
    }
    if (!seed || !same()) return null;
    const key = await acceptOrderSealKey(await publicOrderRecordOf(seed, null), "none");
    return same() ? key : null;
  }

  const u = d.unlocked();
  let record: PublicOrderKeyRecord | null;
  if (u && u.seedAddress === seedAddr && u.parent === parent && (await d.keysConfirmed()) && d.unlocked() === u) {
    const { secretHex, ringRef } = d.secretOf(u);
    record = await publicOrderRecordOf(secretHex, ringRef);
  } else {
    record = await d.readRecord(seedAddr, parent);
  }
  if (!record || !same()) return null;
  const anchor = await d.readAnchor(parent);
  if (!same()) return null;
  const key = await acceptOrderSealKey(record, anchor);
  return same() ? key : null;
}
