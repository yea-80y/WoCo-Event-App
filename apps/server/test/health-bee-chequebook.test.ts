/**
 * /api/health `beeChequebook` (#1073): our bee's chequebook, what it pays other
 * Swarm nodes with. It ran dry unnoticed twice (2026-11-01, 2026-12-22) and peers
 * then stopped serving our bee - reads 500, publishes stall - with no alarm.
 */

import { test, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { alarmGate } from "../src/lib/health/alarm-gate.js";
import { readThresholdsFromEnv, DEFAULT_BEE_CHEQUEBOOK_MIN_XBZZ } from "../src/lib/health/alarms.js";

delete process.env.BEE_CHEQUEBOOK_MIN_XBZZ;

const probes = await import("../src/lib/health/probes.js");

const silent = () => {};
/** 1 xBZZ in PLUR. */
const XBZZ = 10n ** 16n;
const balance = (available: bigint | string, total: bigint | string = 2n * XBZZ) => async () => ({
  totalBalance: String(total),
  availableBalance: String(available),
});

async function read(r: () => Promise<Record<string, unknown>>) {
  await probes.refreshBeeChequebook(r, silent);
  return probes.beeChequebookHealth();
}

beforeEach(() => {
  delete process.env.BEE_CHEQUEBOOK_MIN_XBZZ;
  probes.__resetHealthProbes();
});
after(() => {
  delete process.env.BEE_CHEQUEBOOK_MIN_XBZZ;
  probes.__resetHealthProbes();
});

test("default floor is 0.1 xBZZ", () => {
  assert.equal(DEFAULT_BEE_CHEQUEBOOK_MIN_XBZZ, "0.1");
  assert.equal(readThresholdsFromEnv({}).beeChequebook.minXbzz, "0.1");
});

test("the 2026-12-28 reading (available 0.0000007 xBZZ, total 1.27) is red, and pages", async () => {
  const s = await read(balance("6999894800", "12699131999990400"));
  assert.equal(s.ok, false);
  assert.match(s.reason ?? "", /below minimum/);
  assert.equal(s.availableXbzz, "0.00000069998948");
  assert.equal(s.totalXbzz, "1.26991319999904");
  const gate = alarmGate({ beeChequebook: s }, "beeChequebook");
  assert.equal(gate.status, 503);
});

test("the verdict is on AVAILABLE, never total: a large total does not hide an empty chequebook", async () => {
  const s = await read(balance(0n, 100n * XBZZ));
  assert.equal(s.ok, false);
});

test("just under the floor is red, at the floor and above is green", async () => {
  assert.equal((await read(balance(XBZZ / 10n - 1n))).ok, false);
  assert.equal((await read(balance(XBZZ / 10n))).ok, true);
  const s = await read(balance("5000006999894800", "17699131999990400"));
  assert.equal(s.ok, true);
  assert.equal(s.reason, undefined);
  assert.equal(s.availableXbzz, "0.50000069998948");
  assert.equal(alarmGate({ beeChequebook: s }, "beeChequebook").status, 200);
});

test("balances past 2^53 are exact: parsed as bigint, never Number", async () => {
  // 2^53 + 1 PLUR: a Number would read it as 2^53.
  const s = await read(balance("9007199254740993", "9007199254740993"));
  assert.equal(s.availableXbzz, "0.9007199254740993");
});

test("an unreadable bee is unknown, not red and not green", async () => {
  const s = await read(async () => {
    throw new Error("connect ECONNREFUSED 10.0.0.1:1633");
  });
  assert.equal(s.ok, null);
  assert.ok(s.error, "the failure class is shown");
  assert.doesNotMatch(JSON.stringify(s), /10\.0\.0\.1/, "the raw library text stays out of the public section");
  const gate = alarmGate({ beeChequebook: s }, "beeChequebook");
  assert.equal(gate.status, 200);
  assert.deepEqual((gate.body as { unknown: string[] }).unknown, ["beeChequebook"]);
});

test("a malformed answer is unknown, never read as a balance", async () => {
  for (const bad of [
    { totalBalance: "1", availableBalance: 5 },
    { totalBalance: "1", availableBalance: "-5" },
    { totalBalance: "1", availableBalance: "1e18" },
    { totalBalance: "1", availableBalance: "" },
    { totalBalance: 1, availableBalance: "5" },
    { availableBalance: "5" },
    {},
  ]) {
    const s = await read(async () => bad);
    assert.equal(s.ok, null, JSON.stringify(bad));
    assert.equal(s.availableXbzz, null, JSON.stringify(bad));
    assert.equal(s.error, "chequebook response was missing fields");
  }
});

test("a failed read after a red one does not keep showing the old balance", async () => {
  await read(balance(0n));
  const s = await read(async () => {
    throw new Error("timeout");
  });
  assert.equal(s.ok, null);
  assert.equal(s.availableXbzz, null);
});

test("BEE_CHEQUEBOOK_MIN_XBZZ moves the floor; a bad value falls back and says so", async () => {
  process.env.BEE_CHEQUEBOOK_MIN_XBZZ = "0.5";
  assert.equal((await read(balance(XBZZ / 2n - 1n))).ok, false);
  assert.equal((await read(balance(XBZZ / 2n))).ok, true);

  for (const bad of ["abc", "-1", "0", "1e-3", "0.12345678901234567"]) {
    process.env.BEE_CHEQUEBOOK_MIN_XBZZ = bad;
    const s = await read(balance(XBZZ / 5n));
    assert.equal(s.minXbzz, "0.1", bad);
    assert.match(s.configError ?? "", /BEE_CHEQUEBOOK_MIN_XBZZ/, bad);
    assert.equal(s.ok, true, bad);
  }
  process.env.BEE_CHEQUEBOOK_MIN_XBZZ = "0.0000000000000001";
  const s = await read(balance(1n));
  assert.equal(s.configError, undefined, "16 decimals is a valid amount");
  assert.equal(s.ok, true);
});

test("logs once per crossing, not every minute", async () => {
  const lines: string[] = [];
  const log = (l: string) => lines.push(l);
  await probes.refreshBeeChequebook(balance(XBZZ), log);
  await probes.refreshBeeChequebook(balance(XBZZ), log);
  await probes.refreshBeeChequebook(balance(0n), log);
  await probes.refreshBeeChequebook(balance(0n), log);
  await probes.refreshBeeChequebook(balance(XBZZ), log);
  assert.deepEqual(
    lines.map((l) => l.replace(/ — .*/, "")),
    ["[health] beeChequebook: ok", "[health] beeChequebook: ALARM", "[health] beeChequebook: ok"],
  );
});

test("before the first read it is unknown and stale; three missed minutes make a reading stale", async () => {
  const fresh = probes.beeChequebookHealth();
  assert.equal(fresh.ok, null);
  assert.equal(fresh.stale, true);
  assert.equal(fresh.checkedAt, null);

  await probes.refreshBeeChequebook(balance(XBZZ), silent);
  const now = Date.now();
  assert.equal(probes.beeChequebookHealth(now).stale, false);
  assert.equal(probes.beeChequebookHealth(now + 3 * probes.PROBE_INTERVAL_MS + 1).stale, true);
});

test("/api/health serves the section at the top level, where the monitor can name it", () => {
  const src = readFileSync(fileURLToPath(new URL("../src/index.ts", import.meta.url)), "utf-8");
  const start = src.indexOf("function healthReport()");
  assert.ok(start > 0, "the health handler moved");
  const handler = src.slice(start, src.indexOf('app.get("/api/eth-price"'));
  assert.match(handler, /\n {4}beeChequebook: beeChequebookHealth\(\),/);
});

test("the probe runs on the shared timer", () => {
  const src = readFileSync(fileURLToPath(new URL("../src/lib/health/probes.ts", import.meta.url)), "utf-8");
  const tick = src.slice(src.indexOf("const tick = () =>"), src.indexOf("tick();"));
  assert.match(tick, /refreshBeeChequebook\(\)/);
});

test("the live reader asks our bee for /chequebook/balance", async () => {
  const real = globalThis.fetch;
  const asked: string[] = [];
  globalThis.fetch = (async (url: string | URL) => {
    asked.push(String(url));
    return new Response(JSON.stringify({ totalBalance: "1", availableBalance: "1" }), {
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  try {
    await probes.refreshBeeChequebook(undefined, silent);
  } finally {
    globalThis.fetch = real;
  }
  assert.equal(asked.length, 1);
  assert.match(asked[0], /\/chequebook\/balance$/);
  assert.equal(probes.beeChequebookHealth().availableXbzz, "0.0000000000000001");
});
