/**
 * The Safe client against the REAL contracts on a Base fork (Phase 3, Fable tests 1-13; 3 and 14
 * are unit tests, 15 is Phase 4's gate). `npm run test:safe-fork -w @woco/web`; skipped without
 * anvil. Needs the network (Base + Arbitrum RPCs, see base-fork.ts), so it is not in `npm test`.
 * Every account is new per run (random keys), so nothing here meets real Base state.
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { bytesToHex } from "@noble/hashes/utils.js";
import { encodeAbiParameters, encodeFunctionData, type Hex } from "viem";
import { safeAccountAddress } from "@woco/shared/safe/account";
import { decodeSafeAccountCall, encodeSafeAccountCall, newOwnerRefusal, SAFE_SENTINEL, type SafeAccountCall } from "@woco/shared/safe/calls";
import { holderTypedDataDigest, safeMessageDigest, signHolderStatement, wrapErc6492, type HolderPins, type HolderTypedData } from "@woco/shared/safe/message";
import { encodeSafeOpSignature, signSafeOp, type SafeOperation } from "@woco/shared/safe/safe-op";
import { ENTRY_POINT_V07_ADDRESS, SAFE_4337_MODULE_ADDRESS } from "@woco/shared/safe/stack";
import {
  appOwnerAddress,
  prepareSafeOp,
  SAFE_EXPIRY_MARGIN_SECS,
  SafeAccountChangedError,
  SafeOpDeadError,
  SafeOpRefusedError,
  type PreparedSafeOp,
  type SafeAccountEnv,
  type SafeIntent,
  type SafeOpResult,
} from "../src/lib/auth/safe-account.js";
import { safeUpgradeLanded, swapToPasskey } from "../src/lib/auth/safe-co-owner-flows.js";
import {
  anvilAvailable,
  DEV,
  EP_ABI,
  FORK_GUARD,
  FORK_LEDGER,
  FORK_PINS,
  forkEnv,
  forkSigner,
  packed,
  randomKey,
  rawSign,
  SAFE_ABI,
  startBaseFork,
  type Fork,
} from "./base-fork.js";

const HAVE_ANVIL = anvilAvailable();
const t = HAVE_ANVIL ? test : test.skip;
let f: Fork;
before(async () => {
  if (HAVE_ANVIL) f = await startBaseFork();
}, { timeout: 180_000 });
after(() => f?.stop());

const VALIDATOR_6492 = "0x164af34fAF9879394370C7f09064127C043A35E9";
const CFH = "0xfd0732dc9e303f09fcef3a7388ad10a83459ec99";
const EIP1271_MAGIC = "0x1626ba7e";
const addr = (k: Uint8Array) => appOwnerAddress(k);
const ref = () => bytesToHex(randomKey());
const keys = (n: number) => Array.from({ length: n }, randomKey);

async function prepare(env: SafeAccountEnv, account: string, key: Uint8Array, intent: SafeIntent): Promise<PreparedSafeOp> {
  const p = await prepareSafeOp(env, account, forkSigner(key, account, env), intent);
  assert.equal(p.kind, "op", "expected an op, got nothing to do");
  return p as PreparedSafeOp;
}
/** Prepare, send, and check the shape read back (Fable test 13: after every op). */
async function land(env: SafeAccountEnv, account: string, key: Uint8Array, intent: SafeIntent): Promise<SafeOpResult> {
  const r = await (await prepare(env, account, key, intent)).send();
  assert.deepEqual(r.shapeIssues, [], "shape read back after the op");
  return r;
}
async function read(env: SafeAccountEnv, account: string) {
  return env.readState(account);
}
/** A new deployed account [first, ...more] (adds go to the head: list order = reverse of adds). */
async function account(env: SafeAccountEnv, first: Uint8Array, more: Uint8Array[] = [], ring?: string): Promise<string> {
  const a = safeAccountAddress(addr(first));
  if (more.length === 0) {
    await f.deployAccount(addr(first));
    if (ring) await land(env, a, first, { kind: "ring", ring: { prev: null, next: ring } });
    return a;
  }
  for (const [i, k] of more.entries()) await land(env, a, first, { kind: "addOwner", key: addr(k), ...(i === 0 && ring ? { ring: { prev: null, next: ring } } : {}) });
  return a;
}
/** An op built and signed outside the pipeline (what a key could do with its own tools). */
async function rawOp(env: ReturnType<typeof forkEnv>, safe: string, callData: string, nonceKey = 0n): Promise<SafeOperation> {
  const n = await f.ethCall(ENTRY_POINT_V07_ADDRESS, encodeFunctionData({ abi: EP_ABI, functionName: "getNonce", args: [safe as Hex, nonceKey] }));
  assert.ok(n.ok);
  const base: SafeOperation = {
    safe, nonce: BigInt(n.data), initCode: "0x", callData,
    verificationGasLimit: 0n, callGasLimit: 0n, preVerificationGas: 0n, maxPriorityFeePerGas: 0n, maxFeePerGas: 0n,
    paymasterAndData: "0x", validAfter: 0, validUntil: (await f.timestamp()) + 180,
  };
  const gas = await env.transport.estimate(base);
  const { paymasterAndData } = await env.transport.sponsor({ ...base, ...gas });
  return { ...base, ...gas, paymasterAndData };
}
const signRaw = (op: SafeOperation, key: Uint8Array) => encodeSafeOpSignature(op, 8453, [signSafeOp(op, 8453, key)]);
const validity = (op: SafeOperation) => op.validAfter.toString(16).padStart(12, "0") + op.validUntil.toString(16).padStart(12, "0");
const addCall = (safe: string, owner: string) => encodeSafeAccountCall(safe, [{ fn: "addOwner", owner }], FORK_PINS);
const safeMsgSig = (safe: string, digest: string, key: Uint8Array) => rawSign(safeMessageDigest(safe, digest), key);
async function isValidSignature(safe: string, digest: string, sig: string) {
  return f.ethCall(safe, encodeFunctionData({ abi: SAFE_ABI, functionName: "isValidSignature", args: [digest as Hex, sig as Hex] }));
}
const digest32 = () => `0x${ref()}`;
/** A rotation's organiser key on the stand-in ledger (FORK_PINS names one, so a removal with a ring carries it). */
const keyMove = () => ({ ledger: FORK_LEDGER, key: addr(randomKey()), outgoing: addr(randomKey()) });

