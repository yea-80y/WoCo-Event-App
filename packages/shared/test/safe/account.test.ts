import { test } from "node:test";
import assert from "node:assert/strict";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import {
  SAFE_SALT_NONCE, safeAccountAddress, safeFactoryData, safeInitCode, safeSetupCalldata,
} from "../../src/safe/account.js";
import {
  ENTRY_POINT_V07_ADDRESS, MULTI_SEND_CALL_ONLY_ADDRESS, SAFE_4337_MODULE_ADDRESS, SAFE_L2_SINGLETON_ADDRESS,
  SAFE_MODULE_SETUP_ADDRESS, SAFE_PROXY_CREATION_CODE, SAFE_PROXY_FACTORY_ADDRESS, SAFE_STACK_CODE_HASHES,
} from "../../src/safe/stack.js";

const keccak = (hex: string) => `0x${bytesToHex(keccak_256(hexToBytes(hex.replace(/^0x/, ""))))}`;
const selector = (sig: string) => keccak(bytesToHex(new TextEncoder().encode(sig))).slice(0, 10);

/**
 * GOLDEN, from SafeProxyFactory on Base (8453), 2026-12-02: `eth_call createProxyWithNonce(...)`
 * with `safeFactoryData(owner)` returned exactly these addresses. The first owner is Hardhat's
 * public test account #0, whose account with this exact setup is ALREADY DEPLOYED on Base (owner
 * 0xf39f…, threshold 1, SafeL2 1.4.1 singleton, fallback handler + enabled module = Safe4337Module):
 * someone else's setup landed where ours computes, so the recipe in account.ts is the one other
 * people use too. Change any of these and every account address moves.
 */
const VECTORS: readonly [owner: string, account: string][] = [
  ["0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266", "0xfd8a78ae7924a1097c048672da0c131dc5e68c01"],
  ["0x70997970C51812dc3A010C7d01b50e0d17dc79C8", "0xe7a9d4d8a9633bea8f6f891c5d98744356a9259f"],
  ["0x00000000000000000000000000000000000000aA", "0x4844dffa3dd31ae059c7f6d4423d93f07c51f15d"],
];

test("account addresses equal what the factory on Base creates", () => {
  for (const [owner, account] of VECTORS) assert.equal(safeAccountAddress(owner), account, owner);
});

test("the address ignores the owner's letter case", () => {
  for (const [owner, account] of VECTORS) {
    assert.equal(safeAccountAddress(owner.toLowerCase()), account);
    assert.equal(safeAccountAddress(`0x${owner.slice(2).toUpperCase()}`), account);
  }
});

test("the setup and factory calls are pinned byte for byte", () => {
  const owner = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
  const setup = safeSetupCalldata(owner);
  assert.equal((setup.length - 2) / 2, 484);
  assert.equal(keccak(setup), "0xd0b9ce945ffb60942fb1e5bfea428ee50d5e13a140f9e0fbf41a3b8ac6f39645");
  assert.equal(keccak(safeFactoryData(owner)), "0x87ac9410355ce216fe7ced27c1ef1a36ea25b7d81df84473b975ed78508b280b");
  assert.equal(safeInitCode(owner), `${SAFE_PROXY_FACTORY_ADDRESS}${safeFactoryData(owner).slice(2)}`);
});

test("selectors are the keccak of the signatures they claim", () => {
  const owner = "0x00000000000000000000000000000000000000aA";
  assert.ok(safeSetupCalldata(owner).startsWith(selector("setup(address[],uint256,address,bytes,address,address,uint256,address)")));
  assert.ok(safeFactoryData(owner).startsWith(selector("createProxyWithNonce(address,bytes,uint256)")));
  assert.ok(safeSetupCalldata(owner).includes(selector("enableModules(address[])").slice(2)));
});

test("the setup names only the owner, the module setup and the 4337 module", () => {
  const setup = safeSetupCalldata("0x00000000000000000000000000000000000000aA").slice(10);
  const words = setup.match(/.{64}/g)!;
  const addr = (a: string) => a.slice(2).padStart(64, "0");
  assert.equal(words[1], "1".padStart(64, "0"), "threshold 1");
  assert.equal(words[2], addr(SAFE_MODULE_SETUP_ADDRESS), "to = SafeModuleSetup");
  assert.equal(words[4], addr(SAFE_4337_MODULE_ADDRESS), "fallbackHandler = Safe4337Module");
  assert.deepEqual(words.slice(5, 8), ["0".repeat(64), "0".repeat(64), "0".repeat(64)], "no refund payment");
  assert.equal(words[8], "1".padStart(64, "0"), "exactly one owner");
  assert.equal(words[9], addr("0x00000000000000000000000000000000000000aa"));
  assert.equal(SAFE_SALT_NONCE, 0n);
});

test("the proxy creation code is the factory's, pinned by hash", () => {
  assert.equal((SAFE_PROXY_CREATION_CODE.length - 2) / 2, 486);
  assert.equal(keccak(SAFE_PROXY_CREATION_CODE), "0x1856e0ee08399d74e0ea0b03adca210aeade6f748969ac023cdcb4dd62dcaf5f");
});

test("stack constants are lowercase addresses with a pinned code hash each", () => {
  const stack = [SAFE_L2_SINGLETON_ADDRESS, SAFE_PROXY_FACTORY_ADDRESS, SAFE_4337_MODULE_ADDRESS, SAFE_MODULE_SETUP_ADDRESS, MULTI_SEND_CALL_ONLY_ADDRESS];
  for (const a of stack) {
    assert.match(a, /^0x[0-9a-f]{40}$/);
    assert.match(SAFE_STACK_CODE_HASHES[a] ?? "", /^0x[0-9a-f]{64}$/, a);
  }
  assert.match(SAFE_STACK_CODE_HASHES[ENTRY_POINT_V07_ADDRESS.toLowerCase()] ?? "", /^0x[0-9a-f]{64}$/);
  assert.equal(Object.keys(SAFE_STACK_CODE_HASHES).length, 6);
  assert.ok(Object.isFrozen(SAFE_STACK_CODE_HASHES));
});

test("refuses an owner Safe setup would refuse, or that is not an address", () => {
  for (const bad of [
    "0x0000000000000000000000000000000000000000",
    "0x0000000000000000000000000000000000000001",
    "0x00000000000000000000000000000000000000a",
    "00000000000000000000000000000000000000aa",
    "0x00000000000000000000000000000000000000ag",
    "",
    undefined,
    123,
  ]) {
    assert.throws(() => safeAccountAddress(bad as string), /owner/, String(bad));
  }
});
