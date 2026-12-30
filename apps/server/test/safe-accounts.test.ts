/**
 * The durable Safe account record (safe-accounts.ts; ports kernel-owner-rotation's store
 * rows and kernel-deployed-chain). Memory of chain facts that can only withhold.
 */

import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const cwd = process.cwd();
let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "woco-safe-accounts-"));
  process.chdir(dir);
});
afterEach(() => {
  process.chdir(cwd);
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
});

const ACCOUNT = "0x1111111111111111111111111111111111111111";
const A = "0x00000000000000000000000000000000000000a1";
const B = "0x00000000000000000000000000000000000000b2";
const C = "0x00000000000000000000000000000000000000c3";
const file = () => join(dir, ".data", "safe-accounts.json");

async function store() {
  const s = await import("../src/lib/auth/safe-accounts.js");
  s._resetSafeAccountsForTests();
  return s;
}

test("an unseen account is not known-deployed and holds no record", async () => {
  const s = await store();
  assert.equal(s.isSafeAccountKnownDeployed(ACCOUNT), false);
  assert.equal(s.getSafeOwnerRecord(ACCOUNT), undefined);
  assert.equal(s.safeKeyExcludedAnywhere(ACCOUNT, A), false);
  assert.equal(existsSync(file()), false, "reading creates nothing");
});

test("recording a set marks the account known-deployed, case-insensitively, and only it", async () => {
  const s = await store();
  s.recordSafeOwnerSet(ACCOUNT.toUpperCase().replace("0X", "0x"), [B, A.toUpperCase().replace("0X", "0x")], 1, 100, []);
  assert.equal(s.isSafeAccountKnownDeployed(ACCOUNT), true);
  assert.deepEqual(s.getSafeOwnerRecord(ACCOUNT), { owners: [A, B], threshold: 1, block: 100 });
  assert.equal(s.isSafeAccountKnownDeployed("0x2222222222222222222222222222222222222222"), false);
});

test("the record survives a restart, in a 0600 file", async () => {
  const s = await store();
  s.recordSafeOwnerSet(ACCOUNT, [A], 1, 100, []);
  s._resetSafeAccountsForTests(); // the process restart a deploy performs
  assert.deepEqual(s.getSafeOwnerRecord(ACCOUNT), { owners: [A], threshold: 1, block: 100 });
  assert.equal(statSync(file()).mode & 0o777, 0o600);
});

test("a change keeps the first-seen time, advances the set, and floors each key that left", async () => {
  const s = await store();
  s.recordSafeOwnerSet(ACCOUNT, [A, B], 1, 100, []);
  const first = JSON.parse(readFileSync(file(), "utf8")).accounts[`8453:${ACCOUNT}`];
  s.recordSafeOwnerSet(ACCOUNT, [B, C], 1, 200, [A]);
  const rec = JSON.parse(readFileSync(file(), "utf8")).accounts[`8453:${ACCOUNT}`];
  assert.equal(rec.firstSeen, first.firstSeen);
  assert.deepEqual(rec.owners, [B, C]);
  assert.equal(rec.block, 200);
  assert.equal(s.safeKeyRemovedBlock(ACCOUNT, A), 200);
  assert.equal(s.safeKeyRemovedBlock(ACCOUNT, B), undefined);
  assert.equal(s.safeKeyExcludedAnywhere(ACCOUNT, A), true);
  assert.equal(s.safeKeyExcludedAnywhere(ACCOUNT, B), false);
});

test("a floor keeps the LATEST block, and a key added back loses its floor", async () => {
  const s = await store();
  s.recordSafeOwnerSet(ACCOUNT, [A, B], 1, 100, []);
  s.recordSafeOwnerSet(ACCOUNT, [B], 1, 200, [A]);
  s.recordSafeKeyRemoved(ACCOUNT, A, 150);
  assert.equal(s.safeKeyRemovedBlock(ACCOUNT, A), 200, "an older floor never lowers it");
  s.recordSafeKeyRemoved(ACCOUNT, A, 250);
  assert.equal(s.safeKeyRemovedBlock(ACCOUNT, A), 250);
  s.recordSafeOwnerSet(ACCOUNT, [A, B], 1, 300, []);
  assert.equal(s.safeKeyRemovedBlock(ACCOUNT, A), undefined, "added back: no longer evidence of removal");
  assert.equal(s.safeKeyExcludedAnywhere(ACCOUNT, A), false);
  s.recordSafeOwnerSet(ACCOUNT, [B], 1, 400, [A]);
  assert.equal(s.safeKeyRemovedBlock(ACCOUNT, A), 400, "removed again: floored again");
});