t("1: prev comes from list order, not sorted order - head, middle, tail and two adjacent", async () => {
  const env = forkEnv(f);
  const [k1, k2, k3, k4, k5, k6] = keys(6) as [Uint8Array, Uint8Array, Uint8Array, Uint8Array, Uint8Array, Uint8Array];
  const a = await account(env, k1, [k2, k3, k4, k5]);
  const list = (await read(env, a)).owners;
  assert.deepEqual(list, [k5, k4, k3, k2, k1].map(addr));
  assert.notDeepEqual(list, [...list].sort(), "the read is not in sorted order (if it were, prev bugs would hide)");
  assert.deepEqual((await land(env, a, k1, { kind: "removeOwners", keys: [addr(k5)] })).state.owners, [k4, k3, k2, k1].map(addr), "head");
  assert.deepEqual((await land(env, a, k1, { kind: "removeOwners", keys: [addr(k3)] })).state.owners, [k4, k2, k1].map(addr), "middle");
  assert.deepEqual((await land(env, a, k2, { kind: "removeOwners", keys: [addr(k1)] })).state.owners, [k4, k2].map(addr), "tail");
  await land(env, a, k2, { kind: "addOwner", key: addr(k6) });
  await land(env, a, k2, { kind: "addOwner", key: addr(k3) });
  assert.deepEqual((await read(env, a)).owners, [k3, k6, k4, k2].map(addr));
  assert.deepEqual((await land(env, a, k2, { kind: "removeOwners", keys: [addr(k6), addr(k4)] })).state.owners, [k3, k2].map(addr), "two adjacent");
});

