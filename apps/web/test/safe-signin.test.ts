/**
 * Phase 5b3: the Safe stack's sign-in decisions (Fable 5b3 consult, C1-C4, C6, C10-C11; tests 1-16, 22,
 * 27-30). Pure: every read is injected, nothing here writes. The store acts on the verdict.
 *
 *   Resolver (C1): a binding for this key -> that account; else an "added" handle -> the envelope,
 *   required; else (main handle) -> the key's own counterfactual. A main handle never reads the envelope.
 *   Standing (C3): classified from the one state read, bounded, and a "not an owner" answer confirmed at
 *   a higher block before anyone is told "removed".
 *   Record (C2): a v2 record naming another account wins over "not set up" and "couldn't fetch".
 *   Background (C4): removal = deployed AND the key not listed, at two rising blocks with fresh
 *   timestamps; anything else does nothing.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import type { SafeAccountState } from "@woco/shared/safe/account-state";
import { safeAccountAddress } from "@woco/shared/safe/account";
import { PASSKEY_RECORD_V2, passkeyRecordCommit } from "@woco/shared/auth/passkey-record";
import { SafeShapeError } from "@woco/shared/safe/owner-read";
import { SAFE_ACCOUNT_CHAIN_ID } from "@woco/shared/safe/stack";
import type { ContentFeedResult } from "../src/lib/swarm/content-feed.js";
import { credentialIdBytes } from "../src/lib/auth/passkey-record.js";
import { readAccount, SafeOpRefusedError, SafeReadError } from "../src/lib/auth/safe-account.js";
import type { SafePortabilityRead } from "../src/lib/auth/safe-portability.js";
import {
  classifySafeStanding,
  decideSafeEmailSignIn,
  decideSafePasskeySignIn,
  maySafeDerivePasskeySeed,
  readSafeStanding,
  safeRemovalEvidence,
  safeRestoreValid,
  safeSignInRefusalMessage,
  safeStandingDecision,
  SafeBackgroundCheck,
  signInStanding,
  SAFE_BACKGROUND_FRESH_SECS,
  SAFE_BACKGROUND_THROTTLE_MS,
  SAFE_SIGNIN_REFUSALS,
  type SafeKeyStanding,
  type SafePasskeySignInDeps,
  type SafePasskeySignInInput,
  type SafeStanding,
} from "../src/lib/auth/safe-signin.js";

const KEY = `0x${"a1".repeat(20)}`;
const OWN = safeAccountAddress(KEY);
const CARRIED = `0x${"c2".repeat(20)}`;
const ELSEWHERE = `0x${"e3".repeat(20)}`;
const OTHER_KEY = `0x${"b4".repeat(20)}`;
const SEED = `0x${"5e".repeat(32)}`;
const CRED = "AQIDBAUGBwgJCgsMDQ4PEA";
const ID = credentialIdBytes(CRED);
const NOW = 1_800_000_000;

function state(over: Partial<SafeAccountState> = {}): SafeAccountState {
  return {
    chainId: SAFE_ACCOUNT_CHAIN_ID,
    block: 100,
    timestamp: NOW,
    deployed: true,
    owners: [KEY],
    threshold: 1,
    modules: [],
    moduleNext: `0x${"0".repeat(39)}1`,
    fallbackHandler: `0x${"0".repeat(64)}`,
    guard: `0x${"0".repeat(64)}`,
    singleton: `0x${"0".repeat(64)}`,
    nonce: 0n,
    ring: null,
    ...over,
  };
}

const found = (value: unknown): ContentFeedResult<unknown> => ({ status: "found", value, version: 0, scanClean: true });
const v2record = (account: string, kind: "main" | "added" | "backup" = "main") =>
  found({ v: 2, kind, commit: passkeyRecordCommit(account, ID, PASSKEY_RECORD_V2) });
const ABSENT: ContentFeedResult<unknown> = { status: "absent" };
const at = (standing: SafeKeyStanding): SafeStanding => ({ standing, state: null });

// ── Classifier (C3a) ───────────────────────────────────────────────────────

test("classify: owner, counterfactual, not an owner, threshold, undeployed foreign, not ours, unread", () => {
  const c = (r: Parameters<typeof classifySafeStanding>[0], account = OWN) => classifySafeStanding(r, account, KEY).standing;
  assert.equal(c({ state: state() }), "owner");
  assert.equal(c({ state: state({ owners: [OTHER_KEY, KEY.toUpperCase().replace("0X", "0x")] }) }), "owner", "case never decides");
  assert.equal(c({ state: state({ deployed: false, owners: [], threshold: 0 }) }), "counterfactual");
  assert.equal(c({ state: state({ deployed: false, owners: [], threshold: 0 }) }, CARRIED), "undeployed-foreign");
  assert.equal(c({ state: state({ owners: [OTHER_KEY] }) }), "not-owner");
  assert.equal(c({ state: state({ owners: [OTHER_KEY], threshold: 2 }) }), "not-owner", "not listed is removal, whatever the threshold");
  assert.equal(c({ state: state({ owners: [KEY, OTHER_KEY], threshold: 2 }) }), "threshold", "listed at threshold 2 is never 'removed'");
  assert.equal(c({ error: new SafeOpRefusedError("not ours", "shape") }), "not-ours");
  assert.equal(c({ error: new SafeReadError("down") }), "unread");
  assert.equal(c({ error: new Error("anything") }), "unread");
});

test("classify: readAccount's own refusals land where they should (shape -> not ours; behind the floor -> unread)", async () => {
  const marks = { floor: () => 50, raiseFloor() {}, seenDeployed: () => false, markDeployed() {} };
  const env = (r: () => Promise<SafeAccountState>) => ({ readState: r, marks }) as unknown as Parameters<typeof readAccount>[0];
  const shape = await readSafeStanding((a, m) => readAccount(env(() => Promise.reject(new SafeShapeError("x"))), a, m), OWN, KEY);
  assert.equal(shape.standing, "not-ours");
  const behind = await readSafeStanding((a, m) => readAccount(env(async () => state({ block: 40 })), a, m), OWN, KEY);
  assert.equal(behind.standing, "unread");
});

// ── Bounded read and confirmation (C3b, C3c) ───────────────────────────────

test("6: the sign-in read gives up inside its budget when an endpoint hangs", async () => {
  const t0 = Date.now();
  const r = await readSafeStanding(() => new Promise<SafeAccountState>(() => {}), OWN, KEY, { budgetMs: 60 });
  assert.equal(r.standing, "unread");
  assert.ok(Date.now() - t0 < 1_000);
});

test("10: one 'not an owner' answer followed by 'owner' at a higher block commits (a replica behind an add)", async () => {
  const asked: Array<number | undefined> = [];
  const answers = [state({ owners: [OTHER_KEY], block: 100 }), state({ block: 101 })];
  const r = await signInStanding(async (_a, minBlock) => (asked.push(minBlock), answers.shift()!), CARRIED, KEY, { sleep: async () => {} });
  assert.equal(r.standing, "owner");
  assert.deepEqual(asked, [undefined, 101], "the confirming read asks for a higher block");
});

test("confirm: 'not an owner' twice is confirmed; an unread or behind confirm is retried within its budget, then unread", async () => {
  const twice = [state({ owners: [OTHER_KEY], block: 100 }), state({ owners: [OTHER_KEY], block: 102 })];
  assert.equal((await signInStanding(async () => twice.shift()!, OWN, KEY, { sleep: async () => {} })).standing, "not-owner");

  let n = 0;
  const lagging = await signInStanding(
    async () => {
      n++;
      if (n === 1) return state({ owners: [OTHER_KEY], block: 100 });
      if (n < 4) throw new SafeReadError("read at 100 is behind 101");
      return state({ owners: [OTHER_KEY], block: 101 });
    },
    OWN,
    KEY,
    { sleep: async () => {}, confirmBudgetMs: 5_000 },
  );
  assert.equal(lagging.standing, "not-owner");
  assert.equal(n, 4);

  const never = await signInStanding(
    async (_a, minBlock) => {
      if (minBlock === undefined) return state({ owners: [OTHER_KEY], block: 100 });
      throw new SafeReadError("behind");
    },
    OWN,
    KEY,
    { confirmBudgetMs: 30, pollMs: 5 },
  );
  assert.equal(never.standing, "unread", "one unconfirmed 'not an owner' is not a removal");
});

test("only 'not an owner' is confirmed: every other answer is taken as it is", async () => {
  for (const s of [state(), state({ owners: [KEY, OTHER_KEY], threshold: 2 }), state({ deployed: false, owners: [], threshold: 0 })]) {
    let reads = 0;
    await signInStanding(async () => (reads++, s), OWN, KEY, { sleep: async () => {} });
    assert.equal(reads, 1);
  }
});

// ── The table (C3) ─────────────────────────────────────────────────────────

test("the sign-in table, row by row", () => {
  const d = (source: "own" | "bound" | "envelope", standing: SafeKeyStanding) => safeStandingDecision(source, standing);
  const commit = (checkSoon: boolean) => ({ commit: true, checkSoon });
  const refuse = (refusal: string) => ({ commit: false, refusal });

  assert.deepEqual(d("own", "owner"), commit(false));
  assert.deepEqual(d("bound", "owner"), commit(false));
  assert.deepEqual(d("envelope", "owner"), commit(false));
  assert.deepEqual(d("own", "counterfactual"), commit(false));
  assert.deepEqual(d("envelope", "counterfactual"), refuse("not-ready"));

  assert.deepEqual(d("own", "not-owner"), refuse("removed"));
  assert.deepEqual(d("bound", "not-owner"), refuse("removed"));
  assert.deepEqual(d("envelope", "not-owner"), refuse("removed-or-unfinished"));

  for (const s of ["own", "bound", "envelope"] as const) {
    assert.deepEqual(d(s, "threshold"), refuse("threshold"));
    assert.deepEqual(d(s, "not-ours"), refuse("not-ours"));
  }
  assert.deepEqual(d("bound", "undeployed-foreign"), commit(true), "the seen-deployed mark makes it a lagging replica");
  assert.deepEqual(d("envelope", "undeployed-foreign"), refuse("not-ready"));

  assert.deepEqual(d("own", "unread"), commit(true));
  assert.deepEqual(d("bound", "unread"), commit(true), "Fable: bound + unread commits; the background check decides");
  assert.deepEqual(d("envelope", "unread"), refuse("couldnt-check"));
});

test("every refusal this module words reads as plain words: no hex, no em dash, no PRF or chain jargon", () => {
  assert.deepEqual(
    [...SAFE_SIGNIN_REFUSALS].sort(),
    ["couldnt-check", "couldnt-fetch", "not-ours", "not-ready", "not-set-up", "removed-or-unfinished", "threshold"],
    "removed and the record refusals are worded by the store's existing errors",
  );
  for (const r of SAFE_SIGNIN_REFUSALS) {
    const m = safeSignInRefusalMessage(r);
    assert.ok(m.length > 10, r);
    assert.doesNotMatch(m, /0x|—|PRF|owner|threshold|counterfactual|Safe|chain|RPC/i, r);
  }
  assert.match(safeSignInRefusalMessage("removed-or-unfinished"), /removed/);
  assert.match(safeSignInRefusalMessage("removed-or-unfinished"), /didn't finish/);
});

// ── The passkey sign-in (C1, C2, C10) ──────────────────────────────────────

interface Calls {
  envelope: number;
  standing: Array<[string, string]>;
  record: number;
  locked: string[];
  binding: number;
}

function deps(over: Partial<{
  binding: string | null;
  envelope: SafePortabilityRead;
  standing: SafeKeyStanding | ((account: string) => SafeKeyStanding);
  record: ContentFeedResult<unknown> | Error;
  /** What the full read finds, where it differs from the quick one. */
  thorough: ContentFeedResult<unknown> | Error;
  locked: string | null;
}> = {}): { deps: SafePasskeySignInDeps; calls: Calls } {
  const calls: Calls = { envelope: 0, standing: [], record: 0, locked: [], binding: 0 };
  return {
    calls,
    deps: {
      binding: async () => (calls.binding++, over.binding ?? null),
      readEnvelope: async () => (calls.envelope++, over.envelope ?? { status: "absent" }),
      readStanding: async (account, key) => {
        calls.standing.push([account, key]);
        const s = over.standing ?? "owner";
        return at(typeof s === "function" ? s(account) : s);
      },
      readRecord: async (thorough) => {
        calls.record++;
        const r = (thorough ? over.thorough : undefined) ?? over.record ?? ABSENT;
        if (r instanceof Error) throw r;
        return r;
      },
      openLockedSeed: async (account) => (calls.locked.push(account), "locked" in over ? over.locked! : SEED),
    },
  };
}

