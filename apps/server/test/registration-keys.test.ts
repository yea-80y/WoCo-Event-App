/**
 * The walk over our own registrations that says which organiser keys an account's events
 * were given. It answers whole or throws: a missed registration would let a second key in.
 */

import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { registrationKeysOf, _resetRegistrationKeysForTests, type RegistrationKeyReads } from "../src/lib/chain/registration-keys.js";

const TARGET = { chainId: 8453, address: "0x" + "3f".repeat(20), version: "ledger3" as const };
const SPONSOR = "0x" + "5a".repeat(20);
const OLD_SPONSOR = "0x" + "5b".repeat(20);
const ME = "0x" + "a1".repeat(20);
const THEM = "0x" + "b2".repeat(20);
const K1 = "0x" + "c1".repeat(20);
const K2 = "0x" + "c2".repeat(20);

beforeEach(() => _resetRegistrationKeysForTests());

type Entry = { organiser: string; key: string };
/** A chain where block 90 is safe and 100 the newest; the last `unsafe` registrations are newer than 90. */
function chain(by: Record<string, Entry[]>, unsafe = 0) {
  const calls: Array<{ sponsor: string; from: number; to: number; block: number }> = [];
  const c = {
    by, unsafe, calls,
    reads: {
      heads: async () => ({ safe: 90, latest: 100 }),
      count: async (s, block) => (c.by[s]?.length ?? 0) - (block === 90 ? c.unsafe : 0),
      entries: async (sponsor, from, to, block) => {
        calls.push({ sponsor, from, to, block });
        return (c.by[sponsor] ?? []).slice(from, to);
      },
    } as RegistrationKeyReads,
  };
  return c;
}
const e = (organiser: string, key: string): Entry => ({ organiser, key });

test("only this organiser's keys, each once, over every sponsor that has registered", async () => {
  const c = chain({ [SPONSOR]: [e(ME, K1), e(THEM, K2), e(ME, K1)], [OLD_SPONSOR]: [e(ME, K2)] });
  assert.deepEqual(await registrationKeysOf(TARGET, ME.toUpperCase().replace("0X", "0x"), { sponsors: [SPONSOR], reads: c.reads }), [K1]);
  assert.deepEqual((await registrationKeysOf(TARGET, ME, { sponsors: [SPONSOR, OLD_SPONSOR], reads: c.reads })).sort(), [K1, K2]);
  assert.deepEqual(await registrationKeysOf(TARGET, "0x" + "ee".repeat(20), { sponsors: [SPONSOR], reads: c.reads }), []);
});

test("what was read at a safe block is not read again; anything newer always is", async () => {
  const c = chain({ [SPONSOR]: [e(ME, K1), e(ME, K1), e(ME, K2)] }, 1);
  assert.deepEqual((await registrationKeysOf(TARGET, ME, { sponsors: [SPONSOR], reads: c.reads })).sort(), [K1, K2]);
  assert.deepEqual(c.calls.map(({ from, to, block }) => [from, to, block]), [[0, 2, 90], [2, 3, 100]]);
  // The newest was reorganised away and another account's took its number.
  c.calls.length = 0;
  c.by[SPONSOR]![2] = e(THEM, K2);
  assert.deepEqual(await registrationKeysOf(TARGET, ME, { sponsors: [SPONSOR], reads: c.reads }), [K1]);
  assert.deepEqual(c.calls.map(({ from, to, block }) => [from, to, block]), [[2, 3, 100]]);
});

test("a node behind what is already known throws, never a shorter answer", async () => {
  const c = chain({ [SPONSOR]: [e(ME, K1), e(ME, K1)] });
  await registrationKeysOf(TARGET, ME, { sponsors: [SPONSOR], reads: c.reads });
  c.by[SPONSOR] = [e(ME, K1)];
  await assert.rejects(registrationKeysOf(TARGET, ME, { sponsors: [SPONSOR], reads: c.reads }), /went backwards/);
});

test("a newest count under the safe one, a count that is no number, or a short page throws", async () => {
  const c = chain({ [SPONSOR]: [e(ME, K1), e(ME, K1)] });
  const withReads = (over: Partial<RegistrationKeyReads>) =>
    registrationKeysOf(TARGET, ME, { sponsors: [SPONSOR], reads: { ...c.reads, ...over } });
  await assert.rejects(withReads({ count: async (_s, block) => (block === 90 ? 2 : 1) }), /went backwards/);
  await assert.rejects(withReads({ count: async () => NaN }), /went backwards/);
  await assert.rejects(withReads({ entries: async () => [e(ME, K1)] }), /came back short/);
  await assert.rejects(withReads({ heads: async () => { throw new Error("rpc down"); } }), /rpc down/);
  assert.deepEqual(await withReads({}), [K1], "a failed walk remembers nothing wrong");
});

test("a walk that fails part-way goes on from the pages it read", async () => {
  const c = chain({ [SPONSOR]: Array.from({ length: 60 }, (_, i) => e(ME, i < 59 ? K1 : K2)) });
  const entries = c.reads.entries;
  let fail = true;
  c.reads.entries = async (s, from, to, block) => {
    if (fail && from >= 50) throw new Error("rpc down");
    return entries(s, from, to, block);
  };
  await assert.rejects(registrationKeysOf(TARGET, ME, { sponsors: [SPONSOR], reads: c.reads }), /rpc down/);
  fail = false;
  c.calls.length = 0;
  assert.deepEqual((await registrationKeysOf(TARGET, ME, { sponsors: [SPONSOR], reads: c.reads })).sort(), [K1, K2]);
  assert.deepEqual(c.calls.map(({ from, to }) => [from, to]), [[50, 60]]);
});

test("two walks at once read each registration once", async () => {
  const c = chain({ [SPONSOR]: [e(ME, K1), e(ME, K1)] });
  const both = await Promise.all([1, 2].map(() => registrationKeysOf(TARGET, ME, { sponsors: [SPONSOR], reads: c.reads })));
  assert.deepEqual(both, [[K1], [K1]]);
  assert.deepEqual(c.calls.map(({ from, to }) => [from, to]), [[0, 2]]);
});
