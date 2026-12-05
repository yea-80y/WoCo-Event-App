/**
 * Phase 4c self-pay transport, piece by piece: the fee rule, a bundler's estimate, the receipt log
 * matcher, the one bounded JSON-RPC call, the funds read and the bundler list. The whole pipeline
 * over a fake chain + bundlers: safe-selfpay-flow.test.ts. Design: woco-ops
 * phase4c-safe-selfpay-fable-20261203.md.
 */
import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { SELF_PAY_CEILINGS } from "@woco/shared/safe/selfpay";
import { safeInitCode } from "@woco/shared/safe/account";
import { ENTRY_POINT_V07_ADDRESS } from "@woco/shared/safe/stack";
import type { SafeOperation } from "@woco/shared/safe/safe-op";
import { SafeOpRefusedError } from "../src/lib/auth/safe-account.js";
import {
  addCustomBundler,
  BUNDLER_LIST_FULL_MESSAGE,
  BundlerUrlRefused,
  bundlerHost,
  checkBundlerUrl,
  clearCustomSafeBundlers,
  DEFAULT_SAFE_BUNDLERS,
  loadSafeBundlers,
  SAFE_BUNDLER_URL_MAX,
  saveSafeBundlers,
} from "../src/lib/auth/safe-bundlers.js";
import {
  matchUserOpLog,
  readEstimate,
  selfPayFees,
  selfPayFundsReader,
  selfPayRpc,
  SelfPayRpcError,
  selfPayRpcOp,
  SELF_PAY_PLANS_KEPT,
  USER_OPERATION_EVENT_TOPIC,
} from "../src/lib/auth/safe-selfpay-transport.js";
import { FakeSafeChain } from "./fake-safe-chain.js";
import { RPC_URL, SelfPayWorld, UNEXPECTED } from "./fake-selfpay-world.js";

afterEach(() => assert.deepEqual(UNEXPECTED.splice(0), [], "the fake was asked something no real RPC or bundler call looks like"));

// ── Fees ────────────────────────────────────────────────────────────────────

test("fees: the client's own read sets them; 3 x tip never passes the max fee", () => {
  const base = 5_000_000n;
  // RPC tip 1e6: own 1e6, ceiling min(2e6, base), tip own x 3/2.
  assert.deepEqual(selfPayFees(base, 1_000_000n, []), { maxFeePerGas: 11_500_000n, maxPriorityFeePerGas: 1_500_000n, usable: [] });
  // No tip from the RPC (or 0): base / 4.
  for (const t of [null, 0n]) assert.deepEqual(selfPayFees(base, t, []), { maxFeePerGas: 11_875_000n, maxPriorityFeePerGas: 1_875_000n, usable: [] });
  // An RPC tip at or above the base fee is the base fee: tip = base, max = 3 x base, so 3 x tip == max.
  for (const t of [base, base + 1n, 10n ** 18n]) {
    const f = selfPayFees(base, t, []);
    assert.equal(f.maxPriorityFeePerGas, base);
    assert.equal(f.maxFeePerGas, 3n * base);
  }
  // Just under the base fee: ceiling = base, so own x 3/2 is cut to it.
  assert.equal(selfPayFees(base, base - 1n, []).maxPriorityFeePerGas, base);
  for (const b of [0n, -1n]) assert.throws(() => selfPayFees(b, 1n, []), SafeOpRefusedError);
  for (const [b, t] of [[1n, 1n], [7n, 3n], [5_000_000n, 2_400_000n], [10n ** 12n, 1n]] as const) {
    const f = selfPayFees(b, t, [{ maxFeePerGas: 10n ** 30n, maxPriorityFeePerGas: b }]);
    assert.ok(3n * f.maxPriorityFeePerGas <= f.maxFeePerGas, `base ${b}`);
    assert.ok(f.maxPriorityFeePerGas > 0n);
  }
});