const signIn = (over: Partial<SafePasskeySignInInput> = {}): SafePasskeySignInInput => ({
  mode: "sign-in",
  key: KEY,
  handleKind: null,
  credentialId: CRED,
  attachment: "platform",
  pendingRecord: null,
  ...over,
});

const envelopeFor = (account: string, identitySeed = SEED): SafePortabilityRead => ({
  status: "found",
  value: { account, identitySeed, chainId: SAFE_ACCOUNT_CHAIN_ID },
});

test("1: create commits its own counterfactual with no chain read and no record read", async () => {
  const { deps: d, calls } = deps();
  const v = await decideSafePasskeySignIn(signIn({ mode: "create" }), d);
  assert.deepEqual(v, { commit: true, account: OWN, source: "own", standing: "counterfactual", ownerBlock: null, seed: { from: "own" }, storeBinding: false, storeLockedSeed: false, checkSoon: false });
  assert.deepEqual(calls, { envelope: 0, standing: [], record: 0, locked: [], binding: 0 });
});

test("2: a main-handle passkey with no binding never reads the envelope", async () => {
  const { deps: d, calls } = deps();
  const v = await decideSafePasskeySignIn(signIn(), d);
  assert.equal(v.commit && v.account, OWN);
  assert.equal(calls.envelope, 0);
  assert.deepEqual(calls.standing, [[OWN, KEY]]);
});

