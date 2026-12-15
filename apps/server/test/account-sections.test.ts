/**
 * Health sections follow the account stack (Phase 5; Fable consult 12-03, 4d): each stack reports
 * its own sections only, calls only its own sources, and a monitor naming the other stack's
 * section is told so (400), never a silent green.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { accountHealthSections, KERNEL_SECTIONS, SAFE_SECTIONS } from "../src/lib/health/account-sections.js";
import { alarmGate } from "../src/lib/health/alarm-gate.js";

function sources(called: string[]) {
  const red = (n: string) => () => (called.push(n), { ok: false });
  return {
    kernelDeployedStore: red("kernelDeployedStore"),
    paymaster: red("paymaster"),
    zerodevPolicy: red("zerodevPolicy"),
    safeSponsor: red("safeSponsor"),
    safeAccountsStore: red("safeAccountsStore"),
    accountChain: red("accountChain"),
  };
}

test("each stack reports exactly its own sections and calls only their sources", () => {
  for (const [stack, own] of [["kernel", KERNEL_SECTIONS], ["safe", SAFE_SECTIONS]] as const) {
    const called: string[] = [];
    const s = accountHealthSections(stack, sources(called));
    assert.deepEqual(Object.keys(s), [...own]);
    assert.deepEqual(called, [...own]);
  }
  assert.deepEqual(
    [...KERNEL_SECTIONS, ...SAFE_SECTIONS].filter((n, i, a) => a.indexOf(n) !== i),
    [],
    "no section on both stacks",
  );
});

test("a monitor watching the other stack's section gets a 400, not a green", () => {
  const report = { ok: true, ...accountHealthSections("safe", sources([])) };
  assert.equal(alarmGate(report, "zerodevPolicy").status, 400);
  assert.equal(alarmGate(report, "safeSponsor").status, 503);
  const kernel = { ok: true, ...accountHealthSections("kernel", sources([])) };
  assert.equal(alarmGate(kernel, "safeSponsor").status, 400);
});
