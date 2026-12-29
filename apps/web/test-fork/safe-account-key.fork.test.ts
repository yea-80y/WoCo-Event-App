/**
 * Ledger v3's account key through a REAL Safe op on a Base fork (5b4a): the removal's flip sets
 * the organiser key for every event at once, a key moved away from can never return (the whole op
 * reverts, ring and owners with it), and the call fits the self-pay call-gas ceiling.
 *
 * Needs the compiled ledger: `SAFE_FORK_LEDGER_ARTIFACT=<contracts>/out/WoCoTicketLedger.sol/WoCoTicketLedger.json`
 * (a forge artifact, kept so the test runs a ledger of its own at the pinned FORK_LEDGER). Skipped without it or without anvil. The ledger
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
import type { SafeCoOwnerHost } from "../src/lib/auth/safe-co-owner-flows.js";
import { SAFE_FLIP_HOLD_WAIT_MS, safeAccountKeyAtUnlock, safeAccountKeyMove, safeFlip, safeFlipHeld, safeFlipHoldIo } from "../src/lib/keyring/safe-keys.js";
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

const ZERO = `0x${"0".repeat(40)}`;
const keyCalls = (p: PreparedSafeOp) => p.calls.filter((c) => c.fn === "setAccountKey").map((c) => (c as { key: string }).key);
/** The env, its NEXT read only answered as a replica that has not seen the ledger's key (`zero`). */
function staleOnce(env: SafeAccountEnv): SafeAccountEnv {
  let stale = true;
  return {
    ...env,
    readState: async (a, floor) => {
      const s = await env.readState(a, floor);
      if (!stale) return s;
      stale = false;
      return { ...s, accountKey: { key: ZERO, epoch: 0n } };
    },
  };
}

t("5b4b: the plan reads the real ledger - zero records the outgoing key first (epoch 2), a set key is one call (epoch 3)", async () => {
  const env = forkEnv(f);
  const [k1, k2, k3, o0, o1, o2] = keys(6) as [Uint8Array, Uint8Array, Uint8Array, Uint8Array, Uint8Array, Uint8Array];
  const r0 = ref();
  const a = await account(env, k1, [k2, k3], r0);
  assert.deepEqual(await accountKeyOf(a), { key: ZERO, epoch: 0n }, "never set");
  assert.deepEqual((await env.readState(a)).accountKey, { key: ZERO, epoch: 0n }, "the account read carries the ledger's answer");

  const r1 = ref();
  const p1 = await prepare(env, a, k1, { kind: "removeOwners", keys: [addr(k3)], ring: { prev: r0, next: r1 }, move: { ledger: FORK_LEDGER, key: addr(o1), outgoing: addr(o0) } });
  assert.deepEqual(keyCalls(p1), [addr(o0), addr(o1)]);
  const first = await p1.send();
  assert.equal(first.state.ring, r1);
  assert.ok(!first.state.owners.includes(addr(k3)));
  assert.equal(first.accountKeyIssue, undefined, "read back at the planned epoch");
  assert.deepEqual(first.state.accountKey, { key: addr(o1), epoch: 2n });
  assert.deepEqual(await accountKeyOf(a), { key: addr(o1), epoch: 2n });

  const r2 = ref();
  const p2 = await prepare(env, a, k1, { kind: "removeOwners", keys: [addr(k2)], ring: { prev: r1, next: r2 }, move: { ledger: FORK_LEDGER, key: addr(o2), outgoing: addr(o1) } });
  assert.deepEqual(keyCalls(p2), [addr(o2)]);
  assert.equal((await p2.send()).accountKeyIssue, undefined);
  assert.deepEqual(await accountKeyOf(a), { key: addr(o2), epoch: 3n });
});

