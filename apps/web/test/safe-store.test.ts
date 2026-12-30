/**
 * Phase 5b3: the Safe half of the auth store (`safe-store.ts`), run against a fake host (Fable 5b3 tests
 * 8, 12, 13, 20, 22, 25, 27, 31; C10-C12). The decisions themselves are `safe-signin.test.ts`; this file
 * checks what is DONE with them: what is written, in which order, and what a refusal leaves behind.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { StorageKeys } from "@woco/shared/auth/constants";
import type { SafeAccountState } from "@woco/shared/safe/account-state";
import { safeAccountAddress } from "@woco/shared/safe/account";
import { PASSKEY_RECORD_V2, passkeyRecordCommit } from "@woco/shared/auth/passkey-record";
import { SAFE_ACCOUNT_CHAIN_ID } from "@woco/shared/safe/stack";
import type { PasskeyAccountKeys } from "@woco/shared";
import type { ContentFeedResult } from "../src/lib/swarm/content-feed.js";
import { credentialIdBytes } from "../src/lib/auth/passkey-record.js";
import type { PasskeyLogin } from "../src/lib/auth/passkey-account.js";
import type { SafePortabilityRead } from "../src/lib/auth/safe-portability.js";
import { SafeSignInRefusedError } from "../src/lib/auth/safe-signin.js";
import {
  backfillSafeEnvelope,
  forgetSafePasskey,
  putSafeBinding,
  readSafeDoorsSealed,
  readSafeDoors,
  readSafePasskeyList,
  readSafeRingAnchor,
  runSafeLinkSignIn,
  runSafeEmailSignIn,
  runSafePasskeySignIn,
  safeBindingFor,
  safeRestoreAllowed,
  safeKeyBytes,
  safeSignInReader,
  safeUnlockSigner,
  checkSafeHolderStatement,
  signSafeHolder,
  signSafeOrganiserKey,
  HOLDER_STATEMENT_REFUSED,
  HOLDER_KEY_NOT_ON_ACCOUNT,
  type SafeStoreHost,
} from "../src/lib/auth/safe-store.js";
import { HolderKeyLockedError, HolderSigningDeclinedError } from "../src/lib/auth/holder-key-locked.js";
import { SAFE_HOLDER_PINS, type HolderTypedData } from "@woco/shared/safe/message";
import { SUB_ENS_DEPLOYMENTS, recoverOrganiserKeyOwner } from "@woco/shared";
import { ShownError } from "../src/lib/shown-error.js";
import { FakeSafeChain } from "./fake-safe-chain.js";

const KEY = `0x${"a1".repeat(20)}`;
const OWN = safeAccountAddress(KEY);
const CARRIED = `0x${"c2".repeat(20)}`;
const ELSEWHERE = `0x${"e3".repeat(20)}`;
const SEED = `0x${"5e".repeat(32)}`;
const LOCKED = `0x${"10".repeat(32)}`;
const CRED = "AQIDBAUGBwgJCgsMDQ4PEA";
const ID = credentialIdBytes(CRED);
const NOW = Math.floor(Date.now() / 1000);
const OLD_PIN = { credentialId: "b2xk", transports: [] } as unknown as PasskeyLogin["replacedPin"];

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
const ABSENT: ContentFeedResult<unknown> = { status: "absent" };
const v2record = (account: string, kind: "main" | "added" | "backup" = "main") =>
  found({ v: 2, kind, commit: passkeyRecordCommit(account, ID, PASSKEY_RECORD_V2) });

function login(over: Partial<PasskeyLogin> = {}): PasskeyLogin {
  return {
    address: KEY,
    privateKey: `0x${"77".repeat(32)}`,
    keys: { seedKek: new Uint8Array(32).fill(9) } as unknown as PasskeyAccountKeys,
    credentialId: CRED,
    attachment: "platform",
    handleKind: null,
    replacedPin: OLD_PIN,
    ...over,
  };
}

interface Fake {
  host: SafeStoreHost;
  kv: Map<string, unknown>;
  log: string[];
  reads: string[];
}

/** A host whose every step is logged. `states` answers by account; a function answers per call. */
function fake(o: {
  states?: Record<string, SafeAccountState | ((minBlock?: number) => SafeAccountState) | Error>;
  envelope?: SafePortabilityRead | (() => Promise<SafePortabilityRead>);
  record?: ContentFeedResult<unknown>;
  locked?: Record<string, string>;
  kv?: Record<string, unknown>;
} = {}): Fake {
  const kv = new Map<string, unknown>(Object.entries(o.kv ?? {}));
  const log: string[] = [];
  // The store's refusal hook: who it was asked for (not a write, so kept apart from `log`).
  const refused: string[] = [];
  const reads: string[] = [];
  const host: SafeStoreHost = {
    async getKV<T>(key: string) {
      return (kv.has(key) ? structuredClone(kv.get(key)) : null) as T | null;
    },
    async putKV(key, value) {
      log.push(`put ${key}`);
      kv.set(key, structuredClone(value));
    },
    async readState(account, minBlock) {
      reads.push(`state ${account}`);
      const a = o.states?.[account];
      if (!a) throw new Error("no answer");
      if (a instanceof Error) throw a;
      return typeof a === "function" ? a(minBlock) : a;
    },
    async readEnvelope() {
      reads.push("envelope");
      if (!o.envelope) return { status: "absent" };
      return typeof o.envelope === "function" ? o.envelope() : o.envelope;
    },
    async readRecord(_id, thorough) {
      reads.push(`record${thorough ? " thorough" : ""}`);
      return o.record ?? ABSENT;
    },
    async openLockedSeed(_s, account) {
      reads.push(`locked ${account}`);
      return o.locked?.[account] ?? null;
    },
    async storeLockedSeed(_s, account, seed) {
      log.push(`lock ${account} ${seed === SEED ? "SEED" : seed}`);
    },
    async clearSeedEverywhere(seedAddr) {
      log.push(`forget seed ${seedAddr}`);
    },
    pendingRecord: () => null,
    async restoreReplacedPin(pin) {
      log.push(`pin ${pin === OLD_PIN ? "old" : String(pin)}`);
    },
    async switchTo(account) {
      log.push(`switch ${account}`);
    },
    raiseFloor(account, block) {
      log.push(`floor ${account} ${block}`);
    },
    removedError(who) {
      refused.push(who.key);
      return Object.assign(new Error("off the account words"), { name: "OrphanedCredentialError" });
    },
  };
  return { host, kv, log, reads, refused };
}

