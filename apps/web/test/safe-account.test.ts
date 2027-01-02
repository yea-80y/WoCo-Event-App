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
import { SAFE_PAYMASTER_ADDRESS } from "@woco/shared/safe/sponsorship";
import {
  addRecordCanGo,
  appOwnerAddress,
  appOwnerSigner,
  CLOCK_MESSAGE,
  liveSafeDeviceMarks,
  NETWORK_BEHIND_MESSAGE,
  NOT_ON_LIST,
  SAFE_EXPIRY_MARGIN_SECS,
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
  tabSafeDeviceMarks,
  type PreparedSafeOp,
  type SafeOwnerSigner,
} from "../src/lib/auth/safe-account.js";
import { FakeSafeChain, memoryMarks, PINS, TEST_LEDGER } from "./fake-safe-chain.js";

const K1 = hexToBytes("ac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80");
const K2 = hexToBytes("59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");
const K3 = hexToBytes("5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a");
/** The app's signer for `key`, bound to `chain`'s account, its clock the chain's. */
const signer = (key: Uint8Array, chain: FakeSafeChain) => appOwnerSigner(key, chain.account, PINS, () => chain.sim.timestamp);
const S1 = { address: appOwnerAddress(K1) };
const S2 = { address: appOwnerAddress(K2) };
const S3 = { address: appOwnerAddress(K3) };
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
  const c = chainWith([S3.address, S1.address, S2.address], { ring: ref(5), nonce: 7n, accountKey: "0x00000000000000000000000000000000000000dd", accountKeyEpoch: 1 });
  const move = { ledger: TEST_LEDGER, key: "0x00000000000000000000000000000000000000ee", outgoing: "0x00000000000000000000000000000000000000dd" };
  const p = await op(await prepareSafeOp(c.env(), c.account, signer(K1, c), { kind: "removeOwners", keys: [S1.address], ring: { prev: ref(5), next: ref(6) }, move }));
  assert.equal(p.op.nonce, 7n);
  assert.deepEqual(decodeSafeAccountCall(c.account, p.op.callData, PINS), [
    { fn: "removeOwner", prev: S3.address, owner: S1.address },
    { fn: "setAccountKey", key: move.key },
    { fn: "setRing", prev: `0x${ref(5)}`, next: `0x${ref(6)}` },
  ]);
  assert.deepEqual(p.calls.map((x) => x.fn), ["removeOwner", "setAccountKey", "setRing"]);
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

test("the last slot (two doors PR 3): an ordinary add stops one short of ten, only an add that says so takes it", async () => {
  const at = (n: number) => chainWith([S1.address, ...Array.from({ length: n - 1 }, (_, i) => `0x${(0x200 + i).toString(16).padStart(40, "0")}`)]);
  const add = (c: FakeSafeChain, lastSlot?: true) => prepareSafeOp(c.env(), c.account, signer(K1, c), { kind: "addOwner", key: S3.address, ...(lastSlot ? { lastSlot } : {}) });
  assert.equal((await add(at(8))).kind, "op");
  const nine = at(9);
  await assert.rejects(add(nine), (e: unknown) => e instanceof SafeOpRefusedError && /as many ways in as it can hold/.test(e.message));
  assert.equal(nine.log.length, 0, "refused before anything is signed or sponsored");
  assert.equal((await add(at(9), true)).kind, "op");
  await assert.rejects(add(at(10), true), SafeOpRefusedError);
});