t("2: a module as an owner validates a v=1 op with no signature at all - why the client never adds one", async () => {
  const env = forkEnv(f);
  const [k1, att] = keys(2) as [Uint8Array, Uint8Array];
  const a = await account(env, k1);
  assert.ok(newOwnerRefusal(a, SAFE_4337_MODULE_ADDRESS, FORK_PINS), "the client refuses it");
  await assert.rejects(prepareSafeOp(env, a, forkSigner(k1, a, env), { kind: "addOwner", key: SAFE_4337_MODULE_ADDRESS }), SafeOpRefusedError);
  // Another wallet adds it anyway.
  await f.execTx(a, k1, a, encodeFunctionData({ abi: SAFE_ABI, functionName: "addOwnerWithThreshold", args: [SAFE_4337_MODULE_ADDRESS, 1n] }));
  const op = await rawOp(env, a, addCall(a, addr(att)));
  const v1 = `0x${validity(op)}${SAFE_4337_MODULE_ADDRESS.slice(2).padStart(64, "0")}${"0".repeat(64)}01`;
  const r = await f.handleOps([{ op, signature: v1 }]);
  assert.ok(r.ok && r.events[0]?.success, "anyone's op validates: the module is msg.sender of checkSignatures");
  assert.ok((await read(env, a)).owners.includes(addr(att)));
});

t("4: a batch sent as CALL fails and changes nothing; the client never builds one, nor an empty batch", async () => {
  const env = forkEnv(f);
  const [k1, k2] = keys(2) as [Uint8Array, Uint8Array];
  const a = await account(env, k1);
  const inner: SafeAccountCall[] = [{ fn: "addOwner", owner: addr(k2) }, { fn: "setRing", prev: `0x${"0".repeat(64)}`, next: `0x${ref()}` }];
  const viaDelegate = encodeSafeAccountCall(a, inner, FORK_PINS);
  // executeUserOp(to, value, data offset, operation): the 4th head word, 1 -> 0.
  const opWord = 10 + 64 * 3;
  assert.equal(BigInt(`0x${viaDelegate.slice(opWord, opWord + 64)}`), 1n);
  const asCall = `${viaDelegate.slice(0, opWord)}${"0".repeat(64)}${viaDelegate.slice(opWord + 64)}`;
  assert.throws(() => decodeSafeAccountCall(a, asCall, FORK_PINS));
  assert.throws(() => encodeSafeAccountCall(a, [], FORK_PINS));
  const op = await rawOp(env, a, asCall);
  const r = await f.handleOps([{ op, signature: signRaw(op, k1) }]);
  assert.ok(r.ok);
  assert.equal(r.events[0]?.success, false);
  const s = await read(env, a);
  assert.deepEqual(s.owners, [addr(k1)]);
  assert.equal(s.ring, null);
  assert.equal(s.nonce, 1n, "spent its nonce");
});