const bindingOf = (seedAddr: string, account: string) => ({ [StorageKeys.SAFE_ACCOUNT_BINDING]: { [seedAddr]: account } });
const rising = (s: Partial<SafeAccountState>) => (minBlock?: number) => state({ ...s, block: minBlock ?? 100 });

// ── Commits ─────────────────────────────────────────────────────────────────

test("create: no read of any kind, the own account, the own seed, the pin left alone", async () => {
  const f = fake();
  const c = await runSafePasskeySignIn(f.host, login({ replacedPin: undefined }), "create");
  assert.deepEqual(c, { account: OWN, source: "own", identitySeed: null, checkSoon: false });
  assert.deepEqual(f.reads, []);
  assert.deepEqual(f.log, [`switch ${OWN}`]);
});

test("8: an envelope-named account the chain lists the key on: switch, then the floor at that block, then the locked seed and the binding", async () => {
  const f = fake({
    envelope: { status: "found", value: { account: CARRIED, identitySeed: SEED, chainId: SAFE_ACCOUNT_CHAIN_ID } },
    states: { [CARRIED]: state({ block: 4321 }) },
  });
  const c = await runSafePasskeySignIn(f.host, login({ handleKind: "added" }), "sign-in");
  assert.deepEqual(c, { account: CARRIED, source: "envelope", identitySeed: SEED, checkSoon: false });
  assert.deepEqual(f.log, [`switch ${CARRIED}`, `floor ${CARRIED} 4321`, `lock ${CARRIED} SEED`, `put ${StorageKeys.SAFE_ACCOUNT_BINDING}`]);
  assert.equal(await safeBindingFor(f.host, KEY), CARRIED);
});

test("a bound account opens its locked copy, raises its floor to the listing and writes nothing else; bound + unread commits and asks for the check (12)", async () => {
  const f = fake({ kv: bindingOf(KEY, CARRIED), states: { [CARRIED]: state() }, locked: { [CARRIED]: LOCKED } });
  const c = await runSafePasskeySignIn(f.host, login({ handleKind: "added" }), "sign-in");
  assert.deepEqual(c, { account: CARRIED, source: "bound", identitySeed: LOCKED, checkSoon: false });
  assert.deepEqual(f.log, [`switch ${CARRIED}`, `floor ${CARRIED} 100`]);
  assert.ok(!f.reads.includes("envelope"), "the locked copy is enough");

  const g = fake({ kv: bindingOf(KEY, CARRIED), locked: { [CARRIED]: LOCKED } });
  const d = await runSafePasskeySignIn(g.host, login({ handleKind: "added" }), "sign-in");
  assert.equal(d.checkSoon, true);
  assert.equal(d.identitySeed, LOCKED);
  assert.deepEqual(g.log, [`switch ${CARRIED}`]);
});

test("a main-handle passkey on its own deployed account commits with its own seed and no envelope read", async () => {
  const f = fake({ states: { [OWN]: state() } });
  const c = await runSafePasskeySignIn(f.host, login(), "sign-in");
  assert.deepEqual(c, { account: OWN, source: "own", identitySeed: null, checkSoon: false });
  assert.ok(!f.reads.includes("envelope"));
  assert.ok(f.reads.includes("record"), "platform answer: the record read is not thorough");
  assert.ok(!f.reads.includes("record thorough"));
  assert.deepEqual(f.log, [`switch ${OWN}`]);
});

test("a cross-platform answer reads the record thoroughly", async () => {
  const f = fake({ states: { [OWN]: state() }, record: v2record(OWN) });
  await runSafePasskeySignIn(f.host, login({ attachment: "cross-platform" }), "sign-in");
  assert.ok(f.reads.includes("record thorough"));
});

// ── Refusals (C12, test 13) ─────────────────────────────────────────────────

const REFUSALS: Array<[string, Parameters<typeof fake>[0], Partial<PasskeyLogin>, RegExp]> = [
  ["removed (own, deployed, not listed - confirmed)", { states: { [OWN]: rising({ owners: [ELSEWHERE] }) } }, {}, /OrphanedCredentialError/],
  ["threshold", { states: { [OWN]: state({ threshold: 2 }) } }, {}, /SafeSignInRefusedError:threshold/],
  ["not-set-up (added, no envelope)", {}, { handleKind: "added" }, /SafeSignInRefusedError:not-set-up/],
  ["couldnt-fetch (added, envelope unreadable)", { envelope: { status: "unreadable", reason: "x" } }, { handleKind: "added" }, /SafeSignInRefusedError:couldnt-fetch/],
  [
    "couldnt-check (envelope account, no answer)",
    { envelope: { status: "found", value: { account: CARRIED, identitySeed: SEED, chainId: SAFE_ACCOUNT_CHAIN_ID } } },
    { handleKind: "added" },
    /SafeSignInRefusedError:couldnt-check/,
  ],
  [
    "removed-or-unfinished (envelope account, not listed)",
    {
      envelope: { status: "found", value: { account: CARRIED, identitySeed: SEED, chainId: SAFE_ACCOUNT_CHAIN_ID } },
      states: { [CARRIED]: rising({ owners: [ELSEWHERE] }) },
    },
    { handleKind: "added" },
    /SafeSignInRefusedError:removed-or-unfinished/,
  ],
  ["record names another account", { states: { [OWN]: state() }, record: v2record(ELSEWHERE) }, {}, /PasskeyRecordMismatchError/],
  ["a backup passkey", { states: { [OWN]: state() }, record: v2record(OWN, "backup") }, {}, /PasskeyIsBackupError/],
  ["from another device with no record", { states: { [OWN]: state() } }, { attachment: "cross-platform" }, /PasskeyFromAnotherDeviceError/],
  [
    "from another device, record unreadable",
    { states: { [OWN]: state() }, record: { status: "unavailable", reason: "x" } },
    { attachment: "cross-platform" },
    /PasskeyRecordUnreadableError/,
  ],
];

