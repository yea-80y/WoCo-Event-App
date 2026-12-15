import { test } from "node:test";
import assert from "node:assert/strict";
import {
  PAYMASTER_MAX_LIFE_SECS,
  PAYMASTER_MIN_LIFE_SECS,
  SAFE_MAX_OP_COST_WEI,
  SAFE_PAYMASTER_ADDRESS,
  SafeSponsorshipRefused,
  packPaymasterAndData,
  parseSponsoredPaymasterAndData,
  paymasterSignerOf,
  paymasterVerifyingHash,
  safeOpClass,
  safeOpMaxCost,
  safeOpSequence,
  splitSafeOpSignature,
} from "../../src/safe/sponsorship.js";
import { entryPointUserOpHash, recoverSafeOpSigner, type SafeOperation } from "../../src/safe/safe-op.js";
import type { SafeAccountCall } from "../../src/safe/calls.js";
import { REAL_OP, REAL_OWNER, REAL_PAYMASTER_SIGNER, REAL_SIGNATURE, REAL_USER_OP_HASH } from "./real-sponsored-op.js";

const PM = SAFE_PAYMASTER_ADDRESS;
const SIG = `${"ab".repeat(64)}1b`;
const t6 = (n: number) => n.toString(16).padStart(12, "0");
const u128 = (n: bigint) => n.toString(16).padStart(32, "0");
function pad(o: { pm?: string; vgl?: bigint; post?: bigint; mode?: string; until?: number; after?: number; sig?: string } = {}): string {
  return `${o.pm ?? PM}${u128(o.vgl ?? 46_456n)}${u128(o.post ?? 1n)}${o.mode ?? "00"}${t6(o.until ?? 1_000_600)}${t6(o.after ?? 0)}${o.sig ?? SIG}`;
}
const NOW = 1_000_000;
const refused = (fn: () => unknown, re: RegExp) =>
  assert.throws(fn, (e: unknown) => e instanceof SafeSponsorshipRefused && re.test((e as Error).message));

// ── Golden vectors: `getHash(0, op)` of the deployed paymaster on Base (eth_call, 2026-12-03,
// woco-ops safe-oracles/paymaster-hash-vectors.mts). ─────────────────────────

const GOLDEN: { op: SafeOperation; getHash: string }[] = [
  {
    op: {
      safe: "0x1111111111111111111111111111111111111111",
      nonce: 0n,
      initCode: "0x4e1dcf7ad4e460cfd30791ccc4f9c8a4f820ec671688f0b9",
      callData: "0x7bb37428deadbeef",
      verificationGasLimit: 437_317n,
      callGasLimit: 162_973n,
      preVerificationGas: 65_061n,
      maxPriorityFeePerGas: 1_207_500n,
      maxFeePerGas: 8_452_500n,
      paymasterAndData:
        "0x777777777777aec03fd955926dbf81597e66834c0000000000000000000000000000b578000000000000000000000000000000010000006b10b6c5000000000000abababababababababababababababababababababababababababababababababababababababababababababababababababababababababababababababab1b",
      validAfter: 0,
      validUntil: 0,
    },
    getHash: "0xc7545e15215b6cf215c80eb6823159746943b24615d5868c679f2199fab448ad",
  },
  {
    op: {
      safe: "0xb3fb736ec0c92f110dfa8ac654b9c210cd38d5da",
      nonce: 7n,
      initCode: "0x",
      callData: "0x7bb374280000000000000000000000009641d764fc13c8b624c04430c7356c1c7c8102e2",
      verificationGasLimit: 120_000n,
      callGasLimit: 90_000n,
      preVerificationGas: 50_000n,
      maxPriorityFeePerGas: 1_000_000n,
      maxFeePerGas: 6_000_000n,
      paymasterAndData:
        "0x777777777777aec03fd955926dbf81597e66834c00000000000000000000000000008a8e000000000000000000000000000000010100006b49d20000006b49aaf0abababababababababababababababababababababababababababababababababababababababababababababababababababababababababababababababab1b",
      validAfter: 0,
      validUntil: 0,
    },
    getHash: "0xe4f5b5e3029e4d504808da27df34193a5ef18ba1f8e6b15886824f5cfbc49de0",
  },
];

test("paymasterVerifyingHash equals the deployed paymaster's getHash", () => {
  for (const g of GOLDEN) assert.equal(paymasterVerifyingHash(g.op, 8453), g.getHash);
});

