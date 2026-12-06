/**
 * Who pays an account op's gas, as client and server both check it (Base + Safe move, Phase 4;
 * design = woco-ops `phase4-safe-gas-fable-20261202.md`, rules 11-12, 20-22, 24).
 *
 * The platform pays through Pimlico's verifying paymaster, and only WoCo's server asks it: the API
 * key alone sponsors anything, so it never leaves the server. One parser and one cost function
 * live here so the server's decision and the client's last check before signing cannot drift.
 *
 * WHAT PIMLICO SIGNS (singleton-paymaster `_getHash`, verifying mode; pinned against the deployed
 * contract's `getHash` in the tests): sender, nonce, initCode, callData, all five gas numbers, the
 * paymaster's own two gas limits, the mode byte and its validity window, and the chain id. It does
 * NOT cover `userOp.signature`, which on Safe carries the op's own validAfter/validUntil: those
 * are bound by the owner's signature, and the server checks them at `send` (rule 24).
 *
 * Pure and dependency-free (noble only), like the rest of `safe/`.
 */

import { secp256k1 } from "@noble/curves/secp256k1.js";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import type { SafeAccountCall } from "./calls.js";
import type { SafeOperation } from "./safe-op.js";

/**
 * The most one op may cost at its own limits and fee, in wei: the EntryPoint's required prefund.
 * Measured on Base 12-02: a normal op ~170x under it, the heaviest first op ~41x. The server's env
 * may only LOWER it: a higher server cap would only produce ops the client refuses.
 */
export const SAFE_MAX_OP_COST_WEI = 500_000_000_000_000n;

/**
 * Pimlico's singleton verifying paymaster for EntryPoint v0.7 (same address on every chain). Taken
 * from its first real answer on Base (2026-12-03); Pimlico has moved address before, so this pin
 * is a config change, never behind a delay. Code hash = keccak256(eth_getCode) on Base.
 */
export const SAFE_PAYMASTER_ADDRESS = "0x777777777777aec03fd955926dbf81597e66834c" as const;
export const SAFE_PAYMASTER_CODE_HASH = "0x337b6e1b6c2167c0528c5240c028ead407c673595b2820029b69741b76d98fbc" as const;

/** paymaster(20) ++ pmVerificationGas(16) ++ pmPostOpGas(16) ++ mode(1) ++ validUntil(6) ++ validAfter(6) ++ signature(65). */
export const SAFE_PAYMASTER_AND_DATA_BYTES = 130;
/** A sponsorship must leave at least this long to send the op (rule 21). */
export const PAYMASTER_MIN_LIFE_SECS = 60;
/** Pimlico signs for 10 min or 1 h on Base; anything longer is not an answer we asked for (rule 21). */
export const PAYMASTER_MAX_LIFE_SECS = 3_720;
/** `userOp.signature` of a one-owner op: validAfter(6) ++ validUntil(6) ++ r,s,v(65). */
export const SAFE_OP_SIGNATURE_BYTES = 77;
/** The longest an op the server relays may stay valid (rule 24): the client signs for ~3 min. */
export const SAFE_OP_SEND_MAX_SECS = 300;

const VERIFYING_MODE = 0;
const U128_MAX = (1n << 128n) - 1n;

/** An answer, op or signature the platform will not pay for or relay. */
export class SafeSponsorshipRefused extends Error {
  constructor(readonly reason: string) {
    super(`safe sponsorship: ${reason}`);
    this.name = "SafeSponsorshipRefused";
  }
}

function strictHex(v: unknown, what: string): string {
  const s = typeof v === "string" ? v.toLowerCase() : "";
  if (!/^0x(?:[0-9a-f]{2})*$/.test(s)) throw new SafeSponsorshipRefused(`${what} is not hex bytes`);
  return s;
}

export interface SponsoredPaymaster {
  paymaster: string;
  verificationGasLimit: bigint;
  postOpGasLimit: bigint;
  /** Pimlico's "allow every bundler" bit: either value is accepted. */
  allowAllBundlers: boolean;
  validUntil: number;
  validAfter: number;
  /** 0x + 65 bytes. */
  signature: string;
}

/**
 * Pimlico's `paymasterAndData`, or {@link SafeSponsorshipRefused}: exactly 130 bytes, the pinned
 * paymaster, verifying mode, a non-zero expiry. With `nowSecs` (the server's clock) also the
 * window: started, at least a minute left, at most ~1 h. The client passes no clock: its device's
 * is not trusted for this, and the server already checked.
 */
