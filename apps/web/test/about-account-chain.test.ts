/**
 * The About page names the chain the accounts are on from the account stack, never a
 * fixed name: under "safe" it must read Base, under "kernel" Arbitrum One.
 *
 * MUTATION: write "Arbitrum One" back into the sentence and the first test goes red.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ACCOUNT_CHAIN_IDS } from "@woco/shared/account/stack";
import { chainName } from "@woco/shared/chain/public-rpc";

const ABOUT = readFileSync(new URL("../src/lib/landing/AboutPage.svelte", import.meta.url), "utf-8");

test("the sentence takes the chain from the stack", () => {
  assert.match(ABOUT, /smart\s+accounts on \{accountChain\}\./);
  assert.match(ABOUT, /const accountChain = chainName\(ACCOUNT_CHAIN_ID\);/);
  assert.doesNotMatch(ABOUT, /accounts on Arbitrum/);
});

test("each stack's chain has a name", () => {
  assert.equal(chainName(ACCOUNT_CHAIN_IDS.kernel), "Arbitrum One");
  assert.equal(chainName(ACCOUNT_CHAIN_IDS.safe), "Base");
});