t("5b4b-1: the rotation's own entry (safeFlip) on a real Safe - key with the ring; the unlock check reads it back", async () => {
  const env = forkEnv(f);
  const [k1, k2, k3, o0, o1, o2] = keys(6) as [Uint8Array, Uint8Array, Uint8Array, Uint8Array, Uint8Array, Uint8Array];
  const r0 = ref();
  const a = await account(env, k1, [k2, k3], r0);
  const host: SafeCoOwnerHost = { account: () => a, signer: () => forkSigner(k1, a, env), lockedMessage: () => "locked", env: async () => env };
  assert.equal(await safeAccountKeyAtUnlock(host, addr(o0), r0), "quiet", "never set: nothing to say");

  const r1 = ref();
  const first = await safeFlip(host, [addr(k3)], { prev: r0, next: r1 }, safeAccountKeyMove(FORK_LEDGER, addr(o1), addr(o0)));
  assert.equal(first.accountKeyIssue, undefined);
  assert.ok(first.block > 0, "the block it landed in, for the server's read (rule 14)");
  assert.deepEqual(await accountKeyOf(a), { key: addr(o1), epoch: 2n }, "the outgoing key recorded first, then the new one");
  assert.equal(await safeAccountKeyAtUnlock(host, addr(o1), r1), "quiet", "this device's key");
  assert.equal(await safeAccountKeyAtUnlock(host, addr(o0), r1), "attention", "on the current ring, another key than its own: told, never moved");
  assert.equal(await safeAccountKeyAtUnlock(host, addr(o0), r0), "unknown", "a device still on the old ring: not judged until it catches up");

  const r2 = ref();
  await safeFlip(host, [addr(k2)], { prev: r1, next: r2 }, safeAccountKeyMove(FORK_LEDGER, addr(o2), addr(o1)));
  assert.deepEqual(await accountKeyOf(a), { key: addr(o2), epoch: 3n });
  const s = await env.readState(a);
  assert.deepEqual(s.owners, [addr(k1)]);
  assert.equal(s.ring, r2);

  // No ledger pinned: refused before anything is signed - the chain is untouched.
  const bare = forkEnv(f, { pins: { ...FORK_PINS, ledger2: null } });
  const [j1, j2] = keys(2) as [Uint8Array, Uint8Array];
  const rb = ref();
  const b = await account(env, j1, [j2], rb);
  const bareHost: SafeCoOwnerHost = { ...host, account: () => b, signer: () => forkSigner(j1, b, bare), env: async () => bare };
  await assert.rejects(safeFlip(bareHost, [addr(j2)], { prev: rb, next: ref() }, null), /no ledger/);
  const after = await env.readState(b);
  assert.deepEqual(after.owners.slice().sort(), [addr(j1), addr(j2)].sort());
  assert.equal(after.ring, rb);
});

