/**
 * Removing a passkey moves the account to new keys (#186): the orchestrator's order,
 * its refusals (account unchanged), and its resume.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Wallet, keccak256 } from "ethers";
import { bytesToHex } from "@noble/hashes/utils.js";
import { newAccountSecret } from "@woco/shared/keyring/account-secret";
import { buildKeyRing, NO_RING, type KeyRing } from "@woco/shared/keyring/ring";
import { memberOf } from "../src/lib/keyring/members.ts";
import {
  rotateOnRemoval,
  AFTER_STEPS,
  FLIP_UNCONFIRMED_MESSAGE,
  FlipUnconfirmedError,
  KEYS_NOT_THE_RINGS_MESSAGE,
  MAX_EARLIER_RINGS,
  attemptRings,
  removeRecordsOffList,
  relistedMessage,
  againAfterResume,
  RotationRefusedError,
  type PendingRotation,
  type RotationSteps,
} from "../src/lib/keyring/rotate.ts";

const PARENT = "0x" + "ab".repeat(20);
function passkey(n: number) {
  const prfSecret = "0x" + n.toString(16).padStart(2, "0").repeat(32);
  const privateKey = keccak256(prfSecret);
  return { prfSecret, privateKey, address: new Wallet(privateKey).address.toLowerCase() };
}
const A = passkey(1); // this device
const B = passkey(2); // stays
const R = passkey(3); // removed
const hex = (b: Uint8Array) => `0x${bytesToHex(b)}`;
const SEED = hex(newAccountSecret());
const RING0 = "a0".repeat(32);
const ORGANISER_KEY = "0x" + "0c".repeat(20);
const LEDGER = "0x" + "1e".repeat(20);
const EVENT_ID = "0x" + "e1".repeat(32);

async function ring0(): Promise<KeyRing> {
  return buildKeyRing({
    parent: PARENT,
    gen: 0,
    prev: NO_RING,
    secret: Uint8Array.from(Buffer.from(SEED.slice(2), "hex")),
    prior: [],
    members: [await memberOf(PARENT, A), await memberOf(PARENT, B), await memberOf(PARENT, R)],
  });
}

function harness(over: Partial<RotationSteps> = {}) {
  const calls: string[] = [];
  let pending: PendingRotation | null = null;
  let anchor: string | null = RING0;
  const steps: RotationSteps = {
    parent: PARENT,
    self: A.address,
    seed: SEED,
    chain: { ringRef: RING0, gen: 0, secrets: [] },
    readAnchor: async () => anchor,
    readCoOwners: async () => [A.address, B.address, R.address],
    fetchRing: async () => ring0(),
    selfMember: () => memberOf(PARENT, A),
    newSecret: () => "0x" + "5e".repeat(32),
    keysOf: async (secret) => ({
      secret,
      feedSigner: { privKey: "0x01", address: "0x" + "f1".repeat(20) },
      orderKeyRef: "0b".repeat(32),
      orderPublicKey: new Uint8Array(),
      organiserKey: ORGANISER_KEY,
    }),
    loadPending: async () => pending,
    savePending: async (p) => {
      pending = p;
      calls.push(`save:${p.phase}${p.nextRing ? "+ring" : ""}${p.flipBlock ? `@${p.flipBlock}` : ""}`);
    },
    clearPending: async () => {
      pending = null;
      calls.push("clear");
    },
    copyEvents: async (_k, progress) => {
      progress(1, 1);
      calls.push("events");
    },
    copySiteConfigs: async () => void calls.push("sites"),
    copyProfile: async () => void calls.push("profile"),
    storeRing: async (args) => {
      calls.push(`store:gen${args.gen}:${args.members.map((m) => m.statement.coOwner).sort().join(",")}`);
      return "b1".repeat(32);
    },
    organiserKeyMove: async (keys) => {
      calls.push(`move:${keys.organiserKey}`);
      return { ledger: LEDGER, ids: [EVENT_ID], key: keys.organiserKey };
    },
    flip: async (going, ring, move) => {
      calls.push(`flip:${going.join(",")}:${ring.prev}->${ring.next}:${move ? `${move.ids.join(",")}@${move.key}` : "no-move"}`);
      anchor = ring.next;
      return { confirmed: true };
    },
    adopt: async (chain) => void calls.push(`adopt:gen${chain.gen}:${chain.secrets.at(-1)}`),
    after: Object.fromEntries(AFTER_STEPS.map((st) => [st, async (_k: unknown, ctx: { going: string[] }) => void calls.push(st === "records" ? `after:records:${ctx.going.join(",")}` : `after:${st}`)])) as RotationSteps["after"],
    progress: () => {},
    ...over,
  };
  return { steps, calls, get pending() { return pending; }, setAnchor: (a: string | null) => { anchor = a; }, setPending: (p: PendingRotation | null) => { pending = p; } };
}

test("removal: copy under the new signer, store the ring for the rest, ONE flip, adopt, then the after steps", async () => {
  const h = harness();
  const res = await rotateOnRemoval(h.steps, [R.address]);
  const sorted = [A.address, B.address].sort().join(",");
  assert.deepEqual(h.calls, [
    "save:copying",
    "events",
    "sites",
    "profile",
    `store:gen1:${sorted}`,
    "save:copying+ring",
    // The events' key is read right before the flip and rides in it: one op.
    `move:${ORGANISER_KEY}`,
    `flip:${R.address}:${RING0}->${"b1".repeat(32)}:${EVENT_ID}@${ORGANISER_KEY}`,
    "save:flipped+ring",
    `adopt:gen1:0x${"5e".repeat(32)}`,
    ...AFTER_STEPS.map((st) => (st === "records" ? `after:records:${R.address}` : `after:${st}`)),
    "clear",
  ]);
  assert.deepEqual(res, { unfinished: [], keyless: [], relisted: [], again: [] });
  // The organiser catch-up runs right after the device record goes, before the slow redeploys.
  assert.deepEqual(AFTER_STEPS.slice(0, 3), ["server", "records", "organiser"]);
});

test("organiser key: no events to move = a flip without a move; an unreadable chain stops before the flip", async () => {
  const none = harness({ organiserKeyMove: async () => null });
  await rotateOnRemoval(none.steps, [R.address]);
  assert.ok(none.calls.some((c) => c.startsWith("flip:") && c.endsWith(":no-move")), JSON.stringify(none.calls));

  const unread = harness({
    organiserKeyMove: async () => {
      throw new Error("Couldn't read your events onchain - nothing was changed. Try again.");
    },
  });
  await assert.rejects(rotateOnRemoval(unread.steps, [R.address]), /events onchain/);
  assert.ok(!unread.calls.some((c) => c.startsWith("flip")), "flipped without the events' key");
  // Resumable: the same removal, its secret and stored ring kept for the retry.
  assert.equal(unread.pending?.phase, "copying");
  assert.ok(unread.pending?.nextRing);
});

test("refusals leave the account unchanged: nothing copied, stored or flipped", async () => {
  const cases: [Partial<RotationSteps>, string[], RegExp][] = [
    [{}, [A.address], /another of your passkeys/],
    [{ readCoOwners: async () => "error" }, [R.address], /Couldn't read your passkeys/],
    [{ readCoOwners: async () => [A.address, R.address].slice(0, 1) }, [A.address], /another of your passkeys/],
    [{ chain: { ringRef: "cc".repeat(32), gen: 0, secrets: [] } }, [R.address], /changed on another device/],
    [{ readAnchor: async () => "error" }, [R.address], /Couldn't read your account's keys/],
  ];
  for (const [over, going, msg] of cases) {
    const h = harness(over);
    await assert.rejects(rotateOnRemoval(h.steps, going), (e: unknown) => e instanceof RotationRefusedError && msg.test(e.message));
    assert.ok(!h.calls.some((c) => c.startsWith("flip") || c.startsWith("store") || c === "events"), JSON.stringify(h.calls));
  }
  const only = harness({ readCoOwners: async () => [A.address, R.address] });
  await rotateOnRemoval(only.steps, [R.address]); // fine: A remains
  const lone = harness({ readCoOwners: async () => [R.address, A.address].filter((a) => a === R.address) });
  await assert.rejects(rotateOnRemoval(lone.steps, [R.address]), /only passkey/);
});

test("a removal interrupted after the flip resumes with only what comes after - same secret, no new copies", async () => {
  const h = harness();
  h.setPending({ v: 1, parent: PARENT, going: [R.address], gen: 1, secret: "0x" + "77".repeat(32), prevRing: RING0, nextRing: "b2".repeat(32), phase: "copying" });
  h.setAnchor("b2".repeat(32));
  await rotateOnRemoval(h.steps, [], { resume: true });
  assert.ok(!h.calls.includes("events") && !h.calls.some((c) => c.startsWith("flip")));
  assert.ok(h.calls.includes(`adopt:gen1:0x${"77".repeat(32)}`));
});

// Rule 5 (Fable 5b4b-2 consult): an anchor already past our flip - built on it by a passkey given keys or a device
// that added itself - means the flip landed. Before this it read as "changed on another device", and the next
// "Finish removing" started a SECOND rotation one generation up for the same passkeys.
const FLIP_NEXT = "b2".repeat(32);
const BUILT_ON = "b5".repeat(32);
const OTHER_FLIP = "b6".repeat(32);
const S_FLIP = "0x" + "77".repeat(32);
const lineage = (ref: string) =>
  ref === BUILT_ON
    ? ({ gen: 1, prev: `0x${FLIP_NEXT}` } as unknown as KeyRing)
    : ref === OTHER_FLIP
      ? ({ gen: 1, prev: `0x${RING0}` } as unknown as KeyRing)
      : null;
const landedPending = (): PendingRotation => ({ v: 1, parent: PARENT, going: [R.address], gen: 1, secret: S_FLIP, prevRing: RING0, nextRing: FLIP_NEXT, phase: "copying" });

test("resume: the anchor built on our flip's ring - landed: no new secret, the flip's generation, the steps after it once (rule 5)", async () => {
  for (const finish of [{ args: [] as string[], opts: { resume: true } }, { args: [R.address], opts: {} }]) {
    let made = 0;
    const ctxs: { prevRing: string | null; gen: number; ring: string }[] = [];
    const h = harness({
      fetchRing: async (ref) => lineage(ref) ?? ring0(),
      newSecret: () => (made++, "0x" + "5e".repeat(32)),
      flip: async () => {
        throw new Error("no second flip");
      },
      after: Object.fromEntries(
        AFTER_STEPS.map((st) => [st, async (_k: unknown, ctx: { prevRing: string | null; gen: number; ring: string }) => void ctxs.push(ctx)]),
      ) as RotationSteps["after"],
    });
    h.setPending(landedPending());
    h.setAnchor(BUILT_ON);
    const res = await rotateOnRemoval(h.steps, finish.args, finish.opts);
    assert.equal(made, 0, "no new secret");
    assert.deepEqual(h.calls, ["save:flipped+ring", `adopt:gen1:${S_FLIP}`, "clear"]);
    assert.equal(ctxs.length, AFTER_STEPS.length, "each step after the flip once");
    // The steps that ask "is the account still on our ring" get what to walk back to.
    assert.deepEqual(ctxs[0], { going: [R.address], ring: FLIP_NEXT, flipBlock: 0, prevRing: RING0, gen: 1 });
    assert.deepEqual(res, { unfinished: [], keyless: [], relisted: [], again: [] });
  }
});

test("resume: a device that already took the ring built on ours is not stepped back to the flip's own ring", async () => {
  const h = harness({ fetchRing: async (ref) => lineage(ref) ?? ring0(), chain: { ringRef: BUILT_ON, gen: 1, secrets: [S_FLIP] } });
  h.setPending(landedPending());
  h.setAnchor(BUILT_ON);
  await rotateOnRemoval(h.steps, [R.address]);
  assert.ok(!h.calls.some((c) => c.startsWith("adopt:")), JSON.stringify(h.calls));
  assert.deepEqual(h.calls.at(-1), "clear");
});

test("resume: another flip from the same old ring is NOT ours - still refused, the pending removal and its secret kept", async () => {
  const h = harness({ fetchRing: async (ref) => lineage(ref) ?? ring0() });
  h.setPending(landedPending());
  h.setAnchor(OTHER_FLIP);
  await assert.rejects(rotateOnRemoval(h.steps, [], { resume: true }), /changed on another device/);
  assert.deepEqual(h.calls, []);
  assert.equal(h.pending?.secret, S_FLIP);
  assert.equal(h.pending?.phase, "copying");
});

test("resume: the ring history unreadable - refused, nothing changed, the pending removal kept for the next try", async () => {
  const h = harness({
    fetchRing: async () => {
      throw new Error("gateway 503");
    },
  });
  h.setPending(landedPending());
  h.setAnchor(BUILT_ON);
  await assert.rejects(rotateOnRemoval(h.steps, [], { resume: true }), (e: unknown) => e instanceof RotationRefusedError && /try again in a moment/.test((e as Error).message));
  assert.deepEqual(h.calls, []);
  assert.deepEqual(h.pending, landedPending());
});

// F4 (Fable 2a sign-off): a retry stores a new ring for the same removal; the first attempt's op may still land.
const FIRST_TRY = "b7".repeat(32);

test("retry: the earlier attempt's ring is kept beside the new one, and a late landing of it is our flip - not a second rotation (F4)", async () => {
  // A first attempt stored FIRST_TRY and its op never confirmed; the retry stores b1...
  const h = harness({
    flip: async () => {
      return { confirmed: false };
    },
  });
  h.setPending({ v: 1, parent: PARENT, going: [R.address], gen: 1, secret: S_FLIP, prevRing: RING0, nextRing: FIRST_TRY, flipBlock: 9, phase: "copying" });
  await assert.rejects(rotateOnRemoval(h.steps, [], { resume: true }), /didn't land/);
  assert.equal(h.pending?.nextRing, "b1".repeat(32));
  assert.deepEqual(h.pending?.earlierRings, [FIRST_TRY]);
  assert.equal(h.pending?.flipBlock, undefined);
  assert.equal(h.pending?.secret, S_FLIP, "the same secret: both rings carry it");

  // ... then the FIRST attempt's op lands after all.
  const done: string[] = [];
  const next = harness({
    fetchRing: async (ref) => (ref === BUILT_ON ? ({ gen: 1, prev: `0x${FIRST_TRY}` } as unknown as KeyRing) : ring0()),
    newSecret: () => assert.fail("no new secret"),
    flip: async () => assert.fail("no second flip"),
    after: Object.fromEntries(AFTER_STEPS.map((st) => [st, async (_k: unknown, ctx: { ring: string }) => void done.push(ctx.ring)])) as RotationSteps["after"],
  });
  for (const anchor of [FIRST_TRY, BUILT_ON]) {
    done.length = 0;
    next.calls.length = 0;
    next.setPending(h.pending);
    next.setAnchor(anchor);
    await rotateOnRemoval(next.steps, [], { resume: true });
    assert.deepEqual(next.calls, ["save:flipped+ring", `adopt:gen1:${S_FLIP}`, "clear"], anchor);
    assert.ok(done.length === AFTER_STEPS.length && done.every((r) => r === FIRST_TRY), "the steps after it name the ring that landed");
  }
});

test("retry: the attempt rings - latest first, the switch to an earlier one keeps the rest, at most the cap kept", () => {
  assert.deepEqual(attemptRings({ nextRing: "c3", earlierRings: ["c1", "c2"] }), ["c3", "c2", "c1"]);
  assert.deepEqual(attemptRings({}), []);
  const src = readFileSync(fileURLToPath(new URL("../src/lib/keyring/rotate.ts", import.meta.url)), "utf8");
  assert.match(src, /\[\.\.\.\(unflipped\.earlierRings \?\? \[\]\), unflipped\.nextRing\]\.slice\(-MAX_EARLIER_RINGS\)/);
  assert.match(src, /const others = attemptRings\(pending\)\.filter\(\(r\) => r !== landed\)\.reverse\(\);/);
  assert.equal(MAX_EARLIER_RINGS, 8);
});

test("records: a passkey on the account again keeps its record; an unread list removes none (Fable 2a sign-off R1)", async () => {
  const removed: string[] = [];
  const C = passkey(4);
  await removeRecordsOffList([R.address, C.address], async () => [A.address, C.address.toUpperCase().replace("0X", "0x")], async (k) => void removed.push(k));
  assert.deepEqual(removed, [R.address], "C was added back: its record stays");

  const none: string[] = [];
  await assert.rejects(removeRecordsOffList([R.address], async () => "error", async (k) => void none.push(k)), /could not be read/);
  assert.deepEqual(none, []);
});

test("records: wired - the live step asks the list itself, after the server saw the removal; so does the retry of kept removals", () => {
  const live = readFileSync(fileURLToPath(new URL("../src/lib/keyring/rotate-live.ts", import.meta.url)), "utf8");
  const rec = live.slice(live.indexOf("records: async"), live.indexOf("},", live.indexOf("records: async")));
  const removing = rec.indexOf("await removeRecordsOffList(going, listed, (key) =>");
  assert.ok(removing > 0 && rec.indexOf("await safeServerSaw(flipBlock, going);") < removing);
  assert.doesNotMatch(rec, /for \(const key of going\) await h\.removeRecord/);
  const store = readFileSync(fileURLToPath(new URL("../src/lib/auth/auth-store.svelte.ts", import.meta.url)), "utf8");
  const retry = store.slice(store.indexOf("async function _retryPendingRemovals("), store.indexOf("\n}\n", store.indexOf("async function _retryPendingRemovals(")));
  assert.match(retry, /const listed = await \(await _keys\(\)\)\.listedPasskeys\(_keysHost\(\)\);\s*if \(listed === "error"\) return;/);
  // A key on the list again: its entry goes with no revoke (a later removal makes its own).
  const skip = retry.indexOf("if (listed.includes(p.revoke.grantee.toLowerCase())) {\n      finished.add(p.revokeSig);\n      continue;\n    }");
  assert.ok(skip > 0 && skip < retry.indexOf("await revokeDeviceGrant("), "a key on the list again is skipped before any revoke");
});

// F3 (Fable link sign-off): the rotation seals this device's secrets for the passkeys that stay, so they are checked
// against the ring being replaced first - its keys, its generation 0, its earlier secrets.
const bytesOf = (h: string) => Uint8Array.from(Buffer.from(h.replace(/^0x/, ""), "hex"));
async function ringAt(gen: number, secret: string, prior: (string | null)[]): Promise<KeyRing> {
  return buildKeyRing({
    parent: PARENT,
    gen,
    prev: `0x${RING0}`,
    secret: bytesOf(secret),
    prior: prior.map((p) => (p ? bytesOf(p) : null)),
    members: [await memberOf(PARENT, A), await memberOf(PARENT, B), await memberOf(PARENT, R)],
  });
}

test("F3: a held seed or current secret the ring does not name - refused before anything is written", async () => {
  const other = hex(newAccountSecret());
  const seedWrong = harness({ seed: other });
  await assert.rejects(rotateOnRemoval(seedWrong.steps, [R.address]), { message: KEYS_NOT_THE_RINGS_MESSAGE });
  assert.deepEqual(seedWrong.calls, [], "no pending saved, nothing copied");

  const S1 = hex(newAccountSecret());
  const R1 = "c1".repeat(32);
  const g1 = await ringAt(1, S1, [SEED]);
  const wrongCurrent = harness({ fetchRing: async () => g1, chain: { ringRef: R1, gen: 1, secrets: [other] } });
  wrongCurrent.setAnchor(R1);
  await assert.rejects(rotateOnRemoval(wrongCurrent.steps, [R.address]), { message: KEYS_NOT_THE_RINGS_MESSAGE });
  assert.deepEqual(wrongCurrent.calls, []);

  // The right ones: the rotation runs, one generation up, from that ring.
  const right = harness({ fetchRing: async () => g1, chain: { ringRef: R1, gen: 1, secrets: [S1] } });
  right.setAnchor(R1);
  await rotateOnRemoval(right.steps, [R.address]);
  assert.ok(right.calls.some((c) => c.startsWith("store:gen2:")), JSON.stringify(right.calls));
});

test("F3: an earlier secret held that is not the ring's - refused; a hole held is fine (the ring has it)", async () => {
  const [S1, S2] = [hex(newAccountSecret()), hex(newAccountSecret())];
  const R2 = "c2".repeat(32);
  const g2 = await ringAt(2, S2, [SEED, S1]);
  const wrongEarlier = harness({ fetchRing: async () => g2, chain: { ringRef: R2, gen: 2, secrets: [hex(newAccountSecret()), S2] } });
  wrongEarlier.setAnchor(R2);
  await assert.rejects(rotateOnRemoval(wrongEarlier.steps, [R.address]), { message: KEYS_NOT_THE_RINGS_MESSAGE });
  assert.deepEqual(wrongEarlier.calls, []);

  const hole = harness({ fetchRing: async () => g2, chain: { ringRef: R2, gen: 2, secrets: ["", S2] } });
  hole.setAnchor(R2);
  await rotateOnRemoval(hole.steps, [R.address]);
  assert.ok(hole.calls.some((c) => c.startsWith("store:gen3:")));

  // A held chain that calls itself another generation than the ring at that ref: refused too.
  const mislabelled = harness({ fetchRing: async () => g2, chain: { ringRef: R2, gen: 1, secrets: [S2] } });
  mislabelled.setAnchor(R2);
  await assert.rejects(rotateOnRemoval(mislabelled.steps, [R.address]), { message: KEYS_NOT_THE_RINGS_MESSAGE });
});

test("a removal interrupted before the flip reuses its secret", async () => {
  const h = harness({ newSecret: () => { throw new Error("must reuse the pending secret"); } });
  h.setPending({ v: 1, parent: PARENT, going: [R.address], gen: 1, secret: "0x" + "88".repeat(32), prevRing: RING0, phase: "copying" });
  await rotateOnRemoval(h.steps, [R.address]);
  assert.ok(h.calls.includes(`adopt:gen1:0x${"88".repeat(32)}`));
});

test("5b4b rule 14: the flip's block reaches every after step and is kept for the next open", async () => {
  const seen: Record<string, number> = {};
  const h = harness({
    flip: async () => ({ confirmed: true, block: 4_321 }),
    after: Object.fromEntries(
      AFTER_STEPS.map((st) => [
        st,
        async (_k: unknown, ctx: { flipBlock: number }) => {
          seen[st] = ctx.flipBlock;
          if (st === "records") throw new Error("the server has not seen the removal yet");
        },
      ]),
    ) as RotationSteps["after"],
  });
  const res = await rotateOnRemoval(h.steps, [R.address]);
  assert.deepEqual(new Set(Object.values(seen)), new Set([4_321]));
  assert.deepEqual(res.unfinished, ["records"]);
  assert.equal(h.pending?.flipBlock, 4_321, "kept with what is left");

  // The next open: no flip, the same block.
  const again: number[] = [];
  const r = harness({
    flip: async () => {
      throw new Error("no second flip");
    },
    after: Object.fromEntries(AFTER_STEPS.map((st) => [st, async (_k: unknown, ctx: { flipBlock: number }) => void again.push(ctx.flipBlock)])) as RotationSteps["after"],
  });
  r.setPending(h.pending);
  r.setAnchor(h.pending!.nextRing!);
  await rotateOnRemoval(r.steps, [], { resume: true });
  assert.deepEqual(again, [4_321]);
});

test("5b4b: a flip with no block (the Kernel, or a pending record from before) runs its after steps at block 0", async () => {
  const seen: number[] = [];
  const h = harness({
    after: Object.fromEntries(AFTER_STEPS.map((st) => [st, async (_k: unknown, ctx: { flipBlock: number }) => void seen.push(ctx.flipBlock)])) as RotationSteps["after"],
  });
  await rotateOnRemoval(h.steps, [R.address]);
  assert.deepEqual(new Set(seen), new Set([0]));
});

test("5b4b: a Safe account-key move rides in the flip as given - the sequencer never looks inside it", async () => {
  const move = { ledger: LEDGER, key: ORGANISER_KEY, outgoing: "0x" + "dd".repeat(20) };
  let got: unknown = null;
  const h = harness({
    organiserKeyMove: async () => move,
    flip: async (_g, _r, m) => {
      got = m;
      return { confirmed: true, block: 9 };
    },
  });
  await rotateOnRemoval(h.steps, [R.address]);
  assert.equal(got, move);
});

test("an after step that fails is kept for the next open; the removal itself is done", async () => {
  const h = harness({
    after: Object.fromEntries(AFTER_STEPS.map((st) => [st, async () => { if (st === "pages") throw new Error("down"); }])) as RotationSteps["after"],
  });
  const res = await rotateOnRemoval(h.steps, [R.address]);
  assert.deepEqual(res.unfinished, ["pages"]);
  assert.deepEqual(h.pending?.after, ["pages"]);
  assert.equal(h.pending?.phase, "flipped");
});

test("a remaining passkey with no ring entry is reported keyless, never sealed to blindly", async () => {
  const C = passkey(4);
  const h = harness({ readCoOwners: async () => [A.address, B.address, R.address, C.address] });
  const res = await rotateOnRemoval(h.steps, [R.address]);
  assert.deepEqual(res.keyless, [C.address]);
});

test("a request to remove someone else never inherits an old pending list", async () => {
  const h = harness();
  // An earlier attempt to remove B stopped before its flip.
  h.setPending({ v: 1, parent: PARENT, going: [B.address], gen: 1, secret: "0x" + "99".repeat(32), prevRing: RING0, phase: "copying" });
  await rotateOnRemoval(h.steps, [R.address]);
  const flip = h.calls.find((c) => c.startsWith("flip:"))!;
  assert.match(flip, new RegExp(`^flip:${R.address}:`), "the passkey asked about goes, not the pending one");
  assert.ok(!h.calls.includes(`adopt:gen1:0x${"99".repeat(32)}`), "and with a fresh secret");
});

test("a flipped removal the account has moved past is dropped, never adopted - no rollback", async () => {
  const h = harness();
  h.setPending({ v: 1, parent: PARENT, going: [R.address], gen: 1, secret: "0x" + "66".repeat(32), prevRing: RING0, nextRing: "b3".repeat(32), phase: "flipped", after: ["sites"] });
  // Another device rotated again: the anchor names a generation-2 ring.
  const g2 = { ...(await ring0()), gen: 2 } as KeyRing;
  const h2 = harness({ fetchRing: async () => g2, chain: { ringRef: "c2".repeat(32), gen: 2, secrets: ["0x" + "01".repeat(32), "0x" + "02".repeat(32)] } });
  h2.setPending(h.pending);
  h2.setAnchor("c2".repeat(32));
  const res = await rotateOnRemoval(h2.steps, [], { resume: true });
  assert.deepEqual(res, { unfinished: [], keyless: [], relisted: [], again: [] });
  assert.ok(!h2.calls.some((c) => c.startsWith("adopt") || c.startsWith("after")), JSON.stringify(h2.calls));
  assert.equal(h2.pending, null);
});

test("while a flipped removal is finishing, a different removal waits", async () => {
  const h = harness({ chain: { ringRef: "b4".repeat(32), gen: 1, secrets: ["0x" + "44".repeat(32)] } });
  h.setPending({ v: 1, parent: PARENT, going: [R.address], gen: 1, secret: "0x" + "44".repeat(32), prevRing: RING0, nextRing: "b4".repeat(32), phase: "flipped", after: ["pages"] });
  h.setAnchor("b4".repeat(32));
  await assert.rejects(rotateOnRemoval(h.steps, [B.address]), /still finishing/);
  const res = await rotateOnRemoval(h.steps, [], { resume: true });
  assert.deepEqual(res.unfinished, []);
  assert.ok(!h.calls.some((c) => c.startsWith("adopt")), "already held: not adopted again");
  assert.ok(h.calls.includes("after:pages"));
});

test("the device record goes right after the server is told, ahead of the redeploys", () => {
  assert.deepEqual(AFTER_STEPS.slice(0, 2), ["server", "records"]);
});

test("a flip that does not land is not a flip: nothing after it runs, and the removal can resume", async () => {
  const h = harness({ flip: async () => ({ confirmed: false }) });
  await assert.rejects(rotateOnRemoval(h.steps, [R.address]), /didn't land/);
  assert.equal(h.pending?.phase, "copying");
  assert.ok(!h.calls.some((c) => c.startsWith("adopt") || c.startsWith("after")));
});

test("a flipped removal whose anchor reads no ring is retried later, never dropped", async () => {
  const h = harness();
  h.setPending({ v: 1, parent: PARENT, going: [R.address], gen: 1, secret: "0x" + "5e".repeat(32), prevRing: RING0, nextRing: "b1".repeat(32), phase: "flipped", after: [...AFTER_STEPS] });
  h.setAnchor(null);
  await assert.rejects(rotateOnRemoval(h.steps, [], { resume: true }), RotationRefusedError);
  assert.equal(h.pending?.phase, "flipped", "kept for the next open");
  assert.ok(!h.calls.includes("clear"));
});

// ── 5b4b-1b: under Safe the flip counts only once Base's safe head holds it (audit 1290 I-7, Fable 5b4b-1 Q7) ──

type Hold = NonNullable<RotationSteps["confirmFlip"]>;
const NEXT_RING = "b1".repeat(32);
const S1 = "0x" + "5e".repeat(32);

/** A Safe-like harness: the flip lands at `block`; the wait answers `verdicts` in turn and records what it saw. */
function safeHarness(verdicts: Awaited<ReturnType<Hold>>[], block = 4_321, over: Partial<RotationSteps> = {}) {
  const asked: Parameters<Hold>[0][] = [];
  const seenPending: (PendingRotation | null)[] = [];
  const h = harness({
    flip: async (going, ring) => {
      h.calls.push(`flip:${going.join(",")}:${ring.prev}->${ring.next}`);
      h.setAnchor(ring.next);
      return { confirmed: true, block };
    },
    confirmFlip: async (f) => {
      asked.push(f);
      seenPending.push(h.pending);
      h.calls.push(`hold:${f.block ?? "none"}`);
      return verdicts.shift() ?? "held";
    },
    ...over,
  });
  return { h, asked, seenPending };
}

