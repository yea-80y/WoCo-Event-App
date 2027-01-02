/**
 * One ticket, two codes: the phone let in the old holder, then the ticket was given a new
 * code. The new holder must get in once, and what the phone saw of both must reach the server.
 */
import test from "node:test";
import assert from "node:assert/strict";
import type { CheckinRecord } from "@woco/shared";
import { db, makePass, openTab, packFor, removeCompiledStore, resetWorld, seriesId, server, storeEvent, waitFor } from "./scanner-store-harness.js";
import { heldKey, letInAs, ticketsIn } from "../src/lib/scanner/admission.js";

test.after(removeCompiledStore);
test.beforeEach(resetWorld);

const [OLD, NEW] = ["0x" + "a1".repeat(20), "0x" + "b2".repeat(20)];
const EV = "event-moved";
const S = seriesId(EV);
const list = (...owners: Array<string | null>) => ({ series: [{ seriesId: S, name: "General", totalSupply: 10, slotOwners: owners as string[] }] });
const rec = (edition: number, over: Partial<CheckinRecord> = {}): CheckinRecord => ({ seriesId: S, edition, at: "2026-12-29T18:00:00.000Z", deviceId: "other-phone", method: "scan", ...over });

test("single phone, no signal: the old holder, then the new one, each once, and both are uploaded", async (t) => {
  await storeEvent(makePass(EV, "jti0000000000001"), list(OLD));
  const s = await openTab(t);
  assert.equal(await s.openEvent(EV), true);
  assert.equal((await s.manualCheckin({ seriesId: S, edition: 1, owner: OLD })).kind, "checked-in");
  assert.equal((await s.manualCheckin({ seriesId: S, edition: 1, owner: OLD })).kind, "duplicate");

  server.handlers.set("/pack", () => Response.json({ ok: true, data: packFor(EV, list(NEW.toUpperCase().replace("0X", "0x"))) }));
  assert.equal(await s.refreshPack(), true);
  assert.equal(s.isCheckedIn(S, 1), undefined, "the list screen offers the new holder");
  assert.equal((await s.manualCheckin({ seriesId: S, edition: 1, owner: NEW })).kind, "checked-in");
  assert.equal((await s.manualCheckin({ seriesId: S, edition: 1, owner: NEW })).kind, "duplicate");
  assert.equal(s.checkedInCount, 1, "one ticket");
  assert.deepEqual((await db.getPending(EV)).map((r) => r.owner).sort(), [OLD, NEW]);

  let sent: CheckinRecord[] = [];
  server.handlers.set("/sync", (_u, init) => {
    sent = (JSON.parse(String(init!.body)) as { checkins: CheckinRecord[] }).checkins;
    return Response.json({ ok: true, data: { checkins: sent.filter((r) => r.owner === NEW), conflicts: [] } });
  });
  await s.sync();
  assert.deepEqual(sent.map((r) => r.owner).sort(), [OLD, NEW]);
  await waitFor(async () => (await db.getPending(EV)).length === 0);
  assert.equal((await s.manualCheckin({ seriesId: S, edition: 1, owner: NEW })).kind, "duplicate");
});

test("a server that has not heard of the new code yet cannot make the phone forget who it let in", async () => {
  await db.checkAndMark(EV, rec(1, { owner: NEW }));
  await db.absorbServerCheckins(EV, [rec(1, { owner: OLD, at: "2026-12-29T17:00:00.000Z" })], []);
  assert.ok(await db.checkAndMark(EV, rec(1, { owner: NEW })), "still in");

  // Nor can its earlier word on the old code hide its later one on the new.
  await db.absorbServerCheckins(EV, [rec(2, { owner: OLD, at: "2026-12-29T17:00:00.000Z" })], []);
  await db.absorbServerCheckins(EV, [rec(2, { owner: NEW })], []);
  assert.ok(await db.checkAndMark(EV, rec(2, { owner: NEW })));
});

test("a record or a list that names no code: in is in", async () => {
  await db.checkAndMark(EV, rec(1));
  assert.ok(await db.checkAndMark(EV, rec(1, { owner: NEW })));
  await db.checkAndMark(EV, rec(2, { owner: OLD }));
  assert.ok(await db.checkAndMark(EV, rec(2)));
  assert.equal(await db.checkAndMark(EV, rec(21, { owner: OLD })), null, "ticket 21 is not ticket 2");
  assert.equal(await db.checkAndMark(EV, rec(212, { owner: OLD })), null);
  assert.equal(await db.checkAndMark(EV, rec(3)), null);
  await db.checkAndMark(EV, rec(41, { owner: OLD }));
  assert.equal(await db.checkAndMark(EV, rec(4, { owner: OLD })), null, "nor 4 ticket 41");

  const held = new Map([rec(1), rec(2, { owner: OLD }), rec(2, { owner: NEW })].map((r) => [heldKey(r), r]));
  assert.ok(letInAs(held, S, 1, NEW));
  assert.ok(letInAs(held, S, 2, undefined));
  assert.equal(letInAs(held, S, 2, NEW.toUpperCase().replace("0X", "0x"))?.owner, NEW);
  assert.equal(letInAs(held, S, 2, "0x" + "c3".repeat(20)), undefined);
  assert.equal(letInAs(held, S, 3, undefined), undefined);
  assert.equal(ticketsIn(held), 2);
  // As a scanner from before stored it: under the ticket alone, with the code inside.
  const before = new Map([[heldKey({ seriesId: S, edition: 6 }), rec(6, { owner: OLD })]]);
  assert.equal(letInAs(before, S, 6, NEW), undefined);
  assert.ok(letInAs(before, S, 6, OLD));
});

test("what the server acknowledged leaves the queue, and only that", async () => {
  await db.checkAndMark(EV, rec(1, { owner: OLD }));
  await db.checkAndMark(EV, rec(1, { owner: NEW }));
  await db.absorbServerCheckins(EV, [], [rec(1, { owner: OLD })]);
  assert.deepEqual((await db.getPending(EV)).map((r) => r.owner), [NEW]);
});
