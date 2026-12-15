/**
 * A passkey account's later account secrets on the device (#186): locked under the
 * passkey like the seed, account-bound, with a window copy that closes with the seed's.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { passkeyAccountKeys } from "@woco/shared";

// --- minimal in-memory IndexedDB, as test/identity-seed.test.ts installs it ---
function installFakeIndexedDB() {
  const data = new Map<string, unknown>();
  const stores = new Set<string>();
  const fire = (req: Record<string, unknown>, result?: unknown) =>
    queueMicrotask(() => {
      req.result = result;
      (req.onsuccess as ((e: unknown) => void) | undefined)?.({ target: req });
    });
  const objectStore = () => ({
    get: (k: string) => { const req: Record<string, unknown> = {}; fire(req, data.has(k) ? data.get(k) : undefined); return req; },
    put: (v: unknown, k: string) => { const req: Record<string, unknown> = {}; data.set(k, v); fire(req); return req; },
    delete: (k: string) => { const req: Record<string, unknown> = {}; data.delete(k); fire(req); return req; },
    clear: () => { const req: Record<string, unknown> = {}; data.clear(); fire(req); return req; },
  });
  const db = {
    objectStoreNames: { contains: (n: string) => stores.has(n) },
    createObjectStore: (n: string) => { stores.add(n); return {}; },
    transaction: () => ({ objectStore }),
    onclose: null,
  };
  (globalThis as { indexedDB?: unknown }).indexedDB = {
    open: () => {
      const req: Record<string, unknown> = {};
      queueMicrotask(() => {
        req.result = db;
        (req.onupgradeneeded as ((e: unknown) => void) | undefined)?.({ target: req });
        (req.onsuccess as ((e: unknown) => void) | undefined)?.({ target: req });
      });
      return req;
    },
  };
}

installFakeIndexedDB();

const chainMod = await import("../src/lib/auth/account-chain.ts");
const { storeLockedChain, openLockedChain, writeChainWindow, restoreChainWindow, parseAccountChain, currentSecretOf, allSecretsOf, secretsThrough } = chainMod;

const SEED_ADDR = "0x" + "5a".repeat(20);
const PARENT = "0x" + "aa".repeat(20);
const PRF = passkeyAccountKeys("0x" + "11".repeat(32)).seedKek;
const S0 = "0x" + "00".repeat(31) + "01";
const S1 = "0x" + "01".repeat(32);
const S2 = "0x" + "02".repeat(32);
const CHAIN = { ringRef: "ab".repeat(32), gen: 2, secrets: [S1, S2] };
const POLICY = { mode: "device-window" as const, ms: 2 * 60 * 60_000 };

test("locked: opens with the same passkey for the same account, nothing else", async () => {
  await storeLockedChain(SEED_ADDR, PARENT, CHAIN, PRF);
  assert.deepEqual(await openLockedChain(SEED_ADDR, PARENT, PRF), CHAIN);
  assert.equal(await openLockedChain(SEED_ADDR, PARENT, passkeyAccountKeys("0x" + "22".repeat(32)).seedKek), null, "another passkey");
  assert.equal(await openLockedChain(SEED_ADDR, "0x" + "bb".repeat(20), PRF), null, "another account");
  assert.deepEqual(await openLockedChain(SEED_ADDR, PARENT, PRF), CHAIN, "a foreign try leaves it in place");
});

test("window: open until it closes, then gone; no chain = no copy", async () => {
  const now = 1_000_000;
  await writeChainWindow(SEED_ADDR, PARENT, CHAIN, now + 60_000);
  assert.deepEqual(await restoreChainWindow(SEED_ADDR, PARENT, POLICY, now), CHAIN);
  assert.equal(await restoreChainWindow(SEED_ADDR, PARENT, POLICY, now + 60_001), null, "expired");
  assert.equal(await restoreChainWindow(SEED_ADDR, PARENT, POLICY, now), null, "and deleted");
  await writeChainWindow(SEED_ADDR, PARENT, CHAIN, now + POLICY.ms + 1);
  assert.equal(await restoreChainWindow(SEED_ADDR, PARENT, POLICY, now), null, "dated past the policy");
  await writeChainWindow(SEED_ADDR, PARENT, CHAIN, now + 60_000);
  await writeChainWindow(SEED_ADDR, PARENT, null, now + 60_000);
  assert.equal(await restoreChainWindow(SEED_ADDR, PARENT, POLICY, now), null);
  await writeChainWindow(SEED_ADDR, PARENT, CHAIN, now + 60_000);
  assert.equal(await restoreChainWindow(SEED_ADDR, PARENT, { mode: "per-app-open" }, now), null, "no window under per-app-open");
});

test("the current secret is the newest generation; every secret keeps the seed and skips holes", () => {
  assert.equal(currentSecretOf(S0, null), S0);
  assert.equal(currentSecretOf(S0, CHAIN), S2);
  assert.deepEqual(allSecretsOf(S0, { ringRef: CHAIN.ringRef, gen: 2, secrets: ["", S2] }), [S0, S2]);
});

test("what a removal moves from: generation gen's secret and every earlier one, whatever the device adopted since (Fable 12-07 F1)", () => {
  // Before the flip: the device holds gen 1 and moves to gen 2 - its current secret is the old one.
  const at1 = { ringRef: CHAIN.ringRef, gen: 1, secrets: [S1] };
  assert.deepEqual(secretsThrough(S0, at1, 1), { current: S1, all: [S0, S1] });
  // Resumed after adopting gen 2: still generation 1's, never the new current S2.
  assert.deepEqual(secretsThrough(S0, CHAIN, 1), { current: S1, all: [S0, S1] });
  assert.notEqual(secretsThrough(S0, CHAIN, 1)!.current, currentSecretOf(S0, CHAIN));
  // The first removal on an account leaves the seed.
  assert.deepEqual(secretsThrough(S0, null, 0), { current: S0, all: [S0] });
  assert.deepEqual(secretsThrough(S0, CHAIN, 0), { current: S0, all: [S0] });
  assert.deepEqual(secretsThrough(S0, CHAIN, 2), { current: S2, all: [S0, S1, S2] });
  // A generation this device never held, or not yet: no keys to read under - never a guess.
  assert.equal(secretsThrough(S0, { ringRef: CHAIN.ringRef, gen: 2, secrets: ["", S2] }, 1), null);
  assert.deepEqual(secretsThrough(S0, { ringRef: CHAIN.ringRef, gen: 2, secrets: ["", S2] }, 2), { current: S2, all: [S0, S2] });
  assert.equal(secretsThrough(S0, CHAIN, 3), null);
  // Never past the chain's own generation, even where its list runs longer.
  assert.equal(secretsThrough(S0, { ringRef: CHAIN.ringRef, gen: 1, secrets: [S1, S2] }, 2), null);
  assert.equal(secretsThrough(S0, null, 1), null);
  assert.equal(secretsThrough(S0, CHAIN, -1), null);
  assert.equal(secretsThrough(S0, CHAIN, 1.5), null);
});

test("a chain read back is checked whole, never trusted half-read", () => {
  assert.deepEqual(parseAccountChain(CHAIN), CHAIN);
  const seen0 = { ringRef: CHAIN.ringRef, gen: 0, secrets: [] };
  assert.deepEqual(parseAccountChain(seen0), seen0, "a ring at generation 0: remembered, no secrets");
  assert.equal(currentSecretOf(S0, seen0), S0);
  for (const bad of [
    { ...CHAIN, gen: 3 },
    { ...CHAIN, secrets: [S1, ""] },
    { ...CHAIN, secrets: [S1, "0x12"] },
    { ...CHAIN, ringRef: "AB".repeat(32) },
    { ...CHAIN, gen: -1, secrets: [] },
    null,
  ]) {
    assert.equal(parseAccountChain(bad), null);
  }
});
