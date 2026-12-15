/**
 * Phase 5b4b: the key-ring flows' Safe side (`keyring/safe-keys.ts`) against the in-memory chain. The ring's
 * members from the Safe owner list, the ring named alone (enrolment, giving keys), background writes that never
 * open the unlock sheet (5b5), the removal's flip that never goes without ledger v3's account key when a ledger is
 * pinned (Fable 5b4 consult tests 13, 16), and the check at unlock that replaces the v2 catch-up (test 15).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { hexToBytes } from "@noble/hashes/utils.js";
import { appOwnerAddress, appOwnerSigner, SafeOpLockedError, SafeSponsorRefusedError, type SafeAccountEnv } from "../src/lib/auth/safe-account.js";
import type { SafeCoOwnerHost } from "../src/lib/auth/safe-co-owner-flows.js";
import {
  quietSafeHost,
  SAFE_FLIP_HOLD_POLL_MS,
  SAFE_FLIP_HOLD_WAIT_MS,
  safeAccountKeyAt,
  safeAccountKeyAtUnlock,
  safeAccountKeyMove,
  safeFlip,
  safeFlipHeld,
  safeFlipHoldIo,
  safeFlipMayHaveLanded,
  safeListedAt,
  safeRingListed,
  safeSetRing,
  type SafeFlipHoldIo,
} from "../src/lib/keyring/safe-keys.js";
import { FakeSafeChain, PINS, TEST_LEDGER } from "./fake-safe-chain.js";
import { deriveOrganiserKey } from "@woco/shared/crypto/organiser-key";
import { NO_RING } from "@woco/shared/keyring/anchor";
import { currentSecretOf } from "../src/lib/auth/account-chain.js";
import { grantNoncesFrom, SAFE_REMOVAL_NEEDS_LEDGER_MESSAGE, safeRotation, type AccountKeysHost, type UnlockedSeed } from "../src/lib/keyring/account-keys.js";

const K1 = hexToBytes("ac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80");
const K2 = hexToBytes("59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");
const A1 = appOwnerAddress(K1);
const A2 = appOwnerAddress(K2);
const ref = (n: number) => n.toString(16).padStart(64, "0");
const OUT = "0x00000000000000000000000000000000000000dd";
const NEW = "0x00000000000000000000000000000000000000ee";
const FOREIGN = "0x00000000000000000000000000000000000000fa";

function host(c: FakeSafeChain, env?: SafeAccountEnv): SafeCoOwnerHost {
  const e = env ?? c.env();
  return {
    account: () => c.account,
    signer: () => appOwnerSigner(K1, c.account, e.pins, () => c.sim.timestamp),
    lockedMessage: () => "locked",
    env: async () => e,
  };
}
const deployed = (owners: string[], init = {}) => new FakeSafeChain(A1, { deployed: true, owners, ...init });
const sends = (c: FakeSafeChain) => c.log.filter((e) => e.kind === "send").length;

test("members: the Safe owner list once deployed; undeployed, the key that created it", async () => {
  assert.deepEqual(await safeRingListed(host(deployed([A2, A1]))), [A1, A2].sort());
  assert.deepEqual(await safeRingListed(host(new FakeSafeChain(A1))), [A1]);
  const locked: SafeCoOwnerHost = { ...host(deployed([A1])), signer: () => null };
  await assert.rejects(safeRingListed(locked), { message: "locked" });
});

test("the ring alone (enrolment, giving keys): one op, the ring only - no key call even with a ledger pinned", async () => {
  const c = deployed([A1, A2], { ring: ref(1) });
  const r = await safeSetRing(host(c), { prev: ref(1), next: ref(2) });
  assert.deepEqual(r, { confirmed: true });
  assert.equal(c.sim.ring, ref(2));
  assert.equal(c.sim.accountKey, null);
  assert.equal(sends(c), 1);
});

test("5b5: a background write on a locked account never opens the unlock sheet - a quiet refusal", async () => {
  const c = deployed([A1, A2], { ring: ref(1) });
  let asked = 0;
  const env = c.env();
  env.transport = {
    ...env.transport,
    sponsor: async () => {
      throw new SafeSponsorRefusedError("the account is locked", "locked");
    },
  } as typeof env.transport;
  env.sponsorHooks = { unlock: async () => (asked++, true) };
  await assert.rejects(safeSetRing(quietSafeHost(host(c, env)), { prev: ref(1), next: ref(2) }), SafeOpLockedError);
  assert.equal(asked, 0, "no sheet from a background write");
  assert.equal(sends(c), 0);
  assert.ok(env.sponsorHooks, "the host's own env keeps its hooks for the person's own taps");
  // The same host, not quiet: the person's tap does get the sheet.
  await assert.rejects(safeSetRing(host(c, env), { prev: ref(1), next: ref(2) }));
  assert.equal(asked, 1);
});

test("the key move: null only when no ledger is pinned; the outgoing key is passed through for the planner", () => {
  assert.equal(safeAccountKeyMove(null, NEW, OUT), null);
  assert.deepEqual(safeAccountKeyMove(TEST_LEDGER, NEW.toUpperCase().replace("0X", "0x"), OUT), { ledger: TEST_LEDGER, key: NEW, outgoing: OUT });
});

test("'Finish removing' (nobody going) is never a bare ring move: refused without the account key; with it, one op that takes nobody off (Fable PR 3a sign-off N8)", async () => {
  const c = deployed([A1, A2], { ring: ref(1) });
  await assert.rejects(safeFlip(host(c), [], { prev: ref(1), next: ref(2) }, null), /account key/);
  assert.equal(c.log.length, 0, "nothing signed or sent");
  const r = await safeFlip(host(c), [], { prev: ref(1), next: ref(2) }, { ledger: TEST_LEDGER, key: NEW, outgoing: OUT });
  assert.equal(r.confirmed, true);
  assert.deepEqual([...c.sim.owners].sort(), [A1, A2].sort(), "nobody taken off");
  assert.equal(c.sim.ring, ref(2));
  assert.deepEqual(c.sim.usedAccountKeys, [OUT, NEW]);
  assert.equal(c.sim.nonce, 1n, "one op");
});

test("Fable 13/16: with a ledger pinned the flip never goes without the account key - nothing signed, nothing sent", async () => {
  const c = deployed([A1, A2], { ring: ref(1) });
  await assert.rejects(safeFlip(host(c), [A2], { prev: ref(1), next: ref(2) }, null), /account key/);
  const elsewhere = { ledger: `0x${"9".repeat(40)}`, key: NEW, outgoing: OUT };
  await assert.rejects(safeFlip(host(c), [A2], { prev: ref(1), next: ref(2) }, elsewhere), /account key/);
  assert.equal(c.log.length, 0);

  const r = await safeFlip(host(c), [A2], { prev: ref(1), next: ref(2) }, { ledger: TEST_LEDGER, key: NEW, outgoing: OUT });
  assert.deepEqual(r, { confirmed: true, block: c.sim.block }, "with the block it landed in (rule 14's minBlock)");
  assert.deepEqual(c.sim.owners, [A1]);
  assert.equal(c.sim.ring, ref(2));
  assert.deepEqual(c.sim.usedAccountKeys, [OUT, NEW], "from zero: the outgoing key recorded first");

  // No ledger pinned (Base before 5c): refused, nothing sent - the events' key would have nowhere to go, and a removal
  // that leaves events on a key the removed passkey derives must never look done (commit review 12-06).
  const d = deployed([A1, A2], { ring: ref(1) });
  d.pins = { ...PINS, ledger2: null };
  await assert.rejects(safeFlip(host(d), [A2], { prev: ref(1), next: ref(2) }, null), /no ledger/);
  assert.equal(d.sim.ring, ref(1));
  assert.deepEqual(d.sim.owners, [A1, A2]);
  assert.equal(sends(d), 0);
});

test("a Safe rotation with no ledger pinned is refused before anything begins - no copies, no ring stored (source)", () => {
  const src = readFileSync(new URL("../src/lib/keyring/account-keys.ts", import.meta.url), "utf8");
  const rot = src.slice(src.indexOf("async function safeRotation("), src.indexOf("\n}\n", src.indexOf("async function safeRotation(")));
  const refuse = rot.indexOf("if (!ledger) throw new Error(SAFE_REMOVAL_NEEDS_LEDGER_MESSAGE);");
  assert.ok(refuse > 0 && refuse < rot.indexOf("return {"), "refused before the steps exist");
  // rotateOnRemovalFor builds the stack's flip BEFORE liveRotationSteps and rotateOnRemoval: nothing has begun.
  const entry = src.slice(src.indexOf("export async function rotateOnRemovalFor("));
  const built = entry.indexOf("await safeRotation(");
  assert.ok(built >= 0 && built < entry.indexOf("liveRotationSteps({"));
  assert.ok(built < entry.indexOf("await rotateOnRemoval(steps"));
});

test("gap 1: only an error thrown AFTER the flip was sent, and not a proven death, says it may have landed", async () => {
  const flip = (c: FakeSafeChain, env?: SafeAccountEnv) =>
    safeFlip(host(c, env), [A2], { prev: ref(1), next: ref(2) }, { ledger: TEST_LEDGER, key: NEW, outgoing: OUT }).then(
      () => assert.fail("landed"),
      (e: unknown) => e,
    );
  const warn = console.warn;
  console.warn = () => {};
  try {
    // Before the send (the plan's read failed): nothing went, so nothing can land.
    const pre = deployed([A1, A2], { ring: ref(1) });
    pre.readQueue.push(new Error("rpc down"));
    const e1 = await flip(pre);
    assert.equal(sends(pre), 0);
    assert.equal(safeFlipMayHaveLanded(e1), false);
    // Sent, then provably dead: the chain went past the op's life with the nonce unchanged.
    const dead = deployed([A1, A2], { ring: ref(1) });
    dead.dropOnSend = true;
    const e2 = await flip(dead);
    assert.equal(sends(dead), 1);
    assert.equal((e2 as Error).name, "SafeOpDeadError");
    assert.equal(safeFlipMayHaveLanded(e2), false);
    // Sent, outcome never learned (the chain's clock stood still for the whole wait): it may still land.
    const unknown = deployed([A1, A2], { ring: ref(1) });
    unknown.dropOnSend = true;
    const env = unknown.env({ outcomeMaxWaitMs: 8_000 });
    env.sleep = async () => {};
    const e3 = await flip(unknown, env);
    assert.equal((e3 as Error).name, "SafeOpUnknownError");
    assert.equal(safeFlipMayHaveLanded(e3), true);
  } finally {
    console.warn = warn;
  }
  assert.equal(safeFlipMayHaveLanded(new Error("x")), false);
  assert.equal(safeFlipMayHaveLanded("x"), false);
  assert.equal(safeFlipMayHaveLanded(null), false);
});

test("Fable 14 through the flip: a read-back off the plan comes back with the result, the flip still confirmed", async () => {
  const c = deployed([A1, A2], { ring: ref(1), accountKey: OUT, accountKeyEpoch: 1, usedAccountKeys: [OUT] });
  const env = c.env();
  const t = env.transport;
  env.transport = {
    ...t,
    send: async (o, s) => {
      Object.assign(c.sim, { accountKey: FOREIGN, accountKeyEpoch: c.sim.accountKeyEpoch + 1, usedAccountKeys: [...c.sim.usedAccountKeys, FOREIGN] });
      return t.send(o, s);
    },
  } as typeof t;
  const r = await safeFlip(host(c, env), [A2], { prev: ref(1), next: ref(2) }, { ledger: TEST_LEDGER, key: NEW, outgoing: OUT });
  assert.equal(r.confirmed, true);
  assert.match(r.accountKeyIssue ?? "", /epoch/);
});

test("Fable 15: at unlock zero or this device's key is quiet; any other key is attention; nothing is ever sent", async () => {
  const at = async (init: object, current = OUT, env?: (c: FakeSafeChain) => SafeAccountEnv, held: string | null = ref(1)) => {
    const c = deployed([A1, A2], { ring: ref(1), ...init });
    const v = await safeAccountKeyAtUnlock(host(c, env?.(c)), current, held);
    assert.equal(c.log.filter((e) => e.kind !== "mine").length, 0, "a read only");
    return v;
  };
  assert.equal(await at({}), "quiet", "never set");
  assert.equal(await at({ accountKey: OUT, accountKeyEpoch: 2, usedAccountKeys: ["0x00000000000000000000000000000000000000cc", OUT] }), "quiet", "this device's");
  assert.equal(await at({ accountKey: OUT, accountKeyEpoch: 2 }, OUT.toUpperCase().replace("0X", "0x")), "quiet", "case does not matter");
  assert.equal(await at({ accountKey: FOREIGN, accountKeyEpoch: 1, usedAccountKeys: [FOREIGN] }), "attention");
  // Fable 5b4b-1 sign-off, change 2: judged only when the same read shows the ring this device holds. Another
  // passkey's rotation landing between the confirm and this read moves both: not foreign, just not this device's yet.
  assert.equal(await at({ accountKey: FOREIGN, accountKeyEpoch: 1, usedAccountKeys: [FOREIGN] }, OUT, undefined, ref(2)), "unknown", "ring moved on");
  assert.equal(await at({ accountKey: FOREIGN, accountKeyEpoch: 1, usedAccountKeys: [FOREIGN] }, OUT, undefined, null), "unknown", "the chain has a ring this device does not hold");
  // Delta check: one passkey, no ring anywhere - device and chain agree, and a foreign key there is the only signal.
  assert.equal(await at({ ring: null, accountKey: FOREIGN, accountKeyEpoch: 1, usedAccountKeys: [FOREIGN] }, OUT, undefined, null), "attention", "no ring on either side: still judged");
  assert.equal(await at({ accountKey: FOREIGN, accountKeyEpoch: 1, usedAccountKeys: [FOREIGN] }, OUT, undefined, ref(1).toUpperCase()), "attention", "case does not matter");
  assert.equal(await at({}, OUT, (c) => c.env({ pins: { ...PINS, ledger2: null } })), "none", "no ledger pinned: nothing to check");
  assert.equal(
    await at({}, OUT, (c) => {
      const e = c.env();
      e.readState = async () => {
        throw new Error("rpc down");
      };
      return e;
    }),
    "unknown",
  );
  assert.equal(
    await at({}, OUT, (c) => {
      const e = c.env();
      const read = e.readState;
      e.readState = async (a, f) => ({ ...(await read(a, f)), accountKey: null });
      return e;
    }),
    "unknown",
    "a read without the ledger decides nothing",
  );
});

test("account-keys under Safe (source): lists through the Safe handle; writes nobody tapped for are quiet, a tap is not", () => {
  const src = readFileSync(new URL("../src/lib/keyring/account-keys.ts", import.meta.url), "utf8");
  const fn = (decl: string) => {
    const i = src.indexOf(decl);
    assert.ok(i >= 0, decl);
    return src.slice(i, src.indexOf("\n}\n", i));
  };
  // Every list read under Safe: the owners through the host's Safe handle, never a Kernel reader first.
  for (const decl of ["export async function giveKeysTo(", "export async function passkeysWithoutKeys(", "export async function ringForChange("]) {
    const b = fn(decl);
    assert.match(b, /listedOnChain\(h, /, decl);
  }
  const give = fn("export async function giveKeysTo(");
  assert.ok(give.includes("if (safe) {") && give.indexOf("if (safe) {") < give.indexOf('import("../auth/kernel-account.js")'), "giving keys: Safe first");
  // Giving keys is the person's tap: the env as built, with its prompts.
  assert.match(give, /await safeSetRing\(await safe\.coOwnerHost\(\), \{ prev: ring\.prev, next: ring\.next \}\);/);
  // Enrolment runs from the unlock, nobody tapped: quiet, and never on another account than the one it began for.
  const enrol = fn("async function enrolSelf(");
  assert.match(enrol, /if \(!parent \|\| gen !== h\.lockGen\(\) \|\| h\.unlocked\(\)\?\.parent !== parent\) return;\n\s+const \{ quietSafeHost, safeSetRing \} = await import\("\.\/safe-keys\.js"\);\n\s+const res = await safeSetRing\(quietSafeHost\(sh\), /);
  assert.ok(enrol.includes("if (safe) {") && enrol.indexOf("if (safe) {") < enrol.indexOf("await h.ensureKernel();"), "no Kernel built under Safe");
  // The removal: quiet only when the unlock resumes it.
  const rot = fn("async function safeRotation(");
  assert.match(rot, /const opHost = quiet \? sk\.quietSafeHost\(host\) : host;/);
  assert.match(rot, /const r = await sk\.safeFlip\(opHost, going, ring, move as SafeAccountKeyMove \| null\);\n\s+if \(r\.accountKeyIssue\) h\.setNotice\("attention"\);/);
  assert.match(rot, /moveOrganiserKey: async \(\) => \{\n\s+throw new Error\(/);
  // The outgoing key is the generation being left, derived and zeroed; only its address is kept.
  assert.match(rot, /const derived = deriveOrganiserKey\(currentSecretOf\(u\.seed, u\.chain\)\);\n\s+const outgoing = derived\.address\.toLowerCase\(\);\n\s+derived\.privateKey\.fill\(0\);/);
  // 5b4b-1b: the wait reads through the person's own handle (reads only, so never the quiet one's concern), and a
  // ring it does not know is followed back through the stored rings.
  assert.match(rot, /confirmFlip: \(f\) => sk\.safeFlipHeld\(sk\.safeFlipHoldIo\(host, fetchKeyRing\), f\),/);
  // A wait that ran out is not "didn't finish": the box says it is still being confirmed, nothing more.
  const run = fn("export async function rotateOnRemovalFor(");
  // Refused = nothing began; stopped (the account changed here) = nothing said to the account now signed in.
  assert.match(
    run,
    /if \(alive\(\) && !\(e instanceof RotationRefusedError\) && !\(e instanceof RemovalStoppedError\)\) \{\s*await notePendingRemoval\(h, u\.seedAddress, u\.parent, keys, e instanceof FlipUnconfirmedError\);\s*\}/,
  );
  assert.match(
    fn("async function notePendingRemoval("),
    /if \(p && p\.parent === parent && p\.phase === "copying"\) h\.setPendingRemoval\(\{ going: p\.going, confirming, \.\.\.\(p\.going\.length === 0 \? \{ owed: true \} : \{\}\) \}\);/,
  );
});

test("the rotation's Safe steps at runtime: the outgoing key is the generation left, the flip lands with its block", async () => {
  const SEED = `0x${"5e".repeat(32)}`;
  const chain = { ringRef: ref(1), gen: 1, secrets: [`0x${"11".repeat(32)}`] };
  const left = deriveOrganiserKey(currentSecretOf(SEED, chain));
  left.privateKey.fill(0);
  const outgoing = left.address.toLowerCase();
  const c = deployed([A1, A2], { ring: ref(1) });
  const notices: unknown[] = [];
  const h = {
    setNotice: (n: unknown) => void notices.push(n),
    readRingAnchor: async () => ref(1),
  } as unknown as AccountKeysHost;
  const u = { seedAddress: A1, parent: c.account, seed: SEED, expiresAt: null, chain } as UnlockedSeed;
  const env = c.env();
  const tags: unknown[] = [];
  const read = env.readState;
  env.readState = async (a, f, tag) => (tags.push(tag ?? "latest"), read(a, f, tag));
  const steps = await safeRotation(h, { coOwnerHost: async () => host(c, env) }, u, false);

  const move = steps.safe!.accountKeyMove(NEW);
  assert.deepEqual(move, { ledger: TEST_LEDGER, key: NEW, outgoing }, "the key being left, not the new one");
  const r = await steps.flip([A2], { prev: ref(1), next: ref(2) }, move);
  assert.ok(r.confirmed);
  assert.equal(r.block, c.sim.block, "the block it landed in: rule 14's floor for the server's read");
  assert.ok(r.block! > 0);
  assert.equal(c.sim.accountKey, NEW);
  assert.deepEqual(c.sim.owners, [A1]);
  assert.deepEqual(notices, [], "landed as planned: nothing to say");
  await assert.rejects(steps.moveOrganiserKey!({} as never), /nothing moves alone/);
  // The organiser step's read: the key the flip set, at its block; behind every RPC = "error", never a throw.
  assert.equal(await steps.safe!.accountKeyAt(r.block!), NEW);
  assert.equal(await steps.safe!.accountKeyAt(r.block! + 1_000_000), "error");
  // Gap 1: the flip's own errors are told apart here - one sent with no outcome may have landed.
  const lost = deployed([A1, A2], { ring: ref(1) });
  lost.dropOnSend = true;
  const lostEnv = lost.env({ outcomeMaxWaitMs: 8_000 });
  lostEnv.sleep = async () => {};
  const lostSteps = await safeRotation(h, { coOwnerHost: async () => host(lost, lostEnv) }, { ...u, parent: lost.account }, false);
  const warn = console.warn;
  console.warn = () => {};
  const unknown = await lostSteps.flip([A2], { prev: ref(1), next: ref(2) }, lostSteps.safe!.accountKeyMove(NEW)).catch((e: unknown) => e);
  console.warn = warn;
  assert.equal((unknown as Error).name, "SafeOpUnknownError");
  assert.equal(lostSteps.flipMayHaveLanded!(unknown), true);
  assert.equal(lostSteps.flipMayHaveLanded!(new Error("cancelled")), false);

  // 5b4b-1b: the wait is built here, beside the flip, and reads the account at Base's safe head through the same env.
  tags.length = 0;
  assert.equal(await steps.confirmFlip!({ prev: ref(1), next: ref(2), gen: 2, block: r.block! }), "held");
  assert.deepEqual(tags, ["safe"], "one read, at the safe head");
  // (this in-memory chain answers every tag alike: the old ring past the block, at both heads, is a reorg)
  c.sim.ring = ref(1);
  assert.equal(await steps.confirmFlip!({ prev: ref(1), next: ref(2), gen: 2, block: r.block! }), "reorged");

  // No ledger pinned: refused before any step exists.
  const bare = deployed([A1, A2], { ring: ref(1) });
  bare.pins = { ...PINS, ledger2: null };
  await assert.rejects(safeRotation(h, { coOwnerHost: async () => host(bare) }, u, false), { message: SAFE_REMOVAL_NEEDS_LEDGER_MESSAGE });
});

// ── 5b4b-1b: the flip counts only once Base's `safe` head holds it (audit 1290 I-7, Fable 5b4b-1 sign-off Q7) ──

type Head = { ring: string | null; block: number };
/** Base over time: `at(t)` gives each head at `t` ms (an Error = that read fails). Sleeping moves the clock. */
function holdIo(at: (t: number) => { safe: Head | Error; latest: Head | Error }, rings: Record<string, { gen: number; prev: string | null }> = {}) {
  let t = 0;
  const reads: string[] = [];
  const held: number[] = [];
  const io: SafeFlipHoldIo = {
    heldAt: (block) => void held.push(block),
    read: async (tag, floor) => {
      reads.push(`${tag}@${floor}`);
      const h = at(t)[tag];
      if (h instanceof Error) throw h;
      return h;
    },
    ring: async (r) => {
      reads.push(`ring ${Number.parseInt(r, 16)}`);
      if (!(r in rings)) throw new Error(`ring ${r} unreadable`);
      return rings[r]!;
    },
    now: () => t,
    sleep: async (ms) => {
      t += ms;
    },
  };
  return { io, reads, held, elapsed: () => t };
}
const PREV = ref(1);
const NEXT = ref(2);
const FLIP = { prev: PREV, next: NEXT, gen: 2, block: 1_000 };
/** A head: its ring and block (the owner list is not this question - Fable 5b4b-2 consult Q4). */
const head = (ring: string | null, block: number): Head => ({ ring, block });

