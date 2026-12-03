import { test } from "node:test";
import assert from "node:assert/strict";
import { accountPays, checkSelfPaidOp, SELF_PAY_CEILINGS, selfPayFromBalance, SelfPayRefused } from "../../src/safe/selfpay.js";
import { SAFE_MAX_OP_COST_WEI, safeOpMaxCost } from "../../src/safe/sponsorship.js";
import { SAFE_OP_STUB_OWNER_SIGNATURE, safeOpStubSignature } from "../../src/safe/safe-op.js";

const C = SELF_PAY_CEILINGS;
const op = (o: Partial<Record<string, unknown>> = {}) =>
  ({
    initCode: "0x",
    verificationGasLimit: 110_000n,
    callGasLimit: 60_000n,
    preVerificationGas: 55_000n,
    maxFeePerGas: 11_500_000n,
    maxPriorityFeePerGas: 1_500_000n,
    paymasterAndData: "0x",
    ...o,
  }) as Parameters<typeof checkSelfPaidOp>[0];
const refused = (o: Partial<Record<string, unknown>>, reason: string, cap?: bigint) =>
  assert.throws(() => checkSelfPaidOp(op(o), cap), (e: unknown) => e instanceof SelfPayRefused && e.reason === reason);

test("a normal self-paid op: its cost is its prefund", () => {
  assert.equal(checkSelfPaidOp(op()), (110_000n + 60_000n + 55_000n) * 11_500_000n);
  assert.equal(checkSelfPaidOp(op()), safeOpMaxCost(op()));
});

test("only the empty paymasterAndData", () => {
  refused({ paymasterAndData: "0x00" }, "paymaster");
  refused({ paymasterAndData: `0x${"77".repeat(52)}` }, "paymaster");
  refused({ paymasterAndData: "" }, "paymaster");
  refused({ paymasterAndData: "0X" }, "paymaster");
});

test("tip: above 0, at most a third of the max fee, never the max fee", () => {
  refused({ maxPriorityFeePerGas: 0n }, "fee");
  refused({ maxPriorityFeePerGas: -1n }, "fee");
  // Legacy mode: tip == max fee charges the whole max fee whatever the base fee.
  refused({ maxPriorityFeePerGas: 11_500_000n }, "fee");
  // One under it is legacy mode by another name.
  refused({ maxPriorityFeePerGas: 11_499_999n }, "fee");
  refused({ maxPriorityFeePerGas: 12_000_000n }, "fee");
  // The boundary: 3 x tip == max fee is allowed, one more is not.
  assert.ok(checkSelfPaidOp(op({ maxFeePerGas: 3_000_000n, maxPriorityFeePerGas: 1_000_000n })) > 0n);
  refused({ maxFeePerGas: 3_000_000n, maxPriorityFeePerGas: 1_000_001n }, "fee");
  assert.ok(checkSelfPaidOp(op({ maxFeePerGas: 3n, maxPriorityFeePerGas: 1n })) > 0n);
  refused({ maxFeePerGas: 2n, maxPriorityFeePerGas: 1n }, "fee");
  refused({ maxFeePerGas: 0n, maxPriorityFeePerGas: 0n }, "fee");
});

test("each limit: above 0 and at most its ceiling", () => {
  const cases: [string, bigint, Record<string, unknown>][] = [
    ["verificationGasLimit", C.verificationGasDeployed, {}],
    ["verificationGasLimit", C.verificationGasFirstOp, { initCode: "0xabcd" }],
    ["callGasLimit", C.callGas, {}],
    ["preVerificationGas", C.preVerificationGas, {}],
  ];
  for (const [field, ceiling, extra] of cases) {
    assert.ok(checkSelfPaidOp(op({ ...extra, [field]: ceiling, maxFeePerGas: 3n, maxPriorityFeePerGas: 1n })) > 0n, `${field} at ceiling`);
    assert.ok(checkSelfPaidOp(op({ ...extra, [field]: 1n })) > 0n, `${field} at 1`);
    refused({ ...extra, [field]: ceiling + 1n }, "limit");
    refused({ ...extra, [field]: 0n }, "limit");
  }
  // A deployed op does not get the first op's verification room.
  refused({ verificationGasLimit: C.verificationGasDeployed + 1n }, "limit");
  assert.ok(checkSelfPaidOp(op({ initCode: "0x12", verificationGasLimit: C.verificationGasDeployed + 1n })) > 0n);
});

test("the cap: at it passes, one wei over is 'cost'", () => {
  const cost = safeOpMaxCost(op());
  assert.equal(checkSelfPaidOp(op(), cost), cost);
  refused({}, "cost", cost - 1n);
  // The default cap is the shared one: an op at the ceilings and a tip that would push past it is refused.
  const big = op({ initCode: "0x12", verificationGasLimit: C.verificationGasFirstOp, callGasLimit: C.callGas, preVerificationGas: C.preVerificationGas });
  const atCap = SAFE_MAX_OP_COST_WEI / (C.verificationGasFirstOp + C.callGas + C.preVerificationGas);
  assert.ok(checkSelfPaidOp({ ...big, maxFeePerGas: atCap, maxPriorityFeePerGas: atCap / 3n }) <= SAFE_MAX_OP_COST_WEI);
  assert.throws(() => checkSelfPaidOp({ ...big, maxFeePerGas: atCap + 1n, maxPriorityFeePerGas: atCap / 3n }), (e: unknown) => (e as SelfPayRefused).reason === "cost");
});

test("who pays, from the bytes: the account for \"0x\", a zero paymaster, a short or malformed form; a named paymaster not", () => {
  const limits = "0".repeat(31) + "1" + "0".repeat(31) + "1";
  const named = `0x${"77".repeat(20)}${limits}`;
  for (const pad of ["0x", "0X", `0x${"0".repeat(40)}${limits}`, `0x${"0".repeat(40)}${limits}abcd`, `0x${"0".repeat(40)}`, "0x1234", `${named.slice(0, -2)}`, `0x${"zz".repeat(52)}`, undefined, 7]) {
    assert.equal(accountPays(pad), true, String(pad));
  }
  for (const pad of [named, named.toUpperCase().replace("0X", "0x"), `${named}00ff`, `0x${"0".repeat(39)}1${limits}`]) {
    assert.equal(accountPays(pad), false, pad);
  }
});

test("from the balance: the prefund less the deposit, never below 0", () => {
  assert.equal(selfPayFromBalance(100n, 0n), 100n);
  assert.equal(selfPayFromBalance(100n, 40n), 60n);
  assert.equal(selfPayFromBalance(100n, 100n), 0n);
  assert.equal(selfPayFromBalance(100n, 101n), 0n);
});

test("the estimate stub: 77 bytes, no start, the op's end, the shared stub", () => {
  const s = safeOpStubSignature(0x6543210);
  assert.equal((s.length - 2) / 2, 77);
  assert.equal(s.slice(2, 14), "0".repeat(12));
  assert.equal(parseInt(s.slice(14, 26), 16), 0x6543210);
  assert.equal(s.slice(26), SAFE_OP_STUB_OWNER_SIGNATURE);
  for (const bad of [0, -1, 1.5, 2 ** 48, Number.NaN]) assert.throws(() => safeOpStubSignature(bad));
});
