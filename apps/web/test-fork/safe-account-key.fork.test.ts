/**
 * Ledger v3's account key through a REAL Safe op on a Base fork (5b4a): the removal's flip sets
 * the organiser key for every event at once, a key moved away from can never return (the whole op
 * reverts, ring and owners with it), and the call fits the self-pay call-gas ceiling.
 *
 * Needs the compiled ledger: `SAFE_FORK_LEDGER_ARTIFACT=<contracts>/out/WoCoTicketLedger.sol/WoCoTicketLedger.json`
 * (a forge artifact; ledger v3 is not on Base yet). Skipped without it or without anvil. The ledger
 * is deployed through its constructor, and its runtime then put at the pinned FORK_LEDGER address
 * (the account key path reads no constructor state).
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { bytesToHex } from "@noble/hashes/utils.js";
import { decodeAbiParameters, encodeAbiParameters, encodeFunctionData, parseAbi, type Hex } from "viem";
import { safeAccountAddress } from "@woco/shared/safe/account";
import { encodeSafeAccountCall, planRemoveOwners } from "@woco/shared/safe/calls";
import { SELF_PAY_CEILINGS } from "@woco/shared/safe/selfpay";
import { ENTRY_POINT_V07_ADDRESS } from "@woco/shared/safe/stack";
import { appOwnerAddress, prepareSafeOp, SafeAccountChangedError, type PreparedSafeOp, type SafeAccountEnv, type SafeIntent } from "../src/lib/auth/safe-account.js";
import { anvilAvailable, DEV, FORK_LEDGER, FORK_PINS, forkEnv, forkSigner, randomKey, startBaseFork, type Fork } from "./base-fork.js";

const ARTIFACT = process.env.SAFE_FORK_LEDGER_ARTIFACT ?? "";
const READY = anvilAvailable() && ARTIFACT !== "" && existsSync(ARTIFACT);
const t = READY ? test : test.skip;
let f: Fork;
before(async () => {
  if (!READY) return;
  f = await startBaseFork();
  await installLedgerV3(f);
}, { timeout: 180_000 });
after(() => f?.stop());

const LEDGER_ABI = parseAbi([
  "function setAccountKey(address key)",
  "function accountKey(address account) view returns (address key, uint64 epoch)",
  "event AccountKeySet(address indexed account, address indexed previous, address indexed key)",
]);
const addr = (k: Uint8Array) => appOwnerAddress(k);
const ref = () => bytesToHex(randomKey());
const keys = (n: number) => Array.from({ length: n }, randomKey);

async function installLedgerV3(fork: Fork): Promise<void> {
  const art = JSON.parse(readFileSync(ARTIFACT, "utf8")) as { bytecode: { object: string }; deployedBytecode: { object: string } };
  assert.ok(art.deployedBytecode.object.includes("ad7d8c21"), "the artifact is ledger v3 (setAccountKey)");
  assert.ok(!art.deployedBytecode.object.includes("92c9fb44"), "and not v2 (setOrganiserKey)");
  const args = encodeAbiParameters([{ type: "address" }, { type: "address" }, { type: "uint32" }], [DEV as Hex, DEV as Hex, 10]);
  const hash = await fork.call<string>("eth_sendTransaction", [{ from: DEV, data: `${art.bytecode.object}${args.slice(2)}`, gas: "0x1c9c380" }]);
  let created: string | null = null;
  for (let i = 0; i < 50 && !created; i++) {
    const r = await fork.call<{ status: string; contractAddress: string } | null>("eth_getTransactionReceipt", [hash]);
    if (r) {
      assert.equal(r.status, "0x1", "ledger v3 constructor");
      created = r.contractAddress;
    } else await new Promise((res) => setTimeout(res, 100));
  }
  assert.ok(created, "ledger v3 deployed");
  await fork.call("anvil_setCode", [FORK_LEDGER, await fork.call<string>("eth_getCode", [created, "latest"])]);
}

async function accountKeyOf(account: string): Promise<{ key: string; epoch: bigint }> {
  const r = await f.ethCall(FORK_LEDGER, encodeFunctionData({ abi: LEDGER_ABI, functionName: "accountKey", args: [account as Hex] }));
  assert.ok(r.ok, "accountKey read");
  const [key, epoch] = decodeAbiParameters([{ type: "address" }, { type: "uint64" }], r.data);
  return { key: key.toLowerCase(), epoch };
}

async function prepare(env: SafeAccountEnv, account: string, key: Uint8Array, intent: SafeIntent): Promise<PreparedSafeOp> {
  const p = await prepareSafeOp(env, account, forkSigner(key, account, env), intent);
  assert.equal(p.kind, "op", "expected an op");
  return p as PreparedSafeOp;
}
async function land(env: SafeAccountEnv, account: string, key: Uint8Array, intent: SafeIntent) {
  const r = await (await prepare(env, account, key, intent)).send();
  assert.deepEqual(r.shapeIssues, [], "shape read back after the op");
  return r;
}
/** A deployed account: `first` signs, `more` added (with the first ring on the first add). */
async function account(env: SafeAccountEnv, first: Uint8Array, more: Uint8Array[], ring: string): Promise<string> {
  const a = safeAccountAddress(addr(first));
  await f.deployAccount(addr(first));
  for (const [i, k] of more.entries()) await land(env, a, first, { kind: "addOwner", key: addr(k), ...(i === 0 ? { ring: { prev: null, next: ring } } : {}) });
  return a;
}
/** What a bundler sizes callGasLimit from: the EntryPoint calling the account with the op's callData. */
/**
 * What an op's callGasLimit must cover: the EntryPoint calling the account with the op's callData,
 * estimated as a transaction LESS the transaction's own 21,000 and its calldata gas (4 per zero
 * byte, 16 per other), neither of which a userOp's call pays (calldata is in preVerificationGas).
 */