test("5b4b-1b: held as soon as the safe head shows the new ring - one read, at the flip's block as its floor", async () => {
  const b = holdIo(() => ({ safe: head(NEXT, 1_000), latest: new Error("not asked") }));
  assert.equal(await safeFlipHeld(b.io, FLIP), "held");
  assert.deepEqual(b.reads, ["safe@1000"]);
  assert.equal(b.elapsed(), 0);
  // Case does not matter.
  const c = holdIo(() => ({ safe: head(NEXT.toUpperCase(), 1_001), latest: new Error("not asked") }));
  assert.equal(await safeFlipHeld(c.io, FLIP), "held");
});

test("5b4b-1b: below the flip's block the old ring decides nothing - wait (Base's safe head runs ~30-40 s behind)", async () => {
  const b = holdIo((t) => ({ safe: t < 36_000 ? head(PREV, 900 + t / 1_000) : head(NEXT, 1_010), latest: new Error("not asked") }));
  assert.equal(await safeFlipHeld(b.io, FLIP), "held");
  assert.equal(b.elapsed(), 36_000);
  assert.ok(b.reads.every((r) => r === "safe@1000"), "safe reads only while below the block");
  assert.equal(SAFE_FLIP_HOLD_POLL_MS, 4_000);
});

test("5b4b-1b: past the block with the old ring and the head without the flip: reorged out", async () => {
  const b = holdIo(() => ({ safe: head(PREV, 1_000), latest: head(PREV, 1_150) }));
  assert.equal(await safeFlipHeld(b.io, FLIP), "reorged");
  assert.deepEqual(b.reads, ["safe@1000", "latest@1000"]);
  // An account with no ring before the flip: none at the safe head past the block is the old state.
  const n = holdIo(() => ({ safe: head(null, 1_200), latest: head(null, 1_300) }));
  assert.equal(await safeFlipHeld(n.io, { ...FLIP, prev: null, gen: 1 }), "reorged");
});

