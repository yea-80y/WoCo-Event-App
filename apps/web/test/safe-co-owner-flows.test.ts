/**
 * The Safe co-owner flows and the upgrade swap (Phase 3, Fable rules 11-15, 12), ported from
 * co-owner-flows.test.ts against the in-memory chain: record before the add with no undo op, a
 * dead add's record taken back and an unknown one kept, the removal flip with no retry, the own
 * passkey's order (sign, revoke, send) and its one retry, the refresh after a change, and the
 * exact "landed" of the upgrade.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { hexToBytes } from "@noble/hashes/utils.js";
import { LAST_OWNER_MESSAGE } from "@woco/shared/safe/calls";
import { SafeShapeError } from "@woco/shared/safe/owner-read";
import {
  appOwnerAddress,
  appOwnerSigner,
  OP_DEAD_MESSAGE,
  SAFE_SPONSOR_ATTEMPTS,
  SafeAccountChangedError,
  SafeOpCancelledError,
  SafeOpDeadError,
  SafeOpRefusedError,
  SafeOpShortOfFundsError,
  SafeOpUnknownError,
  SafeReadError,
  SafeSponsorRefusedError,
  type SafeAccountEnv,
  type SponsoredSafeOpTransport,
} from "../src/lib/auth/safe-account.js";
import {
  addCoOwnerWithRecord,
  RECORD_STEP_LIMIT_SECS,
  OWN_REMOVAL_UNFINISHED_MESSAGE,
  OWN_REMOVAL_UNKNOWN_MESSAGE,
  ownRecordRevokeVerdict,
  ownRemovalStoppedMessage,
  refreshUntilSeen,
  removeCoOwners,
  removeCoOwnersWithRing,
  removeOwnPasskey,
  SafeOwnRemovalUnfinishedError,
  safeUpgradeLanded,
  swapToPasskey,
  type SafeCoOwnerHost,
  type SafeRefreshAnswer,
} from "../src/lib/auth/safe-co-owner-flows.js";
import { FakeSafeChain, PINS, TEST_LEDGER } from "./fake-safe-chain.js";
import { SelfPayWorld } from "./fake-selfpay-world.js";

const K1 = hexToBytes("ac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80");
const K2 = hexToBytes("59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");
const K3 = hexToBytes("5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a");
const ref = (n: number) => n.toString(16).padStart(64, "0");
const A1 = appOwnerAddress(K1);
const A2 = appOwnerAddress(K2);
const A3 = appOwnerAddress(K3);
const quiet = async <T>(f: () => Promise<T>): Promise<T> => {
  const w = console.warn;
  console.warn = () => {};
  try {
    return await f();
  } finally {
    console.warn = w;
  }
};

function host(c: FakeSafeChain, key = K1, env?: SafeAccountEnv): SafeCoOwnerHost {
  const e = env ?? c.env();
  return {
    account: () => c.account,
    signer: () => appOwnerSigner(key, c.account, PINS, () => c.sim.timestamp),
    lockedMessage: () => "locked",
    env: async () => e,
  };
}
const deployed = (owners: string[], init = {}) => new FakeSafeChain(A1, { deployed: true, owners, ...init });

test("add: the device record is written BEFORE the op is sent (rule 13), and the op is signed before both", async () => {
  const c = deployed([A1], { ring: ref(1) });
  const order: string[] = [];
  const t = c.transport();
  const env = c.env();
  env.transport = { ...t, sponsor: async (op) => (order.push("sponsor"), t.sponsor(op)), send: async (op, s) => (order.push("send"), t.send(op, s)) };
  const got = await addCoOwnerWithRecord(host(c, K1, env), A2, async () => (order.push("record"), "rec"), { prev: ref(1), next: ref(2) });
  assert.equal(got.value, "rec");
  assert.equal(got.sent, true);
  assert.deepEqual(order, ["sponsor", "record", "send"]);
  assert.deepEqual(c.sim.owners, [A2, A1]);
  assert.equal(c.sim.ring, ref(2));
});

test("add: listedAt is the op's block when it was sent (Fable 5b4b-2 Q1 rule 1)", async () => {
  const c = deployed([A1]);
  const before = c.sim.block;
  const got = await addCoOwnerWithRecord(host(c), A2, async () => "rec");
  assert.equal(got.sent, true);
  assert.equal(got.added, true, "off the list in the plan read: this call put it there");
  assert.ok(got.listedAt > before, "the block the add landed in, not the plan read's");
  assert.equal(got.listedAt, c.receipts.values().next().value?.block, "the op's receipt block");
  assert.ok(c.state().owners.includes(A2.toLowerCase()));
});

test("add: a fresh record is written before the op on EVERY add, the listed-already one too (bound revoke, 2b)", async () => {
  // The record is the grant the removal's revoke is bound to: an add without a new one would let an older removal's
  // revoke take the added-back passkey's record.
  const listed = deployed([A1, A2]);
  let records = 0;
  await addCoOwnerWithRecord(host(listed), A2, async () => void records++);
  assert.equal(records, 1, "listed already: still a new record");
  const fresh = deployed([A1]);
  const order: string[] = [];
  const t = fresh.transport();
  const env = fresh.env();
  env.transport = { ...t, send: async (op, s) => (order.push("send"), t.send(op, s)) };
  await addCoOwnerWithRecord(host(fresh, K1, env), A2, async () => void order.push("record"));
  assert.deepEqual(order, ["record", "send"]);
});

test("add: the record is given the block the op was planned on - the read that shows the key off (5b4b-2 3b, 2b note 2)", async () => {
  // The server reads the account at or above it before it keeps the record: a passkey being added back is seen leaving.
  const c = deployed([A1]);
  const planned = c.sim.block;
  let given: number | undefined;
  const got = await addCoOwnerWithRecord(host(c), A2, async (plannedAt) => void (given = plannedAt));
  assert.equal(given, planned, "the plan read's block, not the op's");
  assert.ok(got.listedAt > planned, "the op landed after it");
  const listed = deployed([A1, A2]);
  let noop: number | undefined;
  await addCoOwnerWithRecord(host(listed), A2, async (plannedAt) => void (noop = plannedAt));
  assert.equal(noop, listed.sim.block, "a no-op add's record too");
});

test("add: a record step longer than 45 s sends nothing and takes its record back; 45 s is sent (Fable 3b consult Q1 rule 4)", async () => {
  // The server hands out a sponsorship with a minute left; an op sent past it is refused "stale" and left to expire.
  assert.equal(RECORD_STEP_LIMIT_SECS, 45);
  const slow = deployed([A1]);
  let revoked = 0;
  let left: number | undefined;
  await assert.rejects(
    addCoOwnerWithRecord(host(slow), A2, async (_at, secsLeft) => {
      slow.advance(46, 0);
      left = secsLeft();
      return "rec";
    }, undefined, async () => void revoked++),
    (e: unknown) => e instanceof SafeOpRefusedError && e.message === OP_DEAD_MESSAGE,
  );
  assert.equal(left, -1, "the record step is told the time left");
  assert.equal(revoked, 1, "its record goes: the op's signature never left this device");
  assert.equal(slow.log.filter((e) => e.kind === "send").length, 0);
  assert.deepEqual(slow.sim.owners, [A1]);

  const inTime = deployed([A1]);
  const got = await addCoOwnerWithRecord(host(inTime), A2, async (_at, secsLeft) => {
    inTime.advance(45, 0);
    left = secsLeft();
    return "rec";
  }, undefined, async () => void revoked++);
  assert.equal(got.sent, true);
  assert.equal(left, 0);
  assert.equal(revoked, 1, "kept");

  // A key listed already: no op to outlive, its record stands however long it took.
  const listed = deployed([A1, A2]);
  const noop = await addCoOwnerWithRecord(host(listed), A2, async () => (listed.advance(100, 0), "rec"), undefined, async () => void revoked++);
  assert.equal(noop.sent, false);
  assert.equal(revoked, 1);
});

test("add: a key listed already whose ring move outlived the record step keeps its record - a live owner's is never taken back", async () => {
  const c = deployed([A1, A2], { ring: ref(1) });
  let revoked = 0;
  await assert.rejects(
    addCoOwnerWithRecord(host(c), A2, async () => (c.advance(46, 0), "rec"), { prev: ref(1), next: ref(2) }, async () => void revoked++),
    (e: unknown) => e instanceof SafeOpRefusedError && e.message === OP_DEAD_MESSAGE,
  );
  assert.equal(revoked, 0, "A2 is on the list: a revoked record would sign its device out");
  assert.equal(c.log.filter((e) => e.kind === "send").length, 0);
  assert.equal(c.sim.ring, ref(1));
});

test("add: a failed record sends nothing; there is no undo op", async () => {
  const c = deployed([A1]);
  await assert.rejects(addCoOwnerWithRecord(host(c), A2, async () => { throw new Error("record refused"); }), { message: "record refused" });
  assert.equal(c.sim.nonce, 0n, "no op landed");
  assert.deepEqual(c.sim.owners, [A1]);
  assert.equal(c.log.filter((e) => e.kind === "send").length, 0);
});

test("add: a key already listed gets its record and no op; listedAt is the plan read's block", async () => {
  const c = deployed([A1, A2]);
  const got = await addCoOwnerWithRecord(host(c), A2, async () => "rec");
  assert.deepEqual(got, { value: "rec", sent: false, added: false, listedAt: c.sim.block });
  assert.equal(c.log.length, 0);
});

test("add: a key already listed with a ring asked moves the ring alone - that counts as sent", async () => {
  const c = deployed([A1, A2], { ring: ref(1) });
  const got = await addCoOwnerWithRecord(host(c), A2, async () => "rec", { prev: ref(1), next: ref(2) });
  assert.equal(got.sent, true, "the planned ring is the account's: adopt it");
  assert.equal(got.added, false, "listed before this call: an earlier answer may have reached it (sign-off change 3)");
  assert.equal(c.sim.ring, ref(2));
  assert.deepEqual(c.sim.owners, [A1, A2]);
});

test("add: a DEAD op takes its record back; an UNKNOWN one keeps it", async () => {
  const dead = deployed([A1]);
  dead.dropOnSend = true;
  const env = dead.env();
  env.sleep = async () => dead.advance(60);
  let revoked = 0;
  await assert.rejects(quiet(() => addCoOwnerWithRecord(host(dead, K1, env), A2, async () => "rec", undefined, async () => void revoked++)), SafeOpDeadError);
  assert.equal(revoked, 1);

  const unknown = deployed([A1]);
  unknown.dropOnSend = true;
  const uenv = unknown.env({ outcomeMaxWaitMs: 8_000 });
  const reads = uenv.readState;
  let n = 0;
  uenv.readState = async (a) => {
    if (n++ > 0) throw new Error("rpc down");
    return reads(a);
  };
  revoked = 0;
  await assert.rejects(quiet(() => addCoOwnerWithRecord(host(unknown, K1, uenv), A2, async () => "rec", undefined, async () => void revoked++)), SafeOpUnknownError);
  assert.equal(revoked, 0, "it may still land: the record stays");

  // Account changed (another op took the nonce): final, so the record goes too.
  const raced = deployed([A1, A3]);
  revoked = 0;
  const flow = addCoOwnerWithRecord(host(raced), A2, async () => {
    // Another device's op lands between our prepare and our send: ours is AA25.
    raced.sim.nonce++;
    return "rec";
  }, undefined, async () => void revoked++);
  await assert.rejects(quiet(() => flow), SafeAccountChangedError);
  assert.ok(raced.refusals.some((r) => r.startsWith("AA25")));
  assert.equal(revoked, 1);
});

test("the removal flip: keys off and the ring moved in one op; keys already off move the ring alone", async () => {
  const c = deployed([A3, A1, A2], { ring: ref(1) });
  const move = { ledger: TEST_LEDGER, key: "0x00000000000000000000000000000000000000ee", outgoing: "0x00000000000000000000000000000000000000dd" };
  const r = await removeCoOwnersWithRing(host(c), [A2, A3], { prev: ref(1), next: ref(2) }, move);
  assert.deepEqual(r.state.owners, [A1]);
  assert.equal(c.sim.ring, ref(2));
  assert.equal(c.sim.nonce, 1n, "one op");
  assert.equal(c.sim.accountKey, move.key);
  await removeCoOwnersWithRing(host(c), [A2], { prev: ref(2), next: ref(3) });
  assert.equal(c.sim.ring, ref(3), "keys already gone: the ring still moves");
});

test("the removal flip does not retry (rule 11): a changed account throws once, for the rotation to re-plan", async () => {
  const c = deployed([A1, A2], { ring: ref(1) });
  const t = c.transport();
  let prepares = 0;
  const env = c.env();
  env.transport = {
    ...t,
    estimate: async (op) => (prepares++, t.estimate(op)),
    send: async (op, s) => {
      c.sim.ring = ref(7); // another device moved the ring outside the EntryPoint
      return t.send(op, s);
    },
  };
  const move = { ledger: TEST_LEDGER, key: "0x00000000000000000000000000000000000000ee", outgoing: "0x00000000000000000000000000000000000000dd" };
  await assert.rejects(quiet(() => removeCoOwnersWithRing(host(c, K1, env), [A2], { prev: ref(1), next: ref(2) }, move)), SafeAccountChangedError);
  assert.equal(prepares, 1);
  assert.deepEqual(c.sim.owners, [A1, A2], "StaleRing reverted the whole batch");
  assert.equal(c.sim.accountKey, null, "the organiser key with it");
});

test("with a ledger pinned, a rotation that removes keys and leaves the organiser key behind is never signed", async () => {
  const c = deployed([A1, A2], { ring: ref(1) });
  await assert.rejects(removeCoOwnersWithRing(host(c), [A2], { prev: ref(1), next: ref(2) }), SafeOpRefusedError);
  assert.equal(c.sim.nonce, 0n, "nothing sent");
});

test("never the last passkey; keys not on the list are ignored", async () => {
  const c = deployed([A1]);
  await assert.rejects(removeCoOwners(host(c), [A1]), { message: LAST_OWNER_MESSAGE });
  assert.equal(await removeCoOwners(host(c), [A2]), null);
  const two = deployed([A1, A2]);
  const r = await removeCoOwners(host(two), [A2, A3]);
  assert.deepEqual(r?.state.owners, [A1]);
});

test("own passkey (rule 15): sponsor and sign, THEN revoke the record, THEN send", async () => {
  const c = deployed([A2, A1]);
  const order: string[] = [];
  const t = c.transport();
  const env = c.env();
  env.transport = { ...t, sponsor: async (op) => (order.push("sponsor"), t.sponsor(op)), send: async (op, s) => (order.push("send"), t.send(op, s)) };
  const r = await removeOwnPasskey(host(c, K1, env), async () => void order.push("revoke"));
  assert.deepEqual(order, ["sponsor", "revoke", "send"]);
  assert.deepEqual(r?.state.owners, [A2]);
});

/** Another device adds a key outside the EntryPoint between our read and our FIRST send: A1's prev moves. */
function racedOnFirstSend(c: FakeSafeChain, env: SafeAccountEnv): { sends: () => number } {
  c.autoMine = false;
  let sends = 0;
  const t = env.transport;
  env.transport = {
    ...t,
    send: async (op, s) => {
      sends++;
      if (sends === 1) c.sim.owners.splice(1, 0, A3); // [A2, A3, A1]: A1's prev is A3 now
      await t.send(op, s);
      c.mine();
    },
  } as typeof t;
  return { sends: () => sends };
}

