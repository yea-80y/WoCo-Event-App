/**
 * safe-signer.ts end to end against a scripted chain: ports the flows of
 * kernel-owner-rotation (#200/#273), kernel-owner-bounds (#163/#210 + budget) and
 * kernel-co-owners (removal floors, evidence), plus the case that made the read a SET:
 * a swap seen only through the new key must retire the old key against a lagging replica.
 */

import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { safeAccountAddress } from "@woco/shared/safe/account";
import type { SafeOwnersRead } from "@woco/shared/safe/owner-read";
import type { SafeFetchResult } from "../src/lib/auth/safe-signer.js";

const cwd = process.cwd();
const realNow = Date.now;
let dir: string;
let now = 1_000_000_000;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "woco-safe-signer-"));
  process.chdir(dir);
  now = 1_000_000_000;
  Date.now = () => now;
});
afterEach(() => {
  Date.now = realNow;
  process.chdir(cwd);
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
});

const FIRST = "0x00000000000000000000000000000000000000f1";
const NEW = "0x00000000000000000000000000000000000000b2";
const OTHER = "0x00000000000000000000000000000000000000c3";
const ACCOUNT = safeAccountAddress(FIRST);
const addr = (n: number) => `0x${n.toString(16).padStart(40, "0")}`;
const dep = (owners: string[], block: number, threshold = 1): SafeOwnersRead => ({ block, deployed: true, owners: [...owners].sort(), threshold });
const nocode = (block: number): SafeOwnersRead => ({ block, deployed: false, owners: [], threshold: 0 });
const quiet = <T>(f: () => Promise<T>): Promise<T> => {
  const w = console.warn;
  const l = console.log;
  console.warn = () => {};
  console.log = () => {};
  return f().finally(() => {
    console.warn = w;
    console.log = l;
  });
};

let reads = 0;
async function setup(chain: (account: string) => SafeFetchResult | Promise<SafeFetchResult>) {
  const signer = await import("../src/lib/auth/safe-signer.js");
  const store = await import("../src/lib/auth/safe-accounts.js");
  signer._resetSafeSignerForTests();
  store._resetSafeAccountsForTests();
  reads = 0;
  let current = chain;
  signer._setSafeOwnersFetchForTests(async (a) => {
    reads++;
    return current(a);
  });
  const setChain = (c: typeof chain) => {
    current = c;
  };
  const allowed = (key: string, account = ACCOUNT, opts = {}) => quiet(() => signer.isSafeSigner(key, account, opts));
  return { signer, store, setChain, allowed };
}
const MIN = 60 * 1000;

test("never seen, no code: the first key signs, no other key does, and nothing is recorded", async () => {
  const { store, allowed } = await setup(() => nocode(10));
  assert.equal(await allowed(FIRST), true);
  assert.equal(await allowed(OTHER), false);
  assert.equal(store.isSafeAccountKnownDeployed(ACCOUNT), false);
});

test("a deployed read settles it both ways: an added key signs, the first key off the set does not", async () => {
  const { allowed } = await setup(() => dep([NEW], 100));
  assert.equal(await allowed(NEW), true);
  assert.equal(await allowed(FIRST), false, "its counterfactual still matches; the chain says no");
  assert.equal(await allowed(OTHER), false);
});

test("#210: a read presented by a non-owner creates no record; a confirmed one does", async () => {
  const { store, signer, allowed } = await setup(() => dep([FIRST, NEW], 100));
  assert.equal(await allowed(OTHER), false);
  assert.equal(store.getSafeOwnerRecord(ACCOUNT), undefined);
  signer._resetSafeSignerForTests();
  assert.equal(await allowed(NEW), true);
  assert.deepEqual(store.getSafeOwnerRecord(ACCOUNT), { owners: [NEW, FIRST].sort(), threshold: 1, block: 100 });
});

test("#210: a cache hit that confirms a key records the account the unconfirmed read left unrecorded", async () => {
  const { store, allowed } = await setup(() => dep([FIRST, NEW], 100));
  assert.equal(await allowed(OTHER), false);
  assert.equal(reads, 1);
  assert.equal(await allowed(NEW), true);
  assert.equal(reads, 1, "confirmed from cache");
  assert.ok(store.getSafeOwnerRecord(ACCOUNT));
});

