/**
 * Phase 5b3, Fable C9 (tests 23-24): the unlock's key-ring check reads the anchor through the store's
 * host - the Safe state read on Base under Safe. 5b4b-1: the unlock's own writes run on both stacks; under
 * Safe they go through the host's Safe handle, and in place of the v2 catch-up the ledger's account key is
 * only READ (Fable 5b4 consult Q3 test 15): a key that is not this device's is said, nothing is sent.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { hexToBytes } from "@noble/hashes/utils.js";
import { deriveOrganiserKey } from "@woco/shared/crypto/organiser-key";
import { currentSecretOf } from "../src/lib/auth/account-chain.js";
import { appOwnerAddress, appOwnerSigner } from "../src/lib/auth/safe-account.js";
import type { SafeCoOwnerHost } from "../src/lib/auth/safe-co-owner-flows.js";
import { enrolledKey, loadAccountChain, type AccountKeysHost, type KeysVerdict, type UnlockedSeed } from "../src/lib/keyring/account-keys.js";
import { FakeSafeChain } from "./fake-safe-chain.js";

const SEED_ADDR = `0x${"a1".repeat(20)}`;
const PARENT = `0x${"c2".repeat(20)}`;
const RING = "ab".repeat(32);
const SEED = `0x${"5e".repeat(32)}`;

function host(o: { anchor: string | null | "error"; chain: UnlockedSeed["chain"] }) {
  const calls: string[] = [];
  let verdict: KeysVerdict = "pending";
  const unlocked: UnlockedSeed = { seedAddress: SEED_ADDR, parent: PARENT, seed: SEED, expiresAt: null, chain: o.chain };
  const touch = (name: string) => () => {
    calls.push(name);
    throw new Error(`${name} must not run here`);
  };
  const h = {
    holdsBoxSeed: () => true,
    deviceRole: () => false,
    unlocked: () => unlocked,
    setChain: touch("setChain"),
    lockGen: () => 1,
    passkeyKeys: () => ({ seedKek: new Uint8Array(32) }) as never,
    ownerKey: () => null,
    self: () => SEED_ADDR,
    relock: touch("relock"),
    setVerdict: (v: KeysVerdict) => {
      verdict = v;
    },
    setNotice: touch("setNotice"),
    commitSigner: () => calls.push("commitSigner"),
    requireCurrentKeys: touch("requireCurrentKeys"),
    currentKeysConfirmed: touch("currentKeysConfirmed"),
    anchorMemo: () => null,
    setAnchorMemo: () => {},
    ensurePasskeyKey: touch("ensurePasskeyKey"),
    ensureKernel: touch("ensureKernel"),
    kernel: touch("kernel"),
    coOwnerHost: touch("coOwnerHost"),
    removeRecordAfterList: touch("removeRecordAfterList"),
    signTypedDataAsHolder: touch("signTypedDataAsHolder"),
    setRemovalProgress: touch("setRemovalProgress"),
    setPendingRemoval: touch("setPendingRemoval"),
    setRemovalDone: touch("setRemovalDone"),
    parent: () => PARENT,
    seedLockedMessage: () => "locked",
    readRingAnchor: async (account: string) => {
      calls.push(`anchor ${account}`);
      return o.anchor;
    },
    safe: () => null,
  } as unknown as AccountKeysHost;
  return { h, calls, verdict: () => verdict };
}

const chainAt = (ringRef: string) => ({ ringRef, gen: 1, secrets: [`0x${"11".repeat(32)}`] });

test("23: the unlock asks the host for the anchor; the ring it holds is current -> ok and the signer committed", async () => {
  const t = host({ anchor: RING, chain: chainAt(RING) });
  await loadAccountChain(t.h, SEED_ADDR, PARENT, 1, "unlock");
  assert.equal(t.verdict(), "ok");
  assert.deepEqual(t.calls.slice(0, 2), [`anchor ${PARENT}`, "commitSigner"]);
});

test("23: no answer from the anchor read -> nothing signs (verdict unknown, no signer)", async () => {
  const t = host({ anchor: "error", chain: chainAt(RING) });
  await loadAccountChain(t.h, SEED_ADDR, PARENT, 1, "unlock");
  assert.equal(t.verdict(), "unknown");
  assert.ok(!t.calls.includes("commitSigner"));
});

// ── 24 (5b4b-1): under Safe the unlock reads the account key and sends nothing ──

const K1 = hexToBytes("ac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80");
const K2 = hexToBytes("59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");
const THIS_DEVICE = (() => {
  const k = deriveOrganiserKey(currentSecretOf(SEED, chainAt(RING)));
  k.privateKey.fill(0);
  return k.address.toLowerCase();
})();
const FOREIGN = "0x00000000000000000000000000000000000000fa";

async function unlockUnderSafe(init: object, adoptedDuringConfirm?: UnlockedSeed["chain"]) {
  const store = new Map<string, string>([[enrolledKey(SEED_ADDR), RING]]); // already enrolled: the check alone runs
  (globalThis as { localStorage?: unknown }).localStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
  };
  const c = new FakeSafeChain(appOwnerAddress(K1), { deployed: true, owners: [appOwnerAddress(K1), appOwnerAddress(K2)], ring: RING, ...init });
  const e = c.env();
  let reads = 0;
  const sh: SafeCoOwnerHost = {
    account: () => c.account,
    signer: () => appOwnerSigner(K1, c.account, e.pins, () => c.sim.timestamp),
    lockedMessage: () => "locked",
    env: async () => (reads++, e),
  };
  const t = host({ anchor: RING, chain: chainAt(RING) });
  const notices: unknown[] = [];
  let now = t.h.unlocked()!;
  Object.assign(t.h, {
    safe: () => ({ coOwnerHost: async () => sh }),
    unlocked: () => now,
    // The confirm may adopt a newer generation (another passkey removed one): the check must use that one.
    currentKeysConfirmed: async () => {
      if (adoptedDuringConfirm) now = { ...now, chain: adoptedDuringConfirm };
      return true;
    },
    setNotice: (n: unknown) => void notices.push(n),
  });
  await loadAccountChain(t.h, SEED_ADDR, PARENT, 1, "unlock");
  for (let i = 0; i < 100 && reads === 0; i++) await new Promise((r) => setTimeout(r, 10));
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(reads > 0, "the account key was read");
  assert.equal(c.log.filter((x) => x.kind === "send").length, 0, "nothing sent");
  for (const kernel of ["coOwnerHost", "ensureKernel", "kernel"]) assert.ok(!t.calls.includes(kernel), `no Kernel: ${kernel}`);
  return notices;
}

test("24: under Safe a confirmed unlock reads the ledger's account key - another key is said, never moved", async () => {
  assert.deepEqual(await unlockUnderSafe({ accountKey: FOREIGN, accountKeyEpoch: 1, usedAccountKeys: [FOREIGN] }), ["attention"]);
});

test("24: the key compared is the one the CONFIRMED chain derives - a generation adopted during the confirm counts", async () => {
  const RING2 = "cd".repeat(32);
  const next = { ringRef: RING2, gen: 2, secrets: [`0x${"11".repeat(32)}`, `0x${"22".repeat(32)}`] };
  const k = deriveOrganiserKey(currentSecretOf(SEED, next));
  k.privateKey.fill(0);
  const adopted = k.address.toLowerCase();
  assert.notEqual(adopted, THIS_DEVICE);
  // The ledger already holds the adopted generation's key: quiet. Judged on the chain read before the confirm, it
  // would read as foreign and say "attention" to the person who just caught up.
  assert.deepEqual(await unlockUnderSafe({ ring: RING2, accountKey: adopted, accountKeyEpoch: 3, usedAccountKeys: [THIS_DEVICE, adopted] }, next), []);
  // And the generation left behind is now the foreign one.
  assert.deepEqual(await unlockUnderSafe({ ring: RING2, accountKey: THIS_DEVICE, accountKeyEpoch: 2, usedAccountKeys: [THIS_DEVICE] }, next), ["attention"]);
});

test("24 (Fable 5b4b-1 sign-off, change 2): a rotation landing after the confirm is not foreign - the held ring is compared first", async () => {
  // The confirm saw RING; by the key read another passkey's removal moved the ring and the key together.
  assert.deepEqual(await unlockUnderSafe({ ring: "ef".repeat(32), accountKey: FOREIGN, accountKeyEpoch: 1, usedAccountKeys: [FOREIGN] }), []);
});

test("24: under Safe this device's account key, or none set yet, is quiet", async () => {
  assert.deepEqual(await unlockUnderSafe({ accountKey: THIS_DEVICE, accountKeyEpoch: 2, usedAccountKeys: ["0x00000000000000000000000000000000000000cc", THIS_DEVICE] }), []);
  assert.deepEqual(await unlockUnderSafe({}), []);
});

test("the anchor is read only through the host: the unlock path imports no Kernel reader", () => {
  const src = readFileSync(new URL("../src/lib/keyring/account-keys.ts", import.meta.url), "utf8");
  const body = (name: string) => {
    const i = src.indexOf(name);
    const j = src.indexOf("\n}\n", i);
    return src.slice(i, j);
  };
  for (const fn of ["export async function readAnchor", "export async function loadAccountChain", "export async function verifyCurrentKeys", "async function syncKeyRing", "async function accountKeyAtUnlock"]) {
    assert.doesNotMatch(body(fn), /kernel-account/, fn);
  }
  assert.match(body("export async function readAnchor"), /await h\.readRingAnchor\(account\)/);
  assert.match(body("async function syncKeyRing"), /readAnchor: \(account\) => h\.readRingAnchor\(account\)/);
  assert.match(body("export async function loadAccountChain"), /if \(keys\) \{[\s\S]*enrolSelfOnce[\s\S]*removalLeftHere/);
  // The check never writes: it only reads, then at most says so.
  const check = body("async function accountKeyAtUnlock");
  assert.doesNotMatch(check, /safeFlip|safeSetRing|prepareSafeOp|removeCoOwners|moveOrganiserKey/);
  assert.match(check, /if \(!\(await h\.currentKeysConfirmed\(\)\)\) return;/);
});
