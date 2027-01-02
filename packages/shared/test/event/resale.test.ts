/** The organiser's resale setting as everything reads it: what a signed event may say, and what a new one starts with. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { RESALE_NEW_EVENT, RESALE_STOP_EARLIEST_MIN, doorListFinalAt, readResaleSetting, resaleStopsAt, wavesOf } from "../../src/event/resale.js";

test("a setting is read whole or not at all, and nothing else comes with it", () => {
  for (const v of [undefined, null, true, "on", 60, [], {}, { beforeSoldOut: true }, { stopsMinutesAfterStart: "-60" }, { stopsMinutesAfterStart: 1.5 }, { stopsMinutesAfterStart: NaN }, { stopsMinutesAfterStart: RESALE_STOP_EARLIEST_MIN - 1 }]) {
    assert.equal(readResaleSetting(v), null, JSON.stringify(v));
  }
  assert.deepEqual(readResaleSetting({ stopsMinutesAfterStart: -60, hoursBefore: 3 }), { stopsMinutesAfterStart: -60 });
  assert.deepEqual(readResaleSetting({ stopsMinutesAfterStart: 90, beforeSoldOut: true }), { stopsMinutesAfterStart: 90, beforeSoldOut: true });
  for (const beforeSoldOut of [false, null, 1, "true", {}]) assert.deepEqual(readResaleSetting({ stopsMinutesAfterStart: 0, beforeSoldOut }), { stopsMinutesAfterStart: 0 }, "only true switches it on");
});

test("the waves of one ticket are those with its tier, and a type with none stands alone", () => {
  const at = (...tiers: unknown[]) => tiers.map((tierId, id) => ({ id, tierId })) as { id: number; tierId?: string }[];
  const s = at("a", "b", "a", undefined, undefined, "", "", "a b", "a b");
  assert.deepEqual(s.map((one) => wavesOf(s, one).map((x) => x.id)), [[0, 2], [1], [0, 2], [3], [4], [5], [6], [7], [8]]);
});

test("selling before the organiser has sold out changes nothing about when resale stops", () => {
  const event = { startDate: "2027-06-05T19:00:00Z", endDate: "2027-06-06T01:00:00Z" };
  for (const stopsMinutesAfterStart of [-60, 0, 120, 9999]) {
    const [a, b] = [{ ...event, resale: { stopsMinutesAfterStart } }, { ...event, resale: { stopsMinutesAfterStart, beforeSoldOut: true as const } }];
    assert.deepEqual([resaleStopsAt(a, null), doorListFinalAt(a)], [resaleStopsAt(b, null), doorListFinalAt(b)]);
  }
});

test("a new event starts with a setting the server takes as it is", () => {
  if (RESALE_NEW_EVENT) assert.deepEqual(readResaleSetting(RESALE_NEW_EVENT), RESALE_NEW_EVENT);
});
