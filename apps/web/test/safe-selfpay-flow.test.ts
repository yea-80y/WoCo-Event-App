/**
 * Phase 4c: the whole pipeline paying for itself - the REAL self-pay transport and funds reader
 * over a fake Base RPC + bundlers (fake-selfpay-world.ts) and the in-memory chain, which charges as
 * EntryPoint v0.7 does. The same money rules on the real contracts: test-fork/safe-selfpay.fork.test.ts.
 */
import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { hexToBytes } from "@noble/hashes/utils.js";
import { safeOpMaxCost } from "@woco/shared/safe/sponsorship";
import { SELF_PAY_CEILINGS } from "@woco/shared/safe/selfpay";
import {
  appOwnerAddress,
  appOwnerSigner,
  prepareSafeOp,
  SafeAccountChangedError,
  SafeOpCancelledError,
  SafeOpDeadError,
  SafeOpRefusedError,
  SafeOpShortOfFundsError,
  SafeReadError,
  type PreparedSafeOp,
  type SafeIntent,
  type SafeOwnerSigner,
} from "../src/lib/auth/safe-account.js";
import { SELF_PAY_FEES_HIGH, SELF_PAY_SLOW, SELF_PAY_UNREACHABLE, selfPayShortMessage } from "../src/lib/auth/safe-selfpay-copy.js";
import { FakeSafeChain, PINS } from "./fake-safe-chain.js";
import { B1, B2, RPC_URL, SelfPayWorld, UNEXPECTED } from "./fake-selfpay-world.js";

afterEach(() => assert.deepEqual(UNEXPECTED.splice(0), [], "the fake was asked something no real RPC or bundler call looks like"));

const K1 = hexToBytes("ac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80");
const K2 = hexToBytes("59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");
const A1 = appOwnerAddress(K1);
const A2 = appOwnerAddress(K2);
const ref = (n: number) => n.toString(16).padStart(64, "0");
const ADD: SafeIntent = { kind: "addOwner", key: A2, ring: { prev: null, next: ref(1) } };
const quiet = async <T>(f: () => Promise<T>): Promise<T> => {
  const w = console.warn;
  console.warn = () => {};
  try {
    return await f();
  } finally {
    console.warn = w;
  }
};

/** A signer that counts its signatures. */
function counted(c: FakeSafeChain): SafeOwnerSigner & { signs: number } {
  const s = appOwnerSigner(K1, c.account, PINS, () => c.sim.timestamp);
  const out = { address: s.address, signs: 0, signSafeOp: async (o: Parameters<SafeOwnerSigner["signSafeOp"]>[0]) => (out.signs++, s.signSafeOp(o)) };
  return out;
}
const sends = (world: SelfPayWorld, url: string) => world.bundler(url).calls.filter((c) => c.method === "eth_sendUserOperation");

function fresh(init: { deployed?: boolean; balance?: bigint; deposit?: bigint } = {}) {
  const c = new FakeSafeChain(A1, init.deployed ? { deployed: true, owners: [A1] } : {});
  c.balanceWei = init.balance ?? 0n;
  c.depositWei = init.deposit ?? 0n;
  return { c, world: new SelfPayWorld(c) };
}
async function prepared(p: ReturnType<typeof prepareSafeOp>): Promise<PreparedSafeOp> {
  const r = await p;
  assert.equal(r.kind, "op");
  return r as PreparedSafeOp;
}

// The world's defaults: base fee 5e6, RPC tip 1e6 -> tip 1.5e6, max fee 11.5e6; both bundlers
// estimate VGL 480k (first op) / 110k, CGL 60k, PVG 55k -> 60.5k after the 10%.
const FIRST_X = (480_000n + 60_000n + 60_500n) * 11_500_000n;
const DEPLOYED_X = (110_000n + 60_000n + 60_500n) * 11_500_000n;

