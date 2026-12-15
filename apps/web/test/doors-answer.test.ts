/**
 * The store's remembered doors answer (5b4b-3 PR 1, Fable sign-off change 3): which answer is kept after a read, and
 * when a kept one answers without a read.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { DOORS_FRESH_MS, nextDoorsAnswer, reusableDoorsAnswer, type DoorsAnswer } from "../src/lib/auth/doors-answer.ts";

const A = "0xaa:0x01";
const B = "0xaa:0x02";
const at = (who: string, sealed: boolean, t: number): DoorsAnswer => ({ who, sealed, at: t });

test("a slow read that began first never replaces a newer answer, whichever finishes last", () => {
  const newer = at(A, false, 2_000);
  assert.deepEqual(nextDoorsAnswer(newer, A, at(A, true, 1_000)), newer, "the older read's yes is dropped");
  assert.deepEqual(nextDoorsAnswer(at(A, true, 1_000), A, newer), newer, "a newer read replaces an older answer");
  assert.deepEqual(nextDoorsAnswer(newer, A, at(A, true, 2_000)), at(A, true, 2_000), "the same read, shared: its answer");
  assert.deepEqual(nextDoorsAnswer(null, A, at(A, true, 5)), at(A, true, 5));
});

test("never another sign-in's answer: a read for anyone but who is signed in now changes nothing", () => {
  const held = at(B, true, 10);
  assert.deepEqual(nextDoorsAnswer(held, B, at(A, true, 20)), held, "signed in as B now");
  assert.equal(nextDoorsAnswer(null, null, at(A, true, 20)), null, "signed out now");
  // Another sign-in's older answer does not block this one's.
  assert.deepEqual(nextDoorsAnswer(at(B, true, 99), A, at(A, false, 1)), at(A, false, 1));
});

test("a kept answer is reused for 30 s from its read's start, for the same sign-in only", () => {
  assert.equal(DOORS_FRESH_MS, 30_000);
  const held = at(A, true, 1_000);
  assert.equal(reusableDoorsAnswer(held, A, 1_000 + DOORS_FRESH_MS - 1), true);
  assert.equal(reusableDoorsAnswer(at(A, false, 1_000), A, 1_000), false, "a no is reused too");
  assert.equal(reusableDoorsAnswer(held, A, 1_000 + DOORS_FRESH_MS), null, "read again at 30 s");
  assert.equal(reusableDoorsAnswer(held, B, 1_001), null, "another sign-in reads its own");
  assert.equal(reusableDoorsAnswer(null, A, 1_001), null);
});
