/** The organiser's resale settings: what is offered, what is said, and that publishing and saving send what is on the screen. */
import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { FEATURES, readResaleSetting, resaleStopsAt, RESALE_NEW_EVENT } from "@woco/shared";
import { buyingText, resaleFact, resaleOffered, sameResale, stopChoices, stopLabel, stopText, switchOffText, waitingText } from "../src/lib/creator/events/resale-settings.js";
import { blankEventForm } from "../src/lib/creator/events/prepared-event.js";

const flag = (on: boolean) => { (FEATURES as Record<string, boolean>).resaleAllowed = on; };
const was = FEATURES.resaleAllowed;
afterEach(() => flag(was));

const NIGHT = { startDate: "2027-06-05T19:00", endDate: "2027-06-06T01:00" }; // six hours
const at = (min: number) => ({ stopsMinutesAfterStart: min });
const before = Date.parse("2027-05-01T12:00");

test("every choice offered stops exactly when it says, and none is later than resale can run", () => {
  for (const d of [NIGHT, { ...NIGHT, endDate: "2027-06-05T19:30" }, { ...NIGHT, endDate: "2027-06-05T20:00" }, { ...NIGHT, endDate: "2027-06-08T23:15" }]) {
    for (const { value } of stopChoices(-60, d, before)) {
      const stop = resaleStopsAt({ ...d, resale: at(value) }, null);
      if (value !== -60) assert.equal(stop, Date.parse(d.startDate) + value * 60_000, `${d.endDate} ${value}`);
      assert.ok(stop <= Date.parse(d.endDate) - 3_600_000);
      assert.ok(readResaleSetting(at(value)), `${value} is one the server takes`);
    }
  }
});

test("before, at the start and during the event, in words", () => {
  const labels = stopChoices(-60, NIGHT, before).map((c) => c.label);
  assert.deepEqual([labels[0], labels.at(-1)], ["7 days before it starts", "1 hour before it ends"]);
  for (const l of ["1 day before it starts", "1 hour before it starts", "When it starts", "30 minutes after it starts", "2 hours after it starts"]) assert.ok(labels.includes(l), l);
  assert.equal(labels.includes("6 hours after it starts"), false);
  assert.equal(stopLabel(-90, NIGHT), "1 hour 30 minutes before it starts");
  assert.equal(new Set(labels).size, labels.length);
  assert.ok(stopChoices(-60, { startDate: "", endDate: "" }, before).every((c) => c.value <= 0), "nothing during an event of no known length");
});

test("what the event already says is always among the choices, so opening the settings changes nothing", () => {
  for (const min of [-95, 45, 9999]) assert.equal(stopChoices(min, NIGHT, before).filter((c) => c.value === min).length, 1);
  const onTheDay = stopChoices(-3 * 1440, NIGHT, Date.parse("2027-06-05T16:30")).map((c) => c.value);
  assert.deepEqual(onTheDay.slice(0, 3), [-3 * 1440, -120, -60], "times already gone are not offered, but for the one that is set");
});

test("the time it stops, and that the door needs a signal until then", () => {
  const text = stopText(at(-60), NIGHT, before);
  assert.match(text, /^Resale stops .*(18:00|6:00).* Until then, scanners need a signal at the door\.$/);
  assert.match(text, /Jun/);
  assert.match(stopText(at(9999), NIGHT, before), /(00:00|12:00|24:00)/, "never later than an hour before the end");
  assert.equal(stopText(at(-60), { startDate: "", endDate: "" }, before), "");
  assert.match(stopText(at(-60), NIGHT, Date.parse("2027-06-05T18:00")), /^With this start time, resale is already over\.$/);
});