test("own passkey, WoCo paying: after the revoke a changed account STOPS - no second sponsor, which needs the revoked session (owner 12-04)", async () => {
  const c = deployed([A2, A1]);
  const env = c.env();
  let sponsors = 0;
  const t0 = env.transport as SponsoredSafeOpTransport;
  env.transport = { ...t0, sponsor: async (op) => (sponsors++, t0.sponsor(op)) };
  const race = racedOnFirstSend(c, env);
  let revokes = 0;
  await assert.rejects(
    quiet(() => removeOwnPasskey(host(c, K1, env), async () => void revokes++)),
    (e: unknown) => e instanceof SafeOwnRemovalUnfinishedError && e.message === OWN_REMOVAL_UNFINISHED_MESSAGE,
  );
  assert.equal(sponsors, 1, "never sponsored again after the revoke");
  assert.equal(race.sends(), 1);
  assert.equal(revokes, 1);
  assert.ok(c.sim.owners.includes(A1), "still an owner: another passkey finishes it");
});

test("own passkey, WoCo paying: after the revoke an op that died STOPS the same way", async () => {
  const c = deployed([A2, A1]);
  c.dropOnSend = true;
  const env = c.env();
  env.sleep = async () => c.advance(60);
  let revokes = 0;
  await assert.rejects(quiet(() => removeOwnPasskey(host(c, K1, env), async () => void revokes++)), SafeOwnRemovalUnfinishedError);
  assert.equal(revokes, 1);
  assert.equal(c.log.filter((x) => x.kind === "sponsor").length, 1);
});