t("5: nonce binding, and changes made outside the EntryPoint (head = GS205, non-head = StaleRing, no ring = both hold)", async () => {
  const env = forkEnv(f);
  const [k1, k2, k3, k4, k7, k8] = keys(6) as [Uint8Array, Uint8Array, Uint8Array, Uint8Array, Uint8Array, Uint8Array];
  const r1 = ref();
  const a = await account(env, k1, [k2], r1);
  // A reads and signs; B's op lands first; A's is AA25 and nothing of A's applies.
  const A = await prepare(env, a, k1, { kind: "addOwner", key: addr(k3), ring: { prev: r1, next: ref() } });
  const r3 = ref();
  await land(forkEnv(f), a, k2, { kind: "addOwner", key: addr(k4), ring: { prev: r1, next: r3 } });
  await assert.rejects(A.send(), SafeAccountChangedError);
  assert.match(f.sent.at(-1)?.reason ?? "", /AA25/);
  let s = await read(env, a);
  assert.deepEqual(s.owners, [k4, k2, k1].map(addr));
  assert.equal(s.ring, r3);

  // Head: A removes k4 (prev = sentinel); B removes it first by execTransaction (EntryPoint nonce unchanged).
  const H = await prepare(env, a, k1, { kind: "removeOwners", keys: [addr(k4)], ring: { prev: r3, next: ref() }, move: keyMove() });
  assert.equal(H.calls[0]?.fn === "removeOwner" && H.calls[0].prev, SAFE_SENTINEL);
  await f.execTx(a, k2, a, encodeFunctionData({ abi: SAFE_ABI, functionName: "removeOwner", args: [SAFE_SENTINEL, addr(k4) as Hex, 1n] }));
  await assert.rejects(H.send(), SafeAccountChangedError);
  assert.equal(f.sent.at(-1)?.success, false, "GS205: executed and failed");
  s = await read(env, a);
  assert.deepEqual(s.owners, [k2, k1].map(addr));
  assert.equal(s.ring, r3);

  // Non-head with a ring: A removes k1 (prev k2); B adds k7 and moves the ring by execTransaction.
  const N = await prepare(env, a, k2, { kind: "removeOwners", keys: [addr(k1)], ring: { prev: r3, next: ref() }, move: keyMove() });
  const r7 = ref();
  await f.execTx(a, k2, a, encodeFunctionData({ abi: SAFE_ABI, functionName: "addOwnerWithThreshold", args: [addr(k7) as Hex, 1n] }));
  await f.execTx(a, k2, FORK_PINS.keyRing, encodeFunctionData({ abi: SAFE_ABI, functionName: "setRing", args: [`0x${r3}`, `0x${r7}`] }));
  await assert.rejects(N.send(), SafeAccountChangedError);
  assert.equal(f.sent.at(-1)?.success, false, "StaleRing reverted the batch, removal included");
  s = await read(env, a);
  assert.deepEqual(s.owners, [k7, k2, k1].map(addr));
  assert.equal(s.ring, r7);

  // Non-head without a ring: both changes hold.
  const P = await prepare(env, a, k2, { kind: "removeOwners", keys: [addr(k1)] });
  await f.execTx(a, k2, a, encodeFunctionData({ abi: SAFE_ABI, functionName: "addOwnerWithThreshold", args: [addr(k8) as Hex, 1n] }));
  const landed = await P.send();
  assert.deepEqual(landed.state.owners, [k8, k7, k2].map(addr));
});

