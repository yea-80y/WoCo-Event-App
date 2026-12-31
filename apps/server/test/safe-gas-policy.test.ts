/**
 * The Safe sponsorship policy (Phase 4): who WoCo pays gas for on Base, decided on the server.
 * Rules are numbered as in woco-ops `phase4-safe-gas-fable-20261202.md`; the owner's rule 12-02 =
 * unlocked accounts only, plus the creator's one email-to-passkey swap.
 *
 * Every op is planned by the client's own planners (`@woco/shared/safe/calls`) and every
 * sponsorship is signed the way Pimlico's paymaster signs, so the checks run on real bytes.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { safeAccountAddress, safeInitCode } from "@woco/shared/safe/account";
import {
  planAddOwner,
  planRemoveOwners,
  planRing,
  planSwapOwner,
  SAFE_SENTINEL,
  type SafeAccountCall,
} from "@woco/shared/safe/calls";
import { SafeShapeError } from "@woco/shared/safe/owner-read";
import { entryPointUserOpHash } from "@woco/shared/safe/safe-op";
import { SAFE_MAX_OP_COST_WEI, safeOpMaxCost } from "@woco/shared/safe/sponsorship";
import { BundlerError } from "../src/lib/safe-gas/bundler.js";
import { SAFE_SPONSOR_LIMITS, SafeSponsorError, SafeSponsorPolicy, type SafeSponsorRefusal } from "../src/lib/safe-gas/policy.js";
import {
  A1,
  A2,
  A3,
  ACCOUNT,
  addressOf,
  b32,
  body,
  deployedState,
  harness,
  IP,
  monthlyInMemory,
  K2,
  NOW_S,
  ORG_KEY,
  PINS,
  ref,
  TEST_LEDGER,
  undeployedState,
  ownerSignature,
  type Harness,
} from "./safe-gas-fixtures.js";

async function refused(p: Promise<unknown>, code: SafeSponsorRefusal, what?: string): Promise<SafeSponsorError> {
  try {
    await p;
  } catch (e) {
    assert.ok(e instanceof SafeSponsorError, `${what ?? code}: ${String(e)}`);
    assert.equal(e.code, code, `${what ?? code}: ${e.message}`);
    return e;
  }
  assert.fail(`${what ?? code}: was sponsored`);
}

const ring = (prev: number | null, next: number) => ({ prev: prev === null ? null : ref(prev), next: ref(next) });
const move = { ledger: TEST_LEDGER, key: ORG_KEY };
const firstMove = { ...move, recordFirst: "0x00000000000000000000000000000000000000f1" };

/** Each sequence of the grammar with a ledger pinned, against [A2, A1] (A1 signs), ring ref(1). */
const SHAPES: Record<string, () => SafeAccountCall[]> = {
  A: () => planAddOwner([A2, A1], A3),
  AR: () => planAddOwner([A2, A1], A3, ring(1, 2)),
  D: () => planRemoveOwners([A2, A1], [A2]),
  DD: () => planRemoveOwners([A3, A2, A1], [A3, A2]),
  DOR: () => planRemoveOwners([A2, A1], [A2], { ring: ring(1, 2), move, pins: PINS }),
  DOOR: () => planRemoveOwners([A2, A1], [A2], { ring: ring(1, 2), move: firstMove, pins: PINS }),
  OR: () => planRing(ring(1, 2), move, PINS, [A2, A1]),
  OOR: () => planRing(ring(1, 2), firstMove, PINS, [A2, A1]),
  R: () => planRing(ring(1, 2)),
};
const ownersFor = (shape: string) => (shape === "DD" ? [A3, A2, A1] : [A2, A1]);

const nowS = (h: Harness) => Math.floor(h.clock.ms / 1000);

/** The account as the chain shows it now (its block time = the harness clock). */
function at(h: Harness, owners: string[], over = {}) {
  h.chain.state = deployedState({ owners, timestamp: nowS(h), ...over });
}

// ── Classes x the unlock (owner 12-02) ───────────────────────────────────────

test("unlocked: every sequence of the grammar is sponsored", async () => {
  for (const [shape, plan] of Object.entries(SHAPES)) {
    const h = harness();
    at(h, ownersFor(shape));
    const a = await h.policy.sponsor(body(plan()), h.caller);
    assert.match(a.userOpHash, /^0x[0-9a-f]{64}$/, shape);
    assert.deepEqual(h.mark.calls, [ACCOUNT], shape);
  }
});

test("locked: no sequence is sponsored, removals included; only the creator's swap", async () => {
  for (const [shape, plan] of Object.entries(SHAPES)) {
    const h = harness();
    h.unlocked.value = false;
    at(h, ownersFor(shape));
    await refused(h.policy.sponsor(body(plan()), h.caller), "locked", shape);
    assert.equal(h.bundler.sponsored.length, 0, `${shape}: no paymaster call`);
    assert.deepEqual(h.mark.calls, [], shape);
  }
  const h = harness();
  h.unlocked.value = false;
  at(h, [A1]);
  const a = await h.policy.sponsor(body(planSwapOwner([A1], A1, A2)), h.caller);
  assert.match(a.userOpHash, /^0x[0-9a-f]{64}$/);
});

test("creator rule (rule 12): the swap is paid while locked only from the key that created the account", async () => {
  // After the upgrade: A1's account now lists [A2]; A2 is its only owner but not its creator.
  const h = harness();
  h.unlocked.value = false;
  at(h, [A2]);
  await refused(h.policy.sponsor(body(planSwapOwner([A2], A2, A3)), { ...h.caller, delegationSigner: A2 }), "locked", "a second swap, once per account for life");
  // Unlocked, the same swap is an ordinary change.
  h.unlocked.value = true;
  await h.policy.sponsor(body(planSwapOwner([A2], A2, A3)), { ...h.caller, delegationSigner: A2 });
  // Two owners: the swap no longer replans (it swaps the ONLY owner), locked or not.
  const h2 = harness();
  h2.unlocked.value = false;
  at(h2, [A2, A1]);
  const swap: SafeAccountCall[] = [{ fn: "swapOwner", prev: A2, oldOwner: A1, newOwner: A3 }];
  await refused(h2.policy.sponsor(body(swap), h2.caller), "stale", "swap with two owners");
  assert.equal(h2.bundler.sponsored.length, 0);
});

test("the creator's swap on an undeployed account: the first op, from the creator key", async () => {
  const h = harness();
  h.unlocked.value = false;
  h.chain.state = undeployedState();
  const a = await h.policy.sponsor(body(planSwapOwner([A1], A1, A2), { nonce: "0", initCode: safeInitCode(A1) }), h.caller);
  assert.equal(h.bundler.sponsored[0]!.factory, safeInitCode(A1).slice(0, 42));
  assert.match(a.userOpHash, /^0x/);
});