test("5b4b-1b: the flip is saved 'copying' with its block, THEN waited for; only once held is it 'flipped' and adopted", async () => {
  const { h, asked, seenPending } = safeHarness(["held"]);
  await rotateOnRemoval(h.steps, [R.address]);
  const at = (c: string) => {
    const i = h.calls.indexOf(c);
    assert.ok(i >= 0, `${c} happened: ${JSON.stringify(h.calls)}`);
    return i;
  };
  const flip = h.calls.findIndex((c) => c.startsWith("flip:"));
  assert.ok(flip >= 0);
  assert.deepEqual(h.calls.slice(flip + 1, flip + 5), ["save:copying+ring@4321", "hold:4321", "save:flipped+ring@4321", `adopt:gen1:${S1}`]);
  assert.ok(at("hold:4321") < at(`adopt:gen1:${S1}`) && at("hold:4321") < at("after:server"), "nothing adopted or told before the safe head");
  assert.deepEqual(asked, [{ prev: RING0, next: NEXT_RING, gen: 1, block: 4_321 }]);
  // A reload inside the wait finds this on disk: still copying, the new ring named, the block kept.
  assert.equal(seenPending[0]?.phase, "copying");
  assert.equal(seenPending[0]?.flipBlock, 4_321);
  assert.equal(seenPending[0]?.nextRing, NEXT_RING);
});