test("own passkey, WoCo paying: an UNKNOWN outcome after the revoke is passed on (it may still land), never 'finish elsewhere'", async () => {
  const c = deployed([A2, A1]);
  c.dropOnSend = true;
  const env = c.env({ outcomeMaxWaitMs: 8_000 });
  // Planned on a working read, then the chain is lost for the outcome.
  const read = env.readState;
  let n = 0;
  env.readState = async (a) => (n++ === 0 ? read(a) : Promise.reject(new Error("rpc down")));
  await assert.rejects(quiet(() => removeOwnPasskey(host(c, K1, env), async () => {})), SafeOpUnknownError);
});

test("own passkey: the change landed and only malformed answers follow - not known yet, never 'finish elsewhere'", async () => {
  const c = deployed([A2, A1]);
  const env = c.env();
  const read = env.readState;
  env.readState = async (...a) => {
    if (c.log.some((x) => x.kind === "send")) throw new SafeShapeError("the answer is larger than any account state");
    return read(...a);
  };
  await assert.rejects(quiet(() => removeOwnPasskey(host(c, K1, env), async () => {})), SafeOpUnknownError);
  assert.deepEqual(c.sim.owners, [A2], "it is off the account");
});

test("own passkey, paying itself: after the revoke a changed account is read again and tried ONCE more, with no sponsor (no session)", async () => {
  const c = deployed([A2, A1]);
  c.balanceWei = 10n ** 16n;
  const world = new SelfPayWorld(c);
  const env = world.env();
  const race = racedOnFirstSend(c, env);
  let revokes = 0;
  const out = await quiet(() => removeOwnPasskey(host(c, K1, env), async () => void revokes++));
  assert.equal(race.sends(), 2, "re-read and tried once more");
  assert.equal(revokes, 1, "the record is revoked once");
  assert.deepEqual(out?.state.owners, [A2, A3]);
  assert.equal(c.log.filter((x) => x.kind === "sponsor").length, 0);
  assert.equal(env.asks.length, 2, "each try asks what it costs");
});

