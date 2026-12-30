/**
 * The server transport (Phase 4 rule 32): the browser's side of `/api/safe-op`, run through the
 * real `prepareSafeOp` / `send` against the in-memory chain. The server is a stand-in that answers
 * the way the policy does: every gas number, Pimlico's 130-byte paymaster answer, the op's hash.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { hexToBytes } from "@noble/hashes/utils.js";
import { AuthErrorCode, type ApiResponse } from "@woco/shared/types";
import { NotAuthenticatedError } from "../src/lib/api/not-authenticated.js";
import { safeOpApi } from "../src/lib/api/safe-op.js";
import { entryPointUserOpHash, type SafeOperation } from "@woco/shared/safe/safe-op";
import { SAFE_PAYMASTER_ADDRESS } from "@woco/shared/safe/sponsorship";
import { SAFE_SPONSOR_REFUSALS } from "@woco/shared/safe/op-codes";
import {
  ACCOUNT_CHANGED_MESSAGE,
  appOwnerAddress,
  appOwnerSigner,
  prepareSafeOp,
  SAFE_SPONSOR_ATTEMPTS,
  SAFE_SPONSOR_RETRY_MS,
  SafeAccountChangedError,
  SafeOpLockedError,
  SafeOpRefusedError,
  SafeSponsorUnavailableError,
  SPONSOR_BUSY_MESSAGE,
  SPONSOR_IN_FLIGHT_MESSAGE,
  SPONSOR_LOCKED_MESSAGE,
  SPONSOR_NOT_PAYABLE_MESSAGE,
  SPONSOR_RATE_LIMITED_MESSAGE,
  SPONSOR_REFUSAL_ACTION,
  SPONSOR_REFUSED_MESSAGE,
  SPONSOR_UNAVAILABLE_MESSAGE,
  sponsorRefusalAction,
  type PreparedSafeOp,
  type SafeGas,
  type SafeSponsorHooks,
} from "../src/lib/auth/safe-account.js";
import {
  SAFE_LIVE_PAYMASTERS,
  SAFE_SEND_ATTEMPTS,
  SAFE_SEND_RETRY_MS,
  SAFE_SEND_STOP_SECS,
  SafeSponsorRefusedError,
  serverSafeOpTransport,
  type SafeOpApi,
  type SafeSponsorAnswer,
} from "../src/lib/auth/safe-op-transport.js";
import { FakeSafeChain, PINS } from "./fake-safe-chain.js";
import { SelfPayWorld } from "./fake-selfpay-world.js";

/** A refusal the pipeline mapped to "nothing signed", carrying the server's (or the client's) code. */
const refusedAs = (e: unknown, code: string) => e instanceof SafeOpRefusedError && e.detail === code;
const quiet = async <T>(f: () => Promise<T>): Promise<T> => {
  const w = console.warn;
  console.warn = () => {};
  try {
    return await f();
  } finally {
    console.warn = w;
  }
};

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
  /** Answers for the next sponsor calls, in order, before `refuse` (a refusal that clears). */
  readonly refuseQueue: ApiResponse<never>[] = [];
  /** Answers for the next send calls, in order; then the relay as normal. */
  readonly sendQueue: (ApiResponse<never> | "arrive-then-fail")[] = [];
  receiptAnswer: ((hash: string) => ApiResponse<unknown>) | null = null;
  receiptCalls = 0;

  constructor(readonly chain: FakeSafeChain) {}

  pad(): string {
    const now = this.chain.sim.timestamp;
    return `${SAFE_PAYMASTER_ADDRESS}${(46_456).toString(16).padStart(32, "0")}${"1".padStart(32, "0")}00${t6(now + 600)}${t6(now)}${"ab".repeat(64)}1b`;
  }

  async sponsor(body: Record<string, unknown>): Promise<ApiResponse<SafeSponsorAnswer>> {
    this.bodies.push(body);
    const queued = this.refuseQueue.shift();
    if (queued) return queued;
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
    const queued = this.sendQueue.shift();
    if (queued === "arrive-then-fail") {
      // The bundler took it, the answer was lost: the server tells the client "unavailable" (5a sign-off Q6).
      await this.chain.transport().send(op, String(body.signature));
      return { ok: false, error: "the bundler did not take the op", code: "unavailable", status: 503 };
    }
    if (queued) return queued;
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
  const env = chain.env({
    paymasters: SAFE_LIVE_PAYMASTERS,
    transport: serverSafeOpTransport(server, { sleep: async () => chain.advance(2), pollMs: 0, nowSecs: () => chain.sim.timestamp }),
  });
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
      await assert.rejects(prepare(), (e: unknown) => refusedAs(e, "bad_answer"), `${field} = ${String(bad)}`);
    }
  }
  const { server, prepare } = setup();
  server.tamper = (a) => ({ ...a, gas: undefined });
  await assert.rejects(prepare(), (e: unknown) => refusedAs(e, "bad_answer"));
  // The transport itself still says why, with the client's own code.
  const s2 = setup();
  s2.server.tamper = (a) => ({ ...a, gas: undefined });
  const t = serverSafeOpTransport(s2.server);
  await assert.rejects(t.sponsor({ safe: s2.chain.account, nonce: 0n, initCode: "0x", callData: "0x", validUntil: 1 } as SafeOperation), (e: unknown) => e instanceof SafeSponsorRefusedError && e.code === "bad_answer");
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
    await assert.rejects(prepare(), (e: unknown) => refusedAs(e, "hash_mismatch"), what);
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