t("6: a removed owner can do nothing - SafeOp (key 0 and another), SafeMessage, a pre-approved hash, a 6492 wrap", async () => {
  const env = forkEnv(f);
  const [k1, k2, k9] = keys(3) as [Uint8Array, Uint8Array, Uint8Array];
  const a = await account(env, k1, [k2]);
  const D = digest32();
  // Positive controls while k2 is an owner.
  assert.equal(((await isValidSignature(a, D, safeMsgSig(a, D, k2))) as { data: string }).data.slice(0, 10), EIP1271_MAGIC);
  const approvedMsg = safeMessageDigest(a, D);
  assert.ok(await f.sendAs(addr(k2), a, encodeFunctionData({ abi: SAFE_ABI, functionName: "approveHash", args: [approvedMsg as Hex] })));
  const v1 = `0x${addr(k2).slice(2).padStart(64, "0")}${"0".repeat(64)}01`;
  assert.equal(((await isValidSignature(a, D, v1)) as { data: string }).data.slice(0, 10), EIP1271_MAGIC, "approved hash accepted while an owner");
  // k2 off.
  await land(env, a, k1, { kind: "removeOwners", keys: [addr(k2)] });
  for (const nonceKey of [0n, 1n << 64n]) {
    const op = await rawOp(env, a, addCall(a, addr(k9)), nonceKey);
    const r = await f.handleOps([{ op, signature: signRaw(op, k2) }]);
    assert.ok(!r.ok && /AA24/.test(r.reason), `SafeOp at key ${nonceKey}: ${!r.ok && r.reason}`);
  }
  const m = await isValidSignature(a, D, safeMsgSig(a, D, k2));
  assert.ok(!m.ok && /GS026/.test(Buffer.from(m.data.slice(2), "hex").toString("latin1") + m.message), "SafeMessage: GS026");
  const ap = await isValidSignature(a, D, v1);
  assert.ok(!ap.ok, "the hash k2 approved while an owner no longer counts");
  const sig = safeMsgSig(a, D, k2);
  for (const wrapped of [
    wrapErc6492(addr(k1), sig), // the real factory and the account's own creation call
    `0x${encodeAbiParameters([{ type: "address" }, { type: "bytes" }, { type: "bytes" }], [`0x${"77".repeat(20)}`, "0xdeadbeef", sig as Hex]).slice(2)}${"6492".repeat(16)}`,
  ]) {
    const v = await f.ethCall(VALIDATOR_6492, encodeFunctionData({ abi: SAFE_ABI, functionName: "isValidSig", args: [a as Hex, D as Hex, wrapped as Hex] }), { gas: 1_000_000 });
    assert.ok(!(v.ok && BigInt(v.data) === 1n), "6492-wrapped signature of a removed owner is not accepted");
  }
  assert.deepEqual((await read(env, a)).owners, [addr(k1)]);
});

t("7: same bundle (M-01) - a key's op behind the op removing it: recorded", async () => {
  const env = forkEnv(f);
  const [k1, k2, k3] = keys(3) as [Uint8Array, Uint8Array, Uint8Array];
  const a = await account(env, k1, [k2]);
  const remove = await prepare(env, a, k1, { kind: "removeOwners", keys: [addr(k2)] });
  const later = await rawOp(env, a, addCall(a, addr(k3)));
  const behind = { ...later, nonce: remove.op.nonce + 1n };
  const r = await f.handleOps([{ op: remove.op, signature: remove.signature }, { op: behind, signature: signRaw(behind, k2) }]);
  assert.ok(r.ok, "both validate: the EntryPoint validates every op before executing any");
  assert.deepEqual(r.events.map((e) => e.success), [true, true], "and both execute");
  // Not a gap: the key signed `behind` while it was an owner, and anyone holding it could land
  // it one transaction before the removal anyway. No bundler rule is needed to close this.
  assert.deepEqual((await read(env, a)).owners, [k3, k1].map(addr), "an op the key signed while an owner lands behind its removal");
});

t("8: an undeployed account's 6492 signature, called on the registry's validator at the registry's gas cap - accepted, no code afterwards", async () => {
  const k1 = randomKey();
  const a = safeAccountAddress(addr(k1));
  const pins: HolderPins = { registrar: `0x${"2".repeat(40)}`, registry: `0x${"3".repeat(40)}` };
  const typed: HolderTypedData = {
    domain: { name: "WoCo Names", version: "2", chainId: 8453, verifyingContract: pins.registry },
    types: { Release: [{ name: "name", type: "string" }, { name: "node", type: "bytes32" }, { name: "recordVersion", type: "uint64" }, { name: "expiration", type: "uint256" }] },
    message: { name: "alice.woco.eth", node: digest32(), recordVersion: 1n, expiration: 1n },
  };
  const D = holderTypedDataDigest(typed, pins);
  const sig = signHolderStatement(a, typed, k1, { deployed: false, pins });
  const data = encodeFunctionData({ abi: SAFE_ABI, functionName: "isValidSig", args: [a as Hex, D as Hex, sig as Hex] });
  // The registrar forwards exactly 1,000,000 gas (VALIDATOR_GAS): the whole call fits in that here.
  const v = await f.ethCall(VALIDATOR_6492, data, { gas: 1_000_000 });
  assert.ok(v.ok && BigInt(v.data) === 1n, "accepted within the registry's gas");
  const tx = await f.send(DEV, VALIDATOR_6492, data, { gas: 1_000_000 });
  assert.ok(tx.status);
  assert.equal(await f.code(a), "0x", "a 6492 check never leaves the account deployed");
  console.log(`[fork] 6492 undeployed check: ${tx.gasUsed} gas of the registry's 1,000,000`);
});