test("fees: a quote may raise the tip up to the ceiling, never past it, and never sets the max fee", () => {
  const base = 5_000_000n; // own tip 1e6, ceiling 2e6, default tip 1.5e6
  const at = (tip: bigint, max = 1n) => selfPayFees(base, 1_000_000n, [{ maxFeePerGas: max, maxPriorityFeePerGas: tip }]);
  assert.equal(at(1_800_000n).maxPriorityFeePerGas, 1_800_000n);
  assert.equal(at(2_000_000n).maxPriorityFeePerGas, 2_000_000n, "exactly the ceiling");
  assert.deepEqual(at(2_000_000n).usable, [true]);
  assert.equal(at(2_000_001n).maxPriorityFeePerGas, 1_500_000n, "over the ceiling: ignored");
  assert.deepEqual(at(2_000_001n).usable, [false], "and its bundler is out for this op");
  assert.equal(at(1_000_000n).maxPriorityFeePerGas, 1_500_000n, "a lower quote never lowers it");
  // The max fee is ours: a quote at it is usable, one wei over is not.
  assert.deepEqual(at(1_000_000n, 11_500_000n).usable, [true]);
  assert.deepEqual(at(1_000_000n, 11_500_001n).usable, [false]);
  assert.equal(at(1_000_000n, 10n ** 20n).maxFeePerGas, 11_500_000n);
  // The highest tip within the ceiling wins; a missing quote rules nothing out.
  const f = selfPayFees(base, 1_000_000n, [null, { maxFeePerGas: 1n, maxPriorityFeePerGas: 1_700_000n }, { maxFeePerGas: 1n, maxPriorityFeePerGas: 1_900_000n }]);
  assert.equal(f.maxPriorityFeePerGas, 1_900_000n);
  assert.deepEqual(f.usable, [true, true, true]);
});

// ── A bundler's estimate ────────────────────────────────────────────────────

test("estimate: within the ceilings, by first op or not; paymaster gas or a broken ceiling is 'over'; junk is null", () => {
  const C = SELF_PAY_CEILINGS;
  const e = (vgl: bigint, cgl = 1n, pvg = 1n, extra: Record<string, unknown> = {}) => ({ verificationGasLimit: `0x${vgl.toString(16)}`, callGasLimit: `0x${cgl.toString(16)}`, preVerificationGas: `0x${pvg.toString(16)}`, ...extra });
  assert.deepEqual(readEstimate(e(C.verificationGasFirstOp, C.callGas, C.preVerificationGas), "s", true), { vgl: C.verificationGasFirstOp, cgl: C.callGas, pvg: C.preVerificationGas });
  assert.equal(readEstimate(e(C.verificationGasFirstOp + 1n), "s", true), "over");
  assert.equal(readEstimate(e(C.verificationGasDeployed), "s", false) !== "over", true);
  assert.equal(readEstimate(e(C.verificationGasDeployed + 1n), "s", false), "over", "a deployed op gets the lower ceiling");
  assert.equal(readEstimate(e(1n, C.callGas + 1n), "s", false), "over");
  assert.equal(readEstimate(e(1n, 1n, C.preVerificationGas + 1n), "s", false), "over");
  for (const pm of ["paymasterVerificationGasLimit", "paymasterPostOpGasLimit"]) {
    assert.equal(readEstimate(e(1n, 1n, 1n, { [pm]: "0x1" }), "s", false), "over", pm);
    assert.notEqual(readEstimate(e(1n, 1n, 1n, { [pm]: "0x0" }), "s", false), null, `${pm} 0 is fine`);
    assert.notEqual(readEstimate(e(1n, 1n, 1n, { [pm]: null }), "s", false), null);
    assert.equal(readEstimate(e(1n, 1n, 1n, { [pm]: "1" }), "s", false), null, `${pm} not a quantity`);
  }
  for (const zero of [e(0n), e(1n, 0n), e(1n, 1n, 0n)]) assert.equal(readEstimate(zero, "s", false), null);
  for (const junk of [null, "0x1", [], {}, { verificationGasLimit: 1, callGasLimit: "0x1", preVerificationGas: "0x1" }, { ...e(1n), callGasLimit: "0x01" }, { ...e(1n), callGasLimit: "-0x1" }]) {
    assert.equal(readEstimate(junk, "s", false), null, JSON.stringify(junk));
  }
});