test("the unlock could not be checked: refused as unavailable, never as locked or paid", async () => {
  const h = harness();
  h.unlocked.throws = true;
  at(h, [A2, A1]);
  await refused(h.policy.sponsor(body(SHAPES.A!()), h.caller), "unavailable");
  assert.equal(h.bundler.sponsored.length, 0);
});

// ── Who (rules 4-6) ──────────────────────────────────────────────────────────

test("rule 4: the signed-in account only, and a key on it signed the session", async () => {
  const h = harness();
  at(h, [A2, A1]);
  const b = body(SHAPES.A!());
  await refused(h.policy.sponsor(b, { ...h.caller, parentAddress: "0x00000000000000000000000000000000000000ff" }), "not_your_account", "another account");
  await refused(h.policy.sponsor(b, { ...h.caller, delegationSigner: undefined }), "not_your_account", "no key (a smart-wallet session)");
  await refused(h.policy.sponsor(b, { ...h.caller, delegationSigner: A3 }), "not_your_account", "a key not on the account");
  await refused(h.policy.sponsor(b, { ...h.caller, delegationSigner: "nope" }), "not_your_account");
  assert.equal(h.bundler.sponsored.length, 0);
  const noKey = harness();
  at(noKey, [A2, A1]);
  await refused(noKey.policy.sponsor(b, { ...noKey.caller, delegationSigner: undefined }), "not_your_account");
  assert.equal(noKey.chain.counts.readState, 0, "a session with no key is refused before any read");
  // Case does not matter for who the parent is.
  await h.policy.sponsor(b, { ...h.caller, parentAddress: ACCOUNT.toUpperCase().replace("0X", "0x") });
});

test("rule 5: an undeployed account is set up only by its creator, byte for byte; a deployed one never again", async () => {
  const h = harness();
  h.chain.state = undeployedState();
  const calls = planAddOwner([A1], A2, ring(null, 1));
  await refused(h.policy.sponsor(body(calls, { nonce: "0", initCode: "0x" }), h.caller), "not_your_account", "no initCode");
  await refused(h.policy.sponsor(body(calls, { nonce: "0", initCode: safeInitCode(A2) }), h.caller), "not_your_account", "another key's initCode");
  await refused(h.policy.sponsor(body(calls, { nonce: "0", initCode: safeInitCode(A1) }), { ...h.caller, delegationSigner: A2 }), "not_your_account", "another key signs");
  await refused(h.policy.sponsor(body(calls, { nonce: "0", initCode: safeInitCode(A2) }), { ...h.caller, delegationSigner: A2 }), "not_your_account", "another key, deploying its own account here");
  await refused(h.policy.sponsor(body(calls, { nonce: "0", initCode: `${safeInitCode(A1)}00` }), h.caller), "not_your_account", "one byte more");
  await h.policy.sponsor(body(calls, { nonce: "0", initCode: safeInitCode(A1) }), h.caller);
  const h2 = harness();
  at(h2, [A2, A1]);
  await refused(h2.policy.sponsor(body(SHAPES.A!(), { initCode: safeInitCode(A1) }), h2.caller), "stale", "initCode on a deployed account");
});

test("rule 6: the nonce is the read's", async () => {
  const h = harness();
  at(h, [A2, A1]);
  await refused(h.policy.sponsor(body(SHAPES.A!(), { nonce: "4" }), h.caller), "stale");
  await refused(h.policy.sponsor(body(SHAPES.A!(), { nonce: "6" }), h.caller), "stale");
  await refused(h.policy.sponsor(body(SHAPES.A!(), { nonce: `0x${(5n + (1n << 64n)).toString(16)}` }), h.caller), "stale", "another nonce key");
  await h.policy.sponsor(body(SHAPES.A!(), { nonce: "0x5" }), h.caller);
});

// ── The read (rules 7-9, 13) ─────────────────────────────────────────────────

test("rule 7: a head more than 120 s off the server clock is refused, either way", async () => {
  for (const [off, ok] of [[120, true], [-120, true], [121, false], [-121, false]] as const) {
    const h = harness();
    at(h, [A2, A1], { timestamp: NOW_S + off });
    if (ok) await h.policy.sponsor(body(SHAPES.A!()), h.caller);
    else await refused(h.policy.sponsor(body(SHAPES.A!()), h.caller), "unavailable", `${off}`);
  }
});

test("the read: a shape error is not payable, any other failure unavailable, another chain unavailable", async () => {
  const h = harness();
  h.chain.state = new SafeShapeError("not a safe");
  await refused(h.policy.sponsor(body(SHAPES.A!()), h.caller), "not_payable");
  h.chain.state = new Error("rpc down");
  await refused(h.policy.sponsor(body(SHAPES.A!()), h.caller), "unavailable");
  at(h, [A2, A1], { chainId: 42161 });
  await refused(h.policy.sponsor(body(SHAPES.A!()), h.caller), "unavailable");
});

test("rule 8: pinned code only, for EVERY class, removals included", async () => {
  const cases: [string, (h: Harness) => void][] = [
    ["proxy code", (h) => (h.chain.code = `0x${"ab".repeat(32)}`)],
    ["masterCopy", (h) => (h.chain.master = "0x41675c099f32341bf84bfc5382af534df5c7461a")],
    ["fallback handler", (h) => at(h, [A2, A1], { fallbackHandler: `0x${"0".repeat(64)}` })],
    ["singleton slot", (h) => at(h, [A2, A1], { singleton: `0x${"0".repeat(63)}1` })],
    ["module not enabled", (h) => at(h, [A2, A1], { modules: ["0x00000000000000000000000000000000000000aa"] })],
    ["threshold 2", (h) => at(h, [A2, A1], { threshold: 2 })],
  ];
  for (const [what, set] of cases) {
    for (const shape of ["A", "D", "DOR"]) {
      const h = harness();
      at(h, [A2, A1]);
      set(h);
      await refused(h.policy.sponsor(body(SHAPES[shape]!()), h.caller), "not_payable", `${what} / ${shape}`);
      assert.equal(h.bundler.sponsored.length, 0, `${what} / ${shape}`);
    }
  }
});

test("rule 8: the pinned code is cached once seen; masterCopy is read every time", async () => {
  const h = harness();
  at(h, [A2, A1]);
  await h.policy.sponsor(body(SHAPES.A!()), h.caller);
  at(h, [A3, A2, A1], { nonce: 6n });
  await h.policy.sponsor(body(planAddOwner([A3, A2, A1], "0x00000000000000000000000000000000000000c4"), { nonce: "6" }), h.caller);
  assert.equal(h.chain.counts.proxyCode, 1);
  assert.equal(h.chain.counts.proxy, 2);
  h.chain.master = "0x41675c099f32341bf84bfc5382af534df5c7461a";
  at(h, [A3, A2, A1], { nonce: 7n });
  await refused(h.policy.sponsor(body(planRemoveOwners([A3, A2, A1], [A3]), { nonce: "7" }), h.caller), "not_payable");
});