test("(a) a first op: one ask with the right numbers; the Safe pays exactly X, the change lands, the fee comes back from the log", async () => {
  const { c, world } = fresh({ balance: 10n ** 15n });
  const env = world.env();
  const s = counted(c);
  const p = await prepared(prepareSafeOp(env, c.account, s, ADD));
  assert.equal(p.op.paymasterAndData, "0x");
  assert.equal(p.op.maxFeePerGas, 11_500_000n);
  assert.equal(p.op.maxPriorityFeePerGas, 1_500_000n);
  assert.equal(p.op.preVerificationGas, 60_500n);
  assert.equal(safeOpMaxCost(p.op), FIRST_X);
  assert.deepEqual(env.asks, [{ maxCostWei: FIRST_X, fromBalanceWei: FIRST_X, balanceWei: 10n ** 15n, depositWei: 0n }]);
  assert.equal(s.signs, 1);
  const r = await p.send();
  const ev = c.events.at(-1)!;
  assert.equal(r.feeWei, ev.actualGasCost);
  assert.ok(ev.actualGasCost > 0n && ev.actualGasCost < FIRST_X);
  assert.equal(c.balanceWei, 10n ** 15n - FIRST_X, "the Safe drops by exactly X");
  assert.equal(c.depositWei, FIRST_X - ev.actualGasCost, "the rest stays as its EntryPoint deposit");
  assert.ok(r.state.owners.includes(A2.toLowerCase()));
  assert.equal(sends(world, B1).length, 1);
  assert.equal(sends(world, B2).length, 0, "handed to one bundler, never broadcast");
  for (const sent of world.bundler(B1).got) assert.ok(!Object.keys(sent).some((k) => k.startsWith("paymaster")));
  assert.ok(world.fetched.every((u) => u === RPC_URL || u === B1 || u === B2), "no WoCo host on the path");
});

test("(b)(c) a deployed op: the deposit pays first - part from the balance, then none at all (a zero balance is fine)", async () => {
  {
    const { c, world } = fresh({ deployed: true, balance: 10n ** 15n, deposit: 10n ** 12n });
    const env = world.env();
    const p = await prepared(prepareSafeOp(env, c.account, counted(c), ADD));
    assert.equal(safeOpMaxCost(p.op), DEPLOYED_X);
    assert.deepEqual(env.asks[0], { maxCostWei: DEPLOYED_X, fromBalanceWei: DEPLOYED_X - 10n ** 12n, balanceWei: 10n ** 15n, depositWei: 10n ** 12n });
    await p.send();
    assert.equal(c.balanceWei, 10n ** 15n - (DEPLOYED_X - 10n ** 12n));
  }
  {
    const { c, world } = fresh({ deployed: true, balance: 0n, deposit: DEPLOYED_X });
    const env = world.env();
    const r = await (await prepared(prepareSafeOp(env, c.account, counted(c), ADD))).send();
    assert.equal(env.asks[0]!.fromBalanceWei, 0n);
    assert.equal(c.balanceWei, 0n);
    assert.equal(c.depositWei, DEPLOYED_X - r.feeWei!);
  }
});

test("(d) short of funds: estimated anyway (state override), refused before any ask or signature, the shortfall named", async () => {
  for (const [balance, deposit] of [[0n, 0n], [FIRST_X - 1n, 0n], [FIRST_X - 2n, 1n]] as const) {
    const { c, world } = fresh({ balance, deposit });
    const env = world.env();
    const s = counted(c);
    const err: unknown = await prepareSafeOp(env, c.account, s, ADD).then(() => assert.fail("not refused"), (e: unknown) => e);
    assert.ok(err instanceof SafeOpShortOfFundsError);
    assert.equal(err.shortWei, FIRST_X - deposit - balance);
    assert.equal(err.message, selfPayShortMessage(FIRST_X - deposit - balance));
    assert.ok(err instanceof SafeOpRefusedError, "one refusal family");
    assert.equal(env.asks.length, 0);
    assert.equal(s.signs, 0);
    assert.ok(world.bundler(B1).calls.some((x) => x.method === "eth_estimateUserOperationGas"));
    assert.equal(sends(world, B1).length + sends(world, B2).length, 0);
  }
  // Exactly enough is enough.
  const { c, world } = fresh({ balance: FIRST_X - 5n, deposit: 5n });
  await (await prepared(prepareSafeOp(world.env(), c.account, counted(c), ADD))).send();
  assert.equal(c.balanceWei, 0n);
});