// ── The op as sent ──────────────────────────────────────────────────────────

const OWNER = "0x1111111111111111111111111111111111111111";
function sampleOp(over: Partial<SafeOperation> = {}): SafeOperation {
  return {
    safe: "0x2222222222222222222222222222222222222222",
    nonce: 3n,
    initCode: "0x",
    callData: "0xabcdef",
    verificationGasLimit: 100n,
    callGasLimit: 200n,
    preVerificationGas: 300n,
    maxFeePerGas: 11n,
    maxPriorityFeePerGas: 1n,
    paymasterAndData: "0x",
    validAfter: 0,
    validUntil: 1_800_000_180,
    ...over,
  };
}

test("the op as a bundler gets it: never a paymaster field; a first op splits its initCode", () => {
  const plain = selfPayRpcOp(sampleOp(), "0xsig");
  assert.deepEqual(Object.keys(plain).sort(), ["callData", "callGasLimit", "maxFeePerGas", "maxPriorityFeePerGas", "nonce", "preVerificationGas", "sender", "signature", "verificationGasLimit"]);
  assert.equal(plain.nonce, "0x3");
  const init = safeInitCode(OWNER);
  const first = selfPayRpcOp(sampleOp({ initCode: init }), "0xsig");
  assert.equal(first.factory, init.slice(0, 42));
  assert.equal(`${first.factory}${first.factoryData!.slice(2)}`, init);
  assert.ok(!Object.keys(first).some((k) => k.startsWith("paymaster")));
});

// ── The receipt log ─────────────────────────────────────────────────────────

test("receipt log: from the EntryPoint, for this hash, sender and nonce, no paymaster, a 0/1 success, not removed, in range", () => {
  const hash = `0x${"ab".repeat(32)}`;
  const sender = "0x2222222222222222222222222222222222222222";
  const w = (n: bigint | number) => BigInt(n).toString(16).padStart(64, "0");
  const good = {
    address: ENTRY_POINT_V07_ADDRESS,
    topics: [USER_OPERATION_EVENT_TOPIC, hash, `0x${w(BigInt(sender))}`, `0x${w(0)}`],
    data: `0x${w(3)}${w(1)}${w(12345)}${w(999)}`,
    blockNumber: "0x64",
    removed: false,
  };
  const want = { userOpHash: hash, sender, nonce: 3n, fromBlock: 100, toBlock: 100 };
  assert.deepEqual(matchUserOpLog(good, want), { success: true, block: 100, actualGasCost: 12345n });
  assert.deepEqual(matchUserOpLog({ ...good, data: `0x${w(3)}${w(0)}${w(7)}${w(999)}` }, want), { success: false, block: 100, actualGasCost: 7n });
  const upper = { ...good, address: good.address.toUpperCase().replace("0X", "0x"), topics: good.topics.map((t) => t.toUpperCase().replace("0X", "0x")) };
  assert.ok(matchUserOpLog(upper, want), "case does not matter");
  const bad: [string, unknown][] = [
    ["another contract", { ...good, address: "0x0000000071727de22e5e9d8baf0edac6f37da033".replace("33", "34") }],
    ["another event", { ...good, topics: [`0x${"00".repeat(32)}`, ...good.topics.slice(1)] }],
    ["another hash", { ...good, topics: [good.topics[0], `0x${"cd".repeat(32)}`, ...good.topics.slice(2)] }],
    ["another sender", { ...good, topics: [...good.topics.slice(0, 2), `0x${w(1)}`, good.topics[3]] }],
    ["a paymaster", { ...good, topics: [...good.topics.slice(0, 3), `0x${w(BigInt(sender))}`] }],
    ["three topics", { ...good, topics: good.topics.slice(0, 3) }],
    ["another nonce", { ...good, data: `0x${w(4)}${w(1)}${w(1)}${w(1)}` }],
    ["success 2", { ...good, data: `0x${w(3)}${w(2)}${w(1)}${w(1)}` }],
    ["short data", { ...good, data: `0x${w(3)}${w(1)}${w(1)}` }],
    ["removed", { ...good, removed: true }],
    ["below the range", { ...good, blockNumber: "0x63" }],
    ["above the range", { ...good, blockNumber: "0x65" }],
    ["a padded block", { ...good, blockNumber: "0x064" }],
    ["no block", { ...good, blockNumber: undefined }],
    ["not a log", "0x"],
  ];
  for (const [why, l] of bad) assert.equal(matchUserOpLog(l, want), null, why);
});

