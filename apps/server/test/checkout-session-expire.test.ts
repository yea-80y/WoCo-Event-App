import { test } from "node:test";
import assert from "node:assert/strict";
import { expireCheckoutSession, type SessionApi } from "../src/lib/stripe/checkout-session-expire.js";

const c = { sessionId: "cs_1", account: "acct_1", expiresAt: new Date(Date.now() + 60_000).toISOString(), sessions: 1 };
/** `expires`: does each ask to close succeed; `reads`: what each read back says. */
function stripe(expires: boolean[], reads: Array<string | Error>) {
  const asked: string[] = [];
  const api: SessionApi = {
    expire: async () => {
      asked.push("expire");
      if (!expires.shift()) throw new Error("timed out");
    },
    status: async () => {
      asked.push("read");
      const r = reads.shift()!;
      if (r instanceof Error) throw r;
      return r;
    },
  };
  return { asked, run: () => expireCheckoutSession(c, api) };
}

test("a page still open after a slow close is asked once more", async () => {
  const s = stripe([false, true], ["open"]);
  assert.equal(await s.run(), "expired");
  assert.deepEqual(s.asked, ["expire", "read", "expire"]);
});

test("the first ask went through late: the second is refused, and the read back says so", async () => {
  assert.equal(await stripe([false, false], ["open", "expired"]).run(), "expired");
  assert.equal(await stripe([false, false], ["open", "complete"]).run(), "complete");
});

test("twice and no more; out of reach is not asked again; a sale is never closed over", async () => {
  const stuck = stripe([false, false], ["open", "open"]);
  assert.equal(await stuck.run(), "error");
  assert.equal(stuck.asked.length, 4);
  const gone = stripe([false], [new Error("no route")]);
  assert.equal(await gone.run(), "error");
  assert.equal(gone.asked.length, 2);
  const paid = stripe([false], ["complete"]);
  assert.equal(await paid.run(), "complete");
  assert.equal(paid.asked.length, 2);
});