test("own passkey, paying itself: the retry is ONE - an account another device keeps changing throws on the second try", async () => {
  const c = deployed([A2, A1]);
  c.balanceWei = 10n ** 16n;
  const world = new SelfPayWorld(c);
  const env = world.env();
  const t = env.transport;
  let sends = 0;
  env.transport = {
    ...t,
    send: async (op, s) => {
      if (++sends > 5) throw new Error("looping");
      c.sim.nonce++; // another device's op takes the nonce first
      return t.send(op, s);
    },
  } as typeof t;
  let revokes = 0;
  await assert.rejects(
    quiet(() => removeOwnPasskey(host(c, K1, env), async () => void revokes++)),
    (e: unknown) => unfinished(e) && (e as SafeOwnRemovalUnfinishedError).reason instanceof SafeAccountChangedError,
  );
  assert.equal(sends, 2);
  assert.equal(revokes, 1, "the record goes once");
  assert.ok(c.sim.owners.includes(A1));
});

/** The after-the-revoke stop: its own words, never "nothing was changed". */
const unfinished = (e: unknown) => e instanceof SafeOwnRemovalUnfinishedError && e.message === OWN_REMOVAL_UNFINISHED_MESSAGE;

test("own passkey, paying itself: after the revoke, a declined second ask, short funds or a failed read is 'finish it elsewhere' too (Fable 12-05)", async () => {
  const expected = { declined: SafeOpCancelledError, short: SafeOpShortOfFundsError, read: SafeReadError } as const;
  for (const how of ["declined", "short", "read"] as const) {
    const c = deployed([A2, A1]);
    c.balanceWei = 10n ** 16n;
    const world = new SelfPayWorld(c);
    let asked = 0;
    const env = world.env({}, async () => ++asked === 1 || how !== "declined");
    const race = racedOnFirstSend(c, env);
    if (how === "short") {
      const send = env.transport.send;
      env.transport.send = async (op, s) => {
        await send(op, s);
        c.balanceWei = 0n; // the first try's race spent the rest elsewhere
        c.depositWei = 0n;
      };
    }
    if (how === "read") {
      const read = env.readState;
      let n = 0;
      env.readState = async (a) => (++n <= 2 ? read(a) : Promise.reject(new Error("rpc down")));
    }
    let revokes = 0;
    await assert.rejects(
      quiet(() => removeOwnPasskey(host(c, K1, env), async () => void revokes++)),
      (e: unknown) => unfinished(e) && (e as SafeOwnRemovalUnfinishedError).reason instanceof expected[how],
      how,
    );
    assert.equal(race.sends(), 1, how);
    assert.equal(revokes, 1, how);
  }
});