test("the transport passes the server's refusal on with its code; a refusal with none is read from its status", async () => {
  const { server, chain } = setup();
  const t = serverSafeOpTransport(server, { sleep: async () => {} });
  const op = { safe: chain.account, nonce: 0n, initCode: "0x", callData: "0x", validUntil: 1 } as SafeOperation;
  const cases: [ApiResponse<never>, string, string][] = [
    [{ ok: false, error: "Unlock your account first", code: "locked", status: 403 }, "locked", "Unlock your account first"],
    // Never reached the server (no status): WoCo may be down, so the offer to pay applies.
    [{ ok: false, error: "Couldn't reach WoCo" }, "unavailable", "Couldn't reach WoCo"],
    [{ ok: false, error: "HTTP 502: <html>", status: 502 }, "unavailable", "HTTP 502: <html>"],
    [{ ok: false, error: "HTTP 500", status: 500 }, "unavailable", "HTTP 500"],
    [{ ok: false, error: "HTTP 499", status: 499 }, "refused", "HTTP 499"],
    [{ ok: false, error: "HTTP 404", status: 404 }, "refused", "HTTP 404"],
    [{ ok: false, status: 400 }, "refused", "The server refused this change"],
  ];
  for (const [answer, code, message] of cases) {
    server.refuse = answer;
    await assert.rejects(t.sponsor(op), (e: unknown) => e instanceof SafeSponsorRefusedError && e.code === code && e.message === message, JSON.stringify(answer));
  }
});

test("the transport: a sponsor request that throws never reached the server - 'unavailable', so the offer to pay applies", async () => {
  const { server, chain } = setup();
  server.sponsor = async () => {
    throw new TypeError("fetch failed");
  };
  const op = { safe: chain.account, nonce: 0n, initCode: "0x", callData: "0x", validUntil: 1 } as SafeOperation;
  await assert.rejects(serverSafeOpTransport(server, { sleep: async () => {} }).sponsor(op), (e: unknown) => e instanceof SafeSponsorRefusedError && e.code === "unavailable");
});