test("rule 9: an extra module or a guard leaves only removals paid", async () => {
  const extras: [string, object][] = [
    ["extra module", { modules: ["0x00000000000000000000000000000000000000aa", "0x75cf11467937ce3f2f357ce24ffc3dbf8fd5c226"] }],
    ["more modules than one page", { moduleNext: `0x${"0".repeat(38)}aa` }],
    ["guard", { guard: `0x${"0".repeat(62)}aa` }],
  ];
  for (const [what, over] of extras) {
    for (const [shape, paid] of [["D", true], ["DD", true], ["DOR", true], ["DOOR", true], ["A", false], ["R", false], ["OR", false], ["OOR", false], ["AR", false]] as const) {
      const h = harness();
      at(h, ownersFor(shape), over);
      if (paid) await h.policy.sponsor(body(SHAPES[shape]!()), h.caller);
      else await refused(h.policy.sponsor(body(SHAPES[shape]!()), h.caller), "not_payable", `${what} / ${shape}`);
    }
  }
});

// ── Rule 10: re-planned against the server's read ────────────────────────────

test("rule 10: a stale removal prev, ring prev, a listed add, or a 13th owner never reaches the paymaster", async () => {
  const h = harness();
  // The client planned against [A2, A1]; the account now lists [A1, A2] (A2 is no longer the head).
  at(h, [A1, A2]);
  await refused(h.policy.sponsor(body(planRemoveOwners([A2, A1], [A2])), h.caller), "stale", "removal prev");
  at(h, [A2, A1], { ring: ref(9) });
  await refused(h.policy.sponsor(body(SHAPES.R!()), h.caller), "stale", "ring prev");
  // The ring is already the one the move goes to (an older read): the encoder refuses it, and that is stale too.
  at(h, [A2, A1], { ring: ref(2) });
  await refused(h.policy.sponsor(body(SHAPES.R!()), h.caller), "stale", "ring already moved");
  await refused(h.policy.sponsor(body(SHAPES.AR!()), h.caller), "stale", "add + ring prev");
  at(h, [A2, A1], { ring: null });
  await refused(h.policy.sponsor(body(SHAPES.R!()), h.caller), "stale", "a first ring planned as a move");
  at(h, [A3, A2, A1]);
  await refused(h.policy.sponsor(body(planAddOwner([A2, A1], A3)), h.caller), "stale", "already an owner");
  const twelve = [...Array.from({ length: 11 }, (_, i) => `0x${(i + 0x100).toString(16).padStart(40, "0")}`), A1];
  at(h, twelve);
  const another: SafeAccountCall[] = [{ fn: "addOwner", owner: A2 }];
  await refused(h.policy.sponsor(body(another), h.caller), "stale", "a 13th owner");
  at(h, [A2]);
  await refused(h.policy.sponsor(body([{ fn: "removeOwner", prev: SAFE_SENTINEL, owner: A2 }]), { ...h.caller, delegationSigner: A2 }), "stale", "the last owner");
  assert.equal(h.bundler.sponsored.length, 0);
  // The 11th and 12th are paid for: getting back into a full account (owner 12-30).
  at(h, twelve.slice(1));
  await h.policy.sponsor(body(another), h.caller);
});

test("rule 10: a first ring (prev none) is paid when the account has none", async () => {
  const h = harness();
  at(h, [A2, A1], { ring: null });
  await h.policy.sponsor(body(planRing(ring(null, 1))), h.caller);
});

test("ledger v3: with a ledger pinned, a rotation without the organiser key is not paid; with none pinned it is", async () => {
  const noLedger = { ...PINS, ledger2: null };
  const dr = planRemoveOwners([A2, A1], [A2], { ring: ring(1, 2) });
  const h = harness();
  at(h, [A2, A1]);
  await refused(h.policy.sponsor(body(dr, {}, ACCOUNT, noLedger), h.caller), "not_payable", "D+R with a ledger pinned");
  assert.equal(h.chain.counts.readState, 0, "refused before any read");
  const n = harness({ pins: noLedger });
  at(n, [A2, A1]);
  const a = await n.policy.sponsor(body(dr, {}, ACCOUNT, noLedger), n.caller);
  assert.match(a.userOpHash, /^0x[0-9a-f]{64}$/, "no ledger on the chain yet: the ring moves alone");
  assert.deepEqual(n.policy.health().busy24h, { general: 0, protective: 0 });
});

test("ledger v3: the re-plan keeps both key calls in order, and refuses a key that is an owner on the server's read", async () => {
  const h = harness();
  at(h, [A2, A1]);
  const door = SHAPES.DOOR!();
  assert.deepEqual(door.filter((c) => c.fn === "setAccountKey").map((c) => (c as { key: string }).key), [firstMove.recordFirst, ORG_KEY]);
  await h.policy.sponsor(body(door), h.caller);
  // A key the client planned against a list without A3; the account now lists A3 (one more passkey).
  const k = harness();
  at(k, [A2, A3, A1]);
  const calls: SafeAccountCall[] = [{ fn: "removeOwner", prev: SAFE_SENTINEL, owner: A2 }, { fn: "setAccountKey", key: A3 }, ...planRing(ring(1, 2))];
  await refused(k.policy.sponsor(body(calls), k.caller), "stale", "a key that is a passkey on the account");
  // The same through a rotation with no removal (key + ring).
  const o = harness();
  at(o, [A2, A1]);
  await refused(o.policy.sponsor(body([{ fn: "setAccountKey", key: A2 }, ...planRing(ring(1, 2))]), o.caller), "stale", "key + ring, the key a passkey");
  assert.equal(k.bundler.sponsored.length + o.bundler.sponsored.length, 0);
});

test("not a change WoCo builds: refused before any read", async () => {
  const h = harness();
  await refused(h.policy.sponsor(body(SHAPES.A!(), { callData: "0xdeadbeef" }), h.caller), "not_payable");
  await refused(h.policy.sponsor(body(SHAPES.A!(), { callData: `${(body(SHAPES.A!()).callData as string)}00` }), h.caller), "not_payable");
  // Ledger v2's per-event move (`setOrganiserKey(bytes32[],address)`), well formed, to the pinned ledger: not a Base call.
  const w = (n: number | string) => (typeof n === "number" ? n.toString(16) : n.replace(/^0x/, "")).padStart(64, "0");
  const v2 = `92c9fb44${w(0x40)}${w(ORG_KEY)}${w(1)}${w(b32(1))}`;
  const v2Op = `0x7bb37428${w(TEST_LEDGER)}${w(0)}${w(0x80)}${w(0)}${w(v2.length / 2)}${v2.padEnd(Math.ceil(v2.length / 64) * 64, "0")}`;
  assert.equal((body(SHAPES.OR!()).callData as string).slice(0, 10), "0x7bb37428", "the same executeUserOp wrapper as a real op");
  await refused(h.policy.sponsor(body(SHAPES.OR!(), { callData: v2Op }), h.caller), "not_payable", "v2's per-event move");
  assert.equal(h.chain.counts.readState, 0);
});