// ── One bounded call ────────────────────────────────────────────────────────

const SECRET_URL = "https://svc.example/rpc/KEY123SECRET";
function respond(body: string | ((id: number) => string), init: ResponseInit = { status: 200 }) {
  const seen: RequestInit[] = [];
  const doFetch: typeof fetch = async (_u, i) => {
    seen.push(i!);
    const id = JSON.parse(String(i!.body)).id as number;
    return new Response(typeof body === "string" ? body : body(id), init);
  };
  return { doFetch, seen };
}
const opts = (doFetch: typeof fetch) => ({ doFetch, timeoutMs: 1_000, maxBytes: 1_000 });

test("rpc: one bare POST - no credentials, referrer, redirect or cache - and the answer's id must be ours", async () => {
  const r = respond((id) => JSON.stringify({ jsonrpc: "2.0", id, result: "0x1" }));
  assert.equal(await selfPayRpc("service 1", SECRET_URL, "eth_chainId", [], opts(r.doFetch)), "0x1");
  const i = r.seen[0]!;
  assert.deepEqual(i.headers, { "content-type": "application/json" });
  assert.equal(i.redirect, "error");
  assert.equal(i.credentials, "omit");
  assert.equal(i.referrerPolicy, "no-referrer");
  assert.equal(i.cache, "no-store");
  assert.equal(i.method, "POST");
  assert.ok(i.signal);
  const wrongId = respond((id) => JSON.stringify({ jsonrpc: "2.0", id: id + 1, result: "0x1" }));
  await assert.rejects(selfPayRpc("service 1", SECRET_URL, "m", [], opts(wrongId.doFetch)), { kind: "bad-answer" });
  const noResult = respond((id) => JSON.stringify({ jsonrpc: "2.0", id }));
  await assert.rejects(selfPayRpc("service 1", SECRET_URL, "m", [], opts(noResult.doFetch)), { kind: "bad-answer" });
  const arr = respond(() => "[]");
  await assert.rejects(selfPayRpc("service 1", SECRET_URL, "m", [], opts(arr.doFetch)), { kind: "bad-answer" });
});

test("rpc: every failure names who and what, never the URL or the service's own text", async () => {
  const cases: [string, typeof fetch, string][] = [
    ["network", async () => { throw new TypeError(`fetch failed: ${SECRET_URL}`); }, "network"],
    ["timeout", async () => { throw Object.assign(new Error(`timed out ${SECRET_URL}`), { name: "TimeoutError" }); }, "timeout"],
    ["429", respond("slow down", { status: 429 }).doFetch, "rate-limited"],
    ["500", respond(`oops at ${SECRET_URL}`, { status: 500 }).doFetch, "http"],
    ["not json", respond(`<html>${SECRET_URL}</html>`).doFetch, "not-json"],
    ["oversize by header", respond("{}", { status: 200, headers: { "content-length": String(1_001) } }).doFetch, "oversize"],
    ["oversize by stream", respond("x".repeat(1_001)).doFetch, "oversize"],
    ["rpc error", respond((id) => JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32500, message: `AA21 at ${SECRET_URL}\u0007 send to 0xbad` } })).doFetch, "rpc"],
  ];
  const logged: unknown[] = [];
  const w = console.warn;
  console.warn = (...a: unknown[]) => void logged.push(...a);
  try {
    for (const [why, doFetch, kind] of cases) {
      const err = await selfPayRpc("service 2", SECRET_URL, "eth_sendUserOperation", [], opts(doFetch)).then(
        () => assert.fail(why),
        (e: unknown) => e,
      );
      assert.ok(err instanceof SelfPayRpcError, why);
      assert.equal(err.kind, kind, why);
      assert.ok(err.message.startsWith("service 2 eth_sendUserOperation"), why);
      assert.ok(!err.message.includes("SECRET") && !err.message.includes("svc.example") && !err.message.includes("0xbad"), why);
    }
  } finally {
    console.warn = w;
  }
  const text = logged.map(String).join(" ");
  assert.ok(text.includes("AA21"), "the EntryPoint's code reaches the console");
  assert.ok(text.includes("-32500"), "and the JSON-RPC code");
  assert.ok(!text.includes("SECRET") && !text.includes("\u0007"), "cut clean of the URL and control characters");
  assert.ok(!text.includes("0xbad") && !text.includes("send to"), "nothing else of the service's own text (4c note e)");
});

