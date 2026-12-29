/**
 * The ticket price's way from create-checkout to the sale record (routes/stripe.ts), read
 * from source as the other checkout wiring tests are. Parsing and storage are tested in
 * ticket-sales.test.ts, the arithmetic in checkout-fees.test.ts.
 *
 * Pinned: the price is what the ticket costs WITHOUT the booking fee; it is in the metadata
 * before the integrity tag is signed over it; and the webhook reads it only from metadata
 * that passed that check.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { computeCardFees } from "../src/lib/stripe/checkout-fees.js";
import { inOrder } from "./order.ts";

const src = readFileSync(new URL("../src/routes/stripe.ts", import.meta.url), "utf8");

test("the session carries the ticket price, under the integrity tag, and not for seats", () => {
  assert.match(src, /\.\.\.\(seatedLines \? \{\} : \{ unitPriceMinor: String\(subtotalAmount \/ quantity\) \}\)/);
  inOrder(src, "unitPriceMinor: String(", "const clientReferenceId = signCheckoutTag({");
});

test("subtotal / quantity is the whole ticket price in every fee mode", () => {
  const modes = [
    { feePassedToCustomer: false },
    { feePassedToCustomer: true, buyerFeePercent: 10 },
    { feePassedToCustomer: true, coverFees: { stripeBp: 150, stripeFixedMinor: 20, radarMinor: 0 } },
  ];
  for (const m of modes) {
    for (const qty of [1, 3, 7, 10]) {
      assert.equal(String(computeCardFees(m, 19.99, qty).subtotalAmount / qty), "1999");
    }
  }
});

test("the webhook reads it from verified metadata only", () => {
  assert.match(src, /unitPriceMinor: saleUnitPrice\(md\.unitPriceMinor, saleQuantity, session\.amount_total \?\? 0\)/);
  assert.match(src, /const md = verdict\.kind === "ours" \? \(session\.metadata \?\? \{\}\) : \{\};/);
});

test("the live wiring hands the store every argument fulfilment gives it", () => {
  const live = readFileSync(new URL("../src/lib/stripe/fulfilment-live.ts", import.meta.url), "utf8");
  assert.match(live, /^  recordSaleSlots,$/m, "the store's own function, so no argument and no answer is lost on the way");
});
