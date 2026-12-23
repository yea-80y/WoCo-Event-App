/**
 * The record of which account each ticket is saved to, present but unreadable: it is not
 * "saved to nobody", and it is never written over.
 *
 * MUTATION: read a broken file as empty without saying so, or bind or release over it, and this goes red.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.chdir(mkdtempSync(join(tmpdir(), "woco-gate-unreadable-")));
mkdirSync(".data");
const FILE = join(process.cwd(), ".data", "attendee-gate-bindings.json");

test("an unreadable file stops every write and is left as it was", async () => {
  writeFileSync(FILE, '{"v":1,"bindings":[{');
  const was = console.error;
  console.error = () => {};
  const g = await import("../src/lib/gate/store.js");
  assert.equal(g.bindingsReadable(), false);
  console.error = was;
  assert.equal(g.gateBindingsHealth().ok, false);
  assert.throws(() => g.bindTicket({ seriesId: "s", edition: 1, eventId: "e", parentAddress: "0xA", route: "claim" }), /unreadable/);
  assert.throws(() => g.releaseMovedTicket("e", "s", 1, "0xb"), /unreadable/);
  assert.equal(g.isTicketConsumed("e", "s", 1), false);
  assert.equal(readFileSync(FILE, "utf-8"), '{"v":1,"bindings":[{');
});