test("5b4b-1b: re-included later (the head has the flip again): the block moves to the head's and the wait goes on", async () => {
  // The sequencer dropped the flip's block and put the op in a later one: never "didn't finish" for a removal that landed.
  const later = holdIo((t) => ({
    safe: t < 20_000 ? head(PREV, 1_005) : t < 40_000 ? head(PREV, 1_150) : head(NEXT, 1_210),
    latest: head(NEXT, 1_200),
  }));
  assert.equal(await safeFlipHeld(later.io, FLIP), "held");
  assert.ok(later.reads.includes("safe@1200"), `the new floor: ${later.reads.join(" ")}`);
  // ...and judged again from there: gone from the head too = reorged out.
  const gone = holdIo((t) => ({
    safe: t < 20_000 ? head(PREV, 1_005) : head(PREV, 1_250),
    latest: t < 20_000 ? head(NEXT, 1_200) : head(PREV, 1_300),
  }));
  assert.equal(await safeFlipHeld(gone.io, FLIP), "reorged");
  assert.ok(gone.elapsed() >= 20_000, "not at the first look");
});

test("5b4b-1b: another ring at the safe head past the block - held only when it was built on ours, followed back ring by ring", async () => {
  const RESEAL = ref(3); // a passkey given keys after our flip: our generation, built on ours
  const LATER = ref(4); // another removal after ours
  const LATER2 = ref(5);
  const RIVAL = ref(6); // another flip from the same old ring: only one of the two can land
  const ON_RIVAL = ref(7);
  const OLD_RESEAL = ref(8); // the old ring given to a passkey again: below our generation
  const rings = {
    [RESEAL]: { gen: 2, prev: NEXT },
    [LATER]: { gen: 3, prev: RESEAL },
    [LATER2]: { gen: 4, prev: LATER },
    [RIVAL]: { gen: 2, prev: PREV },
    [ON_RIVAL]: { gen: 3, prev: RIVAL },
    [OLD_RESEAL]: { gen: 1, prev: PREV },
  };
  for (const r of [RESEAL, LATER, LATER2]) {
    const b = holdIo(() => ({ safe: head(r, 1_100), latest: new Error("not asked") }), rings);
    assert.equal(await safeFlipHeld(b.io, FLIP), "held", `ring ${Number.parseInt(r, 16)}`);
  }
  // Never by generation alone: a rival at ours, or a later ring on the rival, does not hold our flip - the passkey may
  // still be on the account. Walked back to the old ring (never fetched) and stopped there.
  for (const r of [RIVAL, ON_RIVAL, OLD_RESEAL]) {
    const b = holdIo(() => ({ safe: head(r, 1_100), latest: head(r, 1_200) }), rings);
    assert.equal(await safeFlipHeld(b.io, FLIP), "reorged", `ring ${Number.parseInt(r, 16)}`);
    assert.ok(!b.reads.includes("ring 1"), "the old ring is a stop, not a fetch");
  }
  // Below our generation the walk stops at once: the old ring was a re-seal of an earlier one, and a deeper reorg left
  // that earlier one at the safe head - judged without reading further back (older history need not be readable).
  const EARLIER = ref(10);
  const deep = holdIo(() => ({ safe: head(EARLIER, 1_100), latest: head(EARLIER, 1_200) }), { [EARLIER]: { gen: 1, prev: ref(11) } });
  assert.equal(await safeFlipHeld(deep.io, FLIP), "reorged");
  assert.ok(!deep.reads.includes("ring 17"), "nothing older than our generation fetched");
  // A first ring (none before): a rival whose stored prev is "no ring" ends the walk too.
  const first = holdIo(() => ({ safe: head(RIVAL, 1_100), latest: head(RIVAL, 1_200) }), { [RIVAL]: { gen: 1, prev: null } });
  assert.equal(await safeFlipHeld(first.io, { ...FLIP, prev: null, gen: 1 }), "reorged");
  // A ring that cannot be fetched decides nothing: tried again, then the cap.
  const u = holdIo(() => ({ safe: head(LATER, 1_100), latest: head(LATER, 1_200) }));
  assert.equal(await safeFlipHeld(u.io, FLIP), "unconfirmed");
  // Nor does a history too long to follow (or one that loops): never a guess either way.
  const loop = holdIo(() => ({ safe: head(LATER, 1_100), latest: head(LATER, 1_200) }), { [LATER]: { gen: 3, prev: LATER } });
  assert.equal(await safeFlipHeld(loop.io, FLIP), "unconfirmed");
});

