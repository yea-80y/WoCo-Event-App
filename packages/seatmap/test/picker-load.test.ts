/**
 * The picker's load (svelte/SeatPicker.svelte): a load that throws - synchronously or not -
 * ends as "unavailable" with a retry, never as a map stuck on "Loading".
 *
 * MUTATION: drop the .catch and the source test goes red.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mapNotice } from "../src/picker-model.js";

const PICKER = readFileSync(new URL("../svelte/SeatPicker.svelte", import.meta.url), "utf-8");

test("a throwing load is caught, sync throws included", () => {
  assert.match(
    PICKER,
    /const r = await Promise\.resolve\(\)\s*\.then\(\(\) => loadMap\(\)\)\s*\.catch\(\(\): \{ ok: false; problem: SeatMapProblem \} => \(\{ ok: false, problem: "unavailable" \}\)\);\s*if \(destroyed\) return;\s*loading = false;/,
  );
});

test("unavailable is offered a retry", () => {
  assert.equal(mapNotice({ problem: "unavailable" })?.retry, true);
});