test("the body: five fields, strictly", async () => {
  const h = harness();
  const good = body(SHAPES.A!());
  for (const [what, over] of [
    ["sender", { sender: "0x12" }],
    ["nonce", { nonce: 5 }],
    ["nonce text", { nonce: "five" }],
    ["nonce too big", { nonce: `0x1${"0".repeat(64)}` }],
    ["nonce past uint256 in decimal", { nonce: "9".repeat(78) }],
    ["initCode too large", { initCode: `0x${"00".repeat(4097)}` }],
    ["callData too large", { callData: `0x${"00".repeat(16_385)}` }],
    ["initCode", { initCode: "0x0" }],
    ["callData", { callData: 42 }],
    ["validUntil", { validUntil: "1800000180" }],
    ["validUntil fraction", { validUntil: NOW_S + 0.5 }],
  ] as const) {
    await refused(h.policy.sponsor({ ...good, ...over }, h.caller), "bad_request", what);
  }
  await refused(h.policy.sponsor(null, h.caller), "bad_request");
  // The declared expiry (rule 24's window, declared here).
  await refused(h.policy.sponsor({ ...good, validUntil: NOW_S }, h.caller), "bad_request", "expired");
  await refused(h.policy.sponsor({ ...good, validUntil: NOW_S + 301 }, h.caller), "bad_request", "too long");
  at(h, [A2, A1]);
  await h.policy.sponsor({ ...good, validUntil: NOW_S + 300 }, h.caller);
});

// ── Limits (rules 14-18) ─────────────────────────────────────────────────────

/** A distinct op each time: add the n-th new key at nonce n. */
function nthAdd(h: Harness, n: number) {
  const key = `0x${(0xa000 + n).toString(16).padStart(40, "0")}`;
  at(h, [A2, A1], { nonce: BigInt(n) });
  return body(planAddOwner([A2, A1], key), { nonce: String(n), validUntil: nowS(h) + 180 });
}

test("rule 14: 6 an hour per account; removals have their own 6", async () => {
  const h = harness();
  for (let i = 0; i < SAFE_SPONSOR_LIMITS.perAccountPerHour; i++) await h.policy.sponsor(nthAdd(h, i), h.caller);
  await refused(h.policy.sponsor(nthAdd(h, 99), h.caller), "rate_limited");
  // A revoke still goes: its own budget.
  at(h, [A2, A1], { nonce: 99n });
  await h.policy.sponsor(body(planRemoveOwners([A2, A1], [A2]), { nonce: "99" }), h.caller);
  h.clock.ms += 60 * 60_000 + 1;
  await h.policy.sponsor(nthAdd(h, 100), h.caller);
});

test("rule 14: 20 a day per account, also for changes that never land (they take no place in the month)", async () => {
  const h = harness();
  let n = 0;
  for (let hour = 0; hour < 4; hour++) {
    for (let i = 0; i < 5; i++) await h.policy.sponsor(nthAdd(h, n++), h.caller);
    h.clock.ms += 60 * 60_000 + 1;
    await h.policy.sweep();
  }
  assert.equal(n, 20);
  await refused(h.policy.sponsor(nthAdd(h, n++), h.caller), "rate_limited");
});

test("rule 15: one op counted once; a repeat in 30 s is the same answer with no paymaster call", async () => {
  const h = harness();
  at(h, [A2, A1]);
  const b = body(SHAPES.A!());
  const first = await h.policy.sponsor(b, h.caller);
  const again = await h.policy.sponsor(b, h.caller);
  assert.deepEqual(again, first);
  assert.equal(h.bundler.sponsored.length, 1);
  // Later repeats sign again (the client lost the answer) but never count again; at most 3 signatures.
  h.clock.ms += 31_000;
  await h.policy.sponsor({ ...b, validUntil: NOW_S + 31 + 180 }, h.caller);
  h.clock.ms += 31_000;
  await h.policy.sponsor({ ...b, validUntil: NOW_S + 62 + 180 }, h.caller);
  assert.equal(h.bundler.sponsored.length, 3);
  h.clock.ms += 31_000;
  await refused(h.policy.sponsor({ ...b, validUntil: NOW_S + 93 + 180 }, h.caller), "rate_limited");
  assert.equal(h.bundler.sponsored.length, 3);
  // The budget was charged once: five more distinct ops still fit this hour.
  for (let i = 10; i < 15; i++) await h.policy.sponsor(nthAdd(h, i), h.caller);
  await refused(h.policy.sponsor(nthAdd(h, 15), h.caller), "rate_limited");
});

test("rule 15: the cap of 3 lives 10 minutes; after that the same op is paid again and charged again", async () => {
  const h = harness();
  at(h, [A2, A1]);
  const b = body(SHAPES.A!());
  await h.policy.sponsor(b, h.caller);
  for (let i = 0; i < 2; i++) {
    h.clock.ms += 31_000;
    await h.policy.sponsor({ ...b, validUntil: nowS(h) + 180 }, h.caller);
  }
  h.clock.ms += 31_000;
  await refused(h.policy.sponsor({ ...b, validUntil: nowS(h) + 180 }, h.caller), "rate_limited");
  h.clock.ms += 9 * 60_000;
  await refused(h.policy.sponsor({ ...b, validUntil: nowS(h) + 180 }, h.caller), "rate_limited", "still inside 10 minutes");
  h.clock.ms += 60_000;
  at(h, [A2, A1]);
  await h.policy.sponsor({ ...b, validUntil: nowS(h) + 180 }, h.caller);
  assert.equal(h.bundler.sponsored.length, 4);
  // Charged twice in the hour: four more distinct ops fit, not five.
  for (let i = 10; i < 14; i++) await h.policy.sponsor(nthAdd(h, i), h.caller);
  await refused(h.policy.sponsor(nthAdd(h, 14), h.caller), "rate_limited");
});

test("rule 15: an op already counted is signed again even with the budget full (it was charged once)", async () => {
  const h = harness();
  const first = nthAdd(h, 0);
  await h.policy.sponsor(first, h.caller);
  for (let i = 1; i < SAFE_SPONSOR_LIMITS.perAccountPerHour; i++) await h.policy.sponsor(nthAdd(h, i), h.caller);
  await refused(h.policy.sponsor(nthAdd(h, 50), h.caller), "rate_limited", "the budget is full");
  h.clock.ms += 31_000;
  at(h, [A2, A1], { nonce: 0n });
  await h.policy.sponsor({ ...first, validUntil: nowS(h) + 180 }, h.caller);
});