test("5b4b-2: 'held' is the ring's alone, and keeps the safe read's block as the device floor - on both paths, only then (R1)", async () => {
  // The owner list is not read here at all (Fable 5b4b-2 consult Q4): a passkey added back, or an owner still that
  // anchored our ring, gets the same answer, and the later steps read the list themselves - at or above this floor.
  const CLAIMS = ref(4);
  const rings = { [CLAIMS]: { gen: 3, prev: NEXT } };
  const ours = holdIo(() => ({ safe: head(NEXT, 1_100), latest: head(NEXT, 1_200) }), rings);
  assert.equal(await safeFlipHeld(ours.io, FLIP), "held");
  assert.deepEqual(ours.held, [1_100], "our ring at the safe head");
  assert.ok(!ours.reads.some((x) => x.startsWith("latest")), "the head is not asked");
  const built = holdIo(() => ({ safe: head(CLAIMS, 1_100), latest: head(CLAIMS, 1_200) }), rings);
  assert.equal(await safeFlipHeld(built.io, FLIP), "held");
  assert.deepEqual(built.held, [1_100], "a ring built on ours, past the block");
  // Our own ring settles it below the flip's block too (it is there) - the floor is the block it was read at.
  const early = holdIo(() => ({ safe: head(NEXT, 900), latest: new Error("not asked") }));
  assert.equal(await safeFlipHeld(early.io, FLIP), "held");
  assert.deepEqual(early.held, [900]);
  // Never on another verdict.
  const builtEarly = holdIo(() => ({ safe: head(CLAIMS, 900), latest: head(CLAIMS, 1_200) }), rings);
  assert.equal(await safeFlipHeld(builtEarly.io, FLIP), "unconfirmed", "below the block, a ring built on ours is no answer yet");
  assert.deepEqual(builtEarly.held, []);
  const other = holdIo(() => ({ safe: head(ref(7), 1_100), latest: head(ref(7), 1_200) }), { [ref(7)]: { gen: 1, prev: PREV } });
  assert.equal(await safeFlipHeld(other.io, FLIP), "reorged");
  assert.deepEqual(other.held, []);
  // A floor that cannot be kept never changes the verdict.
  const failing = holdIo(() => ({ safe: head(NEXT, 1_100), latest: head(NEXT, 1_200) }));
  failing.io.heldAt = () => {
    throw new Error("storage refused");
  };
  assert.equal(await safeFlipHeld(failing.io, FLIP), "held");
});