test("getting back in with a code (two doors PR 4) may bring an account to twelve ways in, and no further", async () => {
  const at = (n: number) => chainWith([S1.address, ...Array.from({ length: n - 1 }, (_, i) => `0x${(0x200 + i).toString(16).padStart(40, "0")}`)]);
  const add = (c: FakeSafeChain) => prepareSafeOp(c.env(), c.account, signer(K1, c), { kind: "addOwner", key: S3.address, recovery: true });
  for (const n of [1, 9, 10, 11]) assert.equal((await add(at(n))).kind, "op", `${n} ways in`);
  const full = at(12);
  await assert.rejects(add(full), SafeOpRefusedError);
  assert.equal(full.log.length, 0, "refused before anything is signed or sponsored");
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
  // A device ahead of the chain is fine within minutes: the chain's clock decides.
  const ahead = await op(await prepareSafeOp(c.env({ now: () => c.sim.timestamp + 779 }), c.account, signer(K1, c), { kind: "addOwner", key: S2.address }));
  assert.equal(ahead.op.validUntil, c.sim.timestamp + 180);
  // A head 13 minutes old (a stalled sequencer, a lagging replica, a clock far ahead): the
  // network is blamed, not the device, and nothing is asked of the sponsor.
  const before = c.log.length;
  await assert.rejects(prepareSafeOp(c.env({ now: () => c.sim.timestamp + 780 }), c.account, signer(K1, c), { kind: "addOwner", key: S2.address }), { message: NETWORK_BEHIND_MESSAGE });
  assert.equal(c.log.length, before);
});