test("the transport: a sponsor reply that was lost is asked for ONCE more, after a wait, before 'unavailable' (Fable 12-05)", async () => {
  // Lost once, then answered: sponsored, no offer to pay.
  const m = mapped({ offerSelfPay: async () => assert.fail("one lost reply became an offer to pay") });
  const slept: number[] = [];
  m.env.transport = serverSafeOpTransport(m.server, { sleep: async (ms) => void slept.push(ms), pollMs: 0, nowSecs: () => m.chain.sim.timestamp });
  m.server.refuseQueue.push({ ok: false, error: "Couldn't reach WoCo" });
  asOp(await m.prepare());
  assert.equal(m.server.bodies.length, 2);
  assert.deepEqual(slept, [SAFE_SPONSOR_RETRY_MS]);
  // Lost twice: "unavailable", after exactly two asks.
  for (const lost of [{ ok: false, error: "Couldn't reach WoCo" }, { ok: false, error: "HTTP 502", status: 502 }] as ApiResponse<never>[]) {
    const { server, chain } = setup();
    server.refuse = lost;
    const op = { safe: chain.account, nonce: 0n, initCode: "0x", callData: "0x", validUntil: 1 } as SafeOperation;
    await assert.rejects(serverSafeOpTransport(server, { sleep: async () => {} }).sponsor(op), (e: unknown) => e instanceof SafeSponsorRefusedError && e.code === "unavailable");
    assert.equal(server.bodies.length, 2, JSON.stringify(lost));
  }
  // The server's own "unavailable" (it answered: WoCo cannot pay) and any coded refusal are not asked again.
  for (const coded of [REFUSAL("unavailable", 503), REFUSAL("locked", 403), REFUSAL("SESSION_INVALID", 403)]) {
    const { server, chain } = setup();
    server.refuse = coded;
    const op = { safe: chain.account, nonce: 0n, initCode: "0x", callData: "0x", validUntil: 1 } as SafeOperation;
    await assert.rejects(serverSafeOpTransport(server, { sleep: async () => assert.fail("waited") }).sponsor(op), SafeSponsorRefusedError);
    assert.equal(server.bodies.length, 1, String(coded.code));
  }
});

test("send: with no clock given, the device clock in SECONDS decides the stop rule", async () => {
  const { server, prepare } = setup();
  const p = asOp(await prepare());
  // An op valid for minutes by the wall clock: one lost answer is sent again.
  const op = { ...p.op, validUntil: Math.floor(Date.now() / 1000) + 180 };
  server.send = async (b) => {
    server.sends.push(b);
    return server.sends.length === 1 ? REFUSAL("unavailable", 503) : { ok: true, data: { userOpHash: String(b.userOpHash) } };
  };
  await serverSafeOpTransport(server, { sleep: async () => {} }).send(op, p.signature);
  assert.equal(server.sends.length, 2);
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
  assert.equal(server.sends.length, 1, "a refusal a repeat cannot change is not repeated");
});

// ── The send rules (5b2) ────────────────────────────────────────────────────

/** A transport over `server` whose sleeps and clock are recorded; the device clock starts at the chain's. */
function sendRig(server: FakeServer, chain: FakeSafeChain) {
  const slept: number[] = [];
  let now = chain.sim.timestamp;
  const t = serverSafeOpTransport(server, {
    sleep: async (ms) => {
      slept.push(ms);
      now += ms / 1000;
    },
    pollMs: 0,
    nowSecs: () => now,
  });
  return { t, slept, setNow: (s: number) => (now = s) };
}
const REFUSAL = (code: string, status: number, error = `refused: ${code}`): ApiResponse<never> => ({ ok: false, error, code, status });

test("send: the SAME signed op is sent again on 'unavailable' while it is valid, until the server takes it", async () => {
  const { server, chain, prepare } = setup();
  const p = asOp(await prepare());
  server.sendQueue.push(REFUSAL("unavailable", 503), REFUSAL("unavailable", 503));
  const { t, slept } = sendRig(server, chain);
  await t.send(p.op, p.signature);
  assert.equal(server.sends.length, SAFE_SEND_ATTEMPTS);
  for (const b of server.sends) assert.deepEqual(b, { userOpHash: p.userOpHash, signature: p.signature }, "byte for byte the same op");
  assert.deepEqual(slept, [SAFE_SEND_RETRY_MS, 2 * SAFE_SEND_RETRY_MS], "spaced, growing");
  assert.equal(chain.sim.owners.length, 2, "it landed once");
});

