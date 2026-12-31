/**
 * Who signed a stored SOC (`swarm/soc-signer.ts`) is what bee-js says, for a sound signature and a
 * damaged one alike; only bytes that Bee itself refuses are refused earlier.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PrivateKey, Signature } from "@ethersphere/bee-js";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { bytesToHex, concatBytes, hexToBytes, utf8ToBytes } from "@noble/hashes/utils.js";
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { calculateCacAddress, encodeSpan, socSignDigest } from "../../src/swarm/soc.ts";
import { socSigner } from "../../src/swarm/soc-signer.ts";

const N = secp256k1.Point.Fn.ORDER;
const bytes = (seed: string) => keccak_256(utf8ToBytes(seed));
const be32 = (n: bigint) => hexToBytes(n.toString(16).padStart(64, "0"));

function signed(seed: string) {
  const key = new PrivateKey(bytes(`key ${seed}`));
  const payload = utf8ToBytes(`what ${seed} says`);
  const identifier = bytes(`id ${seed}`);
  const cac = calculateCacAddress(encodeSpan(payload.length), payload);
  const signature = key.sign(socSignDigest(identifier, cac)).toUint8Array();
  return { owner: key.publicKey().address().toHex().replace(/^0x/, "").toLowerCase(), identifier, cac, signature };
}
/** bee-js's answer; null where it throws. */
function beeJs({ identifier, cac }: { identifier: Uint8Array; cac: Uint8Array }, signature: Uint8Array): string | null {
  try {
    return new Signature(signature).recoverPublicKey(socSignDigest(identifier, cac)).address().toHex().replace(/^0x/, "").toLowerCase();
  } catch {
    return null;
  }
}
const withV = (s: Uint8Array, v: number) => concatBytes(s.subarray(0, 64), Uint8Array.of(v));

test("a signature bee-js made names its signer, whichever of the two forms it has", () => {
  const forms = new Set<number>();
  for (let i = 0; i < 12; i++) {
    const s = signed(`fox ${i}`);
    forms.add(s.signature[64]!);
    assert.equal(socSigner(s.identifier, s.cac, s.signature), s.owner);
    // The same signature with its high S, as another library may write it: Bee takes it, and so does bee-js.
    const high = concatBytes(s.signature.subarray(0, 32), be32(N - BigInt(`0x${bytesToHex(s.signature.subarray(32, 64))}`)), Uint8Array.of(s.signature[64] === 27 ? 28 : 27));
    assert.equal(socSigner(s.identifier, s.cac, high), s.owner);
    assert.equal(beeJs(s, high), s.owner);
  }
  assert.deepEqual([...forms].sort(), [27, 28]);
});

test("anything changed names somebody else, the same somebody bee-js names, or nobody", () => {
  const s = signed("hare");
  const flipped = (b: Uint8Array, at: number) => b.map((x, i) => (i === at ? x ^ 1 : x));
  for (const at of [0, 9, 31, 32, 45, 63]) {
    const bad = flipped(s.signature, at);
    const mine = socSigner(s.identifier, s.cac, bad);
    assert.notEqual(mine, s.owner);
    if (mine !== null) assert.equal(mine, beeJs(s, bad), `byte ${at}`);
    else assert.notEqual(beeJs(s, bad), s.owner);
  }
  const other = withV(s.signature, s.signature[64] === 27 ? 28 : 27);
  assert.equal(socSigner(s.identifier, s.cac, other), beeJs(s, other));
  assert.notEqual(socSigner(s.identifier, s.cac, other), s.owner);
  assert.notEqual(socSigner(flipped(s.identifier, 3), s.cac, s.signature), s.owner);
  assert.notEqual(socSigner(s.identifier, flipped(s.cac, 3), s.signature), s.owner);
});

test("bytes that are no signature name nobody, and never throw", () => {
  const s = signed("owl");
  const [zero, max, order] = [new Uint8Array(32), new Uint8Array(32).fill(255), be32(N)];
  const [r, sPart, v] = [s.signature.subarray(0, 32), s.signature.subarray(32, 64), s.signature.subarray(64)];
  for (const bad of [new Uint8Array(0), s.signature.subarray(0, 64), concatBytes(s.signature, v), concatBytes(zero, sPart, v), concatBytes(r, zero, v), concatBytes(max, sPart, v), concatBytes(r, max, v), concatBytes(r, order, v), new Uint8Array(65)]) {
    assert.equal(socSigner(s.identifier, s.cac, bad), null, bytesToHex(bad));
  }
  for (const last of [0, 1, 2, 26, 29, 30, 31, 255]) assert.equal(socSigner(s.identifier, s.cac, withV(s.signature, last)), null, `last byte ${last}`);

  // 29 and 30 are for a point past the curve's order: such a signature does recover to somebody, and is not one of Ethereum's two forms.
  const past = Array.from({ length: 40 }, (_, k) => BigInt(k + 1)).find((k) => {
    try {
      return secp256k1.Point.fromBytes(concatBytes(Uint8Array.of(2), be32(N + k)));
    } catch {
      return false;
    }
  })!;
  const odd = concatBytes(be32(past), sPart);
  assert.ok(secp256k1.Signature.fromBytes(concatBytes(Uint8Array.of(2), odd), "recovered").recoverPublicKey(bytes("any")));
  for (const last of [29, 30]) assert.equal(socSigner(s.identifier, s.cac, concatBytes(odd, Uint8Array.of(last))), null, `past the order, ${last}`);
});

test("every read of a signed chunk asks here, not bee-js", () => {
  for (const file of ["apps/server/src/lib/swarm/soc-read.ts", "apps/server/src/lib/swarm/soc-upload.ts", "apps/web/src/lib/swarm/soc-verify.ts", "packages/shared/src/swarm/feed-walk.ts"]) {
    const source = readFileSync(new URL(`../../../../${file}`, import.meta.url), "utf8");
    assert.match(source, /socSigner\(/, file);
    assert.doesNotMatch(source, /recoverPublicKey/, file);
  }
});
