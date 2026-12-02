/**
 * The Safe account pipeline (Phase 3, Fable consult rules 3-12, 16-18) against the in-memory
 * chain in fake-safe-chain.ts. The same behaviours against the real contracts on a Base fork:
 * apps/web/test-fork/safe-account.fork.test.ts.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { hexToBytes } from "@noble/hashes/utils.js";
import { safeAccountAddress, safeInitCode } from "@woco/shared/safe/account";
import { decodeSafeAccountCall, encodeSafeAccountCall, SAFE_SENTINEL } from "@woco/shared/safe/calls";
import type { HolderPins, HolderTypedData } from "@woco/shared/safe/message";
import { SafeShapeError } from "@woco/shared/safe/owner-read";
import { signSafeOp } from "@woco/shared/safe/safe-op";
import { SAFE_4337_MODULE_ADDRESS } from "@woco/shared/safe/stack";
import {
  appOwnerSigner,
  CLOCK_MESSAGE,
  isFinalOpFailure,
  NOT_ON_LIST,
  prepareSafeOp,
  readAccount,
  SafeAccountChangedError,
  SafeOpDeadError,
  SafeOpRefusedError,
  SafeOpUnknownError,
  SafeReadError,
  safeRingMembers,
  safeSignerFor,
  signAsHolder,
  type PreparedSafeOp,
  type SafeOwnerSigner,
} from "../src/lib/auth/safe-account.js";
import { FakeSafeChain, memoryMarks, PINS, TEST_LEDGER } from "./fake-safe-chain.js";

const K1 = hexToBytes("ac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80");
const K2 = hexToBytes("59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");
const K3 = hexToBytes("5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a");
const now0 = () => 1_800_000_000;
const signer = (key: Uint8Array, chain?: FakeSafeChain) => appOwnerSigner(key, PINS, chain ? () => chain.sim.timestamp : now0);
const S1 = signer(K1);
const S2 = signer(K2);
const S3 = signer(K3);
const ref = (n: number) => n.toString(16).padStart(64, "0");
const quiet = async <T>(f: () => Promise<T>): Promise<T> => {
  const w = console.warn;
  console.warn = () => {};
  try {
    return await f();
  } finally {
    console.warn = w;
  }
};

function chainWith(owners: string[] = [S1.address], init = {}) {
  const c = new FakeSafeChain(S1.address, { deployed: true, owners, ...init });
  return c;
}
async function op(p: Awaited<ReturnType<typeof prepareSafeOp>>): Promise<PreparedSafeOp> {
  assert.equal(p.kind, "op");
  return p as PreparedSafeOp;
}

test("undeployed: the first op carries initCode for the key that created the account, and deploys it", async () => {
  const c = new FakeSafeChain(S1.address);
  const p = await op(await prepareSafeOp(c.env(), c.account, signer(K1, c), { kind: "addOwner", key: S2.address, ring: { prev: null, next: ref(1) } }));
  assert.equal(p.op.initCode, safeInitCode(S1.address));
  assert.equal(p.op.nonce, 0n);
  const r = await p.send();
  assert.deepEqual([...r.state.owners].sort(), [S1.address, S2.address].sort());
  assert.equal(r.state.ring, ref(1));
  assert.deepEqual(r.shapeIssues, []);
  // Another key cannot deploy someone else's counterfactual account.
  const other = new FakeSafeChain(S1.address);
  await assert.rejects(prepareSafeOp(other.env(), other.account, signer(K2, other), { kind: "addOwner", key: S3.address }), SafeOpRefusedError);
  assert.equal(other.log.length, 0, "refused at planning, not left to the signer");
});

test("every op is planned against ONE read: owners in list order, the nonce, the ring", async () => {
  const c = chainWith([S3.address, S1.address, S2.address], { ring: ref(5), nonce: 7n });
  const p = await op(await prepareSafeOp(c.env(), c.account, signer(K1, c), { kind: "removeOwners", keys: [S1.address], ring: { prev: ref(5), next: ref(6) } }));
  assert.equal(p.op.nonce, 7n);
  assert.deepEqual(decodeSafeAccountCall(c.account, p.op.callData, PINS), [
    { fn: "removeOwner", prev: S3.address, owner: S1.address },
    { fn: "setRing", prev: `0x${ref(5)}`, next: `0x${ref(6)}` },
  ]);
  assert.deepEqual(p.calls.map((x) => x.fn), ["removeOwner", "setRing"]);
});

test("a ring that moved since the caller read it: account changed, nothing signed", async () => {
  const c = chainWith([S1.address, S2.address], { ring: ref(9) });
  await assert.rejects(
    prepareSafeOp(c.env(), c.account, signer(K1, c), { kind: "removeOwners", keys: [S2.address], ring: { prev: ref(5), next: ref(6) } }),
    SafeAccountChangedError,
  );
  assert.equal(c.log.length, 0, "no estimate, no sponsor");
});

test("limits (rule 9): threshold != 1 refuses everything; past ten owners refuses adds only", async () => {
  const two = chainWith([S1.address, S2.address], { threshold: 2 });
  await assert.rejects(prepareSafeOp(two.env(), two.account, signer(K1, two), { kind: "removeOwners", keys: [S2.address] }), SafeOpRefusedError);
  await assert.rejects(prepareSafeOp(two.env(), two.account, signer(K1, two), { kind: "addOwner", key: S3.address }), SafeOpRefusedError);
  const many = Array.from({ length: 11 }, (_, i) => `0x${(0x100 + i).toString(16).padStart(40, "0")}`);
  const big = chainWith([S1.address, ...many]);
  await assert.rejects(prepareSafeOp(big.env(), big.account, signer(K1, big), { kind: "addOwner", key: S3.address }), SafeOpRefusedError);
  const r = await (await op(await prepareSafeOp(big.env(), big.account, signer(K1, big), { kind: "removeOwners", keys: many.slice(0, 3) }))).send();
  assert.equal(r.state.owners.length, 9);
});

test("shape (rule 6): an extra module, handler or guard refuses an add and an upgrade; a removal proceeds and reports", async () => {
  for (const twist of [{ modules: ["0x" + "e".repeat(40)] }, { fallbackHandler: `0x${"0".repeat(63)}1` }, { guard: `0x${"0".repeat(63)}1` }]) {
    const c = chainWith([S1.address, S2.address]);
    Object.assign(c.sim, twist.modules ? { modules: [...c.sim.modules, ...twist.modules] } : twist);
    await assert.rejects(prepareSafeOp(c.env(), c.account, signer(K1, c), { kind: "addOwner", key: S3.address }), SafeOpRefusedError);
    await assert.rejects(prepareSafeOp(c.env(), c.account, signer(K1, c), { kind: "swapOwner", oldKey: S1.address, newKey: S3.address }), SafeOpRefusedError);
    const p = await op(await prepareSafeOp(c.env(), c.account, signer(K1, c), { kind: "removeOwners", keys: [S2.address] }));
    assert.ok(p.shapeIssues.length > 0);
    const r = await p.send();
    assert.ok(r.shapeIssues.length > 0, "reported after the op too");
    assert.deepEqual(r.state.owners, [S1.address]);
    // The upgrade from exactly [old], which would otherwise be planned: refused for the shape.
    const u = chainWith([S1.address]);
    Object.assign(u.sim, twist.modules ? { modules: [...u.sim.modules, ...twist.modules] } : twist);
    const e = await prepareSafeOp(u.env(), u.account, signer(K1, u), { kind: "swapOwner", oldKey: S1.address, newKey: S3.address }).catch((x) => x);
    assert.ok(e instanceof SafeOpRefusedError && /modules|handler|guard/.test(String(e.detail)), "the upgrade refuses for the shape");
  }
});

test("post-condition: a moved nonce with no receipt is 'done' only when the account is exactly as asked", async () => {
  const other = (c: FakeSafeChain, change: () => void) => {
    c.dropOnSend = true;
    const env = c.env();
    const read = env.readState;
    let moved = false;
    env.readState = async (a) => {
      if (c.log.some((x) => x.kind === "send") && !moved) {
        moved = true;
        change();
        c.sim.nonce++; // another device's op took the nonce
      }
      return read(a);
    };
    return env;
  };
  // The key went on, but the ring moved elsewhere.
  const a = chainWith([S1.address], { ring: ref(1) });
  const ea = other(a, () => {
    a.sim.owners.unshift(S2.address);
    a.sim.ring = ref(9);
  });
  const pa = await op(await prepareSafeOp(ea, a.account, signer(K1, a), { kind: "addOwner", key: S2.address, ring: { prev: ref(1), next: ref(2) } }));
  await assert.rejects(quiet(() => pa.send()), SafeAccountChangedError);
  // The passkey is on, but beside another owner: the upgrade is not landed (rule 12).
  const b = chainWith([S1.address]);
  const eb = other(b, () => (b.sim.owners = [S3.address, S2.address]));
  const pb = await op(await prepareSafeOp(eb, b.account, signer(K1, b), { kind: "swapOwner", oldKey: S1.address, newKey: S2.address }));
  await assert.rejects(quiet(() => pb.send()), SafeAccountChangedError);
  // The key is on, at threshold 2.
  const c = chainWith([S1.address]);
  const ec = other(c, () => {
    c.sim.owners.unshift(S2.address);
    c.sim.threshold = 2;
  });
  const pc = await op(await prepareSafeOp(ec, c.account, signer(K1, c), { kind: "addOwner", key: S2.address }));
  await assert.rejects(quiet(() => pc.send()), SafeAccountChangedError);
});

test("the cost cap counts the paymaster's gas, and allows exactly the cap", async () => {
  // (300k + 200k + 60k + 50k paymaster verification + 0 postOp) * 1e6 wei
  const cost = 610_000n * 1_000_000n;
  const c = chainWith();
  await assert.doesNotReject(prepareSafeOp(c.env({ maxOpCostWei: cost }), c.account, signer(K1, c), { kind: "addOwner", key: S2.address }));
  await assert.rejects(prepareSafeOp(c.env({ maxOpCostWei: cost - 1n }), c.account, signer(K1, c), { kind: "addOwner", key: S2.address }), SafeOpRefusedError);
});

test("clock (rule 7): validUntil = block + 180, validAfter 0; a device far behind the chain is told to check its clock", async () => {
  const c = chainWith();
  const p = await op(await prepareSafeOp(c.env(), c.account, signer(K1, c), { kind: "addOwner", key: S2.address }));
  assert.equal(p.op.validAfter, 0);
  assert.equal(p.op.validUntil, c.sim.timestamp + 180);
  await assert.rejects(prepareSafeOp(c.env({ now: () => c.sim.timestamp - 601 }), c.account, signer(K1, c), { kind: "addOwner", key: S2.address }), { message: CLOCK_MESSAGE });
  // A device ahead of the chain is fine: the chain's clock decides.
  const ahead = await op(await prepareSafeOp(c.env({ now: () => c.sim.timestamp + 5_000 }), c.account, signer(K1, c), { kind: "addOwner", key: S2.address }));
  assert.equal(ahead.op.validUntil, c.sim.timestamp + 180);
});

test("sponsorship (rule 10): pinned paymaster, >= 52 bytes, cost cap; the transport cannot steer the op", async () => {
  const intent = { kind: "addOwner", key: S2.address } as const;
  const c = chainWith();
  c.sponsorPaymaster = "0x00000000000000000000000000000000000bad00";
  await assert.rejects(prepareSafeOp(c.env(), c.account, signer(K1, c), intent), SafeOpRefusedError, "unpinned paymaster");
  const c2 = chainWith();
  await assert.rejects(prepareSafeOp(c2.env({ maxOpCostWei: 1n }), c2.account, signer(K1, c2), intent), SafeOpRefusedError, "over the cap");
  const c3 = chainWith();
  c3.gas = { ...c3.gas, maxPriorityFeePerGas: c3.gas.maxFeePerGas + 1n };
  await assert.rejects(prepareSafeOp(c3.env(), c3.account, signer(K1, c3), intent), SafeOpRefusedError, "priority above max");
  const c4 = chainWith();
  const env4 = c4.env();
  env4.transport = { ...env4.transport, sponsor: async () => ({ paymasterAndData: "0x" }) };
  await assert.rejects(prepareSafeOp(env4, c4.account, signer(K1, c4), intent), SafeOpRefusedError, "unsponsored outside the fork");
  env4.transport = { ...env4.transport, sponsor: async () => ({ paymasterAndData: `${c4.sponsorPaymaster}` }) };
  // (a bare 20-byte paymaster is short)
  const env5 = c4.env();
  env5.transport = { ...env5.transport, sponsor: async () => ({ paymasterAndData: "0x00000000000000000000000000000000000ba7e5" }) };
  await assert.rejects(prepareSafeOp(env5, c4.account, signer(K1, c4), intent), SafeOpRefusedError, "short paymasterAndData");
  // A transport answering with its own callData, nonce or sender is ignored: only gas + paymaster bytes are read.
  const c6 = chainWith();
  c6.sponsorExtra = { callData: "0xdeadbeef", nonce: 99n, sender: "0x" + "1".repeat(40), initCode: "0x1234" };
  const p = await op(await prepareSafeOp(c6.env(), c6.account, signer(K1, c6), intent));
  assert.equal(p.op.callData, encodeSafeAccountCall(c6.account, [{ fn: "addOwner", owner: S2.address }], PINS));
  assert.equal(p.op.nonce, 0n);
  assert.equal(p.op.safe, c6.account);
  assert.equal(p.op.initCode, "0x");
  // Bad gas numbers from a transport are refused, not signed.
  const c7 = chainWith();
  c7.gas = { ...c7.gas, callGasLimit: -1n };
  await assert.rejects(prepareSafeOp(c7.env(), c7.account, signer(K1, c7), intent), SafeOpRefusedError);
});

test("the signer: a signature that is not this key's is refused", async () => {
  const c = chainWith();
  const liar: SafeOwnerSigner = { address: S1.address, signSafeOp: async (o) => signSafeOp(o, 8453, K2) };
  await assert.rejects(prepareSafeOp(c.env(), c.account, liar, { kind: "addOwner", key: S3.address }), SafeOpRefusedError);
});

test("appOwnerSigner signs only allowlisted bytes, nonce key 0, validity within minutes, its own initCode", async () => {
  const c = chainWith();
  const p = await op(await prepareSafeOp(c.env(), c.account, signer(K1, c), { kind: "addOwner", key: S2.address }));
  const s = signer(K1, c);
  await assert.doesNotReject(s.signSafeOp(p.op));
  await assert.rejects(s.signSafeOp({ ...p.op, callData: `0x541d63c8${p.op.callData.slice(10)}` }), Error, "executeUserOpWithErrorString");
  await assert.rejects(s.signSafeOp({ ...p.op, nonce: 1n << 64n }), SafeOpRefusedError, "nonce key 1");
  await assert.rejects(s.signSafeOp({ ...p.op, validAfter: 1 }), SafeOpRefusedError, "a start time");
  await assert.rejects(s.signSafeOp({ ...p.op, validUntil: c.sim.timestamp + 3_600 }), SafeOpRefusedError, "an hour");
  await assert.rejects(s.signSafeOp({ ...p.op, validUntil: 0 }), SafeOpRefusedError, "no expiry");
  await assert.rejects(s.signSafeOp({ ...p.op, initCode: safeInitCode(S2.address) }), SafeOpRefusedError, "another key's account");
  await assert.rejects(signer(K2, c).signSafeOp({ ...p.op, initCode: safeInitCode(S1.address) }), SafeOpRefusedError);
});

test("rule 18: a success = false op is final and diagnosed by re-reading - done when the account is as asked, else changed", async () => {
  const c = chainWith([S1.address, S2.address]);
  const p = await op(await prepareSafeOp(c.env(), c.account, signer(K1, c), { kind: "removeOwners", keys: [S2.address] }));
  // Another tab removes S2 outside the EntryPoint (nonce unchanged): our removeOwner reverts GS205.
  c.sim.owners = [S1.address];
  const r = await quiet(() => p.send());
  assert.deepEqual(r.state.owners, [S1.address], "S2 is off, which is what was asked");
  assert.equal(c.sim.nonce, 1n, "the reverted op spent its nonce");
  assert.ok(c.refusals.includes("GS205"));
  await assert.rejects(p.send(), /sent once/);

  const d = chainWith([S1.address, S2.address], { ring: ref(1) });
  const q = await op(await prepareSafeOp(d.env(), d.account, signer(K1, d), { kind: "removeOwners", keys: [S2.address], ring: { prev: ref(1), next: ref(2) } }));
  d.sim.ring = ref(7); // the ring moved: StaleRing reverts the whole batch
  await assert.rejects(quiet(() => q.send()), SafeAccountChangedError);
  assert.deepEqual(d.sim.owners, [S1.address, S2.address]);
  assert.ok(d.refusals.includes("StaleRing"));
});

test("nonce binding: A reads, B's op lands first, A's op is AA25 and nothing of A's applies", async () => {
  const c = chainWith([S1.address, S2.address], { ring: ref(1) });
  const envA = c.env();
  const a = await op(await prepareSafeOp(envA, c.account, signer(K1, c), { kind: "addOwner", key: S3.address, ring: { prev: ref(1), next: ref(2) } }));
  const b = await op(await prepareSafeOp(c.env(), c.account, signer(K2, c), { kind: "ring", ring: { prev: ref(1), next: ref(3) } }));
  await b.send();
  await assert.rejects(quiet(() => a.send()), SafeAccountChangedError);
  assert.ok(c.refusals.some((r) => r.startsWith("AA25")));
  assert.ok(!c.sim.owners.includes(S3.address));
  assert.equal(c.sim.ring, ref(3));
});

test("outcome rule (rule 8): a send that failed but landed is found by its nonce; one that never lands is DEAD only past validUntil", async () => {
  const c = chainWith();
  c.sendThrows = true;
  c.hideReceipts = true;
  const p = await op(await prepareSafeOp(c.env(), c.account, signer(K1, c), { kind: "addOwner", key: S2.address }));
  const r = await quiet(() => p.send());
  assert.ok(r.state.owners.includes(S2.address), "landed despite the throw: the read-back decided");

  const d = chainWith();
  d.dropOnSend = true;
  d.sendThrows = true;
  const env = d.env();
  const times: number[] = [];
  env.sleep = async () => {
    times.push(d.sim.timestamp);
    d.advance(30);
  };
  const q = await op(await prepareSafeOp(env, d.account, signer(K1, d), { kind: "addOwner", key: S2.address }));
  await assert.rejects(quiet(() => q.send()), SafeOpDeadError);
  assert.ok(d.sim.timestamp > q.op.validUntil, "declared dead only once a block past validUntil showed the nonce unchanged");
  assert.ok(times.every((t) => t <= q.op.validUntil), "never before");
});

test("outcome rule: when no read answers, the op is UNKNOWN, never failed", async () => {
  const c = chainWith();
  c.dropOnSend = true;
  const env = c.env({ outcomeMaxWaitMs: 12_000 });
  const p = await op(await prepareSafeOp(env, c.account, signer(K1, c), { kind: "addOwner", key: S2.address }));
  env.readState = async () => {
    throw new Error("rpc down");
  };
  const e = await quiet(() => p.send()).catch((x) => x);
  assert.ok(e instanceof SafeOpUnknownError);
  assert.equal(isFinalOpFailure(e), false);
});

test("AA10: someone deploys the account first - the initCode op is final; a fresh prepare builds without initCode and lands", async () => {
  const c = new FakeSafeChain(S1.address);
  c.autoMine = false;
  const env = c.env();
  const p = await op(await prepareSafeOp(env, c.account, signer(K1, c), { kind: "addOwner", key: S2.address }));
  c.deploy();
  await assert.rejects(quiet(async () => {
    const sending = p.send();
    c.mine();
    return sending;
  }), SafeAccountChangedError);
  assert.ok(c.refusals.some((r) => r.startsWith("AA10")));
  c.autoMine = true;
  const again = await op(await prepareSafeOp(env, c.account, signer(K1, c), { kind: "addOwner", key: S2.address }));
  assert.equal(again.op.initCode, "0x");
  await again.send();
  assert.ok(c.sim.owners.includes(S2.address));
});

test("#510 floor and rule 17: no read older than a change this device saw, no 'no code' for an account it saw deployed", async () => {
  const c = chainWith();
  const marks = memoryMarks();
  const env = c.env({}, marks);
  await (await op(await prepareSafeOp(env, c.account, signer(K1, c), { kind: "addOwner", key: S2.address }))).send();
  const landed = marks.floor(c.account)!;
  c.readQueue.push({ ...c.state(), block: landed - 1, owners: [S1.address] });
  await assert.rejects(readAccount(env, c.account), SafeReadError);
  c.readQueue.push({ ...c.state(), deployed: false, owners: [], threshold: 0 , block: landed + 5 });
  await assert.rejects(readAccount(env, c.account), SafeReadError);
  assert.equal(await safeSignerFor(env, c.account, S1.address), S1.address);
});

test("who controls it (rule 17)", async () => {
  const fresh = new FakeSafeChain(S1.address);
  assert.equal(await safeSignerFor(fresh.env(), fresh.account, S1.address), null, "no code, and this key created it");
  assert.equal(await safeSignerFor(fresh.env(), fresh.account, S2.address), "error", "no code, another key: unprovable");
  const c = chainWith([S2.address, S1.address]);
  assert.equal(await safeSignerFor(c.env(), c.account, S2.address), S2.address);
  assert.equal(await safeSignerFor(c.env(), c.account, S3.address), NOT_ON_LIST);
  const raised = chainWith([S2.address, S1.address], { threshold: 2 });
  assert.equal(await safeSignerFor(raised.env(), raised.account, S1.address), NOT_ON_LIST, "threshold 2: no single key controls it");
  const down = chainWith();
  const env = down.env();
  env.readState = async () => {
    throw new Error("down");
  };
  assert.equal(await safeSignerFor(env, down.account, S1.address), "error");
  const weird = chainWith();
  const wenv = weird.env();
  wenv.readState = async () => {
    throw new SafeShapeError("not a Safe");
  };
  assert.equal(await safeSignerFor(wenv, weird.account, S1.address), "error");
  await assert.rejects(prepareSafeOp(wenv, weird.account, signer(K1, weird), { kind: "addOwner", key: S2.address }), SafeOpRefusedError);
  assert.deepEqual(await safeRingMembers(c.env(), c.account, S1.address), [S1.address, S2.address].sort());
  assert.deepEqual(await safeRingMembers(fresh.env(), fresh.account, S1.address), [S1.address]);
});

test("a new owner WoCo never adds (the module, a pinned contract, the account) is a SafeOpRefusedError, before any estimate", async () => {
  for (const bad of [SAFE_4337_MODULE_ADDRESS, PINS.keyRing, TEST_LEDGER]) {
    const c = chainWith();
    const e = await prepareSafeOp(c.env(), c.account, signer(K1, c), { kind: "addOwner", key: bad }).catch((x) => x);
    assert.ok(e instanceof SafeOpRefusedError, bad);
    assert.equal(c.log.length, 0);
  }
  const c = chainWith();
  await assert.rejects(prepareSafeOp(c.env(), c.account, signer(K1, c), { kind: "addOwner", key: c.account }), SafeOpRefusedError);
});

test("a key no longer on the account cannot plan anything", async () => {
  const c = chainWith([S2.address]);
  await assert.rejects(prepareSafeOp(c.env(), c.account, signer(K1, c), { kind: "removeOwners", keys: [S2.address] }), SafeAccountChangedError);
});

test("noops: adding a listed key, a swap already landed", async () => {
  const c = chainWith([S1.address, S2.address]);
  assert.equal((await prepareSafeOp(c.env(), c.account, signer(K1, c), { kind: "addOwner", key: S2.address })).kind, "noop");
  const u = chainWith([S2.address]);
  assert.equal((await prepareSafeOp(u.env(), u.account, signer(K2, u), { kind: "swapOwner", oldKey: S1.address, newKey: S2.address })).kind, "noop");
  assert.equal(c.log.length + u.log.length, 0);
});

test("organiser keys ride on the pinned ledger only", async () => {
  const c = chainWith([S1.address, S2.address], { ring: ref(1) });
  const move = { ledger: TEST_LEDGER, ids: [`0x${ref(7)}`], key: "0x00000000000000000000000000000000000000ee" };
  const r = await (await op(await prepareSafeOp(c.env(), c.account, signer(K1, c), { kind: "removeOwners", keys: [S2.address], ring: { prev: ref(1), next: ref(2) }, move }))).send();
  assert.equal(c.sim.organiserKeys.get(`0x${ref(7)}`), move.key);
  assert.deepEqual(r.state.owners, [S1.address]);
  await assert.rejects(prepareSafeOp(c.env(), c.account, signer(K1, c), { kind: "organiserKey", move: { ...move, ledger: "0x" + "9".repeat(40) } }), SafeOpRefusedError);
});

test("removing the last passkey is refused in words", async () => {
  const c = chainWith();
  await assert.rejects(prepareSafeOp(c.env(), c.account, signer(K1, c), { kind: "removeOwners", keys: [S1.address] }), /only passkey/);
});

test("holder signing (rule 16): refused before any read unless it is a registry statement; owners only", async () => {
  const pins: HolderPins = { registrar: "0x2812a3f1fe35c85a953248152ef41eed5dc9c12a", registry: "0x00d0054ca80d97014947ce97d58402ebed0946ee" };
  const typed: HolderTypedData = {
    domain: { name: "WoCo Names", version: "2", chainId: 8453, verifyingContract: pins.registry },
    types: { Release: [{ name: "name", type: "string" }, { name: "node", type: "bytes32" }, { name: "recordVersion", type: "uint64" }, { name: "expiration", type: "uint256" }] },
    message: { name: "alice.woco.eth", node: `0x${ref(1)}`, recordVersion: 1n, expiration: 1 },
  };
  const c = chainWith([S1.address, S2.address]);
  let reads = 0;
  const env = c.env();
  const read = env.readState;
  env.readState = async (a) => {
    reads++;
    return read(a);
  };
  await assert.rejects(signAsHolder(env, c.account, { ...typed, domain: { ...typed.domain, chainId: 42161 } }, K1, pins), /not the registry/);
  await assert.rejects(signAsHolder(env, c.account, typed, K1, null));
  assert.equal(reads, 0, "refused before reading or prompting");
  assert.match(await signAsHolder(env, c.account, typed, K2, pins), /^0x[0-9a-f]{130}$/);
  await assert.rejects(signAsHolder(env, c.account, typed, K3, pins), SafeAccountChangedError);
  const raised = chainWith([S1.address, S2.address], { threshold: 2 });
  await assert.rejects(signAsHolder(raised.env(), raised.account, typed, K1, pins), SafeOpRefusedError, "one owner's signature is not the account's at threshold 2");
  const fresh = new FakeSafeChain(S1.address);
  assert.ok((await signAsHolder(fresh.env(), fresh.account, typed, K1, pins)).endsWith("6492".repeat(16)));
  await assert.rejects(signAsHolder(fresh.env(), fresh.account, typed, K2, pins), /only with the key that created it/);
  assert.equal(safeAccountAddress(S1.address), fresh.account);
  void SAFE_SENTINEL;
});