async function callGas(account: string, callData: string): Promise<bigint> {
  const g = BigInt(await f.call<string>("eth_estimateGas", [{ from: ENTRY_POINT_V07_ADDRESS, to: account, data: callData }]));
  const bytes = callData.slice(2).match(/../g) ?? [];
  const calldata = bytes.reduce((n, b) => n + (b === "00" ? 4n : 16n), 0n);
  return g - 21_000n - calldata;
}

t("the removal's flip sets the account key with the ring, and the next one moves it (epoch 1, then 2)", async () => {
  const env = forkEnv(f);
  const [k1, k2, k3, o1, o2] = keys(5) as [Uint8Array, Uint8Array, Uint8Array, Uint8Array, Uint8Array];
  const r0 = ref();
  const a = await account(env, k1, [k2, k3], r0);
  assert.deepEqual(await accountKeyOf(a), { key: `0x${"0".repeat(40)}`, epoch: 0n }, "never set");

  const r1 = ref();
  const first = await land(env, a, k1, { kind: "removeOwners", keys: [addr(k3)], ring: { prev: r0, next: r1 }, move: { ledger: FORK_LEDGER, key: addr(o1) } });
  assert.equal(first.state.ring, r1);
  assert.ok(!first.state.owners.includes(addr(k3)));
  assert.deepEqual(await accountKeyOf(a), { key: addr(o1), epoch: 1n });

  const r2 = ref();
  await land(env, a, k1, { kind: "removeOwners", keys: [addr(k2)], ring: { prev: r1, next: r2 }, move: { ledger: FORK_LEDGER, key: addr(o2) } });
  assert.deepEqual(await accountKeyOf(a), { key: addr(o2), epoch: 2n });
});

t("a key moved away from never returns: the whole op reverts - the owner stays, the ring stays, the key stays", async () => {
  const env = forkEnv(f);
  const [k1, k2, k3, o1, o2] = keys(5) as [Uint8Array, Uint8Array, Uint8Array, Uint8Array, Uint8Array];
  const r0 = ref();
  const a = await account(env, k1, [k2, k3], r0);
  const r1 = ref();
  await land(env, a, k1, { kind: "removeOwners", keys: [addr(k3)], ring: { prev: r0, next: r1 }, move: { ledger: FORK_LEDGER, key: addr(o1) } });
  const r2 = ref();
  await land(env, a, k1, { kind: "ring", ring: { prev: r1, next: r2 }, move: { ledger: FORK_LEDGER, key: addr(o2) } });

  const back = await prepare(env, a, k1, { kind: "removeOwners", keys: [addr(k2)], ring: { prev: r2, next: ref() }, move: { ledger: FORK_LEDGER, key: addr(o1) } });
  await assert.rejects(back.send(), SafeAccountChangedError);
  const s = await env.readState(a);
  assert.ok(s.owners.includes(addr(k2)), "the removal went with it");
  assert.equal(s.ring, r2, "the ring went with it");
  assert.deepEqual(await accountKeyOf(a), { key: addr(o2), epoch: 2n });
});

