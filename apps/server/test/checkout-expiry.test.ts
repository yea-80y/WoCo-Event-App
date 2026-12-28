/**
 * How long a payment page lasts: Stripe's shortest for every sale, in epoch SECONDS, inside the
 * window Stripe accepts (30 minutes to 24 hours). So no page outlives an event by more than
 * Stripe itself makes us allow (#300), whatever the event's dates say.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { CHECKOUT_EXPIRES_MIN_S, pageExpiresAt } from "../src/lib/event/checkout-expiry.js";

const NOW_MS = new Date("2026-08-17T12:00:00.900Z").getTime();

test("a page gets Stripe's floor and a little over, so a fast clock of ours is never under it", () => {
  const life = pageExpiresAt(NOW_MS) - NOW_MS / 1000;
  assert.equal(CHECKOUT_EXPIRES_MIN_S, 1800);
  assert.ok(life > 1800 + 60 && life < 1800 + 180, String(life));
  assert.ok(Number.isInteger(pageExpiresAt(NOW_MS)));
});