for (const [name, setup, over, expected] of REFUSALS) {
  test(`13: refused (${name}): the pin goes back and nothing else is written`, async () => {
    const f = fake(setup);
    await assert.rejects(
      runSafePasskeySignIn(f.host, login(over), "sign-in"),
      (e: Error) => {
        const tag = e.name === "SafeSignInRefusedError" ? `${e.name}:${(e as SafeSignInRefusedError).reason}` : e.name;
        assert.match(tag, expected);
        return true;
      },
    );
    assert.deepEqual(f.log, ["pin old"]);
    assert.equal(f.kv.size, 0);
  });
}

test("C10: bound, no locked copy, the envelope names another account: refused, the binding dropped, the pin back", async () => {
  const f = fake({
    kv: bindingOf(KEY, CARRIED),
    states: { [CARRIED]: state() },
    envelope: { status: "found", value: { account: ELSEWHERE, identitySeed: SEED, chainId: SAFE_ACCOUNT_CHAIN_ID } },
  });
  await assert.rejects(runSafePasskeySignIn(f.host, login({ handleKind: "added" }), "sign-in"), (e: SafeSignInRefusedError) => e.reason === "couldnt-fetch");
  assert.deepEqual(f.log, [`put ${StorageKeys.SAFE_ACCOUNT_BINDING}`, "pin old"]);
  assert.equal(await safeBindingFor(f.host, KEY), null);
});

test("a read that throws before the commit puts the pin back and is rethrown as itself", async () => {
  const f = fake({
    envelope: async () => {
      throw new Error("storage fault");
    },
  });
  await assert.rejects(runSafePasskeySignIn(f.host, login({ handleKind: "added" }), "sign-in"), /storage fault/);
  assert.deepEqual(f.log, ["pin old"]);
});

test("no pin to restore (none replaced) restores nothing", async () => {
  const f = fake({ states: { [OWN]: state({ threshold: 2 }) } });
  await assert.rejects(runSafePasskeySignIn(f.host, login({ replacedPin: undefined }), "sign-in"));
  assert.deepEqual(f.log, []);
});

// ── A link's sign-in (5b4b-2 PR 3, Fable Q1 rules 2-5, Q3) ─────────────────

const CHAIN = { ringRef: "ab".repeat(32), gen: 0, secrets: [] };
const UNCHECKED = "couldn't check";

/** A link's io over a fake clock: every sleep moves it; `check` answers the secrets check. */
function linkIo(log: string[], check: (s: SafeAccountState, budgetMs: number) => Promise<typeof CHAIN> = async () => CHAIN) {
  let now = 0;
  return {
    io: {
      checkSecrets: async (s: SafeAccountState, budgetMs: number) => {
        log.push(`check ${s.block}`);
        return check(s, budgetMs);
      },
      storeLockedChain: async (_s: string, account: string) => void log.push(`chain ${account}`),
      unchecked: () => new Error(UNCHECKED),
      nowMs: () => now,
      sleep: async (ms: number) => void (now += ms),
    },
    advance: (ms: number) => void (now += ms),
  };
}

/** Reads below `floor` throw, as `readAccount` does under its floor; then `then` answers. */
const behindUntil = (calls: number, then: (minBlock?: number) => SafeAccountState) => {
  let n = 0;
  return (minBlock?: number) => {
    if (n++ < calls) throw new Error(`read at 90 is behind ${minBlock}`);
    return then(minBlock);
  };
};

test("link: listed at or above listedAt -> secrets checked against THAT read, then switch, floor at the read's own block, seed, chain, binding", async () => {
  const f = fake({ states: { [CARRIED]: state({ block: 4321 }) } });
  const { io } = linkIo(f.log);
  const c = await runSafeLinkSignIn(f.host, login(), { account: CARRIED, identitySeed: SEED, listedAt: 4300 }, io);
  assert.deepEqual(c, { account: CARRIED, source: "envelope", identitySeed: SEED, checkSoon: false });
  assert.deepEqual(f.log, ["check 4321", `switch ${CARRIED}`, `floor ${CARRIED} 4321`, `lock ${CARRIED} SEED`, `chain ${CARRIED}`, `put ${StorageKeys.SAFE_ACCOUNT_BINDING}`]);
});

test("link: the first read is below listedAt, the next lists the key -> signed in (a lagging replica is waited for)", async () => {
  const f = fake({ states: { [CARRIED]: behindUntil(1, rising({})) } });
  const { io } = linkIo(f.log);
  await runSafeLinkSignIn(f.host, login(), { account: CARRIED, identitySeed: SEED, listedAt: 500 }, io);
  assert.ok(f.log.includes(`floor ${CARRIED} 500`));
  assert.equal(f.reads.length, 2);
});

