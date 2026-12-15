/**
 * The pure rules of safe-signer.ts: the ordering judge (ports kernel-owner-ordering.test.ts)
 * and the decision truth table (ports the decision rows of kernel-owner-rotation and
 * kernel-deployed-chain). Every branch here is a row; the I/O around them is in
 * safe-signer-flows.test.ts.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  decideSafeSigner,
  judgeSafeRead,
  safeOwnerState,
  safeStanding,
  type SafeReadOutcome,
} from "../src/lib/auth/safe-signer.js";

const A = "0x00000000000000000000000000000000000000a1";
const B = "0x00000000000000000000000000000000000000b2";
const set = (owners: string[], threshold = 1) => safeOwnerState({ deployed: true, owners, threshold })!;

test("a set is one value: order-free, threshold included; no code is null", () => {
  assert.equal(set([B, A]), set([A, B]));
  assert.notEqual(set([A, B], 1), set([A, B], 2));
  assert.notEqual(set([A]), set([A, B]));
  assert.equal(safeOwnerState({ deployed: false, owners: [], threshold: 0 }), null);
});

test("ordering: no record - any read is fresh", () => {
  assert.equal(judgeSafeRead(undefined, { state: set([A]), block: 1 }), "fresh");
  assert.equal(judgeSafeRead(undefined, { state: null, block: 1 }), "fresh");
});

test("ordering: the same set is fresh at ANY block - replica jitter never refuses", () => {
  const rec = { state: set([A]), block: 100 };
  for (const block of [1, 99, 100, 101, 10_000]) assert.equal(judgeSafeRead(rec, { state: set([A]), block }), "fresh", String(block));
});

test("ordering: another set at a LATER block is a change", () => {
  assert.equal(judgeSafeRead({ state: set([A]), block: 100 }, { state: set([B]), block: 101 }), "change");
  assert.equal(judgeSafeRead({ state: set([A]), block: 100 }, { state: set([A, B]), block: 101 }), "change");
  assert.equal(judgeSafeRead({ state: set([A]), block: 100 }, { state: set([A], 2), block: 101 }), "change", "a threshold change is a change");
});

test("ordering: another set at an EARLIER or the SAME block is stale - one block has one state", () => {
  const rec = { state: set([B]), block: 100 };
  assert.equal(judgeSafeRead(rec, { state: set([A]), block: 99 }), "stale");
  assert.equal(judgeSafeRead(rec, { state: set([A]), block: 100 }), "stale");
  assert.equal(judgeSafeRead(rec, { state: set([A, B]), block: 100 }), "stale");
});

test("ordering: no code is never a change - later is fresh (the decision refuses), earlier is stale", () => {
  const rec = { state: set([A]), block: 100 };
  assert.equal(judgeSafeRead(rec, { state: null, block: 101 }), "fresh");
  assert.equal(judgeSafeRead(rec, { state: null, block: 100 }), "stale");
  assert.equal(judgeSafeRead(rec, { state: null, block: 5 }), "stale");
});

test("ordering: a key can come back - the order is by block, not by history", () => {
  assert.equal(judgeSafeRead({ state: set([B]), block: 200 }, { state: set([A]), block: 300 }), "change");
});

test("standing: on the set AND threshold 1; never for no code", () => {
  const read = (owners: string[], threshold: number) => ({ block: 1, deployed: true, owners, threshold });
  assert.equal(safeStanding(read([A, B], 1), A), true);
  assert.equal(safeStanding(read([A, B], 1), A.toUpperCase().replace("0X", "0x")), true, "case-insensitive key");
  assert.equal(safeStanding(read([B], 1), A), false);
  assert.equal(safeStanding(read([A, B], 2), A), false, "a raised threshold is multi-key control: no single-key session");
  assert.equal(safeStanding({ block: 1, deployed: false, owners: [A], threshold: 1 }, A), false);
});

const OUTCOMES: SafeReadOutcome[] = [
  { kind: "deployed", standing: true },
  { kind: "deployed", standing: false },
  { kind: "undeployed" },
  { kind: "unknown" },
];
const bools = [false, true];

test("decision: a deployed read settles it, both ways, whatever else is known", () => {
  for (const counterfactualMatches of bools)
    for (const knownDeployed of bools)
      for (const knownExcluded of bools)
        for (const sponsored of bools) {
          const facts = { counterfactualMatches, knownDeployed, knownExcluded, sponsored };
          assert.equal(decideSafeSigner({ outcome: { kind: "deployed", standing: true }, ...facts }), true, JSON.stringify(facts));
          assert.equal(decideSafeSigner({ outcome: { kind: "deployed", standing: false }, ...facts }), false, JSON.stringify(facts));
        }
});

test("decision: never seen - the counterfactual decides, for no code and for unknown", () => {
  for (const outcome of [{ kind: "undeployed" }, { kind: "unknown" }] as SafeReadOutcome[]) {
    const base = { outcome, knownDeployed: false, knownExcluded: false, sponsored: false };
    assert.equal(decideSafeSigner({ ...base, counterfactualMatches: true }), true, outcome.kind);
    assert.equal(decideSafeSigner({ ...base, counterfactualMatches: false }), false, outcome.kind);
  }
});

test("decision: KNOWN DEPLOYED refuses no code and unknown, counterfactual or not", () => {
  for (const outcome of [{ kind: "undeployed" }, { kind: "unknown" }] as SafeReadOutcome[]) {
    assert.equal(decideSafeSigner({ outcome, counterfactualMatches: true, knownDeployed: true, knownExcluded: false, sponsored: false }), false);
  }
});

test("decision: a key seen moved off the account refuses on its own (the row that isolates it)", () => {
  for (const outcome of [{ kind: "undeployed" }, { kind: "unknown" }] as SafeReadOutcome[]) {
    assert.equal(decideSafeSigner({ outcome, counterfactualMatches: true, knownDeployed: false, knownExcluded: true, sponsored: false }), false);
  }
});

test("decision: sponsored refuses an UNKNOWN read only - no code still means undeployed", () => {
  const facts = { counterfactualMatches: true, knownDeployed: false, knownExcluded: false, sponsored: true };
  assert.equal(decideSafeSigner({ outcome: { kind: "unknown" }, ...facts }), false);
  assert.equal(decideSafeSigner({ outcome: { kind: "undeployed" }, ...facts }), true);
});

test("decision: nothing but a standing read or an untouched first key is ever admitted", () => {
  for (const outcome of OUTCOMES)
    for (const counterfactualMatches of bools)
      for (const knownDeployed of bools)
        for (const knownExcluded of bools)
          for (const sponsored of bools) {
            const allowed = decideSafeSigner({ outcome, counterfactualMatches, knownDeployed, knownExcluded, sponsored });
            const standing = outcome.kind === "deployed" && outcome.standing;
            const untouchedFirstKey = outcome.kind !== "deployed" && counterfactualMatches && !knownDeployed && !knownExcluded;
            if (allowed) assert.ok(standing || untouchedFirstKey, JSON.stringify({ outcome, counterfactualMatches, knownDeployed, knownExcluded, sponsored }));
          }
});
