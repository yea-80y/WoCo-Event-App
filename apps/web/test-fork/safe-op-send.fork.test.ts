/**
 * The send path WoCo pays for (5b2) against the REAL contracts on a Base fork: the pipeline and
 * `serverSafeOpTransport`, over a stand-in for the `/api/safe-op` routes that answers as the
 * server's policy does (apps/server/src/lib/safe-gas/policy.ts, rule 25): a forward that failed
 * on the network is forwarded again on a repeat, three forwards in all; a repeat of anything else
 * gets the same answer with no upstream call; a bundler's AA25 (the nonce is spent) is "stale".
 * The bundler is the fork's own `handleOps`. What Pimlico itself answers to a repeat of an op it
 * already holds is the paid gate's question, not this file's.
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { entryPointUserOpHash, type SafeOperation } from "@woco/shared/safe/safe-op";
import type { ApiResponse } from "@woco/shared/types";
import { appOwnerAddress, prepareSafeOp, SafeOpDeadError, type PreparedSafeOp, type SafeAccountEnv } from "../src/lib/auth/safe-account.js";
import { SAFE_SEND_ATTEMPTS, serverSafeOpTransport, type SafeOpApi, type SafeSponsorAnswer } from "../src/lib/auth/safe-op-transport.js";
import { anvilAvailable, FORK_PAYMASTER, forkEnv, forkReceipt, forkSigner, randomKey, startBaseFork, type Fork } from "./base-fork.js";

const HAVE_ANVIL = anvilAvailable();
const t = HAVE_ANVIL ? test : test.skip;
let f: Fork;
before(async () => {
  if (HAVE_ANVIL) f = await startBaseFork();
}, { timeout: 180_000 });
after(() => f?.stop());

/** What one forward does: reach the bundler and answer, reach it and lose the answer, or never reach it. */
type Forward = "relay" | "lose-answer" | "never-arrive";

const UNAVAILABLE: ApiResponse<never> = { ok: false, error: "the bundler did not take the op", code: "unavailable", status: 503 };
const hex = (v: bigint) => `0x${v.toString(16)}`;

class ForkServer implements SafeOpApi {
  readonly sends: Record<string, unknown>[] = [];
  receipts = 0;
  forwards = 0;
  /** Every UserOperationEvent a forward produced. */
  readonly events: { hash: string; success: boolean }[] = [];
  private readonly ops = new Map<string, { op: SafeOperation; forwards: number; final?: ApiResponse<{ userOpHash: string }> }>();

  constructor(
    private readonly fork: Fork,
    /** One entry per forward, in order; then "relay". */
    private readonly plan: Forward[],
  ) {}

  async sponsor(body: Record<string, unknown>): Promise<ApiResponse<SafeSponsorAnswer>> {
    const b = await this.fork.call<{ baseFeePerGas: string }>("eth_getBlockByNumber", ["latest", false]);
    const initCode = String(body.initCode);
    const op: SafeOperation = {
      safe: String(body.sender),
      nonce: BigInt(String(body.nonce)),
      initCode,
      callData: String(body.callData),
      verificationGasLimit: initCode === "0x" ? 300_000n : 1_000_000n,
      callGasLimit: 400_000n,
      preVerificationGas: 60_000n,
      maxPriorityFeePerGas: 1_000_000n,
      maxFeePerGas: BigInt(b.baseFeePerGas) * 2n + 1_000_000n,
      paymasterAndData: `${FORK_PAYMASTER}${(100_000).toString(16).padStart(32, "0")}${"0".repeat(32)}`,
      validAfter: 0,
      validUntil: Number(body.validUntil),
    };
    const userOpHash = entryPointUserOpHash(op, 8453).toLowerCase();
    this.ops.set(userOpHash, { op, forwards: 0 });
    const gas = {
      verificationGasLimit: hex(op.verificationGasLimit),
      callGasLimit: hex(op.callGasLimit),
      preVerificationGas: hex(op.preVerificationGas),
      maxFeePerGas: hex(op.maxFeePerGas),
      maxPriorityFeePerGas: hex(op.maxPriorityFeePerGas),
    };
    return { ok: true, data: { paymasterAndData: op.paymasterAndData, gas, userOpHash } };
  }