t("5b4b-1b: a flip counts once the safe head holds it - held; reorged and re-included later, held; reorged for good, the passkey is back", async () => {
  const env = forkEnv(f);
  const [k1, k2, k3, k4, o0, o1, o2, o3] = keys(8) as [Uint8Array, Uint8Array, Uint8Array, Uint8Array, Uint8Array, Uint8Array, Uint8Array, Uint8Array];
  // The safe head past the stand-ins' install (anvil_setCode is not in the blocks before it): as on Base, where
  // the key ring and the ledger were there long before.
  await f.call("anvil_mine", ["0x28"]);
  const r0 = ref();
  const a = await account(env, k1, [k2, k3, k4], r0);
  const host: SafeCoOwnerHost = { account: () => a, signer: () => forkSigner(k1, a, env), lockedMessage: () => "locked", env: async () => env };
  // The wait's clock is a count; each look mines 4 blocks (anvil's safe head = latest less 32).
  let clock = 0;
  const io = safeFlipHoldIo(host, async () => assert.fail("only this removal's rings here"), {
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
      await f.call("anvil_mine", ["0x4"]);
    },
  });
  const head = async () => Number(await f.call<string>("eth_blockNumber"));
  const safeHead = async () => Number((await f.call<{ number: string }>("eth_getBlockByNumber", ["safe", false])).number);

  // 1. Held: right after the receipt the safe head is below the flip, on the old ring; the wait ends once it passes.
  await f.call("anvil_mine", ["0x28"]);
  const r1 = ref();
  const one = await safeFlip(host, [addr(k4)], { prev: r0, next: r1 }, safeAccountKeyMove(FORK_LEDGER, addr(o1), addr(o0)));
  const before = await env.readState(a, 0, "safe");
  assert.equal(before.block, await safeHead(), "one call gives the safe head's own block");
  assert.ok(before.block < one.block, `safe ${before.block} below the flip ${one.block}`);
  assert.equal(before.ring, r0, "the old ring at the safe head");
  assert.equal(await safeFlipHeld(io, { prev: r0, next: r1, gen: 2, block: one.block, going: [addr(k4)] }), "held");
  const held = await env.readState(a, 0, "safe");
  assert.ok(held.block >= one.block && held.ring === r1 && !held.owners.includes(addr(k4)));

  // 2. Reorged, then the same op included again in a later block (a dropped block's transaction can be sent again,
  //    by a node or the bundler): held, never "didn't finish". The safe head passes the old block on the old ring
  //    first, and the head's later block becomes the one waited for.
  //    (anvil_reorg cannot stage this: measured 12-06 on anvil 1.5.1, a storage slot first written in a dropped block
  //    survives it - a call at the block BEFORE the flip, clean until the reorg, then reverts KeyAlreadyUsed for the
  //    key the flip marked used, so the op can never land again. A snapshot taken before the flip has no such leak.)
  const r2 = ref();
  const snap = await f.call<string>("evm_snapshot");
  const two = await safeFlip(host, [addr(k3)], { prev: r1, next: r2 }, safeAccountKeyMove(FORK_LEDGER, addr(o2), addr(o1)));
  const b2 = await f.call<{ transactions: { from: string; to: string | null; input: string; gas: string }[] }>("eth_getBlockByNumber", [`0x${two.block.toString(16)}`, true]);
  const tx2 = b2.transactions.find((x) => x.to?.toLowerCase() === ENTRY_POINT_V07_ADDRESS.toLowerCase());
  assert.ok(tx2, "the flip's handleOps");
  await f.call("anvil_mine", ["0x8"]);
  assert.equal(await f.call("evm_revert", [snap]), true);
  const dropped = await env.readState(a);
  assert.equal(dropped.ring, r1, "reorged out at the head");
  assert.ok(dropped.owners.includes(addr(k3)));
  await f.call("anvil_mine", ["0x18"]);
  const again = await f.send(tx2.from, tx2.to!, tx2.input as Hex, { gas: Number(tx2.gas) });
  assert.ok(again.status && again.block > two.block + 20, `the same handleOps, later: ${again.block} after ${two.block}`);
  assert.equal((await env.readState(a)).ring, r2, "the head has the flip again");
  const reads: string[] = [];
  const watched: typeof io = { ...io, read: (tag, floor) => (reads.push(`${tag}@${floor}`), io.read(tag, floor)) };
  assert.equal(await safeFlipHeld(watched, { prev: r1, next: r2, gen: 3, block: two.block, going: [addr(k3)] }), "held");
  assert.ok(reads.includes(`latest@${two.block}`), `the safe head passed the old block on the old ring, and the head was asked: ${reads.join(" ")}`);
  const later = await env.readState(a, 0, "safe");
  assert.equal(later.ring, r2);
  assert.ok(later.block >= again.block, "held at the block it was put back in");

  // 3. Reorged for good: the head is back on the old ring and the removed passkey is an owner again - the state a
  //    device that had adopted the new keys could never remove it from (I-7). The wait says so instead of "removed".
  const r3 = ref();
  const three = await safeFlip(host, [addr(k2)], { prev: r2, next: r3 }, safeAccountKeyMove(FORK_LEDGER, addr(o3), addr(o2)));
  await f.call("anvil_mine", ["0x2"]);
  await f.call("anvil_reorg", [(await head()) - three.block + 1, []]);
  const gone = await env.readState(a);
  assert.equal(gone.ring, r2);
  assert.ok(gone.owners.includes(addr(k2)), "the removed passkey is an owner again");
  assert.deepEqual(await accountKeyOf(a), { key: addr(o2), epoch: 3n }, "and the events' key is the one it can derive");
  assert.equal(await safeFlipHeld(io, { prev: r2, next: r3, gen: 4, block: three.block, going: [addr(k2)] }), "reorged");
  assert.ok((await safeHead()) >= three.block, "judged only once the safe head was past the flip");

  // 4. An owner again can anchor our new ring itself (its reference was public at the head) and stay: the ring says
  //    "removed", the owner list at the same safe block does not - "still-listed", never held.
  const at = await f.execTx(a, k2, FORK_PINS.keyRing, encodeFunctionData({ abi: parseAbi(["function setRing(bytes32 prev, bytes32 next)"]), functionName: "setRing", args: [`0x${r2}`, `0x${r3}`] }));
  const anchored = await env.readState(a);
  assert.equal(anchored.ring, r3);
  assert.ok(anchored.owners.includes(addr(k2)));
  const started = clock;
  assert.equal(await safeFlipHeld(io, { prev: r2, next: r3, gen: 4, block: at, going: [addr(k2)] }), "still-listed");
  assert.ok(clock - started < SAFE_FLIP_HOLD_WAIT_MS / 2, `said once the safe head showed it, not at the cap: ${clock - started} ms`);
  const s4 = await env.readState(a, 0, "safe");
  assert.ok(s4.block >= at && s4.ring === r3 && s4.owners.includes(addr(k2)), "the safe head had both, and it was read");
});