test("rpc: a service that echoes only its key (not the URL) still puts nothing of it on the console (4c note e)", async () => {
  const logged: unknown[] = [];
  const w = console.warn;
  console.warn = (...a: unknown[]) => void logged.push(...a);
  try {
    for (const [code, message] of [
      [-32001, "invalid apikey KEYPART-123 for project"],
      [undefined, "AA2 not a code: KEYPART-123"],
      ["-1", "AA25 invalid account nonce KEYPART-123 (AA251 no)"],
    ] as const) {
      const doFetch = respond((id) => JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } })).doFetch;
      await selfPayRpc("service 1", "https://svc.example/rpc/KEYPART-123", "eth_sendUserOperation", [], opts(doFetch)).catch(() => {});
    }
  } finally {
    console.warn = w;
  }
  const text = logged.map(String).join(" | ");
  assert.ok(!text.includes("KEYPART"), text);
  assert.ok(!text.includes("invalid apikey") && !text.includes("not a code"), text);
  assert.match(text, /service 1 eth_sendUserOperation refused: -32001/);
  assert.match(text, /AA25/);
  assert.doesNotMatch(text, /AA251/);
});

test("plans are kept per op: a second op estimated while the first waits at the ask leaves the first its services (4c note c)", async () => {
  const c = new FakeSafeChain(`0x${"11".repeat(20)}`, { deployed: true, owners: [`0x${"11".repeat(20)}`] });
  c.balanceWei = 10n ** 16n;
  const world = new SelfPayWorld(c);
  const t = world.transport();
  const op = (callData: string): SafeOperation => ({
    safe: c.account,
    nonce: 0n,
    initCode: "0x",
    callData,
    verificationGasLimit: 0n,
    callGasLimit: 0n,
    preVerificationGas: 0n,
    maxFeePerGas: 0n,
    maxPriorityFeePerGas: 0n,
    paymasterAndData: "0x",
    validAfter: 0,
    validUntil: c.sim.timestamp + 180,
  });
  const first = op("0x01");
  const second = op("0x02");
  const g1 = await t.estimate(first);
  await t.estimate(second);
  const sendFirst = t.send({ ...first, ...g1 }, "0x" + "00".repeat(77));
  // The world's bundlers refuse nothing: the first op is handed to its first service, not dropped unsent.
  await sendFirst.catch(() => {});
  const sends = [...world.bundlers.values()].flatMap((b) => b.calls.filter((x) => x.method === "eth_sendUserOperation"));
  assert.ok(sends.length >= 1, "the first op still had its send order");
});