test("#210: the FIRST key reading itself off the set records the account and floors that key", async () => {
  const { store, allowed } = await setup(() => dep([NEW], 100));
  assert.equal(await allowed(FIRST), false);
  assert.deepEqual(store.getSafeOwnerRecord(ACCOUNT)?.owners, [NEW]);
  assert.equal(store.safeKeyRemovedBlock(ACCOUNT, FIRST), 100);
});

test("#210: an existing record is updated by any fresh read; a read with no presenter creates none", async () => {
  const { store, signer, setChain, allowed } = await setup(() => dep([FIRST, NEW], 100));
  assert.deepEqual(await quiet(() => signer.refreshSafeAccount(ACCOUNT, undefined)), dep([FIRST, NEW], 100));
  assert.equal(store.getSafeOwnerRecord(ACCOUNT), undefined, "no presenter: nothing created");
  assert.equal(await allowed(NEW), true);
  setChain(() => dep([NEW], 200));
  now += 2 * MIN;
  assert.equal(await allowed(OTHER), false, "an unconfirmed presenter");
  assert.deepEqual(store.getSafeOwnerRecord(ACCOUNT), { owners: [NEW], threshold: 1, block: 200 });
  assert.equal(store.safeKeyRemovedBlock(ACCOUNT, FIRST), 200);
});

test("THE SET: a swap seen only through the NEW key retires the OLD key against a lagging replica", async () => {
  const { setChain, allowed } = await setup(() => dep([FIRST], 100));
  assert.equal(await allowed(FIRST), true);
  setChain(() => dep([NEW], 200)); // the swap, read only by the new key
  now += 2 * MIN;
  assert.equal(await allowed(NEW), true);
  setChain(() => dep([FIRST], 150)); // a replica from before the swap, asked by the old key
  now += 2 * MIN;
  assert.equal(await allowed(FIRST), false);
  setChain(() => "error");
  assert.equal(await allowed(FIRST), false, "and an unreadable chain does not bring it back");
});

test("#200: the lagging read is never cached - the cache stays on the newer set", async () => {
  const { setChain, allowed } = await setup(() => dep([NEW], 200));
  assert.equal(await allowed(NEW), true);
  setChain(() => dep([FIRST], 150));
  assert.equal(await allowed(FIRST), false); // cached denial -> re-read -> stale
  const before = reads;
  assert.equal(await allowed(NEW), true);
  assert.equal(reads, before, "NEW still confirmed from the cached set at block 200");
});

test("#200: the same set from any block is accepted, and the record keeps its change-point", async () => {
  const { store, setChain, allowed } = await setup(() => dep([FIRST], 100));
  assert.equal(await allowed(FIRST), true);
  for (const block of [90, 150]) {
    setChain(() => dep([FIRST], block));
    now += 2 * MIN;
    assert.equal(await allowed(FIRST), true, String(block));
    assert.equal(store.getSafeOwnerRecord(ACCOUNT)?.block, 100, `steady traffic moves nothing (${block})`);
  }
});

test("#200: a key removed can come back at a later block, and loses its floor", async () => {
  const { store, setChain, allowed } = await setup(() => dep([NEW], 200));
  assert.equal(await allowed(FIRST), false);
  assert.equal(store.safeKeyRemovedBlock(ACCOUNT, FIRST), 200);
  setChain(() => dep([FIRST, NEW], 300));
  now += 2 * MIN;
  assert.equal(await allowed(FIRST), true);
  assert.equal(store.safeKeyRemovedBlock(ACCOUNT, FIRST), undefined);
});