test("rule 15: the quick repeat is not handed to a session whose key is not on the op", async () => {
  const h = harness();
  at(h, [A2, A1]);
  const b = body(SHAPES.A!());
  await h.policy.sponsor(b, h.caller);
  // A3 is not an owner: the repeat path refuses it the same way the full path does.
  await refused(h.policy.sponsor(b, { ...h.caller, delegationSigner: A3 }), "not_your_account");
});

test("rule 16: one sponsor per account in flight", async () => {
  const h = harness();
  at(h, [A2, A1]);
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const orig = h.chain.readState.bind(h.chain);
  h.chain.readState = async () => {
    await gate;
    return orig();
  };
  const a = h.policy.sponsor(body(SHAPES.A!()), h.caller);
  await refused(h.policy.sponsor(body(SHAPES.D!()), h.caller), "in_flight");
  release();
  await a;
  // Released after a refusal too.
  h.chain.readState = orig;
  at(h, [A2, A1], { nonce: 9n });
  await refused(h.policy.sponsor(body(SHAPES.R!()), h.caller), "stale");
  at(h, [A2, A1], { nonce: 5n });
  await h.policy.sponsor(body(SHAPES.D!()), h.caller);
});

/** The address of a small test private key. */
const keyAddress = (n: number) => addressOf(Uint8Array.from(Buffer.from(n.toString(16).padStart(64, "0"), "hex")));

test("rule 16-17: the locked swap, one in flight per network and 10 a day", async () => {
  // Twelve creator keys, each swapping its own account from one network.
  const keys = Array.from({ length: 12 }, (_, i) => keyAddress(0xb000 + i));
  const h = harness();
  h.unlocked.value = false;
  let paid = 0;
  for (const k of keys) {
    const acct = safeAccountAddress(k).toLowerCase();
    h.chain.state = deployedState({ owners: [k] });
    const p = h.policy.sponsor(body(planSwapOwner([k], k, A2), {}, acct), { parentAddress: acct, delegationSigner: k, ip: IP });
    if (paid < SAFE_SPONSOR_LIMITS.lockedPerIpPerDay) {
      await p;
      paid++;
    } else await refused(p, "rate_limited");
  }
  assert.equal(paid, 10);
  // Another network is not affected.
  const k = keys[11]!;
  const acct = safeAccountAddress(k).toLowerCase();
  h.chain.state = deployedState({ owners: [k] });
  await h.policy.sponsor(body(planSwapOwner([k], k, A2), {}, acct), { parentAddress: acct, delegationSigner: k, ip: "203.0.113.9" });
  assert.equal(h.policy.health().lockedRefusedByNetwork24h, 2);
});

test("rule 16: the locked swap in flight holds its network", async () => {
  const k1 = keyAddress(0x11);
  const k2 = keyAddress(0x22);
  const h = harness();
  h.unlocked.value = false;
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const origFees = h.bundler.fees.bind(h.bundler);
  h.bundler.fees = async () => {
    await gate;
    return origFees();
  };
  const acct1 = safeAccountAddress(k1).toLowerCase();
  const acct2 = safeAccountAddress(k2).toLowerCase();
  h.chain.state = deployedState({ owners: [k1] });
  const first = h.policy.sponsor(body(planSwapOwner([k1], k1, A2), {}, acct1), { parentAddress: acct1, delegationSigner: k1, ip: IP });
  await new Promise((r) => setImmediate(r));
  h.chain.state = deployedState({ owners: [k2] });
  await refused(h.policy.sponsor(body(planSwapOwner([k2], k2, A2), {}, acct2), { parentAddress: acct2, delegationSigner: k2, ip: IP }), "in_flight");
  // Another network is not held (it waits on the same fee read, so it is released together).
  const other = h.policy.sponsor(body(planSwapOwner([k2], k2, A2), {}, acct2), { parentAddress: acct2, delegationSigner: k2, ip: "203.0.113.9" });
  release();
  await first;
  await other;
  // Released: the same network again.
  const k3 = keyAddress(0x33);
  const acct3 = safeAccountAddress(k3).toLowerCase();
  h.chain.state = deployedState({ owners: [k3] });
  await h.policy.sponsor(body(planSwapOwner([k3], k3, A2), {}, acct3), { parentAddress: acct3, delegationSigner: k3, ip: IP });
});

test("rule 17: 60 sponsor requests an hour per network", async () => {
  const h = harness();
  at(h, [A2, A1]);
  const b = body(SHAPES.A!());
  for (let i = 0; i < SAFE_SPONSOR_LIMITS.perIpPerHour; i++) await h.policy.sponsor(b, h.caller);
  await refused(h.policy.sponsor(b, h.caller), "rate_limited");
  await h.policy.sponsor(b, { ...h.caller, ip: "203.0.113.9" });
});

test("rule 18: two lanes; a full general lane leaves removals going", async () => {
  const h = harness();
  // Distinct accounts and networks, so only the lane binds.
  let i = 0;
  const op = (shape: "A" | "D") => {
    const k = keyAddress(++i);
    const acct = safeAccountAddress(k).toLowerCase();
    h.chain.state = deployedState({ owners: [A2, k] });
    const calls = shape === "A" ? planAddOwner([A2, k], A3) : planRemoveOwners([A2, k], [A2]);
    return h.policy.sponsor(body(calls, {}, acct), { parentAddress: acct, delegationSigner: k, ip: `10.0.${i >> 8}.${i & 255}` });
  };
  for (let n = 0; n < SAFE_SPONSOR_LIMITS.generalLanePerMinute; n++) await op("A");
  await refused(op("A"), "busy");
  await op("D");
  assert.deepEqual(h.policy.health().busy24h, { general: 1, protective: 0 });
  h.clock.ms += 60_001;
  h.chain.state = deployedState({ owners: [A2, keyAddress(9_999)], timestamp: nowS(h) });
  const k = keyAddress(9_999);
  const acct = safeAccountAddress(k).toLowerCase();
  await h.policy.sponsor(body(planAddOwner([A2, k], A3), { validUntil: nowS(h) + 180 }, acct), { parentAddress: acct, delegationSigner: k, ip: "10.9.9.9" });
});

// ── Cost and the paymaster's answer (rules 20-23) ───────────────────────────

