/**
 * The browser's public RPC table (`chain/public-rpc.ts`): which endpoint reads each chain,
 * which of them serve logs, and the page a log scan uses there.
 *
 * MUTATION: put mainnet.base.org in Base's log list (it refuses every eth_getLogs) and
 * "Base logs" goes red; raise Base's window above 50,000 and the same test goes red.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  PUBLIC_RPCS, chainName, publicCallRpcs, publicLogRpcs, publicRpcOrigins,
} from "../../src/chain/public-rpc.js";
import { LOG_SCAN_WINDOW } from "../../src/chain/log-windows.js";
import { blockNumberCall } from "../../src/chain/multicall.js";
import { ACCOUNT_CHAIN_IDS } from "../../src/account/stack.js";
import { LEDGER2_DEPLOYMENTS } from "../../src/ticket/ledger2.js";

test("Arbitrum: the one public endpoint, the window every scan used before", () => {
  assert.deepEqual(publicCallRpcs(42161), ["https://arb1.arbitrum.io/rpc"]);
  assert.deepEqual(publicLogRpcs(42161), { window: LOG_SCAN_WINDOW, urls: ["https://arb1.arbitrum.io/rpc"] });
  assert.deepEqual(publicCallRpcs(421614), ["https://sepolia-rollup.arbitrum.io/rpc"]);
  assert.deepEqual(publicLogRpcs(421614), { window: LOG_SCAN_WINDOW, urls: ["https://sepolia-rollup.arbitrum.io/rpc"] });
});

test("Base logs: only the endpoints that serve the window, at the window they serve", () => {
  assert.deepEqual(publicCallRpcs(8453), ["https://mainnet.base.org", "https://base-rpc.publicnode.com"]);
  assert.deepEqual(publicLogRpcs(8453), { window: 50_000, urls: ["https://base-rpc.publicnode.com"] });
  assert.deepEqual(publicCallRpcs(84532), ["https://sepolia.base.org", "https://base-sepolia-rpc.publicnode.com"]);
  assert.deepEqual(publicLogRpcs(84532), { window: 50_000, urls: ["https://base-sepolia-rpc.publicnode.com"] });
});

test("every endpoint that serves logs serves at least its chain's window", () => {
  for (const [id, c] of Object.entries(PUBLIC_RPCS)) {
    const logs = publicLogRpcs(Number(id));
    assert.ok(logs && logs.urls.length > 0, `chain ${id} has an endpoint for logs`);
    for (const r of c.rpcs) {
      assert.equal(logs.urls.includes(r.url), r.logRange !== null && r.logRange >= c.logWindow, r.url);
    }
  }
});

test("a chain not in the table: no endpoint, never another chain's", () => {
  for (const id of [1, 10, 100, 0, -1, Number.NaN]) {
    assert.deepEqual(publicCallRpcs(id), [], String(id));
    assert.equal(publicLogRpcs(id), null, String(id));
    assert.equal(chainName(id), null, String(id));
  }
});

test("both accounts' chains, every ledger2 chain and every chain with a block source are in the table", () => {
  for (const id of [...Object.values(ACCOUNT_CHAIN_IDS), ...Object.keys(LEDGER2_DEPLOYMENTS).map(Number)]) {
    assert.ok(publicCallRpcs(id).length > 0, String(id));
  }
  for (const id of Object.keys(PUBLIC_RPCS).map(Number)) assert.doesNotThrow(() => blockNumberCall(id), String(id));
});

test("names for copy", () => {
  assert.equal(chainName(42161), "Arbitrum One");
  assert.equal(chainName(8453), "Base");
});

test("origins: every endpoint's, each once, https only", () => {
  const origins = publicRpcOrigins();
  assert.equal(new Set(origins).size, origins.length);
  for (const c of Object.values(PUBLIC_RPCS)) {
    for (const r of c.rpcs) {
      assert.ok(origins.includes(new URL(r.url).origin), r.url);
      assert.equal(new URL(r.url).protocol, "https:", r.url);
    }
  }
});

test("the lists handed out are copies: a caller cannot change the table", () => {
  publicCallRpcs(8453).push("https://evil.example");
  publicLogRpcs(8453)!.urls.push("https://evil.example");
  assert.deepEqual(publicCallRpcs(8453), ["https://mainnet.base.org", "https://base-rpc.publicnode.com"]);
  assert.deepEqual(publicLogRpcs(8453)!.urls, ["https://base-rpc.publicnode.com"]);
});