t("a key moved away from never returns: the whole op reverts - the owner stays, the ring stays, the key stays", async () => {
  const env = forkEnv(f);
  const [k1, k2, k3, o0, o1, o2] = keys(6) as [Uint8Array, Uint8Array, Uint8Array, Uint8Array, Uint8Array, Uint8Array];
  const r0 = ref();
  const a = await account(env, k1, [k2, k3], r0);
  const r1 = ref();
  await land(env, a, k1, { kind: "removeOwners", keys: [addr(k3)], ring: { prev: r0, next: r1 }, move: { ledger: FORK_LEDGER, key: addr(o1), outgoing: addr(o0) } });
  const r2 = ref();
  await land(env, a, k1, { kind: "ring", ring: { prev: r1, next: r2 }, move: { ledger: FORK_LEDGER, key: addr(o2), outgoing: addr(o1) } });

  for (const old of [o1, o0]) {
    const back = await prepare(env, a, k1, { kind: "removeOwners", keys: [addr(k2)], ring: { prev: r2, next: ref() }, move: { ledger: FORK_LEDGER, key: addr(old), outgoing: addr(o2) } });
    await assert.rejects(back.send(), SafeAccountChangedError, "a key used before, the recorded outgoing one included");
  }
  const s = await env.readState(a);
  assert.ok(s.owners.includes(addr(k2)), "the removal went with it");
  assert.equal(s.ring, r2, "the ring went with it");
  assert.deepEqual(await accountKeyOf(a), { key: addr(o2), epoch: 3n });
});

t("5b4b: a replica that reads zero after a key was set - outgoing = the current key is a no-op and lands, reported; an older one reverts whole", async () => {
  const env = forkEnv(f);
  const [k1, k2, k3, o0, o1, o2, o3] = keys(7) as [Uint8Array, Uint8Array, Uint8Array, Uint8Array, Uint8Array, Uint8Array, Uint8Array];
  const r0 = ref();
  const a = await account(env, k1, [k2, k3], r0);
  const r1 = ref();
  await land(env, a, k1, { kind: "removeOwners", keys: [addr(k3)], ring: { prev: r0, next: r1 }, move: { ledger: FORK_LEDGER, key: addr(o1), outgoing: addr(o0) } });

  // The device's outgoing key IS the ledger's (the usual case): setAccountKey(current) changes nothing, the new key lands.
  const r2 = ref();
  const same = await prepare(staleOnce(env), a, k1, { kind: "ring", ring: { prev: r1, next: r2 }, move: { ledger: FORK_LEDGER, key: addr(o2), outgoing: addr(o1) } });
  assert.deepEqual(keyCalls(same), [addr(o1), addr(o2)], "two calls, planned from the stale zero");
  const r = await same.send();
  assert.deepEqual(await accountKeyOf(a), { key: addr(o2), epoch: 3n }, "the same key is a no-op: no epoch for it");
  assert.match(r.accountKeyIssue ?? "", /epoch/, "planned 2, read 3: reported, never repaired");

  // An older outgoing key: KeyAlreadyUsed reverts the whole op.
  const old = await prepare(staleOnce(env), a, k1, { kind: "ring", ring: { prev: r2, next: ref() }, move: { ledger: FORK_LEDGER, key: addr(o3), outgoing: addr(o0) } });
  await assert.rejects(old.send(), SafeAccountChangedError);
  assert.equal((await env.readState(a)).ring, r2);
  assert.deepEqual(await accountKeyOf(a), { key: addr(o2), epoch: 3n });
});

