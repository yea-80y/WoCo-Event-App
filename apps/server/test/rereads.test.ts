/**
 * The waits of `lib/swarm/rereads.ts`: soon after a change, then at growing waits while something
 * is missing, for about an hour, never two at once for one page. That the two things kept ready
 * use it is pinned in site-events-list.test.ts and event-details.test.ts.
 */
import { afterEach, beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { createRereads, type Rereads } from "../src/lib/swarm/rereads.js";

const MIN = 60_000;
let at = 0;
let reads: string[];
let whole: boolean;
let rereads: Rereads;

function pass(ms: number): void {
  for (let i = 0; i < ms; i += 1000) {
    at += 1000;
    mock.timers.tick(1000);
  }
}

beforeEach(() => {
  mock.timers.enable({ apis: ["setTimeout"] });
  at = 0;
  reads = [];
  whole = false;
  rereads = createRereads(async (key) => {
    reads.push(`${key} ${at / 1000}`);
    rereads.ended(key, !whole);
  });
});
afterEach(() => mock.timers.reset());

test("a change is read once, 4 s after the last save of it", () => {
  whole = true;
  rereads.soon("a");
  pass(3000);
  rereads.soon("a");
  pass(60 * MIN);
  assert.deepEqual(reads, ["a 7"]);
});

test("one with something missing is read again at growing waits, for an hour, then left", () => {
  rereads.soon("a");
  pass(16 * MIN);
  assert.deepEqual(reads, ["a 4", "a 24", "a 84", "a 204", "a 444", "a 684", "a 924"]);
  pass(24 * 60 * MIN);
  assert.equal(reads.length, 18);
  assert.equal(reads.at(-1), `a ${444 + 13 * 240}`);
});

test("it stops at the first whole one", () => {
  rereads.soon("a");
  pass(30_000);
  whole = true;
  pass(60 * MIN);
  assert.deepEqual(reads, ["a 4", "a 24", "a 84"]);
});

test("a visitor's read counts: whole ends the waits, and one with something missing starts them once", () => {
  rereads.ended("a", true);
  pass(5000);
  rereads.ended("a", true); // a second visitor, 5 s on
  pass(15_000);
  assert.deepEqual(reads, ["a 20"], "20 s after the first");
  rereads.ended("a", false);
  pass(60 * MIN);
  assert.equal(reads.length, 1);

  rereads.ended("b", false);
  pass(60 * MIN);
  assert.equal(reads.length, 1, "a whole one asks for nothing");
});

test("after giving up, the next read with something missing starts it over", () => {
  rereads.soon("a");
  pass(24 * 60 * MIN);
  const before = reads.length;
  rereads.ended("a", true);
  pass(20_000);
  assert.equal(reads.length, before + 1);
});

test("a read that ends before the one due after a change does not take its place, whole or not", () => {
  for (const again of [false, true]) {
    reads = [];
    at = 0;
    whole = true;
    rereads.soon("a");
    pass(2000);
    rereads.ended("a", again); // under way since before the change
    pass(60 * MIN);
    assert.deepEqual(reads, ["a 4"]);
  }
});

test("a change during the waits is read 4 s later, not at the end of one; pages wait on their own", () => {
  rereads.soon("a");
  pass(100_000); // the next is due at 204
  rereads.soon("a");
  rereads.soon("b");
  whole = true;
  pass(60 * MIN);
  assert.deepEqual(reads, ["a 4", "a 24", "a 84", "a 104", "b 104"]);
});
