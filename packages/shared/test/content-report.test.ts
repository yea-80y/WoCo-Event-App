import { test, describe } from "node:test";
import assert from "node:assert/strict";
import {
  isIntimateImageReport, parseContentReport, parseReportTarget, REPORT_MAX_DETAILS, REPORT_MAX_LINK, REPORT_REASONS, reportReason,
} from "../src/report/content-report.js";

const ADDR = "0xAbCdEf0123456789aBcDeF0123456789abcdef01";
const EVENT = "3f2b1c9e-1111-4222-8333-444455556666";
const base = { target: { kind: "event", id: EVENT }, reason: "scam", details: "x" };
const ok = (body: unknown) => {
  const p = parseContentReport(body);
  assert.ok(p.ok, p.ok ? "" : p.error);
  return p.report;
};
const refused = (body: unknown) => {
  const p = parseContentReport(body);
  assert.equal(p.ok, false);
  return p.ok ? "" : p.error;
};

describe("what a report link may name", () => {
  test("an event, a website, a profile; the address in one spelling", () => {
    assert.deepEqual(parseReportTarget("event", EVENT), { kind: "event", id: EVENT });
    assert.deepEqual(parseReportTarget("site", "s2-abcdefgh-tag"), { kind: "site", id: "s2-abcdefgh-tag" });
    assert.deepEqual(parseReportTarget("profile", ADDR), { kind: "profile", id: ADDR.toLowerCase() });
    assert.deepEqual(parseReportTarget("other", "ignored"), { kind: "other" });
  });

  test("nothing that could carry markup, a path or another kind", () => {
    for (const [k, id] of [
      ["event", "a/../b12345"], ["event", "<script>12"], ["site", "short"], ["site", "x".repeat(101)], ["profile", EVENT],
      ["profile", `${ADDR}0`], ["event", `${EVENT}\n`], ["constructor", EVENT], ["event", undefined], [undefined, EVENT],
    ] as const) assert.equal(parseReportTarget(k, id), null, `${k} ${id}`);
  });
});

describe("what is asked of a reporter", () => {
  test("a named page and a reason are enough", () => {
    assert.deepEqual(ok({ target: base.target, reason: "scam" }), { target: base.target, reason: "scam", details: "" });
  });

  test("with no page named, something must say what it is about", () => {
    refused({ target: { kind: "other" }, reason: "woco", details: "   " });
    ok({ target: { kind: "other" }, reason: "woco", details: "slow" });
    ok({ target: { kind: "other" }, reason: "scam", link: "example.com/fake" });
  });

  test("an unknown reason or a broken target is refused", () => {
    refused({ ...base, reason: "toString" });
    refused({ ...base, target: null });
    refused(null);
    refused("x");
  });

  test("lengths: the limit passes, one more is refused", () => {
    assert.equal(ok({ ...base, details: "x".repeat(REPORT_MAX_DETAILS) }).details.length, REPORT_MAX_DETAILS);
    refused({ ...base, details: "x".repeat(REPORT_MAX_DETAILS + 1) });
    ok({ ...base, link: "x".repeat(REPORT_MAX_LINK) });
    refused({ ...base, link: "x".repeat(REPORT_MAX_LINK + 1) });
  });

  test("an email address is one plain address or nothing", () => {
    assert.equal(ok({ ...base, email: "  a@b.example " }).email, "a@b.example");
    assert.equal("email" in ok({ ...base, email: "" }), false);
    for (const email of ["a", "a@b", "a@b.example,c@d.example", "A <a@b.example>", "a@b.example\nBcc: c@d.example", `${"a".repeat(250)}@b.example`]) refused({ ...base, email });
  });

  test("fields nobody asked for are dropped", () => {
    assert.deepEqual(Object.keys(ok({ ...base, state: "closed", id: "X", reporter: "subject", declared: true })).sort(), ["details", "reason", "target"]);
  });
});

describe("a private sexual image", () => {
  const image = { ...base, reason: "intimate", reporter: "subject", declared: true, email: "a@b.example" };

  test("asks whose image it is, and takes the report either way", () => {
    refused({ ...image, reporter: undefined });
    refused({ ...image, reporter: "someone" });
    assert.equal(ok({ ...image, reporter: "other", declared: undefined, email: "" }).reporter, "other");
  });

  test("counts as the report the law describes only with every part of it", () => {
    assert.equal(isIntimateImageReport(ok(image)), true);
    assert.equal(isIntimateImageReport(ok({ ...image, reporter: "behalf" })), true);
    assert.equal(isIntimateImageReport(ok({ ...image, reporter: "other" })), false);
    assert.equal(isIntimateImageReport(ok({ ...image, declared: "yes" })), false);
    assert.equal(isIntimateImageReport(ok({ ...image, email: "" })), false);
    assert.equal(isIntimateImageReport({ ...ok(image), reason: "scam" }), false);
  });
});

test("reasons are unique, and everything that may be illegal is looked at within a day", () => {
  assert.equal(new Set(REPORT_REASONS.map((r) => r.id)).size, REPORT_REASONS.length);
  const slow = REPORT_REASONS.filter((r) => r.dueHours > 24).map((r) => r.id);
  assert.deepEqual(slow, ["personal", "copyright", "decision", "woco", "other"]);
  // The law allows 48 hours: the alarm has to leave time to act.
  assert.ok(reportReason("intimate")!.dueHours <= 24);
});