test("own passkey, paying itself: the second try's UNKNOWN is passed on as it is - it may still land", async () => {
  const c = deployed([A2, A1]);
  c.balanceWei = 10n ** 16n;
  const world = new SelfPayWorld(c);
  const env = world.env({ outcomeMaxWaitMs: 8_000 });
  racedOnFirstSend(c, env);
  const t = env.transport;
  let n = 0;
  env.transport = { ...t, send: async (op, s) => (++n === 1 ? t.send(op, s) : undefined) } as typeof t; // the second is taken, never mined
  const read = env.readState;
  env.readState = async (a) => (n >= 2 ? Promise.reject(new Error("rpc down")) : read(a)); // and the chain is lost for its outcome
  await assert.rejects(quiet(() => removeOwnPasskey(host(c, K1, env), async () => {})), (e: unknown) => e instanceof SafeOpUnknownError);
  assert.equal(n, 2);
});

test("own passkey, paying itself: an op that DIED is not tried again here - rule 11 retries a changed account only", async () => {
  const c = deployed([A2, A1]);
  c.balanceWei = 10n ** 16n;
  const world = new SelfPayWorld(c);
  const env = world.env();
  const t = env.transport;
  let sends = 0;
  env.transport = { ...t, send: async () => void sends++ } as typeof t; // taken, never mined
  env.sleep = async () => c.advance(60);
  let revokes = 0;
  await assert.rejects(
    quiet(() => removeOwnPasskey(host(c, K1, env), async () => void revokes++)),
    (e: unknown) => unfinished(e) && (e as SafeOwnRemovalUnfinishedError).reason instanceof SafeOpDeadError,
  );
  assert.equal(sends, 1);
  assert.equal(revokes, 1);
  assert.equal(env.asks.length, 1, "asked once: nothing was planned again");
});