test("send: a request that never reached the server and a proxy's 5xx page are sent again too", async () => {
  const answers: ApiResponse<never>[] = [{ ok: false, error: "Couldn't reach WoCo" }, { ok: false, error: "HTTP 502", status: 502 }];
  for (const a of answers) {
    const { server, chain, prepare } = setup();
    const p = asOp(await prepare());
    server.sendQueue.push(a);
    await sendRig(server, chain).t.send(p.op, p.signature);
    assert.equal(server.sends.length, 2, JSON.stringify(a));
  }
  // An api that throws is a request that never reached the server.
  const { server, chain, prepare } = setup();
  const p = asOp(await prepare());
  const real = server.send.bind(server);
  let n = 0;
  server.send = async (b) => {
    if (++n === 1) throw new TypeError("fetch failed");
    return real(b);
  };
  await sendRig(server, chain).t.send(p.op, p.signature);
  assert.equal(n, 2);
});

test("send: bounded - after SAFE_SEND_ATTEMPTS sends the last refusal is thrown", async () => {
  const { server, chain, prepare } = setup();
  const p = asOp(await prepare());
  server.sendQueue.push(...Array.from({ length: 6 }, () => REFUSAL("unavailable", 503)));
  await assert.rejects(sendRig(server, chain).t.send(p.op, p.signature), (e: unknown) => e instanceof SafeSponsorRefusedError && e.code === "unavailable");
  assert.equal(server.sends.length, SAFE_SEND_ATTEMPTS);
  assert.equal(SAFE_SEND_ATTEMPTS, 3, "the server forwards one op at most three times (finding 6)");
});

test("send: never sent again on a refusal a repeat cannot change", async () => {
  for (const [code, status] of [
    ["bad_request", 400],
    ["not_your_account", 403],
    ["unknown_op", 404],
    ["stale", 409],
    ["not_payable", 403],
    ["rate_limited", 429],
    ["busy", 429], // a sponsor answer; the send route never gives it
    ["SESSION_INVALID", 403],
  ] as const) {
    const { server, chain, prepare } = setup();
    const p = asOp(await prepare());
    server.sendQueue.push(REFUSAL(code, status));
    await assert.rejects(sendRig(server, chain).t.send(p.op, p.signature), (e: unknown) => e instanceof SafeSponsorRefusedError && e.code === code, code);
    assert.equal(server.sends.length, 1, code);
  }
});

test("send: no repeat once the op has under SAFE_SEND_STOP_SECS of life left after the wait (device clock)", async () => {
  const { server, chain, prepare } = setup();
  const p = asOp(await prepare());
  server.sendQueue.push(REFUSAL("unavailable", 503), REFUSAL("unavailable", 503));
  const rig = sendRig(server, chain);
  // After the first wait (2 s) the op would have exactly SAFE_SEND_STOP_SECS left: no repeat.
  rig.setNow(p.op.validUntil - SAFE_SEND_STOP_SECS - SAFE_SEND_RETRY_MS / 1000);
  await assert.rejects(rig.t.send(p.op, p.signature), (e: unknown) => e instanceof SafeSponsorRefusedError && e.code === "unavailable");
  assert.equal(server.sends.length, 1);
  // One second earlier, it is repeated.
  const s2 = setup();
  const p2 = asOp(await s2.prepare());
  s2.server.sendQueue.push(REFUSAL("unavailable", 503));
  const rig2 = sendRig(s2.server, s2.chain);
  rig2.setNow(p2.op.validUntil - SAFE_SEND_STOP_SECS - SAFE_SEND_RETRY_MS / 1000 - 1);
  await rig2.t.send(p2.op, p2.signature);
  assert.equal(s2.server.sends.length, 2);
});

test("send: an op that ARRIVED but whose answer was lost - repeats get 'unavailable', the receipt still finds it, the change is done", async () => {
  const { server, chain, prepare, env } = setup();
  const p = asOp(await prepare());
  server.sendQueue.push("arrive-then-fail", REFUSAL("unavailable", 503), REFUSAL("unavailable", 503));
  env.receiptTimeoutMs = 10_000;
  const r = await quiet(() => p.send());
  assert.equal(server.sends.length, SAFE_SEND_ATTEMPTS, "sent again within the server's forward cap");
  assert.ok(server.receiptCalls >= 1, "the receipt is asked for after the failed send");
  assert.equal(r.block, chain.receipts.get(p.userOpHash)!.block, "the landing block is the receipt's");
  assert.deepEqual([...r.state.owners].sort(), [S1, S2].sort());
});

