/**
 * The Kernel and the names it owns must live on ONE chain (#489).
 *
 * They deliberately did not, for a while: names moved to Arbitrum One first,
 * and `KERNEL_CHAIN_ID` stayed on Arb Sepolia because moving a Kernel is a
 * ZeroDev project + paymaster change rather than a constant. That split was
 * survivable only because the mint rail ran server-side, on the names' chain.
 *
 * It stops being survivable the moment a HOLDER has to prove control of a name
 * from their own account. `releaseRails` (PR D) gates a name release on the
 * holder's signature, and a smart account's signature is an ERC-1271 answer
 * from a contract — which exists on exactly one chain. Ask the registry's chain
 * about a Kernel that lives elsewhere and the answer is "no code at that
 * address": the holder is refused release of a name they plainly own, with an
 * error that reads like a bug in the signature rather than a chain mismatch.
 *
 * So this is not a tidiness assertion. It is the precondition the release rail
 * is built on, and a chain move that broke it would break that rail silently.
 * The same holds for the Safe on Base (5b4b-2): the names chain is DERIVED from
 * the account stack, so the stack flip moves the names with the accounts.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { KERNEL_CHAIN_ID } from "../../src/kernel/chain.js";
import { SAFE_ACCOUNT_CHAIN_ID } from "../../src/safe/stack.js";
import { ACCOUNT_CHAIN_ID, ACCOUNT_CHAIN_IDS } from "../../src/account/stack.js";
import { SUB_ENS_DEFAULT_CHAIN_ID, SUB_ENS_DEPLOYMENTS } from "../../src/sub-ens/addresses.js";

test("the accounts run on the chain the names live on", () => {
  assert.equal(
    SUB_ENS_DEFAULT_CHAIN_ID,
    ACCOUNT_CHAIN_ID,
    "a smart-account holder cannot answer ERC-1271 on a chain its account is not deployed to",
  );
  assert.equal(ACCOUNT_CHAIN_IDS.kernel, KERNEL_CHAIN_ID);
  assert.equal(ACCOUNT_CHAIN_IDS.safe, SAFE_ACCOUNT_CHAIN_ID);
});

test("the names chain is DERIVED from the stack, so the flip moves it: a literal would pass today and stay behind", () => {
  const src = readFileSync(new URL("../../src/sub-ens/addresses.ts", import.meta.url), "utf8");
  assert.match(src, /\nexport const SUB_ENS_DEFAULT_CHAIN_ID: SubEnsChainId = ACCOUNT_CHAIN_ID;\n/);
});

test("each stack's chain is a real sub-ENS deployment, not just a matching number", () => {
  for (const chainId of [KERNEL_CHAIN_ID, SAFE_ACCOUNT_CHAIN_ID]) {
    const d = SUB_ENS_DEPLOYMENTS[chainId];
    assert.ok(d?.registrar, `no registrar deployed on chain ${chainId}`);
    assert.ok(d?.registry, `no registry deployed on chain ${chainId}`);
    assert.ok(d.deployBlock > 0, `no deploy block for chain ${chainId}`);
  }
});

test("the Base row is the 5c registry and the 12-09 registrar (contracts deployments/8453-subens.json, read back live)", () => {
  assert.deepEqual(SUB_ENS_DEPLOYMENTS[8453], {
    registry: "0x89E32DcBA48be8dAfe3bC4578d3B8314B91F5e7e",
    registrar: "0x0fb9d25360d38Aaf8E59538D6902e9D28de28E30",
    deployBlock: 67_088_977,
  });
  // A registry or registrar shared between two chains is a copy-paste, not a deploy.
  const all = Object.values(SUB_ENS_DEPLOYMENTS).flatMap((d) => [d.registry.toLowerCase(), d.registrar.toLowerCase()]);
  assert.equal(new Set(all).size, all.length);
});
