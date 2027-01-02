/**
 * An event page's details are kept ready for a day (`lib/event/event-details.ts`), so a visitor
 * does not wait 4-11 s for Swarm. Pinned here, through the real routes against a fake bee and
 * Etherna: an old copy is answered at once and read again behind; every way an event can change
 * replaces it, and nobody else's; what could not be read for certain is never kept; and a
 * caller's signer never decides what others see.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  HOUR, MIN, app, chunks, details, event, eventReads, faulty, openEvent, organiser, passkeyRemoved, publishedPages, rereads, save, saved, service, shared, signed, until, withoutSwarm, world,
} from "./helpers/kept-pages.js";

/** The answer for an event that is not there: its status, and whether it says the event was deleted. */
async function missing(eventId: string) {
  const resp = await app.request(`/api/events/${eventId}`);
  return [resp.status, ((await resp.json()) as { code?: string }).code];
}

/** As if written elsewhere: nothing tells this server. */
async function changedElsewhere(o: Parameters<typeof signed>[0], eventId: string, title: string) {
  const soc = await signed(o, eventId, { title });
  chunks.set(soc.address, soc.raw);
}

test("a copy older than 5 minutes is answered at once and read again behind; after a day the visitor waits", async () => {
  const o = organiser();
  const eventId = await event(o);
  assert.deepEqual(await openEvent(eventId), { status: 200, title: "First title", cancelledAt: undefined });
  const once = eventReads(o, eventId);
  world.ahead = 5 * MIN - 1000;
  await openEvent(eventId);
  assert.equal(eventReads(o, eventId), once, "within 5 minutes nothing is read");

  await changedElsewhere(o, eventId, "Second title");
  saved.organiserSaved(o.account.address.toLowerCase()); // drops it ...
  await openEvent(eventId); // ... and this reads the new one
  await changedElsewhere(o, eventId, "Third title");
  world.ahead += 23 * HOUR;
  await withoutSwarm(async () => assert.equal((await openEvent(eventId)).title, "Second title"));
  await until(async () => (await openEvent(eventId)).title === "Third title", "the event read behind the answer");

  await changedElsewhere(o, eventId, "Fourth title");
  world.ahead += 24 * HOUR + 6 * MIN;
  assert.equal((await openEvent(eventId)).title, "Fourth title", "past a day it is read first");
});

test("an edit the organiser signs in the browser shows at once, even after one read a moment before it", async () => {
  const o = organiser();
  const eventId = await event(o);
  await openEvent(eventId);
  // The server's part of an edit comes first; a visitor in between still reads the version before.
  service.invalidateEventCache(eventId);
  assert.equal((await openEvent(eventId)).title, "First title");
  assert.equal((await save(o, (await signed(o, eventId, { title: "New date" })).body)).status, 200);
  assert.equal((await openEvent(eventId)).title, "New date");
});

test("a save, and an event this server changes, drop that organiser's or that event's copy and no other", async () => {
  const [o, other] = [organiser(), organiser()];
  const [mine, sibling, theirs] = [await event(o), await event(o), await event(other)];
  // Both have saved something, so any copy dropped below is read from Swarm and not from the cache under it.
  for (const who of [o, other]) saved.organiserSaved(who.account.address.toLowerCase());
  await Promise.all([mine, sibling, theirs].map((id) => openEvent(id)));
  const owner = (id: string) => (id === theirs ? other : o);
  /** Which of them the next visitors make this server read. */
  const readAgain = async () => {
    const before = [mine, sibling, theirs].map((id) => eventReads(owner(id), id));
    await Promise.all([mine, sibling, theirs].map((id) => openEvent(id)));
    return [mine, sibling, theirs].map((id, i) => eventReads(owner(id), id) > before[i]!);
  };
  saved.organiserSaved(o.account.address.toLowerCase());
  assert.deepEqual(await readAgain(), [true, true, false]);
  service.invalidateEventCache(mine);
  assert.deepEqual(await readAgain(), [true, false, false]);
});