test("5b4b-1b: reorged out - nothing adopted or done, the block dropped, the same secret and ring kept for 'Finish removing'", async () => {
  const { h } = safeHarness(["reorged"]);
  await assert.rejects(rotateOnRemoval(h.steps, [R.address]), (e: Error) => !(e instanceof RotationRefusedError) && !(e instanceof FlipUnconfirmedError) && /didn't land/.test(e.message));
  assert.ok(!h.calls.some((c) => c.startsWith("adopt") || c.startsWith("after")), JSON.stringify(h.calls));
  assert.equal(h.pending?.phase, "copying");
  assert.equal(h.pending?.flipBlock, undefined, "dropped: a later flip is judged from its own block");
  assert.equal(h.pending?.secret, S1);
  assert.equal(h.pending?.nextRing, NEXT_RING, "kept: if the op comes back in a later block, the next open finds it landed");

  // "Finish removing": the chain is back on the old ring - the same secret, a new flip, its own block.
  h.setAnchor(RING0);
  const again = safeHarness(["held"], 5_555, { newSecret: () => assert.fail("must reuse the pending secret") });
  again.h.setPending(h.pending);
  await rotateOnRemoval(again.h.steps, [], { resume: true });
  assert.deepEqual(again.asked.map((a) => a.block), [5_555]);
  assert.ok(again.h.calls.includes(`adopt:gen1:${S1}`));
});

test("5b4b-1b: unconfirmed (no safe head in time) - its own words, the block KEPT, nothing adopted; the next open waits again", async () => {
  const { h } = safeHarness(["unconfirmed"]);
  await assert.rejects(rotateOnRemoval(h.steps, [R.address]), (e: Error) => e instanceof FlipUnconfirmedError && e.message === FLIP_UNCONFIRMED_MESSAGE);
  assert.equal(FLIP_UNCONFIRMED_MESSAGE, "The passkey you removed is off your account and WoCo is still confirming it. It finishes by itself the next time you open WoCo.");
  assert.ok(!h.calls.some((c) => c.startsWith("adopt") || c.startsWith("after")));
  assert.equal(h.pending?.phase, "copying");
  assert.equal(h.pending?.flipBlock, 4_321);

  // The next open: the anchor names the new ring, so the landed-flip branch resumes - into the same wait.
  const next = safeHarness(["held"], 0, { flip: async () => assert.fail("no second flip") });
  next.h.setPending(h.pending);
  next.h.setAnchor(NEXT_RING);
  await rotateOnRemoval(next.h.steps, [], { resume: true });
  assert.deepEqual(next.asked, [{ prev: RING0, next: NEXT_RING, gen: 1, block: 4_321 }]);
  const at = (c: string) => {
    const i = next.h.calls.indexOf(c);
    assert.ok(i >= 0, `${c} happened: ${JSON.stringify(next.h.calls)}`);
    return i;
  };
  assert.ok(at("hold:4321") < at("save:flipped+ring@4321") && at("save:flipped+ring@4321") < at(`adopt:gen1:${S1}`), JSON.stringify(next.h.calls));
});

test("5b4b-2: held with a removed passkey on the account again - the removal finishes, and says so at the end (Fable 5b4b-2 consult Q4)", async () => {
  const C = passkey(4);
  const asked: number[] = [];
  const { h } = safeHarness(["held"], 4_321, {
    readCoOwners: async () => [A.address, B.address, R.address, C.address],
    listedAfterFlip: async (minBlock) => (asked.push(minBlock), [A.address, B.address, R.address.toUpperCase().replace("0X", "0x")]),
  });
  const res = await rotateOnRemoval(h.steps, [R.address, C.address]);
  assert.ok(h.calls.includes(`adopt:gen1:${S1}`), JSON.stringify(h.calls));
  for (const step of AFTER_STEPS) assert.ok(h.calls.some((c) => c.startsWith(`after:${step}`)), `${step} ran`);
  assert.deepEqual(asked, [4_321], "read at or above the flip's block");
  assert.deepEqual(res.relisted.map((a) => a.toLowerCase()), [R.address.toLowerCase()], "R added back; C off");
  assert.equal(h.pending, null, "nothing left to do");
  // This press sent the flip itself: R came back during it. Said, never removed again (Fable 3b consult Q4).
  assert.deepEqual(res.again, []);
  assert.deepEqual(asked, [4_321], "no start read on a press that flipped");
});

// ── One press for a re-listed passkey (5b4b-2 PR 3b; Fable 3b consult Q4) ──

const FLIPPED_AT = 900;
/** A press on R that finds an earlier removal of R flipped here, with `left` steps still to do. */
function resumedPress(reads: (string[] | "error")[], left: PendingRotation["after"] = ["pages"], over: Partial<RotationSteps> = {}) {
  const asked: number[] = [];
  const h = harness({
    listedAfterFlip: async (minBlock) => {
      asked.push(minBlock);
      return reads.shift() ?? "error";
    },
    ...over,
  });
  h.setPending({ v: 1, parent: PARENT, going: [R.address], gen: 1, secret: S_FLIP, prevRing: RING0, nextRing: FLIP_NEXT, phase: "flipped", after: left, flipBlock: FLIPPED_AT });
  h.setAnchor(FLIP_NEXT);
  return { h, asked };
}
const on = [A.address, B.address, R.address];
const off = [A.address, B.address];

test("Q4: a press that resumed R's earlier removal, every step now done, R listed at its start and its end: again = [R]", async () => {
  const { h, asked } = resumedPress([on, on]);
  const res = await rotateOnRemoval(h.steps, [R.address]);
  assert.deepEqual(res.again, [R.address.toLowerCase()]);
  assert.deepEqual(res.relisted, [R.address]);
  assert.equal(h.pending, null, "the earlier removal cleared: the next run is a fresh rotation");
  assert.deepEqual(asked, [FLIPPED_AT, FLIPPED_AT], "both reads floored at the earlier flip's block");
  assert.ok(!h.calls.some((c) => c.startsWith("flip")), "this press sent no flip");
});

test("Q4: R only in the end read (added back during the press) - said, not removed; listed at the start and off at the end - neither", async () => {
  const during = resumedPress([off, on]);
  const r1 = await rotateOnRemoval(during.h.steps, [R.address]);
  assert.deepEqual(r1.again, []);
  assert.deepEqual(r1.relisted, [R.address]);
  const gone = resumedPress([on, off]);
  const r2 = await rotateOnRemoval(gone.h.steps, [R.address]);
  assert.deepEqual(r2.again, []);
  assert.deepEqual(r2.relisted, []);
});

test("Q4: the start read is taken before the first step after the flip, the end read after the last", async () => {
  // Taken after the steps, the start read equals the end read: a passkey added back during the press would be
  // removed by the second run instead of said.
  const seen: string[] = [];
  const reads = [on, on];
  const h = harness({
    listedAfterFlip: async () => (seen.push("listed"), reads.shift() ?? "error"),
    after: Object.fromEntries(AFTER_STEPS.map((st) => [st, async () => void seen.push(`after:${st}`)])) as RotationSteps["after"],
  });
  h.setPending({ v: 1, parent: PARENT, going: [R.address], gen: 1, secret: S_FLIP, prevRing: RING0, nextRing: FLIP_NEXT, phase: "flipped", after: ["pages"], flipBlock: FLIPPED_AT });
  h.setAnchor(FLIP_NEXT);
  await rotateOnRemoval(h.steps, [R.address]);
  assert.deepEqual(seen, ["listed", "after:pages", "listed"]);
});

test("Q4: a step still failing - no second run (it would only resume again), and R is still said", async () => {
  const { h } = resumedPress([on, on], ["pages"], {
    after: Object.fromEntries(AFTER_STEPS.map((st) => [st, async () => { if (st === "pages") throw new Error("down"); }])) as RotationSteps["after"],
  });
  const res = await rotateOnRemoval(h.steps, [R.address]);
  assert.deepEqual(res.unfinished, ["pages"]);
  assert.deepEqual(res.again, []);
  assert.deepEqual(res.relisted, [R.address]);
});

test("Q4: never on the automatic resume at open; an unread start read = none", async () => {
  const auto = resumedPress([on, on]);
  const r1 = await rotateOnRemoval(auto.h.steps, [], { resume: true });
  assert.deepEqual(r1.again, []);
  assert.deepEqual(auto.asked, [FLIPPED_AT], "the end read only");
  const unread = resumedPress(["error", on]);
  assert.deepEqual((await rotateOnRemoval(unread.h.steps, [R.address])).again, []);
});

test("Q4: the Kernel - no start read, no again, and the co-owner list read no more than before", async () => {
  let reads = 0;
  const h = harness({ readCoOwners: async () => (reads++, on) });
  h.setPending({ v: 1, parent: PARENT, going: [R.address], gen: 1, secret: S_FLIP, prevRing: RING0, nextRing: FLIP_NEXT, phase: "flipped", after: ["pages"], flipBlock: FLIPPED_AT });
  h.setAnchor(FLIP_NEXT);
  assert.equal(h.steps.listedAfterFlip, undefined);
  const res = await rotateOnRemoval(h.steps, [R.address]);
  assert.deepEqual(res.again, []);
  assert.equal(reads, 0);
});

test("Q4: againAfterResume - only a resumed press, every step done, each key in both reads", () => {
  const go = [R.address.toUpperCase().replace("0X", "0x"), B.address];
  const base = { resumed: true, start: on, end: on, unfinished: 0, going: go };
  assert.deepEqual(againAfterResume(base), [R.address.toLowerCase(), B.address.toLowerCase()]);
  assert.deepEqual(againAfterResume({ ...base, start: [R.address] }), [R.address.toLowerCase()]);
  assert.deepEqual(againAfterResume({ ...base, resumed: false }), []);
  assert.deepEqual(againAfterResume({ ...base, unfinished: 1 }), []);
  for (const bad of [null, "error" as const]) {
    assert.deepEqual(againAfterResume({ ...base, start: bad }), []);
    assert.deepEqual(againAfterResume({ ...base, end: bad }), []);
  }
});

test("5b4b-2: the end's read - unread says nothing; the Kernel has none", async () => {
  for (const listed of [async () => "error" as const, async () => Promise.reject(new Error("rpc down"))]) {
    const { h } = safeHarness(["held"], 4_321, { listedAfterFlip: listed });
    assert.deepEqual((await rotateOnRemoval(h.steps, [R.address])).relisted, []);
  }
  const k = harness();
  assert.equal(k.steps.listedAfterFlip, undefined);
  assert.deepEqual((await rotateOnRemoval(k.steps, [R.address])).relisted, []);
});

test("5b4b-2: the done screen's words for a removed passkey on the account again", () => {
  assert.equal(relistedMessage(0), "");
  assert.equal(
    relistedMessage(1),
    "A passkey you removed is on your account again - it was added back, or removing it didn't finish. If you didn't add it back, remove it.",
  );
  assert.equal(
    relistedMessage(2),
    "Passkeys you removed are on your account again - they were added back, or removing them didn't finish. If you didn't add them back, remove them.",
  );
  const status = readFileSync(fileURLToPath(new URL("../src/lib/components/passkeys/KeyRingStatus.svelte", import.meta.url)), "utf8");
  assert.match(
    status,
    /\{#if auth\.removalDone\.relisted\.length > 0\}\s*<p class="body">\{relistedMessage\(auth\.removalDone\.relisted\.length, auth\.removalDone\.unfinished\.length > 0\)\}<\/p>/,
  );
  // A step still left (Fable 3b consult Q4 change 4): every press here only resumes, so never "remove it".
  assert.equal(
    relistedMessage(1, true),
    "A passkey you removed is on your account again - it was added back, or removing it didn't finish. WoCo is still finishing the earlier removal on this device: remove the passkey again once that's done, or remove it now from another of your passkeys.",
  );
  assert.equal(
    relistedMessage(2, true),
    "Passkeys you removed are on your account again - they were added back, or removing them didn't finish. WoCo is still finishing the earlier removal on this device: remove them again once that's done, or remove them now from another of your passkeys.",
  );
  assert.equal(relistedMessage(0, true), "");
  // Not a quiet "done": the box is a warning, read out at once.
  assert.match(status, /\{@const relisted = auth\.removalDone\.relisted\.length > 0\}\s*<div class="box" class:warn=\{relisted\} role=\{relisted \? "alert" : "status"\}>/);
});

test("5b4b-2: each going passkey's record read when the removal is planned, kept with it and handed to the later steps (Q4)", async () => {
  const nonces = { [R.address.toLowerCase()]: "0x" + "aa".repeat(32) };
  const ctxs: { grantNonces?: Record<string, string | null> }[] = [];
  const { h } = safeHarness(["held"], 4_321, {
    grantNoncesOf: async (going) => (assert.deepEqual(going, [R.address.toLowerCase()]), nonces),
    after: Object.fromEntries(AFTER_STEPS.map((st) => [st, async (_k: unknown, ctx: { grantNonces?: Record<string, string | null> }) => void ctxs.push(ctx)])) as RotationSteps["after"],
  });
  const saved: (PendingRotation | null)[] = [];
  const save = h.steps.savePending;
  h.steps.savePending = async (p) => (saved.push(p), save(p));
  await rotateOnRemoval(h.steps, [R.address]);
  assert.deepEqual(saved[0]?.grantNonces, nonces, "with the first save, before anything is copied");
  assert.ok(ctxs.length === AFTER_STEPS.length && ctxs.every((c) => c.grantNonces === nonces));

  // Unread: refused before anything begins.
  const refused = safeHarness(["held"], 4_321, { grantNoncesOf: async () => "error" });
  await assert.rejects(rotateOnRemoval(refused.h.steps, [R.address]), (e: Error) => e instanceof RotationRefusedError && /Couldn't read your passkeys - nothing was changed/.test(e.message));
  assert.deepEqual(refused.h.calls, []);
  assert.equal(refused.h.pending, null);

  // The Kernel reads none and keeps none.
  const k = harness();
  assert.equal(k.steps.grantNoncesOf, undefined);
  const kSaved: (PendingRotation | null)[] = [];
  const kSave = k.steps.savePending;
  k.steps.savePending = async (p) => (kSaved.push(p), kSave(p));
  await rotateOnRemoval(k.steps, [R.address]);
  assert.ok(kSaved.every((p) => p && !("grantNonces" in p)));
});

test("5b4b-1b: a landed flip found at the next open is waited for too - the stored block or none; reorged there keeps it 'copying'", async () => {
  const lost: PendingRotation = { v: 1, parent: PARENT, going: [R.address], gen: 1, secret: S1, prevRing: RING0, nextRing: NEXT_RING, phase: "copying" };
  const progress: string[] = [];
  const { h, asked } = safeHarness(["held"], 0, { progress: (p) => void progress.push(p.step) });
  h.setPending(lost);
  h.setAnchor(NEXT_RING);
  await rotateOnRemoval(h.steps, [], { resume: true });
  assert.deepEqual(asked, [{ prev: RING0, next: NEXT_RING, gen: 1, block: null }], "the tab closed before the receipt: no block");
  assert.equal(progress[0], "onchain", "the sheet shows the wait on a resume too");

  const r = safeHarness(["reorged"], 0);
  r.h.setPending({ ...lost, flipBlock: 77 });
  r.h.setAnchor(NEXT_RING);
  await assert.rejects(rotateOnRemoval(r.h.steps, [], { resume: true }), /didn't land/);
  assert.equal(r.h.pending?.phase, "copying");
  assert.equal(r.h.pending?.flipBlock, undefined);
  assert.ok(!r.h.calls.some((c) => c.startsWith("adopt") || c.startsWith("after")));
});

test("5b4b-1b: a new flip after an unconfirmed one is judged from its OWN block - the earlier one is dropped with the new ring", async () => {
  const { h, asked } = safeHarness(["held"], 999, { newSecret: () => assert.fail("must reuse the pending secret") });
  // An earlier flip at 111 never reached the head we read now: the account is on the old ring.
  h.setPending({ v: 1, parent: PARENT, going: [R.address], gen: 1, secret: S1, prevRing: RING0, nextRing: "b9".repeat(32), phase: "copying", flipBlock: 111 });
  await rotateOnRemoval(h.steps, [], { resume: true });
  assert.ok(h.calls.includes("save:copying+ring"), `the new ring saved without the old block: ${JSON.stringify(h.calls)}`);
  assert.deepEqual(asked.map((a) => a.block), [999]);
});

test("5b4b-1b: the Kernel has no wait - flip, then flipped and adopted as before", async () => {
  const h = harness({
    flip: async () => {
      h.calls.push("flip:");
      return { confirmed: true, block: 12 };
    },
  });
  assert.equal(h.steps.confirmFlip, undefined);
  await rotateOnRemoval(h.steps, [R.address]);
  const flip = h.calls.findIndex((c) => c.startsWith("flip:"));
  assert.deepEqual(h.calls.slice(flip + 1, flip + 3), ["save:flipped+ring@12", `adopt:gen1:${S1}`]);
});

test("after the flip, every step reports itself before it runs, and its own counts as it goes (owner test 12-07)", async () => {
  const seen: string[] = [];
  const h = harness({
    progress: (p) => void seen.push(p.step === "after" ? `after:${p.part}:${p.done}/${p.total}` : p.step === "events" ? `events:${p.done}/${p.total}` : p.step),
    after: Object.fromEntries(
      AFTER_STEPS.map((st) => [
        st,
        async (_k: unknown, _ctx: unknown, progress: (done: number, total: number) => void) => {
          if (st === "sites") {
            progress(0, 2);
            progress(1, 2);
            progress(2, 2);
          }
        },
      ]),
    ) as RotationSteps["after"],
  });
  await rotateOnRemoval(h.steps, [R.address]);
  const after = seen.filter((s) => s.startsWith("after:"));
  assert.deepEqual(after, [
    "after:server:0/0",
    "after:records:0/0",
    "after:organiser:0/0",
    "after:sites:0/0",
    "after:sites:0/2",
    "after:sites:1/2",
    "after:sites:2/2",
    "after:pages:0/0",
    "after:list:0/0",
    "after:receipts:0/0",
    "after:social:0/0",
  ]);
  // The flip's own lines first, in order; nothing after it reported as before it.
  assert.deepEqual(seen.slice(0, seen.indexOf("after:server:0/0")), ["keys", "events:0/0", "events:1/1", "sites", "profile", "onchain"]);
});
