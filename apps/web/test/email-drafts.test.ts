/**
 * Emails started and not sent (`audience/email-drafts.ts`): this browser holds the only copy, so nothing may
 * replace one, and an email that went out must not look new.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { blankEmail, dropEmail, emailFromLink, emailSent, emailToOpen, isWritten, keepFromLink, listEmails, markEmailSent, readEmail, saveEmail } from "../src/lib/creator/audience/email-drafts.js";

class FakeStorage {
  m = new Map<string, string>();
  full = false;
  get length() { return this.m.size; }
  key(i: number) { return [...this.m.keys()][i] ?? null; }
  getItem(k: string) { return this.m.get(k) ?? null; }
  setItem(k: string, v: string) { if (this.full) throw new Error("QuotaExceededError"); this.m.set(k, v); }
  removeItem(k: string) { this.m.delete(k); }
}
const fresh = () => ((globalThis as { localStorage?: unknown }).localStorage = new FakeStorage()) as FakeStorage;
const ANN = "0xAAaa000000000000000000000000000000000001", BEN = "0xbbbb000000000000000000000000000000000002";
const EMAIL = { from: "The Old Mill", subject: "On sale", message: "Tickets are out.", event: "Warehouse Night", unread: [] as string[] };

test("a link never replaces what somebody was writing, and the same link opens with their edits", () => {
  fresh();
  const own = { ...blankEmail(), subject: "My own", body: "By hand" };
  saveEmail(ANN, own);
  const opened = emailToOpen(ANN, EMAIL);
  assert.deepEqual([opened.subject, opened.body, opened.link, opened.wanted], ["On sale", "Tickets are out.", true, "Warehouse Night"]);
  saveEmail(ANN, { ...opened, body: "Tickets are out now!", updatedAt: 5 });
  assert.equal(emailToOpen(ANN, EMAIL).body, "Tickets are out now!");
  // What the link had that we do not read is not part of which email it is.
  assert.equal(emailFromLink({ ...EMAIL, unread: ["x"] }).id, opened.id);
  assert.notEqual(emailFromLink({ ...EMAIL, message: "Other" }).id, opened.id);
  assert.deepEqual(emailToOpen(ANN, null), own);
  assert.deepEqual(listEmails(ANN).map((d) => d.subject), ["On sale", "My own"], "newest first");
});

test("the announcement of a new event is an email of its own", () => {
  fresh();
  saveEmail(ANN, { ...blankEmail(), subject: "My own" });
  const a = emailToOpen(ANN, null, "ev1");
  assert.deepEqual([a.subject, a.eventId, a.link], ["", "ev1", false]);
  saveEmail(ANN, { ...a, subject: "We are live" });
  assert.equal(emailToOpen(ANN, null, "ev1").subject, "We are live");
  assert.equal(emailToOpen(ANN, null).subject, "My own");
});

test("one account never sees another's, however its address is written", () => {
  fresh();
  saveEmail(ANN, { ...blankEmail(), subject: "Ann's" });
  assert.equal(readEmail(ANN.toLowerCase(), "own")?.subject, "Ann's");
  assert.deepEqual(listEmails(BEN), []);
  markEmailSent(ANN, "link-1", { at: 1, count: 2 });
  assert.equal(emailSent(BEN, "link-1"), null);
});

test("an email that went out is remembered as sent, and is not kept again when its link is opened", () => {
  fresh();
  const { id } = emailFromLink(EMAIL);
  keepFromLink(ANN, EMAIL);
  assert.equal(readEmail(ANN, id)?.subject, "On sale");
  saveEmail(ANN, { ...readEmail(ANN, id)!, subject: "Edited" });
  keepFromLink(ANN, EMAIL);
  assert.equal(readEmail(ANN, id)?.subject, "Edited", "their edits stay");
  markEmailSent(ANN, id, { at: 1_700_000_000_000, count: 412 });
  dropEmail(ANN, id);
  keepFromLink(ANN, EMAIL);
  assert.equal(readEmail(ANN, id), null);
  assert.deepEqual(emailSent(ANN, id), { at: 1_700_000_000_000, count: 412 });
});

test("a full or damaged store loses nothing quietly", () => {
  const s = fresh();
  s.full = true;
  assert.equal(saveEmail(ANN, { ...blankEmail(), subject: "x" }), false);
  s.full = false;
  for (const bad of ["{", "null", "[]", `{"v":1,"id":"own"}`, `{"v":2}`]) {
    s.m.set(`woco:email-draft:${ANN.toLowerCase()}:own`, bad);
    assert.equal(readEmail(ANN, "own"), null, bad);
    assert.deepEqual(listEmails(ANN), [], bad);
  }
  s.m.set(`woco:email-sent:${ANN.toLowerCase()}:own`, `{"at":"x","count":1}`);
  assert.equal(emailSent(ANN, "own"), null);
  (globalThis as { localStorage?: unknown }).localStorage = undefined;
  assert.equal(saveEmail(ANN, blankEmail()), false);
  assert.deepEqual([readEmail(ANN, "own"), listEmails(ANN), emailSent(ANN, "own")], [null, [], null]);
});

test("a name or an event alone is not an email yet", () => {
  assert.equal(isWritten({ ...blankEmail(), subject: " ", body: "\n" }), false);
  assert.equal(isWritten({ ...blankEmail(), body: "x" }), true);
});
