/**
 * A wrong hour here puts tickets on sale for the wrong time, so the clock changes are the test.
 *
 * MUTATION: read the offset on one side only, drop the round trip, or let Date.UTC roll an
 * impossible day forward, and a case goes red.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { instantAt, isTimeZone, isWallClock, wallClockAt } from "../../src/event/zoned-time.js";

const iso = (value: string, zone: string) => instantAt(value, zone)?.toISOString() ?? null;

test("a venue's clock time becomes the right instant, summer and winter", () => {
  assert.equal(iso("2027-03-06T22:00", "Europe/London"), "2027-03-06T22:00:00.000Z");
  assert.equal(iso("2027-07-10T22:00", "Europe/London"), "2027-07-10T21:00:00.000Z");
  assert.equal(iso("2027-07-10T22:00", "Europe/Madrid"), "2027-07-10T20:00:00.000Z");
  assert.equal(iso("2027-07-10T22:00", "America/New_York"), "2027-07-11T02:00:00.000Z");
  assert.equal(iso("2027-01-10T19:30", "Asia/Kolkata"), "2027-01-10T14:00:00.000Z");
  assert.equal(iso("2027-01-10T19:30", "Pacific/Auckland"), "2027-01-10T06:30:00.000Z");
});

test("the hours round a clock change", () => {
  // UK, 28 March 2027: 01:00 becomes 02:00.
  assert.equal(iso("2027-03-28T00:59", "Europe/London"), "2027-03-28T00:59:00.000Z");
  assert.equal(iso("2027-03-28T01:00", "Europe/London"), null, "an hour that never happens");
  assert.equal(iso("2027-03-28T01:59", "Europe/London"), null);
  assert.equal(iso("2027-03-28T02:00", "Europe/London"), "2027-03-28T01:00:00.000Z");
  // UK, 31 October 2027: 02:00 becomes 01:00, so 01:30 happens twice.
  assert.equal(iso("2027-10-31T01:30", "Europe/London"), "2027-10-31T00:30:00.000Z", "the first of the two");
  assert.equal(iso("2027-10-31T02:00", "Europe/London"), "2027-10-31T02:00:00.000Z");
  assert.equal(iso("2027-10-31T04:00", "Europe/London"), "2027-10-31T04:00:00.000Z");
});

test("there and back: every hour round each clock change, and through the year", () => {
  const H = 3_600_000;
  const changes: Record<string, number[]> = {
    "Europe/London": [Date.UTC(2027, 2, 28), Date.UTC(2027, 9, 31)],
    "America/Los_Angeles": [Date.UTC(2027, 2, 14), Date.UTC(2027, 10, 7)],
    "Australia/Lord_Howe": [Date.UTC(2027, 3, 3), Date.UTC(2027, 9, 2)],
  };
  for (const [zone, days] of Object.entries(changes)) {
    const near = days.flatMap((d) => Array.from({ length: 96 }, (_, i) => d + (i - 36) * H));
    const year = Array.from({ length: 240 }, (_, i) => Date.UTC(2027, 0, 1) + i * 37 * H);
    for (const t of [...near, ...year]) {
      const wall = wallClockAt(new Date(t), zone);
      const back = instantAt(wall, zone);
      // The second pass of a repeated hour comes back as the first; the clock still agrees.
      assert.ok(back && wallClockAt(back, zone) === wall && back.getTime() <= t && t - back.getTime() <= 3_600_000, `${zone} ${wall}`);
    }
  }
});

test("impossible days and other shapes are refused, not rolled forward", () => {
  for (const v of ["2027-02-30T10:00", "2027-13-01T10:00", "2027-01-01T24:00", "2027-01-01T10:60", "2027-01-01", "2027-01-01T10:00Z", "2027-01-01T10:00+01:00", "2027-01-01T10:00:00", " 2027-01-01T10:00", "", "tomorrow"]) {
    assert.equal(isWallClock(v), false, v);
    assert.equal(instantAt(v, "Europe/London"), null, v);
  }
  assert.equal(isWallClock("2028-02-29T10:00"), true);
});

test("a zone is a name this browser knows", () => {
  for (const z of ["Europe/London", "America/Argentina/Buenos_Aires", "UTC"]) assert.equal(isTimeZone(z), true, z);
  // The short names are real to a browser, and wrong: BST is Bangladesh, IST India, EST has no summer, Etc/GMT+1 is an hour behind.
  for (const z of ["BST", "EST", "IST", "CET", "GMT", "GB", "Etc/GMT+1", "etc/gmt-1"]) assert.equal(isTimeZone(z), false, z);
  for (const z of ["UTC", "America/Argentina/Buenos_Aires"]) assert.equal(isTimeZone(z), true, z);
  for (const z of ["", "+01:00", "BST maybe", "Europe/Leeds", "Europe/London;x", "x".repeat(65)]) assert.equal(isTimeZone(z), false, z);
  assert.equal(instantAt("2027-01-01T10:00", "Europe/Leeds"), null);
});