test("plans: a few at most - past SELF_PAY_PLANS_KEPT the OLDEST goes, and its op then has no service to go to", async () => {
  const c = new FakeSafeChain(`0x${"11".repeat(20)}`, { deployed: true, owners: [`0x${"11".repeat(20)}`] });
  c.balanceWei = 10n ** 16n;
  const world = new SelfPayWorld(c);
  const t = world.transport();
  const op = (i: number): SafeOperation => ({
    safe: c.account,
    nonce: 0n,
    initCode: "0x",
    callData: `0x${i.toString(16).padStart(2, "0")}`,
    verificationGasLimit: 0n,
    callGasLimit: 0n,
    preVerificationGas: 0n,
    maxFeePerGas: 0n,
    maxPriorityFeePerGas: 0n,
    paymasterAndData: "0x",
    validAfter: 0,
    validUntil: c.sim.timestamp + 180,
  });
  const ops = Array.from({ length: SELF_PAY_PLANS_KEPT + 1 }, (_, i) => op(i + 1));
  const gas = [];
  for (const o of ops) gas.push(await t.estimate(o));
  const sendCount = () => [...world.bundlers.values()].flatMap((b) => b.calls.filter((x) => x.method === "eth_sendUserOperation")).length;
  await assert.rejects(t.send({ ...ops[0]!, ...gas[0]! }, `0x${"00".repeat(77)}`), /no service took the op/);
  assert.equal(sendCount(), 0, "the oldest plan was dropped");
  await t.send({ ...ops.at(-1)!, ...gas.at(-1)! }, `0x${"00".repeat(77)}`).catch(() => {});
  assert.ok(sendCount() >= 1, "the newest was kept");
});

// ── The funds read ──────────────────────────────────────────────────────────

test("funds: balance, EntryPoint deposit and block from one multicall at latest", async () => {
  const c = new FakeSafeChain("0x1111111111111111111111111111111111111111");
  const world = new SelfPayWorld(c);
  c.balanceWei = 123n;
  c.depositWei = 45n;
  const read = selfPayFundsReader(RPC_URL, { doFetch: world.fetch });
  assert.deepEqual(await read(c.account), { block: c.sim.block, balanceWei: 123n, depositWei: 45n });
  assert.deepEqual(world.fetched, [RPC_URL], "one call, to the client's own RPC");
  await assert.rejects(read("0x12"), /not an address/);
  const short = selfPayFundsReader(RPC_URL, { doFetch: respond((id) => JSON.stringify({ jsonrpc: "2.0", id, result: "0x" })).doFetch });
  await assert.rejects(short(c.account));
  const noBlock = selfPayFundsReader(RPC_URL, {
    doFetch: respond((id) => {
      const w = (n: number) => n.toString(16).padStart(64, "0");
      const tup = (v: number) => w(1) + w(0x40) + w(32) + w(v);
      return JSON.stringify({ jsonrpc: "2.0", id, result: `0x${w(0x20)}${w(3)}${w(96)}${w(224)}${w(352)}${tup(0)}${tup(1)}${tup(1)}` });
    }).doFetch,
  });
  await assert.rejects(noBlock(c.account), SelfPayRpcError, "block 0 is not an answer");
  const failedCall = selfPayFundsReader(RPC_URL, {
    doFetch: respond((id) => {
      const w = (n: number) => n.toString(16).padStart(64, "0");
      const tup = (v: number) => w(1) + w(0x40) + w(32) + w(v);
      const failed = w(0) + w(0x40) + w(0);
      return JSON.stringify({ jsonrpc: "2.0", id, result: `0x${w(0x20)}${w(3)}${w(96)}${w(224)}${w(320)}${tup(5)}${failed}${tup(1)}` });
    }).doFetch,
  });
  await assert.rejects(failedCall(c.account), SelfPayRpcError, "a failed balance call is not a zero balance");
});

// ── The bundler list ────────────────────────────────────────────────────────

function memoryStore(): Storage & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (k) => map.get(k) ?? null,
    key: (i) => [...map.keys()][i] ?? null,
    removeItem: (k) => void map.delete(k),
    setItem: (k, v) => void map.set(k, String(v)),
  };
}