test("own passkey: a changed account BEFORE the revoke is not planned again - the sponsor's 'stale' tries are the bound", async () => {
  const c = deployed([A2, A1]);
  const env = c.env();
  let sponsors = 0;
  env.transport = {
    ...(env.transport as SponsoredSafeOpTransport),
    sponsor: async () => {
      sponsors++;
      throw new SafeSponsorRefusedError("the account moved on", "stale");
    },
  };
  let revokes = 0;
  await assert.rejects(quiet(() => removeOwnPasskey(host(c, K1, env), async () => void revokes++)), SafeAccountChangedError);
  assert.equal(sponsors, SAFE_SPONSOR_ATTEMPTS, "never past what the server signs for one op");
  assert.equal(revokes, 0, "nothing revoked: the session is still there to try again with");
});

test("own passkey: WoCo would not pay, the person paid - the retry after the revoke pays too, never asks WoCo again", async () => {
  const c = deployed([A2, A1]);
  c.balanceWei = 10n ** 16n;
  const world = new SelfPayWorld(c);
  const selfEnv = world.env();
  const race = racedOnFirstSend(c, selfEnv);
  const env = c.env();
  let sponsors = 0;
  env.transport = {
    ...(env.transport as SponsoredSafeOpTransport),
    sponsor: async () => {
      sponsors++;
      throw new SafeSponsorRefusedError("gas sponsorship is not switched on", "unavailable");
    },
  };
  env.sponsorHooks = { offerSelfPay: async () => selfEnv };
  const out = await quiet(() => removeOwnPasskey(host(c, K1, env), async () => {}));
  assert.equal(sponsors, 1, "WoCo was asked once, before the revoke");
  assert.equal(race.sends(), 2);
  assert.deepEqual(out?.state.owners, [A2, A3]);
});

test("own passkey: a revoke that fails stops before anything is sent", async () => {
  const c = deployed([A2, A1]);
  await assert.rejects(
    removeOwnPasskey(host(c), async () => {
      throw new Error("revoke refused");
    }),
    /revoke refused/,
  );
  assert.equal(c.log.filter((x) => x.kind === "send").length, 0);
  assert.ok(c.sim.owners.includes(A1));
});

test("5b2 carried: the own record's revoke stops the removal only when the server certainly refused it", () => {
  const gone = [
    { ok: true },
    { ok: true, data: null, status: 200 }, // the first passkey's removal, floored on the server
    { ok: false, code: "not-found", status: 404 }, // the first passkey has no record
    { ok: false, code: "nonce-used", status: 409 }, // this very statement was taken: an answer lost on the way back
    { ok: false, code: "DEVICE_REMOVED", status: 401 }, // another passkey already removed this one
  ];
  for (const a of gone) assert.equal(ownRecordRevokeVerdict(a), "gone", JSON.stringify(a));
  const unknown = [
    null, // the request threw: it may have reached the server
    { ok: false, error: "Couldn't reach WoCo" }, // no status: no answer from the server
    { ok: false, error: "HTTP 502", status: 502 },
    { ok: false, error: "HTTP 503", status: 503 }, // a proxy's page, not the route's refusal
    { ok: false, error: "HTTP 504", status: 504 },
    { ok: false, error: "boom", status: 500 },
  ];
  for (const a of unknown) assert.equal(ownRecordRevokeVerdict(a), "unknown", JSON.stringify(a));
  const stands = [
    { ok: false, code: "malformed", status: 400 },
    { ok: false, code: "bad-signature", status: 400 },
    { ok: false, code: "wrong-account", status: 403 },
    { ok: false, code: "not-allowed", status: 403 },
    { ok: false, code: "store-unavailable", status: 503 }, // the route's own: nothing written
    { ok: false, error: "Rate limited", status: 429 },
    { ok: false, code: "SESSION_INVALID", status: 403 },
    { ok: false, code: "SESSION_REVOKED", status: 401 },
    { ok: false, code: "SESSION_CLOCK_SKEW", status: 401 },
    { ok: false, error: "HTTP 404", status: 404 }, // no route: nothing done
  ];
  for (const a of stands) assert.equal(ownRecordRevokeVerdict(a), "stands", JSON.stringify(a));
});