test("5b4b-2: the live hold raises the device floor, so every later read of the account is at or above the confirmed flip (R1)", async () => {
  const c = deployed([A1, A2]);
  const env = c.env();
  const h = host(c, env);
  const io = safeFlipHoldIo(h, async () => ({ gen: 0, prev: NO_RING }));
  await io.heldAt!(c.sim.block + 50);
  await assert.rejects(safeListedAt(h, 0), "a read below the raised floor is no answer");
  // Never throws, with no account or a store that refuses.
  await safeFlipHoldIo({ ...h, account: () => null }, async () => ({ gen: 0, prev: NO_RING })).heldAt!(5);
  const refusing = c.env();
  refusing.marks = { ...refusing.marks, raiseFloor: () => { throw new Error("storage refused"); } };
  await safeFlipHoldIo(host(c, refusing), async () => ({ gen: 0, prev: NO_RING })).heldAt!(5);
});

test("5b4b-1b: a head read below the flip's block (an RPC behind, the env's best answer) is unread - never 'reorged' from it", async () => {
  const b = holdIo((t) => ({ safe: head(PREV, 1_100), latest: t < 8_000 ? head(PREV, 990) : head(PREV, 1_300) }));
  assert.equal(await safeFlipHeld(b.io, FLIP), "reorged");
  assert.equal(b.elapsed(), 8_000, "judged at the first head read at or past the block");
  // Behind for the whole wait: the cap, never a verdict.
  const behind = holdIo(() => ({ safe: head(PREV, 1_100), latest: head(PREV, 990) }));
  assert.equal(await safeFlipHeld(behind.io, FLIP), "unconfirmed");
});

