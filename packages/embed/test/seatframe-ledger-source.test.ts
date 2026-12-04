/**
 * The seat frame's ledger and endpoint (src/seatframe/ledger-source.ts): one chain for both,
 * and the endpoint the server's frame CSP allows (apps/server seatmap-frame.test.ts).
 *
 * MUTATION: read the ledger on the accounts' chain but the endpoint from a fixed table and
 * "one chain" goes red under the other stack's chain.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { seatFrameLedgerSource, seatFrameRpcUrl } from "../src/seatframe/ledger-source.js";
import { ACCOUNT_CHAIN_ID } from "@woco/shared/account/stack";
import { publicCallRpcs } from "@woco/shared/chain/public-rpc";

test("this build: today's ledger through Arbitrum's endpoint", () => {
  assert.deepEqual(seatFrameLedgerSource(), {
    chainId: 42161,
    ledger: "0x5cd8394ef7a4e50403ff72d6addd4582332a6050",
    rpcUrl: "https://arb1.arbitrum.io/rpc",
  });
});

test("the endpoint is the chain's first public one: the origin the frame CSP allows", () => {
  assert.equal(seatFrameRpcUrl(), publicCallRpcs(ACCOUNT_CHAIN_ID)[0]);
  assert.equal(seatFrameRpcUrl(8453), "https://mainnet.base.org");
  assert.equal(seatFrameRpcUrl(1), null);
});

test("one chain: no ledger there (Base until 5c), no source", () => {
  assert.equal(seatFrameLedgerSource(8453), null);
  assert.equal(seatFrameLedgerSource(1), null);
});