// ── The sponsor's refusals, mapped (5b2) ────────────────────────────────────

test("every code of the shared union has an action; the table is frozen and exact", () => {
  assert.deepEqual(Object.keys(SPONSOR_REFUSAL_ACTION).sort(), [...SAFE_SPONSOR_REFUSALS].sort());
  assert.ok(Object.isFrozen(SPONSOR_REFUSAL_ACTION));
  assert.deepEqual(
    { ...SPONSOR_REFUSAL_ACTION },
    {
      stale: "retry",
      in_flight: "retry",
      busy: "retry",
      locked: "unlock",
      not_payable: "self_pay",
      unavailable: "self_pay",
      rate_limited: "wait",
      monthly_limit: "wait",
      bad_request: "refused",
      not_your_account: "refused",
      unknown_op: "refused",
    },
  );
  assert.equal(sponsorRefusalAction("SESSION_INVALID"), "refused", "a code outside the union");
  assert.equal(sponsorRefusalAction("toString"), "refused", "not read off the prototype");
  assert.equal(sponsorRefusalAction("bad_answer"), "refused");
});

/** setup() with recorded sleeps, hooks and a counting signer. */
function mapped(hooks?: SafeSponsorHooks) {
  const s = setup();
  const slept: number[] = [];
  s.env.sleep = async (ms) => {
    slept.push(ms);
    s.chain.advance(Math.ceil(ms / 1000));
  };
  if (hooks) s.env.sponsorHooks = hooks;
  const base = appOwnerSigner(K1, s.chain.account, PINS, () => s.chain.sim.timestamp);
  const signer = { address: base.address, signs: 0, signSafeOp: async (o: SafeOperation) => (signer.signs++, base.signSafeOp(o)) };
  const prepare = () => prepareSafeOp(s.env, s.chain.account, signer, { kind: "addOwner", key: S2 });
  return { ...s, slept, signer, prepare };
}

test("stale, in_flight and busy: the account is read again and the op planned again, then sponsored", async () => {
  for (const code of ["stale", "in_flight", "busy"]) {
    const m = mapped();
    m.server.refuseQueue.push(REFUSAL(code, 409));
    // Another device's op lands between the two tries: the second plan must be on the new read.
    const reads: number[] = [];
    const read = m.env.readState;
    m.env.readState = async (a) => {
      const s = await read(a);
      reads.push(Number(s.nonce));
      if (reads.length === 1) m.chain.sim.nonce += 1n;
      return s;
    };
    const p = asOp(await m.prepare());
    assert.equal(m.server.bodies.length, 2, code);
    assert.deepEqual(reads, [0, 1], `${code}: read again`);
    assert.equal(m.server.bodies[1]!.nonce, "1", `${code}: planned on the new read`);
    assert.equal(p.op.nonce, 1n);
    assert.deepEqual(m.slept, [SAFE_SPONSOR_RETRY_MS], code);
    assert.equal(m.signer.signs, 1, `${code}: signed once, after the sponsor said yes`);
  }
});

test("stale, in_flight and busy: bounded at SAFE_SPONSOR_ATTEMPTS, then the person is told - nothing signed", async () => {
  const want: Record<string, (e: unknown) => boolean> = {
    stale: (e) => e instanceof SafeAccountChangedError && e.message === ACCOUNT_CHANGED_MESSAGE,
    in_flight: (e) => e instanceof SafeOpRefusedError && e.message === SPONSOR_IN_FLIGHT_MESSAGE && e.detail === "in_flight",
    busy: (e) => e instanceof SafeOpRefusedError && e.message === SPONSOR_BUSY_MESSAGE && e.detail === "busy",
  };
  for (const code of Object.keys(want)) {
    const m = mapped();
    m.server.refuse = REFUSAL(code, 409);
    await assert.rejects(m.prepare(), want[code]!, code);
    assert.equal(m.server.bodies.length, SAFE_SPONSOR_ATTEMPTS, code);
    assert.deepEqual(m.slept, [SAFE_SPONSOR_RETRY_MS, 2 * SAFE_SPONSOR_RETRY_MS], code);
    assert.equal(m.signer.signs, 0, code);
  }
  assert.equal(SAFE_SPONSOR_ATTEMPTS, 3, "the server signs one op at most three times (sponsorCallsPerOp)");
});