test("declined, or answered too late: nothing signed, nothing sent", async () => {
  {
    const { c, world } = fresh({ balance: 10n ** 15n });
    const s = counted(c);
    await assert.rejects(prepareSafeOp(world.env({}, async () => false), c.account, s, ADD), SafeOpCancelledError);
    await assert.rejects(prepareSafeOp(world.env({}, async () => "yes" as unknown as boolean), c.account, s, ADD), SafeOpCancelledError, "only a real yes");
    assert.equal(s.signs, 0);
  }
  // The op has 180 s; an answer may take up to 120 s of it (60 s left to land), measured from before the read.
  for (const [wait, ok] of [[120, true], [121, false]] as const) {
    const { c, world } = fresh({ balance: 10n ** 15n });
    const s = counted(c);
    const env = world.env({}, async () => (c.advance(wait, 0), true));
    if (ok) {
      await (await prepared(prepareSafeOp(env, c.account, s, ADD))).send();
    } else {
      await assert.rejects(prepareSafeOp(env, c.account, s, ADD), { message: SELF_PAY_SLOW });
      assert.equal(s.signs, 0);
      assert.equal(sends(world, B1).length, 0);
    }
  }
  // A slow read counts too: its block may be from the moment it was asked, so the op's life began then.
  {
    const { c, world } = fresh({ balance: 10n ** 15n });
    const s = counted(c);
    const env = world.env({}, async () => (c.advance(91, 0), true));
    const read = env.readState;
    let first = true;
    env.readState = async (a) => {
      const state = await read(a);
      if (first) c.advance(30, 0);
      first = false;
      return state;
    };
    await assert.rejects(prepareSafeOp(env, c.account, s, ADD), { message: SELF_PAY_SLOW }, "30 s reading + 91 s answering leaves under a minute");
    assert.equal(s.signs, 0);
  }
});

test("funds: a read behind the plan read, or one that failed, is not believed - nothing asked, nothing signed", async () => {
  {
    const { c, world } = fresh({ balance: 10n ** 15n });
    world.fundsBlockShift = -1;
    await assert.rejects(prepareSafeOp(world.env(), c.account, counted(c), ADD), SafeReadError);
  }
  {
    const { c, world } = fresh({ balance: 10n ** 15n });
    const s = counted(c);
    const env = world.env();
    env.selfPay = { ...env.selfPay!, readFunds: async () => Promise.reject(new Error("rpc down")) };
    await assert.rejects(prepareSafeOp(env, c.account, s, ADD), SafeReadError);
    assert.equal(env.asks.length, 0);
    assert.equal(s.signs, 0);
  }
});

test("the next bundler: on a refusal, a wrong hash or a dead host the SAME signed op goes on; never to one that failed the plan", async () => {
  for (const mode of ["refuse", "wrong-hash", "down"] as const) {
    const { c, world } = fresh({ deployed: true, balance: 10n ** 15n });
    world.bundler(B1).send = mode;
    const r = await quiet(async () => (await prepared(prepareSafeOp(world.env(), c.account, counted(c), ADD))).send());
    assert.ok(r.state.owners.includes(A2.toLowerCase()), mode);
    assert.deepEqual(world.bundler(B2).got, world.bundler(B1).got, `${mode}: the same op, the same signature`);
    assert.equal(sends(world, B2)[0]!.at, sends(world, B1)[0]!.at, `${mode}: handed on at once, not by the 30 s hand-over`);
  }
  // A bundler on another chain, or whose estimate breaks a ceiling, never gets the op.
  for (const spoil of [(w: SelfPayWorld) => void (w.bundler(B1).chainId = 10), (w: SelfPayWorld) => void (w.bundler(B1).estimate = { vglFirst: 1n, vgl: SELF_PAY_CEILINGS.verificationGasDeployed + 1n, cgl: 1n, pvg: 1n })]) {
    const { c, world } = fresh({ deployed: true, balance: 10n ** 15n });
    spoil(world);
    await (await prepared(prepareSafeOp(world.env(), c.account, counted(c), ADD))).send();
    assert.equal(sends(world, B1).length, 0);
    assert.equal(sends(world, B2).length, 1);
  }
});

