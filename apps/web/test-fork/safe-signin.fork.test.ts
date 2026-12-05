/**
 * The Safe sign-in against the REAL contracts on a Base fork (Phase 5b3, Fable reply "Base-fork cases",
 * 1-10). `npm run test:safe-fork -w @woco/web`; skipped without anvil; not in `npm test` (it needs the
 * network). The reads go through the app's own reader (`safeSignInReader` -> `readAccount` ->
 * `readSafeAccountState`) pointed at the fork; the sign-ins are `safe-store.ts`'s, with only device
 * storage and the Swarm reads (record, envelope) faked. Every account is new per run (random keys).
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { bytesToHex } from "@noble/hashes/utils.js";
import { encodeFunctionData, type Hex } from "viem";
import type { PasskeyAccountKeys } from "@woco/shared";
import { StorageKeys } from "@woco/shared/auth/constants";
import { KEY_RING_ANCHOR_ADDRESS } from "@woco/shared/keyring/anchor";
import { safeAccountAddress } from "@woco/shared/safe/account";
import { readSafeAccountState, safeAccountShapeIssues, type SafeAccountState } from "@woco/shared/safe/account-state";
import { SAFE_ACCOUNT_CHAIN_ID } from "@woco/shared/safe/stack";
import { appOwnerAddress, prepareSafeOp, tabSafeDeviceMarks, type PreparedSafeOp, type SafeAccountEnv, type SafeIntent, type SafeOpResult } from "../src/lib/auth/safe-account.js";
import type { PasskeyLogin } from "../src/lib/auth/passkey-account.js";
import type { SafePortabilityRead } from "../src/lib/auth/safe-portability.js";
import { readSafeStanding, SafeBackgroundCheck, SafeSignInRefusedError, signInStanding, type SafeStandingReader } from "../src/lib/auth/safe-signin.js";
import { raiseSafeFloor, readSafeRingAnchor, runSafeEmailSignIn, runSafePasskeySignIn, safeSignInReader, type SafeStoreHost } from "../src/lib/auth/safe-store.js";
import type { ContentFeedResult } from "../src/lib/swarm/content-feed.js";
import { anvilAvailable, forkEnv, forkSigner, randomKey, SAFE_ABI, startBaseFork, type Fork } from "./base-fork.js";

const HAVE_ANVIL = anvilAvailable();
const t = HAVE_ANVIL ? test : test.skip;
let f: Fork;
before(async () => {
  if (HAVE_ANVIL) f = await startBaseFork();
}, { timeout: 180_000 });
after(() => f?.stop());

const addr = (k: Uint8Array) => appOwnerAddress(k).toLowerCase();
const keys = (n: number) => Array.from({ length: n }, randomKey);
const ref = () => bytesToHex(randomKey());
const SEED = `0x${"5e".repeat(32)}`;
const LOCKED = `0x${"10".repeat(32)}`;

async function land(env: SafeAccountEnv, account: string, key: Uint8Array, intent: SafeIntent): Promise<SafeOpResult> {
  const p = await prepareSafeOp(env, account, forkSigner(key, account, env), intent);
  assert.equal(p.kind, "op", "expected an op");
  return (p as PreparedSafeOp).send();
}

/** A new account [first, ...more], deployed by its first op (adds go to the head of the list). */
async function account(env: SafeAccountEnv, first: Uint8Array, more: Uint8Array[] = [], ring?: string): Promise<string> {
  const a = safeAccountAddress(addr(first));
  if (more.length === 0) {
    await f.deployAccount(addr(first));
    if (ring) await land(env, a, first, { kind: "ring", ring: { prev: null, next: ring } });
    return a;
  }
  for (const [i, k] of more.entries()) await land(env, a, first, { kind: "addOwner", key: addr(k), ...(i === 0 && ring ? { ring: { prev: null, next: ring } } : {}) });
  return a;
}

/** The app's reader, pointed at the fork. */
const reader = (): SafeStandingReader => safeSignInReader({ readRpcs: [f.rpc] });

/** A new block every 300 ms while `run` waits: what a "not an owner" answer needs to be confirmed. */
async function whileMining<T>(run: () => Promise<T>): Promise<T> {
  const iv = setInterval(() => void f.mine(1).catch(() => {}), 300);
  try {
    return await run();
  } finally {
    clearInterval(iv);
  }
}

class Removed extends Error {}
class Upgraded extends Error {}