test("locked: the unlock sheet; unlocked = planned again once, still locked or closed = refused, nothing signed", async () => {
  const none = mapped();
  none.server.refuse = REFUSAL("locked", 403);
  await assert.rejects(none.prepare(), (e: unknown) => e instanceof SafeOpLockedError && e instanceof SafeOpRefusedError && e.message === SPONSOR_LOCKED_MESSAGE);
  assert.equal(none.server.bodies.length, 1);

  let asked = 0;
  const yes = mapped({ unlock: async () => (asked++, true) });
  yes.server.refuseQueue.push(REFUSAL("locked", 403));
  asOp(await yes.prepare());
  assert.equal(asked, 1);
  assert.equal(yes.server.bodies.length, 2);
  assert.deepEqual(yes.slept, [], "no wait: the person just unlocked");

  asked = 0;
  // Fails fast if the sheet is ever shown again (a loop would otherwise hang the suite).
  const still = mapped({
    unlock: async () => {
      if (++asked > 1) throw new Error("the unlock sheet was shown twice for one change");
      return true;
    },
  });
  still.server.refuse = REFUSAL("locked", 403);
  await assert.rejects(still.prepare(), SafeOpLockedError);
  assert.equal(asked, 1, "the sheet is shown once per change");
  assert.equal(still.server.bodies.length, 2);
  assert.equal(still.signer.signs, 0);

  asked = 0;
  const closed = mapped({ unlock: async () => (asked++, false) });
  closed.server.refuse = REFUSAL("locked", 403);
  await assert.rejects(closed.prepare(), SafeOpLockedError);
  assert.equal(asked, 1);
  assert.equal(closed.server.bodies.length, 1);
});

test("not_payable and unavailable: no offer = the person is told why; nothing signed", async () => {
  for (const [code, message] of [
    ["not_payable", SPONSOR_NOT_PAYABLE_MESSAGE],
    ["unavailable", SPONSOR_UNAVAILABLE_MESSAGE],
  ] as const) {
    const m = mapped();
    m.server.refuse = REFUSAL(code, 503);
    await assert.rejects(m.prepare(), (e: unknown) => e instanceof SafeSponsorUnavailableError && e.why === code && e.message === message && e instanceof SafeOpRefusedError, code);
    assert.equal(m.server.bodies.length, 1, `${code}: not asked again`);
    assert.equal(m.signer.signs, 0);
    const declined = mapped({ offerSelfPay: async () => null });
    declined.server.refuse = REFUSAL(code, 503);
    await assert.rejects(declined.prepare(), SafeSponsorUnavailableError);
  }
  assert.notEqual(SPONSOR_NOT_PAYABLE_MESSAGE, SPONSOR_UNAVAILABLE_MESSAGE);
});

test("not_payable and unavailable: the offer's yes plans the op again on the account's own ETH, with the ask", async () => {
  for (const code of ["not_payable", "unavailable"] as const) {
    const whys: string[] = [];
    const m = mapped();
    m.chain.balanceWei = 10n ** 16n;
    const world = new SelfPayWorld(m.chain);
    const selfEnv = world.env();
    m.env.sponsorHooks = { offerSelfPay: async (why) => (whys.push(why), selfEnv) };
    m.server.refuse = REFUSAL(code, 503);
    const p = asOp(await m.prepare());
    assert.deepEqual(whys, [code]);
    assert.equal(p.payer, "account");
    assert.equal(p.env, selfEnv);
    assert.equal(p.op.paymasterAndData, "0x");
    assert.equal(selfEnv.asks.length, 1, "the person was asked what it costs");
    assert.equal(m.server.bodies.length, 1, "WoCo was asked once");
    const r = await p.send();
    assert.ok(r.state.owners.includes(S2));
  }
  // An offer that answers with an env WoCo pays for is a wiring error, not a second sponsor round.
  const m = mapped();
  m.env.sponsorHooks = { offerSelfPay: async () => m.env };
  m.server.refuse = REFUSAL("unavailable", 503);
  await assert.rejects(m.prepare(), /self-pay/);
});