test("5b4b-1b: the head is judged the same way - a later ring built on ours there is our flip landed again, not a reorg", async () => {
  const LATER = ref(4);
  const rings = { [LATER]: { gen: 3, prev: NEXT } };
  // The flip's block dropped, the op landed again later and another removal went on top of it: wait for that block.
  const b = holdIo((t) => ({ safe: t < 20_000 ? head(PREV, 1_005) : head(LATER, 1_300), latest: head(LATER, 1_250) }), rings);
  assert.equal(await safeFlipHeld(b.io, FLIP), "held");
  assert.ok(b.reads.includes("safe@1250"), b.reads.join(" "));
  // A resume that lost its block takes the head's block once the head shows a ring built on ours.
  const lost = holdIo(() => ({ safe: head(PREV, 1_260), latest: head(LATER, 1_250) }), rings);
  assert.equal(await safeFlipHeld(lost.io, { ...FLIP, block: null }), "unconfirmed");
  assert.deepEqual(lost.reads.slice(0, 3), ["latest@0", "ring 4", "safe@1250"]);
});

test("5b4b-1b: no safe head at the block within the cap (about 5 minutes): unconfirmed - never held, never reorged", async () => {
  assert.equal(SAFE_FLIP_HOLD_WAIT_MS, 5 * 60_000);
  const b = holdIo(() => ({ safe: head(PREV, 999), latest: head(NEXT, 1_400) }));
  assert.equal(await safeFlipHeld(b.io, FLIP), "unconfirmed");
  assert.ok(b.elapsed() >= SAFE_FLIP_HOLD_WAIT_MS && b.elapsed() < SAFE_FLIP_HOLD_WAIT_MS + SAFE_FLIP_HOLD_POLL_MS, String(b.elapsed()));
  // Nothing answering at all: the same.
  const down = holdIo(() => ({ safe: new Error("rpc down"), latest: new Error("rpc down") }));
  assert.equal(await safeFlipHeld(down.io, FLIP), "unconfirmed");
  // A failed read is tried again, not taken as an answer.
  const flaky = holdIo((t) => ({ safe: t < 8_000 ? new Error("rpc down") : head(NEXT, 1_000), latest: new Error("not asked") }));
  assert.equal(await safeFlipHeld(flaky.io, FLIP), "held");
});