test("3: own counterfactual: undeployed commits; deployed owner commits; deployed and not an owner refuses as removed", async () => {
  for (const [standing, expect] of [
    ["counterfactual", true],
    ["owner", true],
    ["not-owner", false],
  ] as const) {
    const v = await decideSafePasskeySignIn(signIn(), deps({ standing }).deps);
    assert.equal(v.commit, expect, standing);
    if (v.commit) assert.deepEqual(v.seed, { from: "own" });
    else assert.deepEqual(v, { commit: false, refusal: "removed", dropBinding: false });
  }
});

test("4: threshold 2 with the key listed refuses with the threshold words and forgets nothing", async () => {
  for (const binding of [null, CARRIED]) {
    const v = await decideSafePasskeySignIn(signIn(), deps({ standing: "threshold", binding }).deps);
    assert.deepEqual(v, { commit: false, refusal: "threshold", dropBinding: false });
  }
});

test("5: own counterfactual with no RPC answer commits and asks for the background check at once", async () => {
  const v = await decideSafePasskeySignIn(signIn(), deps({ standing: "unread" }).deps);
  assert.ok(v.commit);
  assert.equal(v.checkSoon, true);
  assert.equal(v.storeBinding, false);
});

test("7: an added passkey with no binding and no envelope is refused; unreadable says couldn't fetch; neither opens its own counterfactual", async () => {
  const cases: Array<[SafePortabilityRead, string]> = [
    [{ status: "absent" }, "not-set-up"],
    [{ status: "unreadable", reason: "x" }, "couldnt-fetch"],
    [{ status: "unusable", reason: "another chain" }, "couldnt-fetch"],
  ];
  for (const [envelope, refusal] of cases) {
    const { deps: d, calls } = deps({ envelope });
    const v = await decideSafePasskeySignIn(signIn({ handleKind: "added" }), d);
    assert.deepEqual(v, { commit: false, refusal, dropBinding: false });
    assert.deepEqual(calls.standing, [], "no account was read: none was named");
  }
});

