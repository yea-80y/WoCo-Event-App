/**
 * Phase 4c: an account paying for its own change, against the REAL EntryPoint v0.7 + Safe on a
 * Base fork (Fable 12-03 fork tests a-g). `npm run test:safe-fork -w @woco/web`; skipped without
 * anvil. The pipeline is the real one and so is the funds read (Multicall3 on the fork); only the
 * bundler is the fork's handleOps.
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { bytesToHex } from "@noble/hashes/utils.js";
import { encodeFunctionData, type Hex } from "viem";
import { safeAccountAddress } from "@woco/shared/safe/account";
import { encodeSafeOpSignature, signSafeOp, type SafeOperation } from "@woco/shared/safe/safe-op";
import { selfPayFromBalance } from "@woco/shared/safe/selfpay";
import { safeOpMaxCost } from "@woco/shared/safe/sponsorship";
import { ENTRY_POINT_V07_ADDRESS } from "@woco/shared/safe/stack";
import {
  appOwnerAddress,
  prepareSafeOp,
  SafeAccountChangedError,
  SafeOpDeadError,
  SafeOpRefusedError,
  type PreparedSafeOp,
  type SafeAccountEnv,
  type SafeIntent,
} from "../src/lib/auth/safe-account.js";
import { anvilAvailable, DEV, EP_ABI, forkSigner, randomKey, selfPayForkEnv, startBaseFork, type Fork, type ForkOpEvent } from "./base-fork.js";

const HAVE_ANVIL = anvilAvailable();
const t = HAVE_ANVIL ? test : test.skip;
let f: Fork;
before(async () => {
  if (HAVE_ANVIL) f = await startBaseFork();
}, { timeout: 180_000 });
after(() => f?.stop());

const ZERO = `0x${"0".repeat(40)}`;
const ref = () => bytesToHex(randomKey());
const hex = (n: bigint) => `0x${n.toString(16)}`;

async function balance(a: string): Promise<bigint> {
  return BigInt(await f.call<string>("eth_getBalance", [a, "latest"]));
}
async function deposit(a: string): Promise<bigint> {
  const r = await f.ethCall(ENTRY_POINT_V07_ADDRESS, `0x70a08231${a.slice(2).toLowerCase().padStart(64, "0")}` as Hex);
  assert.ok(r.ok);
  return BigInt(r.data);
}
async function setBalance(a: string, wei: bigint): Promise<void> {
  await f.call("anvil_setBalance", [a, hex(wei)]);
}
async function depositFor(a: string, wei: bigint): Promise<void> {
  const r = await f.send(DEV, ENTRY_POINT_V07_ADDRESS, encodeFunctionData({ abi: EP_ABI, functionName: "depositTo", args: [a as Hex] }), { value: wei });
  assert.ok(r.status);
}
/** A healthy, known base fee for the next estimate (empty fork blocks let it fall). */
async function steadyFees(): Promise<void> {
  await f.call("anvil_setNextBlockBaseFeePerGas", [hex(5_000_000n)]);
  await f.mine(2);
}
async function prepare(env: SafeAccountEnv, account: string, key: Uint8Array, intent: SafeIntent): Promise<PreparedSafeOp> {
  const p = await prepareSafeOp(env, account, forkSigner(key, account, env), intent);
  assert.equal(p.kind, "op");
  return p as PreparedSafeOp;
}
const lastEvent = (): ForkOpEvent => {
  const e = f.sent.at(-1) as ForkOpEvent | undefined;
  assert.ok(e && typeof e.actualGasCost === "bigint", "a UserOperationEvent");
  return e;
};
/** handleOps for an op signed outside the app signer (which would refuse it). */
async function rawLand(op: SafeOperation, key: Uint8Array): Promise<ForkOpEvent> {
  const r = await f.handleOps([{ op, signature: encodeSafeOpSignature(op, 8453, [signSafeOp(op, 8453, key)]) }]);
  assert.ok(r.ok, r.ok ? "" : r.reason);
  return r.events[0]!;
}
async function blockBaseFee(block: number): Promise<bigint> {
  return BigInt((await f.call<{ baseFeePerGas: string }>("eth_getBlockByNumber", [hex(BigInt(block)), false])).baseFeePerGas);
}
async function deployedWithDeposit(wei: bigint): Promise<{ key: Uint8Array; a: string }> {
  const key = randomKey();
  const a = await f.deployAccount(appOwnerAddress(key));
  if (wei > 0n) await depositFor(a, wei);
  return { key, a };
}

