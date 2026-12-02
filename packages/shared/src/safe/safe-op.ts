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

/** An owner's signature over `op` on `chainId`: r ++ s ++ v (v = 27/28, low s). */
export function signSafeOp(op: SafeOperation, chainId: number | bigint, ownerPrivateKey: Uint8Array): string {
  return signTypedStatement(safeOpStatement(op, chainId), ownerPrivateKey);
}

/** The lowercase owner address that signed `op` on `chainId`, or null for a non-canonical signature. */
export function recoverSafeOpSigner(op: SafeOperation, chainId: number | bigint, signature: unknown): string | null {
  return recoverTypedStatementSigner(safeOpStatement(op, chainId), signature);
}

/** One owner's signature over a SafeOp. */
export interface OwnerSignature {
  owner: string;
  signature: string;
}

const SIG_RE = /^0x[0-9a-fA-F]{130}$/;

/**
 * `userOp.signature` for the module: uint48 validAfter ++ uint48 validUntil ++ the owners'
 * signatures, concatenated in ascending owner order (Safe's `checkNSignatures` rejects any
 * other order and any repeated owner). The times must be the op's own: they are inside the
 * signed digest. Only plain ECDSA owner signatures (v = 27/28) are accepted: v = 0/1
 * (contract or pre-approved hash) and v > 30 (eth_sign) are other rules inside Safe, never
 * one WoCo produces.
 */
export function encodeSafeOpSignature(op: SafeOperation, signatures: readonly OwnerSignature[]): string {
  checkTime(op.validAfter, "validAfter");
  checkTime(op.validUntil, "validUntil");
  if (signatures.length === 0) throw new Error("safe op: at least one owner signature");
  const sorted = signatures
    .map((s) => {
      if (typeof s.owner !== "string" || !ADDRESS_RE.test(s.owner)) throw new Error("safe op: owner must be a 20-byte address");
      if (typeof s.signature !== "string" || !SIG_RE.test(s.signature)) throw new Error("safe op: an owner signature is 65 bytes");
      const v = parseInt(s.signature.slice(130), 16);
      if (v !== 27 && v !== 28) throw new Error("safe op: owner signature v must be 27 or 28");
      return { owner: BigInt(s.owner), sig: s.signature.slice(2).toLowerCase() };
    })
    .sort((a, b) => (a.owner < b.owner ? -1 : a.owner > b.owner ? 1 : 0));
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i]!.owner === sorted[i - 1]!.owner) throw new Error("safe op: one signature per owner");
  }
  const hex6 = (t: number) => t.toString(16).padStart(12, "0");
  return `0x${hex6(op.validAfter)}${hex6(op.validUntil)}${sorted.map((s) => s.sig).join("")}`;
}