test("link: every read below listedAt for the whole budget -> couldn't check, nothing stored, the pin left as it was", async () => {
  const f = fake({ states: { [CARRIED]: behindUntil(Infinity, rising({})) } });
  const { io } = linkIo(f.log);
  await assert.rejects(runSafeLinkSignIn(f.host, login(), { account: CARRIED, identitySeed: SEED, listedAt: 500 }, io), { message: UNCHECKED });
  assert.deepEqual(f.log, ["pin old"]);
  assert.ok(f.reads.length >= 25, `polled about a second apart for the budget (${f.reads.length})`);
});

test("link: listedAt far above the head -> couldn't check; the device floor is never raised from listedAt", async () => {
  const f = fake({ states: { [CARRIED]: behindUntil(Infinity, rising({})) } });
  const { io } = linkIo(f.log);
  await assert.rejects(runSafeLinkSignIn(f.host, login(), { account: CARRIED, identitySeed: SEED, listedAt: 2 ** 52 }, io), { message: UNCHECKED });
  assert.ok(!f.log.some((l) => l.startsWith("floor")));
});

test("link: not listed at or above listedAt, confirmed one block higher -> removed-or-unfinished, nothing stored", async () => {
  const f = fake({ states: { [CARRIED]: rising({ owners: [ELSEWHERE] }) } });
  const { io } = linkIo(f.log);
  await assert.rejects(
    runSafeLinkSignIn(f.host, login(), { account: CARRIED, identitySeed: SEED, listedAt: 700 }, io),
    (e: SafeSignInRefusedError) => e.reason === "removed-or-unfinished",
  );
  assert.deepEqual(f.log, ["pin old"]);
});

test("link: not listed at listedAt, listed one block higher -> signed in (the confirm read is a read like any other)", async () => {
  let n = 0;
  const f = fake({ states: { [CARRIED]: (minBlock?: number) => state({ block: minBlock ?? 100, owners: n++ === 0 ? [ELSEWHERE] : [KEY] }) } });
  const { io } = linkIo(f.log);
  await runSafeLinkSignIn(f.host, login(), { account: CARRIED, identitySeed: SEED, listedAt: 700 }, io);
  assert.ok(f.log.includes(`floor ${CARRIED} 701`));
});

test("link: the secrets check refuses -> nothing stored (right account, wrong seed)", async () => {
  const f = fake({ states: { [CARRIED]: state({ block: 800 }) } });
  const { io } = linkIo(f.log, async () => {
    throw new Error("not yours");
  });
  await assert.rejects(runSafeLinkSignIn(f.host, login(), { account: CARRIED, identitySeed: SEED, listedAt: 800 }, io), { message: "not yours" });
  assert.deepEqual(f.log, ["check 800", "pin old"]);
});

test("link: the secrets check gets what is left of the ONE budget, never a fresh one", async () => {
  const f = fake({ states: { [CARRIED]: behindUntil(3, rising({})) } });
  let given = 0;
  const { io } = linkIo(f.log, async (_s, budgetMs) => ((given = budgetMs), CHAIN));
  await runSafeLinkSignIn(f.host, login(), { account: CARRIED, identitySeed: SEED, listedAt: 900 }, io);
  assert.ok(given > 0 && given <= 30_000 - 3_000, `budget left after three polls (${given})`);
});

test("link: a listing read that used up the budget -> couldn't check; the secrets check never runs on no time", async () => {
  let advance = (_ms: number) => {};
  const f = fake({ states: { [CARRIED]: (minBlock?: number) => (advance(30_000), state({ block: minBlock ?? 100 })) } });
  const l = linkIo(f.log);
  advance = l.advance;
  await assert.rejects(runSafeLinkSignIn(f.host, login(), { account: CARRIED, identitySeed: SEED, listedAt: 600 }, l.io), { message: UNCHECKED });
  assert.deepEqual(f.log, ["pin old"]);
});

test("link: a threshold or foreign account refuses at once; listedAt that is no block refuses before any read", async () => {
  const t = fake({ states: { [CARRIED]: state({ threshold: 2 }) } });
  await assert.rejects(runSafeLinkSignIn(t.host, login(), { account: CARRIED, identitySeed: SEED, listedAt: 50 }, linkIo(t.log).io), (e: SafeSignInRefusedError) => e.reason === "threshold");
  for (const bad of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 2, "12" as unknown as number]) {
    const f = fake({ states: { [CARRIED]: state() } });
    await assert.rejects(runSafeLinkSignIn(f.host, login(), { account: CARRIED, identitySeed: SEED, listedAt: bad }, linkIo(f.log).io));
    assert.deepEqual(f.reads, [], `no read for ${String(bad)}`);
    assert.deepEqual(f.log, ["pin old"]);
  }
});

// ── Email (20) ──────────────────────────────────────────────────────────────

test("email: listed or undeployed commits its own account; no answer commits and asks for the check", async () => {
  const listed = fake({ states: { [OWN]: state() } });
  assert.deepEqual(await runSafeEmailSignIn(listed.host, KEY), { account: OWN, checkSoon: false });
  assert.deepEqual(listed.log, [`switch ${OWN}`]);

  const fresh = fake({ states: { [OWN]: state({ deployed: false, owners: [] }) } });
  assert.deepEqual(await runSafeEmailSignIn(fresh.host, KEY), { account: OWN, checkSoon: false });

  const silent = fake();
  assert.deepEqual(await runSafeEmailSignIn(silent.host, KEY), { account: OWN, checkSoon: true });
});

test("20: an email key off its account is refused with the store's one refusal for any key, before any switch", async () => {
  const f = fake({ states: { [OWN]: rising({ owners: [ELSEWHERE] }) } });
  await assert.rejects(runSafeEmailSignIn(f.host, KEY), /off the account words/);
  assert.deepEqual(f.refused, [KEY]);
  assert.deepEqual(f.log, [], "nothing written, no switch");
});

