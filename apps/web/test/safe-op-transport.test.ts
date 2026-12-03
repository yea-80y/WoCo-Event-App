/**
 * The server transport (Phase 4 rule 32): the browser's side of `/api/safe-op`, run through the
 * real `prepareSafeOp` / `send` against the in-memory chain. The server is a stand-in that answers
 * the way the policy does: every gas number, Pimlico's 130-byte paymaster answer, the op's hash.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { hexToBytes } from "@noble/hashes/utils.js";
import type { ApiResponse } from "@woco/shared/types";
import { entryPointUserOpHash, type SafeOperation } from "@woco/shared/safe/safe-op";
import { SAFE_PAYMASTER_ADDRESS } from "@woco/shared/safe/sponsorship";
import { appOwnerAddress, appOwnerSigner, prepareSafeOp, SafeOpRefusedError, type PreparedSafeOp, type SafeGas } from "../src/lib/auth/safe-account.js";
import { SAFE_LIVE_PAYMASTERS, SafeSponsorRefusedError, serverSafeOpTransport, type SafeOpApi, type SafeSponsorAnswer } from "../src/lib/auth/safe-op-transport.js";
import { FakeSafeChain, PINS } from "./fake-safe-chain.js";

const K1 = hexToBytes("ac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80");
const K2 = hexToBytes("59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");
const S1 = appOwnerAddress(K1);
const S2 = appOwnerAddress(K2);
const t6 = (n: number) => n.toString(16).padStart(12, "0");
const hex = (n: bigint) => `0x${n.toString(16)}`;

/** A stand-in server over the fake chain, with knobs a broken or hostile server would turn. */
class FakeServer implements SafeOpApi {
  readonly bodies: Record<string, unknown>[] = [];
  readonly sends: Record<string, unknown>[] = [];
  readonly ops = new Map<string, SafeOperation>();
  gas: SafeGas = { verificationGasLimit: 300_000n, callGasLimit: 200_000n, preVerificationGas: 60_000n, maxFeePerGas: 1_000_000n, maxPriorityFeePerGas: 1_000n };
  /** Turn the answer before it leaves. */
  tamper: (a: SafeSponsorAnswer) => unknown = (a) => a;
  refuse: ApiResponse<never> | null = null;
  receiptAnswer: ((hash: string) => ApiResponse<unknown>) | null = null;
  receiptCalls = 0;

  constructor(readonly chain: FakeSafeChain) {}

  pad(): string {
    const now = this.chain.sim.timestamp;
    return `${SAFE_PAYMASTER_ADDRESS}${(46_456).toString(16).padStart(32, "0")}${"1".padStart(32, "0")}00${t6(now + 600)}${t6(now)}${"ab".repeat(64)}1b`;
  }

  async sponsor(body: Record<string, unknown>): Promise<ApiResponse<SafeSponsorAnswer>> {
    this.bodies.push(body);
    if (this.refuse) return this.refuse;
    const op: SafeOperation = {
      safe: String(body.sender),
      nonce: BigInt(String(body.nonce)),
      initCode: String(body.initCode),
      callData: String(body.callData),
      ...this.gas,
      paymasterAndData: this.pad(),
      validAfter: 0,
      validUntil: Number(body.validUntil),
    };
    const userOpHash = entryPointUserOpHash(op, 8453);
    this.ops.set(userOpHash, op);
    const gas = Object.fromEntries(Object.entries(this.gas).map(([k, v]) => [k, hex(v)])) as SafeSponsorAnswer["gas"];
    return { ok: true, data: this.tamper({ paymasterAndData: op.paymasterAndData, gas, userOpHash }) as SafeSponsorAnswer };
  }

  async send(body: Record<string, unknown>): Promise<ApiResponse<{ userOpHash: string }>> {
    this.sends.push(body);
    const op = this.ops.get(String(body.userOpHash));
    if (!op) return { ok: false, error: "Not an op this server prepared", code: "unknown_op" };
    await this.chain.transport().send(op, String(body.signature));
    return { ok: true, data: { userOpHash: String(body.userOpHash) } };
  }