export function parseSponsoredPaymasterAndData(
  pad: unknown,
  opts: { nowSecs?: number; paymaster?: string } = {},
): SponsoredPaymaster {
  const h = strictHex(pad, "paymasterAndData");
  if ((h.length - 2) / 2 !== SAFE_PAYMASTER_AND_DATA_BYTES) throw new SafeSponsorshipRefused(`paymasterAndData is ${(h.length - 2) / 2} bytes`);
  const at = (from: number, to: number) => h.slice(2 + from * 2, 2 + to * 2);
  const paymaster = `0x${at(0, 20)}`;
  if (paymaster !== (opts.paymaster ?? SAFE_PAYMASTER_ADDRESS).toLowerCase()) throw new SafeSponsorshipRefused(`paymaster ${paymaster} is not pinned`);
  const modeByte = parseInt(at(52, 53), 16);
  if (modeByte >> 1 !== VERIFYING_MODE) throw new SafeSponsorshipRefused("not the verifying mode");
  const validUntil = parseInt(at(53, 59), 16);
  const validAfter = parseInt(at(59, 65), 16);
  if (validUntil === 0) throw new SafeSponsorshipRefused("a sponsorship without an expiry");
  if (opts.nowSecs !== undefined) {
    const now = opts.nowSecs;
    if (validAfter > now) throw new SafeSponsorshipRefused("a sponsorship that has not started");
    if (validUntil < now + PAYMASTER_MIN_LIFE_SECS) throw new SafeSponsorshipRefused("a sponsorship about to expire");
    if (validUntil > now + PAYMASTER_MAX_LIFE_SECS) throw new SafeSponsorshipRefused("a sponsorship valid for too long");
  }
  return {
    paymaster,
    verificationGasLimit: BigInt(`0x${at(20, 36)}`),
    postOpGasLimit: BigInt(`0x${at(36, 52)}`),
    allowAllBundlers: (modeByte & 1) === 1,
    validUntil,
    validAfter,
    signature: `0x${at(65, SAFE_PAYMASTER_AND_DATA_BYTES)}`,
  };
}

function u128Hex(n: bigint, what: string): string {
  if (typeof n !== "bigint" || n < 0n || n > U128_MAX) throw new SafeSponsorshipRefused(`${what} is not a uint128`);
  return n.toString(16).padStart(32, "0");
}

/** EntryPoint v0.7 `paymasterAndData` from the unpacked fields a bundler RPC answers with. */
export function packPaymasterAndData(paymaster: string, verificationGasLimit: bigint, postOpGasLimit: bigint, paymasterData: string): string {
  const p = strictHex(paymaster, "paymaster");
  if (p.length !== 42) throw new SafeSponsorshipRefused("paymaster is not an address");
  return `${p}${u128Hex(verificationGasLimit, "paymasterVerificationGasLimit")}${u128Hex(postOpGasLimit, "paymasterPostOpGasLimit")}${strictHex(paymasterData, "paymasterData").slice(2)}`;
}

/**
 * The EntryPoint's required prefund for `op` (`_getRequiredPrefund`): every gas limit, the
 * paymaster's two included, times the max fee. On Base the L1 data fee is inside
 * preVerificationGas. "0x" (no paymaster) counts no paymaster gas; a non-empty one too short to
 * hold its limits is refused.
 */
export function safeOpMaxCost(
  op: Pick<SafeOperation, "verificationGasLimit" | "callGasLimit" | "preVerificationGas" | "maxFeePerGas" | "paymasterAndData">,
): bigint {
  const pad = strictHex(op.paymasterAndData, "paymasterAndData");
  let pm = 0n;
  if (pad !== "0x") {
    if (pad.length < 2 + 52 * 2) throw new SafeSponsorshipRefused("paymasterAndData is short");
    pm = BigInt(`0x${pad.slice(42, 74)}`) + BigInt(`0x${pad.slice(74, 106)}`);
  }
  return (op.verificationGasLimit + op.callGasLimit + op.preVerificationGas + pm) * op.maxFeePerGas;
}

const word = (n: bigint | number) => BigInt(n).toString(16).padStart(64, "0");
const keccakHex = (hex: string) => bytesToHex(keccak_256(hexToBytes(hex.slice(2))));

/**
 * What Pimlico's paymaster signs (eth-signed) for `op` in verifying mode: keccak256(abi.encode(
 * keccak256(abi.encode(sender, nonce, accountGasLimits, preVerificationGas, gasFees,
 * keccak256(initCode), keccak256(callData), keccak256(paymasterAndData[:65]))), chainId)).
 * Equal to the deployed contract's `getHash(0, op)` (golden vectors in the test).
 */
