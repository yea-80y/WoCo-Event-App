/**
 * Dates and times as venues write them. A wrong one sends people on the wrong day, so what could
 * be two things is left out rather than guessed.
 * MUTATION: take the page's word for it that it is American, a number that ends a name for a day, a
 * number that begins one for a year, read "Sep" only as the browser shortens it, count a one-day run from the month before,
 * take a price for a time, keep the wrong half of the day in "8.30 - 3am" - each fails here.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { datesIn, EDGE, timesIn } from "../src/lib/creator/reader/page-dates.js";

const DAY = "2026-12-31";
const days = (text: string, lang?: string): string => datesIn(text, { day: DAY, lang }).map((d) => (d.unsure ? "?" : d.day) + (d.runs ? " on" : "")).join(", ");
const times = (text: string): string => timesIn(text).map((t) => t.time).join(", ");

test("a date reads the same however it is written, and whatever the page's own English is", () => {
  const same = ["Sat 11 Sep 27", "Saturday 11th September 2027", "September 11, 2027 | 19:00", "Sept 11th", "Sat 11/09/2027", "Sat 11.09.27", "2027-09-11", "Sat, 11 Sep"];
  for (const lang of [undefined, "en", "en-GB"]) for (const text of same) assert.equal(days(text, lang), "2027-09-11", `${text} (${lang})`);
  assert.equal(days("29/01/2027", "en-US"), "2027-01-29", "no month 29");
  assert.equal(days("01/29/2027"), "2027-01-29", "nor here");
});

test("which number is the month, the page's own dates say, not what it calls its English", () => {
  for (const lang of [undefined, "en", "en-US"]) {
    assert.equal(days("05/02/2027, 26/02/2027", lang), "2027-02-05, 2027-02-26", lang);
    assert.equal(days("05/02/2027, 05/28/2027", lang), "2027-05-02, 2027-05-28", lang);
    assert.equal(days("05/02/2027", lang), "?", "nothing to go by");
    assert.equal(days("05/05/2027", lang), "2027-05-05", "the same either way");
    assert.equal(days("Fri 05/02/2027", lang), "2027-02-05", "the second of May is a Sunday");
  }
  assert.equal(days("05/02/2027", "en-GB"), "2027-02-05");
  assert.equal(days("05.02.2027", "de"), "2027-02-05");
  assert.equal(days("05/02/2027, 26/02/2027, 05/28/2027"), "?, 2027-02-26, 2027-05-28", "it writes both ways");
});

test("other languages, by the page's own", () => {
  assert.equal(days("Samedi 30 janvier 2027 à 20h", "fr"), "2027-01-30");
  assert.equal(days("Sa., 30. Januar 2027", "de"), "2027-01-30");
  assert.equal(days("30 de enero de 2027", "es"), "2027-01-30");
  assert.equal(days("30 janvier 2027", "not a language"), "", "and what no language says is not a date");
  for (const [text, lang] of [["mar. 12 janv. 2027", "fr"], ["mar, 12 ene 2027", "es"], ["mar 12 gen 2027", "it"]]) assert.equal(days(text!, lang), "2027-01-12", `a Tuesday, not March (${lang})`);
});

test("a year left out is the one its weekday falls in, else the next there is", () => {
  assert.equal(days("Fri 1 Jan"), "2027-01-01");
  assert.equal(days("20 Dec"), "2026-12-20", "just gone, not a year away");
  assert.equal(days("4 June"), "2027-06-04");
  assert.equal(days("Fri 5 Nov"), "2027-11-05", "eight weeks ago it was a Thursday");
  for (const day of [DAY, "2027-02-01"]) assert.equal(datesIn("Sat 4 Mar", { day })[0]!.day, "2023-03-04", "an old list, not next year's or the one after");
  assert.deepEqual(["9 Jan", "9 Jan 2027"].map((t) => datesIn(t, { day: DAY })[0]!.yearless), [true, undefined], "and it is said which were worked out");
});

test("two digits after a date are its year only where they can be nothing else", () => {
  for (const text of ["10 Jan 28 Jan", "10 Jan - 28 Jan", "10 Jan & 28 Jan", "10 Jan, 28 Jan", "10 Jan / 28 Jan"]) assert.equal(days(text), "2027-01-10, 2027-01-28", text);
  for (const text of ["Jan 22 - 28", "January 22-28, 2027"]) assert.equal(days(text), "2027-01-22", text);
  assert.equal(days("Jan 22 - 28, 2028"), "2028-01-22");
  for (const text of ["Sat 9 Jan\n28 Years Later", "9 Jan\n28 Years Later"]) assert.equal(days(text), "2027-01-09");
  assert.equal(days(`Sat 9 Jan${EDGE} ${EDGE}28 Years Later`), "2027-01-09");
  assert.equal(days("9 Jan 28 Years Later"), "?", "or the 9th of January 2028, at Years Later");
  assert.deepEqual(["30 Jan 27", "30 Jan 27 The Barn", "Fri 5th Mar 27 at 7pm", "30 Jan '28 The Barn", "30 Jan 28"].map((t) => days(t)), ["2027-01-30", "2027-01-30", "2027-03-05", "2028-01-30", "2028-01-30"]);
  assert.equal(days("Thursdays, 7 Jan - 25 Mar 2027"), "2027-01-07, 2027-03-25");
  assert.equal(days("5 Mar - 7 Mar 2028"), "2028-03-05, 2028-03-07", "the year is said once");
  assert.equal(days("30 Dec - 2 Jan 2028"), "2027-12-30, 2028-01-02");
});

test("a number that ends a name is not a day", () => {
  assert.equal(days("Maroon 5\nJanuary 9"), "2027-01-09");
  assert.equal(days("S Club 7\nMarch 5, 2027"), "2027-03-05");
  assert.equal(days("S Club 7 March 5, 2027"), "2027-03-05");
  assert.equal(days(`S Club 7${EDGE} - 9 Jan 2027`), "2027-01-09", "the name is an element of its own");
  assert.equal(days("S Club 7, 9 Jan 2027"), "2027-01-09");
  assert.equal(days("From £8 - 20 Jan 2027"), "2027-01-20");
  assert.equal(days("18+ March 5, 2027"), "2027-03-05");
  for (const text of ["S Club 7\nMarch 2027", "Doors 19:30 January Blues Club"]) assert.equal(days(text), "", text);
  for (const text of ["S Club 7 - 9 Jan 2027", "Night 2 - 12 Feb 2027", "U-18 - 20 Jan 2027", "Maroon 5 January 9"]) assert.equal(days(text), "?", text);
  assert.equal(days("Quiz Night 5 January 2027"), "2027-01-05", "with nothing else to be the day");
});

test("a name's last word is not the date's first", () => {
  assert.equal(days("Imelda May\n12 June 2027"), "2027-06-12");
  assert.equal(days("Imelda May 12 June 2027"), "2027-06-12");
  assert.equal(days("Ant & Dec\n20 February 2027"), "2027-02-20");
  assert.equal(days("Imelda May\n9 - 12 June 2027"), "2027-06-09 on, 2027-06-12");
  assert.equal(days("Imelda May\n12/06/2027", "en-GB"), "2027-06-12");
  assert.equal(days("Imelda May\n12 tickets left"), "");
  assert.equal(days("Jan 5\nFeb 6"), "2027-01-05, 2027-02-06");
  const text = "Empire of the Sun\n9 Jan";
  assert.deepEqual(datesIn(text, { day: DAY }).map((d) => [d.day, text.slice(d.from, d.to)]), [["2027-01-09", "9 Jan"]]);
  for (const tile of ["Sat\n9\nJan", "Jan\n9", `Sat${EDGE}9${EDGE}Jan`]) assert.equal(days(tile), "2027-01-09", "each in its own element");
});

test("a day whose ending is an element of its own is still the day of the month beside it", () => {
  for (const words of [`15${EDGE}th${EDGE} May Doors 7pm`, `Sat 15${EDGE}th${EDGE} May Doors 7pm`]) assert.equal(days(words), "2027-05-15", words);
});

test("a number in an element of its own is no day of a name that begins as a month does", () => {
  for (const name of ["Jan Akkerman", "Marc Almond", "May Day Special", "June’s Night", "Jan-Erik Olsson", "April Wine"]) for (const number of ["18+\n", `18+${EDGE} \n`, "6\n", "6th\n", "Sat 6\n", `6${EDGE}`]) {
    assert.equal(days(`${number}${name}`), "?", number + name);
    assert.equal(days(`${number}${name}\nSat 6 Feb 2027`), "?, 2027-02-06", number + name);
  }
  assert.deepEqual(datesIn("6\nMarc Almond", { day: DAY }).map((d) => [d.unsure, d.weak]), [[true, true]], "any other date is believed before it");
  for (const month of ["Feb", "Feb 2027", "February, The Barn", "Feb Sat", "Feb at 7pm", "Feb 7pm"]) for (const between of ["\n", EDGE]) assert.equal(days(`6${between}${month}`), "2027-02-06", month);
  assert.equal(days("6\nenero de 2027", "es"), "2027-01-06");
  assert.equal(days("15\nJan\nMarc Almond"), "2027-01-15", "a tile that holds its own month");
  assert.equal(days("6 February The Barn"), "2027-02-06", "all one element");
});

test("a day between two months is the one's that nothing else can claim", () => {
  for (const text of ["Jan 9 Marc Almond", "May 12 June Tabor", "Live Jan 9 Marc Almond", "Imelda May 12 June The Barn", `Jan${EDGE}9 Marc Almond`, `Imelda May${EDGE}12${EDGE}June Social`]) assert.equal(days(text), "?", text);
  for (const text of ["Jan 5 Feb 6", "Jan 9 - 11 Marc Almond", "Jan 9 Feb 13 Mar 6", "S Club 7 March 5 June Tabor"]) assert.ok(days(text).startsWith("?"), text);
  for (const text of ["Sat Jan 16 May Day Special", "Sat, Jan 16 Marc Almond"]) assert.equal(days(text), "2027-01-16", "nobody writes a weekday, a month and then another day and month");
  assert.equal(days("Jan 9 2027 Marc Almond"), "2027-01-09");
  for (const text of ["May 12 June 2027", "Imelda May 12 June", `April${EDGE}12 June`, "April\n12\nJune"]) assert.equal(days(text), "2027-06-12", text);
  assert.equal(days("Jan 9 to Mar 6"), "2027-01-09, 2027-03-06");
  for (const text of ["Jan 9\nMarc Almond", "Jan\n9\nMarc Almond", "Jan 9, Marc Almond", `Jan 9${EDGE}Marc Almond`]) assert.equal(days(text), "2027-01-09", text);
  for (const text of ["January\n9 January The Barn", "January\n9\nJan", "Jan 9 Jan Akkerman"]) assert.equal(days(text), "2027-01-09", text);
  assert.equal(datesIn("January\n9 January", { day: DAY })[0]!.from, 8, "a heading over the list is no part of its first date");
  assert.equal(days("January 9 January 16 January 23"), "2027-01-09, 2027-01-16, 2027-01-23");
  assert.equal(days("December\n9 January The Barn"), "2027-01-09", "a month to turn to, and the first of the list");
  for (const [text, lang] of [["mar, 12 de enero de 2027", "es"], ["mar. 12 de enero", "es"], ["mar., 12 de xan. 2027", "gl"]]) assert.equal(days(text!, lang), "2027-01-12", `a Tuesday, not March (${lang})`);
  assert.equal(days("mar 2 mar 2027", "es"), "2027-03-02");
});

test("a run begins on its first day", () => {
  assert.equal(days("Thu 4 - Sat 13 Feb 27"), "2027-02-04 on, 2027-02-13");
  assert.equal(days("Sun 07 - Sun 07 Feb 27"), "2027-02-07 on, 2027-02-07");
  assert.equal(days("28 – 3 Mar 2027"), "2027-02-28 on, 2027-03-03");
  assert.equal(days("30 - 2 Jan 2027"), "2026-12-30 on, 2027-01-02");
  assert.equal(days("31 - 2 Mar 2027"), "2027-03-02", "February has none");
  assert.equal(days("Tue 28 Sep 27 - Sat 02 Oct 27"), "2027-09-28, 2027-10-02");
  assert.equal(days("Quiz Night 4th - 6th Feb 2027"), "2027-02-04 on, 2027-02-06");
  assert.equal(days("4 & 5 Feb 2027"), "2027-02-04 on, 2027-02-05");
  assert.equal(days("Thu 4, Fri 5 and Sat 6 Feb"), "2027-02-04 on, 2027-02-06");
  assert.equal(days("The Nutcracker, 4 to 13 Feb 2027"), "2027-02-04 on, 2027-02-13");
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
  for (const text of ["Doors 7:30", "7:30 / 8:30", "10:30"]) assert.equal(times(text), "", `${text}, morning or evening`);
  assert.equal(times("07:30, 12:30"), "07:30, 12:30");
  assert.equal(times("10:30, 19:00"), "10:30, 19:00", "a page that counts to 24");
  assert.equal(times("7:30 - 11pm"), "19:30, 23:00");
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