  async receipt(hash: string): Promise<ApiResponse<{ success: boolean; block: number } | null>> {
    this.receiptCalls++;
    if (this.receiptAnswer) return this.receiptAnswer(hash) as ApiResponse<{ success: boolean; block: number } | null>;
    return { ok: true, data: this.chain.receipts.get(hash) ?? null };
  }
}

function setup(owners: string[] = [S1]) {
  const chain = new FakeSafeChain(S1, { deployed: true, owners });
  const server = new FakeServer(chain);
  const env = chain.env({ paymasters: SAFE_LIVE_PAYMASTERS, transport: serverSafeOpTransport(server, { sleep: async () => chain.advance(2), pollMs: 0 }) });
  const signer = appOwnerSigner(K1, chain.account, PINS, () => chain.sim.timestamp);
  const prepare = () => prepareSafeOp(env, chain.account, signer, { kind: "addOwner", key: S2 });
  return { chain, server, env, prepare };
}

const asOp = (p: Awaited<ReturnType<typeof prepareSafeOp>>) => {
  assert.equal(p.kind, "op");
  return p as PreparedSafeOp;
};

test("the live paymaster list is Pimlico's one, and frozen", () => {
  assert.deepEqual([...SAFE_LIVE_PAYMASTERS], [SAFE_PAYMASTER_ADDRESS]);
  assert.ok(Object.isFrozen(SAFE_LIVE_PAYMASTERS));
});

test("an op WoCo pays for, end to end: five fields out, the server's gas in, signed, sent by hash, landed by our read", async () => {
  const { chain, server, prepare } = setup();
  const p = asOp(await prepare());
  assert.deepEqual(Object.keys(server.bodies[0]!).sort(), ["callData", "initCode", "nonce", "sender", "validUntil"]);
  assert.equal(server.bodies[0]!.nonce, "0");
  assert.equal(server.bodies[0]!.sender, chain.account.toLowerCase());
  assert.equal(p.op.callGasLimit, 200_000n, "the server's numbers, not an estimate");
  assert.equal(p.op.paymasterAndData, server.pad());
  assert.equal(p.userOpHash, [...server.ops.keys()][0]);
  const r = await p.send();
  assert.deepEqual(server.sends, [{ userOpHash: p.userOpHash, signature: p.signature }]);
  assert.deepEqual([...r.state.owners].sort(), [S1, S2].sort());
});

test("rule 1: an answer missing any gas number is refused before signing, never filled from an estimate", async () => {
  for (const field of ["verificationGasLimit", "callGasLimit", "preVerificationGas", "maxFeePerGas", "maxPriorityFeePerGas"]) {
    for (const bad of [undefined, 5, "5", "0x05", `0x1${"0".repeat(32)}`, "0xg"]) {
      const { server, prepare } = setup();
      server.tamper = (a) => ({ ...a, gas: { ...a.gas, [field]: bad } });
      await assert.rejects(prepare(), (e: unknown) => e instanceof SafeSponsorRefusedError && e.code === "bad_answer", `${field} = ${String(bad)}`);
    }
  }
  const { server, prepare } = setup();
  server.tamper = (a) => ({ ...a, gas: undefined });
  await assert.rejects(prepare(), SafeSponsorRefusedError);
});

test("rule 3: the server's hash must be this op's, or nothing is signed", async () => {
  const cases: [string, (a: SafeSponsorAnswer) => unknown][] = [
    ["another hash", (a) => ({ ...a, userOpHash: `0x${"cd".repeat(32)}` })],
    ["no hash", (a) => ({ ...a, userOpHash: undefined })],
    ["hash of other gas", (a) => ({ ...a, gas: { ...a.gas, callGasLimit: "0x1" } })],
    ["hash of other paymaster bytes", (a) => ({ ...a, paymasterAndData: `${a.paymasterAndData.slice(0, -2)}1c` })],
  ];
  for (const [what, tamper] of cases) {
    const { server, prepare } = setup();
    server.tamper = tamper;
    await assert.rejects(prepare(), (e: unknown) => e instanceof SafeSponsorRefusedError && e.code === "hash_mismatch", what);
  }
  // Upper-case from the server is the same hash.
  const { server, prepare } = setup();
  server.tamper = (a) => ({ ...a, userOpHash: a.userOpHash.toUpperCase().replace("0X", "0x") });
  asOp(await prepare());
});

