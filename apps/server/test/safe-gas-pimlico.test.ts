/**
 * The Pimlico client and its JSON-RPC call (Phase 4 rule 29): the key is the whole authority, so no
 * error, refusal or log line may carry it; the endpoint is built from Base's chain id and checked;
 * only four methods; a body cap and a timeout; an explicit user agent (Cloudflare refuses library
 * defaults with 403 "error code: 1010").
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { inspect } from "node:util";
import { BundlerError } from "../src/lib/safe-gas/bundler.js";
import { jsonRpc, JsonRpcError } from "../src/lib/safe-gas/json-rpc.js";
import { PimlicoBundler } from "../src/lib/safe-gas/pimlico.js";
import { assertSafeSponsorConfig, createSafeSponsorPolicy, gateUnlocks } from "../src/routes/safe-op.js";

const KEY = "pim_TestKey0123456789abcd";
const POLICY = "sp_woco_base_test";

interface Seen {
  url: string;
  method: string;
  params: unknown[];
  ua: string | null;
  redirect: RequestRedirect | undefined;
}

function fakeFetch(answer: (method: string, params: unknown[]) => Response | Promise<Response>, seen: Seen[] = []): typeof fetch {
  return (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const req = JSON.parse(String(init?.body)) as { method: string; params: unknown[] };
    const headers = new Headers(init?.headers);
    seen.push({ url: String(input), method: req.method, params: req.params, ua: headers.get("user-agent"), redirect: init?.redirect });
    return answer(req.method, req.params);
  }) as typeof fetch;
}

const ok = (result: unknown) => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result }), { status: 200 });
const rpcErr = (code: number, message: string) => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code, message } }), { status: 200 });

function chainThen(next: (method: string, params: unknown[]) => Response) {
  return (method: string, params: unknown[]) => (method === "eth_chainId" ? ok("0x2105") : next(method, params));
}

const SPONSOR_ANSWER = {
  callGasLimit: "0x163ed",
  verificationGasLimit: "0x5dd59",
  preVerificationGas: "0xfdd9",
  paymaster: "0x777777777777AeC03fd955926DbF81597e66834C",
  paymasterVerificationGasLimit: "0xb578",
  paymasterPostOpGasLimit: "0x1",
  paymasterData: `0x00${"00".repeat(12)}${"ab".repeat(65)}`,
};
const OP = {
  sender: "0xb3fb736ec0c92f110dfa8ac654b9c210cd38d5da",
  nonce: "0x0",
  callData: "0x7bb37428",
  callGasLimit: "0x0",
  verificationGasLimit: "0x0",
  preVerificationGas: "0x0",
  maxFeePerGas: "0x1",
  maxPriorityFeePerGas: "0x1",
  signature: "0x",
};

test("the endpoint is Base's, the key only in its query, a user agent on every call", async () => {
  const seen: Seen[] = [];
  const p = new PimlicoBundler(KEY, POLICY, { doFetch: fakeFetch(chainThen(() => ok({ standard: { maxFeePerGas: "0x2", maxPriorityFeePerGas: "0x1" } })), seen) });
  assert.deepEqual(await p.fees(), { maxFeePerGas: 2n, maxPriorityFeePerGas: 1n });
  assert.equal(seen[0]!.url, `https://api.pimlico.io/v2/8453/rpc?apikey=${KEY}`);
  assert.deepEqual(seen.map((s) => s.method), ["eth_chainId", "pimlico_getUserOperationGasPrice"]);
  assert.ok(seen.every((s) => s.ua && !/node|undici|python/i.test(s.ua)));
  assert.ok(seen.every((s) => s.redirect === "error"), "a redirect is never followed with the key's URL");
  // The chain is checked once.
  await p.fees();
  assert.deepEqual(seen.map((s) => s.method), ["eth_chainId", "pimlico_getUserOperationGasPrice", "pimlico_getUserOperationGasPrice"]);
});

test("an endpoint that serves another chain is refused before anything else", async () => {
  const seen: Seen[] = [];
  const p = new PimlicoBundler(KEY, POLICY, { doFetch: fakeFetch((m) => (m === "eth_chainId" ? ok("0xa4b1") : ok(SPONSOR_ANSWER)), seen) });
  await assert.rejects(p.sponsor(OP), (e: unknown) => e instanceof BundlerError && e.kind === "chain");
  assert.deepEqual(seen.map((s) => s.method), ["eth_chainId"]);
});

test("a malformed key is refused without being echoed", () => {
  for (const bad of ["", "short", `${KEY} `, `${KEY}&x=1`, "x".repeat(129)]) {
    assert.throws(
      () => new PimlicoBundler(bad, POLICY),
      (e: unknown) => e instanceof BundlerError && (bad.length < 4 || !e.message.includes(bad)),
    );
  }
});

test("rule 30: a sponsorship policy id is required, and a malformed one is refused without being echoed", () => {
  for (const bad of ["", "ab", "sp bad", "sp_x&apikey=1", "x".repeat(129)]) {
    assert.throws(
      () => new PimlicoBundler(KEY, bad),
      (e: unknown) => e instanceof BundlerError && e.kind === "shape" && (bad.length < 4 || !e.message.includes(bad)),
      JSON.stringify(bad),
    );
  }
});

test("rule 30: pm_sponsorUserOperation names our policy as its third parameter; nothing else carries it", async () => {
  const seen: Seen[] = [];
  const hash = `0x${"ab".repeat(32)}`;
  const p = new PimlicoBundler(KEY, POLICY, {
    doFetch: fakeFetch(
      chainThen((m) =>
        m === "eth_sendUserOperation" ? ok(hash) : m === "pm_sponsorUserOperation" ? ok(SPONSOR_ANSWER) : ok({ standard: { maxFeePerGas: "0x2", maxPriorityFeePerGas: "0x1" } }),
      ),
      seen,
    ),
  });
  await p.fees();
  await p.sponsor(OP);
  await p.send(OP);
  const sponsor = seen.filter((s) => s.method === "pm_sponsorUserOperation");
  assert.equal(sponsor.length, 1);
  assert.equal(sponsor[0]!.params.length, 3);
  assert.deepEqual(sponsor[0]!.params[2], { sponsorshipPolicyId: POLICY });
  for (const s of seen.filter((s) => s.method !== "pm_sponsorUserOperation")) {
    assert.ok(!JSON.stringify(s.params).includes(POLICY), s.method);
  }
});

test("no error carries the key: an upstream that echoes the URL, in a status, an RPC error or a body", async () => {
  const echo = `bad request for https://api.pimlico.io/v2/8453/rpc?apikey=${KEY}`;
  const answers: [string, () => Response][] = [
    ["http", () => new Response(echo, { status: 400 })],
    ["rpc", () => rpcErr(-32602, echo)],
    ["403", () => new Response(`error code: 1010 ${KEY}`, { status: 403 })],
  ];
  for (const [what, answer] of answers) {
    const p = new PimlicoBundler(KEY, POLICY, { doFetch: fakeFetch(chainThen(answer)) });
    await assert.rejects(p.sponsor(OP), (e: unknown) => {
      assert.ok(e instanceof BundlerError, what);
      assert.ok(!e.message.includes(KEY), `${what}: ${e.message}`);
      assert.ok(!(e.stack ?? "").includes(KEY), `${what}: stack`);
      return true;
    });
  }
  // A fetch that throws with the URL in its message: our message is ours.
  const p = new PimlicoBundler(KEY, POLICY, {
    doFetch: (async () => {
      throw new TypeError(`fetch failed: https://api.pimlico.io/v2/8453/rpc?apikey=${KEY}`);
    }) as typeof fetch,
  });
  await assert.rejects(p.fees(), (e: unknown) => e instanceof BundlerError && e.kind === "network" && !e.message.includes(KEY));
  // Nor does the object itself, printed or serialised, or a policy holding it (Fable 12-03).
  const held = { deps: { bundler: p } };
  assert.ok(!inspect(held, { depth: 8, showHidden: true }).includes(KEY), "inspect");
  assert.ok(!JSON.stringify(held).includes(KEY), "JSON");
});

test("refusal kinds: a dry balance, a rate limit, a simulation refusal", async () => {
  const kinds: [string, () => Response, string][] = [
    ["balance", () => rpcErr(-32603, "Insufficient Pimlico balance for sponsorship, please top up - Balance required: 0.009924 USD"), "balance"],
    ["429", () => new Response("slow down", { status: 429 }), "rate-limited"],
    ["AA", () => rpcErr(-32500, "UserOperation reverted during simulation with reason: AA23 reverted"), "rejected"],
    ["AA code alone", () => rpcErr(-32500, "AA21 didn't pay prefund"), "rejected"],
    ["reverted, no AA code", () => rpcErr(-32521, "UserOperation Reverted during execution phase"), "rejected"],
    ["502", () => new Response("bad gateway", { status: 502 }), "http"],
    ["not json", () => new Response("<html>", { status: 200 }), "shape"],
    // Finding 8 (Fable 12-03): an RPC error that is not a simulation result is the bundler failing us,
    // never "not payable" - a bad key, a policy refusal, an internal error.
    ["bad key as an RPC error", () => rpcErr(-32602, "Invalid apikey"), "http"],
    ["policy refusal", () => rpcErr(-32602, "Sponsorship policy is not active"), "http"],
    ["internal error", () => rpcErr(-32603, "Internal error"), "http"],
    ["an AA lookalike inside a word", () => rpcErr(-32603, "BAA250 unknown"), "http"],
    // Measured against Pimlico on Base 12-03 (Phase 5 gate 4a, free calls, nothing sent):
    ["MEASURED: unknown sponsorship policy", () => rpcErr(-32602, "sponsorshipPolicy not found"), "http"],
    ["MEASURED: no-code sender", () => rpcErr(-32500, "UserOperation reverted during simulation with reason: AA20 account not deployed"), "rejected"],
  ];
  for (const [what, answer, kind] of kinds) {
    const p = new PimlicoBundler(KEY, POLICY, { doFetch: fakeFetch(chainThen(answer)) });
    await assert.rejects(p.sponsor(OP), (e: unknown) => e instanceof BundlerError && e.kind === kind, what);
  }
});

test("MEASURED 12-05 (5b2 paid gate): a send of an op Pimlico already holds is -32602 'Already known' - kind 'known'", async () => {
  const send = async (answer: () => Response) => {
    const p = new PimlicoBundler(KEY, POLICY, { doFetch: fakeFetch(chainThen(answer)) });
    return p.send(OP).then(
      () => assert.fail("sent"),
      (e: unknown) => (assert.ok(e instanceof BundlerError, String(e)), e),
    );
  };
  const known = await send(() => rpcErr(-32602, "Already known"));
  assert.equal(known.kind, "known");
  assert.equal(known.code, -32602);
  // Not it: another -32602, its words under another code or inside more words.
  assert.equal((await send(() => rpcErr(-32602, "Invalid apikey"))).kind, "http");
  assert.equal((await send(() => rpcErr(-32603, "Already known"))).kind, "http");
  assert.equal((await send(() => rpcErr(-32602, "not already known"))).kind, "http");
  assert.equal((await send(() => rpcErr(-32602, "Already known nonce for another op"))).kind, "http");
  // Only a send: the same words from the paymaster are not an op taken.
  const p = new PimlicoBundler(KEY, POLICY, { doFetch: fakeFetch(chainThen(() => rpcErr(-32602, "Already known"))) });
  await assert.rejects(p.sponsor(OP), (e: unknown) => e instanceof BundlerError && e.kind === "http");
});

test("Fable 5a sign-off 2: the chain check remembers a good answer for ops; a forced check reaches Pimlico every time", async () => {
  const seen: Seen[] = [];
  let revoked = false;
  const p = new PimlicoBundler(KEY, POLICY, {
    doFetch: fakeFetch((m) => (revoked ? new Response("", { status: 401 }) : m === "eth_chainId" ? ok("0x2105") : ok(SPONSOR_ANSWER)), seen),
  });
  await p.checkChain();
  await p.checkChain();
  await p.sponsor(OP);
  assert.equal(seen.filter((s) => s.method === "eth_chainId").length, 1, "the per-op path asks once");
  revoked = true;
  await p.checkChain(); // remembered: says nothing new
  await assert.rejects(p.checkChain(true), (e: unknown) => e instanceof BundlerError && e.kind === "http" && e.code === 401);
  assert.equal(seen.filter((s) => s.method === "eth_chainId").length, 2, "the forced check made a real call");
});

test("MEASURED 12-03: a wrong key is HTTP 401 at the chain check - an outage ('http'), counted toward the alarm", async () => {
  const p = new PimlicoBundler(KEY, POLICY, { doFetch: fakeFetch(() => new Response("", { status: 401 })) });
  await assert.rejects(p.sponsor(OP), (e: unknown) => e instanceof BundlerError && e.kind === "http" && e.code === 401);
});

test("finding 8: the JSON-RPC code (or HTTP status) travels with the refusal, scrubbed of the key", async () => {
  const cases: [() => Response, number, string][] = [
    [() => rpcErr(-32602, `Invalid apikey ${KEY}`), -32602, "http"],
    [() => rpcErr(-32500, "AA23 reverted"), -32500, "rejected"],
    [() => new Response("slow down", { status: 429 }), 429, "rate-limited"],
    [() => new Response("bad gateway", { status: 502 }), 502, "http"],
  ];
  for (const [answer, code, kind] of cases) {
    const p = new PimlicoBundler(KEY, POLICY, { doFetch: fakeFetch(chainThen(answer)) });
    await assert.rejects(p.sponsor(OP), (e: unknown) => {
      assert.ok(e instanceof BundlerError);
      assert.equal(e.kind, kind);
      assert.equal(e.code, code);
      assert.ok(!e.message.includes(KEY));
      return true;
    });
  }
  // No code at all: a network failure has none.
  const p = new PimlicoBundler(KEY, POLICY, {
    doFetch: (async () => {
      throw new TypeError("fetch failed");
    }) as typeof fetch,
  });
  await assert.rejects(p.fees(), (e: unknown) => e instanceof BundlerError && e.kind === "network" && e.code === undefined);
});

test("sponsor: the answer is read strictly", async () => {
  const p = (ans: unknown) => new PimlicoBundler(KEY, POLICY, { doFetch: fakeFetch(chainThen(() => ok(ans))) });
  const r = await p(SPONSOR_ANSWER).sponsor(OP);
  assert.equal(r.paymaster, "0x777777777777aec03fd955926dbf81597e66834c");
  assert.equal(r.paymasterVerificationGasLimit, 46_456n);
  for (const [what, over] of [
    ["gas not hex", { callGasLimit: 1000 }],
    ["gas leading zero", { callGasLimit: "0x0163ed" }],
    ["gas over u128", { callGasLimit: `0x1${"0".repeat(32)}` }],
    ["paymaster", { paymaster: "0x1234" }],
    ["paymasterData odd", { paymasterData: "0xabc" }],
    ["missing", { preVerificationGas: undefined }],
  ] as const) {
    await assert.rejects(p({ ...SPONSOR_ANSWER, ...over }).sponsor(OP), (e: unknown) => e instanceof BundlerError && e.kind === "shape", what);
  }
  await assert.rejects(p(null).sponsor(OP), BundlerError);
});

test("sponsor and send name the EntryPoint v0.7; send's hash is read strictly", async () => {
  const seen: Seen[] = [];
  const hash = `0x${"ab".repeat(32)}`;
  const p = new PimlicoBundler(KEY, POLICY, { doFetch: fakeFetch(chainThen((m) => (m === "eth_sendUserOperation" ? ok(hash.toUpperCase().replace("0X", "0x")) : ok(SPONSOR_ANSWER))), seen) });
  await p.sponsor(OP);
  assert.equal(await p.send(OP), hash);
  for (const s of seen.slice(1)) assert.equal(String(s.params[1]).toLowerCase(), "0x0000000071727de22e5e9d8baf0edac6f37da032");
  const bad = new PimlicoBundler(KEY, POLICY, { doFetch: fakeFetch(chainThen(() => ok("0x1234"))) });
  await assert.rejects(bad.send(OP), (e: unknown) => e instanceof BundlerError && e.kind === "shape");
});

// ── The live wiring ─────────────────────────────────────────────────────────

test("rule 13: only a real unlock counts; the gate switched off does not", () => {
  assert.equal(gateUnlocks({ gated: true, via: "ticket" }), true);
  assert.equal(gateUnlocks({ gated: true, via: "organiser" }), true);
  assert.equal(gateUnlocks({ gated: true, via: "stripe" }), true);
  assert.equal(gateUnlocks({ gated: true, via: "referral" }), true);
  assert.equal(gateUnlocks({ gated: true, via: "disabled" }), false);
  assert.equal(gateUnlocks({ gated: true }), false);
  assert.equal(gateUnlocks({ gated: false }), false);
});

test("dark: without PIMLICO_API_KEY the live policy has no bundler and health never pages", () => {
  const before = process.env.PIMLICO_API_KEY;
  try {
    delete process.env.PIMLICO_API_KEY;
    assert.equal(createSafeSponsorPolicy().health().ok, null);
    process.env.PIMLICO_API_KEY = "not a key!";
    const orig = console.error;
    const lines: string[] = [];
    console.error = (...a: unknown[]) => void lines.push(a.join(" "));
    try {
      assert.equal(createSafeSponsorPolicy().health().ok, null);
    } finally {
      console.error = orig;
    }
    assert.ok(lines.every((l) => !l.includes("not a key!")), "the bad value is never printed");
    process.env.PIMLICO_API_KEY = KEY;
    process.env.PIMLICO_SPONSORSHIP_POLICY_ID = POLICY;
    assert.equal(createSafeSponsorPolicy().health().ok, true);
  } finally {
    if (before === undefined) delete process.env.PIMLICO_API_KEY;
    else process.env.PIMLICO_API_KEY = before;
    delete process.env.PIMLICO_SPONSORSHIP_POLICY_ID;
  }
});

test("Fable 5a sign-off 3a: on a production server, no usable Pimlico key is red with a reason, never naming the value", () => {
  const before = process.env.PIMLICO_API_KEY;
  try {
    delete process.env.PIMLICO_API_KEY;
    const none = createSafeSponsorPolicy({ requireConfigured: true }).health();
    assert.equal(none.ok, false);
    assert.match(String(none.reason), /no usable PIMLICO_API_KEY/);
    process.env.PIMLICO_API_KEY = "not a key!";
    const orig = console.error;
    console.error = () => {};
    let bad: Record<string, unknown>;
    try {
      bad = createSafeSponsorPolicy({ requireConfigured: true }).health();
    } finally {
      console.error = orig;
    }
    assert.equal(bad.ok, false, "a malformed key is red too");
    assert.doesNotMatch(JSON.stringify(bad), /not a key!/);
    process.env.PIMLICO_API_KEY = KEY;
    process.env.PIMLICO_SPONSORSHIP_POLICY_ID = POLICY;
    const good = createSafeSponsorPolicy({ requireConfigured: true }).health();
    assert.equal(good.ok, true);
    assert.equal(good.reason, undefined);
  } finally {
    if (before === undefined) delete process.env.PIMLICO_API_KEY;
    else process.env.PIMLICO_API_KEY = before;
    delete process.env.PIMLICO_SPONSORSHIP_POLICY_ID;
  }
});

test("rule 30 at boot: a key without our sponsorship policy id refuses to start; no key needs none", () => {
  const before = { key: process.env.PIMLICO_API_KEY, policy: process.env.PIMLICO_SPONSORSHIP_POLICY_ID };
  try {
    process.env.PIMLICO_API_KEY = KEY;
    for (const bad of [undefined, "", " ", "sp bad!"]) {
      if (bad === undefined) delete process.env.PIMLICO_SPONSORSHIP_POLICY_ID;
      else process.env.PIMLICO_SPONSORSHIP_POLICY_ID = bad;
      assert.throws(
        () => createSafeSponsorPolicy(),
        (e: unknown) => e instanceof Error && /PIMLICO_SPONSORSHIP_POLICY_ID/.test(e.message) && !e.message.includes(KEY) && (bad === undefined || bad.trim() === "" || !e.message.includes(bad)),
        JSON.stringify(bad),
      );
    }
    delete process.env.PIMLICO_API_KEY;
    delete process.env.PIMLICO_SPONSORSHIP_POLICY_ID;
    assert.equal(createSafeSponsorPolicy().health().configured, false);
  } finally {
    if (before.key === undefined) delete process.env.PIMLICO_API_KEY;
    else process.env.PIMLICO_API_KEY = before.key;
    if (before.policy === undefined) delete process.env.PIMLICO_SPONSORSHIP_POLICY_ID;
    else process.env.PIMLICO_SPONSORSHIP_POLICY_ID = before.policy;
  }
});

test("rule 30 at boot on EITHER stack (Fable 12-03 4c): the config check refuses a key with no policy id, mounted or not", () => {
  const before = { key: process.env.PIMLICO_API_KEY, policy: process.env.PIMLICO_SPONSORSHIP_POLICY_ID };
  const warn = console.warn;
  const err = console.error;
  const lines: string[] = [];
  console.warn = (...a: unknown[]) => void lines.push(a.join(" "));
  console.error = (...a: unknown[]) => void lines.push(a.join(" "));
  try {
    for (const stack of ["kernel", "safe"] as const) {
      delete process.env.PIMLICO_API_KEY;
      delete process.env.PIMLICO_SPONSORSHIP_POLICY_ID;
      assert.doesNotThrow(() => assertSafeSponsorConfig(stack), "no key: nothing to check");
      process.env.PIMLICO_API_KEY = KEY;
      assert.throws(() => assertSafeSponsorConfig(stack), /PIMLICO_SPONSORSHIP_POLICY_ID/, stack);
      process.env.PIMLICO_SPONSORSHIP_POLICY_ID = POLICY;
      lines.length = 0;
      assert.doesNotThrow(() => assertSafeSponsorConfig(stack));
      if (stack === "kernel") assert.ok(lines.some((l) => /not mounted/.test(l)), "a key on a Kernel-stack boot is a loud line");
      else assert.deepEqual(lines, []);
      assert.ok(lines.every((l) => !l.includes(KEY) && !l.includes(POLICY)));
    }
  } finally {
    console.warn = warn;
    console.error = err;
    if (before.key === undefined) delete process.env.PIMLICO_API_KEY;
    else process.env.PIMLICO_API_KEY = before.key;
    if (before.policy === undefined) delete process.env.PIMLICO_SPONSORSHIP_POLICY_ID;
    else process.env.PIMLICO_SPONSORSHIP_POLICY_ID = before.policy;
  }
});

test("SAFE_SPONSOR_MAX_OP_COST_WEI: a lower number lowers the cap; anything else is ignored, never fatal", () => {
  const before = process.env.SAFE_SPONSOR_MAX_OP_COST_WEI;
  try {
    process.env.SAFE_SPONSOR_MAX_OP_COST_WEI = "1000";
    assert.equal(createSafeSponsorPolicy().maxOpCostWei, 1000n);
    for (const bad of ["abc", "-5", "1e18", "", " "]) {
      process.env.SAFE_SPONSOR_MAX_OP_COST_WEI = bad;
      assert.equal(createSafeSponsorPolicy().maxOpCostWei, 500_000_000_000_000n, bad);
    }
  } finally {
    if (before === undefined) delete process.env.SAFE_SPONSOR_MAX_OP_COST_WEI;
    else process.env.SAFE_SPONSOR_MAX_OP_COST_WEI = before;
  }
});

// ── jsonRpc ─────────────────────────────────────────────────────────────────

test("jsonRpc: an answer over the cap is refused before parsing, declared or streamed", async () => {
  const big = JSON.stringify({ result: "x".repeat(5_000) });
  const declared = fakeFetch(() => new Response(big, { headers: { "content-length": String(big.length) } }));
  await assert.rejects(jsonRpc("https://rpc.invalid", "eth_call", [], { timeoutMs: 1_000, maxBytes: 1_000, doFetch: declared }), (e: unknown) => e instanceof JsonRpcError && e.kind === "shape");
  const streamed = fakeFetch(
    () =>
      new Response(
        new ReadableStream({
          // Valid JSON, so only the cap can refuse it.
          start(c) {
            c.enqueue(new TextEncoder().encode('{"jsonrpc":"2.0","id":1,"result":"'));
            for (let i = 0; i < 10; i++) c.enqueue(new TextEncoder().encode("x".repeat(500)));
            c.enqueue(new TextEncoder().encode('"}'));
            c.close();
          },
        }),
      ),
  );
  await assert.rejects(jsonRpc("https://rpc.invalid", "eth_call", [], { timeoutMs: 1_000, maxBytes: 1_000, doFetch: streamed }), (e: unknown) => e instanceof JsonRpcError && e.kind === "shape");
});

test("jsonRpc: a timeout is a network error, said without the URL", async () => {
  const slow = (async (_i: unknown, init?: RequestInit) =>
    new Promise<Response>((_, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason)))) as typeof fetch;
  await assert.rejects(jsonRpc(`https://rpc.invalid/?apikey=${KEY}`, "eth_call", [], { timeoutMs: 20, maxBytes: 1_000, doFetch: slow }), (e: unknown) => {
    assert.ok(e instanceof JsonRpcError);
    assert.equal(e.kind, "network");
    assert.match(e.message, /timed out/);
    assert.ok(!e.message.includes(KEY));
    return true;
  });
});

test("jsonRpc: its secret is scrubbed from every message it throws", async () => {
  // Also with the key across the cut (200 for an HTTP body, 300 for an RPC message): no part of it survives.
  const across = (at: number) => `${"x".repeat(at)}${KEY}${"y".repeat(200)}`;
  for (const answer of [
    () => new Response(`no ${KEY}`, { status: 401 }),
    () => rpcErr(-1, `bad ${KEY}`),
    () => new Response(across(190), { status: 401 }),
    () => rpcErr(-1, across(290)),
  ]) {
    await assert.rejects(jsonRpc(`https://rpc.invalid/?apikey=${KEY}`, "m", [], { timeoutMs: 1_000, maxBytes: 1_000, secret: KEY, doFetch: fakeFetch(answer) }), (e: unknown) => {
      assert.ok(e instanceof JsonRpcError);
      assert.ok(!e.message.includes(KEY.slice(0, 8)), e.message);
      return true;
    });
  }
});

test("jsonRpc: a result-less answer and a null result are told apart", async () => {
  await assert.rejects(jsonRpc("https://rpc.invalid", "m", [], { timeoutMs: 1_000, maxBytes: 1_000, doFetch: fakeFetch(() => new Response("{}")) }), JsonRpcError);
  assert.equal(await jsonRpc("https://rpc.invalid", "m", [], { timeoutMs: 1_000, maxBytes: 1_000, doFetch: fakeFetch(() => ok(null)) }), null);
});
