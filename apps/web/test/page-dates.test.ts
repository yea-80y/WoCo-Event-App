/**
 * Dates and times as venues write them. A wrong one sends people on the wrong day, so what could
 * be two things is left out rather than guessed.
 * MUTATION: read "Sep" only as the browser shortens it, count a one-day run from the month before,
 * take a price for a time, keep the wrong half of the day in "8.30 - 3am" - each fails here.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { datesIn, timesIn } from "../src/lib/creator/reader/page-dates.js";

const DAY = "2026-12-31";
const days = (text: string, lang?: string): string => datesIn(text, { day: DAY, lang }).map((d) => d.day + (d.runs ? " on" : "")).join(", ");
const times = (text: string): string => timesIn(text).map((t) => t.time).join(", ");

test("a date reads the same however it is written, and whatever the page's own English is", () => {
  const same = ["Sat 11 Sep 27", "Saturday 11th September 2027", "September 11, 2027 | 19:00", "Sept 11th", "11/09/2027", "11.09.27", "2027-09-11", "Sat, 11 Sep"];
  for (const lang of [undefined, "en", "en-GB"]) for (const text of same) assert.equal(days(text, lang), "2027-09-11", `${text} (${lang})`);
  assert.equal(days("09/11/2027", "en-US"), "2027-09-11");
  assert.equal(days("29/01/2027", "en-US"), "2027-01-29", "no month 29");
  assert.equal(days("01/29/2027"), "2027-01-29", "nor here");
});

test("other languages, by the page's own", () => {
  assert.equal(days("Samedi 30 janvier 2027 à 20h", "fr"), "2027-01-30");
  assert.equal(days("Sa., 30. Januar 2027", "de"), "2027-01-30");
  assert.equal(days("30 de enero de 2027", "es"), "2027-01-30");
  assert.equal(days("30 janvier 2027", "not a language"), "", "and what no language says is not a date");
});

test("a year left out is the one its weekday falls in, else the next there is", () => {
  assert.equal(days("Fri 1 Jan"), "2027-01-01");
  assert.equal(days("20 Dec"), "2026-12-20", "just gone, not a year away");
  assert.equal(days("4 June"), "2027-06-04");
  assert.equal(days("Sat 4 Mar"), "2028-03-04");
});

test("a run begins on its first day", () => {
  assert.equal(days("Thu 4 - Sat 13 Feb 27"), "2027-02-04 on, 2027-02-13");
  assert.equal(days("Sun 07 - Sun 07 Feb 27"), "2027-02-07 on, 2027-02-07");
  assert.equal(days("28 – 3 Mar 2027"), "2027-02-28 on, 2027-03-03");
  assert.equal(days("30 - 2 Jan 2027"), "2026-12-30 on, 2027-01-02");
  assert.equal(days("31 - 2 Mar 2027"), "2027-03-02", "February has none");
  assert.equal(days("Tue 28 Sep 27 - Sat 02 Oct 27"), "2027-09-28, 2027-10-02");
});

test("what is not a date is not read as one", () => {
  for (const text of ["31 Feb 2027", "Jan 2027", "May 7pm", "call 0115 9348 484", "£12.50", "Room 12", "version 1.2.3000"]) assert.equal(days(text), "", text);
  assert.equal(days("6 Jan 19:00"), "2027-01-06", "19 is the hour");
});

test("times, and a price that is none", () => {
  assert.equal(times("19:30"), "19:30");
  assert.equal(times("7.30pm, 7pm, 7:00 PM, 3.30 p.m."), "19:30, 19:00, 19:00, 15:30");
  assert.equal(times("12am 12pm"), "00:00, 12:00");
  assert.equal(times("20h et 20h30, durée 2h"), "20:00, 20:30");
  assert.equal(times("20 Uhr, Einlass 19.30 Uhr"), "20:00, 19:30");
  assert.equal(times("8.30–3am"), "20:30, 03:00");
  assert.equal(times("7-11pm, 10 - 2pm, 12-3pm"), "19:00, 23:00, 10:00, 14:00, 12:00, 15:00");
  for (const text of ["£19.50", "19.50", "25:00", "1,230 am", "£5"]) assert.equal(times(text), "", text);
});

test("the work grows with the page and no faster", () => {
  const cost = (n: number): number => {
    const text = ["Jan ", "1/1/", "4 - 13 Feb ", "7.", "7 - ", "7 "].map((s) => s.repeat(n)).join("\n"), at = performance.now();
    datesIn(text, { day: DAY });
    timesIn(text);
    return performance.now() - at;
  };
  cost(5_000);
  assert.ok(cost(80_000) < 60 * Math.max(cost(10_000), 2), "eight times the page is nothing like sixty-four times the work");
});
