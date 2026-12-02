/**
 * The hand-written Safe derivation and SafeOp digest (`@woco/shared/safe/*`) must produce exactly
 * the bytes viem does, for many owners and ops, not only the golden vectors the shared tests pin
 * from Base. viem stays out of shared (the sign-in window computes these itself); it is the
 * reference here only.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  concat, encodeAbiParameters, encodeFunctionData, encodePacked, getContractAddress, hashTypedData, keccak256, pad, parseAbi, toHex,
} from "viem";
import { SAFE_SALT_NONCE, safeAccountAddress, safeFactoryData, safeSetupCalldata } from "@woco/shared/safe/account";
import { SAFE_OP_FIELDS, safeOpDigest, type SafeOperation } from "@woco/shared/safe/safe-op";
import {
  ENTRY_POINT_V07_ADDRESS, SAFE_4337_MODULE_ADDRESS, SAFE_L2_SINGLETON_ADDRESS, SAFE_MODULE_SETUP_ADDRESS,
  SAFE_PROXY_CREATION_CODE, SAFE_PROXY_FACTORY_ADDRESS,
} from "@woco/shared/safe/stack";

const ABI = parseAbi([
  "function setup(address[] owners, uint256 threshold, address to, bytes data, address fallbackHandler, address paymentToken, uint256 payment, address paymentReceiver)",
  "function enableModules(address[] modules)",
  "function createProxyWithNonce(address singleton, bytes initializer, uint256 saltNonce)",
]);
const ZERO = "0x0000000000000000000000000000000000000000";

/** Deterministic pseudo-random bytes, so a failure reproduces. */
function rand(seed: string, n: number): `0x${string}` {
  let out = "";
  for (let i = 0; out.length < n * 2; i++) out += keccak256(toHex(`${seed}:${i}`)).slice(2);
  return `0x${out.slice(0, n * 2)}`;
}
const randBig = (seed: string, bits: number) => BigInt(rand(seed, Math.ceil(bits / 8))) & ((1n << BigInt(bits)) - 1n);

function viemSetup(owner: `0x${string}`) {
  return encodeFunctionData({
    abi: ABI,
    functionName: "setup",
    args: [[owner], 1n, SAFE_MODULE_SETUP_ADDRESS, encodeFunctionData({ abi: ABI, functionName: "enableModules", args: [[SAFE_4337_MODULE_ADDRESS]] }), SAFE_4337_MODULE_ADDRESS, ZERO, 0n, ZERO],
  });
}

test("setup, factory call and address are byte-identical to viem's for 200 owners", () => {
  for (let i = 0; i < 200; i++) {
    const owner = rand(`owner:${i}`, 20);
    const setup = viemSetup(owner);
    assert.equal(safeSetupCalldata(owner), setup.toLowerCase(), owner);
    assert.equal(
      safeFactoryData(owner),
      encodeFunctionData({ abi: ABI, functionName: "createProxyWithNonce", args: [SAFE_L2_SINGLETON_ADDRESS, setup, SAFE_SALT_NONCE] }).toLowerCase(),
    );
    const address = getContractAddress({
      opcode: "CREATE2",
      from: SAFE_PROXY_FACTORY_ADDRESS,
      salt: keccak256(encodePacked(["bytes32", "uint256"], [keccak256(setup), SAFE_SALT_NONCE])),
      bytecode: concat([SAFE_PROXY_CREATION_CODE, encodeAbiParameters([{ type: "address" }], [SAFE_L2_SINGLETON_ADDRESS])]),
    });
    assert.equal(safeAccountAddress(owner), address.toLowerCase(), owner);
  }
});

test("SafeOp digests are byte-identical to viem's hashTypedData for 200 ops", () => {
  const types = { SafeOp: SAFE_OP_FIELDS.map((f) => ({ name: f.name, type: f.type })) };
  for (let i = 0; i < 200; i++) {
    const s = `op:${i}`;
    const bytes = (k: string) => (randBig(`${s}:${k}:len`, 8) % 5n === 0n ? "0x" : rand(`${s}:${k}`, Number(randBig(`${s}:${k}:len`, 10))));
    const op: SafeOperation = {
      safe: rand(`${s}:safe`, 20),
      nonce: randBig(`${s}:nonce`, 256),
      initCode: bytes("init"),
      callData: bytes("call"),
      verificationGasLimit: randBig(`${s}:vgl`, 128),
      callGasLimit: randBig(`${s}:cgl`, 128),
      preVerificationGas: randBig(`${s}:pvg`, 256),
      maxPriorityFeePerGas: randBig(`${s}:prio`, 128),
      maxFeePerGas: randBig(`${s}:max`, 128),
      paymasterAndData: bytes("pm"),
      validAfter: Number(randBig(`${s}:after`, 48)),
      validUntil: Number(randBig(`${s}:until`, 48)),
    };
    const chainId = [8453, 1, 84532, 42161][i % 4]!;
    const theirs = hashTypedData({
      domain: { chainId, verifyingContract: SAFE_4337_MODULE_ADDRESS },
      types,
      primaryType: "SafeOp",
      message: { ...op, entryPoint: ENTRY_POINT_V07_ADDRESS },
    });
    assert.equal(safeOpDigest(op, chainId), theirs, s);
  }
});

test("the reference itself is wired right: viem's pad of the singleton is one address word", () => {
  assert.equal(encodeAbiParameters([{ type: "address" }], [SAFE_L2_SINGLETON_ADDRESS]), pad(SAFE_L2_SINGLETON_ADDRESS));
});