test("paymasterVerifyingHash covers every signed field, and not the op's own signature times", () => {
  const base = GOLDEN[1]!.op;
  const h = paymasterVerifyingHash(base, 8453);
  const changed: Partial<SafeOperation>[] = [
    { safe: "0xb3fb736ec0c92f110dfa8ac654b9c210cd38d5db" },
    { nonce: 8n },
    { initCode: "0x00" },
    { callData: "0x7bb37429" },
    { verificationGasLimit: 120_001n },
    { callGasLimit: 90_001n },
    { preVerificationGas: 50_001n },
    { maxPriorityFeePerGas: 1_000_001n },
    { maxFeePerGas: 6_000_001n },
    { paymasterAndData: base.paymasterAndData.replace("0101", "0100") },
  ];
  for (const c of changed) assert.notEqual(paymasterVerifyingHash({ ...base, ...c }, 8453), h, JSON.stringify(c, (_, v) => (typeof v === "bigint" ? `${v}` : v)));
  assert.notEqual(paymasterVerifyingHash(base, 1), h, "chain id");
  // Outside the hash: the op's own validity (it lives in userOp.signature) and the paymaster's signature.
  assert.equal(paymasterVerifyingHash({ ...base, validUntil: 123, validAfter: 4 }, 8453), h);
  assert.equal(paymasterVerifyingHash({ ...base, paymasterAndData: `${base.paymasterAndData.slice(0, -2)}1c` }, 8453), h);
});

test("accountGasLimits and gasFees pack high = verification / priority, low = call / max fee", () => {
  const base = GOLDEN[1]!.op;
  const swapped = { ...base, verificationGasLimit: base.callGasLimit, callGasLimit: base.verificationGasLimit };
  assert.notEqual(paymasterVerifyingHash(swapped, 8453), GOLDEN[1]!.getHash);
  const fees = { ...base, maxPriorityFeePerGas: base.maxFeePerGas, maxFeePerGas: base.maxPriorityFeePerGas };
  assert.notEqual(paymasterVerifyingHash(fees, 8453), GOLDEN[1]!.getHash);
});

// ── A real sponsored op (the key-ring deploy on Base, 12-03) ─────────────────

test("a real op: Pimlico's signer, the owner's signer, the hash its UserOperationEvent named, its cost", () => {
  assert.equal(paymasterSignerOf(REAL_OP, 8453), REAL_PAYMASTER_SIGNER);
  assert.notEqual(paymasterSignerOf(REAL_OP, 1), REAL_PAYMASTER_SIGNER, "another chain is another hash");
  assert.notEqual(paymasterSignerOf({ ...REAL_OP, nonce: 1n }, 8453), REAL_PAYMASTER_SIGNER);
  assert.equal(entryPointUserOpHash(REAL_OP, 8453), REAL_USER_OP_HASH);
  const split = splitSafeOpSignature(REAL_SIGNATURE);
  assert.equal(split.validAfter, 0);
  assert.equal(split.validUntil, REAL_OP.validUntil);
  assert.equal(recoverSafeOpSigner(REAL_OP, 8453, split.ownerSignature), REAL_OWNER);
  const p = parseSponsoredPaymasterAndData(REAL_OP.paymasterAndData);
  assert.equal(p.verificationGasLimit, 46_456n);
  assert.equal(p.postOpGasLimit, 1n);
  assert.equal(p.allowAllBundlers, false);
  assert.equal(p.validAfter, 0);
  assert.equal(p.validUntil - REAL_OP.validUntil, 420, "Pimlico's window ran 7 minutes past the owner's 3");
  assert.equal(safeOpMaxCost(REAL_OP), (437_317n + 162_973n + 64_985n + 46_456n + 1n) * 8_452_500n);
  assert.ok(safeOpMaxCost(REAL_OP) * 80n < SAFE_MAX_OP_COST_WEI, "the heaviest op shape, ~80x under the cap");
});

test("paymasterSignerOf: only canonical signatures (v 27/28, low s), as OpenZeppelin's ECDSA checks", () => {
  const pad = REAL_OP.paymasterAndData;
  const sig = pad.slice(-130);
  const withSig = (s: string) => ({ ...REAL_OP, paymasterAndData: `${pad.slice(0, -130)}${s}` });
  assert.equal(paymasterSignerOf(withSig(`${sig.slice(0, -2)}00`), 8453), null, "v 0");
  assert.equal(paymasterSignerOf(withSig(`${sig.slice(0, -2)}01`), 8453), null, "v 1");
  // The malleable twin: s' = n - s, v flipped.
  const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
  const s = BigInt(`0x${sig.slice(64, 128)}`);
  const twin = `${sig.slice(0, 64)}${(N - s).toString(16).padStart(64, "0")}${sig.endsWith("1b") ? "1c" : "1b"}`;
  assert.equal(paymasterSignerOf(withSig(twin), 8453), null, "high s");
  assert.equal(paymasterSignerOf({ ...REAL_OP, paymasterAndData: "0x" }, 8453), null);
});

