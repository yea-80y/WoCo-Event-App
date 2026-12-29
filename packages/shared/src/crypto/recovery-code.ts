/**
 * The recovery code (two doors, Fable 12-12 Q2 + plan check 12-29 Q1): a spare key the person keeps, which puts a fresh
 * passkey on their account when a passkey stops working. It is a DOOR of the account like an added passkey - an owner
 * key the chain lists plus a box key the key ring seals the account secret to - whose root bytes come from the person
 * instead of a browser. It is never a login: it exists in memory long enough to add a passkey, then it is forgotten.
 *
 *   WOCO1-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-CC
 *
 *   20 random bytes        -> 32 Crockford base32 symbols, then 2 check symbols (the first 10 bits of SHA-256 of
 *                             the 20 bytes), grouped in fours after the prefix
 *   root                   =  HKDF-SHA256(ikm = the 20 DECODED bytes, salt = "", RECOVERY_CODE_ROOT_INFO, 32)
 *   owner key              =  keccak256(root)                        (the Safe owner the code's door signs with)
 *   box seed, portability SOC key, portability HPKE seed = the passkey labels of passkey-prf.ts applied to root
 *
 * The HKDF input is the 20 bytes, never the typed text, the prefix or the check symbols. Domain separation from a
 * passkey happens at the root: every downstream function takes 32 bytes and nothing else, so a clash needs
 * root == some PRF output. The account's identity SEED and the device seed lock are NEVER computed from a root (a
 * root is never an account creator): this file calls the four door-key functions directly and nothing else.
 *
 * 160 bits, unsalted, no slow KDF: the bytes are machine-made, and a search over every code at once against N public
 * owner addresses is 2^160 / N (about 2^80 sequential steps for a quantum search). Not salted by the account: the
 * code must find its account before it knows it.
 *
 * Reading is forgiving and ships inside the immutable sign-in window, so it is wide from the start: Unicode NFKC,
 * then everything that is not a letter or a digit is dropped (spaces, any dash, invisible characters a notes app or a
 * word processor adds), any case, O read as 0 and I / L as 1. Strict about everything else. Which codes are valid
 * never depends on the reader.
 *
 * VERSIONS ARE TIED: a WOCO{n} code derives under label v{n}. Any change to the format OR the derivation is WOCO2
 * with a v2 label, never a change here. EVERY CONSTANT IN THIS FILE IS FROZEN: change one and every code people have
 * saved stops opening their account. `packages/shared/test/crypto/recovery-code.test.ts` pins the whole chain.
 */

import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { utf8ToBytes } from "@noble/hashes/utils.js";
import { passkeyBoxSeed, passkeyOwnerKey, portabilityHpkeSeed, portabilitySocOwnerPrivateKey } from "./passkey-prf.js";

/** Bytes of randomness in a recovery code. FROZEN. */
export const RECOVERY_CODE_BYTES = 20;

/** The version prefix every recovery code starts with. FROZEN; its digit is the root label's version. */
export const RECOVERY_CODE_PREFIX = "WOCO1";

/** HKDF info of a code's root. FROZEN; its version is the prefix's digit. */
export const RECOVERY_CODE_ROOT_INFO = "woco/recovery-code/v1/root";

/** Crockford base32: no I, L, O or U. FROZEN. */
export const RECOVERY_CODE_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

const DATA_SYMBOLS = 32;
const CHECK_SYMBOLS = 2;
const GROUP = 4;

/** Why a typed recovery code was refused - each maps to its own hint. */
export type RecoveryCodeProblem = "prefix" | "length" | "character" | "check";

export class RecoveryCodeError extends Error {
  constructor(readonly problem: RecoveryCodeProblem) {
    super(`not a valid recovery code: ${problem}`);
    this.name = "RecoveryCodeError";
  }
}

function codeBytes(bytes: Uint8Array): Uint8Array {
  if (bytes.length !== RECOVERY_CODE_BYTES) {
    throw new Error(`recovery code must be ${RECOVERY_CODE_BYTES} bytes, got ${bytes.length}`);
  }
  return bytes;
}

/** The first 10 bits of SHA-256 of the 20 bytes. A typing mistake passes 1 time in 1024, so "no account found for
 *  this code" must always say to check each character. */
function checkValue(bytes: Uint8Array): number {
  const h = sha256(bytes);
  return (h[0]! << 2) | (h[1]! >> 6);
}

