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
import { buildKeyRing, NO_RING, openKeyRing, type KeyRing } from "@woco/shared/keyring/ring";
import { passkeyBoxKeypairFromSeed } from "@woco/shared/keyring/account-secret";
import { newRecoveryCode, recoveryCodeDoorKeys } from "@woco/shared/crypto/recovery-code";
import { memberOf } from "../src/lib/keyring/members.ts";
import {
  rotateOnRemoval,
  finishOwedRemoval,
  NOTHING_OWED_MESSAGE,
  OWED_RUNNER_MESSAGE,
  AFTER_STEPS,
  FINISH_STEPS,
  FLIP_UNCONFIRMED_MESSAGE,
  FlipUnconfirmedError,
  STILL_CONFIRMING_MESSAGE,
  KEYS_NOT_THE_RINGS_MESSAGE,
  MAX_EARLIER_RINGS,
  attemptRings,
  removeRecordsOffList,
  relistedMessage,
  againAfterResume,
  RotationRefusedError,
  RemovalStoppedError,
  COPY_POOL,
  SITE_POOL,
  runPool,
  type AfterContext,
  type CopyFound,
  type AfterStep,
  type FinishProgress,
  type NamedEvent,
  type NewKeys,
  type PendingRotation,
  type RotationSteps,
} from "../src/lib/keyring/rotate.ts";
import { inOrder } from "./order.ts";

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

/** An after step as these tests write them: websites and pages included (moved one item each by default). */
type AfterFn = (k: NewKeys, ctx: AfterContext) => Promise<void>;
type HarnessOver = Omit<Partial<RotationSteps>, "after"> & { after?: Partial<Record<AfterStep, AfterFn>> };

/** The default copy: an event (named, so its page moves), a website, the profile - one unit each. */
const SITE_ID = "s2-site";
const PAGE: NamedEvent = { eventId: "ev-named", label: "party" };

function harness(over: HarnessOver = {}) {
  const calls: string[] = [];
  let pending: PendingRotation | null = null;
  let anchor: string | null = RING0;
  const copied: { fresh: boolean }[] = [];
  const defaultAfter = Object.fromEntries(
    AFTER_STEPS.map((st) => [st, async (_k: unknown, ctx: { going: string[] }) => void calls.push(st === "records" ? `after:records:${ctx.going.join(",")}` : `after:${st}`)]),
  ) as Record<AfterStep, AfterFn>;
  const after = { ...defaultAfter, ...(over.after ?? {}) } as Record<AfterStep, AfterFn>;
  const { after: _a, ...rest } = over;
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
    copyUnits: async (_k, { fresh }) => {
      copied.push({ fresh });
      return [
        { label: "event", run: async () => { calls.push("events"); return { event: true as const, page: PAGE }; } },
        { label: "website", run: async () => { calls.push("sites"); return { site: SITE_ID }; } },
        { label: "profile", run: async () => void calls.push("profile") },
      ];
    },
    holdWrites: () => {
      calls.push("hold");
      return () => void calls.push("release");
    },
    bindWrites: () => () => {},
    alive: () => true,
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
    after,
    finishPlan: async () => {
      calls.push("plan");
      return { sites: [SITE_ID], pages: [PAGE] };
    },
    moveSite: (k, ctx) => after.sites(k, ctx),
    movePage: (k, ctx) => after.pages(k, ctx),
    progress: () => {},
    finishProgress: () => {},
    ...rest,
  };
  return {
    steps,
    calls,
    copied,
    get pending() { return pending; },
    setAnchor: (a: string | null) => { anchor = a; },
    setPending: (p: PendingRotation | null) => { pending = p; },
  };
}

/** The removal to its end: the lock-out's result, then the background finish's. */
async function rotateToEnd(s: RotationSteps, going: readonly string[], opts: { resume?: boolean } = {}) {
  const res = await rotateOnRemoval(s, going, opts);
  const fin = res.finishing ? await res.finishing : null;
  return {
    ...res,
    unfinished: fin ? fin.unfinished : res.unfinished,
    relisted: fin ? fin.relisted : res.relisted,
    again: fin ? fin.again : res.again,
    lockout: res,
    fin,
  };
}

/** The calls with the pending removal's later saves left out: the first "flipped" save only (the rest are the finish's). */
const withoutFinishSaves = (calls: string[]) => calls.filter((c, i) => c !== "save:flipped+ring" || calls.indexOf(c) === i);

/** The four fields every removal reports, as before the background finish. */
const outcome = (r: { unfinished: string[]; keyless: string[]; relisted: string[]; again: string[] }) => ({
  unfinished: r.unfinished,
  keyless: r.keyless,
  relisted: r.relisted,
  again: r.again,
});

test("removal: copy under the new signer, store the ring for the rest, ONE flip, adopt, lock out, then the finish", async () => {
  const h = harness();
  const res = await rotateOnRemoval(h.steps, [R.address]);
  // Returned at the lock-out: removed, the finish running on.
  assert.equal(res.removed, true);
  assert.equal(res.events, 1);
  assert.ok(res.finishing);
  assert.deepEqual(await res.finishing, { unfinished: [], relisted: [], again: [], stopped: false });
  const sorted = [A.address, B.address].sort().join(",");
  const calls = withoutFinishSaves(h.calls);
  const locked = calls.indexOf("after:organiser") + 1;
  assert.deepEqual(calls.slice(0, locked), [
    "save:copying",
    // Writes under the keys being left are held from the first copy until the new keys are held here.
    "hold",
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
    "release",
    // The lock-out, one at a time, in this order.
    "after:server",
    `after:records:${R.address}`,
    "after:organiser",
  ]);
  // Then the finish's three lanes at once - the list before receipts - and the pending removal cleared.
  assert.deepEqual(calls.slice(locked, -1).sort(), ["after:list", "after:pages", "after:receipts", "after:sites", "after:social"]);
  inOrder(calls, "after:list", "after:receipts");
  assert.equal(calls.at(-1), "clear");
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
  await assert.rejects(rotateOnRemoval(lone.steps, [R.address]), /only way into the account/);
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
        AFTER_STEPS.map((st) => [st, async (_k: unknown, ctx: { prevRing: string | null; gen: number; ring: string }) => void ctxs.push(ctx as never)]),
      ),
    });
    h.setPending(landedPending());
    h.setAnchor(BUILT_ON);
    const res = await rotateToEnd(h.steps, finish.args, finish.opts);
    assert.equal(made, 0, "no new secret");
    // A pending removal from before plans were kept: the websites and pages are found once, after the lock-out.
    assert.deepEqual(withoutFinishSaves(h.calls), ["save:flipped+ring", `adopt:gen1:${S_FLIP}`, "plan", "clear"]);
    assert.equal(ctxs.length, AFTER_STEPS.length, "each step after the flip once");
    // The steps that ask "is the account still on our ring" get what to walk back to.
    assert.deepEqual(ctxs[0], { going: [R.address], ring: FLIP_NEXT, flipBlock: 0, prevRing: RING0, gen: 1 });
    assert.deepEqual(outcome(res), { unfinished: [], keyless: [], relisted: [], again: [] });
  }
});

test("resume: a device that already took the ring built on ours is not stepped back to the flip's own ring", async () => {
  const h = harness({ fetchRing: async (ref) => lineage(ref) ?? ring0(), chain: { ringRef: BUILT_ON, gen: 1, secrets: [S_FLIP] } });
  h.setPending(landedPending());
  h.setAnchor(BUILT_ON);
  await rotateToEnd(h.steps, [R.address]);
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
    after: Object.fromEntries(AFTER_STEPS.map((st) => [st, async (_k: unknown, ctx: { ring: string }) => void done.push(ctx.ring)])),
  });
  for (const anchor of [FIRST_TRY, BUILT_ON]) {
    done.length = 0;
    next.calls.length = 0;
    next.setPending(h.pending);
    next.setAnchor(anchor);
    await rotateToEnd(next.steps, [], { resume: true });
    // The plan the retry's copy kept rides with the ring that landed: no listing again.
    assert.deepEqual(withoutFinishSaves(next.calls), ["save:flipped+ring", `adopt:gen1:${S_FLIP}`, "clear"], anchor);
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
  // Returned: the ones kept (on the account again) decide "removed" (Fable 12-07 sign-off, finding 6).
  const removing = rec.indexOf("return removeRecordsOffList(going, listed, (key) =>");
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
    ),
  });
  const res = await rotateToEnd(h.steps, [R.address]);
  assert.equal(res.lockout.removed, false, "a record not removed is not removed");
  assert.deepEqual(new Set(Object.values(seen)), new Set([4_321]));
  // A lock-out step left: the finish waits for it (Fable 12-07 sign-off, finding 5).
  assert.deepEqual(res.unfinished, ["records", ...FINISH_STEPS]);
  assert.deepEqual(Object.keys(seen), ["server", "records", "organiser"]);
  assert.equal(h.pending?.flipBlock, 4_321, "kept with what is left");

  // The next open: no flip, the same block.
  const again: number[] = [];
  const r = harness({
    flip: async () => {
      throw new Error("no second flip");
    },
    after: Object.fromEntries(AFTER_STEPS.map((st) => [st, async (_k: unknown, ctx: { flipBlock: number }) => void again.push(ctx.flipBlock)])),
  });
  r.setPending(h.pending);
  r.setAnchor(h.pending!.nextRing!);
  await rotateToEnd(r.steps, [], { resume: true });
  assert.deepEqual(again, Array(1 + FINISH_STEPS.length).fill(4_321), "records, then the whole finish");
});

test("5b4b: a flip with no block (the Kernel, or a pending record from before) runs its after steps at block 0", async () => {
  const seen: number[] = [];
  const h = harness({
    after: Object.fromEntries(AFTER_STEPS.map((st) => [st, async (_k: unknown, ctx: { flipBlock: number }) => void seen.push(ctx.flipBlock)])),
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
    after: Object.fromEntries(AFTER_STEPS.map((st) => [st, async () => { if (st === "pages") throw new Error("down"); }])),
  });
  const res = await rotateToEnd(h.steps, [R.address]);
  assert.equal(res.lockout.removed, true, "a page not moved does not undo the lock-out");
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
  assert.deepEqual(outcome(res), { unfinished: [], keyless: [], relisted: [], again: [] });
  assert.equal(res.finishing, null);
  assert.ok(!h2.calls.some((c) => c.startsWith("adopt") || c.startsWith("after")), JSON.stringify(h2.calls));
  assert.equal(h2.pending, null);
});

