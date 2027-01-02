/**
 * The events a website shows are kept ready for a day (`lib/site/site-events-list.ts`), so a
 * visitor does not wait 2-16 s for Swarm. Pinned here, through the real routes against a fake
 * bee and Etherna: an old copy is answered at once and read again behind; every way a list can
 * change replaces it (the site's index, a server edit, an edit signed in the browser, the
 * organiser's keys) and no other organiser's; a list missing an event never replaces a whole
 * one; and one that cannot be read is an error, never "no events".
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  HOUR, MIN, chunks, event, faulty, feeds, indexOf, indexTopic, list, organiser, passkeyRemoved, publishedPages, reads, rereads, save, saved, service, shared, signed, site, until, visit, withoutSwarm, world,
} from "./helpers/kept-pages.js";

test("a copy older than 5 minutes is answered at once and read again behind; after a day the visitor waits", async () => {
  const o = organiser();
  const [a, b] = [await event(o), await event(o)];
  const siteId = site(o, [a]);
  assert.deepEqual((await visit(siteId)).listed, [a]);
  feeds.set(indexTopic(siteId), indexOf(siteId, o, [a, b])); // as if written elsewhere: nothing tells this server

  world.ahead = 5 * MIN - 1000;
  await visit(siteId);
  assert.equal(reads(siteId), 1, "within 5 minutes nothing is read");

  world.ahead = 23 * HOUR;
  let release!: () => void;
  world.held = new Promise((r) => (release = r));
  assert.deepEqual((await visit(siteId)).listed, [a], "answered while Swarm has not");
  release();
  world.held = null;
  await until(async () => (await visit(siteId)).listed?.length === 2, "the list read behind the answer");

  feeds.set(indexTopic(siteId), indexOf(siteId, o, [b]));
  world.ahead += 24 * HOUR + 6 * MIN;
  assert.deepEqual((await visit(siteId)).listed, [b], "past a day it is read first");
});

test("an edit the organiser signs in the browser replaces the kept list, even one read a moment before it", async () => {
  const o = organiser();
  const eventId = await event(o);
  const siteId = site(o, [eventId]);
  assert.deepEqual((await visit(siteId)).titles, ["First title"]);

  // The server's part of an edit comes first; a visitor in between still reads the version before.
  service.invalidateEventCache(eventId);
  assert.deepEqual((await visit(siteId)).titles, ["First title"]);

  const { status, json } = await save(o, (await signed(o, eventId, { title: "New date" })).body);
  assert.equal(status, 200, JSON.stringify(json));
  assert.deepEqual((await visit(siteId)).titles, ["New date"]);
});

test("a save by someone else, and a like, leave the list alone", async () => {
  const [o, other] = [organiser(), organiser()];
  const siteId = site(o, [await event(o)]);
  await visit(siteId);
  saved.organiserSaved(other.account.address.toLowerCase());
  await visit(siteId);
  assert.equal(reads(siteId), 1);

  const like = await signed(o, randomUUID(), { format: "woco.like.v1" });
  assert.equal((await save(o, like.body)).status, 200);
  await visit(siteId);
  assert.equal(reads(siteId), 1, "a like changes no event");
});

test("an event that does not say who made it fails nobody's save", async () => {
  const [o, other] = [organiser(), organiser()];
  for (const creatorAddress of [undefined, null, 5, {}]) {
    const odd = randomUUID(); // never created on this server, so there is no record to check its feed against
    const soc = await signed(o, odd, { creatorAddress });
    chunks.set(soc.address, soc.raw);
    const [bad, good] = [site(o, [odd]), site(other, [await event(other)])];
    assert.equal((await visit(bad)).titles?.length, 1, "it is on the page, so the list holds it");
    await visit(good);
    const mine = await signed(other, randomUUID(), {});
    assert.equal((await save(other, mine.body)).status, 200, `creatorAddress ${JSON.stringify(creatorAddress)}`);
    await visit(good);
    await visit(bad);
    assert.deepEqual([reads(good), reads(bad)], [2, 1], "the saver's list is read again, the odd one is left alone");
  }
});

test("a list being read when its organiser saves is not kept", async () => {
  const [o, other] = [organiser(), organiser()];
  const [siteId, otherSite] = [site(o, [await event(o)]), site(other, [await event(other)])];
  let release!: () => void;
  world.held = new Promise((r) => (release = r));
  const reading = [visit(siteId), visit(otherSite)];
  await until(() => reads(siteId) === 1 && reads(otherSite) === 1, "both reads under way");
  saved.organiserSaved(o.account.address.toLowerCase());
  release();
  world.held = null;
  await Promise.all(reading);
  await Promise.all([visit(siteId), visit(otherSite)]);
  assert.deepEqual([reads(siteId), reads(otherSite)], [2, 1]);
});

test("an event this server changes, or confirms on chain, drops the lists that show it and no other", async () => {
  const o = organiser();
  const [a, b] = [await event(o), await event(o)];
  const [withA, withB] = [site(o, [a]), site(o, [b])];
  await Promise.all([visit(withA), visit(withB)]);
  service.invalidateEventCache(a);
  await Promise.all([visit(withA), visit(withB)]);
  assert.deepEqual([reads(withA), reads(withB)], [2, 1]);
  service.primeEventCache(a, { eventId: a, title: "On sale", creatorAddress: o.account.address.toLowerCase(), creatorFeedSigner: o.signer.address.toLowerCase(), series: [] } as never);
  assert.deepEqual((await visit(withA)).titles, ["On sale"]);
  assert.deepEqual([reads(withA), reads(withB)], [3, 1]);
});

test("a save that names its event drops the lists that show it, and none of the organiser's others", async () => {
  const o = organiser();
  const [a, b] = [await event(o), await event(o)];
  const [withA, withB] = [site(o, [a]), site(o, [b])];
  await Promise.all([visit(withA), visit(withB)]);
  assert.equal((await save(o, (await signed(o, a, { title: "New date" })).body)).status, 200);
  assert.deepEqual((await visit(withA)).titles, ["New date"]);
  await visit(withB);
  assert.deepEqual([reads(withA), reads(withB)], [2, 1]);
});

test("a changed list is read again by itself, so the next visitor finds it ready", async () => {
  const o = organiser();
  const [a, b] = [await event(o), await event(o)];
  const siteId = site(o, [a]);
  await visit(siteId);
  rereads.setWaits(5);
  feeds.set(indexTopic(siteId), indexOf(siteId, o, [a, b]));
  list.siteEventsChanged(siteId);
  await until(() => reads(siteId) === 2, "a read no visitor asked for");
  assert.deepEqual((await visit(siteId)).listed, [a, b]);
  assert.equal(reads(siteId), 2, "the visitor's answer came from it");

  service.invalidateEventCache(a);
  await until(() => reads(siteId) === 3, "the same after an event changed");
  saved.organiserSaved(o.account.address.toLowerCase());
  await until(() => reads(siteId) === 4, "and after its organiser saved");
});

test("a passkey removed (a new key ring) drops the organiser's lists", async () => {
  const o = organiser();
  const siteId = site(o, [await event(o)]);
  await visit(siteId);
  await passkeyRemoved(o);
  await visit(siteId);
  assert.equal(reads(siteId), 2);
});

test("an event that cannot be read is left out, but never out of a whole list still kept", async () => {
  const o = organiser();
  const [a, b] = [await event(o), await event(o)];
  const siteId = site(o, [a, b]);
  const broken = [...chunks].find(([, raw]) => Buffer.from(raw).includes(b))![0];

  faulty.add(broken);
  const asked = Date.now();
  assert.equal((await visit(siteId)).titles?.length, 1, "the rest is shown");
  assert.ok(Date.now() - asked < 10_000, "tried once: the retries for one event took 13 s, and the whole list waited");
  await visit(siteId);
  assert.equal(reads(siteId), 1, "not read again for each visitor");
  faulty.clear();
  world.ahead = 6 * MIN;
  assert.equal((await visit(siteId)).titles?.length, 2, "after 5 minutes the visitor waits for a read, and is not shown it again");

  faulty.add(broken);
  chunks.delete([...chunks].find(([, raw]) => Buffer.from(raw).includes(a))![0]);
  world.ahead = 40 * MIN;
  const before = reads(siteId);
  assert.equal((await visit(siteId)).titles?.length, 2);
  await until(() => reads(siteId) === before + 1, "the read behind it");
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 50));
    assert.equal((await visit(siteId)).titles?.length, 2, "the whole list stays, also once that read has ended");
  }
});

test("a save's own read that misses an event is made again until it is whole: no visitor waits for that", async () => {
  const o = organiser();
  const [a, b] = [await event(o), await event(o)];
  const siteId = site(o, [a, b]);
  await visit(siteId);
  rereads.setWaits(5, [60]);
  const broken = [...chunks].find(([, raw]) => Buffer.from(raw).includes(b))![0];
  faulty.add(broken);
  saved.organiserSaved(o.account.address.toLowerCase());
  await until(() => reads(siteId) >= 3, "read again although nobody asked");
  assert.equal((await withoutSwarm(() => visit(siteId))).titles?.length, 1, "what there is meanwhile");
  faulty.clear();
  await until(async () => (await withoutSwarm(() => visit(siteId))).titles?.length === 2, "whole, with no visitor waiting");
  const done = reads(siteId);
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(reads(siteId), done, "and then left alone");
});

test("a published website whose list is not found is not looked for by every visitor, and never loses one it had", async () => {
  const o = organiser();
  const [empty, full] = [site(o, []), site(o, [await event(o)])];
  await publishedPages([empty, full].map((id) => ({ kind: "site", id, o, at: "2026-12-01T00:00:00.000Z" })));
  await visit(full);
  for (const siteId of [empty, full]) feeds.delete(indexTopic(siteId));
  await visit(empty);
  assert.deepEqual((await withoutSwarm(() => visit(empty))).listed, []);

  world.ahead = 6 * MIN;
  const before = reads(full);
  await visit(full);
  await until(() => reads(full) === before + 1, "the read behind it");
  await new Promise((r) => setTimeout(r, 100));
  assert.equal((await withoutSwarm(() => visit(full))).titles?.length, 1);
});

test("a published website's list that cannot be read is tried again by itself, a made-up one's is not", async () => {
  const o = organiser();
  const [siteId, madeUp] = [site(o, [await event(o)]), shared.newOwnedSiteId(o.account.address)];
  await publishedPages([{ kind: "site", id: siteId, o, at: "2026-12-01T00:00:00.000Z" }]);
  const page = feeds.get(indexTopic(siteId))!;
  for (const id of [siteId, madeUp]) feeds.set(indexTopic(id), "error");
  rereads.setWaits(5, [30]);
  for (const id of [siteId, madeUp]) assert.equal((await visit(id)).status, 503);
  const asked = reads(madeUp);
  await until(() => reads(siteId) > asked + 1, "tried again");
  feeds.set(indexTopic(siteId), page);
  await until(async () => (await withoutSwarm(() => visit(siteId)).catch(() => null))?.titles?.length === 1, "ready again");
  assert.equal(reads(madeUp), asked);
});

test("a deleted event is not a missing one: the list without it is kept as whole", async () => {
  const o = organiser();
  const [a, b] = [await event(o), await event(o)];
  const gone = await signed(o, b, { deleted: true });
  chunks.set(gone.address, gone.raw);
  const siteId = site(o, [a, b]);
  assert.equal((await visit(siteId)).titles?.length, 1);
  world.ahead = 20 * MIN;
  assert.equal((await withoutSwarm(() => visit(siteId))).titles?.length, 1, "answered from the kept list");
});

test("an event with nothing stored may only be late: the list without it is not kept as whole", async () => {
  const o = organiser();
  const [a, b] = [await event(o), await event(o)];
  const siteId = site(o, [a, b]);
  const [address, raw] = [...chunks].find(([, c]) => Buffer.from(c).includes(b))!;
  chunks.delete(address);
  assert.equal((await visit(siteId)).titles?.length, 1);
  chunks.set(address, raw);
  const { invalidateContentFeedVersion } = await import("../src/lib/swarm/soc-upload.js");
  invalidateContentFeedVersion(o.signer.address, shared.eventContentTopic(b)); // "nothing stored" is remembered 5 real seconds
  world.ahead = 6 * MIN;
  assert.equal((await visit(siteId)).titles?.length, 2, "the visitor waits for a read, and is not shown it again");
});

test("a list that cannot be read is an error, not kept; a site without events is an empty list", async () => {
  const o = organiser();
  const siteId = site(o, [await event(o)]);
  const page = feeds.get(indexTopic(siteId))!;
  feeds.set(indexTopic(siteId), "error");
  const bad = await visit(siteId);
  assert.deepEqual([bad.status, bad.ok], [503, false]);
  feeds.set(indexTopic(siteId), page);
  assert.equal((await visit(siteId)).listed?.length, 1);

  const none = site(o, []);
  assert.deepEqual([(await visit(none)).status, (await visit(none)).listed], [200, []]);
  assert.equal(reads(none), 1, "and it is kept");

  const never = shared.newOwnedSiteId(o.account.address);
  assert.deepEqual([(await visit(never)).status, (await visit(never)).listed], [200, []]);
  assert.equal(reads(never), 2, "one never published is not");
});

test("the published websites are read, the latest first, and event pages are not", async () => {
  const o = organiser();
  const [older, newer] = [site(o, [await event(o)]), site(o, [await event(o)])];
  const names = await publishedPages([
    { kind: "site", id: older, o, at: "2026-12-01T00:00:00.000Z" },
    { kind: "site", id: newer, o, at: "2026-12-02T00:00:00.000Z" },
    { kind: "event", id: randomUUID(), o, at: "2026-12-03T00:00:00.000Z" },
  ]);
  assert.deepEqual(names.publishedIds("site"), [newer, older]);
  assert.equal(await list.refreshSiteEventsLists(), 2);
  await withoutSwarm(async () => {
    assert.deepEqual([(await visit(older)).titles?.length, (await visit(newer)).titles?.length], [1, 1]);
  });
  assert.equal(await list.refreshSiteEventsLists(), 2);
  assert.deepEqual([reads(older), reads(newer)], [2, 2], "read again although both were kept");
});
