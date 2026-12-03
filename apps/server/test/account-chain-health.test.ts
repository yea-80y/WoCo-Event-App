/**
 * The `accountChain` probe (Phase 5; Fable consult 12-03, 4d): under the Safe stack, signing in
 * reads the accounts' chain, so an RPC that fails or lags is an organiser sign-in outage and
 * must page, not be inferred from refusals.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

const { AccountChainProbe, HEAD_MAX_AGE_S } = await import("../src/lib/health/account-chain.js");

const NOW = 1_800_000_000_000;
function rpc(answer: (method: string) => unknown, calls: string[] = []): typeof fetch {
  return (async (_url: string, init: RequestInit) => {
    const req = JSON.parse(String(init.body)) as { id: number; method: string };
    calls.push(req.method);
    const result = answer(req.method);
    if (result instanceof Error) throw result;
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: req.id, result }), { status: 200 });
  }) as unknown as typeof fetch;
}
const block = (n: number, ageS: number) => ({ number: `0x${n.toString(16)}`, timestamp: `0x${Math.floor(NOW / 1000 - ageS).toString(16)}` });

test("never probed: ok null (unknown, never pages)", () => {
  const p = new AccountChainProbe({ chainId: 8453, rpcUrl: "http://rpc", now: () => NOW, doFetch: rpc(() => null) });
  assert.equal(p.health().ok, null);
  assert.equal(p.health().chainId, 8453);
});

test("a fresh head is ok, with its number and age; one read, eth_getBlockByNumber only", async () => {
  const calls: string[] = [];
  const p = new AccountChainProbe({ chainId: 8453, rpcUrl: "http://rpc", now: () => NOW, doFetch: rpc(() => block(1234, 4), calls) });
  await p.probe();
  const h = p.health();
  assert.equal(h.ok, true);
  assert.equal(h.head, 1234);
  assert.equal(h.headAgeS, 4);
  assert.deepEqual(calls, ["eth_getBlockByNumber"]);
});

test(`a head older than ${HEAD_MAX_AGE_S} s is red`, async () => {
  const p = new AccountChainProbe({ chainId: 8453, rpcUrl: "http://rpc", now: () => NOW, doFetch: rpc(() => block(9, HEAD_MAX_AGE_S + 1)) });
  await p.probe();
  assert.equal(p.health().ok, false);
  assert.match(String(p.health().reason), /behind/);
  const q = new AccountChainProbe({ chainId: 8453, rpcUrl: "http://rpc", now: () => NOW, doFetch: rpc(() => block(9, HEAD_MAX_AGE_S)) });
  await q.probe();
  assert.equal(q.health().ok, true, "at the limit is still ok");
});

test("an unreachable RPC or a malformed answer is red, and the URL (which may hold a key) is never in the reason", async () => {
  for (const answer of [new Error("boom"), null, { number: "nope", timestamp: "0x1" }, { number: "0x1" }]) {
    const p = new AccountChainProbe({ chainId: 8453, rpcUrl: "http://rpc.example/v2/SECRETKEY", now: () => NOW, doFetch: rpc(() => answer) });
    await p.probe();
    assert.equal(p.health().ok, false, JSON.stringify(answer));
    assert.doesNotMatch(JSON.stringify(p.health()), /SECRETKEY/);
  }
});

test("a later good read clears it", async () => {
  let age = 500;
  const p = new AccountChainProbe({ chainId: 8453, rpcUrl: "http://rpc", now: () => NOW, doFetch: rpc(() => block(5, age)) });
  await p.probe();
  assert.equal(p.health().ok, false);
  age = 2;
  await p.probe();
  assert.equal(p.health().ok, true);
  assert.equal(p.health().reason, undefined);
});