test("switching it off: the organiser is told who is in the middle of it", () => {
  const s = (listed: number | null, buying: number) => switchOffText({ stopped: false, listed, buying });
  assert.match(s(3, 2), /^3 tickets are up for resale\. Once you save, nobody new .* 2 resale tickets are held for buyers right now\. Anyone with one held can still buy it\.$/);
  assert.match(s(1, 1), /^1 ticket is up .* 1 resale ticket is held for buyers right now\./);
  for (const quiet of [s(0, 0), s(null, 0)]) assert.match(quiet, /^Once you save, nobody new can put one up or buy one\. A ticket that hasn't sold still works for the person who has it\.$/);
  assert.equal(buyingText(0), "");
});

test("offered where a ticket could be resold: never for seats only, never while it is off for WoCo", () => {
  const standing = { name: "Standing" }, seats = { name: "Stalls", seating: {} };
  flag(true);
  assert.deepEqual([[standing], [standing, seats], [seats], [{ name: "Members", gate: {} }], []].map(resaleOffered), [true, true, false, false, false]);
  flag(false);
  assert.equal(resaleOffered([standing]), false);
});

test("the same setting is not a change", () => {
  for (const [a, b, same] of [[null, undefined, true], [at(-60), at(-60), true], [at(-60), null, false], [at(-60), at(0), false], [at(-60), { ...at(-60), beforeSoldOut: true }, false]] as const) assert.equal(sameResale(a, b), same);
});

test("a new event starts with the one default, a draft keeps what was chosen, and the confirm list says it", () => {
  assert.deepEqual(blankEventForm().resale, RESALE_NEW_EVENT);
  assert.equal(resaleFact(null, NIGHT), "People can't resell their tickets");
  assert.equal(resaleFact(at(-60), NIGHT), "People can resell their ticket once that type has sold out or its sales have closed. Stops 1 hour before it starts.");
  assert.equal(resaleFact({ ...at(0), beforeSoldOut: true }, NIGHT), "People can resell their ticket as soon as they have one. Stops when it starts.");
  const builder = src("SiteBuilder");
  assert.match(builder, /form\.resale === undefined \? RESALE_NEW_EVENT : form\.resale/, "off stays off when an unfinished event is opened again");
  assert.match(builder, /seated: seatedDraft, standingToo, resale,\n/);
});

const src = (n: string) => readFileSync(new URL(`../src/lib/creator/${n}.svelte`, import.meta.url), "utf8");

test("an organiser sees which of their own tickets resale is waiting for", () => {
  assert.deepEqual([waitingText(null), waitingText([])], ["", ""], "not known, or nothing");
  const named = (...names: string[]) => /^Waiting for your own tickets to sell: (.*?)\. People can put theirs up now, but nobody can buy one until/.exec(waitingText(names))?.[1];
  assert.deepEqual([named("GA"), named("GA", "VIP"), named("A", "B", "C"), named("A", "B", "C", "D", "E")], ["GA", "GA and VIP", "A, B and C", "A, B, C and 2 more"]);
  const panel = src("events/EditEventPanel");
  assert.match(panel, /\{#if switchingOff\}[^\n]*\n\s*\{:else if resale && !resale\.beforeSoldOut && waitingText\(resaleState\.waitsFor\)\}/, "not once they choose to start before, or switch it off");
});

test("publish and save send what is on the screen", () => {
  assert.match(src("events/ResaleSettings"), /\{resale\?\.beforeSoldOut \? "Someone" : "Once a ticket type has sold out or its sales have closed, someone"\}/, "the words follow the switch below them");
  assert.match(src("events/PublishButton"), /\.\.\.\(resale && resaleOffered\(series\) \? \{ resale \} : \{\}\)/);
  assert.match(src("events/PublishButton"), /geo, tags, resale, series, orderFields/, "a change while publishing is noticed");
  for (const f of ["events/EventForm", "SiteBuilder"]) {
    assert.match(src(f), /bind:resale\n/, f);
    assert.match(src(f), /\n\s+\{resale\}\n/, f);
  }
  const edit = src("events/EditEventPanel");
  assert.match(edit, /if \(resaleState\?\.stopped === false && !sameResale\(resale, event\.resale\)\) updates\.resale = resale;/);
  assert.match(edit, /\{#if resaleState\?\.stopped === false\}[\s\S]*<ResaleSettings bind:resale/, "never offered once closed for good, or while nobody can say");
  assert.match(edit, /else if \(offAnyway && resaleState !== undefined && typeof resaleState\?\.stopped !== "boolean"\) updates\.resale = null;/, "off, and only off, while nobody can say");
  assert.match(edit, /\{#if !resaleState\?\.stopped && readResaleSetting\(event\.resale\)\}\s*<label[^>]*>\s*<input type="checkbox" bind:checked=\{offAnyway\}/);
  assert.match(edit, /resaleState \?\?= null/, "a later read that fails does not drop a choice being made");
});