t("9: the upgrade - lands exactly once, a third owner is not 'landed', the email key is dead after, and the AA10 path", async () => {
  const env = forkEnv(f);
  const [email, pass, q] = keys(3) as [Uint8Array, Uint8Array, Uint8Array];
  const a = safeAccountAddress(addr(email));
  const refreshed: number[] = [];
  const out = await swapToPasskey(env, { parent: a, emailKey: addr(email), passkey: addr(pass) }, forkSigner(email, a, env), async (min) => {
    refreshed.push(min);
    return { block: min, owners: [addr(pass)] };
  });
  assert.equal(out.refreshed, true);
  assert.deepEqual(refreshed, [out.block]);
  assert.equal(await safeUpgradeLanded(env, a, addr(pass)), true);
  // The email key can do nothing now.
  const op = await rawOp(env, a, addCall(a, addr(q)));
  const dead = await f.handleOps([{ op, signature: signRaw(op, email) }]);
  assert.ok(!dead.ok && /AA24/.test(dead.reason));
  const D = digest32();
  assert.ok(!(await isValidSignature(a, D, safeMsgSig(a, D, email))).ok);
  await land(env, a, pass, { kind: "addOwner", key: addr(q) });
  assert.equal(await safeUpgradeLanded(env, a, addr(pass)), false, "a third owner is not landed");

  // AA10: someone deploys the email account between the read and the send.
  const [email2, pass2] = keys(2) as [Uint8Array, Uint8Array];
  const a2 = safeAccountAddress(addr(email2));
  const env2 = forkEnv(f);
  const p = await prepare(env2, a2, email2, { kind: "swapOwner", oldKey: addr(email2), newKey: addr(pass2) });
  assert.notEqual(p.op.initCode, "0x");
  await f.deployAccount(addr(email2));
  await assert.rejects(p.send(), SafeAccountChangedError);
  assert.match(f.sent.at(-1)?.reason ?? "", /AA10/);
  await swapToPasskey(env2, { parent: a2, emailKey: addr(email2), passkey: addr(pass2) }, forkSigner(email2, a2, env2), async (min) => ({ block: min, owners: [addr(pass2)] }));
  assert.equal(await safeUpgradeLanded(env2, a2, addr(pass2)), true);
});

t("10: the test paymaster - one byte changed after signing is AA24; unpinned paymaster and over-cap cost refused", async () => {
  const env = forkEnv(f);
  const [k1, k2] = keys(2) as [Uint8Array, Uint8Array];
  const a = await account(env, k1);
  const p = await prepare(env, a, k1, { kind: "addOwner", key: addr(k2) });
  const pmd = p.op.paymasterAndData;
  const changed = { ...p.op, paymasterAndData: `${pmd.slice(0, -2)}${pmd.endsWith("00") ? "01" : "00"}` };
  const r = await f.handleOps([{ op: changed, signature: p.signature }]);
  assert.ok(!r.ok && /AA24/.test(r.reason), !r.ok ? r.reason : "landed");
  await assert.rejects(prepareSafeOp(forkEnv(f, { paymasters: [] }), a, forkSigner(k1, a, env), { kind: "addOwner", key: addr(k2) }), SafeOpRefusedError);
  await assert.rejects(prepareSafeOp(forkEnv(f, { maxOpCostWei: 1n }), a, forkSigner(k1, a, env), { kind: "addOwner", key: addr(k2) }), SafeOpRefusedError);
  await p.send(); // the untouched op still lands
  assert.ok((await read(env, a)).owners.includes(addr(k2)));
});