test("rule 20: the cost cap, exactly; the env may only lower it", async () => {
  const h = harness();
  at(h, [A2, A1]);
  await h.policy.sponsor(body(SHAPES.A!()), h.caller);
  const g = h.bundler.gas;
  const cost = (g.verificationGasLimit + g.callGasLimit + g.preVerificationGas + g.pmVerification + g.pmPostOp) * 6_000_000n;
  assert.equal(h.policy.health().highestCostWei, cost.toString());
  const exact = harness({ maxOpCostWei: cost });
  at(exact, [A2, A1]);
  await exact.policy.sponsor(body(SHAPES.A!()), exact.caller);
  const under = harness({ maxOpCostWei: cost - 1n });
  at(under, [A2, A1]);
  await refused(under.policy.sponsor(body(SHAPES.A!()), under.caller), "unavailable");
  assert.equal(under.policy.health().overCap24h, 1);
  assert.equal(new SafeSponsorPolicy({ ...depsOf(h), maxOpCostWei: SAFE_MAX_OP_COST_WEI * 2n }).maxOpCostWei, SAFE_MAX_OP_COST_WEI);
  assert.equal(new SafeSponsorPolicy({ ...depsOf(h), maxOpCostWei: 0n }).maxOpCostWei, SAFE_MAX_OP_COST_WEI);
  assert.equal(new SafeSponsorPolicy({ ...depsOf(h), maxOpCostWei: SAFE_MAX_OP_COST_WEI }).maxOpCostWei, SAFE_MAX_OP_COST_WEI);
  assert.equal(new SafeSponsorPolicy({ ...depsOf(h), maxOpCostWei: 7n }).maxOpCostWei, 7n);
});

function depsOf(h: Harness) {
  return { chain: h.chain, bundler: h.bundler, isUnlocked: async () => true, wasUnlocked: () => false, noteSponsored: () => true, monthly: monthlyInMemory(), pins: PINS };
}

test("rule 1: the fee is the server's; a fee answer with priority above max is refused", async () => {
  const h = harness();
  at(h, [A2, A1]);
  h.bundler.feeAnswer = { maxFeePerGas: 5n, maxPriorityFeePerGas: 6n };
  await refused(h.policy.sponsor(body(SHAPES.A!()), h.caller), "unavailable");
  h.bundler.feeAnswer = { maxFeePerGas: 0n, maxPriorityFeePerGas: 0n };
  await refused(h.policy.sponsor(body(SHAPES.A!()), h.caller), "unavailable", "a zero fee");
  h.bundler.feeAnswer = { maxFeePerGas: 7_000_000n, maxPriorityFeePerGas: 1_000_000n };
  const a = await h.policy.sponsor(body(SHAPES.A!()), h.caller);
  assert.equal(a.gas.maxFeePerGas, "0x6acfc0");
  assert.equal(h.bundler.sponsored[0]!.maxFeePerGas, "0x6acfc0", "the paymaster signed our fee");
  // Cached for seconds.
  at(h, [A2, A1], { nonce: 6n });
  await h.policy.sponsor(body(SHAPES.D!(), { nonce: "6" }), h.caller);
  assert.equal(h.bundler.feeCalls, 3, "two refused answers are never cached, the good one is");
});

test("rule 21: the paymaster's answer in its one shape, against the server's clock", async () => {
  const cases: [string, (h: Harness) => void][] = [
    ["another paymaster", (h) => (h.bundler.paymaster = "0x0000000000000039cd5e8ae05257ce51c473ddd1")],
    ["ERC-20 mode", (h) => (h.bundler.mode = "02")],
    ["about to expire", (h) => (h.bundler.validity = 59)],
    ["valid too long", (h) => (h.bundler.validity = 3_721)],
    ["not started", (h) => (h.bundler.validAfterOffset = 1)],
    ["a byte short", (h) => (h.bundler.mutateData = (d) => d.slice(0, -2))],
    ["a byte long", (h) => (h.bundler.mutateData = (d) => `${d}00`)],
  ];
  for (const [what, set] of cases) {
    const h = harness();
    at(h, [A2, A1]);
    set(h);
    await refused(h.policy.sponsor(body(SHAPES.A!()), h.caller), "unavailable", what);
    assert.deepEqual(h.mark.calls, [], `${what}: nothing marked`);
  }
  const ok = harness();
  at(ok, [A2, A1]);
  ok.bundler.mode = "01";
  ok.bundler.validity = 3_600;
  await ok.policy.sponsor(body(SHAPES.A!()), ok.caller);
});

test("rule 22: the paymaster's signature must be one of its signers', over THIS op", async () => {
  const h = harness();
  at(h, [A2, A1]);
  h.bundler.signKey = K2;
  await refused(h.policy.sponsor(body(SHAPES.A!()), h.caller), "unavailable", "another signer");
  assert.equal(h.policy.health().signerFailures24h, 1);
  assert.equal(h.policy.health().ok, false);
  const h2 = harness();
  at(h2, [A2, A1]);
  // A real signer's signature over another op (gas changed after signing).
  h2.bundler.mutateData = (d) => d.replace(/1b$|1c$/, (v) => (v === "1b" ? "1c" : "1b"));
  await refused(h2.policy.sponsor(body(SHAPES.A!()), h2.caller), "unavailable");
  // signers() asked once per 10 minutes.
  const h3 = harness();
  at(h3, [A2, A1]);
  await h3.policy.sponsor(body(SHAPES.A!()), h3.caller);
  at(h3, [A2, A1], { nonce: 6n });
  await h3.policy.sponsor(body(SHAPES.D!(), { nonce: "6" }), h3.caller);
  assert.equal(h3.chain.counts.signers, 1);
  h3.clock.ms += 10 * 60_000;
  at(h3, [A2, A1], { nonce: 7n, timestamp: NOW_S + 600 });
  await h3.policy.sponsor(body(SHAPES.A!(), { nonce: "7", validUntil: NOW_S + 600 + 180 }), h3.caller);
  assert.equal(h3.chain.counts.signers, 2);
});

test("rule 22: the signer list could not be read = not a signer", async () => {
  const h = harness();
  at(h, [A2, A1]);
  h.chain.isPaymasterSigner = async () => {
    throw new Error("rpc down");
  };
  await refused(h.policy.sponsor(body(SHAPES.A!()), h.caller), "unavailable");
  assert.deepEqual(h.mark.calls, []);
  // Finding 7a (Fable 12-03): an unread list is our RPC, not the paymaster's key: it refuses, never pages.
  const hl = h.policy.health();
  assert.equal(hl.signerFailures24h, 0);
  assert.equal(hl.signerUnread24h, 1);
  assert.equal(hl.ok, true);
  // ...and the next attempt reads the list again (an unread is never cached).
  h.chain.isPaymasterSigner = async () => true;
  h.clock.ms += 31_000;
  at(h, [A2, A1]);
  await h.policy.sponsor(body(SHAPES.A!(), { validUntil: nowS(h) + 180 }), h.caller);
});

