import { test } from "node:test";
import assert from "node:assert/strict";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import {
  SAFE_OP_FIELDS, encodeSafeOpSignature, recoverSafeOpSigner, safeOpDigest, signSafeOp, type SafeOperation,
} from "../../src/safe/safe-op.js";
import { safeAccountAddress, safeInitCode } from "../../src/safe/account.js";

/** `executeUserOp(0x…dEaD, 1, 0xa9059cbb, 0)`, built by viem. */
const EXECUTE =
  "0x7bb37428000000000000000000000000000000000000000000000000000000000000dead0000000000000000000000000000000000000000000000000000000000000001000000000000000000000000000000000000000000000000000000000000008000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000004a9059cbb00000000000000000000000000000000000000000000000000000000";

const FIRST_OP: SafeOperation = {
  safe: safeAccountAddress("0x70997970C51812dc3A010C7d01b50e0d17dc79C8"),
  nonce: 0n,
  initCode: safeInitCode("0x70997970C51812dc3A010C7d01b50e0d17dc79C8"),
  callData: EXECUTE,
  verificationGasLimit: 500_000n,
  callGasLimit: 100_000n,
  preVerificationGas: 60_000n,
  maxPriorityFeePerGas: 1_000_000n,
  maxFeePerGas: 12_000_000n,
  paymasterAndData: "0x777777777777aec03fd955926dbf81597e66834c0000000000000000000000000000c35000000000000000000000000000000001abcdef",
  validAfter: 1_764_633_600,
  validUntil: 1_764_637_200,
};

const EDGE_OP: SafeOperation = {
  safe: "0x4844dffa3dd31ae059c7f6d4423d93f07c51f15d",
  nonce: (123n << 64n) + 7n,
  initCode: "0x",
  callData: "0x",
  verificationGasLimit: (1n << 128n) - 1n,
  callGasLimit: 0n,
  preVerificationGas: (1n << 200n) + 5n,
  maxPriorityFeePerGas: 0n,
  maxFeePerGas: 1n << 127n,
  paymasterAndData: "0x",
  validAfter: 0,
  validUntil: 0,
};

/** On the Safe ALREADY DEPLOYED on Base for Hardhat's public test account #0 (see account.test.ts). */
const DEPLOYED_OP: SafeOperation = {
  safe: "0xfd8a78ae7924a1097c048672da0c131dc5e68c01",
  nonce: 0n,
  initCode: "0x",
  callData: EXECUTE,
  verificationGasLimit: 300_000n,
  callGasLimit: 100_000n,
  preVerificationGas: 50_000n,
  maxPriorityFeePerGas: 1_000_000n,
  maxFeePerGas: 10_000_000n,
  paymasterAndData: "0x",
  validAfter: 1_764_633_600,
  validUntil: 1_893_456_000,
};
const HH0_KEY = hexToBytes("ac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80");
const HH0 = "0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266";

test("the type is the module's: its typehash equals Safe4337Module 0.3.0 SAFE_OP_TYPEHASH", () => {
  const typeString = `SafeOp(${SAFE_OP_FIELDS.map((f) => `${f.type} ${f.name}`).join(",")})`;
  assert.equal(
    `0x${bytesToHex(keccak_256(new TextEncoder().encode(typeString)))}`,
    "0xc03dfc11d8b10bf9cf703d558958c8c42777f785d998c62060d85a4f0ef6ea7f",
  );
});

/** GOLDEN, from `Safe4337Module.getOperationHash` on Base (8453), 2026-12-02. */
test("digests equal the module's getOperationHash on Base", () => {
  assert.equal(safeOpDigest(FIRST_OP, 8453), "0x4e6e8f089715ab15c2123abff0802bb8e6639441f4f0ae43199b50e01acf3afa");
  assert.equal(safeOpDigest(EDGE_OP, 8453), "0x2da0f2e0e5b85da19fbb2abc7182afe56852f52a3c8e9aadea6e265d22536a94");
});

