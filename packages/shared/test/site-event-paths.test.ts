/**
 * MUTATION: match a code by its start, take the first of two events that share one, or read the
 * code from anywhere but the end of the address - each lets an address show another event.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { eventCode, eventCodeAt, eventWithCode } from "../src/site/event-paths.js";

const A = "1a2b3c4d-0000-4000-8000-000000000001";
const B = "1a2b3c4e-0000-4000-8000-000000000002";
const TWIN = "1a2b3c4d-ffff-4000-8000-000000000003";

test("an event's address is read by its code alone", () => {
  assert.equal(eventCode(A), "1a2b3c4d");
  for (const path of ["events/summer-party-1a2b3c4d", "events/renamed-since-1a2b3c4d", "events/1a2b3c4d", "events/deadbeef-1a2b3c4d"]) {
    assert.equal(eventCodeAt(path), "1a2b3c4d", path);
  }
  for (const path of ["events", "events/", "events/summer-party", "events/1a2b3c4", "events/x1a2b3c4d", "events/1a2b3c4d-x", "events/1A2B3C4D", `events/${A}`, "event/a-1a2b3c4d", "x/events/a-1a2b3c4d", "events/a/1a2b3c4d", "/events/a-1a2b3c4d", `events/${"a".repeat(500)}-1a2b3c4d`]) {
    assert.equal(eventCodeAt(path), null, path);
  }
  for (const id of ["1a2b3c4d", "1a2b3c4d-", A.toUpperCase(), `x${A}`, `${A}x`, `${A}\n`, "1a2b3c4d-/../../other", ""]) assert.equal(eventCode(id), null, id);
});

test("a code opens the one event that has it, and none when two do", () => {
  assert.equal(eventWithCode("1a2b3c4d", [B, A]), A);
  assert.equal(eventWithCode("1a2b3c4d", [A, A]), A, "the same event listed twice is one event");
  assert.equal(eventWithCode("1a2b3c4d", [A, TWIN]), null);
  assert.equal(eventWithCode("1a2b3c4d", [B]), null);
  assert.equal(eventWithCode("1a2b3c4d", []), null);
});
