/** When resale stops, and when nothing can change hands any more (@woco/shared event/resale.ts). */
import test from "node:test";
import assert from "node:assert/strict";
import { doorListFinalAt, readResaleSetting, resaleFinalAt, resaleStopsAt, RESALE_STOP_BEFORE_END_MIN, RESALE_TAIL_MIN } from "@woco/shared";
import { CHECKOUT_EXPIRES_MIN_S, CHECKOUT_EXPIRES_SKEW_S } from "../src/lib/event/checkout-expiry.js";
import { RESERVATION_TTL_MS, SEATED_HOLD_GRACE_MS } from "../src/lib/event/reservation-store.js";

const START = Date.parse("2027-01-20T20:00:00Z"), MIN = 60_000, HOUR = 60 * MIN;
const at = (m: unknown, over: Record<string, unknown> = {}, chainEnd: number | null = null) =>
  resaleStopsAt({ startDate: "2027-01-20T20:00:00Z", endDate: "2027-01-21T02:00:00Z", resale: { stopsMinutesAfterStart: m } as never, ...over }, chainEnd);

test("the organiser's time, counted from the start", () => {
  assert.equal(at(-60), START - HOUR);
  assert.equal(at(0), START);
  assert.equal(at(90), START + 90 * MIN, "during the event");
  assert.equal(at(-7 * 24 * 60), START - 7 * 24 * HOUR);
  assert.equal(at(-60, { startDate: "2027-01-20T22:00:00Z" }), START + HOUR, "it moves with the start");
});

test("never later than an hour before the end: the event's, or the fixed onchain one where that is sooner", () => {
  assert.equal(at(100_000), START + 5 * HOUR);
  assert.equal(at(100_000, {}, START + 3 * HOUR), START + 2 * HOUR);
  assert.equal(at(100_000, {}, START + 30 * HOUR), START + 5 * HOUR);
  assert.equal(at(0, { endDate: "" }), START - HOUR, "no end of its own: it ends when it starts");
});

test("anything unusable is closed, not open", () => {
  for (const bad of [undefined, null, "60", NaN, 0.5, Infinity, -7 * 24 * 60 - 1]) assert.ok(Number.isNaN(at(bad)), String(bad));
  assert.ok(Number.isNaN(at(-60, { resale: undefined })));
  assert.ok(Number.isNaN(at(-60, { startDate: "soon" })));
  assert.ok(Number.isNaN(at(-60, { endDate: "late" })));
  for (const bad of [null, undefined, 5, "x", {}, { hoursBefore: 1 }]) assert.equal(readResaleSetting(bad), null);
  assert.deepEqual(readResaleSetting({ stopsMinutesAfterStart: -60, more: 1 }), { stopsMinutesAfterStart: -60 });
});

test("a purchase begun at the last moment has ended by FINAL, and FINAL is before the event's end", () => {
  const longest = RESERVATION_TTL_MS + (CHECKOUT_EXPIRES_MIN_S + CHECKOUT_EXPIRES_SKEW_S) * 1000 + SEATED_HOLD_GRACE_MS;
  assert.ok(resaleFinalAt(0) >= longest, `${resaleFinalAt(0) / MIN} min for ${longest / MIN}`);
  assert.ok(RESALE_TAIL_MIN <= RESALE_STOP_BEFORE_END_MIN - 5, "the last move still has time to land");
});

test("a door list can be the last one from STOP; with resale off, from a day before the start", () => {
  const e = (resale: unknown, over = {}) => doorListFinalAt({ startDate: "2027-01-20T20:00:00Z", endDate: "2027-01-21T02:00:00Z", resale: resale as never, ...over });
  assert.equal(e({ stopsMinutesAfterStart: -60 }), START - HOUR);
  assert.equal(e({ stopsMinutesAfterStart: 90 }), START + 90 * MIN);
  for (const off of [undefined, null, {}, { stopsMinutesAfterStart: "-60" }]) assert.equal(e(off), START - 24 * HOUR);
  assert.ok(Number.isNaN(e(undefined, { startDate: "soon" })) && Number.isNaN(e({ stopsMinutesAfterStart: -60 }, { startDate: "soon" })));
});