test("own passkey stopped past its record: 'finish it elsewhere' when it certainly stopped, 'check in a few minutes' when it may land", () => {
  assert.equal(ownRemovalStoppedMessage(new SafeOwnRemovalUnfinishedError(new Error("dead"))), OWN_REMOVAL_UNFINISHED_MESSAGE);
  assert.equal(ownRemovalStoppedMessage(new SafeOpUnknownError("no receipt")), OWN_REMOVAL_UNKNOWN_MESSAGE);
  assert.equal(ownRemovalStoppedMessage(new Error("anything else")), OWN_REMOVAL_UNKNOWN_MESSAGE, "never 'nothing was changed'");
  assert.notEqual(OWN_REMOVAL_UNKNOWN_MESSAGE, OWN_REMOVAL_UNFINISHED_MESSAGE);
  // Fable 5b4b-1 sign-off, required change 1: a first passkey has no record, and a revoke may never have arrived -
  // either way, while the account lists the key it still opens the account. Never say it cannot.
  for (const m of [OWN_REMOVAL_UNFINISHED_MESSAGE, OWN_REMOVAL_UNKNOWN_MESSAGE]) assert.doesNotMatch(m, /can no longer sign in/, "a first passkey has no record: it still can");
});

test("own passkey: run again after it landed (the tab closed), with the removed key - null, nothing sent", async () => {
  const c = deployed([A2, A1]);
  let revokes = 0;
  const first = await removeOwnPasskey(host(c), async () => void revokes++);
  assert.ok(first && !first.state.owners.includes(A1));
  const sent = c.log.filter((x) => x.kind === "send").length;
  assert.equal(await removeOwnPasskey(host(c), async () => void revokes++), null);
  assert.equal(c.log.filter((x) => x.kind === "send").length, sent);
  assert.equal(revokes, 1);
});

test("add: a key that LANDED keeps its record when the ring moved before the read-back", async () => {
  const c = deployed([A1], { ring: ref(1) });
  const env = c.env();
  const read = env.readState;
  env.readState = async (a) => {
    if (c.log.some((x) => x.kind === "send")) c.sim.ring = ref(3); // another device's ring move
    return read(a);
  };
  let revoked = 0;
  await assert.rejects(
    quiet(() => addCoOwnerWithRecord(host(c, K1, env), A2, async () => "rec", { prev: ref(1), next: ref(2) }, async () => void revoked++)),
    (e: unknown) => e instanceof SafeAccountChangedError && e.state !== undefined,
  );
  assert.ok(c.sim.owners.includes(A2));
  assert.equal(revoked, 0, "a live owner's record stays");
});

test("add: a receipt the chain does not show is UNKNOWN - the record stays", async () => {
  const c = deployed([A1]);
  c.dropOnSend = true;
  const env = c.env();
  env.transport = { ...env.transport, receipt: async () => ({ success: true, block: c.sim.block + 1 }) };
  let revoked = 0;
  await assert.rejects(quiet(() => addCoOwnerWithRecord(host(c, K1, env), A2, async () => "rec", undefined, async () => void revoked++)), SafeOpUnknownError);
  assert.equal(revoked, 0);
  assert.deepEqual(c.sim.owners, [A1]);
});

test("add: a receipt at or before the block the op was planned at is no receipt - the chain decides (DEAD)", async () => {
  for (const back of [0, 1]) {
    const c = deployed([A1]);
    c.dropOnSend = true;
    const env = c.env();
    const planned = c.sim.block;
    env.transport = { ...env.transport, receipt: async () => ({ success: true, block: planned - back }) };
    let revoked = 0;
    await assert.rejects(quiet(() => addCoOwnerWithRecord(host(c, K1, env), A2, async () => "rec", undefined, async () => void revoked++)), SafeOpDeadError);
    assert.equal(revoked, 1, "provably never landed: the record goes");
  }
});

test("the organiser key rides with the ring: keys already gone, the rotation is key + ring, proved by the ring with no receipt", async () => {
  const move = { ledger: TEST_LEDGER, key: "0x00000000000000000000000000000000000000ee", outgoing: "0x00000000000000000000000000000000000000dd" };
  const c = deployed([A1], { ring: ref(1) });
  c.hideReceipts = true;
  const r = await removeCoOwnersWithRing(host(c), [A2], { prev: ref(1), next: ref(2) }, move);
  assert.equal(r.state.ring, ref(2));
  assert.deepEqual(c.sim.usedAccountKeys, [move.outgoing, move.key], "the ledger read zero: the outgoing key recorded first");
  assert.equal(c.sim.accountKey, move.key);
  assert.equal(c.sim.accountKeyEpoch, 2);
});

test("refresh after a change (rule 14): retried through 'behind', errors and throws until a read at the block without the key", async () => {
  const answers: (SafeRefreshAnswer | Error)[] = [
    "behind",
    new Error("401 between sponsorship and landing"),
    "error",
    { block: 99, owners: [A1] },
    { block: 100, owners: [A1, A2] },
    { block: 100, owners: [A1] },
  ];
  const asked: number[] = [];
  const ok = await quiet(() =>
    refreshUntilSeen(async (min) => {
      asked.push(min);
      const a = answers.shift()!;
      if (a instanceof Error) throw a;
      return a;
    }, 100, [A2], { sleep: async () => {} }),
  );
  assert.equal(ok, true);
  assert.equal(answers.length, 0);
  assert.ok(asked.every((m) => m === 100));
  assert.equal(await refreshUntilSeen(async () => "behind", 100, [A2], { attempts: 3, sleep: async () => {} }), false);
});

