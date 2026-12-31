/**
 * Two rules on what WoCo pays for (owner 12-30): ten adds and ten removals per account in any 30 days, kept on disk,
 * and an account that was unlocked before and has locked again is still paid to let its owner back in and take a lost
 * key off - nothing else.
 */

import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { planAddOwner, planRemoveOwners, planRing, type SafeAccountCall } from "@woco/shared/safe/calls";
import { USER_OPERATION_EVENT_TOPIC } from "../src/lib/safe-gas/base-chain.js";
import { liveMonthlyFile, MonthlyChanges } from "../src/lib/safe-gas/monthly-changes.js";
import { liveMonthlyChanges, SAFE_SPONSOR_LIMITS, SafeSponsorError, type SafeSponsorRefusal } from "../src/lib/safe-gas/policy.js";
import { A1, A2, A3, ACCOUNT, body, deployedState, harness, memoryFile, monthlyInMemory, ORG_KEY, PINS, ref, TEST_LEDGER, type Harness } from "./safe-gas-fixtures.js";

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
const MONTH = 30 * DAY;

async function refused(p: Promise<unknown>, code: SafeSponsorRefusal, what?: string): Promise<SafeSponsorError> {
  try {
    await p;
  } catch (e) {
    assert.ok(e instanceof SafeSponsorError, `${what ?? code}: ${String(e)}`);
    assert.equal(e.code, code, `${what ?? code}: ${e.message}`);
    return e;
  }
  assert.fail(`${what ?? code}: was sponsored`);
}

const nowS = (h: Harness) => Math.floor(h.clock.ms / 1000);
const landedLogs = new WeakMap<Harness, unknown[]>();
const word = (n: bigint | number) => BigInt(n).toString(16).padStart(64, "0");
const topic = (a: string) => `0x${a.slice(2).padStart(64, "0")}`;

/** One distinct change at nonce `n`; the chain then shows it landed, unless told not to. */
async function change(h: Harness, n: number, calls: readonly SafeAccountCall[], land = true, owners = [A2, A1]) {
  h.chain.state = deployedState({ owners, timestamp: nowS(h), nonce: BigInt(n) });
  const answer = await h.policy.sponsor(body(calls, { nonce: String(n), validUntil: nowS(h) + 180 }), h.caller);
  if (land) {
    const logs = landedLogs.get(h) ?? [];
    logs.push({
      address: "0x0000000071727De22E5E9d8BAf0edAc6f37da032",
      topics: [USER_OPERATION_EVENT_TOPIC, answer.userOpHash, topic(ACCOUNT), topic(answer.paymasterAndData.slice(0, 42))],
      data: `0x${word(n)}${word(1)}${word(3_400_000_000_000n)}${word(400_000)}`,
      blockNumber: "0x3e9",
      removed: false,
    });
    landedLogs.set(h, logs);
    h.chain.logs = logs;
  }
  return answer;
}
const add = (n: number) => planAddOwner([A2, A1], `0x${(0xa000 + n).toString(16).padStart(40, "0")}`);
const removal = () => planRemoveOwners([A2, A1], [A2]);
/** Past the hour's limit, and past every paymaster window: the sweep then looks at the chain. */
async function later(h: Harness, ms = HOUR + 1) {
  h.clock.ms += ms;
  await h.policy.sweep();
}
async function tenAdds(h: Harness, from = 0) {
  for (let i = 0; i < 10; i++) {
    await change(h, from + i, add(from + i));
    await later(h);
  }
}

// ── The month ────────────────────────────────────────────────────────────────

test("ten adds in 30 days are paid for, the eleventh is not; removals have ten of their own", async () => {
  assert.equal(SAFE_SPONSOR_LIMITS.addsPerAccountPerMonth, 10);
  assert.equal(SAFE_SPONSOR_LIMITS.removalsPerAccountPerMonth, 10);
  const h = harness();
  await tenAdds(h);
  const signed = h.bundler.sponsored.length;
  await refused(change(h, 50, add(50)), "monthly_limit");
  assert.equal(h.bundler.sponsored.length, signed, "no paymaster call");
  for (let i = 0; i < 10; i++) {
    await change(h, 100 + i, removal());
    await later(h);
  }
  await refused(change(h, 150, removal()), "monthly_limit");
  assert.equal(h.policy.health().ok, true, "a limit reached is not an alarm");
});