test("fees: a quote raises the tip within the ceiling; a bundler quoting above ours is left out", async () => {
  {
    const { c, world } = fresh({ deployed: true, balance: 10n ** 15n });
    world.bundler(B1).quote = { maxFeePerGas: 8_000_000n, maxPriorityFeePerGas: 1_800_000n };
    const p = await prepared(prepareSafeOp(world.env(), c.account, counted(c), ADD));
    assert.equal(p.op.maxPriorityFeePerGas, 1_800_000n);
    assert.equal(p.op.maxFeePerGas, 11_800_000n);
  }
  {
    const { c, world } = fresh({ deployed: true, balance: 10n ** 15n });
    world.bundler(B1).quote = { maxFeePerGas: 50_000_000n, maxPriorityFeePerGas: 1_000_000n };
    const p = await prepared(prepareSafeOp(world.env(), c.account, counted(c), ADD));
    assert.equal(p.op.maxFeePerGas, 11_500_000n, "the quote never sets the max fee");
    await p.send();
    assert.equal(world.bundler(B1).calls.filter((x) => x.method === "eth_estimateUserOperationGas").length, 0);
    assert.equal(sends(world, B2).length, 1);
  }
  {
    const { c, world } = fresh({ deployed: true, balance: 10n ** 15n });
    for (const u of [B1, B2]) world.bundler(u).quote = { maxFeePerGas: 50_000_000n, maxPriorityFeePerGas: 1_000_000n };
    await assert.rejects(prepareSafeOp(world.env(), c.account, counted(c), ADD), { message: SELF_PAY_FEES_HIGH });
  }
});

test("limits: the most any bundler asked for (PVG + 10%), capped; none answering or all over a ceiling refuse", async () => {
  {
    const { c, world } = fresh({ deployed: true, balance: 10n ** 15n });
    world.bundler(B1).estimate = { vglFirst: 1n, vgl: 90_000n, cgl: 80_000n, pvg: 50_000n };
    world.bundler(B2).estimate = { vglFirst: 1n, vgl: 111_000n, cgl: 60_000n, pvg: 57_000n };
    const p = await prepared(prepareSafeOp(world.env(), c.account, counted(c), ADD));
    assert.deepEqual([p.op.verificationGasLimit, p.op.callGasLimit, p.op.preVerificationGas], [111_000n, 80_000n, 62_700n]);
  }
  {
    const { c, world } = fresh({ deployed: true, balance: 10n ** 15n });
    world.bundler(B1).estimate = { vglFirst: 1n, vgl: 90_000n, cgl: 80_000n, pvg: SELF_PAY_CEILINGS.preVerificationGas };
    const p = await prepared(prepareSafeOp(world.env(), c.account, counted(c), ADD));
    assert.equal(p.op.preVerificationGas, SELF_PAY_CEILINGS.preVerificationGas, "the 10% never passes the ceiling");
  }
  {
    const { c, world } = fresh({ balance: 10n ** 15n });
    for (const u of [B1, B2]) world.bundler(u).estimate = { vglFirst: SELF_PAY_CEILINGS.verificationGasFirstOp + 1n, vgl: 1n, cgl: 1n, pvg: 1n };
    const err = await prepareSafeOp(world.env(), c.account, counted(c), ADD).then(() => assert.fail(), (e: unknown) => e);
    assert.ok(err instanceof SafeOpRefusedError && err.message !== SELF_PAY_UNREACHABLE, "too costly is not 'unreachable'");
  }
  for (const mode of ["down", "refuse"] as const) {
    const { c, world } = fresh({ balance: 10n ** 15n });
    for (const u of [B1, B2]) world.bundler(u).estimate = mode;
    await quiet(() => assert.rejects(prepareSafeOp(world.env(), c.account, counted(c), ADD), { message: SELF_PAY_UNREACHABLE }));
  }
});

test("a held op: handed to the next bundler 30 s after the accept, once the nonce shows it unspent; the copy left behind is harmless", async () => {
  const { c, world } = fresh({ deployed: true, balance: 10n ** 15n });
  world.bundler(B1).send = "hold";
  const r = await (await prepared(prepareSafeOp(world.env(), c.account, counted(c), ADD))).send();
  assert.ok(r.state.owners.includes(A2.toLowerCase()));
  const first = sends(world, B1)[0]!.at;
  const second = sends(world, B2)[0]!.at;
  assert.ok(second - first >= 30 && second - first <= 34, `handed on after ${second - first} s`);
  assert.deepEqual(world.bundler(B2).got, world.bundler(B1).got);
  const balance = c.balanceWei;
  world.release(B1);
  assert.ok(c.refusals.at(-1)!.startsWith("AA25"), "the held copy cannot land twice");
  assert.equal(c.balanceWei, balance);
});