test("5b4b-1b: a resume that lost the flip's block takes the first head read that shows the flip; until one does, never reorged", async () => {
  const lost = { ...FLIP, block: null };
  // The head shows the flip at 1_200: judged from there.
  const b = holdIo(() => ({ safe: head(PREV, 1_250), latest: head(NEXT, 1_200) }));
  const v = safeFlipHeld(b.io, lost);
  // (at 1_250 with the old ring and the head still showing the flip: re-included - the wait goes on)
  assert.equal(await v, "unconfirmed");
  assert.equal(b.reads[0], "latest@0");
  assert.equal(b.reads[1], "safe@1200");
  const r = holdIo((t) => ({ safe: head(PREV, 1_250), latest: t === 0 ? head(NEXT, 1_200) : head(PREV, 1_300) }));
  assert.equal(await safeFlipHeld(r.io, lost), "reorged");
  // The head never shows it: only the new ring at the safe head can settle it, else the cap.
  const never = holdIo(() => ({ safe: head(PREV, 5_000), latest: head(PREV, 5_100) }));
  assert.equal(await safeFlipHeld(never.io, lost), "unconfirmed");
  assert.ok(never.reads.every((x) => x === "latest@0" || x === "safe@0"), never.reads.join(" "));
  const held = holdIo(() => ({ safe: head(NEXT, 5_000), latest: head(PREV, 5_100) }));
  assert.equal(await safeFlipHeld(held.io, lost), "held");
  // Block 0 is "not known" too (a pending record from before the block was kept).
  const zero = holdIo(() => ({ safe: head(NEXT, 5_000), latest: head(NEXT, 5_100) }));
  assert.equal(await safeFlipHeld(zero.io, { ...FLIP, block: 0 }), "held");
  assert.equal(zero.reads[0], "latest@0");
});