test("room comes back one change at a time, 30 days after each was made", async () => {
  const h = harness();
  const start = h.clock.ms;
  await tenAdds(h); // one an hour
  h.clock.ms = start + MONTH - 1;
  await refused(change(h, 60, add(60)), "monthly_limit", "the first is 30 days old in a moment");
  h.clock.ms = start + MONTH;
  await change(h, 60, add(60));
  await refused(change(h, 61, add(61)), "monthly_limit", "only the first had lapsed");
  h.clock.ms = start + MONTH + HOUR + 1;
  await change(h, 61, add(61));
});

test("the refusal is worded for the person: the number, and a day it will work", async () => {
  const h = harness();
  const start = h.clock.ms;
  await tenAdds(h);
  const e = await refused(change(h, 60, add(60)), "monthly_limit");
  const day = new Date(start + MONTH + DAY).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
  assert.equal(e.message, `WoCo pays for 10 additions or changes to your account's ways in every 30 days, and you have used them. You can make another from ${day}. Nothing was changed.`);
  assert.equal(e.status, 429);
});

test("a change that never reached the chain gives its place back; one the chain could not be asked about does not", async () => {
  const h = harness();
  for (let i = 0; i < 12; i++) {
    await change(h, i, add(i), false);
    await later(h);
  }
  const u = harness();
  for (let i = 0; i < 10; i++) {
    await change(u, i, add(i), false);
    u.chain.logsError = true;
    await later(u);
    u.chain.logsError = false;
  }
  await refused(change(u, 50, add(50)), "monthly_limit", "unknown counts as paid");
});

test("a change signed for twice keeps its place when either one landed, and is one change", async () => {
  const file = memoryFile();
  const h = harness({ monthly: monthlyInMemory(file) });
  const count = () => (JSON.parse(file.json) as Record<string, { add: number[] }>)[ACCOUNT]?.add.length ?? 0;
  // The first answer was lost, so it was signed for again; only the second landed.
  await change(h, 0, add(0), false);
  h.clock.ms += 31_000;
  await change(h, 0, add(0), true);
  assert.equal(h.bundler.sponsored.length, 2);
  assert.equal(count(), 1, "one change");
  await later(h);
  assert.equal(count(), 1, "the dead signature does not give back the landed one's place");
  // Neither landed.
  await change(h, 1, add(1), false);
  h.clock.ms += 31_000;
  await change(h, 1, add(1), false);
  assert.equal(count(), 2);
  await later(h);
  assert.equal(count(), 1);
});

test("a place given back is taken again when the same change is signed for once more", async () => {
  const file = memoryFile();
  const h = harness({ monthly: monthlyInMemory(file) });
  h.bundler.validity = 60;
  const count = () => (JSON.parse(file.json) as Record<string, { add: number[] }>)[ACCOUNT]?.add.length ?? 0;
  await change(h, 0, add(0), false);
  await later(h, 61_000);
  assert.equal(count(), 0);
  await change(h, 0, add(0), true);
  assert.equal(count(), 1);
});

test("a refused change takes no place", async () => {
  const file = memoryFile();
  const h = harness({ monthly: monthlyInMemory(file) });
  h.mark.ok = false;
  await refused(change(h, 0, add(0), false), "unavailable");
  assert.equal(file.json, "{}");
});

// ── The file ─────────────────────────────────────────────────────────────────

const cwd = process.cwd();
let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "woco-safe-gas-months-"));
  process.chdir(dir);
});
afterEach(() => {
  process.chdir(cwd);
  rmSync(dir, { recursive: true, force: true });
});
const path = () => join(dir, ".data", "safe-gas-months.json");
async function quiet<T>(f: () => T | Promise<T>): Promise<T> {
  const orig = console.error;
  console.error = () => {};
  try {
    return await f();
  } finally {
    console.error = orig;
  }
}

test("the count survives a restart", async () => {
  const h = harness({ monthly: liveMonthlyChanges() });
  await tenAdds(h);
  const again = harness({ monthly: liveMonthlyChanges() });
  again.clock.ms = h.clock.ms;
  await refused(change(again, 50, add(50)), "monthly_limit");
  await change(again, 51, removal());
});