test("no hand-over once the op is near its end; every bundler holding = DEAD, nothing charged", async () => {
  {
    const { c, world } = fresh({ deployed: true, balance: 10n ** 15n });
    world.bundler(B1).send = "hold";
    const env = world.env({ receiptTimeoutMs: 300_000 }, undefined, { hedgeAfterMs: 165_000 });
    await assert.rejects((await prepared(prepareSafeOp(env, c.account, counted(c), ADD))).send(), SafeOpDeadError);
    assert.equal(sends(world, B2).length, 0, "not within 20 s of the end");
  }
  {
    // Every bundler holding, a long receipt wait: the log scan stops once the chain is past the op's end.
    const { c, world } = fresh({ deployed: true, balance: 10n ** 15n });
    for (const u of [B1, B2]) world.bundler(u).send = "hold";
    const p = await prepared(prepareSafeOp(world.env({ receiptTimeoutMs: 600_000 }), c.account, counted(c), ADD));
    await assert.rejects(p.send(), SafeOpDeadError);
    assert.equal(sends(world, B1).length + sends(world, B2).length, 2, "each bundler once");
    assert.equal(c.balanceWei, 10n ** 15n);
    assert.ok(c.sim.timestamp < p.op.validUntil + 40, `given up ${c.sim.timestamp - p.op.validUntil} s past the end`);
  }
  {
    const { c, world } = fresh({ deployed: true, balance: 10n ** 15n });
    for (const u of [B1, B2]) world.bundler(u).send = "refuse";
    await quiet(() => assert.rejects(prepared(prepareSafeOp(world.env(), c.account, counted(c), ADD)).then((p) => p.send()), SafeOpDeadError));
    assert.equal(c.balanceWei, 10n ** 15n);
    // A refusal and a lost answer look alike from here: the receipt is still looked for (5b2), and finds none.
    assert.ok(world.rpcCalls.includes("eth_getLogs"), "the receipt is looked for after a failed send");
  }
});

test("logs unreadable: the nonce read decides within the receipt wait; the hand-over sees the nonce moved and does not happen", async () => {
  const { c, world } = fresh({ deployed: true, balance: 10n ** 15n });
  world.logsDown = true;
  const t0 = c.sim.timestamp;
  const r = await (await prepared(prepareSafeOp(world.env(), c.account, counted(c), ADD))).send();
  assert.ok(r.state.owners.includes(A2.toLowerCase()));
  assert.equal(r.feeWei, undefined, "no fee is claimed without the log");
  assert.equal(sends(world, B2).length, 0);
  assert.ok(c.sim.timestamp - t0 <= 90, `the 60 s receipt wait took ${c.sim.timestamp - t0} s`);
});

test("receipt: only for an op this transport sent, a sane plan block, and from the block AFTER it", async () => {
  const { c, world } = fresh({ deployed: true, balance: 10n ** 15n });
  for (const u of [B1, B2]) world.bundler(u).send = "hold";
  const env = world.env();
  const p = await prepared(prepareSafeOp(env, c.account, counted(c), ADD));
  const t = env.transport;
  assert.equal(await t.receipt(p.userOpHash, 0, p.state.block), null, "not sent yet");
  await t.send(p.op, p.signature);
  const n = world.fetched.length;
  for (const since of [Number.NaN, -1, 1.5, 2 ** 53]) assert.equal(await t.receipt(p.userOpHash, 60_000, since), null, String(since));
  assert.equal(world.fetched.length, n, "nothing read for a bad plan block");
  c.advance(2);
  const event = { hash: p.userOpHash.toLowerCase(), sender: c.account, paymaster: `0x${"0".repeat(40)}`, nonce: p.op.nonce, success: true, actualGasCost: 7n, block: p.state.block };
  c.events.push(event);
  assert.equal(await t.receipt(p.userOpHash, 0, p.state.block), null, "a log at the plan block is not this op's");
  event.block = p.state.block + 1;
  assert.deepEqual(await t.receipt(p.userOpHash, 0, p.state.block), { success: true, block: p.state.block + 1, actualGasCost: 7n });
});