function login(k: Uint8Array, over: Partial<PasskeyLogin> = {}): PasskeyLogin {
  return {
    address: addr(k),
    privateKey: `0x${bytesToHex(k)}`,
    keys: { seedKek: new Uint8Array(32).fill(9) } as unknown as PasskeyAccountKeys,
    credentialId: "AQIDBAUGBwgJCgsMDQ4PEA",
    attachment: "platform",
    handleKind: null,
    replacedPin: { credentialId: "b2xk", transports: [] } as unknown as PasskeyLogin["replacedPin"],
    ...over,
  };
}

/** Storage and the Swarm reads faked; the account read is `read` (the fork). Every write is logged. */
function host(o: { read?: SafeStandingReader; binding?: Record<string, string>; envelope?: SafePortabilityRead; locked?: string } = {}) {
  const kv = new Map<string, unknown>();
  if (o.binding) kv.set(StorageKeys.SAFE_ACCOUNT_BINDING, o.binding);
  const log: string[] = [];
  const read = o.read ?? reader();
  const h: SafeStoreHost = {
    getKV: async <T>(k: string) => (kv.has(k) ? (structuredClone(kv.get(k)) as T) : null),
    putKV: async (k, v) => {
      log.push(`put ${k}`);
      kv.set(k, structuredClone(v));
    },
    readState: (a, minBlock) => read(a, minBlock),
    readEnvelope: async () => o.envelope ?? { status: "absent" },
    readRecord: async (): Promise<ContentFeedResult<unknown>> => ({ status: "absent" }),
    openLockedSeed: async () => o.locked ?? null,
    storeLockedSeed: async (_s, a) => void log.push(`lock ${a}`),
    clearSeedEverywhere: async () => void log.push("forget"),
    pendingRecord: () => null,
    restoreReplacedPin: async () => void log.push("pin"),
    switchTo: async (a) => void log.push(`switch ${a}`),
    // The real tab marks: the app's reader (`reader()`) honours what this raises.
    raiseFloor: (a, block) => {
      log.push(`floor ${a} ${block}`);
      raiseSafeFloor(a, block);
    },
    removedError: () => new Removed("removed"),
    upgradedError: async () => new Upgraded("upgraded"),
  };
  return { h, kv, log };
}

/** The server's rule 2, as it stands in its source (`apps/server/src/lib/auth/safe-signer.ts`). */
const SERVER_RULE = "return read.deployed && read.threshold === 1 && read.owners.includes(key.toLowerCase());";
const serverAdmits = (s: SafeAccountState, key: string) => s.deployed && s.threshold === 1 && s.owners.includes(key.toLowerCase());

t("1: undeployed - the key's own address is counterfactual, for another key undeployed-foreign; the own passkey commits", async () => {
  const [k1, k2] = keys(2) as [Uint8Array, Uint8Array];
  const a = safeAccountAddress(addr(k1));
  assert.equal(await f.code(a), "0x");
  const read = reader();
  assert.equal((await readSafeStanding(read, a, addr(k1))).standing, "counterfactual");
  assert.equal((await readSafeStanding(read, a, addr(k2))).standing, "undeployed-foreign");
  const own = host({ read });
  const c = await runSafePasskeySignIn(own.h, login(k1), "sign-in");
  assert.deepEqual([c.account, c.source, c.checkSoon, c.identitySeed], [a, "own", false, null]);
  // Bound elsewhere and not yet deployed there: a replica behind the binding's "owner" - commit, check soon.
  const bound = host({ read, binding: { [addr(k2)]: a }, locked: LOCKED });
  const b = await runSafePasskeySignIn(bound.h, login(k2), "sign-in");
  assert.deepEqual([b.account, b.source, b.checkSoon, b.identitySeed], [a, "bound", true, LOCKED]);
});

t("2: deployed by its first op - owner; the read is Base's, at the fork's block and time", async () => {
  const env = forkEnv(f);
  const [k1] = keys(1) as [Uint8Array];
  const a = safeAccountAddress(addr(k1));
  const r = await land(env, a, k1, { kind: "ring", ring: { prev: null, next: ref() } });
  assert.notEqual(await f.code(a), "0x", "the op deployed it");
  const s = await readSafeStanding(reader(), a, addr(k1));
  assert.equal(s.standing, "owner");
  assert.equal(s.state?.chainId, SAFE_ACCOUNT_CHAIN_ID);
  assert.ok(s.state!.block >= r.block);
  assert.equal(s.state!.timestamp, await f.timestamp());
});