test("8: envelope-named account: owner commits and only then writes the binding and the locked seed, naming the block it was listed at", async () => {
  const { deps: d, calls } = deps({ envelope: envelopeFor(CARRIED) });
  const listed = d.readStanding;
  d.readStanding = async (account, key) => ({ ...(await listed(account, key)), state: state({ block: 777 }) });
  const v = await decideSafePasskeySignIn(signIn({ handleKind: "added" }), d);
  assert.deepEqual(v, {
    commit: true,
    account: CARRIED,
    source: "envelope",
    standing: "owner",
    ownerBlock: 777,
    seed: { from: "envelope", identitySeed: SEED },
    storeBinding: true,
    storeLockedSeed: true,
    checkSoon: false,
  });
  assert.deepEqual(calls.standing, [[CARRIED, KEY]]);
  // Any other committed standing names no block: nothing was listed.
  const unread = deps({ binding: CARRIED, standing: "unread" });
  unread.deps.readStanding = async () => ({ standing: "unread", state: state({ block: 778 }) });
  const u = await decideSafePasskeySignIn(signIn(), unread.deps);
  assert.ok(u.commit && u.ownerBlock === null);
});

test("9: envelope-named account: undeployed, not an owner, or unread each refuse and store nothing", async () => {
  for (const [standing, refusal] of [
    ["undeployed-foreign", "not-ready"],
    ["counterfactual", "not-ready"],
    ["not-owner", "removed-or-unfinished"],
    ["unread", "couldnt-check"],
    ["threshold", "threshold"],
    ["not-ours", "not-ours"],
  ] as const) {
    const v = await decideSafePasskeySignIn(signIn({ handleKind: "added" }), deps({ envelope: envelopeFor(CARRIED), standing }).deps);
    assert.deepEqual(v, { commit: false, refusal, dropBinding: false }, standing);
  }
});

test("11: a binding wins over a main handle (the upgrading device) and over an added handle's envelope", async () => {
  for (const handleKind of [null, "added"] as const) {
    const { deps: d, calls } = deps({ binding: CARRIED, envelope: envelopeFor(ELSEWHERE) });
    const v = await decideSafePasskeySignIn(signIn({ handleKind }), d);
    assert.ok(v.commit);
    assert.equal(v.account, CARRIED);
    assert.equal(v.source, "bound");
    assert.deepEqual(v.seed, { from: "locked", identitySeed: SEED });
    assert.equal(v.storeBinding, false);
    assert.equal(calls.envelope, 0, "the locked copy is here: no envelope read");
    assert.deepEqual(calls.locked, [CARRIED]);
  }
});