test("a save that names its event drops that one only; any other drops them all, and one that moves a page none", async () => {
  const [o, other] = [organiser(), organiser()];
  const [mine, sibling, theirs] = [await event(o), await event(o), await event(other)];
  const account = o.account.address.toLowerCase();
  const bytes = (said: unknown) => new TextEncoder().encode(typeof said === "string" ? said : JSON.stringify(said));
  const readAgain = async (payload?: Uint8Array) => {
    await Promise.all([mine, sibling, theirs].map((id) => openEvent(id)));
    const before = [eventReads(o, mine), eventReads(o, sibling), eventReads(other, theirs)];
    saved.organiserSaved(account, payload);
    await Promise.all([mine, sibling, theirs].map((id) => openEvent(id)));
    return [eventReads(o, mine), eventReads(o, sibling), eventReads(other, theirs)].map((n, i) => n > before[i]!);
  };
  const ALL = [true, true, false];
  // First: nothing of theirs has been saved on this server before, so what is dropped is read past the cache under it.
  assert.deepEqual(await readAgain(bytes({ eventId: mine, title: "x" })), [true, false, false]);
  assert.deepEqual([mine, sibling].map((id) => saved.savedRecently(id)), [true, false]);
  assert.deepEqual(await readAgain(bytes({ eventId: theirs })), ALL, "somebody else's event is not theirs to name");
  assert.deepEqual(await readAgain(bytes(`{"eventId":"${mine}","description":"the first part of`)), ALL, "a long event comes in parts");
  for (const odd of [{ siteId: "s" }, { eventId: 5 }, null, [], "[", ""]) assert.deepEqual(await readAgain(bytes(odd)), ALL, JSON.stringify(odd));
  assert.deepEqual(await readAgain(), ALL);

  const { servesAsPage } = await import("../src/lib/swarm/page-shaped.js");
  const fixture = JSON.parse(readFileSync(new URL("../../../packages/shared/test/fixtures/site-runtime-release-v1.json", import.meta.url), "utf8")) as { rootNode: string };
  const page = Buffer.from(fixture.rootNode, "hex");
  assert.ok(servesAsPage(page), "what the last step of a publish signs");
  assert.deepEqual(await readAgain(page), [false, false, false]);
});

test("a passkey removed (a new key ring) drops the organiser's copies: the old keys' event is not shown", async () => {
  const [o, other] = [organiser(), organiser()];
  const [mine, theirs] = [await event(o), await event(other)];
  await Promise.all([openEvent(mine), openEvent(theirs)]);
  await passkeyRemoved(o);
  assert.deepEqual(await missing(mine), [404, undefined], "nothing is signed under the new keys yet, which is not a deletion");
  await withoutSwarm(async () => assert.equal((await openEvent(theirs)).status, 200));
});

test("details being read when the organiser saves are not kept", async () => {
  const o = organiser();
  const eventId = await event(o);
  let release!: () => void;
  world.held = new Promise((r) => (release = r));
  const reading = openEvent(eventId);
  await until(() => eventReads(o, eventId) > 0, "the read under way");
  saved.organiserSaved(o.account.address.toLowerCase());
  release();
  world.held = null;
  assert.equal((await reading).title, "First title", "it still answers whoever asked");
  await changedElsewhere(o, eventId, "New date");
  assert.equal((await openEvent(eventId)).title, "New date");
});

test("changed details are read again by themselves, so the next visitor finds them ready", async () => {
  const o = organiser();
  const [a, b] = [await event(o), await event(o)];
  await Promise.all([openEvent(a), openEvent(b)]);
  rereads.setWaits(20);
  const before = [eventReads(o, a), eventReads(o, b)];
  saved.organiserSaved(o.account.address.toLowerCase());
  await until(() => eventReads(o, a) > before[0]! && eventReads(o, b) > before[1]!, "both read again");
  await until(async () => withoutSwarm(async () => (await openEvent(a)).title === "First title" && (await openEvent(b)).title === "First title").catch(() => false), "both kept again");
  const created = await event(o);
  service.invalidateEventCache(created);
  await until(() => eventReads(o, created) > 0, "a new event read before anyone opened it");
});

test("a deleted event is gone at once, and a cancellation is on the very next answer", async () => {
  const o = organiser();
  const eventId = await event(o);
  await openEvent(eventId);
  assert.equal((await save(o, (await signed(o, eventId, { deleted: true })).body)).status, 200);
  assert.deepEqual(await missing(eventId), [404, "EVENT_GONE"], "a page that shows its own copy takes it down");

  const other = await event(o);
  await openEvent(other);
  const cancellations = await import("../src/lib/event/cancellations.js");
  cancellations.recordCancellation({ eventId: other, by: "ops:test", feeReturned: false });
  await withoutSwarm(async () => assert.ok((await openEvent(other)).cancelledAt, "from the kept copy, with Swarm silent"));
});