t("3: deployed early by a third party through the factory - owner, and the passkey and email sign-ins commit", async () => {
  const [k1, e1] = keys(2) as [Uint8Array, Uint8Array];
  const a = await f.deployAccount(addr(k1));
  const ea = await f.deployAccount(addr(e1));
  assert.equal((await readSafeStanding(reader(), a, addr(k1))).standing, "owner");
  const p = await runSafePasskeySignIn(host().h, login(k1), "sign-in");
  assert.deepEqual([p.account, p.checkSoon], [a, false]);
  const e = await runSafeEmailSignIn(host().h, addr(e1));
  assert.deepEqual(e, { account: ea, checkSoon: false });
});

t("4: add k2 - owner; remove k1 - not-owner, confirmed only at a later block, and its sign-in refused with the pin put back", async () => {
  const env = forkEnv(f);
  const [k1, k2] = keys(2) as [Uint8Array, Uint8Array];
  const a = await account(env, k1, [k2]);
  const read = reader();
  assert.equal((await readSafeStanding(read, a, addr(k2))).standing, "owner");
  await land(env, a, k2, { kind: "removeOwners", keys: [addr(k1)] });
  assert.equal((await readSafeStanding(read, a, addr(k1))).standing, "not-owner");
  assert.equal((await readSafeStanding(read, a, addr(k2))).standing, "owner");
  // No new block: an unconfirmed "not an owner" is unread, never a removal.
  const still = await signInStanding(read, a, addr(k1), { confirmBudgetMs: 1_500, pollMs: 200 });
  assert.equal(still.standing, "unread");
  assert.equal((await whileMining(() => signInStanding(read, a, addr(k1)))).standing, "not-owner");
  const k1In = host({ read });
  await assert.rejects(whileMining(() => runSafePasskeySignIn(k1In.h, login(k1), "sign-in")), Removed);
  assert.deepEqual(k1In.log, ["pin"], "refused before any switch or write");
});

t("5: the background rule after a removal - no decision without a new block, one after a block is mined", async () => {
  const env = forkEnv(f);
  const [k1, k2] = keys(2) as [Uint8Array, Uint8Array];
  const a = await account(env, k1, [k2]);
  await land(env, a, k2, { kind: "removeOwners", keys: [addr(k1)] });
  let removed = 0;
  let chainNow = await f.timestamp();
  const check = (sleep: () => Promise<void>) =>
    new SafeBackgroundCheck({
      read: reader(),
      nowMs: Date.now,
      nowSecs: () => chainNow,
      stillSame: () => true,
      onRemoved: async () => void removed++,
      sleep,
    });
  assert.equal(await check(async () => {}).run(a, addr(k1)), "none");
  assert.equal(removed, 0);
  const mined = check(async () => {
    await f.mine(2);
    chainNow = await f.timestamp();
  });
  assert.equal(await mined.run(a, addr(k1), { force: true }), "removed");
  assert.equal(removed, 1);
  // The key still listed: nothing, however many blocks.
  assert.equal(await mined.run(a, addr(k2), { force: true }), "none");
  assert.equal(removed, 1);
});

t("6: threshold 2 set outside WoCo with k1 still listed - threshold, never not-owner; refused, nothing forgotten", async () => {
  const env = forkEnv(f);
  const [k1, k2, k3] = keys(3) as [Uint8Array, Uint8Array, Uint8Array];
  const a = await account(env, k1, [k2]);
  await f.execTx(a, k1, a, encodeFunctionData({ abi: SAFE_ABI, functionName: "addOwnerWithThreshold", args: [addr(k3) as Hex, 2n] }));
  const s = await readSafeStanding(reader(), a, addr(k1));
  assert.equal(s.standing, "threshold");
  assert.equal(serverAdmits(s.state!, addr(k1)), false, "the server refuses it too");
  const k1In = host();
  await assert.rejects(
    runSafePasskeySignIn(k1In.h, login(k1), "sign-in"),
    (e: unknown) => e instanceof SafeSignInRefusedError && e.reason === "threshold",
  );
  assert.deepEqual(k1In.log, ["pin"]);
  let removed = 0;
  const chainNow = await f.timestamp();
  const bg = new SafeBackgroundCheck({ read: reader(), nowMs: Date.now, nowSecs: () => chainNow, stillSame: () => true, onRemoved: async () => void removed++, sleep: () => f.mine(2) });
  assert.equal(await bg.run(a, addr(k1), { force: true }), "none");
  assert.equal(removed, 0);
});

