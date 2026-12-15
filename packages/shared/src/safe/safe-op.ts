/**
 * The SafeOp: what an account owner signs for one ERC-4337 user operation through
 * Safe4337Module 0.3.0, and the signature bytes the module reads back.
 *
 * Dependency-free on purpose: the sign-in window must compute the digest itself from the
 * fields it shows the person, never take a digest from the app. Signing goes through
 * `signTypedStatement`, which only ever signs a structured statement it hashed itself.
 * Byte-identical to the module's `getOperationHash` (golden vectors from the module on Base:
 * `test/safe/safe-op.test.ts`).
 *
 * Plain EIP-712 in the module's own shape: domain = {chainId, verifyingContract = the MODULE}
 * (no name or version). Every user-op field is covered except the signature, the gas fields as
 * the module unpacks them from the packed v0.7 words. The owner signs the digest itself (no
 * message prefix): Safe's `checkSignatures` recovers an ECDSA owner signature with v = 27/28
 * over the raw hash.
 */

import { keccak_256 } from "@noble/hashes/sha3.js";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import type { EIP712TypeField } from "../auth/eip712-digest.js";
import { eip712DigestHex } from "../auth/eip712-digest.js";
import { recoverTypedStatementSigner, signTypedStatement, type TypedStatement } from "../crypto/digest-signature.js";
import { ENTRY_POINT_V07_ADDRESS, SAFE_4337_MODULE_ADDRESS } from "./stack.js";

/** The SafeOp type, field for field as Safe4337Module 0.3.0 declares it (its typehash is pinned in the test). */
export const SAFE_OP_FIELDS: readonly EIP712TypeField[] = Object.freeze([
  { name: "safe", type: "address" },
  { name: "nonce", type: "uint256" },
  { name: "initCode", type: "bytes" },
  { name: "callData", type: "bytes" },
  { name: "verificationGasLimit", type: "uint128" },
  { name: "callGasLimit", type: "uint128" },
  { name: "preVerificationGas", type: "uint256" },
  { name: "maxPriorityFeePerGas", type: "uint128" },
  { name: "maxFeePerGas", type: "uint128" },
  { name: "paymasterAndData", type: "bytes" },
  { name: "validAfter", type: "uint48" },
  { name: "validUntil", type: "uint48" },
  { name: "entryPoint", type: "address" },
]);

/** One user operation as the module hashes it. Hex fields are 0x-prefixed bytes ("0x" = empty). */
export interface SafeOperation {
  /** The account (userOp.sender). */
  safe: string;
  nonce: bigint;
  /** Packed v0.7 initCode: factory ++ factoryData, or "0x" once deployed. */
  initCode: string;
  callData: string;
  verificationGasLimit: bigint;
  callGasLimit: bigint;
  preVerificationGas: bigint;
  maxPriorityFeePerGas: bigint;
  maxFeePerGas: bigint;
  /** Packed v0.7 paymasterAndData: paymaster ++ uint128 ++ uint128 ++ data, or "0x". */
  paymasterAndData: string;
  /** Unix seconds; 0 = no lower bound. */
  validAfter: number;
  /** Unix seconds; 0 = no expiry. */
  validUntil: number;
}

const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const BYTES_RE = /^0x(?:[0-9a-fA-F]{2})*$/;
const U48 = 2 ** 48 - 1;

function checkUint(v: unknown, bits: number, what: string): void {
  if (typeof v !== "bigint" || v < 0n || v >= 1n << BigInt(bits)) throw new RangeError(`safe op: ${what} out of range`);
}

function checkTime(v: unknown, what: string): void {
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0 || v > U48) throw new RangeError(`safe op: ${what} out of range`);
}

function checkBytes(v: unknown, what: string): void {
  if (typeof v !== "string" || !BYTES_RE.test(v)) throw new Error(`safe op: ${what} must be 0x-prefixed bytes`);
}

/** Refuse any op a v0.7 user operation could not carry, so nothing unsendable is ever signed. */
function checkOp(op: SafeOperation): void {
  if (typeof op.safe !== "string" || !ADDRESS_RE.test(op.safe)) throw new Error("safe op: safe must be a 20-byte address");
  checkUint(op.nonce, 256, "nonce");
  checkBytes(op.initCode, "initCode");
  checkBytes(op.callData, "callData");
  checkUint(op.verificationGasLimit, 128, "verificationGasLimit");
  checkUint(op.callGasLimit, 128, "callGasLimit");
  checkUint(op.preVerificationGas, 256, "preVerificationGas");
  checkUint(op.maxPriorityFeePerGas, 128, "maxPriorityFeePerGas");
  checkUint(op.maxFeePerGas, 128, "maxFeePerGas");
  checkBytes(op.paymasterAndData, "paymasterAndData");
  checkTime(op.validAfter, "validAfter");
  checkTime(op.validUntil, "validUntil");
}

/** The op as an EIP-712 statement on `chainId`: what the owner signs. */
export function safeOpStatement(op: SafeOperation, chainId: number | bigint): TypedStatement {
  checkOp(op);
  if (BigInt(chainId) <= 0n) throw new RangeError("safe op: chainId out of range");
  return {
    domain: { chainId: BigInt(chainId), verifyingContract: SAFE_4337_MODULE_ADDRESS },
    primaryType: "SafeOp",
    fields: SAFE_OP_FIELDS,
    message: {
      safe: op.safe.toLowerCase(),
      nonce: op.nonce,
      initCode: op.initCode,
      callData: op.callData,
      verificationGasLimit: op.verificationGasLimit,
      callGasLimit: op.callGasLimit,
      preVerificationGas: op.preVerificationGas,
      maxPriorityFeePerGas: op.maxPriorityFeePerGas,
      maxFeePerGas: op.maxFeePerGas,
      paymasterAndData: op.paymasterAndData,
      validAfter: op.validAfter,
      validUntil: op.validUntil,
      entryPoint: ENTRY_POINT_V07_ADDRESS,
    },
  };
}