export function paymasterVerifyingHash(op: SafeOperation, chainId: number | bigint): string {
  const pad = strictHex(op.paymasterAndData, "paymasterAndData");
  if ((pad.length - 2) / 2 < 65) throw new SafeSponsorshipRefused("paymasterAndData is short");
  const inner =
    op.safe.slice(2).toLowerCase().padStart(64, "0") +
    word(op.nonce) +
    u128Hex(op.verificationGasLimit, "verificationGasLimit") +
    u128Hex(op.callGasLimit, "callGasLimit") +
    word(op.preVerificationGas) +
    u128Hex(op.maxPriorityFeePerGas, "maxPriorityFeePerGas") +
    u128Hex(op.maxFeePerGas, "maxFeePerGas") +
    keccakHex(strictHex(op.initCode, "initCode")) +
    keccakHex(strictHex(op.callData, "callData")) +
    keccakHex(pad.slice(0, 2 + 65 * 2));
  return `0x${bytesToHex(keccak_256(hexToBytes(bytesToHex(keccak_256(hexToBytes(inner))) + word(BigInt(chainId)))))}`;
}

const ETH_SIGNED_32 = new TextEncoder().encode("\x19Ethereum Signed Message:\n32");

/**
 * Who signed `op`'s sponsorship (rule 22): the paymaster checks its signature with OpenZeppelin's
 * ECDSA over the eth-signed verifying hash, which refuses v outside {27, 28} and a high s, so
 * those are null here too. The caller then asks the paymaster's `signers(address)`.
 */
export function paymasterSignerOf(op: SafeOperation, chainId: number | bigint): string | null {
  try {
    const sig = parseSponsoredPaymasterAndData(op.paymasterAndData, { paymaster: op.paymasterAndData.slice(0, 42) }).signature;
    const raw = hexToBytes(sig.slice(2));
    const v = raw[64]!;
    if (v !== 27 && v !== 28) return null;
    const hash = hexToBytes(paymasterVerifyingHash(op, chainId).slice(2));
    const digest = new Uint8Array(ETH_SIGNED_32.length + 32);
    digest.set(ETH_SIGNED_32, 0);
    digest.set(hash, ETH_SIGNED_32.length);
    const recovered = new Uint8Array(65);
    recovered[0] = v - 27;
    recovered.set(raw.subarray(0, 64), 1);
    const s = secp256k1.Signature.fromBytes(recovered, "recovered");
    if (s.hasHighS()) return null;
    const pub = s.recoverPublicKey(keccak_256(digest)).toBytes(false);
    return `0x${bytesToHex(keccak_256(pub.subarray(1)).subarray(12))}`;
  } catch {
    return null;
  }
}

/** A one-owner `userOp.signature`, split. Refused unless exactly 77 bytes (the module has no length check of its own). */
export function splitSafeOpSignature(signature: unknown): { validAfter: number; validUntil: number; ownerSignature: string } {
  const h = strictHex(signature, "signature");
  if ((h.length - 2) / 2 !== SAFE_OP_SIGNATURE_BYTES) throw new SafeSponsorshipRefused(`signature is ${(h.length - 2) / 2} bytes`);
  return { validAfter: parseInt(h.slice(2, 14), 16), validUntil: parseInt(h.slice(14, 26), 16), ownerSignature: `0x${h.slice(26)}` };
}

// ── Classes (rules 11-12; owner decision 12-02) ─────────────────────────────

/**
 * - `upgrade`: the email-to-passkey swap. The one thing a LOCKED account is paid for, and only
 *   from its creator key (the server checks that against its read).
 * - `protective`: removals, alone or with their rotation (ring move, and the fixed-size organiser
 *   key the rotation carries, ledger v3). Never paid for a locked account (owner 12-02), but for an
 *   unlocked one they have their own budget and their own lane, so a flood of other ops (a thief's
 *   ring moves) cannot hold a revoke up. A rotation with no removal stays standard.
 * - `standard`: everything else.
 */
export type SafeOpClass = "upgrade" | "protective" | "standard";

const LETTER: Record<SafeAccountCall["fn"], string> = {
  addOwner: "A",
  swapOwner: "S",
  removeOwner: "D",
  setAccountKey: "O",
  setRing: "R",
};

/** The calls as the grammar's letters (`calls.ts` header), e.g. "DDR". */
export function safeOpSequence(calls: readonly SafeAccountCall[]): string {
  return calls.map((c) => LETTER[c.fn]).join("");
}

export function safeOpClass(calls: readonly SafeAccountCall[]): SafeOpClass {
  const seq = safeOpSequence(calls);
  if (seq === "S") return "upgrade";
  if (/^D+(?:O{0,2}R)?$/.test(seq)) return "protective";
  return "standard";
}