t("7: email -> passkey swap - the email key is off, the passkey owns THE EMAIL KEY'S account; its own counterfactual is empty", async () => {
  const env = forkEnv(f);
  const [e1, p1] = keys(2) as [Uint8Array, Uint8Array];
  const a = await account(env, e1);
  await land(env, a, e1, { kind: "swapOwner", oldKey: addr(e1), newKey: addr(p1) });
  const read = reader();
  assert.equal((await readSafeStanding(read, a, addr(p1))).standing, "owner");
  assert.equal(await f.code(safeAccountAddress(addr(p1))), "0x", "the passkey's own account was never made");
  // The email key: upgraded, said so (confirmed at a later block).
  await assert.rejects(whileMining(() => runSafeEmailSignIn(host({ read }).h, addr(e1))), Upgraded);
  // The resolver's first two ways reach the account (C1).
  const bound = await runSafePasskeySignIn(host({ read, binding: { [addr(p1)]: a }, locked: LOCKED }).h, login(p1), "sign-in");
  assert.deepEqual([bound.account, bound.source, bound.identitySeed], [a, "bound", LOCKED]);
  const added = host({ read, envelope: { status: "found", value: { account: a, identitySeed: SEED, chainId: SAFE_ACCOUNT_CHAIN_ID } } });
  const viaEnvelope = await runSafePasskeySignIn(added.h, login(p1, { handleKind: "added" }), "sign-in");
  assert.deepEqual([viaEnvelope.account, viaEnvelope.source, viaEnvelope.identitySeed], [a, "envelope", SEED]);
  assert.equal(added.log.length, 4);
  assert.deepEqual([added.log[0], added.log[2], added.log[3]], [`switch ${a}`, `lock ${a}`, `put ${StorageKeys.SAFE_ACCOUNT_BINDING}`]);
  assert.match(added.log[1]!, new RegExp(`^floor ${a} \\d+$`), "the floor at the listing, before the binding");
  // C1's trap on real contracts: a MAIN handle with no binding resolves to its own, empty account.
  // Why 5b4's upgrade must mint an "added" handle (or bind before its swap lands).
  const trap = await runSafePasskeySignIn(host({ read }).h, login(p1), "sign-in");
  assert.equal(trap.account, safeAccountAddress(addr(p1)));
  assert.notEqual(trap.account, a);
});

t("8: removed then re-added - owner again past the device floor; one stale 'not listed' answer neither refuses nor forgets", async () => {
  const env = forkEnv(f);
  const [k1, k2] = keys(2) as [Uint8Array, Uint8Array];
  const a = await account(env, k1, [k2]);
  await land(env, a, k1, { kind: "removeOwners", keys: [addr(k2)] });
  const stale = await readSafeAccountState(f.rpc, a, KEY_RING_ANCHOR_ADDRESS);
  assert.ok(!stale.owners.includes(addr(k2)));
  const readd = await land(env, a, k1, { kind: "addOwner", key: addr(k2) });
  // A replica still at the removal answers first.
  const staleFirst = safeSignInReader({
    readRpcs: ["stale://", f.rpc],
    readStateAt: (url, acct) => (url === "stale://" ? Promise.resolve(stale) : readSafeAccountState(url, acct, KEY_RING_ANCHOR_ADDRESS)),
  });
  assert.equal((await readSafeStanding(staleFirst, a, addr(k2))).standing, "not-owner", "control: with no floor the stale answer is taken");
  // This device saw the re-add land (as the app's ops env records it): the stale answer is now below
  // the floor, so the next endpoint decides.
  tabSafeDeviceMarks().raiseFloor(a, readd.block);
  assert.equal((await readSafeStanding(staleFirst, a, addr(k2))).standing, "owner");
  const k2In = host({ read: staleFirst, binding: { [addr(k2)]: a }, locked: LOCKED });
  const c = await runSafePasskeySignIn(k2In.h, login(k2), "sign-in");
  assert.deepEqual([c.account, c.checkSoon], [a, false]);
  // A device with no floor gets the stale answer once: the second read (a later block) lists the key.
  let calls = 0;
  const live = reader();
  const once: SafeStandingReader = async (acct, minBlock) => (calls++ === 0 ? stale : live(acct, minBlock));
  let removed = 0;
  const chainNow = await f.timestamp();
  const bg = new SafeBackgroundCheck({ read: once, nowMs: Date.now, nowSecs: () => chainNow, stillSame: () => true, onRemoved: async () => void removed++, sleep: () => f.mine(2) });
  assert.equal(await bg.run(a, addr(k2), { force: true }), "none");
  assert.equal(removed, 0);
  assert.ok(calls >= 2, "a second read was made");
});

