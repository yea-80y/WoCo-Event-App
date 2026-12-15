/**
 * What a seat screen shows when a read fails (src/lib/shown-error.ts): the words written for
 * the person, never an RPC's or the runtime's.
 *
 * MUTATION: show any Error's message and "raw errors never reach the screen" goes red.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { ShownError, shownMessage } from "../src/lib/shown-error.js";
import { SeatStateConflictError, SeatStateUnreadableError } from "../src/lib/creator/seating/seat-state.js";
import { Ledger2ChangeError } from "../src/lib/ledger2/organiser-changes.js";
import { RpcError } from "@woco/shared/chain/multicall";

const FALLBACK = "Your seats couldn't be loaded just now.";

test("words written for the person are shown", () => {
  assert.equal(shownMessage(new ShownError("Sign in again to see your seats."), FALLBACK), "Sign in again to see your seats.");
  assert.equal(shownMessage(new SeatStateUnreadableError(), FALLBACK), new SeatStateUnreadableError().message);
  assert.equal(shownMessage(new SeatStateConflictError(), FALLBACK), new SeatStateConflictError().message);
  assert.equal(shownMessage(new Ledger2ChangeError("This event has been cancelled.", "event_cancelled"), FALLBACK), "This event has been cancelled.");
});

test("raw errors never reach the screen", () => {
  for (const e of [
    new RpcError("chain read refused: request limit reached"),
    new TypeError("Failed to fetch"),
    new Error("no block source for chain 1"),
    "a string",
    null,
    undefined,
    { message: "looks like one" },
  ]) {
    assert.equal(shownMessage(e, FALLBACK), FALLBACK, String(e));
  }
});

test("an empty message falls back", () => {
  assert.equal(shownMessage(new ShownError(""), FALLBACK), FALLBACK);
  assert.equal(shownMessage(new Ledger2ChangeError("", "key_moved"), FALLBACK), FALLBACK);
});
