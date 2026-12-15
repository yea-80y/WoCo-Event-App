/**
 * The store's remembered doors answer (5b4b-3 PR 1, Fable sign-off change 3): which answer is kept after a read, and
 * when a kept one answers without a read.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { DOORS_FRESH_MS, nextDoorsAnswer, owedFinish, reusableDoorsAnswer, type DoorsAnswer } from "../src/lib/auth/doors-answer.ts";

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

test("5b4b-3 PR 3: who can finish a removal owed - here, another passkey, add one first, or nobody (rule 1.3)", () => {
  const me = `0x${"a1".repeat(20)}`;
  const p2 = `0x${"b2".repeat(20)}`;
  const gone = `0x${"d4".repeat(20)}`;
  const read = (owners: string[], ringEntries: string[] | null, ringGen: number, creator: string | null = null) => ({ owners, ringEntries, ringGen, creator });
  // A passkey sign-in with an entry runs it here; without a box key (an email sign-in) never, entry or not.
  assert.equal(owedFinish(read([me, p2], [me, p2, gone], 1), me, true), "here");
  assert.equal(owedFinish(read([me, p2], [me, p2, gone], 1), me, false), "passkey");
  // Another listed passkey has an entry.
  assert.equal(owedFinish(read([me, p2], [p2, gone], 1), me, true), "passkey");
  // An entry for a key NOT listed never counts: that is the owed key itself.
  assert.equal(owedFinish(read([me], [gone], 1, null), me, true), "none");
  // TG.2 [email, P1] at generation 0, P1 removed itself: the email sign-in made the account - its seed is the keys - so
  // a passkey it adds gets an entry and finishes.
  assert.equal(owedFinish(read([me], [gone], 0, me), me, false), "add");
  // Past generation 0 the email key opens nothing: nobody can.
  assert.equal(owedFinish(read([me], [gone], 1, me), me, false), "none");
  // Not the creator: the seed-only add is not this sign-in's.
  assert.equal(owedFinish(read([me, p2], [gone], 0, p2), me, false), "none");
  // A sign-in that holds an entry but is itself off the list is never offered the move (Fable PR 3a sign-off N3).
  assert.equal(owedFinish(read([p2], [me, p2], 1), me, true), "passkey");
  // Case never decides.
  const up = (a: string) => a.toUpperCase().replace("0X", "0x");
  assert.equal(owedFinish(read([up(me), p2], [me, up(p2)], 1), up(me), true), "here");
  assert.equal(owedFinish(read([up(me)], [gone], 0, up(me)), me, false), "add");
});
