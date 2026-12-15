import { test } from "node:test";
import assert from "node:assert/strict";
import { fetchKeyRing, RING_READ_TIMEOUT_MS } from "../src/lib/keyring/ring-read.ts";

// A ring read waits on the gateway; one that never answers must end as an error (Fable PR 1 sign-off, PR 2 entry
// condition): sign-in, the doors read and an email sign-in's key check wait on it, and the doors read keeps the
// promise for the tab.

const REF = "ab".repeat(32);

test("a ring read the gateway never answers ends as an error within its limit", async () => {
  const real = globalThis.fetch;
  let sawSignal = false;
  globalThis.fetch = ((_url: string, init?: RequestInit) =>
    new Promise((_resolve, reject) => {
      const signal = init?.signal;
      if (!signal) return; // no limit: hangs for ever, and the test's own timeout fails it
      sawSignal = true;
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    })) as typeof fetch;
  try {
    const started = Date.now();
    await assert.rejects(fetchKeyRing(REF, 50));
    assert.ok(sawSignal, "the chunk fetch carries the read's limit");
    assert.ok(Date.now() - started < 5_000);
  } finally {
    globalThis.fetch = real;
  }
});

test("the default limit bounds a whole read, not each chunk", () => {
  assert.equal(RING_READ_TIMEOUT_MS, 20_000);
});