// ── The parser (rule 21) ─────────────────────────────────────────────────────

test("parse: a well-formed verifying answer", () => {
  const p = parseSponsoredPaymasterAndData(pad(), { nowSecs: NOW });
  assert.deepEqual(p, {
    paymaster: PM,
    verificationGasLimit: 46_456n,
    postOpGasLimit: 1n,
    allowAllBundlers: false,
    validUntil: 1_000_600,
    validAfter: 0,
    signature: `0x${SIG}`,
  });
  assert.equal(parseSponsoredPaymasterAndData(pad({ mode: "01" }), { nowSecs: NOW }).allowAllBundlers, true);
  assert.equal(parseSponsoredPaymasterAndData(pad().toUpperCase().replace("0X", "0x"), { nowSecs: NOW }).paymaster, PM);
});

test("parse: refuses every length but 130 bytes", () => {
  refused(() => parseSponsoredPaymasterAndData(pad().slice(0, -2), { nowSecs: NOW }), /129 bytes/);
  refused(() => parseSponsoredPaymasterAndData(`${pad()}00`, { nowSecs: NOW }), /131 bytes/);
  refused(() => parseSponsoredPaymasterAndData("0x", {}), /0 bytes/);
});

test("parse: refuses bad hex and non-strings", () => {
  refused(() => parseSponsoredPaymasterAndData(`${pad().slice(0, -1)}g`, {}), /not hex/);
  refused(() => parseSponsoredPaymasterAndData(pad().slice(2), {}), /not hex/);
  refused(() => parseSponsoredPaymasterAndData(`${pad()}0`, {}), /not hex/);
  refused(() => parseSponsoredPaymasterAndData(undefined, {}), /not hex/);
  refused(() => parseSponsoredPaymasterAndData(42, {}), /not hex/);
});

test("parse: refuses another paymaster, unless that one is the pin asked for", () => {
  const other = "0x0000000000000039cd5e8ae05257ce51c473ddd1";
  refused(() => parseSponsoredPaymasterAndData(pad({ pm: other }), { nowSecs: NOW }), /not pinned/);
  assert.equal(parseSponsoredPaymasterAndData(pad({ pm: other }), { nowSecs: NOW, paymaster: other }).paymaster, other);
});

test("parse: refuses ERC-20 mode and any mode byte above 1", () => {
  refused(() => parseSponsoredPaymasterAndData(pad({ mode: "02" }), { nowSecs: NOW }), /verifying/);
  refused(() => parseSponsoredPaymasterAndData(pad({ mode: "03" }), { nowSecs: NOW }), /verifying/);
  refused(() => parseSponsoredPaymasterAndData(pad({ mode: "80" }), { nowSecs: NOW }), /verifying/);
});

test("parse: refuses a sponsorship without an expiry, with or without a clock", () => {
  refused(() => parseSponsoredPaymasterAndData(pad({ until: 0 }), { nowSecs: NOW }), /without an expiry/);
  refused(() => parseSponsoredPaymasterAndData(pad({ until: 0 }), {}), /without an expiry/);
});

test("parse: the window against the server's clock, boundaries included", () => {
  const at = (until: number, after = 0) => parseSponsoredPaymasterAndData(pad({ until, after }), { nowSecs: NOW });
  assert.equal(at(NOW + PAYMASTER_MIN_LIFE_SECS).validUntil, NOW + PAYMASTER_MIN_LIFE_SECS);
  refused(() => at(NOW + PAYMASTER_MIN_LIFE_SECS - 1), /about to expire/);
  assert.equal(at(NOW + PAYMASTER_MAX_LIFE_SECS).validUntil, NOW + PAYMASTER_MAX_LIFE_SECS);
  refused(() => at(NOW + PAYMASTER_MAX_LIFE_SECS + 1), /too long/);
  assert.equal(at(NOW + 600, NOW).validAfter, NOW);
  refused(() => at(NOW + 600, NOW + 1), /not started/);
  // No clock: only the expiry's presence is checked.
  assert.equal(parseSponsoredPaymasterAndData(pad({ until: 5, after: 10 }), {}).validUntil, 5);
});

// ── Packing and cost (rule 20) ───────────────────────────────────────────────

test("packPaymasterAndData round-trips through the parser", () => {
  const data = `0x00${t6(1_000_600)}${t6(0)}${SIG}`;
  const packed = packPaymasterAndData(PM, 46_456n, 1n, data);
  assert.equal(packed, pad());
  refused(() => packPaymasterAndData("0x1234", 1n, 1n, data), /not an address/);
  refused(() => packPaymasterAndData(PM, -1n, 1n, data), /uint128/);
  refused(() => packPaymasterAndData(PM, 1n, 1n << 128n, data), /uint128/);
  refused(() => packPaymasterAndData(PM, 1n, 1n, "0xabc"), /not hex/);
});