test("a reverted self-paid op: final, diagnosed by the read, and its fee reported", async () => {
  const c = new FakeSafeChain(A1, { deployed: true, owners: [A1], ring: ref(1) });
  c.balanceWei = 10n ** 15n;
  const world = new SelfPayWorld(c);
  const p = await prepared(prepareSafeOp(world.env(), c.account, counted(c), { kind: "addOwner", key: A2, ring: { prev: ref(1), next: ref(2) } }));
  c.sim.ring = ref(7);
  const err = await quiet(() => p.send()).then(() => assert.fail(), (e: unknown) => e);
  assert.ok(err instanceof SafeAccountChangedError);
  assert.equal(err.feeWei, c.events.at(-1)!.actualGasCost);
  assert.ok(err.feeWei! > 0n);
  assert.equal(c.balanceWei, 10n ** 15n - safeOpMaxCost(p.op));
});

test("no secret in anything thrown or logged: bundler and RPC URLs carry keys", async () => {
  const { c, world } = fresh({ balance: 0n });
  world.bundler(B1).estimate = "refuse"; // its error text quotes its own URL
  const logged: unknown[] = [];
  const w = console.warn;
  console.warn = (...a: unknown[]) => void logged.push(...a);
  let err: unknown;
  try {
    err = await prepareSafeOp(world.env(), c.account, counted(c), ADD).then(() => null, (e: unknown) => e);
  } finally {
    console.warn = w;
  }
  assert.ok(err instanceof SafeOpShortOfFundsError);
  const all = [String(err), JSON.stringify({ ...(err as object) }, (_k, v) => (typeof v === "bigint" ? String(v) : v)), ...logged.map(String)].join(" ");
  assert.ok(!all.includes("SECRET") && !all.includes("bundler-one.example"), all);
});

test("a self-pay transport needs the funds read and the ask; the signer refuses a self-paid op outside the bounds", async () => {
  const { c, world } = fresh({ balance: 10n ** 15n });
  await assert.rejects(prepareSafeOp(world.env({ selfPay: undefined }), c.account, counted(c), ADD), /needs env.selfPay/);
  const p = await prepared(prepareSafeOp(world.env(), c.account, counted(c), ADD));
  const s = appOwnerSigner(K1, c.account, PINS, () => c.sim.timestamp);
  await assert.doesNotReject(s.signSafeOp(p.op));
  await assert.rejects(s.signSafeOp({ ...p.op, maxPriorityFeePerGas: p.op.maxFeePerGas }), SafeOpRefusedError, "tip == max fee pays the max fee whatever the base fee");
  await assert.rejects(s.signSafeOp({ ...p.op, verificationGasLimit: SELF_PAY_CEILINGS.verificationGasFirstOp + 1n }), SafeOpRefusedError);
  await assert.rejects(s.signSafeOp({ ...p.op, callGasLimit: 0n }), SafeOpRefusedError);
  await assert.rejects(s.signSafeOp({ ...p.op, maxFeePerGas: 10n ** 12n }), { message: SELF_PAY_FEES_HIGH }, "over the cost cap");
  // The env's own cap (lower than the signer's default) is the pipeline's to hold: refused before any ask.
  {
    const { c, world } = fresh({ balance: 10n ** 15n });
    const signer = counted(c);
    const env = world.env({ maxOpCostWei: safeOpMaxCost(p.op) - 1n });
    await assert.rejects(prepareSafeOp(env, c.account, signer, ADD), SafeOpRefusedError);
    assert.equal(env.asks.length, 0);
    assert.equal(signer.signs, 0);
  }
  // An env cap ABOVE the default cannot loosen anything: refused before the ask, as the signer would.
  {
    const { c, world } = fresh({ balance: 10n ** 18n });
    c.baseFee = 1_000_000_000n;
    const signer = counted(c);
    const env = world.env({ maxOpCostWei: 10n ** 18n });
    await assert.rejects(prepareSafeOp(env, c.account, signer, ADD), { message: SELF_PAY_FEES_HIGH });
    assert.equal(env.asks.length, 0);
    assert.equal(signer.signs, 0);
  }
});