  async send(body: Record<string, unknown>): Promise<ApiResponse<{ userOpHash: string }>> {
    this.sends.push(body);
    const hash = String(body.userOpHash).toLowerCase();
    const rec = this.ops.get(hash);
    if (!rec) return { ok: false, error: "not a change this server prepared", code: "unknown_op", status: 404 };
    if (rec.final) return rec.final;
    rec.forwards++;
    this.forwards++;
    const how = this.plan.shift() ?? "relay";
    let answer: ApiResponse<{ userOpHash: string }>;
    if (how === "never-arrive") answer = UNAVAILABLE;
    else {
      const r = await this.fork.handleOps([{ op: rec.op, signature: String(body.signature) }]);
      if (r.ok) this.events.push(...r.events);
      if (r.ok) answer = how === "lose-answer" ? UNAVAILABLE : { ok: true, data: { userOpHash: hash } };
      else answer = /\bAA(?:10|25)\b/.test(r.reason) ? { ok: false, error: r.reason, code: "stale", status: 409 } : { ok: false, error: r.reason, code: "not_payable", status: 403 };
    }
    // A network failure is forwarded again on a repeat, three forwards in all; anything else is final.
    if (!(answer === UNAVAILABLE && rec.forwards < 3)) rec.final = answer;
    return answer;
  }

  async receipt(userOpHash: string): Promise<ApiResponse<{ success: boolean; block: number } | null>> {
    this.receipts++;
    const r = await forkReceipt(this.fork, userOpHash.toLowerCase());
    return { ok: true, data: r ? { success: r.success, block: r.block } : null };
  }
}

function rig(plan: Forward[]): { server: ForkServer; env: SafeAccountEnv } {
  const server = new ForkServer(f, plan);
  const env = forkEnv(f);
  env.transport = serverSafeOpTransport(server, { sleep: async () => {}, pollMs: 0, nowSecs: () => env.now() });
  return { server, env };
}

async function addOwnerOp(env: SafeAccountEnv): Promise<{ account: string; key: string; p: PreparedSafeOp }> {
  const first = randomKey();
  const account = await f.deployAccount(appOwnerAddress(first));
  const key = appOwnerAddress(randomKey());
  const p = await prepareSafeOp(env, account, forkSigner(first, account, env), { kind: "addOwner", key });
  assert.equal(p.kind, "op");
  return { account, key, p: p as PreparedSafeOp };
}

const quiet = async <T>(fn: () => Promise<T>): Promise<T> => {
  const w = console.warn;
  console.warn = () => {};
  try {
    return await fn();
  } finally {
    console.warn = w;
  }
};

t("an op that arrived and landed, its answer lost: the same op again, AA25 'stale', the receipt finds it - done, once (5a Q6)", async () => {
  const { server, env } = rig(["lose-answer"]);
  const { key, p } = await addOwnerOp(env);
  const r = await quiet(() => p.send());
  assert.equal(server.sends.length, 2, "sent again after the lost answer, then the server's repeat said stale");
  assert.deepEqual(server.sends[1], server.sends[0], "byte for byte the same op");
  assert.equal(server.forwards, 2, "the repeat reached the bundler, which refused a spent nonce");
  assert.ok(server.receipts >= 1, "the receipt is asked though the send ended refused");
  assert.deepEqual(server.events, [{ ...server.events[0]!, hash: p.userOpHash.toLowerCase(), success: true }], "on chain once");
  assert.equal(r.block, (await forkReceipt(f, p.userOpHash.toLowerCase()))!.block, "the landing block is the receipt's");
  assert.ok(r.state.owners.includes(key.toLowerCase()));
  assert.deepEqual(r.shapeIssues, []);
});

t("an op that never reached the bundler: the same op again, and it lands once", async () => {
  const { server, env } = rig(["never-arrive"]);
  const { key, p } = await addOwnerOp(env);
  const r = await quiet(() => p.send());
  assert.equal(server.sends.length, 2);
  assert.deepEqual(server.sends[1], server.sends[0]);
  assert.ok(r.state.owners.includes(key.toLowerCase()));
  assert.deepEqual(server.events, [{ ...server.events[0]!, hash: p.userOpHash.toLowerCase(), success: true }], "on chain once");
});

t("never reached it in three forwards: the client stops at its bound, the receipt finds none, the nonce read says DEAD", async () => {
  const { server, env } = rig(["never-arrive", "never-arrive", "never-arrive"]);
  const { account, key, p } = await addOwnerOp(env);
  const before = await env.readState(account);
  await assert.rejects(quiet(() => p.send()), SafeOpDeadError);
  assert.equal(server.sends.length, SAFE_SEND_ATTEMPTS);
  assert.ok(server.receipts >= 1);
  const after = await env.readState(account);
  assert.equal(after.nonce, before.nonce, "nothing landed");
  assert.deepEqual(server.events, []);
  assert.ok(!after.owners.includes(key.toLowerCase()));
});
