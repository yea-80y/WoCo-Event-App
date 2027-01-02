/** What an organiser is shown before an email goes to everyone on their list (`audience/email-checks.ts`). */
import test from "node:test";
import assert from "node:assert/strict";
import type { EventDirectoryEntry } from "@woco/shared";
import { addressesIn, beforeSending, leftOvers, ownEventNamed } from "../src/lib/creator/audience/email-checks.js";

const NOW = Date.parse("2027-01-10T12:00:00Z");
const ev = (eventId: string, title: string, startDate: string, more: Partial<EventDirectoryEntry> = {}) =>
  ({ eventId, title, startDate, location: "", imageHash: "", creatorAddress: "0x1", seriesCount: 1, totalTickets: 1, createdAt: "", ...more }) as EventDirectoryEntry;
const facts = { from: "Mill", subject: "On sale", body: "Tickets are out.", event: null, wanted: "", sentLately: [] };

test("blanks somebody was meant to fill in, and an AI's own marks, are found", () => {
  assert.deepEqual(leftOvers("Hi [First Name], {{venue}} and {venue} and <date>. **Big** news, [First Name]!"), ["[First Name]", "{{venue}}", "{venue}", "<date>", "**Big**"]);
  assert.deepEqual(leftOvers("Doors 7pm - 2 < 3, 5 * 4 * 3 :) :] [\n]"), []);
});

test("every web and email address is found, with or without https://, in any script", () => {
  assert.deepEqual(
    addressesIn("See https://a.example/x?y=1, www.b.example. or c.co.uk/menu! Write to hi@d.example; (e.example) again c.co.uk/menu"),
    ["https://a.example/x?y=1", "www.b.example", "c.co.uk/menu", "hi@d.example", "e.example"],
  );
  assert.deepEqual(addressesIn("open w\u043eco.eth.limo or \u043f\u0440\u0438.\u0440\u0444 or javascript://x or tel://123"), ["w\u043eco.eth.limo", "\u043f\u0440\u0438.\u0440\u0444", "javascript://x", "tel://123"]);
  // Stuck to other words, in a punctuation of its own, or with an ending in another script.
  assert.deepEqual(
    addressesIn("Here:evil.example/a, hi,b.example;c.example... now..d.example\u2026 e\u3002example \u2192f.example- k.example%20x l.example.5 m.example@x xn--a.xn--p1ai go(g.example)x.y+z@h.example"),
    ["evil.example/a", "b.example", "c.example", "d.example", "e.example", "f.example", "k.example%20x", "l.example.5", "m.example@x", "xn--a.xn--p1ai", "g.example", "x.y+z@h.example"],
  );
  assert.deepEqual(addressesIn(`${"a.".repeat(40)}example so,https://b.example/x`), [`${"a.".repeat(40)}example`, "https://b.example/x"]);
  for (const joined of ["evil.example/https://good.example", "evil.example/?u=https://good.example", "evil.example,https://good.example", "see:evil.example:https://good.example"]) {
    const shown = addressesIn(joined);
    assert.ok(shown[0]!.startsWith("evil.example") && shown.includes("https://good.example"), `${joined} -> ${shown.join(" | ")}`);
  }
  assert.deepEqual(addressesIn("https://good.example,evil.example"), ["https://good.example,evil.example"], "one after another: shown as it stands");
  assert.deepEqual(addressesIn("://x"), ["://x"]);
  for (const host of ["pay\u200cpal.example", "paypal\u200d.example"]) assert.deepEqual(addressesIn(`Go to ${host}`), [host], "a joiner nobody can see does not hide it");
  // No letter of a host is ever left off the front, whatever its script.
  for (const host of ["\u00e9woco.example://", "evil\u0440.com://x", "\u{10428}woco.example://x", "b\u00fccher.example@x.example://y"]) assert.deepEqual(addressesIn(`Go: ${host}`), [host]);
  assert.deepEqual(addressesIn("Doors 7.30pm, £12.50 each, e.g. early, 2.5m, v1.2, 7 p.m. sharp. Bring ID... See you at No.5"), []);
});