test("12: a bound account with no RPC answer commits; a missing locked copy falls back to the envelope; one naming another account refuses and drops the binding", async () => {
  const unread = await decideSafePasskeySignIn(signIn(), deps({ binding: CARRIED, standing: "unread" }).deps);
  assert.ok(unread.commit);
  assert.equal(unread.checkSoon, true);

  const healed = await decideSafePasskeySignIn(signIn(), deps({ binding: CARRIED, locked: null, envelope: envelopeFor(CARRIED) }).deps);
  assert.ok(healed.commit);
  assert.deepEqual(healed.seed, { from: "envelope", identitySeed: SEED });
  assert.equal(healed.storeLockedSeed, true, "the chain listed the key: the copy is put back");
  assert.equal(healed.storeBinding, false, "the binding is already there");

  const healedUnread = await decideSafePasskeySignIn(signIn(), deps({ binding: CARRIED, locked: null, envelope: envelopeFor(CARRIED), standing: "unread" }).deps);
  assert.ok(healedUnread.commit);
  assert.equal(healedUnread.storeLockedSeed, false, "nothing stored on an unread answer");

  const other = await decideSafePasskeySignIn(signIn(), deps({ binding: CARRIED, locked: null, envelope: envelopeFor(ELSEWHERE) }).deps);
  assert.deepEqual(other, { commit: false, refusal: "couldnt-fetch", dropBinding: true });

  for (const [envelope, refusal] of [
    [{ status: "absent" }, "not-set-up"],
    [{ status: "unreadable", reason: "x" }, "couldnt-fetch"],
  ] as const) {
    const v = await decideSafePasskeySignIn(signIn(), deps({ binding: CARRIED, locked: null, envelope }).deps);
    assert.deepEqual(v, { commit: false, refusal, dropBinding: false });
  }
});

test("a removed bound passkey is refused before its seed is looked at", async () => {
  const { deps: d, calls } = deps({ binding: CARRIED, standing: "not-owner" });
  assert.deepEqual(await decideSafePasskeySignIn(signIn(), d), { commit: false, refusal: "removed", dropBinding: false });
  assert.deepEqual(calls.locked, []);
  assert.equal(calls.envelope, 0);
});

// ── Records under Safe (C2; tests 15-16) ───────────────────────────────────

test("15: a record naming another account refuses, and wins over removed; with no account only an absent envelope over QR is a mismatch", async () => {
  const mismatch = { commit: false, refusal: "record-mismatch", dropBinding: false };
  const refused = (refusal: string) => ({ commit: false, refusal, dropBinding: false });
  // The QR-code PRF fault: a main handle resolves to a wrong key's own account; the record names the real one.
  assert.deepEqual(await decideSafePasskeySignIn(signIn(), deps({ record: v2record(CARRIED) }).deps), mismatch);
  // An added passkey whose envelope this PRF answer cannot find, given over QR: the record says it belongs somewhere.
  const qr = signIn({ handleKind: "added", attachment: "cross-platform" });
  assert.deepEqual(await decideSafePasskeySignIn(qr, deps({ record: v2record(CARRIED, "added") }).deps), mismatch);
  // On this device's own authenticator the PRF answer is right: absent = not set up, unreadable = try again.
  const here = signIn({ handleKind: "added" });
  assert.deepEqual(await decideSafePasskeySignIn(here, deps({ record: v2record(CARRIED, "added") }).deps), refused("not-set-up"));
  const unreadable: SafePortabilityRead = { status: "unreadable", reason: "x" };
  assert.deepEqual(await decideSafePasskeySignIn(here, deps({ record: v2record(CARRIED, "added"), envelope: unreadable }).deps), refused("couldnt-fetch"));
  assert.deepEqual(await decideSafePasskeySignIn(qr, deps({ record: v2record(CARRIED, "added"), envelope: unreadable }).deps), refused("couldnt-fetch"));
  assert.deepEqual(await decideSafePasskeySignIn(signIn(), deps({ record: v2record(CARRIED), standing: "not-owner" }).deps), mismatch);
  // The record matching the resolved account changes nothing.
  assert.ok((await decideSafePasskeySignIn(signIn(), deps({ record: v2record(OWN) }).deps)).commit);
  assert.ok((await decideSafePasskeySignIn(signIn({ handleKind: "added" }), deps({ record: v2record(CARRIED, "added"), envelope: envelopeFor(CARRIED) }).deps)).commit);
});

