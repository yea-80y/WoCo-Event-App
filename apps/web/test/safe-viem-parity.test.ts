/**
 * The hand-written Safe derivation and SafeOp digest (`@woco/shared/safe/*`) must produce exactly
 * the bytes viem does, for many owners and ops, not only the golden vectors the shared tests pin
 * from Base. viem stays out of shared (the sign-in window computes these itself); it is the
 * reference here only.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  concat, encodeAbiParameters, encodeFunctionData, encodePacked, getContractAddress, hashTypedData, keccak256, pad, parseAbi,
  serializeErc6492Signature, size, toHex,
} from "viem";
import { getUserOperationHash } from "viem/account-abstraction";
import { SAFE_SALT_NONCE, safeAccountAddress, safeFactoryData, safeSetupCalldata } from "@woco/shared/safe/account";
import { encodeSafeAccountCall, SAFE_SENTINEL, type SafeAccountCall, type SafeCallPins } from "@woco/shared/safe/calls";
import { holderTypedDataDigest, safeMessageDigest, wrapErc6492, type HolderPins, type HolderTypedData } from "@woco/shared/safe/message";
import { entryPointUserOpHash, SAFE_OP_FIELDS, safeOpDigest, type SafeOperation } from "@woco/shared/safe/safe-op";
import {
  ENTRY_POINT_V07_ADDRESS, MULTI_SEND_CALL_ONLY_ADDRESS, SAFE_4337_MODULE_ADDRESS, SAFE_L2_SINGLETON_ADDRESS, SAFE_MODULE_SETUP_ADDRESS,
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

// ── Phase 3: account op calls, the EntryPoint hash, name signatures ─────────

const OP_ABI = parseAbi([
  "function executeUserOp(address to, uint256 value, bytes data, uint8 operation)",
  "function multiSend(bytes transactions)",
  "function addOwnerWithThreshold(address owner, uint256 _threshold)",
  "function removeOwner(address prevOwner, address owner, uint256 _threshold)",
  "function swapOwner(address prevOwner, address oldOwner, address newOwner)",
  "function setRing(bytes32 expectedPrev, bytes32 ring)",
  "function setAccountKey(address key)",
]);
const PARITY_PINS: SafeCallPins = { keyRing: "0xf5dbe22c7c9f1a19ab39dc2770f246e0c4283aab", ledger2: "0x00000000000000000000000000000000000ed9e2" };

function viemInner(account: `0x${string}`, c: SafeAccountCall): { to: `0x${string}`; data: `0x${string}` } {
  const a = (x: string) => x as `0x${string}`;
  switch (c.fn) {
    case "addOwner":
      return { to: account, data: encodeFunctionData({ abi: OP_ABI, functionName: "addOwnerWithThreshold", args: [a(c.owner), 1n] }) };
    case "removeOwner":
      return { to: account, data: encodeFunctionData({ abi: OP_ABI, functionName: "removeOwner", args: [a(c.prev), a(c.owner), 1n] }) };
    case "swapOwner":
      return { to: account, data: encodeFunctionData({ abi: OP_ABI, functionName: "swapOwner", args: [a(c.prev), a(c.oldOwner), a(c.newOwner)] }) };
    case "setRing":
      return { to: a(PARITY_PINS.keyRing), data: encodeFunctionData({ abi: OP_ABI, functionName: "setRing", args: [a(c.prev), a(c.next)] }) };
    case "setAccountKey":
      return { to: a(PARITY_PINS.ledger2!), data: encodeFunctionData({ abi: OP_ABI, functionName: "setAccountKey", args: [a(c.key)] }) };
  }
}

test("account op calls are byte-identical to viem's executeUserOp / multiSend for 300 sequences", () => {
  // Every shape the sequence grammar admits: A, AR, S, D+, D+O{1,2}R, O{0,2}R with a ledger
  // pinned; D+R only without one (a rotation must move the organiser key once there is a ledger).
  const noLedger: SafeCallPins = { ...PARITY_PINS, ledger2: null };
  const shapes: [string, SafeCallPins][] = [
    ...["A", "AR", "S", "D", "DD", "DDD", "DOR", "DDOR", "DOOR", "OR", "OOR", "R"].map((x): [string, SafeCallPins] => [x, PARITY_PINS]),
    ["DR", noLedger],
    ["DDR", noLedger],
  ];
  for (let i = 0; i < 300; i++) {
    const s = `calls:${i}`;
    const account = rand(`${s}:acct`, 20);
    const addr = (k: string) => rand(`${s}:${k}`, 20);
    const ref = (k: string) => (randBig(`${s}:${k}:zero`, 8) % 7n === 0n ? pad("0x00") : rand(`${s}:${k}`, 32));
    const [shape, pins] = shapes[i % shapes.length]!;
    const calls: SafeAccountCall[] = [...shape].map((l, j): SafeAccountCall => {
      const k = `${l}${j}`;
      if (l === "A") return { fn: "addOwner", owner: addr(k) };
      if (l === "S") return { fn: "swapOwner", prev: SAFE_SENTINEL, oldOwner: addr(`${k}o`), newOwner: addr(`${k}n`) };
      if (l === "D") return { fn: "removeOwner", prev: j === 0 && i % 2 ? SAFE_SENTINEL : addr(`${k}p`), owner: addr(k) };
      if (l === "R") return { fn: "setRing", prev: ref(`${k}p`), next: rand(`${s}:${k}n`, 32) };
      return { fn: "setAccountKey", key: addr(`${k}k`) };
    });
    const inner = calls.map((c) => viemInner(account, c));
    const theirs =
      inner.length === 1
        ? encodeFunctionData({ abi: OP_ABI, functionName: "executeUserOp", args: [inner[0]!.to, 0n, inner[0]!.data, 0] })
        : encodeFunctionData({
            abi: OP_ABI,
            functionName: "executeUserOp",
            args: [
              MULTI_SEND_CALL_ONLY_ADDRESS,
              0n,
              encodeFunctionData({
                abi: OP_ABI,
                functionName: "multiSend",
                args: [concat(inner.map((x) => encodePacked(["uint8", "address", "uint256", "uint256", "bytes"], [0, x.to, 0n, BigInt(size(x.data)), x.data])))],
              }),
              1,
            ],
          });
    assert.equal(encodeSafeAccountCall(account, calls, pins), theirs, `${s} ${shape}`);
  }
});

test("the EntryPoint v0.7 userOp hash is byte-identical to viem's getUserOperationHash for 200 ops", () => {
  for (let i = 0; i < 200; i++) {
    const s = `uoh:${i}`;
    const withInit = i % 3 !== 0;
    const withPm = i % 2 === 0;
    const op: SafeOperation = {
      safe: rand(`${s}:safe`, 20),
      nonce: randBig(`${s}:nonce`, 256),
      initCode: withInit ? rand(`${s}:init`, 20 + Number(randBig(`${s}:il`, 9))) : "0x",
      callData: rand(`${s}:call`, Number(randBig(`${s}:cl`, 10))),
      verificationGasLimit: randBig(`${s}:vgl`, 128),
      callGasLimit: randBig(`${s}:cgl`, 128),
      preVerificationGas: randBig(`${s}:pvg`, 256),
      maxPriorityFeePerGas: randBig(`${s}:prio`, 128),
      maxFeePerGas: randBig(`${s}:max`, 128),
      paymasterAndData: withPm ? rand(`${s}:pm`, 52 + Number(randBig(`${s}:pl`, 7))) : "0x",
      validAfter: 0,
      validUntil: 0,
    };
    const pmd = op.paymasterAndData as `0x${string}`;
    const chainId = [8453, 1, 84532][i % 3]!;
    const theirs = getUserOperationHash({
      chainId,
      entryPointAddress: ENTRY_POINT_V07_ADDRESS,
      entryPointVersion: "0.7",
      userOperation: {
        sender: op.safe as `0x${string}`,
        nonce: op.nonce,
        ...(withInit ? { factory: op.initCode.slice(0, 42) as `0x${string}`, factoryData: `0x${op.initCode.slice(42)}` as `0x${string}` } : {}),
        callData: op.callData as `0x${string}`,
        callGasLimit: op.callGasLimit,
        verificationGasLimit: op.verificationGasLimit,
        preVerificationGas: op.preVerificationGas,
        maxFeePerGas: op.maxFeePerGas,
        maxPriorityFeePerGas: op.maxPriorityFeePerGas,
        ...(withPm
          ? {
              paymaster: pmd.slice(0, 42) as `0x${string}`,
              paymasterVerificationGasLimit: BigInt(`0x${pmd.slice(42, 74)}`),
              paymasterPostOpGasLimit: BigInt(`0x${pmd.slice(74, 106)}`),
              paymasterData: `0x${pmd.slice(106)}` as `0x${string}`,
            }
          : {}),
        signature: "0x",
      },
    });
    assert.equal(entryPointUserOpHash(op, chainId), theirs, s);
  }
});

test("name statements, SafeMessage and the ERC-6492 wrap are byte-identical to viem's for 100 each", () => {
  const pins: HolderPins = { registrar: "0x2812a3f1fe35c85a953248152ef41eed5dc9c12a", registry: "0x00d0054ca80d97014947ce97d58402ebed0946ee" };
  for (let i = 0; i < 100; i++) {
    const s = `holder:${i}`;
    const name = `${rand(`${s}:name`, 6).slice(2)}.woco.eth`;
    const release = i % 2 === 0;
    const typed: HolderTypedData = release
      ? {
          domain: { name: "WoCo Names", version: "2", chainId: 8453, verifyingContract: pins.registry as `0x${string}` },
          types: { Release: [{ name: "name", type: "string" }, { name: "node", type: "bytes32" }, { name: "recordVersion", type: "uint64" }, { name: "expiration", type: "uint256" }] },
          primaryType: "Release" as const,
          message: { name, node: rand(`${s}:node`, 32), recordVersion: randBig(`${s}:rv`, 64), expiration: randBig(`${s}:exp`, 256) },
        }
      : {
          domain: { name: "WoCo Registrar", version: "1", chainId: 8453, verifyingContract: pins.registrar as `0x${string}` },
          types: {
            SetContenthash: [
              { name: "name", type: "string" }, { name: "node", type: "bytes32" }, { name: "contenthash", type: "bytes" },
              { name: "nonce", type: "uint256" }, { name: "expiration", type: "uint256" },
            ],
          },
          primaryType: "SetContenthash" as const,
          message: { name, node: rand(`${s}:node`, 32), contenthash: rand(`${s}:ch`, 1 + Number(randBig(`${s}:chl`, 7))), nonce: randBig(`${s}:n`, 256), expiration: randBig(`${s}:exp`, 256) },
        };
    if (!release) {
      // The app only signs a Swarm contenthash (39 bytes): an empty one is never a statement it makes.
      assert.throws(() => holderTypedDataDigest({ ...typed, message: { ...typed.message, contenthash: "0x" } }, pins), /not bytes/);
    }
    const digest = holderTypedDataDigest(typed, pins);
    assert.equal(digest, hashTypedData(typed as Parameters<typeof hashTypedData>[0]), s);

    const account = rand(`${s}:acct`, 20);
    assert.equal(
      safeMessageDigest(account, digest),
      hashTypedData({ domain: { chainId: 8453, verifyingContract: account }, types: { SafeMessage: [{ name: "message", type: "bytes" }] }, primaryType: "SafeMessage", message: { message: digest as `0x${string}` } }),
      `${s}: SafeMessage`,
    );
    const owner = rand(`${s}:owner`, 20);
    const sig = rand(`${s}:sig`, 65);
    assert.equal(
      wrapErc6492(owner, sig),
      serializeErc6492Signature({ address: SAFE_PROXY_FACTORY_ADDRESS, data: safeFactoryData(owner) as `0x${string}`, signature: sig }),
      `${s}: 6492`,
    );
  }
});