test("recording what is already held is a no-op: no rewrite", async () => {
  const s = await store();
  s.recordSafeOwnerSet(ACCOUNT, [A], 1, 100, []);
  // A field only the file has: any rewrite from memory drops it.
  writeFileSync(file(), JSON.stringify({ ...JSON.parse(readFileSync(file(), "utf8")), marker: true }));
  const hasMarker = () => JSON.parse(readFileSync(file(), "utf8")).marker === true;
  s.recordSafeOwnerSet(ACCOUNT, [A], 1, 100, []);
  s.recordSafeOwnerSet(ACCOUNT, [A], 1, 150, []);
  assert.equal(hasMarker(), true, "the same set, at any block, wrote nothing");
  assert.equal(s.getSafeOwnerRecord(ACCOUNT)?.block, 100, "and kept its change-point");
  s.recordSafeOwnerSet(ACCOUNT, [A], 1, 160, [B]);
  assert.equal(hasMarker(), false, "a new floor is a write");
  assert.equal(s.getSafeOwnerRecord(ACCOUNT)?.block, 100, "a floor alone moves no change-point");
  s.markSafeAccountSponsored(ACCOUNT, { unlocked: true });
  writeFileSync(file(), JSON.stringify({ ...JSON.parse(readFileSync(file(), "utf8")), marker: true }));
  s.markSafeAccountSponsored(ACCOUNT, { unlocked: true });
  assert.equal(hasMarker(), true, "marking a sponsored account again wrote nothing");
});

test("a floor is taken only by a RECORDED account: unconfirmed traffic cannot grow the file", async () => {
  const s = await store();
  s.recordSafeKeyRemoved(ACCOUNT, A, 100);
  assert.equal(s.safeKeyRemovedBlock(ACCOUNT, A), undefined);
  assert.equal(existsSync(file()), false);
});

test("sponsored: marked once, survives a restart, and is NOT a deployment", async () => {
  const s = await store();
  s.markSafeAccountSponsored(ACCOUNT, { unlocked: true });
  assert.equal(s.isSafeAccountSponsored(ACCOUNT), true);
  assert.equal(s.isSafeAccountKnownDeployed(ACCOUNT), false);
  assert.equal(s.getSafeOwnerRecord(ACCOUNT), undefined);
  assert.equal(s.safeKeyExcludedAnywhere(ACCOUNT, A), false);
  s._resetSafeAccountsForTests();
  assert.equal(s.isSafeAccountSponsored(ACCOUNT), true);
  s.recordSafeOwnerSet(ACCOUNT, [A], 1, 100, []);
  assert.equal(s.isSafeAccountSponsored(ACCOUNT), true, "a later set keeps the mark");
  assert.equal(s.isSafeAccountKnownDeployed(ACCOUNT), true);
});

test("unlockedOnce: set only by an op paid for while unlocked, never cleared by one paid for while locked, and on disk", async () => {
  const s = await store();
  s.markSafeAccountSponsored(ACCOUNT, { unlocked: false });
  assert.equal(s.isSafeAccountSponsored(ACCOUNT), true);
  assert.equal(s.safeAccountUnlockedOnce(ACCOUNT), false, "the creator's swap is paid while locked: no mark");
  s.markSafeAccountSponsored(ACCOUNT, { unlocked: true });
  assert.equal(s.safeAccountUnlockedOnce(ACCOUNT), true, "an account already sponsored still gets it");
  s.markSafeAccountSponsored(ACCOUNT, { unlocked: false });
  s.recordSafeOwnerSet(ACCOUNT, [A], 1, 100, []);
  s._resetSafeAccountsForTests();
  assert.equal(s.safeAccountUnlockedOnce(ACCOUNT), true);
  assert.equal(s.safeAccountUnlockedOnce("0x2222222222222222222222222222222222222222"), false);
});

test("per chain: another chain's record is ignored for deployed, and counts for a key moved off", async () => {
  mkdirSync(join(dir, ".data"), { recursive: true });
  writeFileSync(
    file(),
    JSON.stringify({
      version: 1,
      accounts: { [`10:${ACCOUNT}`]: { chainId: 10, firstSeen: "2026-12-01T00:00:00.000Z", owners: [B], threshold: 1, block: 5 } },
    }),
  );
  const s = await store();
  assert.equal(s.isSafeAccountKnownDeployed(ACCOUNT), false);
  assert.equal(s.getSafeOwnerRecord(ACCOUNT), undefined);
  assert.equal(s.safeKeyExcludedAnywhere(ACCOUNT, A), true, "seen with a set leaving A out, elsewhere");
  assert.equal(s.safeKeyExcludedAnywhere(ACCOUNT, B), false);
  assert.equal(s.safeKeyExcludedAnywhere("0x2222222222222222222222222222222222222222", A), false, "other addresses are untouched");
  s.recordSafeOwnerSet(ACCOUNT, [A], 1, 100, []);
  const accounts = JSON.parse(readFileSync(file(), "utf8")).accounts;
  assert.deepEqual(accounts[`10:${ACCOUNT}`].owners, [B], "the other chain's record is never rewritten");
  assert.deepEqual(accounts[`8453:${ACCOUNT}`].owners, [A]);
});