test("a v1 (Kernel) record is never read as a Safe one: it neither confirms nor refuses", async () => {
  const v1 = found({ v: 1, kind: "main", commit: `0x${"11".repeat(32)}` });
  assert.ok((await decideSafePasskeySignIn(signIn(), deps({ record: v1 }).deps)).commit, "platform: an unknown format proceeds");
  assert.deepEqual(await decideSafePasskeySignIn(signIn({ attachment: "cross-platform" }), deps({ record: v1 }).deps), {
    commit: false,
    refusal: "record-other-device",
    dropBinding: false,
  });
});

test("16: cross-platform needs a match or this device's pending record; a backup refuses however it answered", async () => {
  const xp = signIn({ attachment: "cross-platform" });
  assert.ok((await decideSafePasskeySignIn(xp, deps({ record: v2record(OWN) }).deps)).commit);
  assert.deepEqual(await decideSafePasskeySignIn(xp, deps({ record: ABSENT }).deps), { commit: false, refusal: "record-other-device", dropBinding: false });
  assert.deepEqual(await decideSafePasskeySignIn(xp, deps({ record: new Error("net") }).deps), { commit: false, refusal: "record-unreadable", dropBinding: false });
  assert.deepEqual(await decideSafePasskeySignIn(xp, deps({ record: { status: "unavailable", reason: "x" } }).deps), {
    commit: false,
    refusal: "record-unreadable",
    dropBinding: false,
  });
  assert.ok((await decideSafePasskeySignIn({ ...xp, pendingRecord: { credentialId: CRED, parent: OWN } }, deps({ record: ABSENT }).deps)).commit);
  assert.deepEqual(await decideSafePasskeySignIn({ ...xp, pendingRecord: { credentialId: CRED, parent: CARRIED } }, deps({ record: ABSENT }).deps), {
    commit: false,
    refusal: "record-other-device",
    dropBinding: false,
  });
  for (const attachment of ["platform", "cross-platform", null] as const) {
    assert.deepEqual(await decideSafePasskeySignIn(signIn({ attachment }), deps({ record: v2record(OWN, "backup") }).deps), {
      commit: false,
      refusal: "record-backup",
      dropBinding: false,
    });
  }
  // Platform: absent or unreadable proceeds (an outage never locks anyone out).
  assert.ok((await decideSafePasskeySignIn(signIn(), deps({ record: new Error("net") }).deps)).commit);
});

test("T5.4: 'no record' is read again in full before a sign-in opens an account the chain does not name this key on", async () => {
  // The passkey now gives another secret: another key, whose own account nobody made. Its record says so.
  const elsewhere = v2record(CARRIED, "main");
  for (const standing of ["counterfactual", "unread"] as const) {
    const d = deps({ standing, record: ABSENT, thorough: elsewhere });
    assert.deepEqual(await decideSafePasskeySignIn(signIn(), d.deps), { commit: false, refusal: "record-mismatch", dropBinding: false }, standing);
    assert.equal(d.calls.record, 2);
    // Nothing there in full either: a real new account.
    assert.ok((await decideSafePasskeySignIn(signIn(), deps({ standing, record: ABSENT, thorough: ABSENT }).deps)).commit);
    // No answer in full: nothing has confirmed the quick "no record", so the empty account is not opened on it.
    for (const thorough of [new Error("net"), { status: "unavailable", reason: "gateway" } as const]) {
      const v = await decideSafePasskeySignIn(signIn(), deps({ standing, record: ABSENT, thorough }).deps);
      assert.deepEqual(v, { commit: false, refusal: "record-unreadable", dropBinding: false }, standing);
    }
  }
  // The chain lists the key: there is nothing left to doubt. And one read is enough where it was full already, where it
  // failed (not "absent"), and where this device made the account and has not written the record yet.
  const own = { credentialId: CRED, parent: OWN };
  for (const [input, over] of [
    [{}, { standing: "owner", record: ABSENT }],
    [{ attachment: "cross-platform", pendingRecord: own }, { standing: "counterfactual", record: ABSENT }],
    [{}, { standing: "counterfactual", record: new Error("net") }],
    [{ pendingRecord: own }, { standing: "counterfactual", record: ABSENT }],
  ] as const) {
    const d = deps({ ...over, thorough: elsewhere });
    assert.ok((await decideSafePasskeySignIn(signIn(input), d.deps)).commit);
    assert.equal(d.calls.record, 1);
  }
});

test("the record read starts with the sign-in, not after the chain read", async () => {
  const order: string[] = [];
  const { deps: d } = deps();
  const v = await decideSafePasskeySignIn(signIn(), {
    ...d,
    readRecord: async () => (order.push("record"), ABSENT),
    readStanding: async () => (order.push("standing"), at("owner")),
  });
  assert.ok(v.commit);
  assert.deepEqual(order, ["record", "standing"]);
});