test("9b: a passkey and an email key off their account reach the same refusal (Fable PR 3 rule 9b)", async () => {
  const passkey = fake({ states: { [OWN]: rising({ owners: [ELSEWHERE] }) } });
  await assert.rejects(runSafePasskeySignIn(passkey.host, login(), "sign-in"), /off the account words/);
  const email = fake({ states: { [OWN]: rising({ owners: [ELSEWHERE] }) } });
  await assert.rejects(runSafeEmailSignIn(email.host, KEY), /off the account words/);
  assert.deepEqual(passkey.refused, email.refused, "one hook, asked for the same key, whatever its kind");
  assert.deepEqual(email.refused, [KEY]);
});

test("email: threshold 2 is the threshold words, never the off-the-account refusal", async () => {
  const f = fake({ states: { [OWN]: state({ threshold: 2 }) } });
  await assert.rejects(runSafeEmailSignIn(f.host, KEY), (e: SafeSignInRefusedError) => e.reason === "threshold");
  assert.deepEqual(f.log, []);
});

// ── Restore (27), forget (31), back-fill ────────────────────────────────────

test("27: a reload keeps the key's own account or its bound one, and nothing else", async () => {
  const f = fake({ kv: bindingOf(KEY, CARRIED) });
  assert.equal(await safeRestoreAllowed(f.host, "passkey", OWN, KEY), true);
  assert.equal(await safeRestoreAllowed(f.host, "passkey", CARRIED, KEY), true);
  assert.equal(await safeRestoreAllowed(f.host, "passkey", ELSEWHERE, KEY), false);
  assert.equal(await safeRestoreAllowed(f.host, "email", OWN, KEY), true);
  assert.equal(await safeRestoreAllowed(f.host, "email", CARRIED, KEY), false, "an email key is never bound");
  assert.equal(await safeRestoreAllowed(f.host, "passkey", null, KEY), false);
  assert.equal(await safeRestoreAllowed(f.host, "passkey", OWN, null), false);
  assert.deepEqual(f.reads, [], "no chain read at restore");
});

test("a malformed binding entry is no binding", async () => {
  const f = fake({ kv: { [StorageKeys.SAFE_ACCOUNT_BINDING]: { [KEY]: "not-an-address" } } });
  assert.equal(await safeBindingFor(f.host, KEY), null);
  await assert.rejects(putSafeBinding(f.host, KEY, "0x1234"), /not an account address/);
});

test("31: the forget takes the binding and every seed copy; other keys' bindings, the pin and the marks stay", async () => {
  const f = fake({ kv: { [StorageKeys.SAFE_ACCOUNT_BINDING]: { [KEY]: CARRIED, [ELSEWHERE]: OWN } } });
  await forgetSafePasskey(f.host, KEY);
  assert.deepEqual(f.log, [`put ${StorageKeys.SAFE_ACCOUNT_BINDING}`, `forget seed ${KEY}`]);
  assert.deepEqual(f.kv.get(StorageKeys.SAFE_ACCOUNT_BINDING), { [ELSEWHERE]: OWN });
});

test("the envelope back-fill runs only for a bound passkey the chain lists now", async () => {
  const keys = login().keys;
  const calls: string[] = [];
  const write = (async () => {
    calls.push("write");
    return { action: "wrote", reason: "absent" };
  }) as unknown as Parameters<typeof backfillSafeEnvelope>[2];
  const a = { seedAddr: KEY, account: CARRIED, keys, identitySeed: SEED };

  const unbound = fake({ states: { [CARRIED]: state() } });
  assert.equal(await backfillSafeEnvelope(unbound.host, a, write), null);
  assert.deepEqual(unbound.reads, [], "no binding: not even a read");

  for (const s of [state({ owners: [ELSEWHERE] }), state({ threshold: 2 })]) {
    const f = fake({ kv: bindingOf(KEY, CARRIED), states: { [CARRIED]: s } });
    assert.equal(await backfillSafeEnvelope(f.host, a, write), null);
  }
  const silent = fake({ kv: bindingOf(KEY, CARRIED) });
  assert.equal(await backfillSafeEnvelope(silent.host, a, write), null, "unread writes nothing");
  assert.deepEqual(calls, []);

  const ok = fake({ kv: bindingOf(KEY, CARRIED), states: { [CARRIED]: state() } });
  assert.deepEqual(await backfillSafeEnvelope(ok.host, a, write), { action: "wrote", reason: "absent" });
  assert.deepEqual(calls, ["write"]);
});

// ── Reads ───────────────────────────────────────────────────────────────────

test("6: the sign-in reader moves past a hung endpoint within its per-endpoint bound", async () => {
  const urls: string[] = [];
  const read = safeSignInReader({
    readRpcs: ["https://hung.example", "https://ok.example"],
    perEndpointMs: 50,
    readStateAt: async (url) => {
      urls.push(url);
      if (url.includes("hung")) return new Promise<SafeAccountState>(() => {});
      return state({ owners: [KEY] });
    },
  });
  const t0 = Date.now();
  const s = await read(OWN);
  assert.ok(Date.now() - t0 < 1_000);
  assert.deepEqual(urls, ["https://hung.example", "https://ok.example"]);
  assert.deepEqual(s.owners, [KEY]);
});

test("6b: the sign-in reader passes the caller's block floor on: a confirming read never takes an answer behind it", async () => {
  const account = `0x${"6b".repeat(20)}`; // its own: the tab's device marks are shared across tests
  const read = safeSignInReader({ readRpcs: ["https://only.example"], readStateAt: async () => state({ block: 100 }) });
  assert.equal((await read(account)).block, 100);
  await assert.rejects(read(account, 101), { name: "SafeReadError" });
});