t("11: expiry - lands AT validUntil, AA22 one second after; a lost op is DEAD only once a block passes validUntil + a margin", async () => {
  const env = forkEnv(f);
  const [k1, k2, k3, k4] = keys(4) as [Uint8Array, Uint8Array, Uint8Array, Uint8Array];
  const a = await account(env, k1);
  const p = await prepare(env, a, k1, { kind: "addOwner", key: addr(k2) });
  await f.call("evm_setNextBlockTimestamp", [p.op.validUntil]);
  await p.send();
  assert.ok((await read(env, a)).owners.includes(addr(k2)), "block.timestamp == validUntil lands");

  const q = await prepare(env, a, k1, { kind: "addOwner", key: addr(k3) });
  await f.call("evm_setNextBlockTimestamp", [q.op.validUntil + 1]);
  await f.call("evm_mine");
  const late = await f.handleOps([{ op: q.op, signature: q.signature }]);
  assert.ok(!late.ok && /AA22/.test(late.reason), !late.ok ? late.reason : "landed");

  const lost = await prepare(env, a, k1, { kind: "addOwner", key: addr(k4) });
  env.extras.dropNext = true;
  const seen: number[] = [];
  const read0 = env.readState;
  env.readState = async (x) => {
    const s = await read0(x);
    seen.push(s.timestamp);
    return s;
  };
  await assert.rejects(lost.send(), SafeOpDeadError);
  assert.ok(seen.at(-1)! > lost.op.validUntil + SAFE_EXPIRY_MARGIN_SECS, "declared dead on a block past validUntil + margin");
  assert.ok(seen.slice(0, -1).every((ts) => ts <= lost.op.validUntil + SAFE_EXPIRY_MARGIN_SECS), "and not before");
});

t("12: every shape - the module's getOperationHash, the EntryPoint's getUserOpHash and getMessageHashForSafe equal the local digests", async () => {
  const env = forkEnv(f);
  const [k1, k2, k3, k4, e1, pk] = keys(6) as [Uint8Array, Uint8Array, Uint8Array, Uint8Array, Uint8Array, Uint8Array];
  const r1 = ref();
  const a = await account(env, k1, [k2, k3], r1);
  // The stand-in ledger reads (0, 0): the planner sends the outgoing key first (DOOR, OOR). A read that says a key
  // is set gives one key call (DOR, OR) - the digests do not depend on the ledger's state.
  const move = { ledger: FORK_LEDGER, key: addr(k4), outgoing: addr(randomKey()) };
  const keySet: SafeAccountEnv = {
    ...env,
    readState: async (x, floor) => ({ ...(await env.readState(x, floor)), accountKey: { key: move.outgoing, epoch: 1n } }),
  };
  const shapes: [string, string, Uint8Array, SafeIntent, SafeAccountEnv?][] = [
    ["A", a, k1, { kind: "addOwner", key: addr(k4) }],
    ["AR", a, k1, { kind: "addOwner", key: addr(k4), ring: { prev: r1, next: ref() } }],
    ["D", a, k1, { kind: "removeOwners", keys: [addr(k2)] }],
    ["DD", a, k1, { kind: "removeOwners", keys: [addr(k2), addr(k3)] }],
    ["DOR", a, k1, { kind: "removeOwners", keys: [addr(k3)], ring: { prev: r1, next: ref() }, move }, keySet],
    ["DOOR", a, k1, { kind: "removeOwners", keys: [addr(k3)], ring: { prev: r1, next: ref() }, move }],
    ["OR", a, k1, { kind: "ring", ring: { prev: r1, next: ref() }, move }, keySet],
    ["OOR", a, k1, { kind: "ring", ring: { prev: r1, next: ref() }, move }],
    ["R", a, k1, { kind: "ring", ring: { prev: r1, next: ref() } }],
    ["A undeployed", safeAccountAddress(addr(pk)), pk, { kind: "addOwner", key: addr(k4) }],
  ];
  await f.deployAccount(addr(e1));
  shapes.push(["S", safeAccountAddress(addr(e1)), e1, { kind: "swapOwner", oldKey: addr(e1), newKey: addr(pk) }]);
  for (const [name, acct, key, intent, over] of shapes) {
    const p = await prepare(over ?? env, acct, key, intent);
    const keyCalls = p.calls.filter((c) => c.fn === "setAccountKey").length;
    assert.equal(keyCalls, name.split("O").length - 1, `${name}: key calls as planned from the read`);
    const op = packed(p.op, p.signature);
    const mod = await f.ethCall(SAFE_4337_MODULE_ADDRESS, encodeFunctionData({ abi: SAFE_ABI, functionName: "getOperationHash", args: [op] }));
    assert.ok(mod.ok && mod.data === p.digest, `${name}: module digest`);
    const ep = await f.ethCall(ENTRY_POINT_V07_ADDRESS, encodeFunctionData({ abi: EP_ABI, functionName: "getUserOpHash", args: [op] }));
    assert.ok(ep.ok && ep.data === p.userOpHash, `${name}: userOpHash`);
  }
  const D = digest32();
  const h = await f.ethCall(SAFE_4337_MODULE_ADDRESS, encodeFunctionData({ abi: SAFE_ABI, functionName: "getMessageHashForSafe", args: [a as Hex, encodeAbiParameters([{ type: "bytes32" }], [D as Hex])] }));
  assert.ok(h.ok && h.data === safeMessageDigest(a, D), "SafeMessage digest");
  // The DOR batch really reaches the ledger as the account (the stand-in stores its caller).
  await (await prepare(env, a, k1, { kind: "removeOwners", keys: [addr(k3)], ring: { prev: r1, next: ref() }, move })).send();
  assert.equal(BigInt(await f.call<string>("eth_getStorageAt", [FORK_LEDGER, "0x0", "latest"])), BigInt(a));
});