test("#200: a set seen again at a later block raises the bar - a replica from a window in between is stale", async () => {
  // Recorded {FIRST} at 100, seen again at 500. Outside WoCo, NEW was added at 200 and
  // removed at 400. A replica lagging at 300 shows {FIRST, NEW}: older than what we know.
  const { store, setChain, allowed } = await setup(() => dep([FIRST], 100));
  assert.equal(await allowed(FIRST), true);
  setChain(() => dep([FIRST], 500));
  now += 2 * MIN;
  assert.equal(await allowed(FIRST), true);
  setChain(() => dep([FIRST], 90)); // jitter from an older replica must not LOWER the bar
  now += 2 * MIN;
  assert.equal(await allowed(FIRST), true);
  setChain(() => dep([FIRST, NEW], 300));
  now += 2 * MIN;
  assert.equal(await allowed(NEW), false);
  assert.deepEqual(store.getSafeOwnerRecord(ACCOUNT), { owners: [FIRST], threshold: 1, block: 100 }, "the record did not move");
  setChain(() => dep([FIRST, NEW], 600));
  assert.equal(await allowed(NEW), true, "a genuinely later set is still a change");
});

test("#200: the order survives a restart - a stale read after a deploy is still discarded", async () => {
  const { signer, store, setChain, allowed } = await setup(() => dep([NEW], 200));
  assert.equal(await allowed(NEW), true);
  signer._resetSafeSignerForTests();
  store._resetSafeAccountsForTests(); // the restart
  setChain(() => dep([FIRST], 150));
  assert.equal(await allowed(FIRST), false);
});

test("known deployed: no code (lagging or not) and an unreadable chain both refuse, counterfactual or not", async () => {
  const { setChain, allowed } = await setup(() => dep([FIRST], 100));
  assert.equal(await allowed(FIRST), true);
  for (const [what, read] of [
    ["no code from an older block", () => nocode(50)],
    ["no code from a later block", () => nocode(300)],
    ["unreadable", () => "error" as const],
  ] as const) {
    setChain(read);
    now += 2 * MIN;
    assert.equal(await allowed(FIRST), false, what);
  }
});

test("threshold: an owner under a raised threshold gets no session; the change floors nobody", async () => {
  const { store, setChain, allowed } = await setup(() => dep([FIRST, NEW], 100));
  assert.equal(await allowed(FIRST), true);
  setChain(() => dep([FIRST, NEW], 200, 2));
  now += 2 * MIN;
  assert.equal(await allowed(FIRST), false);
  assert.equal(await allowed(NEW), false);
  assert.equal(store.getSafeOwnerRecord(ACCOUNT)?.threshold, 2);
  assert.equal(store.safeKeyRemovedBlock(ACCOUNT, FIRST), undefined);
  assert.equal(store.safeKeyRemovedBlock(ACCOUNT, NEW), undefined);
});

test("#273: a cached denial re-reads - a key added a moment ago passes on first contact", async () => {
  const { setChain, allowed } = await setup(() => dep([FIRST], 100));
  assert.equal(await allowed(FIRST), true);
  setChain(() => dep([FIRST, NEW], 110));
  assert.equal(await allowed(NEW), true);
  assert.equal(reads, 2);
});

test("#273: a cached confirmation costs no chain read", async () => {
  const { allowed } = await setup(() => dep([FIRST], 100));
  await allowed(FIRST);
  await allowed(FIRST);
  assert.equal(reads, 1);
});

test("TTL: a deployed set confirms for 60 s, then is read again", async () => {
  const { allowed } = await setup(() => dep([FIRST], 100));
  await allowed(FIRST);
  now += MIN - 1;
  await allowed(FIRST);
  assert.equal(reads, 1);
  now += 1;
  await allowed(FIRST);
  assert.equal(reads, 2, "expired at exactly 60 s");
});

test("TTL: a removed key's cached confirmation ends within 60 s with no other traffic", async () => {
  const { setChain, allowed } = await setup(() => dep([FIRST, NEW], 100));
  assert.equal(await allowed(NEW), true);
  setChain(() => dep([FIRST], 200));
  now += 30 * 1000;
  assert.equal(await allowed(NEW), true, "inside the 60 s window");
  now += 31 * 1000;
  assert.equal(await allowed(NEW), false);
});

test("TTL: an undeployed answer confirms for 5 minutes", async () => {
  const { allowed } = await setup(() => nocode(10));
  await allowed(FIRST);
  now += 5 * MIN - 1;
  await allowed(FIRST);
  assert.equal(reads, 1);
  now += 2;
  await allowed(FIRST);
  assert.equal(reads, 2);
});