test("rate_limited: told to wait; no retry, no hook", async () => {
  let hooked = 0;
  const m = mapped({ unlock: async () => (hooked++, true), offerSelfPay: async () => (hooked++, null) });
  m.server.refuse = REFUSAL("rate_limited", 429);
  await assert.rejects(m.prepare(), (e: unknown) => e instanceof SafeOpRefusedError && e.message === SPONSOR_RATE_LIMITED_MESSAGE && e.detail === "rate_limited");
  assert.equal(m.server.bodies.length, 1);
  assert.equal(hooked, 0);
  assert.deepEqual(m.slept, []);
});

test("monthly_limit: told in the server's own words, which name the day; no retry, no hook", async () => {
  const words = "WoCo pays for 10 additions to your account's ways in every 30 days, and you have used them. You can add again from 3 February 2027. Nothing was changed.";
  let hooked = 0;
  const m = mapped({ unlock: async () => (hooked++, true), offerSelfPay: async () => (hooked++, null) });
  m.server.refuse = REFUSAL("monthly_limit", 429, words);
  await assert.rejects(m.prepare(), (e: unknown) => e instanceof SafeOpRefusedError && e.message === words && e.detail === "monthly_limit");
  assert.equal(m.server.bodies.length, 1);
  assert.equal(hooked, 0);
});

test("refused: the union's own refusals say 'couldn't prepare'; an auth refusal keeps the server's words", async () => {
  for (const code of ["bad_request", "not_your_account", "unknown_op", "bad_answer", "refused"]) {
    const m = mapped();
    m.server.refuse = REFUSAL(code, 400);
    await assert.rejects(m.prepare(), (e: unknown) => refusedAs(e, code) && (e as Error).message === SPONSOR_REFUSED_MESSAGE, code);
    assert.equal(m.server.bodies.length, 1, code);
  }
  const m = mapped();
  m.server.refuse = { ok: false, error: "Your session has expired. Please sign in again to continue.", code: "SESSION_INVALID", status: 403 };
  await assert.rejects(m.prepare(), (e: unknown) => refusedAs(e, "SESSION_INVALID") && (e as Error).message === "Your session has expired. Please sign in again to continue.");
});

test("the prepared op says who pays and which env it was planned on", async () => {
  const { env, prepare } = setup();
  const p = asOp(await prepare());
  assert.equal(p.payer, "sponsor");
  assert.equal(p.env, env);
});

test("no session could be made (the prompt dismissed): refused with the auth words - never 'WoCo is down', never an offer to pay (Fable 12-05)", async () => {
  const m = mapped({
    offerSelfPay: async () => assert.fail("offered to pay for a missing session"),
    unlock: async () => assert.fail("unlock sheet for a missing session"),
  });
  const api = safeOpApi({
    authPost: async () => {
      throw new NotAuthenticatedError();
    },
    post: async () => assert.fail("nothing is sent"),
    get: async () => assert.fail("nothing is read"),
  });
  m.env.transport = serverSafeOpTransport(api, { sleep: async () => {}, pollMs: 0 });
  await assert.rejects(
    m.prepare(),
    (e: unknown) => refusedAs(e, AuthErrorCode.SESSION_INVALID) && (e as Error).message === "Your session has expired. Please sign in again to continue.",
  );
  assert.equal(m.signer.signs, 0);
  assert.deepEqual(m.slept, []);
});

test("estimate is zeros: every number is the server's", async () => {
  const { server } = setup();
  const z = await serverSafeOpTransport(server).estimate({} as SafeOperation);
  assert.deepEqual(z, { verificationGasLimit: 0n, callGasLimit: 0n, preVerificationGas: 0n, maxFeePerGas: 0n, maxPriorityFeePerGas: 0n });
});