t("the first rotation records the outgoing key: it can never be set again, and the next rotation needs one call", async () => {
  const env = forkEnv(f);
  const [k1, k2, k3, o0, o1, o2] = keys(6) as [Uint8Array, Uint8Array, Uint8Array, Uint8Array, Uint8Array, Uint8Array];
  const r0 = ref();
  const a = await account(env, k1, [k2, k3], r0);
  const r1 = ref();
  await land(env, a, k1, { kind: "removeOwners", keys: [addr(k3)], ring: { prev: r0, next: r1 }, move: { ledger: FORK_LEDGER, key: addr(o1), recordFirst: addr(o0) } });
  assert.deepEqual(await accountKeyOf(a), { key: addr(o1), epoch: 2n }, "both calls ran, in order");
  const back = await prepare(env, a, k1, { kind: "ring", ring: { prev: r1, next: ref() }, move: { ledger: FORK_LEDGER, key: addr(o0) } });
  await assert.rejects(back.send(), SafeAccountChangedError, "the recorded outgoing key reverts");
  // A first call naming an older key reverts the whole op too: the app sends two calls only on a zero read.
  const again = await prepare(env, a, k1, { kind: "ring", ring: { prev: r1, next: ref() }, move: { ledger: FORK_LEDGER, key: addr(o2), recordFirst: addr(o0) } });
  await assert.rejects(again.send(), SafeAccountChangedError);
  assert.equal((await env.readState(a)).ring, r1);
  assert.deepEqual(await accountKeyOf(a), { key: addr(o1), epoch: 2n });
  await land(env, a, k1, { kind: "ring", ring: { prev: r1, next: ref() }, move: { ledger: FORK_LEDGER, key: addr(o2) } });
  assert.deepEqual(await accountKeyOf(a), { key: addr(o2), epoch: 3n });
});

t("a key set outside WoCo: the next removal sends one key and lands over it", async () => {
  const env = forkEnv(f);
  const [k1, k2, k3, foreign, o1] = keys(5) as [Uint8Array, Uint8Array, Uint8Array, Uint8Array, Uint8Array];
  const r0 = ref();
  const a = await account(env, k1, [k2, k3], r0);
  await f.execTx(a, k1, FORK_LEDGER, encodeFunctionData({ abi: LEDGER_ABI, functionName: "setAccountKey", args: [addr(foreign) as Hex] }));
  assert.deepEqual(await accountKeyOf(a), { key: addr(foreign), epoch: 1n });
  await land(env, a, k1, { kind: "removeOwners", keys: [addr(k3)], ring: { prev: r0, next: ref() }, move: { ledger: FORK_LEDGER, key: addr(o1) } });
  assert.deepEqual(await accountKeyOf(a), { key: addr(o1), epoch: 2n });
});

t("a stale ring reverts the key call with it", async () => {
  const env = forkEnv(f);
  const [k1, k2, k3, o0, o1] = keys(5) as [Uint8Array, Uint8Array, Uint8Array, Uint8Array, Uint8Array];
  const r0 = ref();
  const a = await account(env, k1, [k2, k3], r0);
  const p = await prepare(env, a, k1, { kind: "removeOwners", keys: [addr(k3)], ring: { prev: r0, next: ref() }, move: { ledger: FORK_LEDGER, key: addr(o1), recordFirst: addr(o0) } });
  const moved = ref();
  await f.execTx(a, k2, FORK_PINS.keyRing, encodeFunctionData({ abi: parseAbi(["function setRing(bytes32 prev, bytes32 next)"]), functionName: "setRing", args: [`0x${r0}`, `0x${moved}`] }));
  await assert.rejects(p.send(), SafeAccountChangedError);
  assert.deepEqual(await accountKeyOf(a), { key: "0x0000000000000000000000000000000000000000", epoch: 0n }, "neither key call ran");
  const s = await env.readState(a);
  assert.equal(s.ring, moved);
  assert.ok(s.owners.includes(addr(k3)), "the removal reverted too");
});

