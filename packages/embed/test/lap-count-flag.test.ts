/**
 * <woco-lap-count> is off with the coaster credits rail (FEATURES.coasterCreditsAllowed,
 * owner 2026-12-03): it never polls (the server answers "off" anyway), the card says
 * the counter is paused rather than waiting forever, and the overlay shows nothing,
 * as it always does before a first count.
 *
 * MUTATION: drop the flag from start() or from the card's empty line and a case goes red.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { FEATURES } from "@woco/shared/features";

const src = readFileSync(new URL("../src/count/woco-lap-count.ts", import.meta.url), "utf8");

test("the flag is off", () => {
  assert.equal(FEATURES.coasterCreditsAllowed, false);
});

test("no poll starts while the flag is off", () => {
  assert.match(src, /private start\(\) \{\s*this\.clearTimer\(\);[^}]*if \(this\.stopped \|\| !FEATURES\.coasterCreditsAllowed\) return;/);
  // The only other way into poll() is the re-poll timer, which only a poll schedules.
  assert.equal(src.match(/this\.poll\(/g)?.length, 2);
  assert.match(src, /this\.timer = setTimeout\(\(\) => void this\.poll\(gen\)/);
  const scheduleCalls = src.match(/this\.schedule\(/g)?.length ?? 0;
  const pollAt = src.indexOf("private async poll(");
  const pollBody = src.slice(pollAt, src.indexOf("\n  private ", pollAt + 1));
  assert.ok(pollBody.length > 0 && (pollBody.match(/this\.schedule\(/g)?.length ?? 0) === scheduleCalls, "only poll() schedules");
});

test("the card says the counter is paused, not that it is waiting", () => {
  assert.match(src, /FEATURES\.coasterCreditsAllowed \? COPY\.waiting : COPY\.paused/);
});