t("(a) a first op with no deposit: the Safe drops by exactly X, X - fee stays as its deposit, no paymaster", async () => {
  await steadyFees();
  const k = randomKey();
  const a = safeAccountAddress(appOwnerAddress(k));
  await setBalance(a, 10n ** 15n);
  const env = await selfPayForkEnv(f);
  const p = await prepare(env, a, k, { kind: "addOwner", key: appOwnerAddress(randomKey()), ring: { prev: null, next: ref() } });
  const X = safeOpMaxCost(p.op);
  assert.deepEqual(env.asks, [{ maxCostWei: X, fromBalanceWei: X, balanceWei: 10n ** 15n, depositWei: 0n }]);
  const r = await p.send();
  const e = lastEvent();
  assert.equal(e.paymaster, ZERO);
  assert.equal(e.success, true);
  assert.equal(r.feeWei, e.actualGasCost);
  assert.equal(await balance(a), 10n ** 15n - X);
  assert.equal(await deposit(a), X - e.actualGasCost);
  assert.ok(e.actualGasCost < X);

  // A second op on the same account: the Safe pays exactly max(0, X - deposit).
  await steadyFees();
  const before = { balance: await balance(a), deposit: await deposit(a) };
  const env2 = await selfPayForkEnv(f);
  const p2 = await prepare(env2, a, k, { kind: "ring", ring: { prev: r.state.ring!, next: ref() } });
  const X2 = safeOpMaxCost(p2.op);
  await p2.send();
  assert.equal(before.balance - (await balance(a)), selfPayFromBalance(X2, before.deposit));
  assert.equal(env2.asks[0]!.fromBalanceWei, selfPayFromBalance(X2, before.deposit));
});

t("(b) 0 < deposit < X: the Safe pays exactly X - deposit", async () => {
  await steadyFees();
  const { key, a } = await deployedWithDeposit(1_000n);
  await setBalance(a, 10n ** 15n);
  const env = await selfPayForkEnv(f);
  const p = await prepare(env, a, key, { kind: "ring", ring: { prev: null, next: ref() } });
  const X = safeOpMaxCost(p.op);
  assert.equal(env.asks[0]!.fromBalanceWei, X - 1_000n);
  const r = await p.send();
  assert.equal(await balance(a), 10n ** 15n - (X - 1_000n));
  assert.equal(await deposit(a), X - r.feeWei!);
});

t("(c) deposit >= X: the Safe's ETH is untouched (an empty Safe is fine)", async () => {
  await steadyFees();
  const { key, a } = await deployedWithDeposit(10n ** 16n);
  const env = await selfPayForkEnv(f);
  const r = await (await prepare(env, a, key, { kind: "ring", ring: { prev: null, next: ref() } })).send();
  assert.equal(env.asks[0]!.fromBalanceWei, 0n);
  assert.equal(await balance(a), 0n);
  assert.equal(await deposit(a), 10n ** 16n - r.feeWei!);
});

t("(d) one wei short at send time: AA21, nothing charged, the nonce unspent, DEAD", async () => {
  await steadyFees();
  const { key, a } = await deployedWithDeposit(0n);
  await setBalance(a, 10n ** 15n);
  // The balance falls between the client's read and the send (another spend): the EntryPoint is the backstop.
  const env = await selfPayForkEnv(f, {}, async (ask) => (await setBalance(a, ask.fromBalanceWei - 1n), true));
  const p = await prepare(env, a, key, { kind: "ring", ring: { prev: null, next: ref() } });
  const X = safeOpMaxCost(p.op);
  const w = console.warn;
  console.warn = () => {};
  try {
    await assert.rejects(p.send(), SafeOpDeadError);
  } finally {
    console.warn = w;
  }
  assert.match(f.sent.at(-1)?.reason ?? "", /AA21/);
  assert.equal(await balance(a), X - 1n);
  assert.equal(await deposit(a), 0n);
  assert.equal((await env.readState(a)).nonce, 0n);
});