/** The printed form of a code's 20 bytes. */
export function formatRecoveryCode(bytes: Uint8Array): string {
  codeBytes(bytes);
  let symbols = "";
  let acc = 0;
  let bits = 0;
  for (const b of bytes) {
    acc = (acc << 8) | b;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      symbols += RECOVERY_CODE_ALPHABET[(acc >> bits) & 31];
    }
    acc &= (1 << bits) - 1;
  }
  const check = checkValue(bytes);
  symbols += RECOVERY_CODE_ALPHABET[check >> 5]! + RECOVERY_CODE_ALPHABET[check & 31]!;
  const groups = [RECOVERY_CODE_PREFIX];
  for (let i = 0; i < DATA_SYMBOLS; i += GROUP) groups.push(symbols.slice(i, i + GROUP));
  groups.push(symbols.slice(DATA_SYMBOLS));
  return groups.join("-");
}

/** A fresh recovery code. Show `code` once; derive the door keys from `bytes`, then zero them. */
export function newRecoveryCode(): { code: string; bytes: Uint8Array } {
  const bytes = crypto.getRandomValues(new Uint8Array(RECOVERY_CODE_BYTES));
  return { code: formatRecoveryCode(bytes), bytes };
}

/** Letters and digits only, upper case, O as 0 and I / L as 1. Anything left that is not ASCII is a character the
 *  code cannot hold: refused, never case-mapped (Unicode upper-casing can change a string's length). */
function normalise(input: string): string | null {
  const kept = input.normalize("NFKC").replace(/[^\p{L}\p{N}]/gu, "");
  if (!/^[A-Za-z0-9]*$/.test(kept)) return null;
  return kept.toUpperCase().replace(/O/g, "0").replace(/[IL]/g, "1");
}

/** A typed recovery code's 20 bytes, or a `RecoveryCodeError` naming what is wrong. */
export function parseRecoveryCode(input: string): Uint8Array {
  const text = normalise(input);
  if (text === null) throw new RecoveryCodeError("character");
  const prefix = normalise(RECOVERY_CODE_PREFIX)!;
  if (!text.startsWith(prefix)) throw new RecoveryCodeError("prefix");
  const body = text.slice(prefix.length);
  if (body.length !== DATA_SYMBOLS + CHECK_SYMBOLS) throw new RecoveryCodeError("length");
  const values: number[] = [];
  for (const ch of body) {
    const v = RECOVERY_CODE_ALPHABET.indexOf(ch);
    if (v < 0) throw new RecoveryCodeError("character");
    values.push(v);
  }
  const bytes = new Uint8Array(RECOVERY_CODE_BYTES);
  let acc = 0;
  let bits = 0;
  let out = 0;
  for (const v of values.slice(0, DATA_SYMBOLS)) {
    acc = (acc << 5) | v;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes[out++] = (acc >> bits) & 0xff;
      acc &= (1 << bits) - 1;
    }
  }
  const check = (values[DATA_SYMBOLS]! << 5) | values[DATA_SYMBOLS + 1]!;
  if (check !== checkValue(bytes)) {
    bytes.fill(0);
    throw new RecoveryCodeError("check");
  }
  return bytes;
}

/** A code's 32-byte root. The caller zeroes it. */
export function recoveryCodeRoot(bytes: Uint8Array): Uint8Array {
  return hkdf(sha256, codeBytes(bytes), new Uint8Array(0), utf8ToBytes(RECOVERY_CODE_ROOT_INFO), 32);
}

/**
 * Every key a code's door has - what the sign-in window hands the app, so the code itself never leaves the window.
 * Four keys and no more: no `seed`, no `seedKek` (a code never created an account and never locks a device's seed).
 * Private keys only; the app computes the addresses and the box keypair.
 */
export interface RecoveryCodeDoorKeys {
  /** keccak256(root): the Safe owner key of the code's door. */
  ownerKey: Uint8Array;
  /** The seed of the door's X-Wing box key, which the key ring seals the account secret to. */
  boxSeed: Uint8Array;
  /** The key that owns the door's portability envelope SOC. */
  portabilitySocKey: Uint8Array;
  /** The seed of the envelope's HPKE recipient key. */
  portabilityHpkeSeed: Uint8Array;
}

export function recoveryCodeDoorKeys(bytes: Uint8Array): RecoveryCodeDoorKeys {
  const root = recoveryCodeRoot(bytes);
  try {
    return {
      ownerKey: passkeyOwnerKey(root),
      boxSeed: passkeyBoxSeed(root),
      portabilitySocKey: portabilitySocOwnerPrivateKey(root),
      portabilityHpkeSeed: portabilityHpkeSeed(root),
    };
  } finally {
    root.fill(0);
  }
}
