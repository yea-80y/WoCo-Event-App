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
  readSafePasskeyList,
  readSafeRingAnchor,
  runSafeCarriedSignIn,
  runSafeEmailSignIn,
  runSafePasskeySignIn,
  safeBindingFor,
  safeRestoreAllowed,
  safeKeyBytes,
  safeSignInReader,
  safeUnlockSigner,
  checkSafeHolderStatement,
  signSafeHolder,
  HOLDER_STATEMENT_REFUSED,
  HOLDER_KEY_NOT_ON_ACCOUNT,
  type SafeStoreHost,
} from "../src/lib/auth/safe-store.js";
import { HolderKeyLockedError, HolderSigningDeclinedError } from "../src/lib/auth/holder-key-locked.js";
import { SAFE_HOLDER_PINS, type HolderTypedData } from "@woco/shared/safe/message";
import { SUB_ENS_DEPLOYMENTS } from "@woco/shared";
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
    removedError: () => Object.assign(new Error("removed words"), { name: "DeviceRemovedError" }),
    async upgradedError(key, account) {
      log.push(`upgraded ${key} ${account}`);
      return Object.assign(new Error("upgraded words"), { name: "OrphanedCredentialError" });
    },
  };
  return { host, kv, log, reads };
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
  ["removed (own, deployed, not listed - confirmed)", { states: { [OWN]: rising({ owners: [ELSEWHERE] }) } }, {}, /DeviceRemovedError/],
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

// ── Carried (5b4's link) ────────────────────────────────────────────────────

test("a carried passkey: listed -> locked seed and binding; not listed or no code -> refused, nothing stored", async () => {
  const ok = fake({ states: { [CARRIED]: state({ block: 4321 }) } });
  const c = await runSafeCarriedSignIn(ok.host, login(), { account: CARRIED, identitySeed: SEED });
  assert.deepEqual(c, { account: CARRIED, source: "envelope", identitySeed: SEED, checkSoon: false });
  assert.deepEqual(ok.log, [`switch ${CARRIED}`, `floor ${CARRIED} 4321`, `lock ${CARRIED} SEED`, `put ${StorageKeys.SAFE_ACCOUNT_BINDING}`]);

  const gone = fake({ states: { [CARRIED]: rising({ owners: [ELSEWHERE] }) } });
  await assert.rejects(runSafeCarriedSignIn(gone.host, login(), { account: CARRIED, identitySeed: SEED }), (e: SafeSignInRefusedError) => e.reason === "removed-or-unfinished");
  assert.deepEqual(gone.log, ["pin old"]);

  const early = fake({ states: { [CARRIED]: state({ deployed: false, owners: [] }) } });
  await assert.rejects(runSafeCarriedSignIn(early.host, login(), { account: CARRIED, identitySeed: SEED }), (e: SafeSignInRefusedError) => e.reason === "not-ready");
  assert.deepEqual(early.log, ["pin old"]);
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

test("20: an email key off its account is refused with the store's upgraded refusal, before any switch", async () => {
  const f = fake({ states: { [OWN]: rising({ owners: [ELSEWHERE] }) } });
  await assert.rejects(runSafeEmailSignIn(f.host, KEY), /upgraded words/);
  assert.deepEqual(f.log, [`upgraded ${KEY} ${OWN}`]);
});

test("email: threshold 2 is the threshold words, never upgraded", async () => {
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