test("the app's signer: one account, no start time, an end within minutes - the network blamed for an old one", async () => {
  const c = chainWith();
  const p = await op(await prepareSafeOp(c.env(), c.account, signer(K1, c), { kind: "addOwner", key: S2.address }));
  const t = c.sim.timestamp;
  const at = (now: number) => appOwnerSigner(K1, c.account, PINS, () => now);
  await assert.doesNotReject(at(t).signSafeOp(p.op));
  // Bound to ONE account: another Safe this key also owns is refused. A ring move's callData
  // names no account (it calls the key ring), so only the account check stops it.
  const other = new FakeSafeChain(S2.address, { deployed: true, owners: [S1.address], ring: ref(1) });
  const theirs = await op(await prepareSafeOp(other.env(), other.account, appOwnerSigner(K1, other.account, PINS, () => other.sim.timestamp), { kind: "ring", ring: { prev: ref(1), next: ref(2) } }));
  await assert.rejects(at(other.sim.timestamp).signSafeOp(theirs.op), { message: /isn't an account WoCo can change/ }, "an op for another account");
  await assert.rejects(at(t).signSafeOp({ ...p.op, validAfter: 1 }), SafeOpRefusedError);
  await assert.rejects(at(t).signSafeOp({ ...p.op, nonce: 1n << 64n }), SafeOpRefusedError);
  await assert.rejects(at(p.op.validUntil - 601 - 180).signSafeOp(p.op), { message: CLOCK_MESSAGE }, "an end too far ahead of this clock");
  await assert.rejects(at(p.op.validUntil + 600).signSafeOp(p.op), { message: NETWORK_BEHIND_MESSAGE }, "an end already past");
  await assert.doesNotReject(at(p.op.validUntil + 599).signSafeOp(p.op));
  await assert.rejects(at(t).signSafeOp({ ...p.op, callData: "0xdeadbeef" }), SafeOpRefusedError, "the allowlist, as the one refusal type");
  assert.throws(() => appOwnerSigner(K1, "nope", PINS, () => t));
});

test("sponsorship (Phase 4 rule 21): Pimlico's paymaster only in its one exact shape", async () => {
  const intent = { kind: "addOwner", key: S2.address } as const;
  const t6 = (n: number) => n.toString(16).padStart(12, "0");
  const pimlico = (o: { mode?: string; until?: number; extra?: string } = {}) =>
    `${SAFE_PAYMASTER_ADDRESS}${(40_000).toString(16).padStart(32, "0")}${"1".padStart(32, "0")}${o.mode ?? "00"}${t6(o.until ?? 2_000_000_000)}${t6(0)}${"ab".repeat(64)}1b${o.extra ?? ""}`;
  const withPad = (pad: string) => {
    const c = chainWith();
    const env = c.env({ paymasters: [SAFE_PAYMASTER_ADDRESS] });
    env.transport = { ...env.transport, sponsor: async () => ({ paymasterAndData: pad }) };
    return prepareSafeOp(env, c.account, signer(K1, c), intent);
  };
  const p = await op(await withPad(pimlico()));
  assert.equal(p.op.paymasterAndData, pimlico());
  await assert.rejects(withPad(pimlico().slice(0, 2 + 52 * 2)), SafeOpRefusedError, "the bare form is the fakes' only");
  await assert.rejects(withPad(pimlico({ extra: "00" })), SafeOpRefusedError, "131 bytes");
  await assert.rejects(withPad(pimlico({ mode: "02" })), SafeOpRefusedError, "ERC-20 mode");
  await assert.rejects(withPad(pimlico({ until: 0 })), SafeOpRefusedError, "no expiry");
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
  const move = { ledger: TEST_LEDGER, key: "0x00000000000000000000000000000000000000ee", outgoing: "0x00000000000000000000000000000000000000dd" };
  const q = await op(await prepareSafeOp(d.env(), d.account, signer(K1, d), { kind: "removeOwners", keys: [S2.address], ring: { prev: ref(1), next: ref(2) }, move }));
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
  const e = await quiet(() => q.send()).catch((x) => x);
  assert.ok(e instanceof SafeOpDeadError);
  assert.ok(d.sim.timestamp > q.op.validUntil + SAFE_EXPIRY_MARGIN_SECS, "declared dead only once a block past validUntil + margin showed the nonce unchanged");
  assert.ok(times.every((t) => t <= q.op.validUntil + SAFE_EXPIRY_MARGIN_SECS), "never before");
  assert.equal(addRecordCanGo(e, S2.address), true, "final, and the read shows the key off: its record may go");

  // Inside the margin (a block a few seconds past validUntil): not dead yet - a reorg of Base's
  // unsafe head could still include the op.
  const m = chainWith();
  m.dropOnSend = true;
  const menv = m.env({ outcomeMaxWaitMs: 8_000 });
  const mq = await op(await prepareSafeOp(menv, m.account, signer(K1, m), { kind: "addOwner", key: S2.address }));
  menv.sleep = async () => {
    m.sim.timestamp = mq.op.validUntil + SAFE_EXPIRY_MARGIN_SECS;
  };
  await assert.rejects(quiet(() => mq.send()), SafeOpUnknownError);
});

test("a failed send: the receipt is still asked for, with the env's wait, before the nonce is polled (5a sign-off Q6)", async () => {
  // The op arrived and landed, but the answer to the send was lost.
  const c = chainWith();
  c.sendThrows = true;
  const env = c.env({ receiptTimeoutMs: 12_345 });
  const asked: number[] = [];
  const t = env.transport;
  env.transport = { ...t, receipt: (h, ms, since) => (asked.push(ms), t.receipt(h, ms, since)) };
  let reads = 0;
  const read = env.readState;
  env.readState = (a) => (reads++, read(a));
  const p = await op(await prepareSafeOp(env, c.account, signer(K1, c), { kind: "addOwner", key: S2.address }));
  const r = await quiet(() => p.send());
  assert.deepEqual(asked, [12_345], "once, with the env's wait");
  assert.equal(reads, 2, "the plan read and the read-back: the nonce was never polled");
  assert.equal(r.block, c.receipts.get(p.userOpHash)!.block, "the block is the receipt's");
  assert.ok(r.state.owners.includes(S2.address));
});

test("a receipt read that throws is no receipt: the nonce decides", async () => {
  const c = chainWith();
  const env = c.env();
  env.transport = {
    ...env.transport,
    receipt: async () => {
      throw new Error("indexer down");
    },
  };
  const p = await op(await prepareSafeOp(env, c.account, signer(K1, c), { kind: "addOwner", key: S2.address }));
  const r = await quiet(() => p.send());
  assert.ok(r.state.owners.includes(S2.address));
});

test("the transport is read once per op: estimate, sponsor, the checks, send and receipt all use that one (4c note d)", async () => {
  const c = chainWith();
  const env = c.env();
  const t = env.transport;
  const other = { ...t, sponsor: async () => assert.fail("a second transport was read"), send: async () => assert.fail("a second transport was read") };
  let reads = 0;
  Object.defineProperty(env, "transport", {
    get: () => (reads++ === 0 ? t : other),
    configurable: true,
  });
  const p = await op(await prepareSafeOp(env, c.account, signer(K1, c), { kind: "addOwner", key: S2.address }));
  await p.send();
  assert.equal(reads, 1);
  assert.equal(p.payer, "sponsor");
});

test("tab marks: one per tab, so a browser that refuses storage keeps its floor across envs (Phase 3 delta)", () => {
  const g = globalThis as unknown as { localStorage?: unknown };
  const had = g.localStorage;
  g.localStorage = {
    getItem: () => {
      throw new Error("denied");
    },
    setItem: () => {
      throw new Error("denied");
    },
  };
  try {
    const A = "0x00000000000000000000000000000000000000ab";
    assert.equal(tabSafeDeviceMarks(), tabSafeDeviceMarks());
    tabSafeDeviceMarks().raiseFloor(A, 77);
    tabSafeDeviceMarks().markDeployed(A);
    assert.equal(tabSafeDeviceMarks().floor(A), 77);
    assert.equal(tabSafeDeviceMarks().seenDeployed(A), true);
    assert.notEqual(liveSafeDeviceMarks(), liveSafeDeviceMarks(), "the plain constructor still makes a fresh one (tests)");
    assert.equal(liveSafeDeviceMarks().floor(A), null, "a fresh instance has no memory when storage is refused");
  } finally {
    g.localStorage = had;
  }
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
  assert.equal(addRecordCanGo(e, S2.address), false);
});

test("outcome rule: a malformed answer after the send is asked for again, and is never a refusal", async () => {
  // `bad`: how many reads after the send answer with something that is no account.
  const sendWith = async (bad: number, error: () => Error) => {
    const c = chainWith();
    const env = c.env({ pollMs: 1 });
    const p = await op(await prepareSafeOp(env, c.account, signer(K1, c), { kind: "addOwner", key: S2.address }));
    const read = env.readState;
    let left = bad;
    let reads = 0;
    env.readState = async (...a) => {
      reads++;
      if (left-- > 0) throw error();
      return read(...a);
    };
    const result = await quiet(() => p.send()).catch((x) => x);
    assert.ok(c.sim.owners.includes(S2.address), "the change landed");
    return { result, reads };
  };
  const shape = () => new SafeShapeError("the answer is larger than any account state");
  const once = await sendWith(1, shape);
  assert.ok(once.result.state.owners.includes(S2.address), "one bad answer costs a second read, not the result");
  for (const error of [shape, () => new Error("rpc down")]) {
    const { result, reads } = await sendWith(Infinity, error);
    assert.ok(result instanceof SafeOpUnknownError, String(result));
    assert.match(result.detail, /read-back: ./);
    assert.equal(reads, 5, "a few times, then said");
    assert.doesNotMatch(result.message, /nothing was changed/i);
  }
});

test("the device floor rises only to a block a chain read reached: a transport's block cannot lock reads out", async () => {
  const c = chainWith();
  const env = c.env({ pollMs: 1 });
  // The transport's receipt names a block far past the chain.
  env.transport = { ...env.transport, receipt: async () => ({ success: true, block: c.sim.block + 1_000_000 }) };
  const p = await op(await prepareSafeOp(env, c.account, signer(K1, c), { kind: "addOwner", key: S2.address }));
  await assert.rejects(quiet(() => p.send()), SafeOpUnknownError, "no read reaches that block");
  assert.ok((env.marks.floor(c.account) ?? 0) <= c.sim.block, "the floor never took the transport's word");
  await assert.doesNotReject(readAccount(env, c.account), "later reads still work");
  // A true landing raises it to the receipt's block once a read reached it.
  const g = chainWith();
  const genv = g.env();
  await (await op(await prepareSafeOp(genv, g.account, signer(K1, g), { kind: "addOwner", key: S2.address }))).send();
  assert.equal(genv.marks.floor(g.account), g.sim.block);
});

test("live marks: Base's own slots, monotonic, a foreign value ignored", () => {
  const mem = new Map<string, string>();
  const g = globalThis as unknown as { localStorage?: unknown };
  const had = g.localStorage;
  g.localStorage = { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => void mem.set(k, v) };
  try {
    const A = "0x00000000000000000000000000000000000000aa";
    mem.set(`woco:recovery:landing-block:${A}`, "999999"); // the Kernel's (Arbitrum) slot: not read
    const marks = liveSafeDeviceMarks();
    assert.equal(marks.floor(A), null);
    marks.raiseFloor(A, 50);
    marks.raiseFloor(A.toUpperCase().replace("0X", "0x"), 40);
    assert.equal(marks.floor(A), 50);
    assert.equal(mem.get(`woco:safe:8453:landing-block:${A}`), "50");
    mem.set(`woco:safe:8453:landing-block:${A}`, "junk");
    assert.equal(marks.floor(A), 50, "the tab still remembers");
    assert.equal(liveSafeDeviceMarks().floor(A), null, "a foreign value is no bound");
    marks.markDeployed(A);
    assert.equal(liveSafeDeviceMarks().seenDeployed(A), true);
  } finally {
    g.localStorage = had;
  }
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

test("noops: adding a listed key; a swap or own removal already landed, resumed with the key it took off", async () => {
  const c = chainWith([S1.address, S2.address]);
  assert.equal((await prepareSafeOp(c.env(), c.account, signer(K1, c), { kind: "addOwner", key: S2.address })).kind, "noop");
  // The upgrade resumes with the EMAIL signer (K1), no longer an owner.
  const u = chainWith([S2.address]);
  assert.equal((await prepareSafeOp(u.env(), u.account, signer(K1, u), { kind: "swapOwner", oldKey: S1.address, newKey: S2.address })).kind, "noop");
  // The own-passkey removal resumes with the removed key.
  assert.equal((await prepareSafeOp(u.env(), u.account, signer(K1, u), { kind: "removeOwners", keys: [S1.address] })).kind, "noop");
  // But a removal that also moves the ring still needs a signer on the list.
  await assert.rejects(prepareSafeOp(u.env(), u.account, signer(K1, u), { kind: "removeOwners", keys: [S1.address], ring: { prev: null, next: ref(2) } }), SafeAccountChangedError);
  assert.equal(c.log.length + u.log.length, 0);
});

test("add with a ring, the key already listed: the ring still moves (as a removal's does)", async () => {
  const c = chainWith([S1.address, S2.address], { ring: ref(1) });
  const p = await op(await prepareSafeOp(c.env(), c.account, signer(K1, c), { kind: "addOwner", key: S2.address, ring: { prev: ref(1), next: ref(2) } }));
  assert.deepEqual(p.calls.map((x) => x.fn), ["setRing"]);
  const r = await p.send();
  assert.equal(r.state.ring, ref(2));
  assert.deepEqual([...r.state.owners].sort(), [S1.address, S2.address].sort());
});

test("the account key rides on the pinned ledger only, in the removal's own op", async () => {
  const c = chainWith([S1.address, S2.address], { ring: ref(1) });
  const move = { ledger: TEST_LEDGER, key: "0x00000000000000000000000000000000000000ee", outgoing: "0x00000000000000000000000000000000000000dd" };
  const r = await (await op(await prepareSafeOp(c.env(), c.account, signer(K1, c), { kind: "removeOwners", keys: [S2.address], ring: { prev: ref(1), next: ref(2) }, move }))).send();
  assert.equal(c.sim.accountKey, move.key);
  assert.equal(c.sim.accountKeyEpoch, 2, "from zero: the outgoing key recorded, then the new one");
  assert.equal(c.sim.ring, ref(2));
  assert.deepEqual(r.state.owners, [S1.address]);
  const elsewhere = { ledger: "0x" + "9".repeat(40), key: "0x00000000000000000000000000000000000000ef", outgoing: move.key };
  await assert.rejects(prepareSafeOp(c.env(), c.account, signer(K1, c), { kind: "ring", ring: { prev: ref(2), next: ref(3) }, move: elsewhere }), SafeOpRefusedError);
  // A rotation with no removal: the key is planned against the account as read, never one of its passkeys.
  const owner = { ledger: TEST_LEDGER, key: S1.address, outgoing: move.key };
  await assert.rejects(prepareSafeOp(c.env(), c.account, signer(K1, c), { kind: "ring", ring: { prev: ref(2), next: ref(3) }, move: owner }), SafeOpRefusedError);
  const next = { ledger: TEST_LEDGER, key: "0x00000000000000000000000000000000000000ef", outgoing: move.key };
  await (await op(await prepareSafeOp(c.env(), c.account, signer(K1, c), { kind: "ring", ring: { prev: ref(2), next: ref(3) }, move: next }))).send();
  assert.equal(c.sim.accountKey, next.key);
  assert.equal(c.sim.accountKeyEpoch, 3);
  assert.equal(c.sim.ring, ref(3));
  // Keys already off and no ring: the key is refused, never dropped in silence (Fable 5b4a sign-off 1).
  await assert.rejects(prepareSafeOp(c.env(), c.account, signer(K1, c), { kind: "removeOwners", keys: [S2.address], move: next }), SafeOpRefusedError);
});

test("a returning account key reverts the whole removal: owners, ring and key as they were", async () => {
  const c = chainWith([S1.address, S2.address], { ring: ref(1), accountKey: "0x00000000000000000000000000000000000000ee", accountKeyEpoch: 2, usedAccountKeys: ["0x00000000000000000000000000000000000000dd", "0x00000000000000000000000000000000000000ee"] });
  const back = { ledger: TEST_LEDGER, key: "0x00000000000000000000000000000000000000dd", outgoing: "0x00000000000000000000000000000000000000ee" };
  const p = await op(await prepareSafeOp(c.env(), c.account, signer(K1, c), { kind: "removeOwners", keys: [S2.address], ring: { prev: ref(1), next: ref(2) }, move: back }));
  await assert.rejects(quiet(() => p.send()), SafeAccountChangedError);
  assert.ok(c.refusals.includes("KeyAlreadyUsed"));
  assert.deepEqual(c.sim.owners, [S1.address, S2.address]);
  assert.equal(c.sim.ring, ref(1));
  assert.equal(c.sim.accountKey, "0x00000000000000000000000000000000000000ee");
  assert.equal(c.sim.accountKeyEpoch, 2);
});

// ── 5b4b: the outgoing key recorded first is decided from the plan's OWN read, never by the caller ──

const ZERO = `0x${"0".repeat(40)}`;
const OUT = "0x00000000000000000000000000000000000000dd";
const NEW = "0x00000000000000000000000000000000000000ee";
const FOREIGN = "0x00000000000000000000000000000000000000fa";
const keyMove = { ledger: TEST_LEDGER, key: NEW, outgoing: OUT };

test("Fable 13: a rotation with the pin set never flips without the key call; key zero sends two, anything else one", async () => {
  const cases: { read: Partial<Parameters<typeof chainWith>[1]>; keys: string[]; epoch: number }[] = [
    { read: {}, keys: [OUT, NEW], epoch: 2 },
    { read: { accountKey: OUT, accountKeyEpoch: 1, usedAccountKeys: [OUT] }, keys: [NEW], epoch: 2 },
    { read: { accountKey: FOREIGN, accountKeyEpoch: 4, usedAccountKeys: [FOREIGN] }, keys: [NEW], epoch: 5 },
  ];
  for (const { read, keys, epoch } of cases) {
    for (const intent of [
      { kind: "removeOwners", keys: [S2.address], ring: { prev: ref(1), next: ref(2) }, move: keyMove },
      { kind: "ring", ring: { prev: ref(1), next: ref(2) }, move: keyMove },
    ] as const) {
      const c = chainWith([S1.address, S2.address], { ring: ref(1), ...read, usedAccountKeys: [...(read.usedAccountKeys ?? [])] });
      const p = await op(await prepareSafeOp(c.env(), c.account, signer(K1, c), intent));
      const sent = p.calls.filter((x) => x.fn === "setAccountKey").map((x) => (x as { key: string }).key);
      assert.deepEqual(sent, keys, `${intent.kind}, key ${read.accountKey ?? "zero"}`);
      assert.equal(p.calls.at(-1)?.fn, "setRing", "the key never travels without the ring, and before it");
      const r = await p.send();
      assert.equal(c.sim.accountKey, NEW);
      assert.equal(c.sim.accountKeyEpoch, epoch);
      assert.equal(r.accountKeyIssue, undefined, "read back as planned");
    }
  }
});

test("a move planned on a read that did not include the ledger is refused: nothing signed, nothing asked", async () => {
  const c = chainWith([S1.address, S2.address], { ring: ref(1) });
  const env = c.env();
  const read = env.readState;
  env.readState = async (a, f) => ({ ...(await read(a, f)), accountKey: null });
  await assert.rejects(
    prepareSafeOp(env, c.account, signer(K1, c), { kind: "removeOwners", keys: [S2.address], ring: { prev: ref(1), next: ref(2) }, move: keyMove }),
    SafeOpRefusedError,
  );
  assert.equal(c.log.length, 0);
  // Without a move the ledger is not needed.
  await (await op(await prepareSafeOp(env, c.account, signer(K1, c), { kind: "ring", ring: { prev: ref(1), next: ref(2) } }))).send();
});

test("Fable 14: the read-back is the new key at the planned epoch; another key or delta is reported, not repaired", async () => {
  // Someone set the key outside the EntryPoint while the op was in flight: ours still lands, the epoch is off by one.
  const c = chainWith([S1.address, S2.address], { ring: ref(1), accountKey: OUT, accountKeyEpoch: 1, usedAccountKeys: [OUT] });
  const env = c.env();
  const t = env.transport;
  env.transport = {
    ...t,
    send: async (o, s) => {
      Object.assign(c.sim, { accountKey: FOREIGN, accountKeyEpoch: c.sim.accountKeyEpoch + 1, usedAccountKeys: [...c.sim.usedAccountKeys, FOREIGN] });
      return t.send(o, s);
    },
  } as typeof t;
  const r = await (await op(await prepareSafeOp(env, c.account, signer(K1, c), { kind: "ring", ring: { prev: ref(1), next: ref(2) }, move: keyMove }))).send();
  assert.equal(r.state.ring, ref(2), "the op landed and resolves");
  assert.match(r.accountKeyIssue ?? "", /epoch/);
  assert.equal(c.log.filter((e) => e.kind === "send").length, 1, "nothing sent to repair it");

  // Changed again after it landed: the key itself is not ours.
  const d = chainWith([S1.address, S2.address], { ring: ref(1) });
  const envD = d.env();
  const read = envD.readState;
  let reads = 0;
  envD.readState = async (a, f) => {
    const s = await read(a, f);
    return ++reads > 1 && s.accountKey ? { ...s, accountKey: { key: FOREIGN, epoch: s.accountKey.epoch + 1n } } : s;
  };
  const r2 = await (await op(await prepareSafeOp(envD, d.account, signer(K1, d), { kind: "ring", ring: { prev: ref(1), next: ref(2) }, move: keyMove }))).send();
  assert.match(r2.accountKeyIssue ?? "", /key/);

  // The read after the op came back without the ledger's answer: unverified is reported, never taken as fine.
  const g = chainWith([S1.address, S2.address], { ring: ref(1) });
  const envG = g.env();
  const readG = envG.readState;
  let readsG = 0;
  envG.readState = async (a, f) => {
    const s = await readG(a, f);
    return ++readsG > 1 ? { ...s, accountKey: null } : s;
  };
  const rG = await (await op(await prepareSafeOp(envG, g.account, signer(K1, g), { kind: "ring", ring: { prev: ref(1), next: ref(2) }, move: keyMove }))).send();
  assert.equal(rG.state.ring, ref(2));
  assert.equal(rG.accountKeyIssue, "the account key was not read back");

  // No key in the op: nothing to report.
  const e = chainWith([S1.address, S2.address], { ring: ref(1) });
  const r3 = await (await op(await prepareSafeOp(e.env(), e.account, signer(K1, e), { kind: "ring", ring: { prev: ref(1), next: ref(2) } }))).send();
  assert.equal("accountKeyIssue" in r3, false);
});

test("removing the last passkey is refused in words", async () => {
  const c = chainWith();
  await assert.rejects(prepareSafeOp(c.env(), c.account, signer(K1, c), { kind: "removeOwners", keys: [S1.address] }), /only way into the account/);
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
