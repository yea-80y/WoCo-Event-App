/**
 * Putting a recovery code on an account (two doors PR 3): the order, every place it stops, and what it says then. The
 * change itself runs through the live wiring against the in-memory chain.
 *
 * MUTATIONS these catch: a refusal moved to after the code is made; the confirm after the window; a passkey-record
 * conflict that carries on (T5.1) or an unread one read as fine (T5.2); the ring trusted without being opened; the
 * envelope before the plan; the door record before the chain lists the key; "ready" from what was sent; the old code
 * removed before the new one is proved and labelled; keys left in memory; a failure after the code is made that does not
 * say what to do with it, or says "not added" when it may land; the last slot open to an ordinary add.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import { newRecoveryCode, recoveryCodeDoorKeys } from "@woco/shared/crypto/recovery-code";
import { MAX_CO_OWNERS, MAX_ORDINARY_OWNERS } from "@woco/shared/safe/stack";
import { TOO_MANY_OWNERS_MESSAGE } from "@woco/shared/safe/calls";
import {
  addCodeDoor,
  CODE_ACCOUNT_CHANGED_MESSAGE,
  CODE_DOOR_TRIES_MS,
  CODE_MAYBE_ADDED_MESSAGE,
  CODE_NOT_ADDED_MESSAGE,
  CODE_RECORD_CONFLICT_MESSAGE,
  CODE_RECORD_UNREAD_MESSAGE,
  codeDoorRefusal,
  CodeMaybeAddedError,
  CodeNotAddedError,
  type CodeDoor,
  type CodeDoorIo,
} from "../src/lib/auth/code-door.ts";
import { CODE_ACCOUNT_UNREAD_MESSAGE, liveCodeDoorIo, NOT_A_CODE_MESSAGE, OLD_CODE_BACK_MESSAGE, type CodeDoorHost } from "../src/lib/auth/code-door-live.ts";
import { writeDoorKind } from "../src/lib/auth/door-kinds.ts";
import { writeSafePortability } from "../src/lib/auth/safe-portability.ts";
import { memberOf } from "../src/lib/keyring/members.ts";
import { unlocksWhen } from "../src/lib/attendee/gate/unlock-copy.ts";
import { FlipUnconfirmedError } from "../src/lib/keyring/rotate.ts";
import { OLD_CODE_CONFIRMING_MESSAGE } from "../src/lib/keyring/removal-steps.ts";
import { REMOVAL_BUSY_MESSAGE, takeRemovalLock } from "../src/lib/keyring/removal-lock.ts";
import { SAFE_REMOVAL_NEEDS_LEDGER_MESSAGE } from "../src/lib/keyring/account-keys.ts";
import { install, resetNet, restoreNet, transport, type Net } from "./fake-swarm-net.ts";
import { Wallet } from "ethers";
import { passkeyAccountKeys } from "@woco/shared";
import { SafeShapeError } from "@woco/shared/safe/owner-read";
import { buildKeyRing, encodeKeyRing, NO_RING } from "@woco/shared/keyring/ring";
import { newAccountSecret } from "@woco/shared/keyring/account-secret";
import { bytesTreeChunks, bytesTreeRoot } from "@woco/shared/swarm/bytes-tree";
import { appOwnerAddress, appOwnerSigner, SafeAccountChangedError, SafeOpDeadError, SafeOpRefusedError, SafeOpUnknownError, type SafeAccountEnv } from "../src/lib/auth/safe-account.ts";
import type { RingChange } from "../src/lib/keyring/account-keys.ts";
import { FakeSafeChain, PINS } from "./fake-safe-chain.ts";

const key = (n: number) => `0x${n.toString(16).padStart(40, "0")}`;
const quiet = async <T>(f: () => Promise<T>): Promise<T> => {
  const w = console.warn;
  console.warn = () => {};
  try {
    return await f();
  } finally {
    console.warn = w;
  }
};
const newDoor = (): CodeDoor => {
  const keys = recoveryCodeDoorKeys(newRecoveryCode().bytes);
  return { address: appOwnerAddress(keys.ownerKey), keys };
};

type Over = Partial<CodeDoorIo<string>>;
function flow(over: Over = {}) {
  const log: string[] = [];
  const door = newDoor();
  const io: CodeDoorIo<string> = {
    room: async (r) => void log.push(r ? `room:${r}` : "room"),
    confirm: async () => void log.push("confirm"),
    passkeyRecord: async () => (log.push("record"), "present"),
    settle: async () => void log.push("settle"),
    make: async () => (log.push("make"), door),
    still: () => true,
    ring: async () => (log.push("ring"), "R1"),
    ringOpens: async (_d, r) => (log.push(`opens:${r}`), true),
    add: async (_d, r, envelope) => {
      log.push(`plan:${r}`);
      await envelope(() => 60);
      log.push("send");
      return { sent: true, listedAt: 77 };
    },
    envelope: async () => void log.push("envelope"),
    certainlyOff: () => false,
    adopt: async (r) => (log.push(`adopt:${r}`), true),
    label: async () => void log.push("label"),
    labelled: async () => true,
    opensAccount: async (_d, at) => (log.push(`account@${at}`), true),
    envelopeOpens: async () => (log.push("envelope-read"), true),
    removeOld: async (k) => (log.push(`remove:${k}`), { newCodeKept: true }),
    sleep: async (ms) => void log.push(`sleep:${ms}`),
    ...over,
  };
  return { io, log, door };
}
const wiped = (d: CodeDoor) => (Object.values(d.keys) as Uint8Array[]).every((k) => k.every((b) => b === 0));

test("the order: everything that can refuse, the confirm, the code; the ring opened with it; the envelope last before the send", async () => {
  const { io, log, door } = flow();
  const steps: string[] = [];
  const r = await addCodeDoor(io, { onStep: (s) => steps.push(s) });
  assert.deepEqual(r, { address: door.address, proved: true, labelled: true, replaced: null, oldCodeProblem: null });
  assert.deepEqual(log.slice(0, 11), ["room", "confirm", "record", "settle", "make", "ring", "opens:R1", "plan:R1", "envelope", "send", "adopt:R1"]);
  // What says "this is a code", and the proof, only once it is on the account.
  assert.deepEqual(log.slice(11).sort(), ["account@77", "envelope-read", "label"]);
  assert.deepEqual(steps, ["checking", "confirming", "checking", "making", "saving", "adding", "proving"]);
  assert.ok(wiped(door), "its keys are gone from memory");
});

test("T5.1 and T5.2: a passkey record for another account stops it for good, an unread one for now - before any code", async () => {
  for (const [answer, words] of [["conflict", CODE_RECORD_CONFLICT_MESSAGE], ["unavailable", CODE_RECORD_UNREAD_MESSAGE]] as const) {
    const { io, log } = flow({ passkeyRecord: async () => answer });
    await assert.rejects(addCodeDoor(io), (e: Error) => e.message === words && !(e instanceof CodeNotAddedError));
    assert.deepEqual(log, ["room", "confirm"], "no code made, nothing signed or stored");
  }
});

test("a refusal before the code is made is said as it is: nobody is holding a code", async () => {
  const boom = () => Promise.reject(new Error("why not"));
  for (const over of [{ room: boom }, { confirm: boom }, { settle: boom }, { make: boom }] as Over[]) {
    const { io, log } = flow(over);
    await assert.rejects(addCodeDoor(io), (e: Error) => e.message === "why not");
    assert.ok(!log.includes("ring") && !log.includes("envelope"));
  }
});

test("a failure after the code is made says it does not work and to delete it - whatever failed, while nothing was sent", async () => {
  const cases: [string, Over][] = [
    ["signed out", { still: () => false }],
    ["ring", { ring: () => Promise.reject(new Error("store down")) }],
    ["the ring does not open", { ringOpens: async () => false }],
    ["the ring cannot be read", { ringOpens: () => Promise.reject(new Error("gateway")) }],
    ["the plan refuses", { add: () => Promise.reject(new SafeOpRefusedError("full", "full")) }],
    ["the envelope", { envelope: () => Promise.reject(new Error("relay down")) }],
  ];
  for (const [what, over] of cases) {
    const { io, log, door } = flow(over);
    await quiet(() => assert.rejects(addCodeDoor(io), (e: Error) => e instanceof CodeNotAddedError && e.message === CODE_NOT_ADDED_MESSAGE, what));
    assert.ok(!log.includes("send") && !log.includes("label") && !log.includes("adopt:R1"), what);
    assert.ok(wiped(door), `${what}: keys gone`);
  }
  assert.match(CODE_NOT_ADDED_MESSAGE, /it won't get you back in\. Delete the code and the kit you just saved - .* - then make a new one\.$/);
});

test("signed out while the ring was being stored: nothing is sent for the account that left", async () => {
  let asked = 0;
  const { io, log } = flow({ still: () => ++asked < 2 });
  await quiet(() => assert.rejects(addCodeDoor(io), (e: Error) => e instanceof CodeNotAddedError && (e.reason as Error).message === CODE_ACCOUNT_CHANGED_MESSAGE));
  assert.ok(!log.some((l) => l.startsWith("plan")));
});

test("past the send: 'not added' only when that is certain; otherwise keep the code and look", async () => {
  const after = (e: unknown): Over => ({ add: async (_d, _r, envelope) => (await envelope(() => 60), Promise.reject(e)) });
  const unsure = flow(after(new Error("no answer")));
  await quiet(() => assert.rejects(addCodeDoor(unsure.io), (e: Error) => e instanceof CodeMaybeAddedError && e.message === CODE_MAYBE_ADDED_MESSAGE));
  assert.ok(wiped(unsure.door));
  assert.ok(!unsure.log.includes("label"), "nothing names a code the account may not have");
  const off = flow({ ...after(new Error("dead")), certainlyOff: () => true });
  await quiet(() => assert.rejects(addCodeDoor(off.io), CodeNotAddedError));
});

test("the envelope is tried again inside the change's time, never past it", async () => {
  let n = 0;
  const { io, log } = flow({ envelope: async () => { if (++n === 1) throw new Error("blip"); } });
  assert.equal((await addCodeDoor(io)).proved, true);
  assert.equal(n, 2);
  assert.ok(log.includes("send"));
  const late = flow({
    add: async (_d, _r, envelope) => {
      await envelope(() => 3);
      return assert.fail("sent with no time left");
    },
  });
  await quiet(() => assert.rejects(addCodeDoor(late.io), CodeNotAddedError));
  assert.ok(!late.log.includes("envelope"));
});

test("a change with nothing to send is no new code", async () => {
  const { io } = flow({ add: async () => ({ sent: false, listedAt: 5 }) });
  await quiet(() => assert.rejects(addCodeDoor(io), CodeNotAddedError));
});

test("'ready' only from what is read back: each check is tried a few times, and one missing says so", async () => {
  let reads = 0;
  // The numbers, not the constant: a gateway may trail the write by several seconds (a single look said "not ready").
  assert.deepEqual([...CODE_DOOR_TRIES_MS], [0, 2_000, 5_000, 10_000]);
  const slow = flow({ opensAccount: async () => ++reads === CODE_DOOR_TRIES_MS.length });
  assert.equal((await addCodeDoor(slow.io)).proved, true, "a chunk not served yet is waited for");
  for (const over of [
    { opensAccount: async () => false },
    { envelopeOpens: async () => false },
    { envelopeOpens: () => Promise.reject(new Error("unread")) },
  ] as Over[]) {
    const r = await quiet(() => addCodeDoor(flow(over).io));
    assert.deepEqual([r.proved, r.labelled], [false, true]);
  }
  let labels = 0;
  const r = await quiet(() => addCodeDoor(flow({ label: async () => (labels++, Promise.reject(new Error("relay"))) }).io));
  assert.deepEqual([r.proved, r.labelled], [true, false]);
  assert.equal(labels, CODE_DOOR_TRIES_MS.length);
  // Written once: a read that lags is no reason to write it again.
  let written = 0;
  let seen = 0;
  await addCodeDoor(flow({ label: async () => void written++, labelled: async () => ++seen === 3 }).io);
  assert.equal(written, 1);
  // Its own ring not remembered here: the next open learns it from the chain.
  assert.equal((await quiet(() => addCodeDoor(flow({ adopt: () => Promise.reject(new Error("storage")) }).io))).proved, true);
});

test("Replace: the old code goes last, and only once the new one is proved and known as a code", async () => {
  const OLD = "0x" + "AB".repeat(20);
  const { io, log } = flow();
  const r = await addCodeDoor(io, { replace: OLD });
  assert.equal(r.replaced, true);
  assert.equal(log[0], `room:${OLD.toLowerCase()}`);
  assert.equal(log.at(-1), `remove:${OLD.toLowerCase()}`);
  for (const over of [
    { opensAccount: async () => false },
    { envelopeOpens: async () => false },
    { labelled: async () => false },
    { adopt: () => Promise.reject(new Error("storage")) },
    { adopt: async () => false },
  ] as Over[]) {
    const f = flow(over);
    const kept = await quiet(() => addCodeDoor(f.io, { replace: OLD }));
    assert.equal(kept.replaced, false);
    assert.ok(!f.log.some((l) => l.startsWith("remove")), "the old code stays");
  }
  // Signed out, or another account in, while it was being proved: no removal on whoever is here now.
  let landed = false;
  const left = flow({ opensAccount: async () => (landed = true), still: () => !landed });
  assert.equal((await addCodeDoor(left.io, { replace: OLD })).replaced, false);
  assert.ok(!left.log.some((l) => l.startsWith("remove")));
  const stuck = await quiet(() => addCodeDoor(flow({ removeOld: () => Promise.reject(new Error("try later")) }).io, { replace: OLD }));
  assert.deepEqual([stuck.proved, stuck.replaced, stuck.oldCodeProblem], [true, false, "try later"]);
  // Proved before the account moved to new keys, then left out of them: no longer something to rely on.
  const out = await addCodeDoor(flow({ removeOld: async () => ({ newCodeKept: false }) }).io, { replace: OLD });
  assert.deepEqual([out.proved, out.replaced], [false, true]);
});

test("room: the last slot is a Replace's, the ring's entries count too, and what is replaced must be there", () => {
  const owners = (n: number) => Array.from({ length: n }, (_, i) => key(i + 1));
  const self = key(1);
  assert.equal(MAX_ORDINARY_OWNERS, MAX_CO_OWNERS - 1);
  const at = (n: number, entries: string[] | null, replacing: string | null) => codeDoorRefusal({ owners: owners(n), ringEntries: entries }, self, replacing);
  assert.equal(at(MAX_ORDINARY_OWNERS - 1, owners(MAX_ORDINARY_OWNERS - 1), null), null);
  assert.equal(at(MAX_ORDINARY_OWNERS, owners(MAX_ORDINARY_OWNERS), null), "too-many");
  assert.equal(at(MAX_ORDINARY_OWNERS, owners(MAX_ORDINARY_OWNERS), key(2)), null);
  assert.equal(at(MAX_CO_OWNERS, owners(MAX_CO_OWNERS), key(2)), "too-many");
  assert.equal(at(3, owners(3), key(9)), "not-listed");
  // Entries left by a removal nobody finished: the ring is full before the account is.
  assert.equal(at(3, owners(MAX_CO_OWNERS), null), "ring-full");
  assert.equal(at(3, owners(MAX_CO_OWNERS - 1), null), null);
  // This passkey not in the ring yet goes in with the code.
  assert.equal(at(3, owners(MAX_CO_OWNERS).slice(1), null), "ring-full");
  assert.equal(at(1, null, null), null);
});

// ── The change itself, through the live wiring ───────────────────────────────────────────────────

const K1 = hexToBytes("ac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80");
const A1 = appOwnerAddress(K1);
const ref = (n: number) => n.toString(16).padStart(64, "0");
const others = (n: number) => Array.from({ length: n }, (_, i) => key(0x500 + i));

function onChain(c: FakeSafeChain, o: { replacing?: boolean; env?: SafeAccountEnv; prev?: string | null } = {}) {
  const env = o.env ?? c.env();
  const h = {
    account: c.account,
    self: A1,
    still: () => true,
    coOwnerHost: async () => ({
      account: () => c.account,
      signer: () => appOwnerSigner(K1, c.account, PINS, () => c.sim.timestamp),
      lockedMessage: () => "locked",
      env: async () => env,
    }),
  } as unknown as CodeDoorHost;
  const live = liveCodeDoorIo(h, { first: "passwords", replacing: !!o.replacing });
  const f = flow();
  const ring: RingChange = { prev: o.prev ?? null, next: ref(7), chain: { ringRef: ref(7), gen: 0, secrets: [] } };
  const io: CodeDoorIo<RingChange> = { ...(f.io as unknown as CodeDoorIo<RingChange>), ring: async () => ring, ringOpens: async () => true, add: live.add, certainlyOff: live.certainlyOff };
  return { io, door: f.door, log: f.log };
}

test("the code's key and the ring that carries it land in one change", async () => {
  const c = new FakeSafeChain(A1, { deployed: true, owners: [A1] });
  const { io, door } = onChain(c);
  const r = await addCodeDoor(io);
  assert.equal(r.proved, true);
  assert.deepEqual([...c.sim.owners].map((o) => o.toLowerCase()).sort(), [A1, door.address].map((o) => o.toLowerCase()).sort());
  assert.equal(String(c.sim.ring).replace(/^0x/, ""), ref(7));
  assert.equal(c.log.filter((l) => l.kind === "send").length, 1);
});

test("nine ways in: another code is refused, a Replace still fits; at ten nothing does", async () => {
  const nine = () => new FakeSafeChain(A1, { deployed: true, owners: [A1, ...others(MAX_ORDINARY_OWNERS - 1)] });
  const full = nine();
  const a = onChain(full);
  await quiet(() => assert.rejects(addCodeDoor(a.io), (e: Error) => e instanceof CodeNotAddedError && (e.reason as Error).message === TOO_MANY_OWNERS_MESSAGE));
  assert.equal(full.sim.owners.length, MAX_ORDINARY_OWNERS);
  assert.ok(!a.log.includes("envelope"), "refused before the envelope is written");
  const c = nine();
  assert.equal((await addCodeDoor(onChain(c, { replacing: true }).io)).proved, true);
  assert.equal(c.sim.owners.length, MAX_CO_OWNERS);
  const ten = new FakeSafeChain(A1, { deployed: true, owners: [A1, ...others(MAX_CO_OWNERS - 1)] });
  await quiet(() => assert.rejects(addCodeDoor(onChain(ten, { replacing: true }).io), CodeNotAddedError));
});

test("what is certain after the envelope: a final 'no' alone; a refusal, an unknown outcome and a listed key are not", () => {
  const { io, door } = onChain(new FakeSafeChain(A1, { deployed: true, owners: [A1] }));
  const state = (owners: string[]) => ({ owners }) as never;
  assert.equal(io.certainlyOff(new SafeOpRefusedError("x", "x"), door), false, "the read-back of a sent change can refuse too");
  assert.equal(io.certainlyOff(Object.assign(Object.create(SafeOpDeadError.prototype), { state: state([A1]) }), door), true);
  assert.equal(io.certainlyOff(Object.assign(Object.create(SafeAccountChangedError.prototype), { state: state([A1, door.address]) }), door), false);
  assert.equal(io.certainlyOff(Object.assign(Object.create(SafeOpUnknownError.prototype), {}), door), false);
  assert.equal(io.certainlyOff(new Error("network"), door), false);
});

test("a refusal from the read-back, after the change was sent, never says the code was not added (Fable PR 3 review R1)", async () => {
  const c = new FakeSafeChain(A1, { deployed: true, owners: [A1] });
  const base = c.env();
  const env: SafeAccountEnv = {
    ...base,
    readState: async (...a) => {
      if (c.log.some((l) => l.kind === "send")) throw new SafeShapeError("safe account read: the answer is larger than any account state");
      return base.readState(...a);
    },
  };
  const { io, door, log } = onChain(c, { env });
  await quiet(() => assert.rejects(addCodeDoor(io), (e: Error) => e instanceof CodeMaybeAddedError && (e.reason as Error) instanceof SafeOpRefusedError));
  assert.ok(log.includes("envelope"));
  assert.ok(c.sim.owners.map((o) => o.toLowerCase()).includes(door.address), "the account lists it: 'delete it' would have cost the person their code");
});

// ── What "ready" rests on, through the live reads: a real ring, envelope and record on a faked network ──

const ACCOUNT = "0x" + "a7".repeat(20);
const SEED = newAccountSecret();
const hexSeed = `0x${bytesToHex(SEED)}`;

async function proof(o: { ringParent?: string; without?: boolean; envelopeSeed?: string; envelopeAccount?: string } = {}) {
  const net: Net = { ourBee: new Map(), etherna: new Map() };
  resetNet();
  install(net);
  const door = newDoor();
  const parent = o.ringParent ?? ACCOUNT;
  const me = passkeyAccountKeys("0x" + "5a".repeat(32));
  const member = (keys: { ownerKey: Uint8Array; boxSeed: Uint8Array }) =>
    memberOf(parent, { address: appOwnerAddress(keys.ownerKey), privateKey: `0x${bytesToHex(keys.ownerKey)}`, boxSeed: keys.boxSeed });
  const members = [await member({ ownerKey: K1, boxSeed: me.boxSeed })];
  if (!o.without) members.push(await member(door.keys));
  const bytes = encodeKeyRing(await buildKeyRing({ parent, gen: 0, prev: NO_RING, secret: SEED, prior: [], members }));
  for (const { address, chunk } of bytesTreeChunks(bytes)) net.ourBee.set(address, { raw: chunk } as never);
  const at = bytesTreeRoot(bytes);
  const send = transport(net).transport;
  await writeSafePortability({ portability: door.keys, account: o.envelopeAccount ?? ACCOUNT, identitySeed: o.envelopeSeed ?? hexSeed, firstWrite: true, transport: send });
  const state = { ring: at as string | null, owners: [A1, door.address] };
  const h = {
    account: ACCOUNT,
    self: A1,
    still: () => true,
    reader: async () => async () => state,
    keys: () => ({
      requireCurrentKeys: async () => {},
      lockGen: () => 1,
      holdsBoxSeed: () => false,
      unlocked: () => ({ parent: ACCOUNT, seed: hexSeed }),
    }),
  } as unknown as CodeDoorHost;
  const live = liveCodeDoorIo(h, { first: "passwords", replacing: false });
  await live.settle();
  const no = () => false;
  return {
    live, door, net, state, send,
    ringOpens: () => live.ringOpens(door, { prev: null, next: at, chain: { ringRef: at, gen: 0, secrets: [] } }).catch(no),
    opensAccount: () => live.opensAccount(door, 1).catch(no),
    envelopeOpens: () => live.envelopeOpens(door).catch(no),
  };
}

test("the live proof: this account's ring opened by the code, its envelope with this account and seed, its record", async (t) => {
  t.after(restoreNet);
  const good = await proof();
  assert.deepEqual([await good.ringOpens(), await good.opensAccount(), await good.envelopeOpens()], [true, true, true]);
  assert.equal(await good.live.labelled(good.door), false, "no record yet");
  await writeDoorKind({ ownerKey: good.door.keys.ownerKey, account: ACCOUNT, post: (b) => good.send(b as never) });
  assert.equal(await good.live.labelled(good.door), true);
  // The chain lists the code but names no ring, or a ring but not the code.
  good.state.ring = null;
  assert.equal(await good.opensAccount(), false);
  const off = await proof();
  off.state.owners = [A1];
  assert.equal(await off.opensAccount(), false);
});

test("the live proof says no for another account's ring, a ring without the code, a ring nobody serves, another seed or account", async (t) => {
  t.after(restoreNet);
  const other = await proof({ ringParent: "0x" + "b8".repeat(20) });
  assert.deepEqual([await other.ringOpens(), await other.opensAccount()], [false, false]);
  const without = await proof({ without: true });
  assert.deepEqual([await without.ringOpens(), await without.opensAccount()], [false, false]);
  const lost = await proof();
  lost.net.ourBee.clear();
  assert.deepEqual([await lost.ringOpens(), await lost.opensAccount()], [false, false]);
  assert.equal(await (await proof({ envelopeSeed: `0x${bytesToHex(newAccountSecret())}` })).envelopeOpens(), false);
  assert.equal(await (await proof({ envelopeAccount: "0x" + "b8".repeat(20) })).envelopeOpens(), false);
  const none = await proof();
  none.net.etherna.clear();
  none.net.ourBee.clear();
  assert.equal(await none.envelopeOpens(), false);
});

// ── Replace's removal, and the room asked before the code, through the live wiring ──

test("Replace: the rotation's result is read - the old code back, or the new one left out, is never 'done' (R3)", async () => {
  const OLD = key(0xabc);
  const door = newDoor();
  const run = (remove: () => Promise<{ relisted: string[]; keyless: string[] }>) =>
    liveCodeDoorIo({ account: ACCOUNT, self: A1, remove } as unknown as CodeDoorHost, { first: "passwords", replacing: true }).removeOld(OLD, door);
  assert.deepEqual(await run(async () => ({ relisted: [], keyless: [] })), { newCodeKept: true });
  assert.deepEqual(await run(async () => ({ relisted: [key(1)], keyless: [key(2)] })), { newCodeKept: true }, "other keys");
  assert.deepEqual(await run(async () => ({ relisted: [], keyless: [door.address.toUpperCase().replace("0X", "0x")] })), { newCodeKept: false });
  await assert.rejects(run(async () => ({ relisted: [OLD.toUpperCase().replace("0X", "0x")], keyless: [] })), { message: OLD_CODE_BACK_MESSAGE });
  // Off the account, still being confirmed: a code's words, not a passkey's.
  await assert.rejects(run(() => Promise.reject(new FlipUnconfirmedError())), { message: OLD_CODE_CONFIRMING_MESSAGE });
  await assert.rejects(run(() => Promise.reject(new Error("offline"))), { message: "offline" });
});

test("room: nothing starts beside a removal in any tab, and only a key that reads 'code' is ever replaced", async (t) => {
  t.after(restoreNet);
  const net: Net = { ourBee: new Map(), etherna: new Map() };
  resetNet();
  install(net);
  const old = Wallet.createRandom();
  const OLD = old.address.toLowerCase();
  const host = (over: Record<string, unknown> = {}) =>
    ({
      account: ACCOUNT,
      self: A1,
      removalMoving: () => false,
      canAdd: async () => true,
      coOwnerHost: async () => ({ env: async () => ({ pins: { ledger2: "0x" + "1e".repeat(20) } }) }),
      doors: async () => ({ removal: { owners: [A1, OLD], ringEntries: [A1, OLD], ringGen: 0, creator: A1 } }),
      ...over,
    }) as unknown as CodeDoorHost;
  const room = async (replacing: string | null, over: Record<string, unknown> = {}) => {
    await new Promise((r) => setTimeout(r, 0)); // a released lock is free a turn later
    return quiet(() => liveCodeDoorIo(host(over), { first: "passwords", replacing: replacing !== null }).room(replacing));
  };
  await room(null);
  await assert.rejects(room(OLD), { message: NOT_A_CODE_MESSAGE });
  await writeDoorKind({ ownerKey: Uint8Array.from(Buffer.from(old.privateKey.slice(2), "hex")), account: ACCOUNT, post: (b) => transport(net).transport(b as never) });
  await room(OLD);
  await assert.rejects(room(OLD, { coOwnerHost: async () => ({ env: async () => ({ pins: { ledger2: null } }) }) }), { message: SAFE_REMOVAL_NEEDS_LEDGER_MESSAGE });
  await assert.rejects(room(null, { removalMoving: () => true }), { message: REMOVAL_BUSY_MESSAGE });
  await assert.rejects(room(null, { doors: async () => "error" }), { message: CODE_ACCOUNT_UNREAD_MESSAGE });
  await assert.rejects(room(null, { canAdd: async () => false }), { message: unlocksWhen("A recovery code") });
  await room(null, { canAdd: () => Promise.reject(new Error("offline")) }); // unread: the sponsor decides
  // Held by another tab: a plain add waits for it as well as a Replace.
  const release = await takeRemovalLock(ACCOUNT);
  assert.ok(release);
  await assert.rejects(room(null), { message: REMOVAL_BUSY_MESSAGE });
  await assert.rejects(room(OLD), { message: REMOVAL_BUSY_MESSAGE });
  release();
  await room(null);
});

test("the live wiring keeps nothing of the code: its four keys are only ever in the door the flow zeroes", async () => {
  const { io, door } = onChain(new FakeSafeChain(A1, { deployed: true, owners: [A1] }));
  const before = (Object.values(door.keys) as Uint8Array[]).map((k) => bytesToHex(k));
  assert.ok(before.every((h) => /[1-9a-f]/.test(h)));
  await addCodeDoor(io);
  assert.ok(wiped(door));
});
