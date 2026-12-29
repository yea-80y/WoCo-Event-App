/**
 * The recovery code (two doors PR 1; Fable 12-12 Q2, plan check 12-29 Q1). The vectors pin the whole chain - typed
 * text -> 20 bytes -> root -> the four door keys -> owner address -> box key ref -> envelope SOC owner -> door-kind
 * chunk address and payload bytes - so no label, alphabet or step can move without this file failing.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import {
  RECOVERY_CODE_ALPHABET,
  RECOVERY_CODE_BYTES,
  RECOVERY_CODE_PREFIX,
  RECOVERY_CODE_ROOT_INFO,
  RecoveryCodeError,
  formatRecoveryCode,
  newRecoveryCode,
  parseRecoveryCode,
  recoveryCodeDoorKeys,
  recoveryCodeRoot,
} from "../../src/crypto/recovery-code.js";
import { passkeyAccountKeys } from "../../src/crypto/passkey-prf.js";
import { addressForPrivateKey } from "../../src/crypto/secp-hkdf.js";
import { passkeyBoxKeypairFromSeed } from "../../src/keyring/account-secret.js";
import { boxKeyRefOf } from "../../src/keyring/ring.js";
import { calculateSocAddress } from "../../src/swarm/soc.js";
import { doorKindRecordBytes, doorKindSocIdentifier } from "../../src/keyring/door-kind.js";

interface Vector {
  bytes: string;
  code: string;
  typed?: string;
  root: string;
  ownerKey: string;
  boxSeed: string;
  portabilitySocKey: string;
  portabilityHpkeSeed: string;
  ownerAddress: string;
  boxKeyRef: string;
  envelopeOwner: string;
  doorKindChunk: string;
}
const V = JSON.parse(readFileSync(new URL("./recovery-code-v1.json", import.meta.url), "utf8")) as {
  parent: string;
  doorKindIdentifier: string;
  doorKindPayload: string;
  vectors: Vector[];
};

test("FROZEN: the constants, byte for byte", () => {
  assert.equal(RECOVERY_CODE_BYTES, 20);
  assert.equal(RECOVERY_CODE_PREFIX, "WOCO1");
  assert.equal(RECOVERY_CODE_ROOT_INFO, "woco/recovery-code/v1/root");
  assert.equal(RECOVERY_CODE_ALPHABET, "0123456789ABCDEFGHJKMNPQRSTVWXYZ");
});

test("the versions are tied: a WOCO{n} code derives under label v{n}", () => {
  const prefixVersion = RECOVERY_CODE_PREFIX.match(/^WOCO(\d+)$/)?.[1];
  const labelVersion = RECOVERY_CODE_ROOT_INFO.match(/^woco\/recovery-code\/v(\d+)\/root$/)?.[1];
  assert.ok(prefixVersion && labelVersion);
  assert.equal(prefixVersion, labelVersion);
});

test("FROZEN: every vector, through the whole chain", () => {
  assert.equal(V.vectors.length, 3);
  for (const v of V.vectors) {
    const bytes = hexToBytes(v.bytes);
    assert.equal(formatRecoveryCode(bytes), v.code, "printed form");
    assert.equal(bytesToHex(parseRecoveryCode(v.code)), v.bytes, "read back");
    if (v.typed) assert.equal(bytesToHex(parseRecoveryCode(v.typed)), v.bytes, "typed the forgiving way");
    assert.equal(bytesToHex(recoveryCodeRoot(bytes)), v.root, "root");
    const k = recoveryCodeDoorKeys(bytes);
    assert.equal(bytesToHex(k.ownerKey), v.ownerKey, "owner key");
    assert.equal(bytesToHex(k.boxSeed), v.boxSeed, "box seed");
    assert.equal(bytesToHex(k.portabilitySocKey), v.portabilitySocKey, "envelope SOC key");
    assert.equal(bytesToHex(k.portabilityHpkeSeed), v.portabilityHpkeSeed, "envelope HPKE seed");
    const owner = addressForPrivateKey(k.ownerKey).toLowerCase();
    assert.equal(owner, v.ownerAddress, "owner address");
    assert.equal(boxKeyRefOf(passkeyBoxKeypairFromSeed(k.boxSeed).publicKey), v.boxKeyRef, "box key ref");
    assert.equal(addressForPrivateKey(k.portabilitySocKey).toLowerCase(), v.envelopeOwner, "envelope owner");
    const chunk = calculateSocAddress(doorKindSocIdentifier(), hexToBytes(owner.slice(2)));
    assert.equal(bytesToHex(chunk), v.doorKindChunk, "door-kind chunk address");
  }
  assert.equal(bytesToHex(doorKindSocIdentifier()), V.doorKindIdentifier);
  assert.equal(bytesToHex(doorKindRecordBytes(V.parent)), V.doorKindPayload);
});

test("the door keys are the passkey labels applied to the root, and only four of them (T2.2)", () => {
  const bytes = hexToBytes(V.vectors[2]!.bytes);
  const root = recoveryCodeRoot(bytes);
  const k = recoveryCodeDoorKeys(bytes);
  assert.deepEqual(Object.keys(k).sort(), ["boxSeed", "ownerKey", "portabilityHpkeSeed", "portabilitySocKey"]);
  const asPasskey = passkeyAccountKeys(root);
  assert.deepEqual(k.ownerKey, asPasskey.ownerKey);
  assert.deepEqual(k.boxSeed, asPasskey.boxSeed);
  assert.deepEqual(k.portabilitySocKey, asPasskey.portabilitySocKey);
  assert.deepEqual(k.portabilityHpkeSeed, asPasskey.portabilityHpkeSeed);
});

test("SOURCE PIN: a code never derives the identity seed or the seed lock (T2.2)", () => {
  const src = readFileSync(new URL("../../src/crypto/recovery-code.ts", import.meta.url), "utf8");
  const code = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
  for (const name of ["passkeyIdentitySeed", "passkeySeedKek", "passkeyAccountKeys", "PASSKEY_SEED_INFO", "PASSKEY_SEED_KEK_INFO"]) {
    assert.ok(!code.includes(name), `recovery-code.ts must not use ${name}`);
  }
});

test("SOURCE PIN: a code is never a login kind (T2.8)", () => {
  const src = readFileSync(new URL("../../src/auth/types.ts", import.meta.url), "utf8");
  // The whole declaration, to its semicolon, so a kind added on a new line is still seen (Fable PR 1 review nit 4).
  const decl = src.match(/export type AuthKind\b[^;]*;/)?.[0];
  assert.ok(decl, "AuthKind declaration not found");
  assert.ok(!/code|recovery/i.test(decl!), `AuthKind must have no code kind: ${decl}`);
});

test("reading is forgiving about form and strict about content", () => {
  const { code, bytes } = newRecoveryCode();
  assert.equal(code.length, "WOCO1-".length + 8 * 5 + 2);
  assert.match(code, /^WOCO1(-[0-9A-HJKMNP-TV-Z]{4}){8}-[0-9A-HJKMNP-TV-Z]{2}$/);
  const forms = [
    code,
    code.toLowerCase(),
    code.replace(/-/g, ""),
    code.replace(/-/g, " "),
    code.replace(/-/g, "\u2014"), // a word processor's long dash
    code.replace(/-/g, "\u00a0"), // a no-break space
    code.split("").join("\u200b"), // invisible characters between every symbol
    code.replace(/0/g, "O").replace(/1/g, "l"),
    `\n\t ${code} \n`,
    code.replace("WOCO1", "\uff37\uff2f\uff23\uff2f\uff11"), // full-width letters
  ];
  for (const f of forms) assert.deepEqual(parseRecoveryCode(f), bytes, JSON.stringify(f));
});

test("refusals name what is wrong", () => {
  const { code } = newRecoveryCode();
  const problem = (input: string) => {
    try {
      parseRecoveryCode(input);
      return "accepted";
    } catch (e) {
      assert.ok(e instanceof RecoveryCodeError);
      return e.problem;
    }
  };
  assert.equal(problem(code.replace("WOCO1", "WOCO2")), "prefix");
  assert.equal(problem(code.replace("WOCO1", "")), "prefix");
  assert.equal(problem(code.slice(0, -1)), "length");
  assert.equal(problem(code + "0"), "length");
  assert.equal(problem(code.replace(/-([0-9A-Z])/, "-U")), "character"); // U is not in the alphabet
  assert.equal(problem(code.replace(/-([0-9A-Z])/, "-\u0416")), "character"); // a Cyrillic letter
  // A letter whose upper case is ASCII is refused, never case-mapped: dotless i would become I and read as 1.
  assert.equal(problem(code.replace("WOCO1", "WOCO\u0131")), "character");
  assert.equal(problem(code.replace("WOCO1-", "WOCO1-\u00df")), "character"); // upper-cases to two letters
  assert.equal(problem(""), "prefix");
  // Changing one data symbol: the check refuses it unless it lands on the 1-in-1024 that passes.
  let refused = 0;
  const body = code.slice(6, 10);
  for (const ch of RECOVERY_CODE_ALPHABET) {
    if (ch === body[0]) continue;
    if (problem(code.slice(0, 6) + ch + code.slice(7)) === "check") refused++;
  }
  assert.ok(refused >= 29, `a changed symbol must almost always fail the check (${refused}/31)`);
});

test("the root and the keys refuse anything but 20 bytes", () => {
  for (const n of [0, 19, 21, 32]) {
    assert.throws(() => recoveryCodeRoot(new Uint8Array(n)), /20 bytes/);
    assert.throws(() => recoveryCodeDoorKeys(new Uint8Array(n)), /20 bytes/);
    assert.throws(() => formatRecoveryCode(new Uint8Array(n)), /20 bytes/);
  }
});

test("a code's root is never a passkey's: the same 32 bytes as a PRF output give other keys", () => {
  const bytes = hexToBytes(V.vectors[0]!.bytes);
  const padded = new Uint8Array(32);
  padded.set(bytes);
  const asPrf = passkeyAccountKeys(padded);
  const k = recoveryCodeDoorKeys(bytes);
  assert.notDeepEqual(k.ownerKey, asPrf.ownerKey);
  assert.notDeepEqual(k.boxSeed, asPrf.boxSeed);
});
