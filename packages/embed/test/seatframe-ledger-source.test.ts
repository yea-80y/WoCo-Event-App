/**
 * The seat frame's ledger and endpoints (src/seatframe/ledger-source.ts): one chain for both,
 * and the endpoints whose origins the server's frame CSP names (apps/server seatmap-frame.test.ts).
 *
 * MUTATION: read the ledger on the ledger's chain but the endpoints from a fixed table and
 * "one chain" goes red under the other stack's chain; keep only the first endpoint and the
 * Base list goes red.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { seatFrameLedgerSource, seatFrameRpcUrls } from "../src/seatframe/ledger-source.js";
import { LEDGER_CHAIN_ID } from "@woco/shared/ticket/ledger2";
import { publicCallRpcs } from "@woco/shared/chain/public-rpc";

test("this build: today's ledger through Arbitrum's endpoint", () => {
  assert.deepEqual(seatFrameLedgerSource(), {
    chainId: 42161,
    ledger: "0x5cd8394ef7a4e50403ff72d6addd4582332a6050",
    rpcUrls: ["https://arb1.arbitrum.io/rpc"],
  });
});

test("the endpoints are the chain's public ones, in order: the origins the frame CSP names", () => {
  assert.deepEqual(seatFrameRpcUrls(), publicCallRpcs(LEDGER_CHAIN_ID));
  assert.deepEqual(seatFrameRpcUrls(8453), ["https://mainnet.base.org", "https://base-rpc.publicnode.com"]);
  assert.deepEqual(seatFrameRpcUrls(1), []);
});

test("one chain: Base's own ledger through Base's endpoints; a chain with no ledger has no source", () => {
  assert.deepEqual(seatFrameLedgerSource(8453), {
    chainId: 8453, ledger: "0x8f5794fe12067930d7de07da5d0e71d5d98d30b8", rpcUrls: publicCallRpcs(8453),
  });
  assert.equal(seatFrameLedgerSource(1), null);
});

test("the frame defaults to the ledger's chain and hands the loader every endpoint", () => {
  const src = readFileSync(new URL("../src/seatframe/ledger-source.ts", import.meta.url), "utf8");
  assert.match(src, /seatFrameLedgerSource\(chainId: number = LEDGER_CHAIN_ID\)/);
  assert.match(src, /seatFrameRpcUrls\(chainId: number = LEDGER_CHAIN_ID\)/);
  const frame = readFileSync(new URL("../src/seatframe/SeatFrame.svelte", import.meta.url), "utf8");
  assert.match(frame, /rpcUrls: src\.rpcUrls,/);
});