test("a file that cannot be read: never overwritten, red, and nobody is locked out", async () => {
  for (const bad of ["{ not json", '{"version":2,"accounts":{}}', `{"version":1,"accounts":{"${ACCOUNT}":{"add":["x"],"removal":[]}}}`]) {
    mkdirSync(join(dir, ".data"), { recursive: true });
    writeFileSync(path(), bad);
    const h = harness({ monthly: liveMonthlyChanges() });
    await quiet(async () => {
      await tenAdds(h);
      await refused(change(h, 50, add(50)), "monthly_limit", "still counted, in memory");
    });
    assert.equal(readFileSync(path(), "utf8"), bad);
    assert.equal(h.policy.health().ok, false);
    assert.deepEqual(h.policy.health().monthly, { ok: false, accounts: 1, unreadable: true, unsaved: false });
  }
});

test("a write that fails is red, keeps its count, and is tried again on the timer", async () => {
  const file = memoryFile();
  let down = true;
  const save = file.save;
  file.save = (rows) => (down ? false : save(rows));
  const h = harness({ monthly: monthlyInMemory(file) });
  await change(h, 0, add(0));
  assert.equal(h.policy.health().ok, false);
  assert.equal((h.policy.health().monthly as { unsaved: boolean }).unsaved, true);
  down = false;
  await later(h);
  assert.equal(h.policy.health().ok, true);
  assert.equal((JSON.parse(file.json) as Record<string, { add: number[] }>)[ACCOUNT]!.add.length, 1);
});

test("an account with nothing counting is dropped from the file", () => {
  const file = memoryFile();
  const m = monthlyInMemory(file);
  m.record(A1, "add", 1_000);
  m.record(A2, "removal", 1_000 + MONTH);
  assert.deepEqual(Object.keys(JSON.parse(file.json)), [A2]);
});

test("a limit lowered under what is already counted: room only once enough have lapsed", () => {
  const m = new MonthlyChanges({ add: 2, removal: 2 }, MONTH, memoryFile());
  for (const t of [1, 2, 3, 4]) m.record(A1, "add", t);
  assert.equal(m.fullUntil(A1, "add", 5), 3 + MONTH);
  assert.equal(m.fullUntil(A1, "add", 3 + MONTH), null);
  assert.equal(liveMonthlyFile.load() instanceof Object, true);
});

// ── Locked again ─────────────────────────────────────────────────────────────

const ring = { prev: ref(1), next: ref(2) };
const move = { ledger: TEST_LEDGER, key: ORG_KEY };

test("locked again: a key put on or taken off is paid for; a key change alone, or an account never unlocked, is not", async () => {
  const paid: Record<string, SafeAccountCall[]> = {
    A: planAddOwner([A2, A1], A3),
    AR: planAddOwner([A2, A1], A3, ring),
    D: removal(),
    DD: planRemoveOwners([A2, A1, A3], [A2, A3]),
    DOR: planRemoveOwners([A2, A1], [A2], { ring, move, pins: PINS }),
  };
  const never: Record<string, SafeAccountCall[]> = { R: planRing(ring), OR: planRing(ring, move, PINS, [A2, A1]) };
  for (const [shape, calls] of Object.entries({ ...paid, ...never })) {
    const h = harness();
    const owners = shape === "DD" ? [A2, A1, A3] : undefined;
    h.unlocked.value = false;
    await refused(change(h, 5, calls, true, owners), "locked", `${shape}, never unlocked`);
    h.unlocked.before = true;
    if (shape in never) await refused(change(h, 5, calls, true, owners), "locked", shape);
    else {
      await change(h, 5, calls, true, owners);
      assert.deepEqual(h.mark.unlocked, [false], `${shape}: paid while locked, so it is no new mark`);
    }
  }
});

test("locked again: the month's limit and the network's daily one both hold", async () => {
  const h = harness();
  h.unlocked.value = false;
  h.unlocked.before = true;
  for (let i = 0; i < SAFE_SPONSOR_LIMITS.lockedPerIpPerDay; i++) {
    await change(h, i, i % 2 ? removal() : add(i));
    await later(h);
  }
  await refused(change(h, 50, removal()), "rate_limited", "the network's ten for the day");
  h.caller = { ...h.caller, ip: "203.0.113.9" };
  for (let i = 20; i < 25; i++) {
    await change(h, i, add(i));
    await later(h);
  }
  await refused(change(h, 51, add(51)), "monthly_limit");
});

test("an unlocked account's change marks it as unlocked", async () => {
  const h = harness();
  await change(h, 0, add(0));
  assert.deepEqual(h.mark.unlocked, [true]);
});
