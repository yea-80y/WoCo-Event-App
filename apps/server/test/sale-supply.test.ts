/**
 * The shared ticket-supply read (lib/chain/sale-supply.ts). What must hold:
 *  - buyers share one chain read; a young value is served with none, an older one
 *    while one background read refreshes it;
 *  - past the caller's limit it waits for that read, and a failed or hung read
 *    answers "unknown" - never a number - with no new read during the back-off;
 *  - our own mints count the moment they land, whatever the cached nextSlot says,
 *    and never lower anything;
 *  - an invalidation discards a read started before it, and keeps the floor;
 *  - cancelled is one-way; health names the failure kind, never the RPC's message.
 */

import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import type { EventContractTarget } from "../src/lib/chain/event-contract.js";

const s = await import("../src/lib/chain/sale-supply.js");

const C = { version: "ledger2", address: "0x" + "2e".repeat(20), chainId: 8453 } as EventContractTarget;
const ID = "0x" + "ab".repeat(32);

type Read = Awaited<ReturnType<Parameters<typeof s.__setSaleSupplyReaderForTests>[0] & object>>;
const found = (totalSupply: number, nextSlot: number, cancelled: boolean | undefined = false): Read =>
  ({ event: { totalSupply: BigInt(totalSupply), nextSlot: BigInt(nextSlot) }, cancelled });

let calls = 0;
let next: () => Promise<Read>;

beforeEach(() => {
  s.__resetSaleSupplyForTests();
  calls = 0;
  next = async () => found(100, 10);
  s.__setSaleSupplyReaderForTests(async () => { calls++; return next(); });
});

/** Let settled promises run their callbacks. */
const flush = () => new Promise<void>((r) => setImmediate(r));

function available(v: Awaited<ReturnType<typeof s.readSaleSupply>>): number {
  assert.equal(v.kind, "found");
  return (v as { available: number }).available;
}

test("buyers at once share one chain read", async () => {
  const all = await Promise.all(Array.from({ length: 50 }, () => s.readSaleSupply(C, ID)));
  assert.equal(calls, 1);
  for (const v of all) assert.equal(available(v), 90);
});

test("a young value is served with no read; an older one is served while one read refreshes it", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000_000 });
  assert.equal(available(await s.readSaleSupply(C, ID)), 90);
  t.mock.timers.tick(s.REFRESH_MS);
  assert.equal(available(await s.readSaleSupply(C, ID)), 90);
  assert.equal(calls, 1, "not older than REFRESH_MS: no read");
  t.mock.timers.tick(1);
  next = async () => found(100, 30);
  assert.equal(available(await s.readSaleSupply(C, ID)), 90, "served at once, not after the read");
  assert.equal(calls, 2);
  await flush();
  assert.equal(available(await s.readSaleSupply(C, ID)), 70);
});

test("past the limit the caller waits for the shared read; a failed one is unknown, never a number", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000_000 });
  await s.readSaleSupply(C, ID);
  t.mock.timers.tick(s.STALE_LIMIT_MS + 1);
  next = async () => { throw new Error("boom"); };
  assert.deepEqual(await s.readSaleSupply(C, ID), { kind: "unknown" });
  assert.equal(s.saleSupplyHealth().unknownAnswers, 1);
});

test("a cold read that fails is unknown; a display takes any value it can get", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000_000 });
  next = async () => { throw new Error("down"); };
  assert.deepEqual(await s.readSaleSupply(C, ID, Infinity), { kind: "unknown" }, "nothing to show at all");
  t.mock.timers.tick(s.FAILURE_BACKOFF_MS + 1);
  next = async () => found(100, 10);
  await s.readSaleSupply(C, ID);
  t.mock.timers.tick(60 * 60_000);
  next = async () => { throw new Error("down"); };
  assert.equal(available(await s.readSaleSupply(C, ID, Infinity)), 90, "an hour old, still shown");
  assert.deepEqual(await s.readSaleSupply(C, ID), { kind: "unknown" }, "but never held against");
});

test("a read that never answers is abandoned after READ_TIMEOUT_MS", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000_000 });
  next = () => new Promise<Read>(() => {});
  const p = s.readSaleSupply(C, ID);
  await flush();
  t.mock.timers.tick(s.READ_TIMEOUT_MS);
  assert.deepEqual(await p, { kind: "unknown" });
  assert.equal(s.saleSupplyHealth().lastFailure?.kind, "timeout");
});

test("a slow RPC slows sales, never stops them: an answer after the timeout serves the next buyer", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000_000 });
  next = () => new Promise<Read>((r) => setTimeout(() => r(found(100, 10)), s.READ_TIMEOUT_MS + 500));
  const first = s.readSaleSupply(C, ID);
  await flush();
  t.mock.timers.tick(s.READ_TIMEOUT_MS);
  assert.deepEqual(await first, { kind: "unknown" }, "the buyer in the lock does not wait past the timeout");
  t.mock.timers.tick(500);
  await flush();
  // Served from the late answer at once; it is past REFRESH_MS, so one fresh read starts
  // behind it (still pending: the clock is not ticked, so waiting on it would hang).
  assert.equal(available(await s.readSaleSupply(C, ID)), 90);
  assert.equal(calls, 2);
});

