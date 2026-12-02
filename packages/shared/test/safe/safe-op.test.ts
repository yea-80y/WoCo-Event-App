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
  assert.equal(
    encodeSafeOpSignature(DEPLOYED_OP, [{ owner: HH0, signature: sig }]),
    `0x0000692e2c00000070dbd880${sig.slice(2)}`,
  );
  assert.equal(recoverSafeOpSigner(DEPLOYED_OP, 8453, sig), HH0);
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

test("owner signatures go in ascending owner order, one per owner, v 27/28 only", () => {
  const a = { owner: "0x00000000000000000000000000000000000000Aa", signature: `0x${"aa".repeat(64)}1b` };
  const b = { owner: "0x0000000000000000000000000000000000000Bb0", signature: `0x${"bb".repeat(64)}1c` };
  const times = "0000692e2c00000070dbd880";
  assert.equal(encodeSafeOpSignature(DEPLOYED_OP, [b, a]), `0x${times}${"aa".repeat(64)}1b${"bb".repeat(64)}1c`);
  assert.equal(encodeSafeOpSignature(DEPLOYED_OP, [a, b]), `0x${times}${"aa".repeat(64)}1b${"bb".repeat(64)}1c`);
  assert.throws(() => encodeSafeOpSignature(DEPLOYED_OP, [a, { ...a, owner: a.owner.toLowerCase() }]), /one signature per owner/);
  assert.throws(() => encodeSafeOpSignature(DEPLOYED_OP, []), /at least one/);
  for (const v of ["00", "01", "1d", "1f", "20"]) {
    assert.throws(() => encodeSafeOpSignature(DEPLOYED_OP, [{ ...a, signature: `0x${"aa".repeat(64)}${v}` }]), /v must be 27 or 28/);
  }
  assert.throws(() => encodeSafeOpSignature(DEPLOYED_OP, [{ ...a, signature: `0x${"aa".repeat(64)}` }]), /65 bytes/);
  assert.throws(() => encodeSafeOpSignature(DEPLOYED_OP, [{ ...a, owner: "0xaa" }]), /owner/);
  assert.equal(encodeSafeOpSignature(EDGE_OP, [a]).slice(0, 26), `0x${"0".repeat(24)}`, "no bounds = zero times");
});