test("while a flipped removal is finishing, a different removal waits", async () => {
  const h = harness({ chain: { ringRef: "b4".repeat(32), gen: 1, secrets: ["0x" + "44".repeat(32)] } });
  h.setPending({ v: 1, parent: PARENT, going: [R.address], gen: 1, secret: "0x" + "44".repeat(32), prevRing: RING0, nextRing: "b4".repeat(32), phase: "flipped", after: ["pages"] });
  h.setAnchor("b4".repeat(32));
  await assert.rejects(rotateOnRemoval(h.steps, [B.address]), /still finishing/);
  const res = await rotateToEnd(h.steps, [], { resume: true });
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
function safeHarness(verdicts: Awaited<ReturnType<Hold>>[], block = 4_321, over: HarnessOver = {}) {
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

// ── Gap 1 (Fable 12-08 consult): under Safe the hold outlives a run while its flip may have landed, not adopted here ──

/**
 * A carrier like `carried-hold.ts`: `incoming` is what an earlier run carried (stamped `INCOMING_AT`); `kept` what
 * this one carries on, `keptAt` the stamp it passed (undefined = now).
 */
const INCOMING_AT = 1_000;
function carrier(incoming: (() => void) | null = null) {
  const kept: (() => void)[] = [];
  const keptAt: (number | undefined)[] = [];
  let takes = 0;
  return {
    kept,
    keptAt,
    get takes() { return takes; },
    steps: {
      take: () => {
        takes++;
        const r = incoming;
        incoming = null;
        return r ? { release: r, at: INCOMING_AT } : null;
      },
      keep: (r: () => void, at?: number) => void (kept.push(r), keptAt.push(at)),
    },
  };
}

/** The calls that are the write hold's own: taken, released. */
const holdCalls = (calls: string[]) => calls.filter((c) => c === "hold" || c === "release");

test("gap 1: a flip refused before its send (a cancelled confirm) carries nothing - the hold ends with the run", async () => {
  const c = carrier();
  const { h } = safeHarness([], 4_321, {
    flip: async () => { throw new Error("cancelled"); },
    flipMayHaveLanded: () => false,
    carriedHold: c.steps,
  });
  await assert.rejects(rotateOnRemoval(h.steps, [R.address]), /cancelled/);
  assert.deepEqual(holdCalls(h.calls), ["hold", "release"]);
  assert.equal(c.kept.length, 0);
});

test("gap 1: a flip whose outcome was never learned carries the hold on, unreleased - and so does one not yet at the safe head", async () => {
  const unknown = carrier();
  const a = safeHarness([], 4_321, {
    flip: async () => { throw new Error("no answer"); },
    flipMayHaveLanded: (e) => (e as Error).message === "no answer",
    carriedHold: unknown.steps,
  });
  await assert.rejects(rotateOnRemoval(a.h.steps, [R.address]), /no answer/);
  assert.deepEqual(holdCalls(a.h.calls), ["hold"], "taken, never released");
  assert.equal(unknown.kept.length, 1);
  unknown.kept[0]();
  assert.deepEqual(holdCalls(a.h.calls), ["hold", "release"], "the carried release is this run's hold");

  const slow = carrier();
  const b = safeHarness(["unconfirmed"], 4_321, { carriedHold: slow.steps });
  await assert.rejects(rotateOnRemoval(b.h.steps, [R.address]), FlipUnconfirmedError);
  assert.deepEqual(holdCalls(b.h.calls), ["hold"]);
  assert.equal(slow.kept.length, 1);
});

test("gap 1: reorged out - carried on, never released here: its op can be included again while still valid (F3)", async () => {
  const c = carrier();
  const { h } = safeHarness(["reorged"], 4_321, { carriedHold: c.steps });
  await assert.rejects(rotateOnRemoval(h.steps, [R.address]), /didn't land/);
  assert.deepEqual(holdCalls(h.calls), ["hold"], "taken, never released");
  assert.equal(c.kept.length, 1, "the quiet resume's fresh 'no' settles it");
  // The resume into the wait, reorged there: carried on too.
  const again = carrier();
  const r = safeHarness(["unconfirmed"]);
  await assert.rejects(rotateOnRemoval(r.h.steps, [R.address]), FlipUnconfirmedError);
  const d = safeHarness(["reorged"], 0, { carriedHold: again.steps });
  d.h.setPending(r.h.pending);
  d.h.setAnchor(NEXT_RING);
  await assert.rejects(rotateOnRemoval(d.h.steps, [], { resume: true }), /didn't land/);
  assert.deepEqual(holdCalls(d.h.calls), ["hold"]);
  assert.equal(again.kept.length, 1);
});

test("gap 1 F1: with a hold carried in, no new removal starts - another passkey, or none pending here - and the hold stays carried", async () => {
  const C = passkey(4);
  const a = safeHarness([], 4_321, { flip: async () => { throw new Error("no answer"); }, flipMayHaveLanded: () => true, carriedHold: carrier().steps });
  await assert.rejects(rotateOnRemoval(a.h.steps, [R.address]), /no answer/);
  const before = a.h.pending;
  assert.ok(before?.nextRing, "the first attempt's ring is known");

  // A press for another passkey would make a new pending and forget the first attempt's rings.
  let released = 0;
  const other = carrier(() => void released++);
  const b = safeHarness([], 0, { carriedHold: other.steps, readCoOwners: async () => [A.address, B.address, R.address, C.address] });
  b.h.setPending(before);
  await assert.rejects(rotateOnRemoval(b.h.steps, [C.address]), (e: Error) => e instanceof RotationRefusedError && e.message === STILL_CONFIRMING_MESSAGE);
  assert.equal(b.h.pending, before, "the pending removal is untouched");
  assert.equal(released, 0);
  assert.equal(other.kept.length, 1, "carried on");
  assert.deepEqual(other.keptAt, [INCOMING_AT], "with its old stamp: a refused press sent nothing, so the clock runs on");
  assert.ok(!b.h.calls.some((x) => x === "hold" || x.startsWith("copy") || x.startsWith("flip")), JSON.stringify(b.h.calls));

  // No removal here at all (moved past, or cleared), and a press: refused the same way.
  const none = carrier(() => void released++);
  const c = safeHarness([], 0, { carriedHold: none.steps });
  await assert.rejects(rotateOnRemoval(c.h.steps, [R.address]), (e: Error) => e.message === STILL_CONFIRMING_MESSAGE);
  assert.equal(c.h.pending, null, "no new pending made");
  assert.equal(none.kept.length, 1);
  assert.deepEqual(none.keptAt, [INCOMING_AT]);
  assert.equal(released, 0);

  // Nothing carried: the same press starts as ever.
  const d = safeHarness([], 0, { carriedHold: carrier().steps, readCoOwners: async () => [A.address, B.address, R.address, C.address] });
  d.h.setPending(before);
  await rotateOnRemoval(d.h.steps, [C.address]);
  assert.ok(d.h.calls.some((x) => x.startsWith(`flip:${C.address.toLowerCase()}:`)), JSON.stringify(d.h.calls));
});

test("gap 1: the next run takes the carried hold - the resume's wait is held by it, and taking the new keys releases it", async () => {
  const first = carrier();
  const a = safeHarness(["unconfirmed"], 4_321, { carriedHold: first.steps });
  await assert.rejects(rotateOnRemoval(a.h.steps, [R.address]), FlipUnconfirmedError);
  let released = 0;
  const next = carrier(() => void released++);
  let heldAtWait: number | null = null;
  const b = safeHarness([], 0, {
    flip: async () => assert.fail("no second flip"),
    carriedHold: next.steps,
    confirmFlip: async () => ((heldAtWait = released), "held"),
  });
  b.h.setPending(a.h.pending);
  b.h.setAnchor(NEXT_RING);
  await rotateOnRemoval(b.h.steps, [], { resume: true });
  assert.equal(heldAtWait, 0, "still held through the wait");
  assert.ok(!b.h.calls.includes("hold"), "the carried hold, not a second one");
  assert.equal(released, 1, "released once the new keys are taken");
  assert.equal(next.kept.length, 0);
  assert.ok(b.h.calls.includes(`adopt:gen1:${S1}`));
});

test("gap 1: a resume into the wait with nothing carried takes the hold BEFORE waiting; none when this device already took the keys", async () => {
  const a = safeHarness(["unconfirmed"]);
  await assert.rejects(rotateOnRemoval(a.h.steps, [R.address]), FlipUnconfirmedError);
  const b = safeHarness(["held"], 0, { carriedHold: carrier().steps });
  b.h.setPending(a.h.pending);
  b.h.setAnchor(NEXT_RING);
  await rotateOnRemoval(b.h.steps, [], { resume: true });
  const i = (x: string) => b.h.calls.indexOf(x);
  assert.ok(i("hold") >= 0 && i("hold") < i("hold:4321") && i(`adopt:gen1:${S1}`) < i("release"), JSON.stringify(b.h.calls));
  assert.ok(i("release") < i("after:server"), "released at the adopt, before the lock-out");

  // No safe head again in time: the hold this resume took is carried on, unreleased.
  const slow = carrier();
  const d = safeHarness(["unconfirmed"], 0, { carriedHold: slow.steps });
  d.h.setPending(a.h.pending);
  d.h.setAnchor(NEXT_RING);
  await assert.rejects(rotateOnRemoval(d.h.steps, [], { resume: true }), FlipUnconfirmedError);
  assert.deepEqual(holdCalls(d.h.calls), ["hold"]);
  assert.equal(slow.kept.length, 1);
  // Carried in, and no safe head again: carried on with its old stamp - this run sent nothing.
  const back = carrier(() => {});
  const e = safeHarness(["unconfirmed"], 0, { carriedHold: back.steps });
  e.h.setPending(a.h.pending);
  e.h.setAnchor(NEXT_RING);
  await assert.rejects(rotateOnRemoval(e.h.steps, [], { resume: true }), FlipUnconfirmedError);
  assert.deepEqual(back.keptAt, [INCOMING_AT]);

  // A catch-up at this device's unlock already took the flip's generation: nothing is held under those keys.
  const c = safeHarness(["held"], 0, { carriedHold: carrier().steps, chain: { ringRef: NEXT_RING, gen: 1, secrets: [S1] } });
  c.h.setPending(a.h.pending);
  c.h.setAnchor(NEXT_RING);
  await rotateOnRemoval(c.h.steps, [], { resume: true });
  assert.ok(!c.h.calls.includes("hold"), JSON.stringify(c.h.calls));
});

test("gap 1: a carried hold stays carried when a later attempt stops before its own flip may land - only the quiet resume settles it", async () => {
  const a = safeHarness([], 4_321, { flip: async () => { throw new Error("no answer"); }, flipMayHaveLanded: () => true, carriedHold: carrier().steps });
  await assert.rejects(rotateOnRemoval(a.h.steps, [R.address]), /no answer/);
  // "Finish removing": the anchor never moved, so it flips again - and that confirm is cancelled.
  let released = 0;
  const again = carrier(() => void released++);
  const b = safeHarness([], 0, { flip: async () => { throw new Error("cancelled"); }, flipMayHaveLanded: () => false, carriedHold: again.steps });
  b.h.setPending(a.h.pending);
  await assert.rejects(rotateOnRemoval(b.h.steps, [], { resume: true }), /cancelled/);
  assert.equal(released, 0);
  assert.equal(again.kept.length, 1, "carried on");
  assert.deepEqual(again.keptAt, [undefined], "restamped: this run reached its own flip");
  assert.ok(!b.h.calls.includes("hold"), "the carried hold, not a second one");
  // Nothing to do at all (no removal here): what came in goes on, for the quiet resume to settle.
  const none = carrier(() => void released++);
  const c = harness({ carriedHold: none.steps });
  assert.equal((await rotateOnRemoval(c.steps, [], { resume: true })).ran, false);
  assert.equal(released, 0);
  assert.equal(none.kept.length, 1);
  assert.deepEqual(none.keptAt, [INCOMING_AT], "its stamp kept: nothing was sent");
});

test("gap 1: the account changed here between the safe head and the adopt - the hold is carried, never released under the old keys", async () => {
  let live = true;
  const c = carrier();
  const { h } = safeHarness([], 4_321, { carriedHold: c.steps, alive: () => live });
  h.steps.confirmFlip = async () => ((live = false), "held");
  await assert.rejects(rotateOnRemoval(h.steps, [R.address]), RemovalStoppedError);
  assert.deepEqual(holdCalls(h.calls), ["hold"]);
  assert.equal(c.kept.length, 1);
});

test("gap 1: on the Kernel (no carrier) the hold ends with the run, as before - even when a flip may have landed", async () => {
  const h = harness({ flip: async () => { throw new Error("no answer"); }, flipMayHaveLanded: () => true });
  await assert.rejects(rotateOnRemoval(h.steps, [R.address]), /no answer/);
  assert.deepEqual(holdCalls(h.calls), ["hold", "release"]);
});

test("5b4b-2: held with a removed passkey on the account again - the removal finishes, and says so at the end (Fable 5b4b-2 consult Q4)", async () => {
  const C = passkey(4);
  const asked: number[] = [];
  let recordsRan = false;
  const { h } = safeHarness(["held"], 4_321, {
    readCoOwners: async () => [A.address, B.address, R.address, C.address],
    listedAfterFlip: async (minBlock) => (asked.push(minBlock), [A.address, B.address, R.address.toUpperCase().replace("0X", "0x")]),
    // The records step reads the list at the flip's block itself and keeps R's record (R is on it).
    after: {
      records: async () => {
        recordsRan = true;
        return [R.address];
      },
    },
  });
  const res = await rotateToEnd(h.steps, [R.address, C.address]);
  assert.ok(h.calls.includes(`adopt:gen1:${S1}`), JSON.stringify(h.calls));
  assert.ok(recordsRan, "records ran");
  for (const step of AFTER_STEPS.filter((st) => st !== "records")) assert.ok(h.calls.some((c) => c.startsWith(`after:${step}`)), `${step} ran`);
  // Read at or above the flip's block before the finish (rule 1.5, Fable PR 3a sign-off S2) and at the end - no start
  // read on a press that flipped; the lock-out's verdict is the records step's own read.
  assert.deepEqual(asked, [4_321, 4_321]);
  // On the account again: never "Passkey removed", whatever the steps said (its record was kept).
  assert.equal(res.lockout.removed, false);
  assert.deepEqual(res.lockout.relisted.map((a) => a.toLowerCase()), [R.address.toLowerCase()]);
  assert.deepEqual(res.relisted.map((a) => a.toLowerCase()), [R.address.toLowerCase()], "R added back; C off");
  assert.equal(h.pending, null, "nothing left to do");
  // This press sent the flip itself: R came back during it. Said, never removed again (Fable 3b consult Q4).
  assert.deepEqual(res.again, []);
});

// ── One press for a re-listed passkey (5b4b-2 PR 3b; Fable 3b consult Q4) ──

const FLIPPED_AT = 900;
/** A press on R that finds an earlier removal of R flipped here, with `left` steps still to do. */
function resumedPress(reads: (string[] | "error")[], left: PendingRotation["after"] = ["pages"], over: HarnessOver = {}) {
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
  // Reads: at the start (also the lock-out's verdict here: no records step ran), the end.
  const { h, asked } = resumedPress([on, on]);
  const res = await rotateToEnd(h.steps, [R.address]);
  assert.equal(res.lockout.removed, false);
  assert.deepEqual(res.again, [R.address.toLowerCase()]);
  assert.deepEqual(res.relisted, [R.address]);
  assert.equal(h.pending, null, "the earlier removal cleared: the next run is a fresh rotation");
  assert.deepEqual(asked, [FLIPPED_AT, FLIPPED_AT], "every read floored at the earlier flip's block");
  assert.ok(!h.calls.some((c) => c.startsWith("flip")), "this press sent no flip");
});

test("Q4: R only in the end read (added back during the press) - said, not removed; listed at the start and off at the end - neither", async () => {
  const during = resumedPress([off, on]);
  const r1 = await rotateToEnd(during.h.steps, [R.address]);
  assert.deepEqual(r1.again, []);
  assert.deepEqual(r1.relisted, [R.address]);
  const gone = resumedPress([on, off]);
  const r2 = await rotateToEnd(gone.h.steps, [R.address]);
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
    after: Object.fromEntries(AFTER_STEPS.map((st) => [st, async () => void seen.push(`after:${st}`)])),
  });
  h.setPending({ v: 1, parent: PARENT, going: [R.address], gen: 1, secret: S_FLIP, prevRing: RING0, nextRing: FLIP_NEXT, phase: "flipped", after: ["pages"], flipBlock: FLIPPED_AT });
  h.setAnchor(FLIP_NEXT);
  await rotateToEnd(h.steps, [R.address]);
  // The start before any step, the end after the last.
  assert.equal(seen[0], "listed");
  assert.equal(seen.at(-1), "listed");
  assert.deepEqual(seen.filter((x) => x !== "listed"), ["after:pages"]);
  assert.equal(seen.filter((x) => x === "listed").length, 2);
  assert.ok(seen.indexOf("after:pages") < seen.lastIndexOf("listed"));
});

test("Q4: a step still failing - no second run (it would only resume again), and R is still said", async () => {
  const { h } = resumedPress([on, on, on], ["pages"], {
    after: Object.fromEntries(AFTER_STEPS.map((st) => [st, async () => { if (st === "pages") throw new Error("down"); }])),
  });
  const res = await rotateToEnd(h.steps, [R.address]);
  assert.deepEqual(res.unfinished, ["pages"]);
  assert.deepEqual(res.again, []);
  assert.deepEqual(res.relisted, [R.address]);
});

test("Q4: never on the automatic resume at open; an unread start read = none", async () => {
  const auto = resumedPress([on]);
  const r1 = await rotateToEnd(auto.h.steps, [], { resume: true });
  assert.deepEqual(r1.again, []);
  // No start read: rule 1.5's read after the lock-out, before the finish (Fable PR 3a sign-off S2), and the end's.
  assert.deepEqual(auto.asked, [FLIPPED_AT, FLIPPED_AT], "no start read");
  const unread = resumedPress(["error", on, on]);
  assert.deepEqual((await rotateToEnd(unread.h.steps, [R.address])).again, []);
});

test("Q4: the Kernel - no start read, no again, and the co-owner list read no more than before", async () => {
  let reads = 0;
  const h = harness({ readCoOwners: async () => (reads++, on) });
  h.setPending({ v: 1, parent: PARENT, going: [R.address], gen: 1, secret: S_FLIP, prevRing: RING0, nextRing: FLIP_NEXT, phase: "flipped", after: ["pages"], flipBlock: FLIPPED_AT });
  h.setAnchor(FLIP_NEXT);
  assert.equal(h.steps.listedAfterFlip, undefined);
  const res = await rotateToEnd(h.steps, [R.address]);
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
    const res = await rotateToEnd(h.steps, [R.address]);
    assert.deepEqual(res.relisted, []);
    assert.equal(res.lockout.removed, true, "an unread list is a hint unsaid, never a refusal");
  }
  const k = harness();
  assert.equal(k.steps.listedAfterFlip, undefined);
  assert.deepEqual((await rotateToEnd(k.steps, [R.address])).relisted, []);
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
  assert.match(status, /\{@const relisted = done\.relisted\.length > 0\}/);
  assert.match(status, /\{#if relisted\}\s*<p class="body">\{relistedMessage\(done\.relisted\.length, done\.unfinished\.length > 0\)\}<\/p>/);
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
  // Not a quiet "done": anything short of removed (a passkey on the account again is) is a warning, read out at once.
  assert.match(status, /<div class="box" class:warn=\{!done\.removed\} role=\{done\.removed \? "status" : "alert"\}>/);
});

test("5b4b-2: each going passkey's record read when the removal is planned, kept with it and handed to the later steps (Q4)", async () => {
  const nonces = { [R.address.toLowerCase()]: "0x" + "aa".repeat(32) };
  const ctxs: { grantNonces?: Record<string, string | null> }[] = [];
  const { h } = safeHarness(["held"], 4_321, {
    grantNoncesOf: async (going) => (assert.deepEqual(going, [R.address.toLowerCase()]), nonces),
    after: Object.fromEntries(AFTER_STEPS.map((st) => [st, async (_k: unknown, ctx: { grantNonces?: Record<string, string | null> }) => void ctxs.push(ctx)])),
  });
  const saved: (PendingRotation | null)[] = [];
  const save = h.steps.savePending;
  h.steps.savePending = async (p) => (saved.push(p), save(p));
  await rotateToEnd(h.steps, [R.address]);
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
  assert.equal(progress[0], "confirming", "the sheet shows the wait on a resume too");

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

test("progress: one count over the copy, each lock-out part before it runs with the parts that failed, then the finish's counts (owner test 12-07)", async () => {
  const seen: string[] = [];
  const finish: FinishProgress[] = [];
  const h = harness({
    progress: (p) =>
      void seen.push(
        p.step === "lockout" ? `lockout:${p.part}${p.failed.length ? `!${p.failed.join(",")}` : ""}` : p.step === "copy" ? `copy:${p.done}/${p.total}` : p.step,
      ),
    finishProgress: (p) => void finish.push(structuredClone(p)),
    after: { records: async () => { throw new Error("record not removed"); } },
  });
  const res = await rotateToEnd(h.steps, [R.address]);
  assert.deepEqual(seen, [
    "keys",
    "copy:0/0",
    "copy:0/3",
    "copy:1/3",
    "copy:2/3",
    "copy:3/3",
    "onchain",
    "lockout:server",
    "lockout:records",
    // A part that failed is carried as failed into the next: never shown as done (Fable sign-off item 5).
    "lockout:organiser!records",
  ]);
  assert.equal(res.lockout.removed, false);
  assert.deepEqual(res.lockout.unfinished, ["records", ...FINISH_STEPS]);
  // A lock-out step left: no finish starts (Fable 12-07 sign-off, finding 5) - it waits for "Try again" or the next open.
  assert.deepEqual(finish, []);
  assert.equal(res.lockout.finishing, null);

  // With the lock-out whole, the finish counts what it moves, website by website, page by page.
  const counted: FinishProgress[] = [];
  const ok = harness({ finishProgress: (p) => void counted.push(structuredClone(p)) });
  const done = await rotateToEnd(ok.steps, [R.address]);
  assert.deepEqual(counted.at(-1), { sites: { done: 1, total: 1 }, pages: { done: 1, total: 1 }, failed: [] });
  assert.ok(counted.some((f) => f.sites.done === 0 && f.sites.total === 1), "its totals known before anything moved");
  assert.deepEqual(done.unfinished, [], "nothing kept for the next open");
});

test("progress: a website that fails is reported failed by the finish, and the others still move", async () => {
  const finish: FinishProgress[] = [];
  const moved: string[] = [];
  const h = harness({
    copyUnits: async () => [
      { label: "a", run: async () => ({ site: "s-a" }) },
      { label: "b", run: async () => ({ site: "s-b" }) },
      { label: "c", run: async () => ({ site: "s-c" }) },
    ],
    moveSite: async (_k, _c, id) => {
      if (id === "s-b") throw new Error("deploy refused");
      moved.push(id);
    },
    finishProgress: (p) => void finish.push(structuredClone(p)),
  });
  const res = await rotateToEnd(h.steps, [R.address]);
  assert.deepEqual(moved.sort(), ["s-a", "s-c"]);
  assert.deepEqual(finish.at(-1), { sites: { done: 2, total: 3 }, pages: { done: 0, total: 0 }, failed: ["sites"] });
  assert.deepEqual(res.unfinished, ["sites"]);
  assert.deepEqual(h.pending?.movedSites?.sort(), ["s-a", "s-c"], "each one moved is recorded");
});

// ── Removal speed (Fable 12-07 design, section 6): the pins ──

/** Units that each take a few ms, counting how many run at once. */
function gate() {
  let open = 0;
  let peak = 0;
  return {
    unit: (label: string, out: () => Promise<CopyFound | void> = async () => {}) => ({
      label,
      run: async () => {
        open++;
        peak = Math.max(peak, open);
        await new Promise((r) => setTimeout(r, 5));
        open--;
        return out();
      },
    }),
    get peak() { return peak; },
  };
}

test("copy: never more than COPY_POOL feeds at once", async () => {
  const g = gate();
  const h = harness({ copyUnits: async () => Array.from({ length: 11 }, (_, i) => g.unit(`u${i}`)) });
  await rotateToEnd(h.steps, [R.address]);
  assert.equal(COPY_POOL, 4);
  assert.equal(g.peak, COPY_POOL);
});

test("copy: a failed feed - the ones running settle first, then it throws; nothing stored or flipped", async () => {
  let landed = 0;
  let threw = false;
  const slow = (ms: number) => ({ label: "slow", run: async () => { await new Promise((r) => setTimeout(r, ms)); landed++; } });
  const h = harness({
    copyUnits: async () => [
      { label: "bad", run: async () => { throw new Error("Couldn't read all of your events and websites - nothing was changed. Try again."); } },
      slow(40),
      slow(60),
      slow(80),
      slow(10), // never started: nothing new starts after the failure
    ],
  });
  const run = rotateOnRemoval(h.steps, [R.address]).catch((e: Error) => { threw = true; return e; });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(threw, false, "not thrown while writes are still landing");
  const e = await run;
  assert.match((e as Error).message, /Couldn't read all of your events/);
  assert.equal(landed, 3, "every write in flight landed before the throw; none started after the failure");
  assert.ok(!h.calls.some((c) => c.startsWith("store") || c.startsWith("flip")), JSON.stringify(h.calls));
  assert.deepEqual(h.calls.slice(-1), ["release"], "the write hold is released on the way out");
  assert.equal(h.pending?.phase, "copying", "resumable with the same secret");
});

test("copy: written without a version probe ONLY with a secret made in this call; a pending secret probes (Fable risk 2)", async () => {
  const minted = harness();
  await rotateToEnd(minted.steps, [R.address]);
  assert.deepEqual(minted.copied, [{ fresh: true }]);

  const resumed = harness({ newSecret: () => assert.fail("must reuse the pending secret") });
  resumed.setPending({ v: 1, parent: PARENT, going: [R.address], gen: 1, secret: "0x" + "88".repeat(32), prevRing: RING0, phase: "copying" });
  await rotateToEnd(resumed.steps, [R.address]);
  assert.deepEqual(resumed.copied, [{ fresh: false }]);

  // Another removal than the pending one mints again: fresh.
  const other = harness();
  other.setPending({ v: 1, parent: PARENT, going: [B.address], gen: 1, secret: "0x" + "99".repeat(32), prevRing: RING0, phase: "copying" });
  await rotateToEnd(other.steps, [R.address]);
  assert.deepEqual(other.copied, [{ fresh: true }]);
});

test("write hold: from before the first copy to after adopt - and released when the flip fails", async () => {
  const h = harness();
  await rotateToEnd(h.steps, [R.address]);
  const at = (c: string) => h.calls.findIndex((x) => x.startsWith(c));
  assert.ok(at("hold") < at("events"), "held before the first copy");
  assert.ok(at("adopt") < at("release"), "released only once the new keys are held here");
  assert.ok(at("release") < at("after:server"), "and before anything after the flip");

  const failed = harness({ flip: async () => ({ confirmed: false }) });
  await assert.rejects(rotateOnRemoval(failed.steps, [R.address]), /didn't land/);
  assert.equal(failed.calls.filter((c) => c === "hold").length, failed.calls.filter((c) => c === "release").length);
});

test("lock-out: 'removed' only when server, records and organiser all finished; any of them failed starts no lane", async () => {
  for (const bad of ["server", "records", "organiser"] as const) {
    const lanes: string[] = [];
    const h = harness({
      after: {
        [bad]: async () => { throw new Error(`${bad} down`); },
        sites: async () => void lanes.push("sites"),
        pages: async () => void lanes.push("pages"),
        list: async () => void lanes.push("list"),
        social: async () => void lanes.push("social"),
      },
    });
    const res = await rotateToEnd(h.steps, [R.address]);
    assert.equal(res.lockout.removed, false, `${bad} failed`);
    assert.ok(res.unfinished.includes(bad));
    // Nothing of the finish starts: the server refuses saves under the new keys until it reads them, and "Try again"
    // (hidden while a finish runs) must stay reachable for the lock-out (Fable 12-07 sign-off, finding 5).
    assert.deepEqual(lanes, []);
    assert.equal(res.lockout.finishing, null);
    // The lock-out goes on (each part retried on its own); the whole finish is kept for the next open.
    assert.deepEqual(h.pending?.after, [bad, ...FINISH_STEPS]);
  }
  const ok = harness();
  assert.equal((await rotateOnRemoval(ok.steps, [R.address])).removed, true);
});

test("lock-out: nothing of the finish starts before the records step has run (mutation target)", async () => {
  const order: string[] = [];
  const h = harness({
    after: {
      records: async () => {
        await new Promise((r) => setTimeout(r, 30));
        order.push("records");
      },
      organiser: async () => void order.push("organiser"),
      sites: async () => void order.push("sites"),
      list: async () => void order.push("list"),
      social: async () => void order.push("social"),
    },
  });
  await rotateToEnd(h.steps, [R.address]);
  assert.deepEqual(order.slice(0, 2), ["records", "organiser"]);
});

test("finish: a resume moves only what is left - websites and pages recorded as moved are skipped", async () => {
  const moved: string[] = [];
  const h = harness({
    moveSite: async (_k, _c, id) => void moved.push(id),
    movePage: async (_k, _c, p) => void moved.push(p.eventId),
  });
  h.setPending({
    v: 1, parent: PARENT, going: [R.address], gen: 1, secret: S_FLIP, prevRing: RING0, nextRing: FLIP_NEXT, phase: "flipped",
    after: ["sites", "pages"],
    plan: { sites: ["s-1", "s-2", "s-3"], pages: [{ eventId: "e-1", label: "one" }, { eventId: "e-2", label: "two" }] },
    movedSites: ["s-2"],
    movedPages: ["e-1"],
  });
  h.setAnchor(FLIP_NEXT);
  const res = await rotateToEnd(h.steps, [], { resume: true });
  assert.deepEqual(moved.sort(), ["e-2", "s-1", "s-3"]);
  assert.ok(!h.calls.includes("plan"), "the plan kept with the removal: nothing listed again (no re-read of every event)");
  assert.deepEqual(res.unfinished, []);
  assert.equal(h.pending, null);
});

test("finish: the plan is the copy's - the named pages and websites it found, kept with the ring before the flip", async () => {
  const h = harness();
  let planAtFlip: unknown = null;
  h.steps.flip = async (going, ring) => {
    planAtFlip = h.pending?.plan;
    return { confirmed: true };
  };
  const pages: NamedEvent[] = [];
  h.steps.movePage = async (_k, _c, p) => void pages.push(p);
  await rotateToEnd(h.steps, [R.address]);
  assert.deepEqual(planAtFlip, { sites: [SITE_ID], pages: [PAGE] });
  assert.deepEqual(pages, [PAGE]);
  assert.ok(!h.calls.includes("plan"));
});

test("finish: three websites and pages at once, never more", async () => {
  const g = gate();
  const h = harness({
    copyUnits: async () => Array.from({ length: 7 }, (_, i) => ({ label: `s${i}`, run: async () => ({ site: `s${i}` }) })),
    moveSite: (_k, _c, id) => g.unit(id).run().then(() => {}),
  });
  await rotateToEnd(h.steps, [R.address]);
  assert.equal(SITE_POOL, 3);
  assert.equal(g.peak, SITE_POOL);
});

test("F4: the account changing here stops the removal - nothing more is sent or saved, and it is not 'done'", async () => {
  // During the copy: nothing more starts, nothing is stored or flipped.
  let alive = true;
  const copy = harness({
    alive: () => alive,
    copyUnits: async () => [
      { label: "a", run: async () => void (alive = false) },
      { label: "b", run: async () => void copy.calls.push("b-ran") },
      { label: "c", run: async () => void copy.calls.push("c-ran") },
      { label: "d", run: async () => void copy.calls.push("d-ran") },
      { label: "e", run: async () => void copy.calls.push("e-ran") },
    ],
  });
  await assert.rejects(rotateOnRemoval(copy.steps, [R.address]), (e: Error) => e instanceof RemovalStoppedError);
  assert.ok(!copy.calls.includes("e-ran"), "no unit started after the change");
  assert.ok(!copy.calls.some((c) => c.startsWith("store") || c.startsWith("flip")), JSON.stringify(copy.calls));

  // After the flip, before adopt: never adopted into the account now signed in; saved "flipped" for its next open.
  let alive2 = true;
  const flip = harness({ alive: () => alive2 });
  flip.steps.flip = async (going, ring) => {
    alive2 = false;
    flip.setAnchor(ring.next);
    return { confirmed: true };
  };
  await assert.rejects(rotateOnRemoval(flip.steps, [R.address]), (e: Error) => e instanceof RemovalStoppedError);
  assert.ok(!flip.calls.some((c) => c.startsWith("adopt")));
  assert.equal(flip.pending?.phase, "flipped");

  // In the finish: the running item ends, nothing more starts or is saved, and the result says stopped.
  let alive3 = true;
  const moved: string[] = [];
  const fin = harness({
    alive: () => alive3,
    copyUnits: async () => Array.from({ length: 6 }, (_, i) => ({ label: `s${i}`, run: async () => ({ site: `s${i}` }) })),
    moveSite: async (_k, _c, id) => {
      moved.push(id);
      if (id === "s0") alive3 = false;
    },
  });
  const res = await rotateOnRemoval(fin.steps, [R.address]);
  const savesBefore = fin.calls.filter((c) => c.startsWith("save")).length;
  const end = await res.finishing!;
  assert.equal(end.stopped, true);
  assert.ok(moved.length <= SITE_POOL, `only the ones already started: ${moved}`);
  assert.equal(fin.calls.filter((c) => c.startsWith("save") || c === "clear").length, savesBefore, "nothing saved after the change");
  assert.notEqual(fin.pending, null, "kept for that account's next open");
});

/** A device not yet in the ring (so the removal asks for its member entry - the first await after the copy). */
function newDeviceHarness(over: HarnessOver, onSelfMember: () => void) {
  const C = passkey(4);
  return harness({
    self: C.address,
    readCoOwners: async () => [A.address, B.address, R.address, C.address],
    selfMember: async () => {
      onSelfMember();
      return memberOf(PARENT, C);
    },
    ...over,
  });
}

test("F4: an account that leaves and comes back during the copy stops the removal - never a flip over a copy with holes (Fable 12-07 sign-off, nit 7)", async () => {
  // Signed out as the first unit ends; every worker of the pool sees it and stops; signed in again right after the
  // last one has looked - so by the copy's end the account is this one again, with units never run.
  let away = false;
  let seenAway = 0;
  let units = 0;
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const h = harness({
    alive: () => {
      if (!away) return true;
      if (++seenAway >= COPY_POOL) away = false;
      return false;
    },
    copyUnits: async () =>
      Array.from({ length: 9 }, (_, i) => ({
        label: `u${i}`,
        run: async () => {
          units++;
          await sleep(i === 0 ? 5 : 15);
          if (i === 0) away = true;
        },
      })),
  });
  await assert.rejects(rotateOnRemoval(h.steps, [R.address]), (e: Error) => e instanceof RemovalStoppedError);
  assert.equal(units, COPY_POOL, "no unit started after the sign-out");
  assert.equal(away, false, "this account again by the copy's end");
  assert.ok(!h.calls.some((c) => c.startsWith("store") || c.startsWith("flip")), JSON.stringify(h.calls));
});

test("F4: the account changing after the whole copy, before the ring, stops the removal", async () => {
  let away = false;
  const h = newDeviceHarness({ alive: () => !away }, () => void (away = true));
  await assert.rejects(rotateOnRemoval(h.steps, [R.address]), (e: Error) => e instanceof RemovalStoppedError);
  assert.ok(h.calls.includes("events"), "the copy ran whole");
  assert.ok(!h.calls.some((c) => c.startsWith("store") || c.startsWith("flip")), JSON.stringify(h.calls));
});

test("records: the removed passkeys still off the account lose their records; one on it again is kept and returned (Fable 12-07 sign-off, nit 6)", async () => {
  const removed: string[] = [];
  const kept = await removeRecordsOffList([R.address, B.address.toUpperCase().replace("0X", "0x")], async () => [A.address, B.address], async (k) => void removed.push(k));
  assert.deepEqual(removed, [R.address]);
  assert.deepEqual(kept.map((k) => k.toLowerCase()), [B.address.toLowerCase()]);
  assert.deepEqual(await removeRecordsOffList([R.address], async () => [A.address], async () => {}), []);
  await assert.rejects(removeRecordsOffList([R.address], async () => "error", async () => assert.fail("removed on an unread list")), /could not be read/);
});

test("F4 at send time: the new key is bound to the account at every send - the copy, the lock-out, the background finish - and released on every way out", async () => {
  let bound = 0;
  const seen: string[] = [];
  const bindWrites = (signer: string) => {
    assert.equal(signer, `0x${"f1".repeat(20)}`, "the new feed signer");
    bound++;
    let released = false;
    return () => {
      if (!released) bound--;
      released = true;
    };
  };
  let finishMayEnd!: () => void;
  const gate = new Promise<void>((r) => (finishMayEnd = r));
  const h = harness({
    bindWrites,
    copyUnits: async () => [{ label: "event", run: async () => void seen.push(`copy:${bound}`) }, { label: "site", run: async () => ({ site: SITE_ID }) }],
    after: { server: async () => void seen.push(`server:${bound}`), list: async () => void seen.push(`list:${bound}`) },
    moveSite: async () => {
      await gate;
      seen.push(`site:${bound}`);
    },
  });
  const res = await rotateOnRemoval(h.steps, [R.address]);
  assert.equal(bound, 1, "still bound as the finish runs");
  finishMayEnd();
  await res.finishing;
  assert.deepEqual(seen.sort(), ["copy:1", "list:1", "server:1", "site:1"]);
  assert.equal(bound, 0, "released once the finish ended");
  // A flip that fails: released on the way out.
  const failed = harness({ bindWrites, flip: async () => ({ confirmed: false }) });
  await assert.rejects(rotateOnRemoval(failed.steps, [R.address]), /didn't land/);
  assert.equal(bound, 0);
  // No finish (a lock-out step left): released before it returns.
  const left = harness({ bindWrites, after: { records: async () => { throw new Error("down"); } } });
  assert.equal((await rotateOnRemoval(left.steps, [R.address])).finishing, null);
  assert.equal(bound, 0);
  // A step after the flip throwing (stopped): released too.
  let a = true;
  const stopped = harness({ alive: () => a, bindWrites, after: { server: async () => void (a = false) } });
  await assert.rejects(rotateOnRemoval(stopped.steps, [R.address]), (e: Error) => e instanceof RemovalStoppedError);
  assert.equal(bound, 0);
});

test("a run with nothing to do says so (ran: false) - the done screen shows nothing for it (Fable 12-07 sign-off, finding 2)", async () => {
  const none = harness();
  const r = await rotateOnRemoval(none.steps, [], { resume: true });
  assert.equal(r.ran, false);
  assert.equal(r.removed, false);
  const real = harness();
  assert.equal((await rotateOnRemoval(real.steps, [R.address])).ran, true);
  const kept = harness({ after: { records: async () => { throw new Error("down"); } } });
  assert.equal((await rotateOnRemoval(kept.steps, [R.address])).ran, true, "a run that left a step still ran");
});

test("records: a removed passkey the records step finds on the account again is not 'removed' - with or without a finish (Fable 12-07 sign-off, nit 6)", async () => {
  const lanes = harness({ after: { records: async () => [R.address.toUpperCase().replace("0X", "0x")] } });
  const a = await rotateOnRemoval(lanes.steps, [R.address]);
  assert.equal(a.removed, false);
  assert.deepEqual(a.relisted, [R.address.toLowerCase()]);
  assert.ok(a.finishing, "the finish still runs: nothing is left of the lock-out");
  await a.finishing;
  const none = harness({ copyUnits: async () => [], after: { records: async () => [R.address] } });
  const pend = none.steps.loadPending;
  void pend;
  const b = await rotateOnRemoval(none.steps, [R.address]);
  assert.equal(b.removed, false);
  assert.deepEqual(b.relisted, [R.address.toLowerCase()]);
  // None kept: removed.
  const ok = harness({ after: { records: async () => [] } });
  const c = await rotateOnRemoval(ok.steps, [R.address]);
  assert.equal(c.removed, true);
  await c.finishing;
});

test("records: a passkey the records step kept is remembered - a resume after the tab closed mid-finish never says 'removed' (Fable delta check of a1d395e7)", async () => {
  // Run 1: R found on the account again and kept; the tab closes while the websites move (the finish never ends).
  const h = harness({ after: { records: async () => [R.address.toUpperCase().replace("0X", "0x")] }, moveSite: () => new Promise(() => {}) });
  const first = await rotateOnRemoval(h.steps, [R.address]);
  assert.equal(first.removed, false);
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(h.pending?.kept, [R.address.toLowerCase()], "saved with what is left");
  assert.ok(!h.pending?.after?.includes("records"), "the records step itself finished");

  // Run 2: the resume at open - no records step, and still not "removed".
  const again = harness();
  again.setPending(h.pending);
  again.setAnchor(h.pending!.nextRing!);
  const second = await rotateOnRemoval(again.steps, [], { resume: true });
  assert.equal(second.ran, true);
  assert.equal(second.removed, false);
  assert.deepEqual(second.relisted, [R.address.toLowerCase()]);
  assert.ok(!again.calls.some((c) => c.startsWith("after:records")));
  await second.finishing;
});

test("records: a newer records read replaces the kept list - none kept now is 'removed', and nothing stale is saved", async () => {
  // A pending removal whose earlier records read kept R, with the records step itself still to do (it failed then).
  const h = harness({ after: { records: async () => [], sites: async () => void h.calls.push("after:sites"), list: async () => { throw new Error("list down"); } } });
  h.setPending({
    v: 1, parent: PARENT, going: [R.address], gen: 1, secret: S_FLIP, prevRing: RING0, nextRing: FLIP_NEXT, phase: "flipped",
    after: ["records", "list"], kept: [R.address.toLowerCase()],
  });
  h.setAnchor(FLIP_NEXT);
  const res = await rotateOnRemoval(h.steps, [], { resume: true });
  assert.equal(res.removed, true, "the fresh read found it off the account");
  assert.deepEqual(res.relisted, []);
  const end = await res.finishing!;
  assert.deepEqual(end.unfinished, ["list"]);
  assert.equal(h.pending?.kept, undefined, "the old finding is not carried on");
});

test("records: with no finish (a lock-out step left), the kept list is saved as the records step last read it", async () => {
  const pend = (kept?: string[]): PendingRotation => ({
    v: 1, parent: PARENT, going: [R.address], gen: 1, secret: S_FLIP, prevRing: RING0, nextRing: FLIP_NEXT, phase: "flipped",
    after: ["records", "organiser"], ...(kept ? { kept } : {}),
  });
  const down = async () => { throw new Error("organiser down"); };
  // Kept now: saved for the next open.
  const keeps = harness({ after: { records: async () => [R.address], organiser: down } });
  keeps.setPending(pend());
  keeps.setAnchor(FLIP_NEXT);
  const a = await rotateOnRemoval(keeps.steps, [], { resume: true });
  assert.equal(a.finishing, null);
  assert.deepEqual(keeps.pending?.after, ["organiser"]);
  assert.deepEqual(keeps.pending?.kept, [R.address.toLowerCase()]);
  // Off the account now: an earlier finding is not carried on.
  const clears = harness({ after: { records: async () => [], organiser: down } });
  clears.setPending(pend([R.address.toLowerCase()]));
  clears.setAnchor(FLIP_NEXT);
  await rotateOnRemoval(clears.steps, [], { resume: true });
  assert.equal(clears.pending?.kept, undefined);
});

test("F4: every point before a send checks the account - before the ring, before the flip, before each lock-out step", async () => {
  // After the copy's last unit (its count reports the end), before the ring is stored.
  let a1 = true;
  const ring = harness({ alive: () => a1, progress: (p) => void (p.step === "copy" && p.total > 0 && p.done === p.total && (a1 = false)) });
  await assert.rejects(rotateOnRemoval(ring.steps, [R.address]), (e: Error) => e instanceof RemovalStoppedError);
  assert.ok(!ring.calls.some((c) => c.startsWith("store") || c.startsWith("flip")), JSON.stringify(ring.calls));
  // While the key move is read (the last await before the flip).
  let a2 = true;
  const flip = harness({ alive: () => a2 });
  flip.steps.organiserKeyMove = async () => ((a2 = false), null);
  await assert.rejects(rotateOnRemoval(flip.steps, [R.address]), (e: Error) => e instanceof RemovalStoppedError);
  assert.ok(!flip.calls.some((c) => c.startsWith("flip")), JSON.stringify(flip.calls));
  // During the server step: no record is removed for the account now signed in.
  let a3 = true;
  const lock = harness({ alive: () => a3, after: { server: async () => void (a3 = false) } });
  await assert.rejects(rotateOnRemoval(lock.steps, [R.address]), (e: Error) => e instanceof RemovalStoppedError);
  assert.ok(!lock.calls.some((c) => c.startsWith("after:records") || c === "after:organiser"), JSON.stringify(lock.calls));
});

test("F4: a progress save queued before the account changed is not written after it", async () => {
  let alive = true;
  let openSave!: () => void;
  const saveGate = new Promise<void>((r) => (openSave = r));
  let openSocial!: () => void;
  const socialGate = new Promise<void>((r) => (openSocial = r));
  const movedSaved: number[] = [];
  const moved: string[] = [];
  const h = harness({
    alive: () => alive,
    copyUnits: async () => [
      { label: "a", run: async () => ({ site: "s-a" }) },
      { label: "b", run: async () => ({ site: "s-b" }) },
    ],
    moveSite: async (_k, _c, id) => void moved.push(id),
    after: { social: async () => socialGate },
  });
  const save = h.steps.savePending;
  h.steps.savePending = async (p) => {
    if (p.movedSites?.length) {
      await saveGate;
      movedSaved.push(p.movedSites.length);
    }
    return save(p);
  };
  const res = await rotateOnRemoval(h.steps, [R.address]);
  // Both websites moved; the first one's save is in flight (held), the second's queued behind it.
  for (let i = 0; i < 50 && moved.length < 2; i++) await new Promise((r) => setTimeout(r, 1));
  assert.equal(moved.length, 2);
  alive = false;
  openSocial(); // the social lane ends and sees the change
  await new Promise((r) => setTimeout(r, 5));
  openSave();
  const end = await res.finishing!;
  assert.equal(end.stopped, true);
  assert.deepEqual(movedSaved, [1], "the save already writing finishes; the one queued behind it is never written");
});

/** A ring naming these passkeys - all the end's check reads of the ring the flip landed (rule 1.5). */
async function ringNaming(...keys: { prfSecret: string; privateKey: string; address: string }[]): Promise<KeyRing> {
  return buildKeyRing({
    parent: PARENT,
    gen: 0,
    prev: NO_RING,
    secret: Uint8Array.from(Buffer.from(SEED.slice(2), "hex")),
    prior: [],
    members: await Promise.all(keys.map((k) => memberOf(PARENT, k))),
  });
}

test("lock-out: no finish to run, and a removed passkey listed again at the flip's block - not 'removed'", async () => {
  for (const listed of [[A.address, B.address, R.address], [A.address, B.address]]) {
    // The ring a removal of R stores: A and B.
    const h = harness({ fetchRing: async (ref) => (ref === FLIP_NEXT ? ringNaming(A, B) : ring0()) });
    h.steps.listedAfterFlip = async () => listed;
    h.setPending({ v: 1, parent: PARENT, going: [R.address], gen: 1, secret: S_FLIP, prevRing: RING0, nextRing: FLIP_NEXT, phase: "flipped", after: ["organiser"] });
    h.setAnchor(FLIP_NEXT);
    const res = await rotateOnRemoval(h.steps, [], { resume: true });
    assert.equal(res.finishing, null);
    assert.equal(res.removed, listed.length === 2, JSON.stringify(listed));
  }
});

test("finish: what is left is saved before the lanes start - a tab closed during the finish resumes only that", async () => {
  const order: string[] = [];
  const h = harness({ moveSite: async () => void order.push("move") });
  const save = h.steps.savePending;
  h.steps.savePending = async (p) => {
    order.push(`save:${(p.after ?? []).join(",")}`);
    return save(p);
  };
  await rotateToEnd(h.steps, [R.address]);
  const left = order.indexOf(`save:${FINISH_STEPS.join(",")}`);
  assert.ok(left >= 0 && left < order.indexOf("move"), JSON.stringify(order));
});

test("finish: each event page moved is recorded, and a failing one stops none of the others", async () => {
  const moved: string[] = [];
  const h = harness({
    copyUnits: async () => ["p-a", "p-b", "p-c"].map((id) => ({ label: id, run: async () => ({ event: true as const, page: { eventId: id, label: id } }) })),
    movePage: async (_k, _c, p) => {
      if (p.eventId === "p-b") throw new Error("deploy refused");
      moved.push(p.eventId);
    },
  });
  const res = await rotateToEnd(h.steps, [R.address]);
  assert.deepEqual(moved.sort(), ["p-a", "p-c"]);
  assert.deepEqual(res.unfinished, ["pages"]);
  assert.deepEqual(h.pending?.movedPages?.sort(), ["p-a", "p-c"]);
});

test("finish: a removal that kept no plan saves the one it finds, so the next open does not list everything again", async () => {
  const h = harness({ moveSite: async () => { throw new Error("deploy refused"); } });
  h.setPending({ v: 1, parent: PARENT, going: [R.address], gen: 1, secret: S_FLIP, prevRing: RING0, nextRing: FLIP_NEXT, phase: "flipped", after: ["sites", "pages"] });
  h.setAnchor(FLIP_NEXT);
  const res = await rotateToEnd(h.steps, [], { resume: true });
  assert.deepEqual(res.unfinished, ["sites"]);
  assert.ok(h.calls.includes("plan"));
  assert.deepEqual(h.pending?.plan, { sites: [SITE_ID], pages: [PAGE] });
  assert.deepEqual(h.pending?.after, ["sites"]);
});

test("finish: each lane's step is struck off as it finishes, while the others still run", async () => {
  let openSocial!: () => void;
  const socialGate = new Promise<void>((r) => (openSocial = r));
  let receiptsDone!: () => void;
  const receipts = new Promise<void>((r) => (receiptsDone = r));
  const h = harness({ after: { social: async () => socialGate, receipts: async () => receiptsDone() } });
  const res = await rotateOnRemoval(h.steps, [R.address]);
  await receipts;
  await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(h.pending?.after, ["social"], "list, receipts, websites and pages already struck off");
  openSocial();
  await res.finishing;
  assert.equal(h.pending, null);
});

test("runPool: started in order, settles every call before the first failure is thrown, stop checked before each", async () => {
  const started: number[] = [];
  await assert.rejects(
    runPool([0, 1, 2, 3, 4, 5], 2, async (i) => {
      started.push(i);
      await new Promise((r) => setTimeout(r, i === 0 ? 5 : 20));
      if (i === 0) throw new Error("zero");
    }, { stopOnError: true }),
    /zero/,
  );
  assert.deepEqual(started, [0, 1], "nothing new after the failure");
  const all: number[] = [];
  await assert.rejects(runPool([0, 1, 2, 3], 2, async (i) => { all.push(i); if (i === 1) throw new Error("one"); }), /one/);
  assert.deepEqual(all, [0, 1, 2, 3], "without stopOnError every item still runs");
  let n = 0;
  assert.deepEqual(Array.from(await runPool([1, 2, 3], 3, async (i) => i * 2, { stop: () => n++ >= 2 })), [2, 4, undefined]);
});

// ── "Finish removing" (5b4b-3 PR 3 Q1, Fable PR 3 consult; owner decision O1 12-15) ──────────────────────────────
// A plain removal took R off the list but R's ring entry still holds the account's secret: R is OWED. The move takes
// nobody off the list, stores a ring without R, and runs every lock-out and finish step over R.

test("T1.1 Finish removing: nobody off the list, the new ring leaves the owed key out, every step runs over it", async () => {
  const saved: PendingRotation[] = [];
  const h = harness({ readCoOwners: async () => [A.address, B.address] });
  const save = h.steps.savePending;
  h.steps.savePending = async (p) => (saved.push(p), save(p));
  const res = await finishOwedRemoval(h.steps);
  const fin = await res.finishing!;
  assert.equal(res.ran, true);
  assert.equal(res.removed, true);
  assert.deepEqual(fin, { unfinished: [], relisted: [], again: [], stopped: false });
  // The pending move says what it is: nobody going, R owed - so a resume finishes the same move (rule 1.8).
  assert.deepEqual(saved[0]!.going, []);
  assert.deepEqual(saved[0]!.owed, [R.address]);
  assert.ok(h.calls.includes(`store:gen1:${[A.address, B.address].sort().join(",")}`), "a ring of the listed passkeys only");
  assert.ok(h.calls.some((c) => c.startsWith(`flip::${RING0}->`)), "the flip names nobody");
  // Rule 1.6: none of the steps skipped - the lock-out AND the finish (receipts included, T8) - over the owed key.
  for (const st of AFTER_STEPS) assert.ok(h.calls.includes(st === "records" ? `after:records:${R.address}` : `after:${st}`), st);
  assert.equal(h.calls.at(-1), "clear");
});

test("T1.2 Finish removing: refused before anything is stored - nothing owed, or this passkey without the keys", async () => {
  // Every entry listed: nothing to finish.
  const none = harness();
  await assert.rejects(finishOwedRemoval(none.steps), (e: Error) => e instanceof RotationRefusedError && e.message === NOTHING_OWED_MESSAGE);
  assert.deepEqual(none.calls, []);
  // R owed, but this passkey has no entry: it cannot seal the new keys onwards (rule 1.3).
  const keyless = harness({ readCoOwners: async () => [A.address, B.address], fetchRing: async () => ringNaming(B, R) });
  await assert.rejects(finishOwedRemoval(keyless.steps), (e: Error) => e instanceof RotationRefusedError && e.message === OWED_RUNNER_MESSAGE);
  assert.deepEqual(keyless.calls, []);
  // An ordinary removal still names who goes.
  await assert.rejects(rotateOnRemoval(harness().steps, []), /Pick a passkey to remove/);
  // Even with an owed move stored: an empty call is neither a resume nor "Finish removing" (Fable PR 3a sign-off N4).
  const stored = harness({ readCoOwners: async () => [A.address, B.address] });
  stored.setPending({ v: 1, parent: PARENT, going: [], owed: [R.address], gen: 1, secret: S_FLIP, prevRing: RING0, phase: "copying" });
  await assert.rejects(rotateOnRemoval(stored.steps, []), /Pick a passkey to remove/);
  assert.deepEqual(stored.calls, [], "nothing read, stored or sent");
  assert.deepEqual(stored.pending?.owed, [R.address], "the stored move kept");
});

test("T1.3 Finish removing never clears another removal's pending, and a resume of its own with nothing left clears only it", async () => {
  const other = harness();
  other.setPending({ v: 1, parent: PARENT, going: [R.address], gen: 1, secret: S_FLIP, prevRing: RING0, phase: "copying" });
  await assert.rejects(finishOwedRemoval(other.steps), (e: Error) => e.message === NOTHING_OWED_MESSAGE);
  assert.deepEqual(other.pending?.going, [R.address], "R's own removal kept");
  // Its own move, R added back since: nothing owed - cleared, nothing shown.
  const own = harness();
  own.setPending({ v: 1, parent: PARENT, going: [], owed: [R.address], gen: 1, secret: S_FLIP, prevRing: RING0, phase: "copying" });
  const res = await rotateOnRemoval(own.steps, [], { resume: true });
  assert.equal(res.ran, false);
  assert.equal(own.pending, null);
  assert.deepEqual(own.calls, ["clear"]);
});

test("T1.4 an owed move left before its flip resumes as itself: the same secret, nobody named, the lock-out over the owed key", async () => {
  const h = harness({ readCoOwners: async () => [A.address, B.address] });
  h.setPending({ v: 1, parent: PARENT, going: [], owed: [R.address], gen: 1, secret: S_FLIP, prevRing: RING0, phase: "copying" });
  const res = await rotateOnRemoval(h.steps, [], { resume: true });
  await res.finishing;
  assert.ok(h.calls.includes(`adopt:gen1:${S_FLIP}`), "the same S'");
  assert.ok(h.calls.some((c) => c.startsWith(`flip::${RING0}->`)));
  assert.ok(h.calls.includes(`after:records:${R.address}`));
});

test("T1.7 an ordinary removal while a key is owed: its ring drops the owed entry too, so its lock-out runs over both", async () => {
  // R is owed (off the list, entry kept); B is removed. The new ring holds listed keys only - A - so R's entry goes
  // with this move, and R's record, server and organiser steps must run with B's, or nothing ever runs them.
  const saved: PendingRotation[] = [];
  const h = harness({ readCoOwners: async () => [A.address, B.address] });
  const save = h.steps.savePending;
  h.steps.savePending = async (p) => (saved.push(p), save(p));
  await (await rotateOnRemoval(h.steps, [B.address])).finishing;
  assert.deepEqual(saved[0]!.going, [B.address]);
  assert.deepEqual(saved[0]!.owed, [R.address]);
  assert.ok(h.calls.includes(`store:gen1:${A.address}`));
  assert.ok(h.calls.some((c) => c.startsWith(`flip:${B.address}:`)), "the flip takes B off, nobody else");
  assert.ok(h.calls.includes(`after:records:${B.address},${R.address}`));
  // A pending owed move is another removal: a press of B's does not take it over, and never runs as "nobody named".
  const press = harness({ readCoOwners: async () => [A.address, B.address] });
  press.setPending({ v: 1, parent: PARENT, going: [], owed: [R.address], gen: 1, secret: S_FLIP, prevRing: RING0, phase: "copying" });
  await (await rotateOnRemoval(press.steps, [B.address])).finishing;
  assert.ok(!press.calls.includes(`adopt:gen1:${S_FLIP}`), "a new secret: not the owed move's");
  assert.ok(press.calls.includes(`after:records:${B.address},${R.address}`));
});

test("T1.5 planned again with more owed (another plain removal since): the lock-out follows the chain, only the new key's record read", async () => {
  const C = passkey(4);
  const asked: string[][] = [];
  const h = harness({
    readCoOwners: async () => [A.address, B.address],
    fetchRing: async () => ringNaming(A, B, R, C),
    grantNoncesOf: async (keys) => (asked.push([...keys]), Object.fromEntries(keys.map((k) => [k, "0x02"]))),
  });
  const saved: PendingRotation[] = [];
  const save = h.steps.savePending;
  h.steps.savePending = async (p) => (saved.push(p), save(p));
  h.setPending({ v: 1, parent: PARENT, going: [], owed: [R.address], gen: 1, secret: S_FLIP, prevRing: RING0, phase: "copying", grantNonces: { [R.address]: "0x01" } });
  await (await finishOwedRemoval(h.steps)).finishing;
  assert.deepEqual(asked, [[C.address]], "R's record was read at the first planning");
  assert.deepEqual([...saved[0]!.owed!].sort(), [R.address, C.address].sort());
  assert.deepEqual(saved[0]!.grantNonces, { [R.address]: "0x01", [C.address]: "0x02" });
  assert.ok(h.calls.includes(`adopt:gen1:${S_FLIP}`), "still the same move");
  const records = h.calls.find((c) => c.startsWith("after:records:"))!;
  assert.deepEqual(records.slice("after:records:".length).split(",").sort(), [R.address, C.address].sort());
});

test("T1.6 rule 1.5: a passkey taken off while this ran, still in the ring that landed - owed again, never 'removed'", async () => {
  // In the background finish: the end's read lists A only - B came off by a plain removal - and the new ring names A, B.
  const h = harness({ fetchRing: async (ref) => (ref === "b1".repeat(32) ? ringNaming(A, B) : ring0()) });
  let reads = 0;
  h.steps.listedAfterFlip = async () => (reads++, [A.address]);
  const res = await rotateOnRemoval(h.steps, [R.address]);
  // Known before the finish starts, so "removed" is never said and then un-said (Fable PR 3a sign-off S2).
  assert.deepEqual(res.owedAfter, [B.address]);
  assert.equal(res.removed, false);
  const fin = await res.finishing!;
  assert.deepEqual(fin.owedAfter, [B.address], "the end's read is still the final word");
  assert.equal(reads, 2, "one read before the finish, one at its end");
  // Nothing owed: removed from the first result on, still one read each side.
  const clean = harness({ fetchRing: async (ref) => (ref === "b1".repeat(32) ? ringNaming(A, B) : ring0()) });
  clean.steps.listedAfterFlip = async () => [A.address, B.address];
  const ok = await rotateOnRemoval(clean.steps, [R.address]);
  assert.deepEqual(ok.owedAfter, []);
  assert.equal(ok.removed, true);
  assert.deepEqual((await ok.finishing!).owedAfter ?? [], []);
  // With no finish to run: on the result itself.
  const flipped = (listed: string[] | "error", ring: () => Promise<KeyRing>) => {
    const k = harness({ fetchRing: async (ref) => (ref === FLIP_NEXT ? ring() : ring0()) });
    k.steps.listedAfterFlip = async () => listed;
    k.setPending({ v: 1, parent: PARENT, going: [R.address], gen: 1, secret: S_FLIP, prevRing: RING0, nextRing: FLIP_NEXT, phase: "flipped", after: ["organiser"] });
    k.setAnchor(FLIP_NEXT);
    return rotateOnRemoval(k.steps, [], { resume: true });
  };
  const again = await flipped([A.address], () => ringNaming(A, B));
  assert.deepEqual(again.owedAfter, [B.address]);
  assert.equal(again.removed, false);
  const whole = await flipped([A.address, B.address], () => ringNaming(A, B));
  assert.deepEqual(whole.owedAfter, []);
  assert.equal(whole.removed, true);
  // Unread - the list or the ring: said nothing (the doors' read shows the box anyway), never a refusal.
  const unreadList = await flipped("error", () => ringNaming(A, B));
  assert.deepEqual(unreadList.owedAfter, []);
  const unreadRing = await flipped([A.address], async () => {
    throw new Error("gateway down");
  });
  assert.deepEqual(unreadRing.owedAfter, []);
  // A lock-out step left over: no claim either way (the move is not over).
  const k = harness({ fetchRing: async () => ringNaming(A, B), after: { organiser: async () => { throw new Error("rpc"); } } });
  k.steps.listedAfterFlip = async () => [A.address];
  k.setPending({ v: 1, parent: PARENT, going: [R.address], gen: 1, secret: S_FLIP, prevRing: RING0, nextRing: FLIP_NEXT, phase: "flipped", after: ["organiser"] });
  k.setAnchor(FLIP_NEXT);
  const left = await rotateOnRemoval(k.steps, [], { resume: true });
  assert.deepEqual(left.owedAfter, []);
  assert.equal(left.removed, false);
});

// ── "Turn off email sign-in" (5b4b-3 PR 3 Q4, Fable PR 3 consult) ──────────────────────────────────────────────────
// The email sign-in E is listed with no ring entry (it holds no box key). It leaves through the ordinary removal; the
// record only carries what the row was, for the words.

const E = passkey(9);

test("T4.1/T8 'Turn off email sign-in' is a removal like any other: off the list in the flip, every step over it, receipts included", async () => {
  const saved: PendingRotation[] = [];
  const h = harness({ readCoOwners: async () => [A.address, B.address, R.address, E.address] });
  const save = h.steps.savePending;
  h.steps.savePending = async (p) => (saved.push(p), save(p));
  const res = await rotateOnRemoval(h.steps, [E.address], { emailSignIn: true });
  const fin = await res.finishing!;
  assert.deepEqual(saved[0]!.going, [E.address]);
  assert.equal(saved[0]!.owed, undefined, "nothing owed: E never held an entry");
  assert.ok(h.calls.some((c) => c.startsWith(`flip:${E.address}:${RING0}->`)), "the flip takes E off");
  assert.ok(h.calls.includes(`store:gen1:${[A.address, B.address, R.address].sort().join(",")}`), "the passkeys keep their entries");
  for (const st of AFTER_STEPS) assert.ok(h.calls.includes(st === "records" ? `after:records:${E.address}` : `after:${st}`), st);
  assert.equal(res.removed, true);
  assert.deepEqual(fin.unfinished, []);
});

test("T4.5 the record says what the row was, through a reload's resume; an ordinary removal never says it", async () => {
  const saved: PendingRotation[] = [];
  const h = harness({ readCoOwners: async () => [A.address, B.address, R.address, E.address] });
  const save = h.steps.savePending;
  h.steps.savePending = async (p) => (saved.push(p), save(p));
  const res = await rotateOnRemoval(h.steps, [E.address], { emailSignIn: true });
  await res.finishing;
  assert.ok(saved.every((p) => p.emailSignIn === true), "every save keeps it");
  assert.equal(res.emailSignIn, true);
  // Left before its flip (a reload), resumed with nobody named: the words come back from the record.
  const again = harness({ readCoOwners: async () => [A.address, B.address, R.address, E.address] });
  again.setPending({ v: 1, parent: PARENT, going: [E.address], emailSignIn: true, gen: 1, secret: S_FLIP, prevRing: RING0, phase: "copying" });
  const resumed = await rotateOnRemoval(again.steps, [], { resume: true });
  await resumed.finishing;
  assert.equal(resumed.emailSignIn, true);
  // Planned again on that resume - the ring was written again meanwhile (a passkey given keys) and this device took it:
  // the words are kept with the new plan (Fable PR 3a sign-off S3).
  const RING0B = "a9".repeat(32);
  const moved = harness({
    readCoOwners: async () => [A.address, B.address, R.address, E.address],
    chain: { ringRef: RING0B, gen: 0, secrets: [] },
  });
  moved.setAnchor(RING0B);
  moved.setPending({ v: 1, parent: PARENT, going: [E.address], emailSignIn: true, gen: 1, secret: S_FLIP, prevRing: RING0, phase: "copying" });
  const replanned = await rotateOnRemoval(moved.steps, [], { resume: true });
  await replanned.finishing;
  assert.ok(!moved.calls.includes(`adopt:gen1:${S_FLIP}`), "planned again: a new secret");
  assert.ok(moved.calls.some((c) => c.startsWith(`flip:${E.address}:${RING0B}->`)), JSON.stringify(moved.calls));
  assert.equal(replanned.emailSignIn, true);
  // A lock-out step left over (no finish starts): the result still says what went - "isn't fully off yet".
  const stuck = harness({
    readCoOwners: async () => [A.address, B.address, R.address, E.address],
    after: { organiser: async () => { throw new Error("rpc"); } },
  });
  const left = await rotateOnRemoval(stuck.steps, [E.address], { emailSignIn: true });
  assert.equal(left.finishing, null);
  assert.equal(left.removed, false);
  assert.equal(left.emailSignIn, true);
  // A plain removal, and an ordinary removal of the same key: no email words.
  const plain = await rotateOnRemoval(harness().steps, [R.address]);
  await plain.finishing;
  assert.equal(plain.emailSignIn, undefined);
  const unlabelled = harness({ readCoOwners: async () => [A.address, B.address, R.address, E.address] });
  const u = await rotateOnRemoval(unlabelled.steps, [E.address]);
  await u.finishing;
  assert.equal(u.emailSignIn, undefined);
});

test("T4.5 rule 4.5: turning email sign-in off while a passkey is owed finishes that too - one move, both locked out", async () => {
  // R taken off by a plain removal (its entry kept): owed. E goes now: the new ring drops R's entry as well.
  const h = harness({ readCoOwners: async () => [A.address, B.address, E.address] });
  const res = await rotateOnRemoval(h.steps, [E.address], { emailSignIn: true });
  await res.finishing;
  assert.ok(h.calls.includes(`store:gen1:${[A.address, B.address].sort().join(",")}`));
  assert.ok(h.calls.includes(`after:records:${E.address},${R.address}`), "both keys' steps run");
  assert.equal(res.emailSignIn, true);
});

// ── A recovery code on the account (two doors PR 3) ──

test("T2.4 removing a passkey with a recovery code on the account: the new ring has the code's entry, which opens to the new secret and gives the seed back", async () => {
  const keys = recoveryCodeDoorKeys(newRecoveryCode().bytes);
  const privateKey = hex(keys.ownerKey);
  const address = new Wallet(privateKey).address.toLowerCase();
  const code = await memberOf(PARENT, { address, privateKey, boxSeed: keys.boxSeed });
  const secretBytes = (h: string) => Uint8Array.from(Buffer.from(h.slice(2), "hex"));
  const before = await buildKeyRing({ parent: PARENT, gen: 0, prev: NO_RING, secret: secretBytes(SEED), prior: [], members: [await memberOf(PARENT, A), await memberOf(PARENT, R), code] });
  let after: KeyRing | null = null;
  const h = harness({
    readCoOwners: async () => [A.address, R.address, address],
    fetchRing: async () => before,
    storeRing: async (a) => {
      after = await buildKeyRing({ parent: PARENT, gen: a.gen, prev: `0x${a.prevRing}`, secret: secretBytes(a.secret), prior: [secretBytes(SEED)], members: a.members });
      return "b1".repeat(32);
    },
  });
  const res = await rotateToEnd(h.steps, [R.address]);
  assert.equal(res.removed, true);
  assert.deepEqual(res.keyless, [], "the code is not left without the keys");
  assert.deepEqual(after!.entries.map((e) => e.statement.coOwner).sort(), [A.address, address].sort());
  const opened = await openKeyRing(after!, { expectedParent: PARENT, coOwner: address, boxSecretKey: passkeyBoxKeypairFromSeed(keys.boxSeed).secretKey });
  assert.equal(opened.gen, 1);
  assert.equal(hex(opened.secret), "0x" + "5e".repeat(32), "S1");
  assert.equal(hex(opened.prior[0]!), SEED, "S0, for everything sealed before");
});

test("a recovery code's removal carries its words to the box, the done screen and a resume - and they decide nothing", async () => {
  const h = harness({ flip: async () => Promise.reject(new Error("rpc down")) });
  await assert.rejects(rotateOnRemoval(h.steps, [R.address], { code: true }));
  assert.equal(h.pending!.code, true);
  h.steps.flip = harness().steps.flip;
  const res = await rotateOnRemoval(h.steps, [], { resume: true });
  assert.equal(res.code, true);
  assert.equal(res.removed, true);
  await res.finishing;
  const plain = await rotateOnRemoval(harness().steps, [R.address]);
  assert.equal(plain.code, undefined);
  await plain.finishing;
});