/**
 * GOLDEN, end to end: this signature, encoded as below, made the deployed Safe's
 * `validateUserOp` (eth_call as the EntryPoint, Base, 2026-12-02) return authorizer 0 with these
 * times; the same op signed by Hardhat #1 (not an owner) returned authorizer 1.
 */
test("an owner's signature is the one the deployed Safe accepted", () => {
  const sig = signSafeOp(DEPLOYED_OP, 8453, HH0_KEY);
  assert.equal(sig, "0xf1d68e8236440b18dfd76f0c804242ec1417bca2f34084d18b0a2cef2e2359250d7f20a1ca03f5601cd09219e33127d88a06c70f2e33316231efe3af8598efbe1c");
  assert.equal(encodeSafeOpSignature(DEPLOYED_OP, 8453, [sig]), `0x0000692e2c00000070dbd880${sig.slice(2)}`);
  assert.equal(recoverSafeOpSigner(DEPLOYED_OP, 8453, sig), HH0);
});

test("the signer refuses an op that never expires or whose window is empty", () => {
  for (const times of [
    { validAfter: 0, validUntil: 0 },
    { validAfter: 1_764_633_600, validUntil: 0 },
    { validAfter: 1_764_633_600, validUntil: 1_764_633_600 },
    { validAfter: 1_764_633_601, validUntil: 1_764_633_600 },
  ]) {
    assert.throws(() => signSafeOp({ ...DEPLOYED_OP, ...times }, 8453, HH0_KEY), /expiry/, JSON.stringify(times));
  }
  assert.match(signSafeOp({ ...DEPLOYED_OP, validAfter: 0, validUntil: 1 }, 8453, HH0_KEY), /^0x[0-9a-f]{130}$/);
  // The digest stays faithful to the module for any op, bounded or not (EDGE_OP is a chain vector).
  assert.match(safeOpDigest({ ...DEPLOYED_OP, validAfter: 0, validUntil: 0 }, 8453), /^0x[0-9a-f]{64}$/);
});

test("every field is signed: changing any one changes the digest", () => {
  const base = safeOpDigest(FIRST_OP, 8453);
  const changed: Partial<SafeOperation>[] = [
    { safe: "0x4844dffa3dd31ae059c7f6d4423d93f07c51f15d" },
    { nonce: 1n },
    { initCode: "0x" },
    { callData: `${EXECUTE.slice(0, -2)}01` },
    { verificationGasLimit: 500_001n },
    { callGasLimit: 100_001n },
    { preVerificationGas: 60_001n },
    { maxPriorityFeePerGas: 1_000_001n },
    { maxFeePerGas: 12_000_001n },
    { paymasterAndData: "0x" },
    { validAfter: FIRST_OP.validAfter + 1 },
    { validUntil: FIRST_OP.validUntil + 1 },
  ];
  assert.equal(changed.length, SAFE_OP_FIELDS.length - 1, "every field but the fixed entryPoint");
  const seen = new Set([base]);
  for (const c of changed) {
    const d = safeOpDigest({ ...FIRST_OP, ...c }, 8453);
    assert.ok(!seen.has(d), JSON.stringify(c, (_, v) => (typeof v === "bigint" ? v.toString() : v)));
    seen.add(d);
  }
  assert.notEqual(safeOpDigest(FIRST_OP, 1), base, "the chain is signed");
});

test("a signature never verifies for another op, chain or signer", () => {
  const sig = signSafeOp(DEPLOYED_OP, 8453, HH0_KEY);
  assert.notEqual(recoverSafeOpSigner({ ...DEPLOYED_OP, nonce: 1n }, 8453, sig), HH0);
  assert.notEqual(recoverSafeOpSigner(DEPLOYED_OP, 1, sig), HH0);
  assert.equal(recoverSafeOpSigner(DEPLOYED_OP, 8453, `${sig.slice(0, -2)}1d`), null, "v outside 27/28");
  assert.equal(recoverSafeOpSigner(DEPLOYED_OP, 8453, sig.slice(0, -2)), null, "short");
  assert.equal(recoverSafeOpSigner(DEPLOYED_OP, 8453, 42), null, "not a string");
});