test("neither check can be slowed down by what is typed", () => {
  const start = performance.now();
  for (const s of ["[".repeat(20_000), "a.".repeat(20_000), "....".repeat(10_000), "**".repeat(20_000), `a@${"b.".repeat(20_000)}`, "{{".repeat(20_000)]) {
    leftOvers(s);
    addressesIn(s);
  }
  assert.ok(performance.now() - start < 1_000, `${performance.now() - start}`);
});

test("the event is theirs, still to come, and the only one of that name", () => {
  const night = ev("1", "Warehouse  Night", "2027-02-01T20:00:00Z");
  assert.equal(ownEventNamed([night, ev("2", "Other", "2027-02-01T20:00:00Z")], "warehouse night", NOW), night);
  assert.equal(ownEventNamed([night, ev("2", "Warehouse Night", "2027-03-01T20:00:00Z")], "Warehouse Night", NOW), null, "two: theirs to pick");
  assert.equal(ownEventNamed([ev("1", "Warehouse Night", "2026-12-01T20:00:00Z")], "Warehouse Night", NOW), null, "over");
  assert.equal(ownEventNamed([ev("1", "Warehouse Night", "2027-01-09T20:00:00Z", { endDate: "2027-01-11T04:00:00Z" })], "Warehouse Night", NOW)?.eventId, "1", "still on");
  assert.equal(ownEventNamed([ev("1", "Warehouse Night", "2027-02-01T20:00:00Z", { cancelledAt: "x" }), ev("2", "Warehouse Night", "2027-02-01T20:00:00Z", { removed: true })], "Warehouse Night", NOW), null);
  assert.equal(ownEventNamed([night], "Warehouse", NOW), null, "nothing like it is a guess");
});

test("what stands out is said in words, and an ordinary email says nothing", () => {
  assert.deepEqual(beforeSending(facts, NOW), []);
  assert.deepEqual(beforeSending({ ...facts, event: ev("1", "Mill Night", "2027-02-01T20:00:00Z"), wanted: "Mill Night" }, NOW), []);
  assert.match(beforeSending({ ...facts, from: "[Your venue]" }, NOW)[0]!, /\[Your venue\]/);
  assert.deepEqual(beforeSending({ ...facts, subject: "Hi [Name]" }, NOW), [`Everyone would get this as it stands: "[Name]".`]);
  const goes = (body: string) => beforeSending({ ...facts, body }, NOW);
  assert.deepEqual(goes("See https://mill.example@evil.example/tickets"), [`"https://mill.example@evil.example/tickets" goes to evil.example, not to the name before the @.`]);
  for (const other of ["mill.example@evil.example/a", "https://mill.example:x@evil.example", "https://mill.example%2F@evil.example?x"]) assert.match(goes(`See ${other} now`).join(), / goes to evil\.example, not/, other);
  for (const fine of ["hi@mill.example", "https://mill.example/@us", "https://mill.example/?to=hi@mill.example", "https://mill.example\\@evil.example", "https://[x@y"]) assert.deepEqual(goes(`See ${fine} now`), [], fine);
  assert.match(beforeSending({ ...facts, wanted: "Mill Night" }, NOW)[0]!, /written about "Mill Night", but no event is attached/);
  assert.deepEqual(beforeSending({ ...facts, event: ev("1", "Mill Night", "2026-12-01T20:00:00Z") }, NOW), [`"Mill Night" is over.`]);
  assert.deepEqual(beforeSending({ ...facts, event: ev("1", "Mill Night", "2027-02-01T20:00:00Z", { cancelledAt: "x" }) }, NOW), [`"Mill Night" is cancelled.`]);
  assert.deepEqual(beforeSending({ ...facts, sentLately: [{ subject: " on  SALE", at: "2027-01-08T12:00:00Z" }] }, NOW), ["You sent an email with this subject on 8 January 2027."]);
  assert.deepEqual(beforeSending({ ...facts, subject: "", sentLately: [{ subject: "", at: "2027-01-08T12:00:00Z" }] }, NOW), []);
});
