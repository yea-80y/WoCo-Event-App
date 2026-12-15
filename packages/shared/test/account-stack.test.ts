/**
 * The account selector (Phase 5, Fable consult 12-03 answer 1): one compile-time choice of
 * which accounts WoCo runs on, and the chain every account-bound format is scoped to.
 *
 * What these pin:
 *  - the chain follows the stack, from one table (never two constants flipped by hand);
 *  - the device-grant and box-key formats are byte-identical to what was frozen at launch
 *    on the Kernel chain, and already have their Base digests, so the flip writes no vector;
 *  - the live constants are the builders at the selected chain.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { TypedDataEncoder } from "ethers";
import { ACCOUNT_CHAIN_ID, ACCOUNT_CHAIN_IDS, ACCOUNT_STACK, accountChainIdOf } from "../src/account/stack.js";
import { KERNEL_CHAIN_ID } from "../src/kernel/chain.js";
import { SAFE_ACCOUNT_CHAIN_ID } from "../src/safe/stack.js";
import {
  DEVICE_GRANT_DOMAIN,
  DEVICE_GRANT_REVOKE_TYPES,
  DEVICE_GRANT_TYPES,
  deviceGrantDomain,
} from "../src/auth/device-grant.js";
import { BOX_KEY_DOMAIN, BOX_KEY_TYPES, boxKeyDomain } from "../src/keyring/box-key.js";
import { KEY_RING_ANCHOR_CHAIN_ID } from "../src/keyring/anchor.js";

test("the chain follows the stack, from one table", () => {
  assert.deepEqual(ACCOUNT_CHAIN_IDS, { kernel: 42161, safe: 8453 });
  assert.equal(ACCOUNT_CHAIN_IDS.kernel, KERNEL_CHAIN_ID);
  assert.equal(ACCOUNT_CHAIN_IDS.safe, SAFE_ACCOUNT_CHAIN_ID);
  assert.equal(ACCOUNT_CHAIN_ID, ACCOUNT_CHAIN_IDS[ACCOUNT_STACK]);
  assert.equal(accountChainIdOf("kernel"), 42161);
  assert.equal(accountChainIdOf("safe"), 8453);
  assert.throws(() => accountChainIdOf("other" as never), /not an account stack/);
  assert.ok(ACCOUNT_STACK === "kernel" || ACCOUNT_STACK === "safe");
});

test("the key-ring anchor is read on the accounts' chain", () => {
  assert.equal(KEY_RING_ANCHOR_CHAIN_ID, ACCOUNT_CHAIN_ID);
});

const GRANT = {
  parent: "0x1111111111111111111111111111111111111111",
  grantee: "0x2222222222222222222222222222222222222222",
  credentialTag: "0x" + "33".repeat(32),
  issuedAt: 1764720000,
  nonce: "0x" + "44".repeat(32),
};
const REVOKE = { parent: GRANT.parent, grantee: GRANT.grantee, nonce: GRANT.nonce };
const BOX = { parent: GRANT.parent, coOwner: GRANT.grantee, boxKeyRef: "0x" + "55".repeat(32), issuedAt: 1764720000 };

// Taken from the launch constants (chain id 42161) BEFORE they became builders, and with only the
// chain id swapped for 8453. A change to either column re-keys every statement signed under it.
const VECTORS = {
  42161: {
    grant: "0xefac94d407e5e29335e83d3ee8595e1c1d5222a0dfccbf42fddf2f9a8defc1e1",
    revoke: "0x9903a44b74c6b863e2eb32ffecc4f6639d3db9d4248ce2a3923c4b2d6ab9c760",
    box: "0xafe7e9a334522ebfcd85873c03e4777f3b1e14f9713558f8e03fae0ecdb8e44d",
  },
  8453: {
    grant: "0xc6dd3bc455a3ef38cfbc9ea9367f6b28430a74e8fcfbb0459f7142a24a32b080",
    revoke: "0x03f82f918bf0039e882ef5f56ba72939941017231c3cd272ba94f30f2fc10e3b",
    box: "0xf61de0bbb9f4e54b958009736fea71d8e2af7056a06e45b1ac5b17a2f365f154",
  },
} as const;

const types = (t: object) => t as unknown as Record<string, Array<{ name: string; type: string }>>;

for (const chainId of [42161, 8453] as const) {
  test(`FROZEN digests on chain ${chainId}: device grant, its removal, box key`, () => {
    const v = VECTORS[chainId];
    assert.equal(TypedDataEncoder.hash(deviceGrantDomain(chainId), types(DEVICE_GRANT_TYPES), GRANT), v.grant);
    assert.equal(TypedDataEncoder.hash(deviceGrantDomain(chainId), types(DEVICE_GRANT_REVOKE_TYPES), REVOKE), v.revoke);
    assert.equal(TypedDataEncoder.hash(boxKeyDomain(chainId), types(BOX_KEY_TYPES), BOX), v.box);
  });
}

test("the live domains are the builders at the selected chain", () => {
  assert.deepEqual(DEVICE_GRANT_DOMAIN, deviceGrantDomain(ACCOUNT_CHAIN_ID));
  assert.deepEqual(BOX_KEY_DOMAIN, boxKeyDomain(ACCOUNT_CHAIN_ID));
  assert.deepEqual(deviceGrantDomain(42161), {
    name: "WoCo Device Grant",
    version: "1",
    chainId: 42161,
    salt: "0xfa35c64aca4cd4fae0d65d63f7c1b9960a481462284fd6cf298108ecaca85de1",
  });
});

test("a builder refuses a chain no account stack lives on", () => {
  assert.throws(() => deviceGrantDomain(1 as never), /not an accounts' chain/);
  assert.throws(() => boxKeyDomain(421614 as never), /not an accounts' chain/);
});