test("refuses an op a v0.7 user operation cannot carry, before signing", () => {
  const bad: Partial<SafeOperation>[] = [
    { safe: "0x1234" },
    { nonce: -1n },
    { nonce: 1n << 256n },
    { verificationGasLimit: 1n << 128n },
    { callGasLimit: 1n << 128n },
    { maxPriorityFeePerGas: 1n << 128n },
    { maxFeePerGas: 1n << 128n },
    { preVerificationGas: 1n << 256n },
    { nonce: 1 as unknown as bigint },
    { callData: "0x123" },
    { initCode: "abcd" },
    { paymasterAndData: "0xzz" },
    { validAfter: -1 },
    { validUntil: 2 ** 48 },
    { validUntil: 1.5 },
  ];
  for (const b of bad) {
    const op = { ...DEPLOYED_OP, ...b };
    assert.throws(() => safeOpDigest(op, 8453), undefined, JSON.stringify(b, (_, v) => (typeof v === "bigint" ? v.toString() : v)));
    assert.throws(() => signSafeOp(op, 8453, HH0_KEY));
  }
  assert.throws(() => safeOpDigest(DEPLOYED_OP, 0), /chainId/);
});

test("signatures go in ascending RECOVERED signer order, one per signer, canonical only", () => {
  // Hardhat #1 (0x7099…) sorts before #0 (0xf39f…), whatever order they are given in.
  const HH1_KEY = hexToBytes("59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");
  const s0 = signSafeOp(DEPLOYED_OP, 8453, HH0_KEY);
  const s1 = signSafeOp(DEPLOYED_OP, 8453, HH1_KEY);
  assert.equal(recoverSafeOpSigner(DEPLOYED_OP, 8453, s1), "0x70997970c51812dc3a010c7d01b50e0d17dc79c8");
  const times = "0000692e2c00000070dbd880";
  assert.equal(encodeSafeOpSignature(DEPLOYED_OP, 8453, [s0, s1]), `0x${times}${s1.slice(2)}${s0.slice(2)}`);
  assert.equal(encodeSafeOpSignature(DEPLOYED_OP, 8453, [s1, s0]), `0x${times}${s1.slice(2)}${s0.slice(2)}`);
  assert.equal(encodeSafeOpSignature(DEPLOYED_OP, 8453, [s0.toUpperCase().replace("0X", "0x")]), `0x${times}${s0.slice(2)}`, "case-insensitive input, lowercase output");
  assert.throws(() => encodeSafeOpSignature(DEPLOYED_OP, 8453, [s0, s0]), /one signature per owner/);
  assert.throws(() => encodeSafeOpSignature(DEPLOYED_OP, 8453, []), /at least one/);
  for (const v of ["00", "01", "1d", "1f", "20"]) {
    assert.throws(() => encodeSafeOpSignature(DEPLOYED_OP, 8453, [`${s0.slice(0, -2)}${v}`]), /canonical/, v);
  }
  assert.throws(() => encodeSafeOpSignature(DEPLOYED_OP, 8453, [s0.slice(0, -2)]), /canonical/, "short");
  assert.throws(() => encodeSafeOpSignature(DEPLOYED_OP, 8453, [42 as unknown as string]), /canonical/, "not a string");
  // A signature over another op recovers SOMEONE ELSE: it is encoded under that signer, and the
  // chain, not this function, says whether that signer is an owner.
  const other = signSafeOp({ ...DEPLOYED_OP, nonce: 1n }, 8453, HH0_KEY);
  assert.notEqual(encodeSafeOpSignature(DEPLOYED_OP, 8453, [other]), `0x${times}${s0.slice(2)}`);
  assert.equal(encodeSafeOpSignature(EDGE_OP, 8453, [signSafeOp({ ...EDGE_OP, validUntil: 1 }, 8453, HH0_KEY)]).slice(0, 26), `0x${"0".repeat(24)}`, "zero times encode as zeros");
});
