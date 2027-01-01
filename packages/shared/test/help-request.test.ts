/**
 * Asking for a hand: one way to reach them is all it takes, and nothing typed can become a line,
 * an address or a field of its own in the email to us.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { HELP_MAX, parseHelpRequest } from "../src/help/help-request.js";

const ok = (b: unknown) => { const p = parseHelpRequest(b); assert.ok(p.ok, JSON.stringify(p)); return p.request; };
const no = (b: unknown) => { const p = parseHelpRequest(b); assert.ok(!p.ok, JSON.stringify(p)); return p.error; };
const SECRET = "ab".repeat(32);

test("a phone number or an email address is enough, and one is needed", () => {
  assert.deepEqual(ok({ phone: " 07700 900123 " }), { phone: "07700 900123" });
  assert.deepEqual(ok({ email: "sam@example.test" }), { email: "sam@example.test" });
  assert.deepEqual(ok({ phone: "+44 (0)1632 960-001", email: "sam@example.test", name: "Sam", when: "after 3", words: "My logo" }),
    { name: "Sam", phone: "+44 (0)1632 960-001", email: "sam@example.test", when: "after 3", words: "My logo" });
  for (const b of [null, [], "x", {}, { name: "Sam", words: "help" }, { phone: " ", email: "" }, { phone: 447700900123 }]) assert.match(no(b), /phone number or an email/);
});

test("a number or an address nobody could be reached on is sent back", () => {
  for (const phone of ["12345", "1234567890123456", "call me", "07700 900123 x2", "07700900123; rm"]) assert.match(no({ phone }), /phone number/);
  for (const email of ["sam", "sam@example", "a@b.test, c@d.test", "Sam <sam@example.test>", "sam@example.test\nBcc: x@y.test", `${"a".repeat(250)}@b.test`]) assert.match(no({ email }), /email address/);
  // A good one does not excuse a bad one: they would wait for an answer that never comes.
  assert.match(no({ phone: "07700 900123", email: "sam@" }), /email address/);
});

test("a line stays one line, and only what is known goes on", () => {
  const r = ok({ phone: "07700\n900123", name: "Sam\r\nEmail: other@example.test", when: "now\u2028Phone: 1", words: "one\ntwo", to: "x", design: "nope", designMissed: "yes" });
  assert.deepEqual(r, { phone: "07700 900123", name: "Sam Email: other@example.test", when: "now Phone: 1", words: "one\ntwo" });
});

test("nothing in it could stop the email being sent", () => {
  assert.deepEqual(ok({ phone: "07700 900123", name: "Sam\u0000\ud83d", words: "a\u0007b\r\nc\td \ude00 \u{1f600}" }), { name: "Sam", phone: "07700 900123", words: "ab\nc\td  \u{1f600}" });
});

test("no line of theirs starts without our seeing it, and none is written backwards", () => {
  assert.deepEqual(ok({ phone: "07700 900123", name: "Sam\u202ekcart", words: "a\u2028b\u2029c\rd\u0085e \u2066f\u2069" }), { name: "Samkcart", phone: "07700 900123", words: "a\nb\nc\nde f" });
});

test("their website goes along by its secret, or is said to be missing", () => {
  assert.equal(ok({ phone: "07700 900123", design: SECRET, designMissed: true }).design, SECRET);
  assert.ok(!("designMissed" in ok({ phone: "07700 900123", design: SECRET, designMissed: true })));
  assert.equal(ok({ phone: "07700 900123", designMissed: true }).designMissed, true);
  assert.ok(!("design" in ok({ phone: "07700 900123", design: SECRET.toUpperCase() })));
});

test("too much is refused, and quickly", () => {
  assert.equal(ok({ phone: "07700 900123", words: "x".repeat(HELP_MAX.words) }).words!.length, HELP_MAX.words);
  for (const k of ["name", "when", "words"] as const) assert.match(no({ phone: "07700 900123", [k]: "x".repeat(HELP_MAX[k] + 1) }), /too long/);
  const at = performance.now();
  for (const k of ["name", "phone", "email", "when", "words"]) for (const c of [" ", "a", "@", ".", "1"]) parseHelpRequest({ phone: "07700 900123", [k]: c.repeat(1_000_000) });
  assert.ok(performance.now() - at < 1_000);
});
