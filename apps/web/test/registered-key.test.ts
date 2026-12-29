/** After a registration on ledger version 3: the event has to be this account's, under this account's key. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { NOT_YOUR_KEY, requireOwnKey, type RegisteredRead } from "../src/lib/ledger2/registered-key.js";
import { ShownError } from "../src/lib/shown-error.js";

const ME = "0x" + "a1".repeat(20);
const K = "0x" + "c1".repeat(20);
const OTHER = "0x" + "c2".repeat(20);
const mine = { organiser: ME, key: K };

/** Runs the check over `answers`, one per read; the last repeats. */
async function check(answers: Array<Awaited<ReturnType<RegisteredRead>> | Error>) {
  let reads = 0;
  const waits: number[] = [];
  const warn = console.warn;
  console.warn = () => {};
  try {
    await requireOwnKey(mine, async () => {
      const a = answers[Math.min(reads++, answers.length - 1)];
      if (a instanceof Error) throw a;
      return a;
    }, async (ms) => void waits.push(ms));
    return { ok: true, reads, waits };
  } catch (e) {
    assert.ok(e instanceof ShownError && e.message === NOT_YOUR_KEY, String(e));
    return { ok: false, reads, waits };
  } finally {
    console.warn = warn;
  }
}

test("our account and our key: goes on at the first answer, whatever the case of the hex", async () => {
  assert.deepEqual(await check([{ organiser: ME.toUpperCase(), organiserKey: K.toUpperCase() }]), { ok: true, reads: 1, waits: [] });
});

test("another key, or another account: stops at once", async () => {
  assert.deepEqual(await check([{ organiser: ME, organiserKey: OTHER }]), { ok: false, reads: 1, waits: [] });
  assert.deepEqual(await check([{ organiser: OTHER, organiserKey: K }]), { ok: false, reads: 1, waits: [] });
});

test("a node behind, or down, is asked again; three tries unread go on", async () => {
  assert.deepEqual(await check([null, { organiser: ME, organiserKey: OTHER }]), { ok: false, reads: 2, waits: [1000] });
  assert.deepEqual(await check([new Error("down"), null, { organiser: ME, organiserKey: OTHER }]), { ok: false, reads: 3, waits: [1000, 2000] });
  assert.deepEqual(await check([null]), { ok: true, reads: 3, waits: [1000, 2000] });
});