t("gas: a rotation's key calls inside a removal, against the self-pay call-gas ceiling", async (c) => {
  const env = forkEnv(f);
  const noLedger = { ...FORK_PINS, ledger2: null };
  const encFor = (a: string, pins = FORK_PINS) => (calls: Parameters<typeof encodeSafeAccountCall>[1]) => encodeSafeAccountCall(a, calls, pins);
  const move = { ledger: FORK_LEDGER, key: addr(randomKey()) };
  const first = { ...move, recordFirst: addr(randomKey()) };

  // WoCo's largest account: 10 passkeys, a ring.
  const signer = randomKey();
  const others = keys(9);
  const r0 = ref();
  const a = await account(env, signer, others, r0);
  const ring = { prev: r0, next: ref() };
  const owners = (await env.readState(a)).owners;
  const nine = others.map(addr);
  const one = [nine[0]!];
  const dr = await callGas(a, encFor(a, noLedger)(planRemoveOwners(owners, one, { ring })));
  const dor = await callGas(a, encFor(a)(planRemoveOwners(owners, one, { ring, move, pins: FORK_PINS })));
  const door = await callGas(a, encFor(a)(planRemoveOwners(owners, one, { ring, move: first, pins: FORK_PINS })));
  const nineDoor = await callGas(a, encFor(a)(planRemoveOwners(owners, nine, { ring, move: first, pins: FORK_PINS })));

  // The same with no ring yet (the ring's first slot is a fresh write).
  const b0 = randomKey();
  const b = safeAccountAddress(addr(b0));
  await f.deployAccount(addr(b0));
  const bOthers = keys(9);
  for (const k of bOthers) await land(env, b, b0, { kind: "addOwner", key: addr(k) });
  const bOwners = (await env.readState(b)).owners;
  const nineDoorFirstRing = await callGas(b, encFor(b)(planRemoveOwners(bOwners, bOthers.map(addr), { ring: { prev: null, next: ref() }, move: first, pins: FORK_PINS })));

  // An account grown outside WoCo to Safe's own limit (32), shrunk to one in one op.
  const d0 = randomKey();
  const d = safeAccountAddress(addr(d0));
  await f.deployAccount(addr(d0));
  const dOthers = keys(31);
  for (const k of dOthers) {
    await f.execTx(d, d0, d, encodeFunctionData({ abi: parseAbi(["function addOwnerWithThreshold(address owner, uint256 _threshold)"]), functionName: "addOwnerWithThreshold", args: [addr(k) as Hex, 1n] }));
  }
  const dOwners = (await env.readState(d)).owners;
  assert.equal(dOwners.length, 32);
  const all31 = await callGas(d, encFor(d)(planRemoveOwners(dOwners, dOthers.map(addr), { ring: { prev: null, next: ref() }, move: first, pins: FORK_PINS })));

  c.diagnostic(
    `call gas (eth_estimateGas from the EntryPoint, less 21k and calldata): DR ${dr}; DOR ${dor} (+${dor - dr}); DOOR ${door} (+${door - dr}); ` +
      `9 removals + OO + R ${nineDoor}; same, first ring ${nineDoorFirstRing}; 31 removals + OO + first ring ${all31}; ceiling ${SELF_PAY_CEILINGS.callGas}`,
  );
  // Audit-1286 build (Fable 12-06: 47.6k first key, 30.5k each later new key, plain calls). Every
  // removal and its rotation stay ONE op: never split by rule (selfpay.ts).
  assert.ok(door - dr < 100_000n, `two key calls the first time cost ${door - dr}`);
  assert.ok(nineDoorFirstRing * 2n < SELF_PAY_CEILINGS.callGas, `WoCo's largest rotation (${nineDoorFirstRing}) fits the ceiling twice`);
  assert.ok((all31 * 3n) / 2n < SELF_PAY_CEILINGS.callGas, `a 32-owner account shrinks in one op (${all31}) with half again to spare`);
});
