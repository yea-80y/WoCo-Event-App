/**
 * The name registry's endpoint (src/lib/sub-ens/rpc.ts): the names' chain's, from the one
 * client table - never another chain's, never the Kernel's bundler RPC.
 *
 * MUTATION: read a fixed chain's endpoint and "the chain asked" goes red.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { ACCOUNT_CHAIN_ID } from "@woco/shared";
import { SUB_ENS_CHAIN_ID, subEnsRpcUrl } from "../src/lib/sub-ens/rpc.js";

test("the names' chain is the accounts' chain, read through that chain's first endpoint", () => {
  assert.equal(SUB_ENS_CHAIN_ID, ACCOUNT_CHAIN_ID);
  assert.equal(subEnsRpcUrl(), subEnsRpcUrl(ACCOUNT_CHAIN_ID));
  // Each stack's chain: Kernel (Arbitrum One), Safe (Base).
  assert.equal(subEnsRpcUrl(42161), "https://arb1.arbitrum.io/rpc");
});

test("the chain asked, never another's; none = refused", () => {
  assert.equal(subEnsRpcUrl(8453), "https://mainnet.base.org");
  assert.throws(() => subEnsRpcUrl(1), /No sub-ENS RPC for chain 1/);
});