test("refresh: a refusal a retry cannot fix ends the wait at once - never 'seen'", async () => {
  let asked = 0;
  let slept = 0;
  const ok = await refreshUntilSeen(
    async () => (asked++, "refused"),
    100,
    [A2],
    {
      sleep: async () => void slept++,
    },
  );
  assert.equal(ok, false);
  assert.equal(asked, 1);
  assert.equal(slept, 0);
});

test("upgrade (rule 12): the email key swaps for the passkey; landed is EXACT; refreshed under the passkey's session first", async () => {
  const email = new FakeSafeChain(A1); // undeployed: the swap deploys it with the email key first
  const refreshed: number[] = [];
  const r = await swapToPasskey(email.env(), { parent: email.account, emailKey: A1, passkey: A2 }, appOwnerSigner(K1, email.account, PINS, () => email.sim.timestamp), async (min) => {
    refreshed.push(min);
    return { block: email.sim.block, owners: [A2] };
  });
  assert.deepEqual(email.sim.owners, [A2]);
  assert.equal(refreshed[0], r.block);
  assert.equal(r.refreshed, true);
  assert.equal(await safeUpgradeLanded(email.env(), email.account, A2), true);
  // A tab that closed on the landed swap resumes with the EMAIL signer, no longer an owner: done,
  // no second op, and the passkey-session refresh still runs.
  let refreshedAgain = 0;
  const again = await swapToPasskey(email.env(), { parent: email.account, emailKey: A1, passkey: A2 }, appOwnerSigner(K1, email.account, PINS, () => email.sim.timestamp), async () => {
    refreshedAgain++;
    return { block: email.sim.block, owners: [A2] };
  });
  assert.equal(email.sim.nonce, 1n);
  assert.equal(again.refreshed, true);
  assert.equal(refreshedAgain, 1);
  // The server's first read still lists the email key: the refresh waits for one without it.
  const lag = new FakeSafeChain(A1);
  const answers: SafeRefreshAnswer[] = [];
  const r2 = await swapToPasskey(lag.env(), { parent: lag.account, emailKey: A1, passkey: A2 }, appOwnerSigner(K1, lag.account, PINS, () => lag.sim.timestamp), async (min) => {
    const a: SafeRefreshAnswer = answers.length === 0 ? { block: min, owners: [A1] } : { block: min, owners: [A2] };
    answers.push(a);
    return a;
  }, { sleep: async () => {} });
  assert.equal(answers.length, 2);
  assert.equal(r2.refreshed, true);
  assert.deepEqual(r.shapeIssues, [], "WoCo's own shape");
  assert.deepEqual(again.shapeIssues, []);
});

test("upgrade: the shape is reported with the result - a resumed [passkey] account with a foreign module is NOT clean (Phase 3 delta)", async () => {
  const c = deployed([A2]);
  c.sim.modules.push("0x00000000000000000000000000000000000beef1");
  let refreshes = 0;
  const r = await swapToPasskey(c.env(), { parent: c.account, emailKey: A1, passkey: A2 }, appOwnerSigner(K1, c.account, PINS, () => c.sim.timestamp), async () => (refreshes++, { block: c.sim.block, owners: [A2] }));
  assert.equal(c.sim.nonce, 0n, "already [passkey]: no op");
  assert.ok(r.shapeIssues.includes("modules"), "the caller must not call this upgrade landed");
  assert.equal(refreshes, 1);
});

test("upgrade: a third owner is not landed, and the swap refuses from anything but [emailKey]", async () => {
  const c = deployed([A2, A3]);
  assert.equal(await safeUpgradeLanded(c.env(), c.account, A2), false);
  const d = deployed([A1, A3]);
  await assert.rejects(swapToPasskey(d.env(), { parent: d.account, emailKey: A1, passkey: A2 }, appOwnerSigner(K1, d.account, PINS, () => d.sim.timestamp), async () => "error"), SafeOpRefusedError);
  const down = deployed([A2]);
  const env = down.env();
  env.readState = async () => {
    throw new Error("down");
  };
  assert.equal(await safeUpgradeLanded(env, down.account, A2), "unknown");
  // Afterwards the email key can sign nothing for the account.
  const done = deployed([A2]);
  await assert.rejects(removeCoOwners(host(done, K1), [A2]), SafeAccountChangedError);
});