t("(e) the price: tip == max fee pays the max fee whatever the base fee; tip < max pays base + tip", async () => {
  await steadyFees();
  const { key, a } = await deployedWithDeposit(10n ** 16n);
  const env = await selfPayForkEnv(f);
  const p = await prepare(env, a, key, { kind: "ring", ring: { prev: null, next: ref() } });
  const legacy = { ...p.op, maxPriorityFeePerGas: p.op.maxFeePerGas };
  const e1 = await rawLand(legacy, key);
  assert.equal(e1.actualGasCost / e1.actualGasUsed, legacy.maxFeePerGas);
  assert.equal(e1.actualGasCost % e1.actualGasUsed, 0n);
  assert.ok((await blockBaseFee(e1.block)) + legacy.maxPriorityFeePerGas > legacy.maxFeePerGas, "so it is not the min() rule");

  await steadyFees();
  const env2 = await selfPayForkEnv(f);
  const ring = (await env2.readState(a)).ring!;
  const p2 = await prepare(env2, a, key, { kind: "ring", ring: { prev: ring, next: ref() } });
  await p2.send();
  const e2 = lastEvent();
  const base = await blockBaseFee(e2.block);
  assert.equal(e2.actualGasCost / e2.actualGasUsed, base + p2.op.maxPriorityFeePerGas);
  assert.ok(base + p2.op.maxPriorityFeePerGas < p2.op.maxFeePerGas);
});

t("(f) unused call gas: the EntryPoint keeps 10% of it", async () => {
  await steadyFees();
  const one = await deployedWithDeposit(10n ** 16n);
  const two = await deployedWithDeposit(10n ** 16n);
  const env = await selfPayForkEnv(f);
  const next = ref();
  const p1 = await prepare(env, one.a, one.key, { kind: "ring", ring: { prev: null, next } });
  const p2 = await prepare(env, two.a, two.key, { kind: "ring", ring: { prev: null, next } });
  const low = await rawLand({ ...p1.op, callGasLimit: 100_000n }, one.key);
  const high = await rawLand({ ...p2.op, callGasLimit: 400_000n }, two.key);
  assert.ok(low.success && high.success);
  assert.equal(high.actualGasUsed - low.actualGasUsed, 30_000n, "10% of the 300k more left unused");
});

t("(h) address zero as paymaster: the ACCOUNT pays, and the two paymaster limits join its prefund (why the signer bounds it)", async () => {
  await steadyFees();
  const { key, a } = await deployedWithDeposit(0n);
  await setBalance(a, 10n ** 15n);
  const env = await selfPayForkEnv(f);
  const p = await prepare(env, a, key, { kind: "ring", ring: { prev: null, next: ref() } });
  const u128 = (n: bigint) => n.toString(16).padStart(32, "0");
  const zeroPm = { ...p.op, paymasterAndData: `0x${"0".repeat(40)}${u128(50_000n)}${u128(50_000n)}` };
  await assert.rejects(forkSigner(key, a, env).signSafeOp(zeroPm), SafeOpRefusedError, "the app signer refuses it");
  const e = await rawLand(zeroPm, key);
  assert.equal(e.paymaster, ZERO);
  assert.equal(e.success, true);
  const prefund = safeOpMaxCost(zeroPm);
  assert.equal(prefund, safeOpMaxCost(p.op) + 100_000n * p.op.maxFeePerGas);
  assert.equal(10n ** 15n - (await balance(a)), prefund, "the Safe paid the larger prefund");
  assert.equal(await deposit(a), prefund - e.actualGasCost);
});

t("(g) call gas too low: the change reverts, the fee is charged, the nonce is spent - reported as such", async () => {
  await steadyFees();
  const { key, a } = await deployedWithDeposit(10n ** 16n);
  const env = await selfPayForkEnv(f);
  const estimate = env.transport.estimate;
  env.transport = { ...env.transport, estimate: async (op) => ({ ...(await estimate(op)), callGasLimit: 20_000n }) };
  const p = await prepare(env, a, key, { kind: "addOwner", key: appOwnerAddress(randomKey()), ring: { prev: null, next: ref() } });
  const err = await p.send().then(() => assert.fail("it ran"), (e: unknown) => e);
  assert.ok(err instanceof SafeAccountChangedError, String(err));
  const e = lastEvent();
  assert.equal(e.success, false);
  assert.equal(err.feeWei, e.actualGasCost);
  assert.ok(e.actualGasCost > 0n);
  assert.equal(await deposit(a), 10n ** 16n - e.actualGasCost);
  assert.equal((await env.readState(a)).nonce, 1n);
});