test("a late answer is not used after an invalidation, or over a newer read", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000_000 });
  next = () => new Promise<Read>((r) => setTimeout(() => r(found(100, 0)), s.READ_TIMEOUT_MS + 500));
  const first = s.readSaleSupply(C, ID);
  await flush();
  t.mock.timers.tick(s.READ_TIMEOUT_MS);
  assert.equal((await first).kind, "unknown");
  s.invalidateSaleSupply(C, ID);
  t.mock.timers.tick(500);
  await flush();
  next = async () => found(100, 30);
  assert.equal(available(await s.readSaleSupply(C, ID)), 70, "the invalidated late answer was dropped");
  // A late answer from before the value we have never replaces it.
  s.__resetSaleSupplyForTests();
  next = () => new Promise<Read>((r) => setTimeout(() => r(found(100, 0)), s.READ_TIMEOUT_MS + 5_000));
  const slow = s.readSaleSupply(C, ID);
  await flush();
  t.mock.timers.tick(s.READ_TIMEOUT_MS);
  await slow;
  t.mock.timers.tick(s.FAILURE_BACKOFF_MS + 1);
  next = async () => found(100, 50);
  assert.equal(available(await s.readSaleSupply(C, ID)), 50);
  t.mock.timers.tick(5_000);
  await flush();
  assert.equal(available(await s.readSaleSupply(C, ID, Infinity)), 50, "the older late answer did not win");
});

test("after a failure no new read starts for FAILURE_BACKOFF_MS: a queue is not a queue of reads", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000_000 });
  next = async () => { throw new Error("429"); };
  assert.equal((await s.readSaleSupply(C, ID)).kind, "unknown");
  const queued = await Promise.all(Array.from({ length: 20 }, () => s.readSaleSupply(C, ID)));
  assert.ok(queued.every((v) => v.kind === "unknown"));
  assert.equal(calls, 1);
  t.mock.timers.tick(s.FAILURE_BACKOFF_MS + 1);
  next = async () => found(100, 10);
  assert.equal(available(await s.readSaleSupply(C, ID)), 90);
  assert.equal(calls, 2);
});

test("our own mints count at once, past a stale nextSlot, and never lower anything", async () => {
  assert.equal(available(await s.readSaleSupply(C, ID)), 90);
  // The fulfilment's id may be cased differently from the feed's.
  s.noteMintedSlots(C, ID.toUpperCase().replace("0X", "0x"), [10, 11, 12]);
  const v = await s.readSaleSupply(C, ID);
  assert.equal(available(v), 87);
  assert.equal((v as { sold: number }).sold, 13);
  s.noteMintedSlots(C, ID, [4]);
  assert.equal(available(await s.readSaleSupply(C, ID)), 87, "an older slot does not lower the floor");
  // The chain catching up past the floor wins.
  s.invalidateSaleSupply(C, ID);
  next = async () => found(100, 40);
  assert.equal(available(await s.readSaleSupply(C, ID)), 60);
  // Another contract, or another chain, is another key.
  s.noteMintedSlots({ ...C, chainId: 42161 }, ID, [99]);
  assert.equal(available(await s.readSaleSupply(C, ID)), 60);
});

test("an invalidation discards a read started before it; the floor survives", async () => {
  let release!: (r: Read) => void;
  next = () => new Promise<Read>((r) => { release = r; });
  const waiting = s.readSaleSupply(C, ID);
  await flush();
  s.noteMintedSlots(C, ID, [59]);
  s.invalidateSaleSupply(C, ID);
  next = async () => found(100, 20);
  release(found(100, 0)); // from before our relay's change: must not be used
  const v = await waiting;
  assert.equal(calls, 2);
  assert.equal(available(v), 40, "the fresh read, with the floor of 60 sold");
});

test("cancelled is one-way: a failed status read or a later false keeps it", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000_000 });
  next = async () => found(100, 10, true);
  assert.equal(((await s.readSaleSupply(C, ID)) as { cancelled: boolean }).cancelled, true);
  for (const later of [undefined, false]) {
    t.mock.timers.tick(s.REFRESH_MS + 1);
    next = async () => found(100, 10, later);
    await s.readSaleSupply(C, ID);
    await flush();
    assert.equal(((await s.readSaleSupply(C, ID)) as { cancelled: boolean }).cancelled, true);
  }
});

test("an event the contract does not know is not-found", async () => {
  next = async () => ({ event: null, cancelled: false });
  assert.deepEqual(await s.readSaleSupply(C, ID), { kind: "not-found" });
});

test("health names the failure kind only; an unknown answer alone (a page view) does not alarm", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000_000 });
  next = async () => { throw new Error("could not coalesce error (info={ \"requestUrl\": \"https://rpc.example/v2/SECRETKEY\" })"); };
  await s.readSaleSupply(C, ID, Infinity);
  const h = s.saleSupplyHealth();
  assert.equal(h.ok, true);
  assert.equal(h.unknownAnswers, 1);
  assert.equal(h.holdRefusals, 0);
  assert.equal(h.lastFailure?.kind, "error");
  assert.ok(!JSON.stringify(h).includes("SECRETKEY"));
});

test("health alarms at three refused holds within five minutes, and clears as they age out", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  s.noteHoldRefused();
  t.mock.timers.tick(60_000);
  s.noteHoldRefused();
  assert.equal(s.saleSupplyHealth().ok, true, "two: a blip");
  t.mock.timers.tick(60_000);
  s.noteHoldRefused();
  const h = s.saleSupplyHealth();
  assert.equal(h.ok, false);
  assert.equal(h.holdRefusals, 3);
  assert.equal(h.lastHoldRefusedAt, new Date(1_120_000).toISOString());
  t.mock.timers.tick(3 * 60_000 + 1); // the first is now past the window
  assert.equal(s.saleSupplyHealth().ok, true);
  // Three spread over more than the window never alarm.
  s.__resetSaleSupplyForTests();
  for (let i = 0; i < 6; i++) {
    s.noteHoldRefused();
    t.mock.timers.tick(3 * 60_000);
  }
  assert.equal(s.saleSupplyHealth().ok, true);
});
