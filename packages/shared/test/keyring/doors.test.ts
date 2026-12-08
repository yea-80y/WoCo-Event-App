/**
 * `doorsSealed` (5b4b-3, Fable design consult 12-08 Q3): Fable's table, one row per case, plus the edges the
 * table leaves implicit (the login itself listed, an empty or unread list, case).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { doorsSealed } from "../../src/keyring/doors.js";

const P = "0x" + "a1".repeat(20);
const P1 = P;
const P2 = "0x" + "b2".repeat(20);
const E = "0x" + "e3".repeat(20);

const own = { key: P, ownSeed: true };
const carried = { key: P, ownSeed: false };

test("the table (Fable Q3)", () => {
  const rows: Array<[string, string[], string[] | null, typeof own, boolean]> = [
    ["[P], no ring, its own seed", [P], null, own, true],
    ["[E] (an email login: no box key, never its own PRF seed)", [E], null, { key: E, ownSeed: false }, false],
    ["[P, E], ring {P} at any generation", [P, E], [P], own, false],
    ["[P], ring {P}", [P], [P], own, true],
    ["[P1, P2], ring {P1}", [P1, P2], [P1], own, false],
    ["[P1, P2], ring {P1, P2}", [P1, P2], [P1, P2], own, true],
    ["[P], no ring, a seed it carried (not its own)", [P], null, carried, false],
    // No ring says nothing about a second owner's secret: its own seed is not enough then.
    ["[P, E], no ring, its own seed", [P, E], null, own, false],
    ["[P1, P2], no ring, its own seed", [P1, P2], null, own, false],
  ];
  for (const [name, owners, ringEntries, self, want] of rows) {
    assert.equal(doorsSealed({ owners, ringEntries }, self), want, name);
  }
});

test("a ring entry for an owner is enough whatever seed this login carried in", () => {
  assert.equal(doorsSealed({ owners: [P1, P2], ringEntries: [P2, P1] }, { key: P2, ownSeed: false }), true);
});

test("a login that is not on the list is never sealed, ring or not", () => {
  assert.equal(doorsSealed({ owners: [P1], ringEntries: [P1, P2] }, { key: P2, ownSeed: false }), false);
  assert.equal(doorsSealed({ owners: [P1], ringEntries: null }, { key: P2, ownSeed: true }), false);
});

test("an empty owner list (unread, or no code and not the creator) is never sealed", () => {
  assert.equal(doorsSealed({ owners: [], ringEntries: null }, own), false);
  assert.equal(doorsSealed({ owners: [], ringEntries: [P] }, own), false);
});

test("a ring entry for a key that is no longer an owner changes nothing", () => {
  assert.equal(doorsSealed({ owners: [P1], ringEntries: [P1, E] }, { key: P1, ownSeed: false }), true);
});

test("addresses compare in any case", () => {
  assert.equal(doorsSealed({ owners: [P1.toUpperCase().replace("0X", "0x")], ringEntries: [P1] }, { key: P1, ownSeed: false }), true);
  assert.equal(doorsSealed({ owners: [P1], ringEntries: [P1.toUpperCase().replace("0X", "0x")] }, { key: P1.toUpperCase().replace("0X", "0x"), ownSeed: false }), true);
});