test("the signer: address zero as paymaster is the account paying (EntryPoint v0.7), so it is bounded - and refused", async () => {
  const { c, world } = fresh({ balance: 10n ** 15n });
  const p = await prepared(prepareSafeOp(world.env(), c.account, counted(c), ADD));
  const s = appOwnerSigner(K1, c.account, PINS, () => c.sim.timestamp);
  const u128 = (n: bigint) => n.toString(16).padStart(32, "0");
  const zeroPm = `0x${"0".repeat(40)}${u128(10n ** 9n)}${u128(10n ** 9n)}`;
  await assert.rejects(s.signSafeOp({ ...p.op, paymasterAndData: zeroPm, maxPriorityFeePerGas: 10n ** 12n, maxFeePerGas: 10n ** 12n }), SafeOpRefusedError, "huge numbers under a zero paymaster");
  await assert.rejects(s.signSafeOp({ ...p.op, paymasterAndData: zeroPm.toUpperCase().replace("0X", "0x") }), SafeOpRefusedError, "within the bounds too: only \"0x\" is a self-paid op");
  await assert.rejects(s.signSafeOp({ ...p.op, paymasterAndData: `0x${"0".repeat(40)}` }), SafeOpRefusedError, "short of the two limits");
  await assert.rejects(s.signSafeOp({ ...p.op, paymasterAndData: "0x1234" }), SafeOpRefusedError, "a short form");
});

test("the plan itself outlived the ask's time: refused BEFORE the question, never asked", async () => {
  const { c, world } = fresh({ balance: 10n ** 15n });
  const s = counted(c);
  const env = world.env();
  const read = env.readState;
  let first = true;
  env.readState = async (a) => {
    const state = await read(a);
    if (first) c.advance(121, 0);
    first = false;
    return state;
  };
  await assert.rejects(prepareSafeOp(env, c.account, s, ADD), { message: SELF_PAY_SLOW });
  assert.equal(env.asks.length, 0);
  assert.equal(s.signs, 0);
});

test("chain reads stay small: never a whole block; every answer of the client's RPC under 4 KB; a failed fee read is a READ failure", async () => {
  {
    const { c, world } = fresh({ deployed: true, balance: 10n ** 15n });
    world.bundler(B1).send = "hold";
    const r = await (await prepared(prepareSafeOp(world.env(), c.account, counted(c), ADD))).send();
    assert.ok(r.state.owners.includes(A2.toLowerCase()));
    assert.equal(sends(world, B2).length, 1, "the hand-over ran, so the receipt loop polled");
    assert.ok(!world.rpcCalls.includes("eth_getBlockByNumber"));
    assert.ok(world.maxRpcAnswerBytes > 0 && world.maxRpcAnswerBytes < 4096, `largest answer ${world.maxRpcAnswerBytes} bytes`);
  }
  {
    const { c, world } = fresh({ balance: 10n ** 15n });
    world.rpcDown.add("eth_feeHistory");
    const err = await prepareSafeOp(world.env(), c.account, counted(c), ADD).then(() => assert.fail(), (e: unknown) => e);
    assert.ok(err instanceof SafeReadError, "the client's own read, not 'couldn't reach a service'");
  }
});