test("23 (C9): the ring anchor comes from the same Base read; a failed read is 'error', never 'no ring'", async () => {
  const ref = "ab".repeat(32);
  assert.equal(await readSafeRingAnchor(async () => state({ ring: ref }), OWN), ref);
  assert.equal(await readSafeRingAnchor(async () => state({ ring: null }), OWN), null);
  assert.equal(
    await readSafeRingAnchor(async () => {
      throw new Error("down");
    }, OWN),
    "error",
  );
  // 5b4b-2 PR 3a: a link's re-read asks for no answer from before the read that listed its key - and a reader that
  // cannot give one is "error", never an older ring.
  const asked: Array<number | undefined> = [];
  const reader = async (_a: string, minBlock?: number) => (asked.push(minBlock), state({ ring: ref, block: 700 }));
  assert.equal(await readSafeRingAnchor(reader, OWN, 700), ref);
  assert.equal(await readSafeRingAnchor(reader, OWN), ref);
  assert.deepEqual(asked, [700, undefined]);
  const floored = safeSignInReader({ readRpcs: ["https://only.example"], readStateAt: async () => state({ ring: ref, block: 699 }) });
  assert.equal(await readSafeRingAnchor(floored, OWN, 700), "error");
});

test("5b4b: the account's passkeys are its owners once deployed; undeployed, this device's key alone; unread is 'error'", async () => {
  const other = `0x${"b2".repeat(20)}`;
  assert.deepEqual(await readSafePasskeyList(async () => state({ owners: [other, KEY] }), OWN, KEY), [other, KEY]);
  assert.deepEqual(await readSafePasskeyList(async () => state({ deployed: false, owners: [] }), OWN, KEY.toUpperCase().replace("0X", "0x")), [KEY]);
  assert.equal(
    await readSafePasskeyList(async () => {
      throw new Error("down");
    }, OWN, KEY),
    "error",
  );
  // The read is for the account, in lower case, like every Safe read.
  let asked = "";
  await readSafePasskeyList(async (a) => ((asked = a), state()), OWN.toUpperCase().replace("0X", "0x"), KEY);
  assert.equal(asked, OWN);
});

test("5b4b-3: the doors are sealed when every owner has a ring entry; with no ring, only a passkey on its own account", async () => {
  const other = `0x${"b2".repeat(20)}`;
  const RING = "cd".repeat(32);
  const entriesOf = (parent: string, coOwners: string[]) => async (ref: string) => {
    assert.equal(ref, RING, "the ring the same read names");
    return { parent, coOwners, gen: 1 };
  };
  const never = async () => assert.fail("no ring to read");
  // No ring: the one owner is this login, on the account its key made, and it holds a box key (a passkey).
  assert.equal(await readSafeDoorsSealed(async () => state(), OWN, KEY, true, never), true);
  assert.equal(await readSafeDoorsSealed(async () => state(), OWN, KEY, false, never), false, "an email door: its seed is a signature's");
  assert.equal(await readSafeDoorsSealed(async () => state({ owners: [KEY] }), CARRIED, KEY, true, never), false, "a carried account: not its own seed");
  assert.equal(await readSafeDoorsSealed(async () => state({ owners: [other, KEY] }), OWN, KEY, true, never), false, "two owners, no ring");
  // Not deployed yet: the key that made it is the only owner.
  assert.equal(await readSafeDoorsSealed(async () => state({ deployed: false, owners: [] }), OWN, KEY, true, never), true);
  assert.equal(await readSafeDoorsSealed(async () => state({ deployed: false, owners: [] }), CARRIED, KEY, true, never), false);
  // Not deployed and not made by this key: no owner at all, whatever a ring says.
  assert.equal(
    await readSafeDoorsSealed(async () => state({ deployed: false, owners: [], ring: RING }), CARRIED, KEY, true, entriesOf(CARRIED, [KEY])),
    false,
  );
  assert.equal(
    await readSafeDoorsSealed(async () => state({ deployed: false, owners: [], ring: RING }), OWN, KEY, true, entriesOf(OWN, [KEY])),
    true,
  );
  // A ring: every owner listed, this login among them - whatever this login is (the key check is its own verdict).
  const ringed = (owners: string[]) => async () => state({ owners, ring: RING });
  assert.equal(await readSafeDoorsSealed(ringed([other, KEY]), OWN, KEY, true, entriesOf(OWN, [other, KEY])), true);
  assert.equal(await readSafeDoorsSealed(ringed([other, KEY]), CARRIED, KEY, false, entriesOf(CARRIED, [KEY, other])), true);
  assert.equal(await readSafeDoorsSealed(ringed([other, KEY]), OWN, KEY, true, entriesOf(OWN, [KEY])), false, "an owner with no entry");
  assert.equal(await readSafeDoorsSealed(ringed([other]), OWN, KEY, true, entriesOf(OWN, [other, KEY])), false, "this login is no owner");
  assert.equal(await readSafeDoorsSealed(ringed([KEY]), OWN, KEY, true, entriesOf(CARRIED, [KEY])), false, "a ring naming another account");
  // Case never decides.
  const up = (a: string) => a.toUpperCase().replace("0X", "0x");
  assert.equal(await readSafeDoorsSealed(ringed([up(other), KEY]), up(OWN), up(KEY), true, entriesOf(up(OWN), [other, up(KEY)])), true);
  // Unread is "error", never an answer.
  const down = async () => {
    throw new Error("down");
  };
  assert.equal(await readSafeDoorsSealed(down, OWN, KEY, true, never), "error");
  assert.equal(await readSafeDoorsSealed(ringed([KEY]), OWN, KEY, true, down), "error");
});