/** The digest the module computes for `op` on `chainId` (`getOperationHash`), 0x-prefixed. */
export function safeOpDigest(op: SafeOperation, chainId: number | bigint): string {
  const s = safeOpStatement(op, chainId);
  return eip712DigestHex(s.domain, s.primaryType, s.fields, s.message);
}

/**
 * An owner's signature over `op` on `chainId`: r ++ s ++ v (v = 27/28, low s).
 *
 * Refuses an op that never expires or whose window is empty: a signed op with `validUntil` 0
 * can be held and landed whenever its nonce is unused, which under a fresh nonce key is always.
 * Only the SIGNER refuses; the digest and recovery above stay faithful to the module for any op.
 * How long a window may be is the caller's rule (the window and the paymaster policy).
 */
export function signSafeOp(op: SafeOperation, chainId: number | bigint, ownerPrivateKey: Uint8Array): string {
  const statement = safeOpStatement(op, chainId);
  if (op.validUntil === 0 || op.validAfter >= op.validUntil) {
    throw new RangeError("safe op: refusing to sign an op without an expiry after its start");
  }
  return signTypedStatement(statement, ownerPrivateKey);
}

/**
 * EntryPoint v0.7's `getUserOpHash` for `op` on `chainId` (0x-prefixed): the id its
 * `UserOperationEvent` is logged under. Computed locally so an op whose send threw can still be
 * looked for. Not what the owner signs (that is {@link safeOpDigest}).
 */
export function entryPointUserOpHash(op: SafeOperation, chainId: number | bigint): string {
  checkOp(op);
  const w = (n: bigint) => n.toString(16).padStart(64, "0");
  const h = (hex: string) => bytesToHex(keccak_256(hexToBytes(hex.slice(2))));
  const u128s = (hi: bigint, lo: bigint) => hi.toString(16).padStart(32, "0") + lo.toString(16).padStart(32, "0");
  const packed =
    op.safe.slice(2).toLowerCase().padStart(64, "0") +
    w(op.nonce) +
    h(op.initCode) +
    h(op.callData) +
    u128s(op.verificationGasLimit, op.callGasLimit) +
    w(op.preVerificationGas) +
    u128s(op.maxPriorityFeePerGas, op.maxFeePerGas) +
    h(op.paymasterAndData);
  const inner = bytesToHex(keccak_256(hexToBytes(packed)));
  return `0x${bytesToHex(keccak_256(hexToBytes(inner + ENTRY_POINT_V07_ADDRESS.slice(2).toLowerCase().padStart(64, "0") + w(BigInt(chainId)))))}`;
}

/** The lowercase owner address that signed `op` on `chainId`, or null for a non-canonical signature. */
export function recoverSafeOpSigner(op: SafeOperation, chainId: number | bigint, signature: unknown): string | null {
  return recoverTypedStatementSigner(safeOpStatement(op, chainId), signature);
}

/**
 * `userOp.signature` for the module: uint48 validAfter ++ uint48 validUntil ++ the owners'
 * signatures, concatenated in ascending signer order (Safe's `checkNSignatures` rejects any
 * other order and any repeated owner). The times are the op's own: they are inside the signed
 * digest. Each signer is RECOVERED from `op` here, never taken from a label, so a mismatch fails
 * at once instead of at the bundler. Only canonical ECDSA signatures (v = 27/28, low s): v = 0/1
 * (contract or pre-approved hash) and v > 30 (eth_sign) are other rules inside Safe, never one
 * WoCo produces. Whether each signer is an OWNER is the chain's question, not this function's.
 */
export function encodeSafeOpSignature(op: SafeOperation, chainId: number | bigint, signatures: readonly string[]): string {
  if (signatures.length === 0) throw new Error("safe op: at least one owner signature");
  const sorted = signatures
    .map((signature) => {
      const sig = typeof signature === "string" ? signature.toLowerCase() : signature;
      const signer = recoverSafeOpSigner(op, chainId, sig);
      if (signer === null) throw new Error("safe op: a signature is not a canonical signature over this op");
      return { owner: BigInt(signer), sig: (sig as string).slice(2) };
    })
    .sort((a, b) => (a.owner < b.owner ? -1 : a.owner > b.owner ? 1 : 0));
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i]!.owner === sorted[i - 1]!.owner) throw new Error("safe op: one signature per owner");
  }
  const hex6 = (t: number) => t.toString(16).padStart(12, "0");
  return `0x${hex6(op.validAfter)}${hex6(op.validUntil)}${sorted.map((s) => s.sig).join("")}`;
}

/**
 * A valid-length, recoverable-shaped owner signature (65 bytes, no 0x) that is nobody's: what a
 * bundler simulates validation with before the real one exists (Pimlico's stub for one owner).
 * Validation then FAILS without reverting, at about the gas a real one costs.
 */
export const SAFE_OP_STUB_OWNER_SIGNATURE = `${"f".repeat(31)}${"0".repeat(33)}7${"a".repeat(63)}1c`;

/** The 77-byte `userOp.signature` an estimate is asked with: no start, the op's own end, the stub. */
export function safeOpStubSignature(validUntil: number): string {
  if (!Number.isSafeInteger(validUntil) || validUntil <= 0 || validUntil >= 2 ** 48) throw new Error("safe op: bad validUntil");
  return `0x${"0".repeat(12)}${validUntil.toString(16).padStart(12, "0")}${SAFE_OP_STUB_OWNER_SIGNATURE}`;
}
