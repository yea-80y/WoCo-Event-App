/**
 * What this server tells an organiser's browser of the events it is about to build website pages
 * for (`lib/site/site-event-copies.ts`), through the real route: what the event says now, that it
 * was deleted, or nothing at all when it could not be read.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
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

test("a deleted event is said to be gone, a cancelled one to be cancelled, one that cannot be read to be unread", async () => {
  const o = organiser();
  const [gone, cancelled, changed, unread] = [await fullEvent(o), await fullEvent(o), await fullEvent(o), await event(o)];
  faulty.add([...chunks.keys()].at(-1)!);
  assert.equal((await save(o, (await signed(o, gone, { deleted: true })).body)).status, 200);
  const { recordCancellation } = await import("../src/lib/event/cancellations.js");
  assert.ok(recordCancellation({ eventId: cancelled, by: o.account.address, feeReturned: false }));
  const soc = await signed(o, changed, { ...FULL, title: "A new date" });
  chunks.set(soc.address, soc.raw);
  saved.organiserSaved(o.account.address.toLowerCase());
  faulty.add(soc.address);
  const { answers } = await ask(o, [gone, cancelled, changed, unread, randomUUID(), "evt-not-ours"]);
  assert.deepEqual(answers![0], { eventId: gone, gone: true });
  assert.equal((answers![1] as { head: { event: { cancelled?: boolean } } }).head.event.cancelled, true);
  assert.equal(answers!.filter((a) => "gone" in a).length, 1, "only a deletion is one");
  assert.deepEqual(answers!.slice(2), [changed, unread].map((eventId) => ({ eventId, unread: true })), "also when only the version before a change could be read; an unknown id has no answer");
});

test("a cancelled event's page may stay on its own organiser's website, and the publish takes what was said here", async () => {
  const [o, other] = [organiser(), organiser()];
  const [on, cancelled] = [await fullEvent(o), await fullEvent(o)];
  const { recordCancellation } = await import("../src/lib/event/cancellations.js");
  assert.ok(recordCancellation({ eventId: cancelled, by: o.account.address, feeReturned: false }));
  const { siteEventsRefusal } = await import("../src/lib/site/site-event-copies.js");
  for (const [asker, keeps] of [[o, true], [other, false]] as const) {
    const answers = (await ask(asker, [on, cancelled])).answers! as { eventId: string; head: never; keep?: true }[];
    assert.deepEqual(answers.map((a) => a.keep), [undefined, keeps || undefined]);
    const siteId = shared.newOwnedSiteId(asker.account.address);
    const refusal = await siteEventsRefusal(siteId, asker.account.address, { at: 1, events: [{ eventId: cancelled, head: answers[1]!.head }] });
    assert.equal(refusal?.status, keeps ? undefined : 409);
  }
});

test("an event WoCo has taken down gets no page: not when asked, not when it came down since, and back once it is put back", async () => {
  const o = organiser();
  const [on, down, cancelled] = [await fullEvent(o), await fullEvent(o), await fullEvent(o)];
  const { recordCancellation } = await import("../src/lib/event/cancellations.js");
  assert.ok(recordCancellation({ eventId: cancelled, by: o.account.address, feeReturned: false }));
  const store = await import("../src/lib/takedown/store.js");
  const { siteEventsRefusal } = await import("../src/lib/site/site-event-copies.js");
  const siteId = shared.newOwnedSiteId(o.account.address);
  const before = (await ask(o, [on, down, cancelled])).answers! as { eventId: string; head: never }[];
  // The cancelled one is let through by who made it, listed or not: only the takedown can refuse it.
  const publish = () => siteEventsRefusal(siteId, o.account.address, { at: 1, events: [{ eventId: cancelled, head: before[2]!.head }] });
  assert.equal(await publish(), null);

  for (const id of [down, cancelled]) assert.ok(store.recordTakedown({ kind: "event", id, reason: "scam", by: "op" }).ok);
  const { answers } = await ask(o, [on, down, cancelled]);
  assert.ok("head" in answers![0]!, "another event of theirs is not touched");
  assert.deepEqual(answers!.slice(1), [down, cancelled].map((eventId) => ({ eventId, gone: true })));
  assert.equal((await publish())?.status, 409);

  for (const id of [down, cancelled]) assert.ok(store.restoreTakedown("event", id, "op", "a mistake").ok);
  assert.deepEqual((await ask(o, [on, down, cancelled])).answers, before);
  assert.equal(await publish(), null);
});

test("while nobody can say what is taken down, no website is published with events", async () => {
  const o = organiser();
  const cancelled = await fullEvent(o);
  const { recordCancellation } = await import("../src/lib/event/cancellations.js");
  assert.ok(recordCancellation({ eventId: cancelled, by: o.account.address, feeReturned: false }));
  const [{ head }] = (await ask(o, [cancelled])).answers! as [{ head: never }];
  const store = await import("../src/lib/takedown/store.js");
  const { siteEventsRefusal } = await import("../src/lib/site/site-event-copies.js");
  const folder = join(process.cwd(), ".data", "takedowns");
  const aside = `${folder}-aside`;
  if (existsSync(folder)) renameSync(folder, aside);
  writeFileSync(folder, "not a folder");
  store._reloadForTest();
  try {
    assert.equal(store.takedownsUnreadable(), true);
    assert.deepEqual((await ask(o, [cancelled])).answers, [{ eventId: cancelled, unread: true }]);
    assert.equal((await siteEventsRefusal(shared.newOwnedSiteId(o.account.address), o.account.address, { at: 1, events: [{ eventId: cancelled, head }] }))?.status, 503);
  } finally {
    renameSync(folder, `${folder}-broken`);
    if (existsSync(aside)) renameSync(aside, folder);
    store._reloadForTest();
  }
  assert.equal(store.takedownsUnreadable(), false);
});

test("only an organiser who may publish a website asks, and not without end", async () => {
  const o = organiser();
  const id = randomUUID();
  for (let i = 0; i < 20; i++) assert.equal((await ask(o, [id])).status, 200);
  assert.equal((await ask(o, [id])).status, 429);
  assert.equal((await ask(organiser(), [id])).status, 200, "each organiser has their own count");
  const { json, status } = await send(organiser({ verified: false }), "/api/sites/event-copies", { eventIds: [id] });
  assert.deepEqual([status, (json as { code?: string }).code], [403, "STRIPE_VERIFICATION_REQUIRED"]);
});

test("only a signed-in organiser asks, and only for ids, as many as a site can have", async () => {
  const o = organiser();
  assert.equal((await app.request("/api/sites/event-copies", { method: "POST", body: "{}" })).status, 401);
  for (const bad of [undefined, "x", {}, [1], ["a/b"], ["<b>"], Array.from({ length: shared.SITE_EVENTS_MAX + 1 }, () => randomUUID())]) assert.equal((await ask(o, bad)).status, 400);
  assert.deepEqual(await ask(o, []), { status: 200, answers: [] });
  const { json } = await send(o, "/api/sites/event-copies", { eventIds: [] });
  assert.ok(Math.abs((json as { data: { at: number } }).data.at - Date.now()) < 60_000);
});
