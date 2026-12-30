/**
 * What this server tells an organiser's browser of the events it is about to build website pages
 * for (`lib/site/site-event-copies.ts`), through the real route: what the event says now, that it
 * was deleted, or nothing at all when it could not be read.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { SiteEventAnswer } from "@woco/shared";
import { app, chunks, event, faulty, organiser, save, saved, send, shared, signed, type Organiser } from "./helpers/kept-pages.js";

const FULL = { title: "Friday Gig", description: "Long text", startDate: "2027-08-01T19:00:00.000Z", endDate: "2027-08-01T23:00:00.000Z", location: "The Lock Tavern" };

async function ask(o: Organiser, eventIds: unknown): Promise<{ status: number; answers?: SiteEventAnswer[] }> {
  const { status, json } = await send(o, "/api/sites/event-copies", { eventIds });
  return { status, answers: (json as { data?: { answers: SiteEventAnswer[] } }).data?.answers };
}
async function fullEvent(o: Organiser, change: Record<string, unknown> = {}): Promise<string> {
  const eventId = await event(o);
  assert.equal((await save(o, (await signed(o, eventId, { ...FULL, ...change })).body)).status, 200);
  return eventId;
}

test("each event answers with what its page is built from, in a shape the publish takes back", async () => {
  const [o, other] = [organiser(), organiser()];
  const [mine, theirs] = [await fullEvent(o), await fullEvent(other, { title: "Somebody else's" })];
  const { status, answers } = await ask(o, [mine, theirs, mine]);
  assert.equal(status, 200);
  assert.deepEqual(answers!.map((a) => a.eventId), [mine, theirs], "once each, in the order asked");
  const copies = { at: 1, events: answers as never };
  assert.deepEqual(shared.parseSiteEventCopies(JSON.parse(JSON.stringify(copies))), copies);
  const first = answers![0] as Extract<SiteEventAnswer, { head: unknown }>;
  assert.deepEqual([first.head.title, first.head.event.location, first.head.event.when], ["Friday Gig", "The Lock Tavern", "Sunday 1 August 2027, 20:00 - 00:00 BST"]);
});

test("a deleted event is said to be gone, a cancelled one to be cancelled; one that cannot be read is left out", async () => {
  const o = organiser();
  const [gone, cancelled, unread] = [await fullEvent(o), await fullEvent(o), await fullEvent(o)];
  assert.equal((await save(o, (await signed(o, gone, { deleted: true })).body)).status, 200);
  const { recordCancellation } = await import("../src/lib/event/cancellations.js");
  assert.ok(recordCancellation({ eventId: cancelled, by: o.account.address, feeReturned: false }));
  const soc = await signed(o, unread, FULL);
  chunks.set(soc.address, soc.raw);
  saved.organiserSaved(o.account.address.toLowerCase());
  faulty.add(soc.address);
  const { answers } = await ask(o, [gone, cancelled, unread, randomUUID(), "evt-not-ours"]);
  assert.deepEqual(answers![0], { eventId: gone, gone: true });
  assert.equal((answers![1] as { head: { event: { cancelled?: boolean } } }).head.event.cancelled, true);
  assert.equal(answers!.filter((a) => "gone" in a).length, 1, "only a deletion is one");
  assert.ok(!answers!.some((a) => a.eventId === unread && "gone" in a));
});

test("only a signed-in organiser asks, and only for ids, as many as a site can have", async () => {
  const o = organiser();
  assert.equal((await app.request("/api/sites/event-copies", { method: "POST", body: "{}" })).status, 401);
  for (const bad of [undefined, "x", {}, [1], ["a/b"], ["<b>"], Array.from({ length: shared.SITE_EVENTS_MAX + 1 }, () => randomUUID())]) assert.equal((await ask(o, bad)).status, 400);
  assert.deepEqual(await ask(o, []), { status: 200, answers: [] });
  const { json } = await send(o, "/api/sites/event-copies", { eventIds: [] });
  assert.ok(Math.abs((json as { data: { at: number } }).data.at - Date.now()) < 60_000);
});
