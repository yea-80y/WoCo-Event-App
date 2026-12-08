// Order pins for source and log checks. `indexOf(a) < indexOf(b)` alone passes when `a` is gone (-1 is less than any
// position), so a deleted line reads as "in order": every pin asks for both before it compares them.
import assert from "node:assert/strict";

/** `a` and `b` are both in `hay` (source text or a call log), and `a` comes first. */
export function inOrder(hay: string | readonly string[], a: string, b: string, why = "order"): void {
  const ia = hay.indexOf(a);
  const ib = hay.indexOf(b);
  assert.ok(ia >= 0, `${why}: missing ${a}`);
  assert.ok(ib >= 0, `${why}: missing ${b}`);
  assert.ok(ia < ib, `${why}: ${a} must come before ${b}`);
}

/** Positions found by `indexOf`, each present (>= 0), strictly increasing: the steps happen in this order. */
export function ascending(why: string, ...at: number[]): void {
  at.forEach((p, i) => assert.ok(p >= 0, `${why}: step ${i + 1} is missing`));
  for (let i = 1; i < at.length; i++) assert.ok(at[i - 1] < at[i], `${why}: step ${i} must come before step ${i + 1}`);
}
