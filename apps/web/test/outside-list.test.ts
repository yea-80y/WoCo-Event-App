/**
 * Editing the events a site lists from elsewhere: a slip while typing loses nothing, and what was
 * done to one event is never done to another.
 * MUTATION: take an empty day, find a picture's event by address alone, keep an address as typed,
 * leave the old moment on a second date - each fails here.
 */
import assert from "node:assert/strict";
import test from "node:test";
import type { OutsideEvent } from "@woco/shared";
import { addressTyped, anotherDate, changeOutside, dayTyped, putFoundPicture, putPicture, timeTyped } from "../src/lib/creator/builder/outside-list.js";

const HREF = "https://pub.example/quiz";
const week = (n: number, starts: string): OutsideEvent => ({ title: `Quiz week ${n}`, starts, at: "2027-01-05T20:00:00.000Z", place: "The Bar", href: HREF, imageRef: "ab" });
const TWO = [week(1, "2027-01-05T20:00"), week(2, "2027-01-12")];

test("typing a day that does not exist on the way to one that does keeps the date and its time", () => {
  assert.equal(dayTyped(TWO[0]!, ""), null);
  assert.deepEqual(dayTyped(TWO[0]!, "2027-03-31"), { starts: "2027-03-31T20:00" });
  assert.deepEqual(dayTyped(TWO[1]!, "2027-03-31"), { starts: "2027-03-31" });
  assert.deepEqual(dayTyped({ ...TWO[0]!, starts: "" }, "2027-03-31"), { starts: "2027-03-31" });
  assert.deepEqual(timeTyped(TWO[1]!, "19:30"), { starts: "2027-01-12T19:30" });
  assert.deepEqual(timeTyped(TWO[0]!, ""), { starts: "2027-01-05" });
});

test("a new start brings the moment it begins with it, and nothing else does", () => {
  const moved = changeOutside(TWO, 0, { starts: "2027-02-02T21:00" });
  assert.equal(moved[0]!.at, new Date(2027, 1, 2, 21, 0).toISOString());
  assert.equal(moved[1], TWO[1]);
  assert.equal(changeOutside(TWO, 0, { title: "New" })[0]!.at, TWO[0]!.at);
  assert.equal(changeOutside(TWO, 0, { starts: "soon" })[0]!.at, undefined);
});

test("a picture goes to the event it was picked for, though another has the same address", () => {
  const refs = (list: OutsideEvent[]) => list.map((e) => e.imageRef);
  assert.deepEqual(refs(putPicture(TWO, 1, HREF, "new")), ["ab", "new"]);
  const other = { ...week(9, "2027-01-01"), href: "https://other.example/" };
  assert.deepEqual(refs(putPicture([other, TWO[0]!], 0, HREF, "new")), ["ab", "new"], "it moved while the picture was made ready");
  assert.deepEqual(refs(putPicture([other], 0, HREF, "new")), ["ab"], "it was removed meanwhile");
});

test("of many brought over together, a picture goes to its own night, and only where there is none yet", () => {
  const bare = (e: OutsideEvent): OutsideEvent => ({ ...e, imageRef: undefined });
  const refs = (list: OutsideEvent[]) => list.map((e) => e.imageRef);
  const list = [bare(TWO[0]!), bare(TWO[1]!)], quiz = list.map((e) => ({ ...e, title: "Quiz" }));
  assert.deepEqual(refs(putFoundPicture(quiz, quiz[1]!, "new")), [undefined, "new"], "the two share a name and an address");
  assert.deepEqual(refs(putFoundPicture(TWO, TWO[1]!, "new")), ["ab", "ab"], "one was added by hand meanwhile");
  assert.deepEqual(putFoundPicture([list[0]!], TWO[1]!, "new"), [list[0]], "it was removed, or renamed, meanwhile");
});

test("an address given twice is a second date for the same event, with its date to choose", () => {
  assert.deepEqual(anotherDate(TWO, HREF), { ...TWO[0], starts: "", at: undefined });
  assert.equal(anotherDate(TWO, "https://pub.example/other"), null);
});

test("an address is kept as the browser reads it, and what is none is left to be put right", () => {
  assert.deepEqual(addressTyped(" HTTPS://WWW.Pub.example/a b "), { href: "https://www.pub.example/a%20b" });
  assert.deepEqual(addressTyped(" pub.example "), { href: "pub.example" });
});
