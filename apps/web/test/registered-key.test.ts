/** After a registration on ledger version 3: the event has to be this account's, under this account's key. */
import { test } from "node:test";
import assert from "node:assert/strict";
import type { EventFeed } from "@woco/shared";
import { KEY_NOT_READ, NOT_YOUR_KEY, requireOwnKey, withCheckedIds, type RegisteredRead } from "../src/lib/ledger2/registered-key.js";
import { ShownError } from "../src/lib/shown-error.js";

const ME = "0x" + "a1".repeat(20);
const K = "0x" + "c1".repeat(20);
const OTHER = "0x" + "c2".repeat(20);
const mine = { organiser: ME, key: K };

/** Runs the check over `answers`, one per read; the last repeats. */
async function check(answers: Array<Awaited<ReturnType<RegisteredRead>> | Error>) {
  let reads = 0;
  const waits: number[] = [];
  try {
    await requireOwnKey(mine, async () => {
      const a = answers[Math.min(reads++, answers.length - 1)];
      if (a instanceof Error) throw a;
      return a;
    }, async (ms) => void waits.push(ms));
    return { ok: true, reads, waits };
  } catch (e) {
    assert.ok(e instanceof ShownError, String(e));
    return { ok: false, why: e.message, reads, waits };
  }
}

test("our account and our key: goes on at the first answer, whatever the case of the hex", async () => {
  assert.deepEqual(await check([{ organiser: ME.toUpperCase(), organiserKey: K.toUpperCase() }]), { ok: true, reads: 1, waits: [] });
});

test("another key, or another account: stops at once", async () => {
  assert.deepEqual(await check([{ organiser: ME, organiserKey: OTHER }]), { ok: false, why: NOT_YOUR_KEY, reads: 1, waits: [] });
  assert.deepEqual(await check([{ organiser: OTHER, organiserKey: K }]), { ok: false, why: NOT_YOUR_KEY, reads: 1, waits: [] });
});

test("a node behind, or down, is asked again, and its late answer still counts", async () => {
  const waits = [1000, 2000, 3000, 4000, 5000];
  assert.deepEqual(await check([null, { organiser: ME, organiserKey: OTHER }]), { ok: false, why: NOT_YOUR_KEY, reads: 2, waits: [1000] });
  assert.deepEqual(await check([new Error("down"), null, { organiser: ME, organiserKey: K }]), { ok: true, reads: 3, waits: [1000, 2000] });
  assert.deepEqual(await check([null, null, null, null, null, { organiser: ME, organiserKey: K }]), { ok: true, reads: 6, waits });
});

test("an event that is never read stops the publish: its id may not be registered yet, or by whom", async () => {
  const waits = [1000, 2000, 3000, 4000, 5000];
  assert.deepEqual(await check([null]), { ok: false, why: KEY_NOT_READ, reads: 6, waits });
  assert.deepEqual(await check([new Error("down")]), { ok: false, why: KEY_NOT_READ, reads: 6, waits });
});

test("the feed that is signed names only ids that were read back", () => {
  const feed = {
    eventId: "e", title: "Night",
    series: [{ seriesId: "a", name: "A", onChainEventId: "0xother" }, { seriesId: "b", name: "B", onChainEventId: "0xplanted" }, { seriesId: "c", name: "C" }],
  } as unknown as EventFeed;
  const signed = withCheckedIds(feed, new Map([["a", "0xa"], ["c", "0xc"]]));
  assert.deepEqual(signed, {
    eventId: "e", title: "Night",
    series: [{ seriesId: "a", name: "A", onChainEventId: "0xa" }, { seriesId: "b", name: "B" }, { seriesId: "c", name: "C", onChainEventId: "0xc" }],
  });
  assert.equal(feed.series[1]!.onChainEventId, "0xplanted", "the caller's copy was changed");
  assert.ok(withCheckedIds(feed, new Map()).series.every((x) => !("onChainEventId" in x)));
});
