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
import { liveCodeDoorIo, type CodeDoorHost } from "../src/lib/auth/code-door-live.ts";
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
    removeOld: async (k) => void log.push(`remove:${k}`),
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
  assert.match(CODE_NOT_ADDED_MESSAGE, /won't get you back in - delete them, then make a new one\.$/);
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

test("what is certain after a failure: a refusal and a final 'no' are; an unknown outcome and a listed key are not", () => {
  const { io, door } = onChain(new FakeSafeChain(A1, { deployed: true, owners: [A1] }));
  const state = (owners: string[]) => ({ owners }) as never;
  assert.equal(io.certainlyOff(new SafeOpRefusedError("x", "x"), door), true);
  assert.equal(io.certainlyOff(Object.assign(Object.create(SafeOpDeadError.prototype), { state: state([A1]) }), door), true);
  assert.equal(io.certainlyOff(Object.assign(Object.create(SafeAccountChangedError.prototype), { state: state([A1, door.address]) }), door), false);
  assert.equal(io.certainlyOff(Object.assign(Object.create(SafeOpUnknownError.prototype), {}), door), false);
  assert.equal(io.certainlyOff(new Error("network"), door), false);
});

test("the live wiring keeps nothing of the code: its four keys are only ever in the door the flow zeroes", async () => {
  const { io, door } = onChain(new FakeSafeChain(A1, { deployed: true, owners: [A1] }));
  const before = (Object.values(door.keys) as Uint8Array[]).map((k) => bytesToHex(k));
  assert.ok(before.every((h) => /[1-9a-f]/.test(h)));
  await addCodeDoor(io);
  assert.ok(wiped(door));
});