test("an event that cannot be read for certain is not kept, and never replaces a copy that was", async () => {
  const o = organiser();
  const eventId = await event(o);
  const later = shared.versionedSocIdentifier(shared.contentFeedSocIdentifier(shared.eventContentTopic(eventId)), 1);
  const next = Buffer.from(shared.calculateSocAddress(later, Buffer.from(o.signer.address.slice(2), "hex"))).toString("hex");
  faulty.add(next); // whether there is a newer version cannot be told
  assert.equal((await openEvent(eventId)).title, "First title", "shown all the same");
  const first = eventReads(o, eventId);
  await openEvent(eventId);
  assert.ok(eventReads(o, eventId) > first, "but asked for again");

  faulty.clear();
  saved.organiserSaved(o.account.address.toLowerCase());
  await openEvent(eventId);
  faulty.add(next);
  world.ahead = 6 * MIN;
  const held = eventReads(o, eventId);
  await openEvent(eventId);
  await until(() => eventReads(o, eventId) > held, "read again behind");
  await withoutSwarm(async () => assert.equal((await openEvent(eventId)).title, "First title"));
});

test("what a save's own read could not tell for certain is read again until it can: the next visitor finds it ready", async () => {
  const o = organiser();
  const eventId = await event(o);
  await openEvent(eventId);
  const second = shared.versionedSocIdentifier(shared.contentFeedSocIdentifier(shared.eventContentTopic(eventId)), 1);
  const next = Buffer.from(shared.calculateSocAddress(second, Buffer.from(o.signer.address.slice(2), "hex"))).toString("hex");
  faulty.add(next);
  rereads.setWaits(5, [400]);
  /** Until nobody has read it for a while: how often it was asked for by then. */
  const quiet = async (ms = 150) => {
    for (let last = -1; ; ) {
      const now = eventReads(o, eventId);
      if (now === last) return now;
      last = now;
      await new Promise((r) => setTimeout(r, ms));
    }
  };
  const before = eventReads(o, eventId);
  saved.organiserSaved(o.account.address.toLowerCase());
  await until(() => eventReads(o, eventId) > before, "the save's own read");
  const own = await quiet();
  faulty.clear();
  await until(() => eventReads(o, eventId) > own, "read again although nobody asked");
  await quiet(1_000); // longer than between two rereads: the one just seen may have begun before the fault went
  assert.equal((await withoutSwarm(() => openEvent(eventId))).title, "First title", "ready, with Swarm silent");
});

test("the signer a caller names is not used for a recorded event, and shares nothing for another", async () => {
  const [o, forger] = [organiser(), organiser()];
  const eventId = await event(o);
  const forged = await signed(forger, eventId, { title: "Forged", creatorAddress: o.account.address.toLowerCase() });
  chunks.set(forged.address, forged.raw);
  assert.equal((await openEvent(eventId, forger.signer.address)).title, "First title");
  await withoutSwarm(async () => assert.equal((await openEvent(eventId)).title, "First title", "one copy, whatever is named"));

  const unrecorded = randomUUID();
  const soc = await signed(forger, unrecorded, { title: "Theirs" });
  chunks.set(soc.address, soc.raw);
  assert.equal((await openEvent(unrecorded, forger.signer.address)).title, "Theirs");
  const second = await signed(o, unrecorded, { title: "Somebody else's" });
  chunks.set(second.address, second.raw);
  assert.equal((await openEvent(unrecorded, o.signer.address)).title, "Somebody else's");
  assert.equal((await openEvent(unrecorded, forger.signer.address)).title, "Theirs");
});

test("the published event pages are read, once each, and read again although kept", async () => {
  const o = organiser();
  const [a, b, unpublished] = [await event(o), await event(o), await event(o)];
  await publishedPages([
    { kind: "event", id: a, o, at: "2026-12-01T00:00:00.000Z" },
    { kind: "event", id: b, o, at: "2026-12-02T00:00:00.000Z" },
    { kind: "event", id: a, o, at: "2026-12-03T00:00:00.000Z" },
    { kind: "event", id: randomUUID(), o, at: "2026-12-04T00:00:00.000Z" },
  ]);
  saved.organiserSaved(o.account.address.toLowerCase()); // read past the caches under the kept copies
  assert.equal(await details.refreshEventDetails(), 2);
  assert.equal(eventReads(o, unpublished), 0);
  await withoutSwarm(async () => {
    assert.deepEqual([(await openEvent(a)).status, (await openEvent(b)).status], [200, 200]);
  });
  await changedElsewhere(o, a, "Second title");
  await details.refreshEventDetails();
  await withoutSwarm(async () => assert.equal((await openEvent(a)).title, "Second title"));
});