test("#163: concurrent requests for one account share a single chain read", async () => {
  let release!: (r: SafeOwnersRead) => void;
  const pending = new Promise<SafeOwnersRead>((r) => (release = r));
  const { allowed } = await setup(() => pending);
  const all = Promise.all([allowed(FIRST), allowed(NEW), allowed(OTHER)]);
  release(dep([FIRST, NEW], 100));
  assert.deepEqual(await all, [true, true, false]);
  assert.equal(reads, 1);
});

test("#163: a failed read is not remembered - the next request asks the chain again", async () => {
  const { allowed } = await setup(() => "error");
  assert.equal(await allowed(FIRST), true, "never seen: the counterfactual");
  assert.equal(await allowed(FIRST), true);
  assert.equal(reads, 2);
});

test("#163: the cache is capped - varying the account cannot grow it without bound", async () => {
  const { signer, allowed } = await setup(() => nocode(10));
  for (let i = 1; i <= 5_010; i++) await allowed(OTHER, addr(i));
  assert.equal(signer._safeCacheSizeForTests(), 5_000);
});

test("rejected bound: no counterfactual short-circuit - a never-seen first key is still read", async () => {
  const { allowed } = await setup(() => dep([NEW], 100));
  assert.equal(await allowed(FIRST), false);
  assert.equal(reads, 1);
});

test("budget: over budget, a never-seen first key falls back; a known-deployed one is refused with no read", async () => {
  const { setChain, signer, allowed } = await setup(() => dep([NEW], 100));
  const none = { chainReadAllowed: () => false };
  assert.equal(await allowed(FIRST, ACCOUNT, none), true, "never seen: the counterfactual");
  assert.equal(reads, 0);
  assert.equal(await allowed(NEW), true); // now recorded
  signer._resetSafeSignerForTests();
  setChain(() => dep([NEW], 100));
  reads = 0;
  assert.equal(await allowed(FIRST, ACCOUNT, none), false);
  assert.equal(reads, 0);
});

test("budget: a cache hit and a read already running cost nothing", async () => {
  let asked = 0;
  const counting = { chainReadAllowed: () => (asked++, true) };
  let release!: (r: SafeOwnersRead) => void;
  const pending = new Promise<SafeOwnersRead>((r) => (release = r));
  const { allowed } = await setup(() => pending);
  const a = allowed(FIRST, ACCOUNT, counting);
  const b = allowed(FIRST, ACCOUNT, counting);
  release(dep([FIRST], 100));
  await Promise.all([a, b]);
  assert.equal(asked, 1, "the second caller joined the running read");
  await allowed(FIRST, ACCOUNT, counting);
  assert.equal(asked, 1, "a cache hit draws nothing");
});

test("budget can only withhold: over budget never admits a key the chain refuses", async () => {
  const { allowed } = await setup(() => dep([NEW], 100));
  await allowed(NEW);
  for (const key of [FIRST, OTHER]) assert.equal(await allowed(key, ACCOUNT, { chainReadAllowed: () => false }), false, key);
});

test("sponsored: an unknown read gives the first key no fallback; a no-code read still does", async () => {
  const { store, setChain, allowed } = await setup(() => "error");
  store.markSafeAccountSponsored(ACCOUNT, { unlocked: true });
  assert.equal(await allowed(FIRST), false);
  assert.equal(await allowed(FIRST, ACCOUNT, { chainReadAllowed: () => false }), false, "over budget is unknown too");
  setChain(() => nocode(10));
  assert.equal(await allowed(FIRST), true);
});

