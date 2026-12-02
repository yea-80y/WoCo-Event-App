/**
 * Name signatures as the account (Phase 3, Fable rule 16): only the two registry statements on
 * Base, the SafeMessage digest Safe recomputes, and the ERC-6492 wrapper for an undeployed
 * account (first owner only). Onchain checks (isValidSignature, the registry's 6492 validator,
 * getMessageHashForSafe) run on the Base fork in apps/web/test-fork; typed-data parity with viem
 * in apps/web/test/safe-viem-parity.test.ts.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import { secp256k1 } from "@noble/curves/secp256k1.js";
import {
  ERC6492_MAGIC,
  holderTypedDataDigest,
  HolderSigningRefused,
  safeMessageDigest,
  signHolderStatement,
  wrapErc6492,
  type HolderPins,
  type HolderTypedData,
} from "../../src/safe/message.js";
import { safeAccountAddress, safeFactoryData } from "../../src/safe/account.js";
import { SAFE_PROXY_FACTORY_ADDRESS } from "../../src/safe/stack.js";

const k = (s: string) => keccak_256(new TextEncoder().encode(s));
const hex = (b: Uint8Array) => bytesToHex(b);
const w = (n: number | bigint) => BigInt(n).toString(16).padStart(64, "0");
const PINS: HolderPins = { registrar: "0x2812a3f1fe35c85a953248152ef41eed5dc9c12a", registry: "0x00d0054ca80d97014947ce97d58402ebed0946ee" };
const KEY = hexToBytes("ac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80");
const OTHER = hexToBytes("59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");
const addrOf = (pk: Uint8Array) => `0x${hex(keccak_256(secp256k1.getPublicKey(pk, false).slice(1)).slice(12))}`;
const OWNER = addrOf(KEY);
const ACCOUNT = safeAccountAddress(OWNER);

const pointer = (): HolderTypedData => ({
  domain: { name: "WoCo Registrar", version: "1", chainId: 8453, verifyingContract: PINS.registrar },
  types: {
    SetContenthash: [
      { name: "name", type: "string" },
      { name: "node", type: "bytes32" },
      { name: "contenthash", type: "bytes" },
      { name: "nonce", type: "uint256" },
      { name: "expiration", type: "uint256" },
    ],
  },
  message: { name: "alice.woco.eth", node: `0x${w(1)}`, contenthash: `0xe40101fa011b20${w(2)}`, nonce: 0n, expiration: 1_800_000_600 },
});
const release = (): HolderTypedData => ({
  domain: { name: "WoCo Names", version: "2", chainId: 8453, verifyingContract: PINS.registry },
  types: {
    Release: [
      { name: "name", type: "string" },
      { name: "node", type: "bytes32" },
      { name: "recordVersion", type: "uint64" },
      { name: "expiration", type: "uint256" },
    ],
  },
  message: { name: "alice.woco.eth", node: `0x${w(1)}`, recordVersion: 3n, expiration: 1_800_000_600 },
});

test("the two statements digest; everything else is refused before anyone signs", () => {
  assert.match(holderTypedDataDigest(pointer(), PINS), /^0x[0-9a-f]{64}$/);
  assert.match(holderTypedDataDigest(release(), PINS), /^0x[0-9a-f]{64}$/);
  const refuse = (t: HolderTypedData, why: string, pins: HolderPins | null = PINS) =>
    assert.throws(() => holderTypedDataDigest(t, pins), HolderSigningRefused, why);
  refuse(pointer(), "no registry on Base yet", null);
  const edit = (f: (t: HolderTypedData) => void, base = pointer) => {
    const t = base();
    f(t);
    return t;
  };
  refuse(edit((t) => (t.domain.chainId = 42161)), "Arbitrum");
  refuse(edit((t) => (t.domain.chainId = "8453")), "chain id as a string");
  refuse(edit((t) => (t.domain.verifyingContract = PINS.registry)), "registrar statement on the registry");
  refuse(edit((t) => (t.domain.verifyingContract = PINS.registrar), release), "release on the registrar");
  refuse(edit((t) => (t.domain.name = "Permit")), "another domain name");
  refuse(edit((t) => (t.domain.version = "2")), "another version");
  refuse(edit((t) => (t.domain.salt = `0x${w(1)}`)), "an extra domain field");
  refuse(edit((t) => delete t.domain.version), "a missing domain field");
  refuse(edit((t) => (t.types.Other = [{ name: "x", type: "uint256" }])), "a second type");
  refuse(edit((t) => (t.primaryType = "Other")), "another primary type");
  refuse(edit((t) => (t.types.SetContenthash = [...t.types.SetContenthash!].reverse())), "fields reordered");
  refuse(edit((t) => (t.types.SetContenthash = t.types.SetContenthash!.map((f) => (f.name === "nonce" ? { ...f, type: "uint128" } : f)))), "a field retyped");
  refuse(edit((t) => (t.message.extra = 1)), "an extra message field");
  refuse(edit((t) => delete t.message.nonce), "a missing message field");
  refuse(edit((t) => (t.message.node = "0x01")), "short bytes32");
  refuse(edit((t) => (t.message.contenthash = "e401")), "bytes without 0x");
  refuse(edit((t) => (t.message.nonce = -1n)), "negative");
  refuse(edit((t) => (t.message.nonce = 1.5)), "a fraction");
  refuse(edit((t) => (t.message.name = "")), "an empty name");
  refuse(edit((t) => (t.message.recordVersion = 1n << 64n), release), "uint64 overflow");
  // A token permit, the thing this allowlist exists to stop:
  refuse({
    domain: { name: "USD Coin", version: "2", chainId: 8453, verifyingContract: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913" },
    types: { Permit: [{ name: "owner", type: "address" }, { name: "spender", type: "address" }, { name: "value", type: "uint256" }, { name: "nonce", type: "uint256" }, { name: "deadline", type: "uint256" }] },
    message: { owner: ACCOUNT, spender: OWNER, value: 1n, nonce: 0n, deadline: 1n },
  }, "a token permit");
  // EIP712Domain listed in types (as some wallets pass it) is tolerated, nothing else extra.
  const withDomainType = pointer();
  withDomainType.types.EIP712Domain = [{ name: "name", type: "string" }];
  assert.equal(holderTypedDataDigest(withDomainType, PINS), holderTypedDataDigest(pointer(), PINS));
});

test("the SafeMessage digest is Safe's getMessageHashForSafe, built by hand", () => {
  const digest = `0x${w(0xfeed)}`;
  const domainTypehash = k("EIP712Domain(uint256 chainId,address verifyingContract)");
  assert.equal(hex(domainTypehash), "47e79534a245952e8b16893a336b85a3d9ea9fa8c573f3d803afb92a79469218");
  const msgTypehash = k("SafeMessage(bytes message)");
  assert.equal(hex(msgTypehash), "60b3cbf8b4a223d68d641b3b6ddf9a298e7f33710cf3d3a9d1146b5a6150fbca");
  const sep = keccak_256(hexToBytes(hex(domainTypehash) + w(8453) + ACCOUNT.slice(2).padStart(64, "0")));
  const struct = keccak_256(hexToBytes(hex(msgTypehash) + hex(keccak_256(hexToBytes(digest.slice(2))))));
  const want = `0x${hex(keccak_256(hexToBytes(`1901${hex(sep)}${hex(struct)}`)))}`;
  assert.equal(safeMessageDigest(ACCOUNT, digest), want);
});

test("deployed: the bare 65-byte signature, by whichever owner key signs", () => {
  for (const key of [KEY, OTHER]) {
    const sig = signHolderStatement(ACCOUNT, pointer(), key, { deployed: true, pins: PINS });
    assert.match(sig, /^0x[0-9a-f]{130}$/);
    const raw = hexToBytes(sig.slice(2));
    assert.ok(raw[64] === 27 || raw[64] === 28);
    const digest = hexToBytes(safeMessageDigest(ACCOUNT, holderTypedDataDigest(pointer(), PINS)).slice(2));
    const recovered = secp256k1.Signature.fromBytes(new Uint8Array([raw[64]! - 27, ...raw.slice(0, 64)]), "recovered").recoverPublicKey(digest);
    assert.equal(`0x${hex(keccak_256(recovered.toBytes(false).slice(1)).slice(12))}`, addrOf(key));
  }
});

test("undeployed: wrapped for ERC-6492, and only by the key that created the account", () => {
  const sig = signHolderStatement(ACCOUNT, release(), KEY, { deployed: false, pins: PINS });
  assert.ok(sig.endsWith(ERC6492_MAGIC));
  const bare = signHolderStatement(ACCOUNT, release(), KEY, { deployed: true, pins: PINS });
  assert.equal(sig, wrapErc6492(OWNER, bare));
  // abi.encode(address factory, bytes factoryData, bytes signature) ++ magic
  const body = sig.slice(2, -64);
  assert.equal(body.slice(0, 64), SAFE_PROXY_FACTORY_ADDRESS.slice(2).padStart(64, "0"));
  assert.equal(body.slice(64, 128), w(0x60));
  const fd = safeFactoryData(OWNER).slice(2);
  const fdWords = Math.ceil(fd.length / 64);
  assert.equal(body.slice(128, 192), w(0x60 + 32 + 32 * fdWords));
  assert.equal(body.slice(192, 256), w(fd.length / 2));
  assert.equal(body.slice(256, 256 + fd.length), fd);
  const sigAt = 256 + fdWords * 64;
  assert.equal(body.slice(sigAt, sigAt + 64), w(65));
  assert.equal(body.slice(sigAt + 64, sigAt + 64 + 130), bare.slice(2));
  assert.equal(body.length, sigAt + 64 + 3 * 64, "65 bytes pad to three words");
  // another owner key of an undeployed account cannot make the factory call that builds it
  assert.throws(() => signHolderStatement(ACCOUNT, release(), OTHER, { deployed: false, pins: PINS }), HolderSigningRefused);
});
