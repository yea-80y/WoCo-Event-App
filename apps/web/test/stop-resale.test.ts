/** "Stop resale now" on the Door tab: what the organiser is told, and when the button is there. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { doorResale, STOP_WARNING } from "../src/lib/creator/dashboard/stop-resale.js";
import { clockTime } from "../src/lib/scanner/admission.js";

const H = 3_600_000, now = Date.parse("2027-03-01T12:00:00Z");
const event = (startsIn: number, resale?: unknown) => ({ startDate: new Date(now + startsIn).toISOString(), endDate: new Date(now + startsIn + 5 * H).toISOString(), ...(resale ? { resale } : {}) }) as Parameters<typeof doorResale>[1];
const ON = { stopsMinutesAfterStart: -60 };
const at = (ms: number) => clockTime(new Date(ms).toISOString(), now);

test("resale on: when it stops by itself, and the button to stop it sooner", () => {
  const { text, canStop } = doorResale(false, event(72 * H, ON), now);
  assert.equal(canStop, true);
  assert.ok(text.includes(`(${at(now + 71 * H)})`), text);
  assert.match(text, /every scanner needs signal/);
});

test("resale off: one scanner works alone from a day before the start, sooner if stopped", () => {
  const { text, canStop } = doorResale(false, event(72 * H), now);
  assert.equal(canStop, true);
  assert.ok(text.includes(`works with no signal from ${at(now + 48 * H)}.`), text);
  assert.match(text, /^Resale is off for this event\./);
});

test("nothing left to stop: no button", () => {
  for (const e of [event(0.5 * H, ON), event(23 * H)]) {
    const { text, canStop } = doorResale(false, e, now);
    assert.deepEqual([canStop, /^The final ticket list is ready\./.test(text)], [false, true], text);
  }
  assert.deepEqual([doorResale(true, event(72 * H, ON), now).canStop, /^Resale has stopped/.test(doorResale(true, event(72 * H, ON), now).text)], [false, true]);
  assert.deepEqual([doorResale(null, event(72 * H, ON), now).canStop, /can't check resale/.test(doorResale(null, event(72 * H, ON), now).text)], [false, true]);
});

test("a date that cannot be read: no time is made up, and it can still be stopped", () => {
  for (const resale of [ON, undefined]) {
    const { text, canStop } = doorResale(false, { startDate: "soon", resale } as Parameters<typeof doorResale>[1], now);
    assert.equal(canStop, true);
    assert.doesNotMatch(text, /Invalid|NaN|undefined|null/);
  }
});

test("one press never does it: the warning comes first, then the passkey, then the stop", () => {
  const src = (n: string) => readFileSync(new URL(`../src/lib/creator/dashboard/${n}.svelte`, import.meta.url), "utf8");
  const c = src("StopResale");
  assert.match(STOP_WARNING, /^This can't be undone\./);
  assert.match(c, /\{#if asking\}\s*<p class="warn" role="alert">\{STOP_WARNING\}<\/p>\s*\{#if now\.buying > 0\}<p role="status">\{buyingText\(now\.buying\)\}<\/p>\{\/if\}[\s\S]*onclick=\{\(\) => void stop\(\)\}[\s\S]*\{:else\}\s*<button onclick=\{\(\) => \(asking = true\)\}>Stop resale now<\/button>/);
  assert.equal(c.split("void stop()").length, 2);
  assert.match(c, /await auth\.ensureOrganiserUnlock\(\);\s*await stopResaleNow\(eventId\);/);
  assert.match(src("CheckinPanel"), /\{#if status\?\.resale\}\s*<StopResale /);
});