test("rule 10: a refresh never joins a read already running, and binds a removal at once", async () => {
  let release!: (r: SafeOwnersRead) => void;
  const { signer, setChain, allowed } = await setup(() => dep([FIRST, NEW], 100));
  assert.equal(await allowed(NEW), true);
  now += 2 * MIN;
  setChain(() => new Promise<SafeOwnersRead>((r) => (release = r)));
  const old = allowed(NEW); // a read that started before the removal
  setChain(() => dep([FIRST], 200));
  const fresh = await quiet(() => signer.refreshSafeAccount(ACCOUNT, FIRST));
  assert.deepEqual(fresh, dep([FIRST], 200));
  assert.equal(reads, 3, "the refresh made its own read");
  release(dep([FIRST, NEW], 100));
  assert.equal(await old, false, "the older answer is stale against the refreshed set");
  assert.equal(await allowed(NEW), false);
});

test("rule 14: a refresh with the landing block answers 'behind' for a lagging replica and uses it for nothing", async () => {
  const { signer, store, setChain, allowed } = await setup(() => dep([FIRST, NEW], 100));
  assert.equal(await allowed(NEW), true); // recorded {FIRST, NEW} @100, cached
  // The client's removal of NEW landed at 200; the replica that answers is at 150.
  setChain(() => dep([FIRST, NEW], 150));
  assert.equal(await quiet(() => signer.refreshSafeAccount(ACCOUNT, FIRST, { minBlock: 200 })), "behind");
  assert.equal(store.getSafeOwnerRecord(ACCOUNT)?.block, 100, "not recorded");
  const before = reads;
  setChain(() => dep([FIRST], 200));
  assert.equal(await allowed(NEW), false, "the lagging answer was not cached: the next check re-reads");
  assert.equal(reads, before + 1);
  // The client retries; a read at the landing block settles it.
  assert.deepEqual(await quiet(() => signer.refreshSafeAccount(ACCOUNT, FIRST, { minBlock: 200 })), dep([FIRST], 200));
  assert.equal(store.safeKeyRemovedBlock(ACCOUNT, NEW), 200);
});