t("8b: added from another device, then a replica from before the add - no removal once this device saw the key listed", async () => {
  const other = forkEnv(f); // another device: its own marks, so nothing it lands raises this tab's floor
  const [k1, k2] = keys(2) as [Uint8Array, Uint8Array];
  const a = await account(other, k1);
  const before1 = await readSafeAccountState(f.rpc, a, KEY_RING_ANCHOR_ADDRESS);
  await f.mine(2);
  const before2 = await readSafeAccountState(f.rpc, a, KEY_RING_ANCHOR_ADDRESS);
  assert.ok(before2.block > before1.block && !before2.owners.includes(addr(k2)));
  const add = await land(other, a, k1, { kind: "addOwner", key: addr(k2) });
  // A replica still before the add, advancing: "deployed, k2 not listed" at rising blocks.
  let n = 0;
  const replica = safeSignInReader({ readRpcs: ["behind://"], readStateAt: async () => (n++ === 0 ? before1 : before2) });
  let removed = 0;
  const chainNow = await f.timestamp();
  const bg = () =>
    new SafeBackgroundCheck({ read: replica, nowMs: Date.now, nowSecs: () => chainNow, stillSame: () => true, onRemoved: async () => void removed++, sleep: async () => {} });
  // Control: with no floor for this account, that replica alone reads as k2's removal.
  assert.equal(await bg().run(a, addr(k2), { force: true }), "removed", "control: the replica is evidence without a floor");
  // k2 signs in on this device from the envelope; the chain lists it at or after the add.
  const signIn = host({ read: reader(), envelope: { status: "found", value: { account: a, identitySeed: SEED, chainId: SAFE_ACCOUNT_CHAIN_ID } } });
  const c = await runSafePasskeySignIn(signIn.h, login(k2, { handleKind: "added" }), "sign-in");
  assert.deepEqual([c.account, c.source], [a, "envelope"]);
  const floor = signIn.log.find((l) => l.startsWith(`floor ${a} `));
  assert.ok(floor && Number(floor.split(" ")[2]) >= add.block, "the floor is the block the key was listed at");
  assert.ok(signIn.log.indexOf(floor) < signIn.log.indexOf(`put ${StorageKeys.SAFE_ACCOUNT_BINDING}`), "the floor before the binding");
  // The same replica now: below the floor, so neither the check nor the next sign-in reads it.
  n = 0;
  assert.equal(await bg().run(a, addr(k2), { force: true }), "none");
  assert.equal(removed, 1, "only the control's");
  n = 0;
  const again = host({ read: replica, binding: { [addr(k2)]: a }, locked: LOCKED });
  const d = await runSafePasskeySignIn(again.h, login(k2, { handleKind: "added" }), "sign-in");
  assert.deepEqual([d.account, d.source, d.checkSoon], [a, "bound", true], "unread, not removed");
  assert.ok(!again.log.some((l) => l.startsWith("put ")), "the binding stays");
});

t("9: the ring - set through an op, the unlock's anchor read returns it; none set reads null", async () => {
  const env = forkEnv(f);
  const [k1, k2, k3] = keys(3) as [Uint8Array, Uint8Array, Uint8Array];
  const ring = ref();
  const a = await account(env, k1, [], ring);
  const read = reader();
  assert.equal(await readSafeRingAnchor(read, a), ring);
  assert.equal(await readSafeRingAnchor(read, await account(env, k2)), null);
  assert.equal(await readSafeRingAnchor(read, safeAccountAddress(addr(k3))), null, "undeployed");
});

t("10: a foreign module enabled outside WoCo - sign-in admits (owner, threshold 1), the shape issue is reported, as the server rules", async () => {
  const env = forkEnv(f);
  const [k1] = keys(1) as [Uint8Array];
  const a = await account(env, k1);
  const foreign = `0x${ref().slice(0, 40)}`;
  await f.execTx(a, k1, a, encodeFunctionData({ abi: SAFE_ABI, functionName: "enableModule", args: [foreign as Hex] }));
  const s = await readSafeStanding(reader(), a, addr(k1));
  assert.equal(s.standing, "owner");
  assert.ok(s.state!.modules.includes(foreign), "the read sees it");
  assert.ok(safeAccountShapeIssues(s.state!).length > 0, "reported, for an add or an upgrade to refuse on");
  assert.equal(serverAdmits(s.state!, addr(k1)), true);
  const server = readFileSync(new URL("../../server/src/lib/auth/safe-signer.ts", import.meta.url), "utf8");
  assert.ok(server.includes(SERVER_RULE), "the server's rule is still the one compared here");
  const c = await runSafePasskeySignIn(host().h, login(k1), "sign-in");
  assert.equal(c.account, a);
});
