/** An order's tickets are each minted, resold to it, or refunded: never two of them, never none. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { orderCounts } from "../src/lib/stripe/order-counts.js";

test("every ticket is counted once, and only an order that got nothing is empty", () => {
  for (let q = 1; q <= 10; q++) {
    for (let resold = 0; resold <= q; resold++) {
      const { toMint } = orderCounts(q, resold, 0);
      for (let minted = 0; minted <= toMint; minted++) {
        const c = orderCounts(q, resold, minted);
        assert.equal(c.unfilled + resold + minted, q);
        assert.equal(c.empty, c.unfilled === q);
      }
    }
  }
  assert.deepEqual(orderCounts(3, 1, 0), { toMint: 2, unfilled: 2, empty: false });
});
