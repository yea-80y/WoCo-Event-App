/**
 * Editing the events a site lists from elsewhere: a slip while typing loses nothing, and what was
 * done to one event is never done to another.
 * MUTATION: take an empty day, find a picture's event by address alone, keep an address as typed,
 * leave the old moment on a second date - each fails here.
 */
import assert from "node:assert/strict";
import test from "node:test";
import type { OutsideEvent } from "@woco/shared";
import { addressTyped, alsoOnWoco, anotherDate, changeOutside, dayTyped, putFoundPicture, putPicture, timeTyped } from "../src/lib/creator/builder/outside-list.js";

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
  assert.deepEqual(refs(putFoundPicture(quiz, quiz[1]!, "new")!), [undefined, "new"], "the two share a name and an address");
  assert.equal(putFoundPicture(TWO, TWO[1]!, "new"), null, "one was added by hand meanwhile");
  assert.equal(putFoundPicture([list[0]!], TWO[1]!, "new"), null, "it was removed, or renamed, meanwhile");
});

test("one that is on the website from WoCo too is told by its day here and its name", () => {
  const listed = { title: "The Long Set", starts: "2027-01-08T19:30" };
  const own = (title: string, at = new Date(2027, 0, 8, 20, 0)) => [{ title: "Quiz", startDate: new Date(2027, 0, 8, 12, 0).toISOString() }, { title, startDate: at.toISOString() }];
  for (const title of ["The Long Set", "THE LONG SET!", "The Long Set + support", "Long Set"]) assert.equal(alsoOnWoco(listed, own(title)), true, title);
  assert.equal(alsoOnWoco(listed, own("Another band")), false);
  assert.equal(alsoOnWoco(listed, own("The Long Set", new Date(2027, 0, 9, 20, 0))), false, "another night");
  assert.equal(alsoOnWoco({ ...listed, starts: "2027-01-08" }, own("The Long Set", new Date(2027, 0, 8, 0, 30))), true, "half past midnight here is still that day");
  assert.equal(alsoOnWoco({ ...listed, title: "Jam" }, own("Pyjama Party")), false, "a name inside a word is no name");
  assert.equal(alsoOnWoco({ ...listed, title: "Mum\u2019s Caf\u00e9" }, own("Mums Cafe live")), true);
  assert.equal(alsoOnWoco({ ...listed, title: "No\u00ebl Night" }, own("Noel Night 2027")), true, "an accent inside a word does not part it");
  assert.equal(alsoOnWoco(listed, own("!!!")), false);
  assert.equal(alsoOnWoco({ ...listed, title: "???" }, own("The Long Set")), false, "a name with no letters is in every name");
  assert.equal(alsoOnWoco(listed, [{ title: "The Long Set", startDate: "soon" }]), false);
});

test("an address given twice is a second date for the same event, with its date to choose", () => {
  assert.deepEqual(anotherDate(TWO, HREF), { ...TWO[0], starts: "", at: undefined });
  assert.equal(anotherDate(TWO, "https://pub.example/other"), null);
});

test("an address is kept as the browser reads it, and what is none is left to be put right", () => {
  assert.deepEqual(addressTyped(" HTTPS://WWW.Pub.example/a b "), { href: "https://www.pub.example/a%20b" });
  assert.deepEqual(addressTyped(" pub.example "), { href: "pub.example" });
});