// ── Email (C3 for email; tests 19-20 at the decision level) ────────────────

test("email: its own counterfactual, read and confirmed like a passkey's; not an owner = removed, like a passkey (9b)", async () => {
  const read = (standing: SafeKeyStanding) => async (account: string, key: string) => {
    assert.equal(account, OWN);
    assert.equal(key, KEY);
    return at(standing);
  };
  assert.deepEqual(await decideSafeEmailSignIn({ key: KEY }, { readStanding: read("owner") }), { commit: true, account: OWN, standing: "owner", checkSoon: false });
  assert.deepEqual(await decideSafeEmailSignIn({ key: KEY }, { readStanding: read("counterfactual") }), {
    commit: true,
    account: OWN,
    standing: "counterfactual",
    checkSoon: false,
  });
  assert.deepEqual(await decideSafeEmailSignIn({ key: KEY }, { readStanding: read("unread") }), { commit: true, account: OWN, standing: "unread", checkSoon: true });
  // A key off the account is refused the same whatever it is (5b4b-3 PR 3 rule 9b): never an email-only answer.
  assert.deepEqual(await decideSafeEmailSignIn({ key: KEY }, { readStanding: read("not-owner") }), { commit: false, refusal: "removed" });
  assert.deepEqual(await decideSafeEmailSignIn({ key: KEY }, { readStanding: read("threshold") }), { commit: false, refusal: "threshold" });
  assert.deepEqual(await decideSafeEmailSignIn({ key: KEY }, { readStanding: read("not-ours") }), { commit: false, refusal: "not-ours" });
});

// ── Seeds (C6; test 22) and restore (C11; test 27) ─────────────────────────

test("22: a seed is derived from a passkey only for the account that passkey made", () => {
  assert.equal(maySafeDerivePasskeySeed(KEY, OWN), true);
  assert.equal(maySafeDerivePasskeySeed(KEY.toUpperCase().replace("0X", "0x"), OWN.toUpperCase().replace("0X", "0x")), true);
  assert.equal(maySafeDerivePasskeySeed(KEY, CARRIED), false, "a carried passkey's own seed is another account's");
  assert.equal(maySafeDerivePasskeySeed(OTHER_KEY, OWN), false);
});

test("27: restore keeps only a parent the key made, or the one this key is bound to", () => {
  assert.equal(safeRestoreValid({ kind: "email", parent: OWN, seedAddr: KEY, binding: null }), true);
  assert.equal(safeRestoreValid({ kind: "email", parent: CARRIED, seedAddr: KEY, binding: CARRIED }), false, "an email key has no binding");
  assert.equal(safeRestoreValid({ kind: "passkey", parent: OWN, seedAddr: KEY, binding: null }), true);
  assert.equal(safeRestoreValid({ kind: "passkey", parent: CARRIED, seedAddr: KEY, binding: CARRIED.toUpperCase().replace("0X", "0x") }), true);
  assert.equal(safeRestoreValid({ kind: "passkey", parent: CARRIED, seedAddr: KEY, binding: null }), false);
  assert.equal(safeRestoreValid({ kind: "passkey", parent: CARRIED, seedAddr: KEY, binding: ELSEWHERE }), false);
  assert.equal(safeRestoreValid({ kind: "passkey", parent: OWN, seedAddr: null, binding: null }), false, "no key, nothing to check against");
});

// ── Background (C4; tests 28-30) ───────────────────────────────────────────

const removed = (block: number, timestamp = NOW) => state({ owners: [OTHER_KEY], block, timestamp });

test("28: removal evidence = deployed and not listed at two rising blocks, both fresh", () => {
  assert.equal(safeRemovalEvidence(removed(100), removed(101), KEY, NOW), true);
  assert.equal(safeRemovalEvidence(removed(100), removed(101, NOW - SAFE_BACKGROUND_FRESH_SECS), KEY, NOW), true, "the edge is fresh");
});

test("29: same block twice, a stale timestamp, threshold 2, listed, undeployed - each is not evidence", () => {
  assert.equal(safeRemovalEvidence(removed(100), removed(100), KEY, NOW), false, "same block");
  assert.equal(safeRemovalEvidence(removed(101), removed(100), KEY, NOW), false, "falling block");
  assert.equal(safeRemovalEvidence(removed(100, NOW - SAFE_BACKGROUND_FRESH_SECS - 1), removed(101), KEY, NOW), false, "stale first");
  assert.equal(safeRemovalEvidence(removed(100), removed(101, NOW + SAFE_BACKGROUND_FRESH_SECS + 1), KEY, NOW), false, "a device clock far behind");
  assert.equal(safeRemovalEvidence(removed(100), state({ block: 101, owners: [KEY, OTHER_KEY], threshold: 2 }), KEY, NOW), false, "listed at threshold 2");
  assert.equal(safeRemovalEvidence(removed(100), state({ block: 101 }), KEY, NOW), false, "listed again");
  assert.equal(safeRemovalEvidence(removed(100), state({ block: 101, deployed: false, owners: [], threshold: 0 }), KEY, NOW), false, "no code");
});

