/**
 * Which account a passkey belongs to (#746), so a sign-in that would silently open
 * the WRONG account is refused with an explanation instead.
 *
 * Two ways a real passkey lands on an empty account today:
 *   - a passkey used from another device by QR code can answer with a different PRF
 *     output than on its own device (an Apple bug reported as fixed in iOS 18.4 and
 *     still reproduced on iOS 26.3.1), and a different PRF output IS a different
 *     account here;
 *   - a backup passkey picked at sign-in instead of under Recover (#545 A3).
 *
 * THE RECORD IS KEYED BY THE CREDENTIAL ID, NEVER BY THE PRF OUTPUT: the guard has to
 * find it exactly when the PRF misbehaves.
 *
 *   owner   = secp256k1 key from HKDF(sha256(credentialId), "", PASSKEY_RECORD_SOC_OWNER_INFO)
 *   topic   = PASSKEY_RECORD_TOPIC, VERSION 0 ONLY
 *   record  = { v: 1, kind: "main", commit }
 *   commit  = keccak256(PASSKEY_RECORD_COMMIT_LABEL || parent (20 bytes) || credentialId)
 *
 * Readers read version 0 only. Our bee keeps the first upload at an address, but a
 * storer may replace it with a later write stamped by the same batch, so "first
 * write wins" holds for our gateway, not network-wide. Either way a record can only
 * REFUSE a sign-in, never grant one, and writing one needs the credential id, which
 * only our origin and the authenticator ever see. The commit hides both the account
 * and the credential id, so the chunk says only that a record exists.
 *
 * Backup passkeys are recognised without a record: their WebAuthn user handle
 * carries a frozen prefix (`passkey-backup-handle.ts`), which every assertion returns.
 *
 * Imported by SUBPATH only (`@woco/shared/auth/passkey-record`), never from the
 * package index: the sign-in screen is in the first-load bundle, and this belongs
 * in the chunk that loads when a record is actually read or written.
 *
 * EVERY LABEL HERE IS FROZEN. Change one and every record written so far stops
 * matching, so every guarded sign-in on a new device is refused.
 */

import { sha256 } from "@noble/hashes/sha2.js";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { bytesToHex, hexToBytes, utf8ToBytes } from "@noble/hashes/utils.js";
import { deriveSecpFromSeed } from "../crypto/secp-hkdf.js";
import type { AccountStack } from "../account/stack.js";

/** Current record format. Anything else reads as no record (never as a refusal). */
export const PASSKEY_RECORD_VERSION = 1 as const;

/** Content-feed topic of a credential's record. FROZEN. */
export const PASSKEY_RECORD_TOPIC = "woco/passkey-record/v1";

/** HKDF info for the record's SOC owner key. FROZEN. */
export const PASSKEY_RECORD_SOC_OWNER_INFO = "woco/passkey-record/v1/soc-owner";

/** Domain label of the commitment. FROZEN. */
export const PASSKEY_RECORD_COMMIT_LABEL = "woco/passkey-record/v1/commit";

/** Format 1: the Kernel accounts' records. */
export const PASSKEY_RECORD_V1 = Object.freeze({
  version: PASSKEY_RECORD_VERSION,
  topic: PASSKEY_RECORD_TOPIC,
  socOwnerInfo: PASSKEY_RECORD_SOC_OWNER_INFO,
  commitLabel: PASSKEY_RECORD_COMMIT_LABEL,
});

/**
 * Format 2: the Safe accounts' records (Base + Safe move, 5b3). A v1 record commits a Kernel
 * address and can never be rewritten (version 0 only), so under Safe every one would read as
 * "mismatch": a new topic, and every label new so no v1 chunk or commitment can stand in for one.
 * The construction is v1's - the commitment is over the ACCOUNT, not the key: a right key resolved
 * to the wrong account must read "mismatch" (Fable 5b3 C2). EVERY LABEL HERE IS FROZEN.
 */
export const PASSKEY_RECORD_V2 = Object.freeze({
  version: 2 as const,
  topic: "woco/passkey-record/v2",
  socOwnerInfo: "woco/passkey-record/v2/soc-owner",
  commitLabel: "woco/passkey-record/v2/commit",
});

export type PasskeyRecordFormat = typeof PASSKEY_RECORD_V1 | typeof PASSKEY_RECORD_V2;

/** The record format of an account stack (a type-only import: this module stays dependency-light). */
export function passkeyRecordFormat(stack: AccountStack): PasskeyRecordFormat {
  if (stack === "kernel") return PASSKEY_RECORD_V1;
  if (stack === "safe") return PASSKEY_RECORD_V2;
  throw new Error(`passkey record: ${String(stack)} is not an account stack`);
}

/** Kinds a record can name. */
export type PasskeyRecordKind = "main" | "added" | "backup";

export interface PasskeyRecord {
  v: PasskeyRecordFormat["version"];
  kind: PasskeyRecordKind;
  commit: string;
}

const ADDRESS_RE = /^0x[0-9a-f]{40}$/;
const COMMIT_RE = /^0x[0-9a-f]{64}$/;
const KINDS: readonly string[] = ["main", "added", "backup"];

function credentialBytes(credentialId: Uint8Array): Uint8Array {
  if (credentialId.length === 0) throw new Error("passkey record: empty credential id");
  return credentialId;
}

/** The key that owns a credential's record chunk (format 1 unless told). */
export function passkeyRecordOwnerKey(
  credentialId: Uint8Array,
  format: PasskeyRecordFormat = PASSKEY_RECORD_V1,
): { privKey: string; address: string } {
  const seedHex = bytesToHex(sha256(credentialBytes(credentialId)));
  const { privateKey, address } = deriveSecpFromSeed(seedHex, format.socOwnerInfo, "credential id digest");
  return { privKey: `0x${bytesToHex(privateKey)}`, address: address.toLowerCase() };
}

/** The commitment a credential's record holds for the account it belongs to (format 1 unless told). */
export function passkeyRecordCommit(
  parent: string,
  credentialId: Uint8Array,
  format: PasskeyRecordFormat = PASSKEY_RECORD_V1,
): string {
  const p = parent.toLowerCase();
  if (!ADDRESS_RE.test(p)) throw new Error("passkey record: parent must be a 20-byte address");
  const label = utf8ToBytes(format.commitLabel);
  const id = credentialBytes(credentialId);
  const input = new Uint8Array(label.length + 20 + id.length);
  input.set(label, 0);
  input.set(hexToBytes(p.slice(2)), label.length);
  input.set(id, label.length + 20);
  return `0x${bytesToHex(keccak_256(input))}`;
}

/** A record of `format` from untrusted JSON, or null. Exact fields; any other version is null. */
export function parsePasskeyRecord(x: unknown, format: PasskeyRecordFormat = PASSKEY_RECORD_V1): PasskeyRecord | null {
  if (typeof x !== "object" || x === null || Array.isArray(x)) return null;
  const o = x as Record<string, unknown>;
  if (Object.keys(o).sort().join(",") !== "commit,kind,v") return null;
  if (o.v !== format.version) return null;
  if (typeof o.kind !== "string" || !KINDS.includes(o.kind)) return null;
  if (typeof o.commit !== "string" || !COMMIT_RE.test(o.commit)) return null;
  return { v: format.version, kind: o.kind as PasskeyRecordKind, commit: o.commit };
}
