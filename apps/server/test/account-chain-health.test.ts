/**
 * The `accountChain` probe (Phase 5; Fable consult 12-03, 4d): under the Safe stack, signing in
 * reads the accounts' chain, so an RPC that fails or lags is an organiser sign-in outage and
 * must page, not be inferred from refusals.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const { AccountChainProbe, HEAD_MAX_AGE_S, READ_FAILURES_PAGE } = await import("../src/lib/health/account-chain.js");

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

test("an unreachable RPC or a malformed answer, twice in a row, is red, and the URL (which may hold a key) is never in the reason", async () => {
  assert.equal(READ_FAILURES_PAGE, 2);
  for (const answer of [new Error("boom"), null, { number: "nope", timestamp: "0x1" }, { number: "0x1" }]) {
    const p = new AccountChainProbe({ chainId: 8453, rpcUrl: "http://rpc.example/v2/SECRETKEY", now: () => NOW, doFetch: rpc(() => answer) });
    assert.equal(await p.probe(), true, "a first failure asks for another read");
    assert.equal(await p.probe(), false, "the second decides: no third read");
    assert.equal(p.health().ok, false, JSON.stringify(answer));
    assert.equal(p.health().readFailuresInARow, 2);
    assert.doesNotMatch(JSON.stringify(p.health()), /SECRETKEY/);
  }
});

test("Fable 5a sign-off 4: one failed read is a blip - the last state stands, and a good read clears the count", async () => {
  let fail = false;
  const p = new AccountChainProbe({ chainId: 8453, rpcUrl: "http://rpc", now: () => NOW, doFetch: rpc(() => (fail ? new Error("blip") : block(7, 2))) });
  assert.equal(await p.probe(), false);
  assert.equal(p.health().ok, true);
  fail = true;
  assert.equal(await p.probe(), true);
  assert.equal(p.health().ok, true, "one failure does not page");
  assert.equal(p.health().head, 7, "the last state stands");
  fail = false;
  assert.equal(await p.probe(), false);
  assert.equal(p.health().readFailuresInARow, 0);
  fail = true;
  await p.probe();
  assert.equal(p.health().ok, true, "a good read in between starts the count again");
  // A head over the limit is an answer, red at once.
  const q = new AccountChainProbe({ chainId: 8453, rpcUrl: "http://rpc", now: () => NOW, doFetch: rpc(() => block(9, HEAD_MAX_AGE_S + 1)) });
  assert.equal(await q.probe(), false);
  assert.equal(q.health().ok, false);
});

test("Fable 5a sign-off 3b: a production server on the public default endpoint is red, whatever it answers, never naming the URL", async () => {
  const p = new AccountChainProbe({
    chainId: 8453,
    rpcUrl: "https://public.example/rpc",
    defaultEndpoint: true,
    now: () => NOW,
    doFetch: rpc(() => block(3, 2)),
  });
  assert.equal(p.health().ok, false, "red before the first read");
  await p.probe();
  assert.equal(p.health().ok, false, "a good answer does not clear it");
  assert.match(String(p.health().reason), /RPC_URL_8453 is not set/);
  assert.doesNotMatch(JSON.stringify(p.health()), /public\.example/);
  const keyed = new AccountChainProbe({ chainId: 8453, rpcUrl: "https://keyed.example/rpc", defaultEndpoint: false, now: () => NOW, doFetch: rpc(() => block(3, 2)) });
  await keyed.probe();
  assert.equal(keyed.health().ok, true);
});

test("index.ts wires the production rules (Fable 5a sign-off 3 + 4): red on missing config off dev, a retry after one failure", () => {
  const src = readFileSync(new URL("../src/index.ts", import.meta.url), "utf8");
  assert.match(src, /const accountsProduction = process\.env\.DIRECTORY_PUBLISH !== "off";/);
  assert.match(src, /createSafeSponsorPolicy\(\{ requireConfigured: accountsProduction \}\)/);
  assert.match(src, /defaultEndpoint: accountsProduction && !process\.env\[`RPC_URL_\$\{ACCOUNT_CHAIN_ID\}`\]\?\.trim\(\),/);
  assert.match(src, /if \(again\) setTimeout\(probeAccountChain, ACCOUNT_CHAIN_RETRY_AFTER_MS\)\.unref\(\);/);
  assert.match(src, /if \(accountChainProbe && accountsProduction\) \{/);
});

test("a later good read clears a stale head", async () => {
  let age = 500;
  const p = new AccountChainProbe({ chainId: 8453, rpcUrl: "http://rpc", now: () => NOW, doFetch: rpc(() => block(5, age)) });
  await p.probe();
  assert.equal(p.health().ok, false);
  age = 2;
  await p.probe();
  assert.equal(p.health().ok, true);
  assert.equal(p.health().reason, undefined);
});