function backgroundRig(answers: Array<SafeAccountState | Error>, over: { same?: () => boolean; onRead?: (n: number) => void } = {}) {
  const asked: Array<number | undefined> = [];
  const removedCalls: string[] = [];
  let clock = 0;
  const check = new SafeBackgroundCheck({
    read: async (_account, minBlock) => {
      asked.push(minBlock);
      over.onRead?.(asked.length);
      const a = answers.shift();
      if (!a || a instanceof Error) throw a ?? new Error("no answer");
      return a;
    },
    nowMs: () => clock,
    nowSecs: () => NOW,
    stillSame: over.same ?? (() => true),
    onRemoved: async (account) => {
      removedCalls.push(account);
    },
    sleep: async () => {},
  });
  return { check, asked, removedCalls, tick: (ms: number) => (clock += ms) };
}

test("28: one not-listed read does nothing; a second at a higher block with fresh timestamps forgets", async () => {
  const one = backgroundRig([removed(100), state({ block: 101 })]);
  assert.equal(await one.check.run(CARRIED, KEY), "none");
  assert.deepEqual(one.removedCalls, []);

  const two = backgroundRig([removed(100), removed(101)]);
  assert.equal(await two.check.run(CARRIED, KEY), "removed");
  assert.deepEqual(two.asked, [undefined, 101], "the second read asks for a higher block");
  assert.deepEqual(two.removedCalls, [CARRIED]);
});

test("29: an owner, threshold 2, unread or undeployed first read does nothing and asks no second", async () => {
  for (const first of [state(), state({ owners: [KEY, OTHER_KEY], threshold: 2 }), new Error("down"), state({ deployed: false, owners: [], threshold: 0 })]) {
    const r = backgroundRig([first]);
    assert.equal(await r.check.run(CARRIED, KEY), "none");
    assert.equal(r.asked.length, 1);
    assert.deepEqual(r.removedCalls, []);
  }
  const stale = backgroundRig([removed(100, NOW - 3600), removed(101, NOW - 3600)]);
  assert.equal(await stale.check.run(CARRIED, KEY), "none");
});

test("30: throttled per account; force runs at once; a sign-out or switch meanwhile cancels it", async () => {
  const r = backgroundRig([state(), state(), removed(100), removed(101), state()]);
  assert.equal(await r.check.run(CARRIED, KEY), "none");
  assert.equal(await r.check.run(CARRIED, KEY), "throttled");
  r.tick(SAFE_BACKGROUND_THROTTLE_MS - 1);
  assert.equal(await r.check.run(CARRIED, KEY), "throttled");
  assert.equal(await r.check.run(ELSEWHERE, KEY), "none", "per account");
  assert.equal(await r.check.run(CARRIED, KEY, { force: true }), "removed", "a rejected session runs it at once, past the throttle");
  r.tick(SAFE_BACKGROUND_THROTTLE_MS);
  assert.equal(await r.check.run(CARRIED, KEY), "none", "the throttle ends");

  let same = true;
  const cancelled = backgroundRig([removed(100), removed(101)], { same: () => same });
  const p = cancelled.check.run(CARRIED, KEY);
  same = false;
  assert.equal(await p, "cancelled");
  assert.deepEqual(cancelled.removedCalls, []);

  // A first read that does not answer leaves the window open: the next trigger runs at once.
  const down = backgroundRig([new Error("down"), state(), new Error("down")]);
  assert.equal(await down.check.run(CARRIED, KEY), "none");
  assert.equal(await down.check.run(CARRIED, KEY), "none", "not throttled by the read that failed");
  assert.equal(await down.check.run(CARRIED, KEY), "throttled", "an answered read uses the window");
  assert.equal(down.asked.length, 2);
  // ...and a window already used stays used after a later failure.
  down.tick(SAFE_BACKGROUND_THROTTLE_MS);
  assert.equal(await down.check.run(CARRIED, KEY), "none");
  assert.equal(await down.check.run(CARRIED, KEY), "none", "the failed read put the window back where it was: past");

  // A switch while the SECOND read is out: the last await before acting is checked too.
  let stays = true;
  const late = backgroundRig([removed(100), removed(101)], { same: () => stays, onRead: (n) => n === 2 && (stays = false) });
  assert.equal(await late.check.run(CARRIED, KEY), "cancelled");
  assert.deepEqual(late.removedCalls, []);
});
