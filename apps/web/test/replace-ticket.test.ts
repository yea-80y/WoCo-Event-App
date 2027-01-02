/** Replacing an order's tickets from the dashboard (#983 step 5): what the organiser is told, and when it is offered. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { replaceOutcome } from "../src/lib/creator/dashboard/replace-outcome.js";

const src = (n: string) => readFileSync(new URL(`../src/lib/creator/dashboard/${n}.svelte`, import.meta.url), "utf8");
const r = { sentTo: "a@example.com", tickets: 2, pending: 0, notSent: 0, notStarted: 0 };

test("done, still going and not started are each said as what they are", () => {
  assert.equal(replaceOutcome(r), "2 tickets sent to a@example.com. The old tickets no longer work.");
  assert.equal(replaceOutcome({ ...r, tickets: 1, pending: 1 }), "1 ticket still being replaced - it will be sent to a@example.com shortly.");
  assert.equal(
    replaceOutcome({ ...r, notSent: 2 }),
    "2 tickets replaced, but the email to a@example.com failed. The old tickets no longer work. See the list at the top of this page.",
  );
  assert.match(replaceOutcome({ ...r, notSent: 1 }), /^1 ticket sent to .* 1 ticket replaced, but the email .* See the list at the top of this page\.$/);
  const mixed = replaceOutcome({ ...r, pending: 1, notStarted: 1 });
  assert.match(mixed, /1 ticket sent to .* The old ticket no longer works\./);
  assert.match(mixed, /1 ticket couldn't be replaced and still works as before/);
});

test("it says the old tickets stop working before the button, and asks who is there first", () => {
  const c = src("ReplaceTicket");
  assert.ok(c.indexOf("The old tickets stop working at the door.") < c.indexOf('class="send-btn"'));
  assert.ok(c.includes("A scanner with no signal can still accept them until it reconnects."), "true of a door pass for one phone");
  assert.ok(c.indexOf("await auth.ensureOrganiserUnlock();") < c.indexOf("await replaceTickets("));
});

test("an order replaced from the order list reloads the undelivered list its message points to", () => {
  const d = src("Dashboard");
  assert.match(d, /\{#key undeliveredStale\}\s*<UndeliveredTickets/);
  assert.match(d, /<ReplaceTicket [^\n]*ondone=\{\(\) => \{ undeliveredStale\+\+; void refreshOrders\(\); \}\}/);
});

test("a ticket that could not be replaced is not called a failed email", () => {
  assert.match(src("UndeliveredTickets"), /reason === "NotReplaced"\) return "[^"]*The old ones still work/);
});

test("never offered for a refunded, charged-back or erased order", () => {
  assert.match(src("Dashboard"), /order\.via === "stripe" && order\.refund !== "refunded" && order\.refund !== "disputed" && !order\.erased\}\s*<button class="wrong-email"/);
  assert.match(src("UndeliveredTickets"), /row\.blocked === "NO_HELD_COPY" && row\.seriesId/);
});