test("hand-over: never within 20 s of the op's end by the chain's time NOW - a slow log read counts", async () => {
  for (const [delay, handed] of [[4, true], [5, false], [7, false]] as const) {
    const { c, world } = fresh({ deployed: true, balance: 10n ** 15n });
    world.bundler(B1).send = "hold";
    const env = world.env({}, undefined, { hedgeAfterMs: 0 });
    const p = await prepared(prepareSafeOp(env, c.account, counted(c), ADD));
    const t = env.transport;
    await t.send(p.op, p.signature);
    c.advance(p.op.validUntil - 25 - c.sim.timestamp, 1);
    world.logsDelaySecs = delay;
    assert.equal(await t.receipt(p.userOpHash, 0, p.state.block), null);
    assert.equal(sends(world, B2).length, handed ? 1 : 0, `the head read ${25} s before the end, a ${delay} s log read`);
  }
  // The head read's own time counts too: a block read 25 s before the end whose answer took 5 s.
  for (const [headDelay, handed] of [[4, true], [5, false]] as const) {
    const { c, world } = fresh({ deployed: true, balance: 10n ** 15n });
    world.bundler(B1).send = "hold";
    const env = world.env({}, undefined, { hedgeAfterMs: 0 });
    const p = await prepared(prepareSafeOp(env, c.account, counted(c), ADD));
    await env.transport.send(p.op, p.signature);
    c.advance(p.op.validUntil - 25 - c.sim.timestamp, 1);
    world.headDelaySecs = headDelay;
    assert.equal(await env.transport.receipt(p.userOpHash, 0, p.state.block), null);
    assert.equal(sends(world, B2).length, handed ? 1 : 0, `a ${headDelay} s head read`);
  }
  // The device clock stepped back mid-round: the head's own time still stands (19 s left = no hand-over).
  {
    const { c, world } = fresh({ deployed: true, balance: 10n ** 15n });
    world.bundler(B1).send = "hold";
    let skewMs = 0;
    const env = world.env({}, undefined, { hedgeAfterMs: 0, nowMs: () => c.sim.timestamp * 1000 - skewMs });
    const p = await prepared(prepareSafeOp(env, c.account, counted(c), ADD));
    await env.transport.send(p.op, p.signature);
    c.advance(p.op.validUntil - 19 - c.sim.timestamp, 1);
    world.onLogs = () => void (skewMs = 5_000);
    assert.equal(await env.transport.receipt(p.userOpHash, 0, p.state.block), null);
    assert.equal(sends(world, B2).length, 0);
  }
});

test("receipt scan: across several chunks; and a hard stop 2,000 blocks past the plan block", async () => {
  const event = (p: PreparedSafeOp, c: FakeSafeChain, block: number) => ({
    hash: p.userOpHash.toLowerCase(),
    sender: c.account,
    paymaster: `0x${"0".repeat(40)}`,
    nonce: p.op.nonce,
    success: true,
    actualGasCost: 9n,
    block,
  });
  const logCalls = (w: SelfPayWorld) => w.rpcCalls.filter((m) => m === "eth_getLogs").length;
  {
    const { c, world } = fresh({ deployed: true, balance: 10n ** 15n });
    world.bundler(B1).send = "hold";
    const env = world.env({}, undefined, { logChunk: 3 });
    const p = await prepared(prepareSafeOp(env, c.account, counted(c), ADD));
    await env.transport.send(p.op, p.signature);
    const s = p.state.block;
    c.advance(20, 10);
    c.events.push(event(p, c, s + 8));
    const before = logCalls(world);
    assert.deepEqual(await env.transport.receipt(p.userOpHash, 0, s), { success: true, block: s + 8, actualGasCost: 9n });
    assert.equal(logCalls(world) - before, 3, "blocks +1..+3, +4..+6, +7..+9");
  }
  {
    const { c, world } = fresh({ deployed: true, balance: 10n ** 15n });
    world.bundler(B1).send = "hold";
    const env = world.env();
    const p = await prepared(prepareSafeOp(env, c.account, counted(c), ADD));
    await env.transport.send(p.op, p.signature);
    const s = p.state.block;
    c.advance(20, 2_500);
    c.events.push(event(p, c, s + 2_001));
    const before = logCalls(world);
    assert.equal(await env.transport.receipt(p.userOpHash, 600_000, s), null, "not looked for past 2,000 blocks, however long the wait");
    assert.equal(logCalls(world) - before, 40);
  }
  {
    // ...and up to AND including +2,000.
    const { c, world } = fresh({ deployed: true, balance: 10n ** 15n });
    world.bundler(B1).send = "hold";
    const env = world.env();
    const p = await prepared(prepareSafeOp(env, c.account, counted(c), ADD));
    await env.transport.send(p.op, p.signature);
    const s = p.state.block;
    c.advance(20, 2_500);
    c.events.push(event(p, c, s + 2_000));
    assert.deepEqual(await env.transport.receipt(p.userOpHash, 0, s), { success: true, block: s + 2_000, actualGasCost: 9n });
  }
});