test("5b4b-3 PR 3: the doors read says what is owed and missing (words only) and what a removal is checked against", async () => {
  const other = `0x${"b2".repeat(20)}`;
  const gone = `0x${"d4".repeat(20)}`;
  const RING = "cd".repeat(32);
  const ringed = (owners: string[], coOwners: string[], gen: number, parent = OWN) =>
    readSafeDoors(async () => state({ owners, ring: RING }), OWN, KEY, true, async () => ({ parent, coOwners, gen }));
  // T3.3: an entry for a key off the list - owed; the doors no longer read sealed (owners == entries).
  const owed = await ringed([KEY, other], [KEY, other, gone], 1);
  assert.ok(owed !== "error");
  assert.equal(owed.sealed, false);
  assert.deepEqual(owed.owed, [gone]);
  assert.deepEqual(owed.missing, []);
  // T3.4: a listed key with no entry - missing; both at once.
  const both = await ringed([KEY, other], [KEY, gone], 1);
  assert.ok(both !== "error");
  assert.deepEqual([both.sealed, both.owed, both.missing], [false, [gone], [other]]);
  // Equal sets: sealed, nothing owed or missing.
  const whole = await ringed([KEY, other], [other, KEY], 1);
  assert.ok(whole !== "error");
  assert.deepEqual([whole.sealed, whole.owed, whole.missing], [true, [], []]);
  // T3.5: what Guard G reads - the list, the entries, the generation, and the key that made the account.
  assert.deepEqual(owed.removal, { owners: [KEY, other], ringEntries: [KEY, other, gone], ringGen: 1, creator: KEY });
  const carried = await readSafeDoors(async () => state({ owners: [KEY], ring: RING }), CARRIED, KEY, true, async () => ({ parent: CARRIED, coOwners: [KEY], gen: 0 }));
  assert.ok(carried !== "error");
  assert.equal(carried.removal.creator, null, "a carried account: no listed key made it");
  // A ring naming another account: no entries at all (everything listed is missing, nothing owed).
  const foreign = await ringed([KEY], [KEY, gone], 1, CARRIED);
  assert.ok(foreign !== "error");
  assert.deepEqual([foreign.sealed, foreign.owed, foreign.missing, foreign.removal.ringEntries], [false, [], [KEY], []]);
  // Case never decides, and everything comes back in lower case.
  const up = (a: string) => a.toUpperCase().replace("0X", "0x");
  const upper = await ringed([up(KEY), up(other)], [KEY, up(other), up(gone)], 1);
  assert.ok(upper !== "error");
  assert.deepEqual([upper.owed, upper.removal.owners], [[gone], [KEY, other]]);
  // Unread is "error", never an answer; `readSafeDoorsSealed` is this read's `sealed`.
  assert.equal(await readSafeDoors(async () => { throw new Error("down"); }, OWN, KEY, true, async () => ({ parent: OWN, coOwners: [], gen: 0 })), "error");
  assert.equal(await readSafeDoorsSealed(async () => state({ owners: [KEY, other], ring: RING }), OWN, KEY, true, async () => ({ parent: OWN, coOwners: [KEY, other, gone], gen: 1 })), false);
});

test("the owner signer dies with the unlock: after a relock it refuses before signing", async () => {
  let unlocked = true;
  const signer = safeUnlockSigner(new Uint8Array(32).fill(7), CARRIED, () => unlocked);
  assert.match(signer.address, /^0x[0-9a-f]{40}$/);
  unlocked = false;
  await assert.rejects(signer.signSafeOp({ safe: CARRIED } as never), HolderKeyLockedError);
});

test("D9: the store's hex owner key reaches the signer as the same 32 bytes, and nothing else does", () => {
  const hex = "07".repeat(32);
  const fromHex = safeUnlockSigner(safeKeyBytes(`0x${hex}`), CARRIED, () => true);
  assert.equal(fromHex.address, safeUnlockSigner(new Uint8Array(32).fill(7), CARRIED, () => true).address);
  assert.deepEqual(safeKeyBytes(hex), new Uint8Array(32).fill(7));
  for (const bad of ["", "0x", `0x${"07".repeat(31)}`, `0x${"07".repeat(33)}`, `0x${"zz".repeat(32)}`, KEY]) {
    assert.throws(() => safeKeyBytes(bad), /not a private key/, bad);
  }
});

// ── 5b4b-2 names: the account's signature over a name statement ──

const NAMES_K1 = new Uint8Array(32).fill(7);
const NAMES_K2 = new Uint8Array(32).fill(9);
const NAMES_S1 = safeUnlockSigner(NAMES_K1, CARRIED, () => true).address;
const NAMES_S2 = safeUnlockSigner(NAMES_K2, CARRIED, () => true).address;
const NAMES_NODE = `0x${"11".repeat(32)}`;
const release = (over: Partial<HolderTypedData["domain"]> = {}): HolderTypedData => ({
  domain: { name: "WoCo Names", version: "2", chainId: 8453, verifyingContract: SAFE_HOLDER_PINS.registry, ...over },
  types: { Release: [{ name: "name", type: "string" }, { name: "node", type: "bytes32" }, { name: "recordVersion", type: "uint64" }, { name: "expiration", type: "uint256" }] },
  message: { name: "alice.woco.eth", node: NAMES_NODE, recordVersion: 1n, expiration: 1 },
});

test("names: the live holder pins are the Base row of the sub-ENS map, and nothing else signs", () => {
  assert.equal(SAFE_HOLDER_PINS.registry, SUB_ENS_DEPLOYMENTS[8453].registry);
  assert.equal(SAFE_HOLDER_PINS.registrar, SUB_ENS_DEPLOYMENTS[8453].registrar);
  assert.equal(SAFE_ACCOUNT_CHAIN_ID, 8453);
  checkSafeHolderStatement(release());
  // Arbitrum's registry, Arbitrum's chain: what a Kernel build signs, refused on a Safe, in words.
  for (const bad of [release({ verifyingContract: SUB_ENS_DEPLOYMENTS[42161].registry }), release({ chainId: 42161 })]) {
    const w = console.warn;
    console.warn = () => {};
    try {
      assert.throws(() => checkSafeHolderStatement(bad), (e: unknown) => e instanceof ShownError && e.message === HOLDER_STATEMENT_REFUSED);
    } finally {
      console.warn = w;
    }
  }
});