test("a record stamped with another chain under this chain's key does not count", async () => {
  mkdirSync(join(dir, ".data"), { recursive: true });
  writeFileSync(
    file(),
    JSON.stringify({ version: 1, accounts: { [`8453:${ACCOUNT}`]: { chainId: 10, firstSeen: "x", owners: [A], threshold: 1, block: 5 } } }),
  );
  const s = await store();
  assert.equal(s.isSafeAccountKnownDeployed(ACCOUNT), false);
});

test("Phase 4 rule 23: a sponsored mark that did not reach disk says so, and is undone in memory", async () => {
  const s = await store();
  // A directory where the temp file goes: the atomic write cannot open it.
  mkdirSync(join(dir, ".data", "safe-accounts.json.tmp"), { recursive: true });
  const orig = console.error;
  console.error = () => {};
  try {
    assert.equal(s.markSafeAccountSponsored(ACCOUNT, { unlocked: true }), false);
    assert.equal(s.isSafeAccountSponsored(ACCOUNT), false, "undone in memory");
    assert.equal(s.markSafeAccountSponsored(ACCOUNT, { unlocked: true }), false, "a retry writes again, never reads 'already marked'");
    // An account with a record keeps it when the mark fails.
    rmSync(join(dir, ".data", "safe-accounts.json.tmp"), { recursive: true });
    s.recordSafeOwnerSet(ACCOUNT, [A], 1, 100, []);
    mkdirSync(join(dir, ".data", "safe-accounts.json.tmp"));
    assert.equal(s.markSafeAccountSponsored(ACCOUNT, { unlocked: true }), false);
    assert.equal(s.getSafeOwnerRecord(ACCOUNT)?.block, 100);
    assert.equal(s.isSafeAccountSponsored(ACCOUNT), false);
  } finally {
    console.error = orig;
  }
  rmSync(join(dir, ".data", "safe-accounts.json.tmp"), { recursive: true });
  assert.equal(s.markSafeAccountSponsored(ACCOUNT, { unlocked: true }), true);
  assert.equal(s.markSafeAccountSponsored(ACCOUNT, { unlocked: true }), true, "already marked = held");
  s._resetSafeAccountsForTests();
  assert.equal(s.isSafeAccountSponsored(ACCOUNT), true);
});

test("Phase 4 rule 23: no sponsorship is noted on a store that failed to load", async () => {
  mkdirSync(join(dir, ".data"), { recursive: true });
  writeFileSync(file(), "{ not json");
  const s = await store();
  const signer = await import("../src/lib/auth/safe-signer.js");
  const orig = console.error;
  console.error = () => {};
  try {
    assert.equal(signer.noteSafeAccountSponsored(ACCOUNT, { unlocked: true }), false);
    assert.equal(s.isSafeAccountSponsored(ACCOUNT), false);
  } finally {
    console.error = orig;
  }
  s._resetSafeAccountsForTests();
  assert.equal(signer.noteSafeAccountSponsored(ACCOUNT, { unlocked: true }), true, "a store that loads (the bad file was quarantined) marks");
});

test("an unreadable store fails OPEN, says so, is quarantined and never overwritten", async () => {
  mkdirSync(join(dir, ".data"), { recursive: true });
  writeFileSync(file(), "{ not json");
  const s = await store();
  const errors: string[] = [];
  const orig = console.error;
  console.error = (...a: unknown[]) => void errors.push(a.join(" "));
  try {
    assert.equal(s.isSafeAccountKnownDeployed(ACCOUNT), false);
    assert.equal(s.safeAccountsLoadFailed(), true);
  } finally {
    console.error = orig;
  }
  assert.ok(errors.some((e) => e.includes("CRITICAL")));
  const quarantined = readdirSync(join(dir, ".data")).filter((f) => f.startsWith("safe-accounts.json.corrupt."));
  assert.equal(quarantined.length, 1);
  assert.equal(readFileSync(join(dir, ".data", quarantined[0]), "utf8"), "{ not json");
});

test("a file of another version is unreadable too, not silently empty", async () => {
  mkdirSync(join(dir, ".data"), { recursive: true });
  writeFileSync(file(), JSON.stringify({ version: 2, accounts: {} }));
  const s = await store();
  const orig = console.error;
  console.error = () => {};
  try {
    assert.equal(s.safeAccountsLoadFailed(), true);
  } finally {
    console.error = orig;
  }
});

test("a missing store is a normal first boot: not a failure", async () => {
  const s = await store();
  assert.equal(s.safeAccountsLoadFailed(), false);
});