const costOp = (o: Partial<SafeOperation> = {}) => ({
  verificationGasLimit: 400_000n,
  callGasLimit: 160_000n,
  preVerificationGas: 65_000n,
  maxFeePerGas: 8_000_000n,
  paymasterAndData: pad({ vgl: 46_456n, post: 1n }),
  ...o,
});

test("safeOpMaxCost counts every limit, the paymaster's two included, times the max fee", () => {
  assert.equal(safeOpMaxCost(costOp()), (400_000n + 160_000n + 65_000n + 46_456n + 1n) * 8_000_000n);
  const base = safeOpMaxCost(costOp());
  for (const c of [{ verificationGasLimit: 400_001n }, { callGasLimit: 160_001n }, { preVerificationGas: 65_001n }]) {
    assert.equal(safeOpMaxCost(costOp(c)), base + 8_000_000n);
  }
  assert.equal(safeOpMaxCost(costOp({ paymasterAndData: pad({ vgl: 46_457n }) })), base + 8_000_000n);
  assert.equal(safeOpMaxCost(costOp({ paymasterAndData: pad({ post: 2n }) })), base + 8_000_000n);
  assert.equal(safeOpMaxCost(costOp({ maxFeePerGas: 1n })), 400_000n + 160_000n + 65_000n + 46_457n);
});

test("safeOpMaxCost: no paymaster counts none; a short one is refused", () => {
  assert.equal(safeOpMaxCost(costOp({ paymasterAndData: "0x" })), (400_000n + 160_000n + 65_000n) * 8_000_000n);
  refused(() => safeOpMaxCost(costOp({ paymasterAndData: pad().slice(0, 2 + 51 * 2) })), /short/);
  // 52 bytes (limits, no data) is enough to count.
  assert.equal(safeOpMaxCost(costOp({ paymasterAndData: pad().slice(0, 2 + 52 * 2) })), safeOpMaxCost(costOp()));
});

test("the cap is the server default the client also uses", () => {
  assert.equal(SAFE_MAX_OP_COST_WEI, 500_000_000_000_000n);
});

// ── The op's own signature (rule 24) ─────────────────────────────────────────

test("splitSafeOpSignature: exactly 77 bytes, times then the owner's signature", () => {
  const s = `0x${t6(0)}${t6(1_000_180)}${SIG}`;
  assert.deepEqual(splitSafeOpSignature(s), { validAfter: 0, validUntil: 1_000_180, ownerSignature: `0x${SIG}` });
  refused(() => splitSafeOpSignature(s.slice(0, -2)), /76 bytes/);
  refused(() => splitSafeOpSignature(`${s}00`), /78 bytes/);
  refused(() => splitSafeOpSignature(`${s}0`), /not hex/);
});

// ── Classes ──────────────────────────────────────────────────────────────────

const A: SafeAccountCall = { fn: "addOwner", owner: "0x1111111111111111111111111111111111111111" };
const S: SafeAccountCall = { fn: "swapOwner", prev: "0x0000000000000000000000000000000000000001", oldOwner: "0x2222222222222222222222222222222222222222", newOwner: "0x3333333333333333333333333333333333333333" };
const D: SafeAccountCall = { fn: "removeOwner", prev: "0x0000000000000000000000000000000000000001", owner: "0x2222222222222222222222222222222222222222" };
const R: SafeAccountCall = { fn: "setRing", prev: `0x${"0".repeat(64)}`, next: `0x${"1".repeat(64)}` };
const O: SafeAccountCall = { fn: "setAccountKey", key: "0x4444444444444444444444444444444444444444" };

test("classes: S is the upgrade; removals (with their rotation: key + ring) are protective; the rest standard", () => {
  assert.equal(safeOpSequence([D, D, O, R]), "DDOR");
  assert.equal(safeOpClass([S]), "upgrade");
  for (const calls of [[D], [D, D], [D, R], [D, D, D, R], [D, O, R], [D, O, O, R], [D, D, O, O, R]]) {
    assert.equal(safeOpClass(calls), "protective", safeOpSequence(calls));
  }
  // A rotation with no removal, and anything with an add, stays in the general lane.
  for (const calls of [[A], [A, R], [R], [O, R], [O, O, R], [O], [D, O], [D, O, O, O, R], [S, R], [D, A]]) {
    assert.equal(safeOpClass(calls), "standard", safeOpSequence(calls));
  }
});