test("health (finding 7b): five bundler failures in a row since the last sponsored op page; a simulation refusal neither counts nor clears", async () => {
  const h = harness();
  at(h, [A2, A1]);
  h.bundler.feeAnswer = new BundlerError("HTTP 401", "http");
  for (let i = 0; i < 4; i++) await refused(h.policy.sponsor(body(SHAPES.A!()), h.caller), "unavailable");
  assert.equal(h.policy.health().ok, true, "four is not yet");
  assert.equal(h.policy.health().bundlerFailuresInARow, 4);
  // A simulation refusal: the op's fault, so it says nothing about our key or policy.
  h.bundler.feeAnswer = { maxFeePerGas: 6_000_000n, maxPriorityFeePerGas: 1_000_000n };
  h.bundler.sponsorError = new BundlerError("AA23 reverted", "rejected");
  await refused(h.policy.sponsor(body(SHAPES.A!()), h.caller), "not_payable");
  assert.equal(h.policy.health().bundlerFailuresInARow, 4);
  // A policy refusal answered as an RPC error (finding 8 calls it "http"): the fifth.
  h.bundler.sponsorError = new BundlerError("Sponsorship policy is not active", "http");
  await refused(h.policy.sponsor(body(SHAPES.A!()), h.caller), "unavailable");
  assert.equal(h.policy.health().ok, false, "five in a row pages");
  // A sponsored op clears it.
  h.bundler.sponsorError = null;
  at(h, [A2, A1], { nonce: 6n });
  await h.policy.sponsor(body(SHAPES.D!(), { nonce: "6" }), h.caller);
  assert.equal(h.policy.health().bundlerFailuresInARow, 0);
  assert.equal(h.policy.health().ok, true);
  // So does an accepted send; a failed one counts.
  const s = harness();
  at(s, [A2, A1]);
  const b = body(SHAPES.A!());
  const a = await s.policy.sponsor(b, s.caller);
  s.bundler.feeAnswer = new BundlerError("timed out", "network");
  s.clock.ms += 6_000; // past the 5 s fee cache
  for (let i = 0; i < 4; i++) {
    at(s, [A2, A1], { nonce: BigInt(6 + i) });
    await refused(s.policy.sponsor(body(SHAPES.D!(), { nonce: String(6 + i), validUntil: nowS(s) + 180 }), s.caller), "unavailable");
  }
  assert.equal(s.policy.health().bundlerFailuresInARow, 4);
  await s.policy.send({ userOpHash: a.userOpHash, signature: ownerSignature(b, a, K2).signature }, IP);
  assert.equal(s.policy.health().bundlerFailuresInARow, 0, "an accepted send clears it");
});

test("health (finding 7c): the last five sponsor attempts all over the cap page; one under clears it", async () => {
  const h = harness();
  h.bundler.feeAnswer = { maxFeePerGas: 3_000_000_000n, maxPriorityFeePerGas: 1_000_000n };
  for (let i = 0; i < 5; i++) {
    at(h, [A2, A1], { nonce: BigInt(5 + i) });
    await refused(h.policy.sponsor(body(SHAPES.D!(), { nonce: String(5 + i) }), h.caller), "unavailable", `over cap ${i + 1}`);
    assert.equal(h.policy.health().ok, i < 4, `attempt ${i + 1}`);
  }
  assert.equal(h.policy.health().overCap24h, 5);
  h.bundler.feeAnswer = { maxFeePerGas: 6_000_000n, maxPriorityFeePerGas: 1_000_000n };
  h.clock.ms += 6_000;
  at(h, [A2, A1], { nonce: 10n });
  await h.policy.sponsor(body(SHAPES.D!(), { nonce: "10", validUntil: nowS(h) + 180 }), h.caller);
  assert.equal(h.policy.health().ok, true);
  assert.equal(h.policy.health().overCap24h, 5, "the count stays, the page clears");
});

test("health: the hourly probes page on a code change, not on an unread", async () => {
  const pins = { paymaster: "0x777777777777aec03fd955926dbf81597e66834c", paymasterCodeHash: "0xaa", keyRing: "0x00000000000000000000000000000000000a11c3", keyRingCodeHash: "0xbb" };
  const h = harness();
  h.chain.codeHash = async (a: string) => (a === pins.paymaster ? "0xaa" : "0xbb");
  h.chain.entryPointDeposit = async () => 123n;
  await h.policy.probe(pins);
  assert.equal(h.policy.health().ok, true);
  assert.deepEqual((h.policy.health().probes as { depositWei: string }).depositWei, "123");
  h.chain.codeHash = async (a: string) => (a === pins.paymaster ? "0xcc" : "0xbb");
  await h.policy.probe(pins);
  assert.equal(h.policy.health().ok, false, "the paymaster's code changed");
  h.chain.codeHash = async (a: string) => (a === pins.paymaster ? "0xaa" : "0xcc");
  await h.policy.probe(pins);
  assert.equal(h.policy.health().ok, false, "the key ring's code changed");
  h.chain.codeHash = async () => {
    throw new Error("rpc down");
  };
  await h.policy.probe(pins);
  assert.equal(h.policy.health().ok, true, "an unread is not a change");
});

test("rule 23: the mark must hold before the answer is given", async () => {
  const h = harness();
  at(h, [A2, A1]);
  h.mark.ok = false;
  await refused(h.policy.sponsor(body(SHAPES.A!()), h.caller), "unavailable");
  assert.equal(h.policy.health().markFailures24h, 1);
  assert.equal(h.policy.health().ok, false);
});