test("names: a holder signature is refused before the account read when it is not a name statement, or the keys relocked", async () => {
  const c = new FakeSafeChain(NAMES_S1, { deployed: true, owners: [NAMES_S1, NAMES_S2] });
  let reads = 0;
  const env = c.env();
  const read = env.readState;
  env.readState = async (a) => {
    reads++;
    return read(a);
  };
  const w = console.warn;
  console.warn = () => {};
  try {
    // The statement's own words: the library would refuse it too, but as "this key isn't on the account".
    await assert.rejects(
      signSafeHolder(env, NAMES_K1, c.account, release({ chainId: 42161 }), () => true),
      (e: unknown) => e instanceof HolderSigningDeclinedError && e.message === HOLDER_STATEMENT_REFUSED,
    );
  } finally {
    console.warn = w;
  }
  await assert.rejects(signSafeHolder(env, NAMES_K1, c.account, release(), () => false), HolderKeyLockedError);
  assert.equal(reads, 0, "neither reached the chain");
  assert.match(await signSafeHolder(env, NAMES_K2, c.account, release(), () => true), /^0x[0-9a-f]{130}$/);
  assert.equal(reads, 1);
});

test("names: a relock while the account read waits drops the signature", async () => {
  const c = new FakeSafeChain(NAMES_S1, { deployed: true, owners: [NAMES_S1] });
  let unlocked = true;
  const env = c.env();
  const read = env.readState;
  env.readState = async (a) => {
    unlocked = false;
    return read(a);
  };
  await assert.rejects(signSafeHolder(env, NAMES_K1, c.account, release(), () => unlocked), HolderKeyLockedError);
});

test("the organiser key: the owner key names it for the signed-in account, and never after a relock", () => {
  const s = { chainId: 8453, ledger: `0x${"3f".repeat(20)}`, gen: 0, key: `0x${"c1".repeat(20)}` };
  // For the account handed in, never one derived from the key: a carried passkey did not create its account.
  assert.equal(recoverOrganiserKeyOwner({ ...s, account: ELSEWHERE }, signSafeOrganiserKey(NAMES_K1, ELSEWHERE, s, () => true)), NAMES_S1.toLowerCase());
  assert.throws(() => signSafeOrganiserKey(NAMES_K1, ELSEWHERE, s, () => false), HolderKeyLockedError);
});

test("names: undeployed, only the key that creates the account signs, ERC-6492-wrapped", async () => {
  const fresh = new FakeSafeChain(NAMES_S1);
  assert.equal(fresh.account, safeAccountAddress(NAMES_S1));
  assert.ok((await signSafeHolder(fresh.env(), NAMES_K1, fresh.account, release(), () => true)).endsWith("6492".repeat(16)));
  const w = console.warn;
  console.warn = () => {};
  try {
    // In words, never the shared library's own text (Fable 12-07).
    await assert.rejects(
      signSafeHolder(fresh.env(), NAMES_K2, fresh.account, release(), () => true),
      (e: unknown) => e instanceof HolderSigningDeclinedError && e.message === HOLDER_KEY_NOT_ON_ACCOUNT,
    );
  } finally {
    console.warn = w;
  }
});

test("names: what the account refuses is final (declined, in words); a read that failed is not", async () => {
  const declined = (message: RegExp) => (e: unknown) => e instanceof HolderSigningDeclinedError && e instanceof ShownError && message.test(e.message);
  const two = new FakeSafeChain(NAMES_S1, { deployed: true, owners: [NAMES_S1, NAMES_S2], threshold: 2 });
  await assert.rejects(signSafeHolder(two.env(), NAMES_K1, two.account, release(), () => true), declined(/more than one passkey/));
  // A key the account no longer lists: the names sentence, for a passkey or a Web3Auth key alike (Fable delta).
  const gone = new FakeSafeChain(NAMES_S1, { deployed: true, owners: [NAMES_S1] });
  const w = console.warn;
  console.warn = () => {};
  try {
    await assert.rejects(
      signSafeHolder(gone.env(), NAMES_K2, gone.account, release(), () => true),
      (e: unknown) => e instanceof HolderSigningDeclinedError && e.message === HOLDER_KEY_NOT_ON_ACCOUNT,
    );
  } finally {
    console.warn = w;
  }
  const down = new FakeSafeChain(NAMES_S1, { deployed: true, owners: [NAMES_S1] });
  down.readQueue.push(new Error("rpc down"));
  await assert.rejects(signSafeHolder(down.env(), NAMES_K1, down.account, release(), () => true), (e: unknown) => !(e instanceof HolderSigningDeclinedError));
});

test("25: the Safe store module never reaches the Kernel or the Kernel's recovery envelope", () => {
  for (const file of ["safe-store.ts", "safe-signin.ts", "safe-portability.ts", "safe-selfpay-hooks.ts"]) {
    const src = readFileSync(new URL(`../src/lib/auth/${file}`, import.meta.url), "utf8");
    // Module specifiers only (static or dynamic): the comments may name what is kept out.
    assert.doesNotMatch(src, /(?:from\s+|import\s*\(\s*)["'][^"']*(?:kernel-account|envelope-reprobe|recovery-finalize|guardian-)[^"']*["']/, file);
    // The Kernel envelope's key derivation is shared on purpose; its reader and writers are not.
    assert.doesNotMatch(src, /\b(read|write|backfill)PortabilityEnvelope\b/, file);
  }
});
