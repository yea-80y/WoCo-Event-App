/**
 * The minimum ticket price. Below it a card sale either loses most of its price
 * to Stripe's per-card fee or, under 34p, carries no platform fee and is refused
 * at checkout (#645) - so an organiser must not be able to publish one.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { isTicketPrice, MIN_TICKET_PRICE, ticketPriceMeetsMinimum } from "../../src/features.js";

test("the minimum is one unit of the currency, inclusive", () => {
  assert.equal(MIN_TICKET_PRICE, 1);
  for (const ok of ["1", "1.00", " 1.5 ", "10"]) assert.equal(ticketPriceMeetsMinimum(ok), true, ok);
  for (const no of ["0.99", "0.30", "0", "", "abc", undefined, "-5"]) {
    assert.equal(ticketPriceMeetsMinimum(no), false, String(no));
  }
});

test("a price that would be charged as another number is not one", () => {
  for (const no of ["1,200", "10,50", "12abc", "£12", "1e3", "12.505", "1 200", "12.", ".50", "-5", "1234567", "1٢"]) {
    assert.equal(isTicketPrice(no), false, no);
    assert.equal(ticketPriceMeetsMinimum(no), false, no);
  }
  for (const ok of ["1200", "10.5", "10.50", " 12 ", "0.99", "999999"]) assert.equal(isTicketPrice(ok), true, ok);
});

test("publish, the editor and the server all apply it", () => {
  const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), "utf-8");
  assert.match(read("../../../../apps/server/src/routes/events.ts"), /!ticketPriceMeetsMinimum\(s\.payment\.price\)/);
  assert.match(read("../../../../apps/web/src/lib/creator/events/PublishButton.svelte"), /ticketPriceMeetsMinimum\(s\.payment\.price\)/);
  const editor = read("../../../../apps/web/src/lib/creator/events/TicketSeriesEditor.svelte");
  assert.match(editor, /\{#snippet priceTooLow\(tier: TierGroup, price: string\)\}\s*\{#if price\.trim\(\) && !isTicketPrice\(price\)\}[^{]*\{:else if price\.trim\(\) && !ticketPriceMeetsMinimum\(price\)\}/);
  assert.match(editor, /\{@render priceTooLow\(tier, wave\.price\)\}/, "said on each wave");
  assert.match(editor, /\{@render priceTooLow\(tier, tier\.waves\[0\]!\.price\)\}/, "and on a ticket sold in one go");
});