t("13: an extra module, a guard or another handler - add and upgrade refuse; a removal reports it", async () => {
  const X = `0x${"5a".repeat(20)}`;
  const twists: [string, (a: string, k: Uint8Array) => Promise<unknown>, boolean][] = [
    ["modules", (a, k) => f.execTx(a, k, a, encodeFunctionData({ abi: SAFE_ABI, functionName: "enableModule", args: [X as Hex] })), true],
    ["guard", (a, k) => f.execTx(a, k, a, encodeFunctionData({ abi: SAFE_ABI, functionName: "setGuard", args: [FORK_GUARD] })), true],
    // With another handler no op validates at all (the module IS the 4337 entry): reported, never sent.
    ["fallback handler", (a, k) => f.execTx(a, k, a, encodeFunctionData({ abi: SAFE_ABI, functionName: "setFallbackHandler", args: [CFH] })), false],
  ];
  for (const [issue, twist, sendable] of twists) {
    const env = forkEnv(f);
    const [k1, k2, k3] = keys(3) as [Uint8Array, Uint8Array, Uint8Array];
    const a = await account(env, k1, [k2]);
    await twist(a, k1);
    for (const intent of [{ kind: "addOwner", key: addr(k3) }, { kind: "swapOwner", oldKey: addr(k1), newKey: addr(k3) }] as SafeIntent[]) {
      const e = await prepareSafeOp(env, a, forkSigner(k1, a, env), intent).catch((x) => x);
      assert.ok(e instanceof SafeOpRefusedError && String(e.detail).includes(issue), `${issue}: ${intent.kind} refused`);
    }
    const p = await prepare(env, a, k1, { kind: "removeOwners", keys: [addr(k2)] });
    assert.ok(p.shapeIssues.includes(issue), `${issue}: reported before`);
    if (!sendable) continue;
    const r = await p.send();
    assert.ok(r.shapeIssues.includes(issue), `${issue}: reported after`);
    assert.deepEqual(r.state.owners, [addr(k1)]);
  }
});