test("the bundler's refusals: its simulation is 'not payable', anything else 'unavailable'; health names the kind", async () => {
  const h = harness();
  at(h, [A2, A1]);
  h.bundler.sponsorError = new BundlerError("AA23 reverted", "rejected");
  await refused(h.policy.sponsor(body(SHAPES.A!()), h.caller), "not_payable");
  // AA25: an op of the account's own is still pending at the bundler; read again (Base, 12-03).
  h.bundler.sponsorError = new BundlerError("pm_sponsorUserOperation: UserOperation reverted with reason: AA25 invalid account nonce", "rejected");
  h.clock.ms += 31_000;
  await refused(h.policy.sponsor(body(SHAPES.A!(), { validUntil: nowS(h) + 180 }), h.caller), "stale");
  // AA10: a first op whose account another op just deployed; read again (Fable 12-03).
  h.bundler.sponsorError = new BundlerError("pm_sponsorUserOperation: UserOperation reverted with reason: AA10 sender already constructed", "rejected");
  h.clock.ms += 31_000;
  await refused(h.policy.sponsor(body(SHAPES.A!(), { validUntil: nowS(h) + 180 }), h.caller), "stale");
  // Only from the simulation: the same text in a network failure is still "unavailable".
  h.bundler.sponsorError = new BundlerError("AA25 invalid account nonce", "network");
  h.clock.ms += 31_000;
  at(h, [A2, A1], { nonce: 6n });
  await refused(h.policy.sponsor(body(SHAPES.D!(), { nonce: "6", validUntil: nowS(h) + 180 }), h.caller), "unavailable");
  h.bundler.sponsorError = new BundlerError("Insufficient Pimlico balance", "balance");
  h.clock.ms += 31_000;
  at(h, [A2, A1], { nonce: 7n });
  await refused(h.policy.sponsor(body(SHAPES.R!(), { nonce: "7", validUntil: nowS(h) + 180 }), h.caller), "unavailable");
  const hl = h.policy.health();
  assert.equal((hl.lastError as { kind: string }).kind, "balance");
  assert.equal(hl.ok, false, "a dry balance pages");
  h.clock.ms += 16 * 60_000;
  assert.equal(h.policy.health().ok, true, "and clears 15 min on");
  // A bundler on another chain pages too, and so does Pimlico's own limit; a network blip does not.
  const c = harness();
  at(c, [A2, A1]);
  c.bundler.feeAnswer = new BundlerError("bundler serves chain 1", "chain");
  await refused(c.policy.sponsor(body(SHAPES.A!()), c.caller), "unavailable");
  assert.equal(c.policy.health().ok, false);
  const r = harness();
  at(r, [A2, A1]);
  r.bundler.feeAnswer = new BundlerError("slow down", "rate-limited");
  await refused(r.policy.sponsor(body(SHAPES.A!()), r.caller), "unavailable");
  assert.equal(r.policy.health().ok, false);
  const n = harness();
  at(n, [A2, A1]);
  n.bundler.feeAnswer = new BundlerError("timed out", "network");
  await refused(n.policy.sponsor(body(SHAPES.A!()), n.caller), "unavailable");
  assert.equal(n.policy.health().ok, true);
});

test("server/client parity: the answer's hash is the EntryPoint's for the op the client will sign", async () => {
  const h = harness();
  at(h, [A2, A1]);
  const b = body(SHAPES.AR!());
  const a = await h.policy.sponsor(b, h.caller);
  const { op } = ownerSignature(b, a, K2);
  assert.equal(entryPointUserOpHash(op, 8453), a.userOpHash);
  assert.equal(a.paymasterAndData.length, 2 + 130 * 2);
  assert.ok(safeOpMaxCost(op) <= SAFE_MAX_OP_COST_WEI);
});

// ── Dark ─────────────────────────────────────────────────────────────────────

test("dark: no bundler = every sponsor unavailable, nothing read, health unknown (never pages)", async () => {
  const h = harness({ bundler: null });
  await refused(h.policy.sponsor(body(SHAPES.A!()), h.caller), "unavailable");
  assert.equal(h.chain.counts.readState, 0);
  const hl = h.policy.health();
  assert.equal(hl.ok, null);
  assert.equal(hl.configured, false);
});

test("checkChain (Fable 12-03 4c): a wrong chain is red health, never a throw; an unreachable bundler alone is not red", async () => {
  const h = harness();
  h.bundler.chainError = new BundlerError("bundler serves chain 1, not 8453", "chain");
  await h.policy.checkBundlerChain(); // never throws: card sales do not need Base sponsorship
  assert.equal(h.bundler.chainCalls, 1);
  assert.equal(h.policy.health().ok, false);
  assert.equal((h.policy.health().lastError as { kind: string }).kind, "chain");
  h.bundler.chainError = new BundlerError("timed out", "network");
  await h.policy.checkBundlerChain();
  assert.equal(h.policy.health().ok, true, "an unreachable bundler at boot is not red by itself");
  h.bundler.chainError = null;
  await h.policy.checkBundlerChain();
  assert.equal(h.bundler.chainCalls, 3);
  const dark = harness({ bundler: null });
  await dark.policy.checkBundlerChain();
  assert.equal(dark.policy.health().ok, null);
});

test("Fable 5a sign-off 2 (P1a): the timer's checks have their own streak - five page, a good check clears it, ops untouched", async () => {
  const h = harness();
  // A boot during a Pimlico outage: five failed checks (40 min) page...
  h.bundler.chainError = new BundlerError("HTTP 503", "http");
  for (let i = 0; i < 4; i++) await h.policy.checkBundlerChain();
  assert.equal(h.policy.health().ok, true, "four is not yet");
  await h.policy.checkBundlerChain();
  assert.equal(h.policy.health().ok, false, "five in a row pages");
  assert.equal(h.policy.health().chainCheckFailuresInARow, 5);
  assert.equal(h.policy.health().bundlerFailuresInARow, 0, "the checks never move the ops streak");
  // ...and the first good check clears it, with no user op sponsored.
  h.bundler.chainError = null;
  await h.policy.checkBundlerChain();
  assert.equal(h.policy.health().chainCheckFailuresInARow, 0);
  assert.equal(h.policy.health().ok, true, "a good check clears its own streak");

  // A dead policy id fails only at pm_sponsorUserOperation: a good chain check must not hide it.
  const p = harness();
  at(p, [A2, A1]);
  // (Four fee failures first: one op may be sponsored only so many times.)
  p.bundler.feeAnswer = new BundlerError("HTTP 502", "http");
  for (let i = 0; i < 4; i++) await refused(p.policy.sponsor(body(SHAPES.A!()), p.caller), "unavailable");
  p.bundler.feeAnswer = { maxFeePerGas: 6_000_000n, maxPriorityFeePerGas: 1_000_000n };
  p.bundler.sponsorError = new BundlerError("sponsorshipPolicy not active", "http");
  await refused(p.policy.sponsor(body(SHAPES.A!()), p.caller), "unavailable");
  assert.equal(p.policy.health().ok, false);
  await p.policy.checkBundlerChain();
  assert.equal(p.policy.health().bundlerFailuresInARow, 5, "a good eth_chainId leaves the ops streak alone");
  assert.equal(p.policy.health().ok, false, "still red until an op is sponsored");
});

test("Fable 5a sign-off 2 (P1b): the timer's check reaches the bundler every time - a key revoked after boot is seen", async () => {
  const h = harness();
  at(h, [A2, A1]);
  await h.policy.checkBundlerChain(); // boot: good
  await h.policy.sponsor(body(SHAPES.A!()), h.caller); // the per-op path remembers the good answer
  const before = h.bundler.chainCalls;
  // The key is revoked: every later call is 401.
  h.bundler.chainError = new BundlerError("HTTP 401", "http");
  for (let i = 0; i < 5; i++) await h.policy.checkBundlerChain();
  assert.equal(h.bundler.chainCalls, before + 5, "each timer check is a real call");
  assert.equal(h.policy.health().ok, false, "five failed checks page without any user op");
});