test("bundler URL: https only, no userinfo or fragment, short, no control characters; shown by host", () => {
  assert.equal(checkBundlerUrl("  https://api.example/v1/KEY?x=1  "), "https://api.example/v1/KEY?x=1");
  for (const bad of [
    "http://api.example/rpc",
    "wss://api.example/rpc",
    "https://user:pw@api.example/rpc",
    "https://user@api.example/rpc",
    "https://api.example/rpc#frag",
    "https://api.example/rpc#",
    "https://api.example/r pc",
    "https://api.example/\u0000",
    "javascript:alert(1)",
    "api.example/rpc",
    "",
    `https://a.example/${"x".repeat(SAFE_BUNDLER_URL_MAX)}`,
    `https://a.example/${"./".repeat(200)}x`, // over the cap as typed, though it normalises short
    42,
    null,
  ]) {
    assert.throws(() => checkBundlerUrl(bad), BundlerUrlRefused, String(bad));
  }
  const longest = `https://a.example/${"x".repeat(SAFE_BUNDLER_URL_MAX - 18)}`;
  assert.equal(longest.length, SAFE_BUNDLER_URL_MAX);
  assert.equal(checkBundlerUrl(longest), longest);
  assert.equal(bundlerHost("https://api.example:8443/v1/KEY"), "api.example:8443");
  assert.equal(bundlerHost("not a url"), "?");
});

test("bundler list: defaults first; five at most; a stored list is checked again; sign-out drops the person's own", () => {
  const store = memoryStore();
  assert.deepEqual(loadSafeBundlers(store), DEFAULT_SAFE_BUNDLERS.map((b) => ({ ...b })));
  let list = loadSafeBundlers(store);
  list = addCustomBundler(list, "https://mine.example/rpc/KEY");
  assert.deepEqual(list.at(-1), { url: "https://mine.example/rpc/KEY", custom: true });
  assert.equal(addCustomBundler(list, "https://mine.example/rpc/KEY").length, list.length, "no duplicate");
  assert.equal(addCustomBundler([], DEFAULT_SAFE_BUNDLERS[0]!.url)[0]!.custom, false, "a default typed in is still a default");
  list = addCustomBundler(addCustomBundler(list, "https://b.example/"), "https://c.example/");
  assert.equal(list.length, 5);
  assert.throws(() => addCustomBundler(list, "https://d.example/"), { message: BUNDLER_LIST_FULL_MESSAGE });
  saveSafeBundlers(list, store);
  assert.deepEqual(loadSafeBundlers(store), list);

  // A foreign write: bad entries dropped, a "custom: false" claim ignored, the rest capped at five.
  store.setItem("woco:safe:8453:bundlers", JSON.stringify([{ url: "http://evil.example" }, { url: "https://x.example/", custom: false }, 7, { url: "https://x.example/" }, ...["a", "b", "c", "d", "e"].map((h) => ({ url: `https://${h}.example/` }))]));
  const loaded = loadSafeBundlers(store);
  assert.equal(loaded.length, 5);
  assert.deepEqual(loaded[0], { url: "https://x.example/", custom: true });
  store.setItem("woco:safe:8453:bundlers", "{not json");
  assert.deepEqual(loadSafeBundlers(store), DEFAULT_SAFE_BUNDLERS.map((b) => ({ ...b })));

  saveSafeBundlers([DEFAULT_SAFE_BUNDLERS[1]!, { url: "https://mine.example/KEY", custom: true }, DEFAULT_SAFE_BUNDLERS[0]!], store);
  clearCustomSafeBundlers(store);
  assert.deepEqual(loadSafeBundlers(store), [DEFAULT_SAFE_BUNDLERS[1], DEFAULT_SAFE_BUNDLERS[0]], "defaults kept in the person's order");
  assert.ok(![...store.map.values()].join("").includes("KEY"));
  saveSafeBundlers([{ url: "https://mine.example/KEY", custom: true }], store);
  clearCustomSafeBundlers(store);
  assert.equal(store.map.size, 0, "nothing of theirs left");
  assert.deepEqual(loadSafeBundlers(store), DEFAULT_SAFE_BUNDLERS.map((b) => ({ ...b })));
  assert.doesNotThrow(() => clearCustomSafeBundlers(null));
});