test("rule 14: minBlock creates nothing on a 'behind' read, and a malformed one reads nothing", async () => {
  const { signer, store } = await setup(() => dep([FIRST, NEW], 150));
  assert.equal(await quiet(() => signer.refreshSafeAccount(ACCOUNT, FIRST, { minBlock: 151 })), "behind");
  assert.equal(store.getSafeOwnerRecord(ACCOUNT), undefined, "no record from a read older than the caller's change");
  assert.equal(signer._safeCacheSizeForTests(), 0, "and no cache entry");
  const before = reads;
  for (const bad of [-1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(await quiet(() => signer.refreshSafeAccount(ACCOUNT, FIRST, { minBlock: bad })), "error", String(bad));
  }
  assert.equal(reads, before, "no read for a malformed minBlock");
  assert.deepEqual(await quiet(() => signer.refreshSafeAccount(ACCOUNT, FIRST, { minBlock: 150 })), dep([FIRST, NEW], 150), "at the block counts");
});

test("noteSafeOwnerRemoved floors only on evidence, only on a recorded account, never on error", async () => {
  const { signer, store, setChain, allowed } = await setup(() => dep([FIRST, NEW], 100));
  const note = (key: string, opts = {}) => quiet(() => signer.noteSafeOwnerRemoved(key, ACCOUNT, opts));
  assert.equal(await note(OTHER, { knownDevice: true }), false, "no record yet: nothing floored, file not grown");
  assert.equal(await allowed(FIRST), true); // recorded {FIRST, NEW} @100
  assert.equal(await note(NEW, { presenter: FIRST }), false, "still on the set");
  assert.equal(await note(NEW, { presenter: FIRST, knownDevice: true }), false, "still on the set, device record or not");
  assert.equal(store.safeKeyRemovedBlock(ACCOUNT, NEW), undefined, "a current owner is never floored");
  setChain(() => dep([FIRST], 200));
  assert.equal(await note(NEW, { presenter: FIRST }), true, "the read itself floored the key we had on record");
  assert.equal(store.safeKeyRemovedBlock(ACCOUNT, NEW), 200);
  assert.equal(await note(OTHER), false, "never seen on the set, no device record: no evidence");
  assert.equal(store.safeKeyRemovedBlock(ACCOUNT, OTHER), undefined);
  assert.equal(await note(OTHER, { knownDevice: true }), true, "a device record is evidence it was on");
  assert.equal(store.safeKeyRemovedBlock(ACCOUNT, OTHER), 200);
  setChain(() => "error");
  assert.equal(await note(FIRST, { knownDevice: true }), false);
});

test("noteSafeOwnerRemoved: the first key needs no device record - it was on the set at creation", async () => {
  // Recorded by NEW with FIRST already gone: no read ever showed FIRST on the set.
  const { signer, store, allowed } = await setup(() => dep([NEW, OTHER], 100));
  assert.equal(await allowed(NEW), true);
  assert.equal(store.safeKeyRemovedBlock(ACCOUNT, FIRST), undefined);
  assert.equal(await quiet(() => signer.noteSafeOwnerRemoved(FIRST, ACCOUNT, { presenter: NEW })), true);
  assert.equal(store.safeKeyRemovedBlock(ACCOUNT, FIRST), 100);
});

test("an older answer landing after a newer one never replaces it in the cache, record or not", async () => {
  let release!: (r: SafeOwnersRead) => void;
  const { signer, setChain, allowed } = await setup(() => new Promise<SafeOwnersRead>((r) => (release = r)));
  const old = allowed(OTHER); // unconfirmed: creates no record
  setChain(() => dep([NEW], 200));
  assert.deepEqual(await quiet(() => signer.refreshSafeAccount(ACCOUNT, undefined)), dep([NEW], 200));
  release(dep([FIRST], 100));
  assert.equal(await old, false);
  setChain(() => dep([NEW], 200));
  const before = reads;
  assert.equal(await allowed(FIRST), false, "the cache holds block 200, not the late block-100 answer");
  assert.equal(reads, before + 1, "and the denial was re-read, not confirmed");
});

test("rule 10: a failed refresh still drops the cached confirmation, and a refresh draws budget even beside a running read", async () => {
  const { signer, setChain, allowed } = await setup(() => dep([FIRST, NEW], 100));
  assert.equal(await allowed(NEW), true);
  setChain(() => "error");
  assert.equal(await quiet(() => signer.refreshSafeAccount(ACCOUNT, FIRST)), "error");
  setChain(() => dep([FIRST], 200));
  const before = reads;
  assert.equal(await allowed(NEW), false);
  assert.equal(reads, before + 1, "no cached confirmation survived the refresh");
  let asked = 0;
  const releases: ((r: SafeOwnersRead) => void)[] = [];
  now += 2 * MIN;
  setChain(() => new Promise<SafeOwnersRead>((r) => releases.push(r)));
  const running = allowed(FIRST);
  await quiet(async () => {
    const refreshing = signer.refreshSafeAccount(ACCOUNT, FIRST, { chainReadAllowed: () => (asked++, true) });
    await new Promise((r) => setImmediate(r));
    assert.equal(releases.length, 2, "the refresh started its own read beside the running one");
    for (const release of releases) release(dep([FIRST], 200));
    await refreshing;
  });
  await running;
  assert.equal(asked, 1);
});

test("'removed' only on evidence: a key behind a fresh add on a lagging replica is refused, not removed", async () => {
  const { signer, setChain, allowed } = await setup(() => dep([FIRST], 100));
  assert.equal(await allowed(FIRST), true);
  setChain(() => dep([FIRST], 100)); // NEW was just added; this replica has not seen it
  assert.equal(await allowed(NEW), false);
  assert.equal(signer.safeKeyRemovedAt(ACCOUNT, NEW), undefined, "no floor: the device must not be told it was removed");
});

// ── Phase 2 sign-off findings (Fable, 12-02): one test per case of its script ──

test("finding 1: a floor orders reads across a restart - a replica from before the removal is stale", async () => {
  // Recorded {FIRST} at 100. NEW was added and removed between our reads; the removal route
  // floored it at 450. After a restart nothing newer is in memory, only the floor on disk.
  const { signer, store, setChain, allowed } = await setup(() => dep([FIRST], 100));
  assert.equal(await allowed(FIRST), true);
  setChain(() => dep([FIRST], 450));
  assert.equal(await quiet(() => signer.noteSafeOwnerRemoved(NEW, ACCOUNT, { presenter: FIRST, knownDevice: true })), true);
  signer._resetSafeSignerForTests(); // a restart
  setChain(() => dep([FIRST, NEW], 300));
  assert.equal(await allowed(NEW), false);
  assert.equal(store.safeKeyRemovedBlock(ACCOUNT, NEW), 450, "the floor survived the stale read");
  assert.deepEqual(store.getSafeOwnerRecord(ACCOUNT), { owners: [FIRST], threshold: 1, block: 100 });
  setChain(() => dep([FIRST, NEW], 450));
  assert.equal(await allowed(NEW), false, "the floor's own block is stale too");
  setChain(() => dep([FIRST, NEW], 600));
  assert.equal(await allowed(NEW), true, "a genuine re-add, later than the floor");
  assert.equal(store.safeKeyRemovedBlock(ACCOUNT, NEW), undefined, "and it clears the floor");
});

test("finding 2: with no record, a late older answer for a removed key is stale against the newer answer held", async () => {
  // A third key's read cached {NEW}@200 (no record: OTHER is not on it). The removed first
  // key's request then gets a lagging {FIRST}@100.
  const { signer, store, setChain, allowed } = await setup(() => dep([NEW], 200));
  assert.equal(await allowed(OTHER), false);
  assert.equal(store.getSafeOwnerRecord(ACCOUNT), undefined);
  setChain(() => dep([FIRST], 100));
  assert.equal(await allowed(FIRST), false);
  assert.equal(store.getSafeOwnerRecord(ACCOUNT), undefined, "and the late answer recorded nothing");
  setChain(() => dep([FIRST], 200));
  assert.equal(await allowed(FIRST), false, "another set at the SAME block is stale too: one block, one state");
  assert.equal(store.getSafeOwnerRecord(ACCOUNT), undefined);
  // A refresh that fails ends the confirmation but keeps the ordering.
  setChain(() => "error");
  assert.equal(await quiet(() => signer.refreshSafeAccount(ACCOUNT, undefined)), "error");
  setChain(() => dep([FIRST], 100));
  assert.equal(await allowed(FIRST), false, "still stale after a failed refresh");
  setChain(() => nocode(150));
  assert.equal(await allowed(FIRST), false, "no code from before a deployed answer is stale too");
});

test("finding 2: over budget, the first key gets no fallback while a deployed answer is held, record or not", async () => {
  const { store, allowed } = await setup(() => dep([NEW], 200));
  assert.equal(await allowed(OTHER), false);
  assert.equal(store.isSafeAccountKnownDeployed(ACCOUNT), false, "nothing on disk");
  now += 10 * MIN; // long past the TTL: the held answer still orders and still says deployed
  assert.equal(await allowed(FIRST, ACCOUNT, { chainReadAllowed: () => false }), false);
});

test("finding 3: code that is not a Safe we accept refuses every key, the first one too; nothing cached or recorded", async () => {
  const { signer, store, setChain, allowed } = await setup(() => "not-safe");
  for (const key of [FIRST, NEW]) assert.equal(await allowed(key), false, key);
  assert.equal(signer._safeCacheSizeForTests(), 0);
  assert.equal(store.getSafeOwnerRecord(ACCOUNT), undefined);
  assert.equal(await quiet(() => signer.refreshSafeAccount(ACCOUNT, FIRST)), "not-safe");
  assert.equal(await quiet(() => signer.noteSafeOwnerRemoved(NEW, ACCOUNT, { presenter: FIRST, knownDevice: true })), false);
  setChain(() => "error");
  assert.equal(await allowed(FIRST), true, "an unreadable chain is still unknown: the counterfactual");
});

test("Phase 4 note: marking an account sponsored ends a cached no-code confirmation at once; deployed ones stay", async () => {
  const { signer, store, setChain, allowed } = await setup(() => nocode(10));
  assert.equal(await allowed(FIRST), true);
  setChain(() => dep([NEW], 20)); // deployed and swapped, within the 5-minute answer
  signer.noteSafeAccountSponsored(ACCOUNT, { unlocked: true });
  assert.equal(store.isSafeAccountSponsored(ACCOUNT), true);
  const before = reads;
  assert.equal(await allowed(FIRST), false);
  assert.equal(reads, before + 1, "the no-code answer no longer confirmed");
  assert.equal(await allowed(NEW), true);
  signer.noteSafeAccountSponsored(ACCOUNT, { unlocked: true });
  assert.equal(await allowed(NEW), true);
  assert.equal(reads, before + 1, "a deployed answer keeps confirming, before and after another mark");
});

// ── Phase 5 (Fable consult 12-03): leftAt, and the floor guard on a cached confirmation ──

test("2c leftAt: the server time a key is read leaving the set; kept when it comes back; the latest removal wins", async () => {
  const { signer, store, setChain, allowed } = await setup(() => dep([FIRST, NEW], 10));
  assert.equal(await allowed(NEW), true);
  assert.equal(signer.safeKeyLeftAt(ACCOUNT, NEW), undefined);
  now += MIN + 1;
  const firstLeft = now;
  setChain(() => dep([FIRST], 20));
  assert.equal(await allowed(FIRST), true);
  assert.equal(signer.safeKeyLeftAt(ACCOUNT, NEW), firstLeft);
  now += MIN + 1;
  setChain(() => dep([FIRST, NEW], 30));
  assert.equal(await allowed(NEW), true);
  assert.equal(store.safeKeyRemovedBlock(ACCOUNT, NEW), undefined, "added back: the floor goes");
  assert.equal(signer.safeKeyLeftAt(ACCOUNT, NEW), firstLeft, "added back: leftAt stays");
  now += MIN + 1;
  const secondLeft = now;
  setChain(() => dep([FIRST], 40));
  assert.equal(await allowed(FIRST), true);
  assert.equal(signer.safeKeyLeftAt(ACCOUNT, NEW), secondLeft);
  store._resetSafeAccountsForTests();
  assert.equal(signer.safeKeyLeftAt(ACCOUNT, NEW), secondLeft, "on disk: a restart keeps it");
  assert.equal(signer.safeKeyLeftAt(ACCOUNT, FIRST), undefined);
});

test("2c leftAt: a floor written by the removal route stamps it too; a floor that does not move does not", async () => {
  const { signer, store, allowed } = await setup(() => dep([FIRST, NEW], 10));
  assert.equal(await allowed(NEW), true);
  now += 5;
  store.recordSafeKeyRemoved(ACCOUNT, OTHER, 12);
  assert.equal(signer.safeKeyLeftAt(ACCOUNT, OTHER), now);
  const stamped = now;
  now += 5;
  store.recordSafeKeyRemoved(ACCOUNT, OTHER, 11);
  assert.equal(signer.safeKeyLeftAt(ACCOUNT, OTHER), stamped, "an older block moves nothing");
  store.recordSafeKeyRemoved(ACCOUNT, OTHER, 13);
  assert.equal(signer.safeKeyLeftAt(ACCOUNT, OTHER), now, "a raised floor is a later sighting");
  assert.equal(signer.safeKeyLeftAt("0x" + "ab".repeat(20), OTHER), undefined, "no record, no stamp");
});

test("2d: a cached set listing a key floored AT or after its block re-reads; a lower floor keeps confirming", async () => {
  const { store, setChain, allowed } = await setup(() => dep([FIRST, NEW], 10));
  assert.equal(await allowed(NEW), true);
  // A floor writer that does not replace the cache (Phase 6 will add some): one at the cached block.
  store.recordSafeKeyRemoved(ACCOUNT, NEW, 10);
  setChain(() => dep([FIRST], 11));
  const before = reads;
  assert.equal(await allowed(NEW), false);
  assert.equal(reads, before + 1, "the cached set was not a confirmation: read again");

  const s = await setup(() => dep([FIRST, NEW], 30));
  assert.equal(await s.allowed(NEW), true);
  s.store.recordSafeKeyRemoved(ACCOUNT, NEW, 29);
  const held = reads;
  assert.equal(await s.allowed(NEW), true);
  assert.equal(reads, held, "a floor below the cached block is older than the set that lists the key");
});