test("5b4b-1b: the live reads go straight to the env with the tag and floor - a device floor above the safe head refuses nothing", async () => {
  const c = deployed([A1], { ring: ref(2) });
  const env = c.env();
  env.marks.raiseFloor(c.account, c.sim.block + 50);
  const asked: unknown[] = [];
  const read = env.readState;
  env.readState = async (a, floor, tag) => {
    asked.push([a, floor, tag]);
    return read(a, floor, tag);
  };
  const fetched: string[] = [];
  const stored: Record<string, { gen: number; prev: string }> = { [ref(5)]: { gen: 7, prev: `0x${ref(4)}` }, [ref(4)]: { gen: 1, prev: NO_RING } };
  const io = safeFlipHoldIo(host(c, env), async (r) => (fetched.push(r), stored[r]!));
  assert.deepEqual(await io.read("safe", 1_000), { ring: ref(2), block: c.sim.block });
  assert.deepEqual(asked, [[c.account, 1_000, "safe"]]);
  // The stored ring's prev is an anchor value: as a reference, and "no ring" as none.
  assert.deepEqual(await io.ring(ref(5)), { gen: 7, prev: ref(4) });
  assert.deepEqual(await io.ring(ref(4)), { gen: 1, prev: null });
  assert.deepEqual(fetched, [ref(5), ref(4)]);
  assert.equal(typeof io.now(), "number");
  // The account as the env keys it (lowercase), whatever case the host gives.
  const mixed = safeFlipHoldIo({ ...host(c, env), account: () => `0x${c.account.slice(2).toUpperCase()}` }, async () => assert.fail("no ring"));
  asked.length = 0;
  await mixed.read("latest", 0);
  assert.deepEqual(asked, [[c.account, 0, "latest"]]);
  // The account read is the host's account; locked (no signer) still reads - nothing is signed here.
  const locked = safeFlipHoldIo({ ...host(c, env), signer: () => null }, async () => assert.fail("no ring"));
  assert.equal((await locked.read("latest", 0)).ring, ref(2));
  const gone = safeFlipHoldIo({ ...host(c, env), account: () => null }, async () => assert.fail("no ring"));
  await assert.rejects(gone.read("safe", 0), /locked/);
});

test("Fable 16 (source): the client never builds a key call itself - only the shared planner does, and only with a ring", () => {
  const root = new URL("../src/", import.meta.url).pathname;
  const files: string[] = [];
  const walk = (d: string) => {
    for (const n of readdirSync(d)) {
      const p = join(d, n);
      if (statSync(p).isDirectory()) walk(p);
      else if (/\.(ts|svelte)$/.test(n)) files.push(p);
    }
  };
  walk(root);
  const builders = files.filter((f) => /fn:\s*"setAccountKey"|ad7d8c21|setAccountKey\(/.test(readFileSync(f, "utf8")));
  assert.deepEqual(builders, [], "no client file encodes setAccountKey");
});

test("5b4b-2: the owners from a read at or above a block - no signer needed; every RPC behind = unread (Q4)", async () => {
  const c = deployed([A2, A1]);
  const noSigner: SafeCoOwnerHost = { ...host(c), signer: () => null };
  assert.deepEqual((await safeListedAt(noSigner, 0)).sort(), [A1, A2].map((a) => a.toLowerCase()).sort());
  await assert.rejects(safeListedAt(noSigner, 1_000_000), "a read behind the flip's block is no answer");
  const noAccount: SafeCoOwnerHost = { ...host(c), account: () => null };
  await assert.rejects(safeListedAt(noAccount, 0), { message: "locked" });
});

test("the account key from a read at or above a block - lower case, none = null; every RPC behind = unread (Fable delta check of a1d395e7)", async () => {
  const c = deployed([A1, A2], { ring: ref(1), accountKey: NEW.toUpperCase().replace("0X", "0x"), accountKeyEpoch: 1, usedAccountKeys: [NEW] });
  const noSigner: SafeCoOwnerHost = { ...host(c), signer: () => null };
  assert.equal(await safeAccountKeyAt(noSigner, 0), NEW);
  await assert.rejects(safeAccountKeyAt(noSigner, 1_000_000), "a read behind the flip's block is no answer");
  assert.equal(await safeAccountKeyAt(host(deployed([A1, A2], { ring: ref(1) })), 0), null, "none set");
  await assert.rejects(safeAccountKeyAt({ ...host(c), account: () => null }, 0), { message: "locked" });
  // Through the flip itself: the key it set, read at the flip's block.
  const d = deployed([A1, A2], { ring: ref(1) });
  const r = await safeFlip(host(d), [A2], { prev: ref(1), next: ref(2) }, { ledger: TEST_LEDGER, key: NEW, outgoing: OUT });
  assert.equal(await safeAccountKeyAt(host(d), r.block), NEW);
});

test("5b4b-2: each going passkey's record for its revoke - the active grant's nonce, else none (Q4)", () => {
  const PARENT = "0x" + "11".repeat(20);
  const grant = (grantee: string, nonce: string, parent = PARENT) => ({
    grant: { parent, grantee, credentialTag: "0x" + "cc".repeat(32), issuedAt: 1_700_000_000, nonce },
  });
  const N1 = "0x" + "a1".repeat(32);
  const N2 = "0x" + "a2".repeat(32);
  const records = [
    grant(A1.toLowerCase(), N1),
    { ...grant(A2.toLowerCase(), N2), revokedAt: 5 },
    grant(OUT, "0x" + "a3".repeat(32), "0x" + "22".repeat(20)),
    { grant: { nonsense: true } },
  ];
  assert.deepEqual(grantNoncesFrom(records, PARENT.toUpperCase().replace("0X", "0x"), [A1, A2, OUT, NEW]), {
    [A1.toLowerCase()]: N1,
    [A2.toLowerCase()]: null,
    [OUT]: null,
    [NEW]: null,
  });
});