test("a consistent answer for the wrong paymaster is still refused by the account checks", async () => {
  const { server, prepare } = setup();
  server.pad = () => `0x0000000000000039cd5e8ae05257ce51c473ddd1${"0".repeat(64)}00${t6(2_000_000_000)}${t6(0)}${"ab".repeat(64)}1b`;
  await assert.rejects(prepare(), SafeOpRefusedError);
});

test("the server's refusal is passed on with its code; nothing is signed", async () => {
  const { server, prepare } = setup();
  server.refuse = { ok: false, error: "Unlock your account first", code: "locked" };
  await assert.rejects(prepare(), (e: unknown) => e instanceof SafeSponsorRefusedError && e.code === "locked" && e.message === "Unlock your account first");
  server.refuse = { ok: false };
  await assert.rejects(prepare(), (e: unknown) => e instanceof SafeSponsorRefusedError && e.code === "refused");
});

test("receipt: a block that is not a positive safe integer is no receipt; the read-back decides", async () => {
  for (const block of [Number.NaN, 0, -1, 1.5, "1001", 2 ** 53, null]) {
    const { server } = setup();
    server.receiptAnswer = () => ({ ok: true, data: { success: true, block } });
    const t = serverSafeOpTransport(server, { sleep: async () => {}, pollMs: 0 });
    assert.equal(await t.receipt(`0x${"ab".repeat(32)}`, 0, 0), null, String(block));
  }
  const { server } = setup();
  server.receiptAnswer = () => ({ ok: true, data: { success: "yes", block: 5 } });
  assert.equal(await serverSafeOpTransport(server).receipt(`0x${"ab".repeat(32)}`, 0, 0), null);
});

test("receipt: polls until found or out of time; a failed read is not an answer", async () => {
  const { server } = setup();
  let n = 0;
  server.receiptAnswer = () => {
    n++;
    if (n === 1) throw new Error("network");
    if (n === 2) return { ok: false, error: "busy" };
    if (n === 3) return { ok: true, data: null };
    return { ok: true, data: { success: false, block: 7 } };
  };
  const slept: number[] = [];
  const t = serverSafeOpTransport(server, { sleep: async (ms) => void slept.push(ms), pollMs: 1 });
  assert.deepEqual(await t.receipt("0x01", 60_000, 0), { success: false, block: 7 });
  assert.equal(slept.length, 3);
  // Out of time after one read.
  const { server: s2 } = setup();
  s2.receiptAnswer = () => ({ ok: true, data: null });
  assert.equal(await serverSafeOpTransport(s2, { sleep: async () => {}, pollMs: 10_000 }).receipt("0x01", 5_000, 0), null);
  assert.equal(s2.receiptCalls, 1);
});

test("send: a refused relay throws (proving nothing); the outcome rule then reads the chain", async () => {
  const { server, prepare } = setup();
  const p = asOp(await prepare());
  server.send = async (b) => {
    server.sends.push(b);
    return { ok: false, error: "Not an op this server prepared", code: "unknown_op" };
  };
  const t = serverSafeOpTransport(server);
  await assert.rejects(t.send(p.op, p.signature), (e: unknown) => e instanceof SafeSponsorRefusedError && e.code === "unknown_op");
  assert.equal(server.sends[0]!.userOpHash, p.userOpHash);
});

test("estimate is zeros: every number is the server's", async () => {
  const { server } = setup();
  const z = await serverSafeOpTransport(server).estimate({} as SafeOperation);
  assert.deepEqual(z, { verificationGasLimit: 0n, callGasLimit: 0n, preVerificationGas: 0n, maxFeePerGas: 0n, maxPriorityFeePerGas: 0n });
});