t("5b4b (Fable 14): a key set between plan and send - ours still lands; the read-back's epoch is off and REPORTED, nothing sent to repair it", async () => {
  const env = forkEnv(f);
  const [k1, k2, k3, o0, o1, foreign] = keys(6) as [Uint8Array, Uint8Array, Uint8Array, Uint8Array, Uint8Array, Uint8Array];
  const r0 = ref();
  const a = await account(env, k1, [k2, k3], r0);
  const r1 = ref();
  const p = await prepare(env, a, k1, { kind: "removeOwners", keys: [addr(k3)], ring: { prev: r0, next: r1 }, move: { ledger: FORK_LEDGER, key: addr(o1), outgoing: addr(o0) } });
  await f.execTx(a, k2, FORK_LEDGER, encodeFunctionData({ abi: LEDGER_ABI, functionName: "setAccountKey", args: [addr(foreign) as Hex] }));
  const before = f.sent.length;
  const r = await p.send();
  assert.equal(r.state.ring, r1, "the op landed");
  assert.deepEqual(await accountKeyOf(a), { key: addr(o1), epoch: 3n });
  assert.match(r.accountKeyIssue ?? "", /epoch reads 3, not 2/);
  assert.equal(f.sent.length - before, 1, "one op, no repair");
});

t("a key set outside WoCo: the next removal sends one key and lands over it", async () => {
  const env = forkEnv(f);
  const [k1, k2, k3, foreign, o0, o1] = keys(6) as [Uint8Array, Uint8Array, Uint8Array, Uint8Array, Uint8Array, Uint8Array];
  const r0 = ref();
  const a = await account(env, k1, [k2, k3], r0);
  await f.execTx(a, k1, FORK_LEDGER, encodeFunctionData({ abi: LEDGER_ABI, functionName: "setAccountKey", args: [addr(foreign) as Hex] }));
  assert.deepEqual(await accountKeyOf(a), { key: addr(foreign), epoch: 1n });
  const p = await prepare(env, a, k1, { kind: "removeOwners", keys: [addr(k3)], ring: { prev: r0, next: ref() }, move: { ledger: FORK_LEDGER, key: addr(o1), outgoing: addr(o0) } });
  assert.deepEqual(keyCalls(p), [addr(o1)], "the foreign key is not zero: one call, the outgoing key never sent");
  assert.equal((await p.send()).accountKeyIssue, undefined);
  assert.deepEqual(await accountKeyOf(a), { key: addr(o1), epoch: 2n });
});

t("a stale ring reverts the key call with it", async () => {
  const env = forkEnv(f);
  const [k1, k2, k3, o0, o1] = keys(5) as [Uint8Array, Uint8Array, Uint8Array, Uint8Array, Uint8Array];
  const r0 = ref();
  const a = await account(env, k1, [k2, k3], r0);
  const p = await prepare(env, a, k1, { kind: "removeOwners", keys: [addr(k3)], ring: { prev: r0, next: ref() }, move: { ledger: FORK_LEDGER, key: addr(o1), outgoing: addr(o0) } });
  assert.deepEqual(keyCalls(p), [addr(o0), addr(o1)]);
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
