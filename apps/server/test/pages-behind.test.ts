/**
 * Which of an organiser's published pages no longer say what their events say
 * (`lib/site/pages-behind.ts`), through the real route: any change of an event a page shows makes
 * it one, nothing else does, and what cannot be read is never taken for a change.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { Site, SiteEventAnswer, SiteEventEntry } from "@woco/shared";
import { app, chunks, event, faulty, feeds, indexOf, indexTopic, list, organiser, publishedPages, save, saved, send, shared, signed, topicHex, type Organiser } from "./helpers/kept-pages.js";

const GIG = { title: "Friday Gig", description: "Long text", startDate: "2030-08-01T19:00:00.000Z", endDate: "2030-08-01T23:00:00.000Z", location: "The Lock Tavern" };
const PUBLISHED_AT = Date.parse("2027-01-01T00:00:00.000Z");

type Behind = { sites: string[]; events: { eventId: string; label?: string }[]; unsure: boolean };
type Page = Parameters<typeof publishedPages>[0][number];

async function behind(o: Organiser): Promise<Behind> {
  const { status, json } = await send(o, "/api/sites/mine/behind", null, "GET");
  assert.equal(status, 200, JSON.stringify(json));
  return (json as { data: Behind }).data;
}
const NONE: Behind = { sites: [], events: [], unsure: false };

async function change(o: Organiser, eventId: string, to: Record<string, unknown>) {
  assert.equal((await save(o, (await signed(o, eventId, { ...GIG, ...to })).body)).status, 200);
}
async function gig(o: Organiser, to: Record<string, unknown> = {}): Promise<string> {
  const eventId = await event(o);
  await change(o, eventId, to);
  return eventId;
}

const LISTS_ALL = [{ sections: [{ id: "g", type: "eventsGrid", mode: "upcoming" }] }];
/** As its organiser's browser publishes a website: from its settings and the list the server gives, and what the events on it say. */
async function publishAgain(o: Organiser, siteId: string, at = PUBLISHED_AT): Promise<Page> {
  const { siteWords } = await import("../src/lib/site/page-words.js");
  const settings = feeds.get(topicHex(shared.siteConfigTopic(siteId))) as unknown as Site;
  const listed = ((await (await app.request(`/api/sites/${siteId}/events`)).json()) as { data: { events: SiteEventEntry[] } }).data.events;
  const eventIds = [...new Set([...listed.map((e) => e.eventId), ...Object.keys(settings.eventNames ?? {})])];
  const { json } = await send(o, "/api/sites/event-copies", { eventIds });
  const plan = shared.planSiteEvents({ site: settings, events: listed, answers: (json as { data: { answers: SiteEventAnswer[] } }).data.answers, at });
  feeds.set(topicHex(shared.siteConfigTopic(siteId)), { ...settings, eventNames: plan.names });
  const sent = shared.parseSiteEventCopies(JSON.parse(JSON.stringify(plan.copies)))!;
  assert.ok(sent, "what a browser sends");
  return { kind: "site", id: siteId, o, at: "2027-01-01T00:00:00.000Z", words: siteWords(sent) };
}
async function publish(o: Organiser, eventIds: string[], { pages = LISTS_ALL as unknown[], at = PUBLISHED_AT } = {}): Promise<Page> {
  const siteId = shared.newOwnedSiteId(o.account.address);
  feeds.set(indexTopic(siteId), indexOf(siteId, o, eventIds));
  feeds.set(topicHex(shared.siteConfigTopic(siteId)), { siteId, ownerAddress: o.account.address.toLowerCase(), pages });
  return publishAgain(o, siteId, at);
}
async function publishPage(o: Organiser, eventId: string): Promise<Page> {
  const { eventPageWords } = await import("../src/lib/site/page-words.js");
  const { json } = await send(o, `/api/site/${eventId}/page-config?apiUrl=x&head=2&details=1`, null, "GET");
  return { kind: "event", id: eventId, o, at: "2027-01-01T00:00:00.000Z", words: eventPageWords((json as { data: { head: never } }).data.head) };
}

test("a website is behind once an event it shows says something else, and only then", async () => {
  const o = organiser();
  const [shown, other] = [await gig(o), await gig(o, { title: "Another" })];
  const [both, second] = [await publish(o, [shown, other]), await publish(o, [other])];
  await publishedPages([both, second]);
  assert.deepEqual(await behind(o), NONE);

  await change(o, shown, { orderFields: [{ id: "a", label: "Your size" }] });
  assert.deepEqual(await behind(o), NONE, "a change no page shows");
  for (const to of [{ title: "Friday Gig (late)" }, { startDate: "2030-08-01T20:00:00.000Z" }, { location: "Elsewhere" }, { description: "Other text" }, { imageHash: "ab".repeat(32) }]) {
    await change(o, shown, to);
    assert.deepEqual(await behind(o), { ...NONE, sites: [both.id] }, JSON.stringify(to));
  }
  await change(o, shown, {});
  assert.deepEqual(await behind(o), NONE, "changed back");
});

test("a cancelled, deleted or taken down event puts a website behind until it is published again", async () => {
  const o = organiser();
  const { recordCancellation } = await import("../src/lib/event/cancellations.js");
  const store = await import("../src/lib/takedown/store.js");
  const how: Record<string, (id: string) => Promise<unknown> | unknown> = {
    cancelled: (eventId) => assert.ok(recordCancellation({ eventId, by: o.account.address, feeReturned: false })),
    deleted: (eventId) => change(o, eventId, { deleted: true }),
    "taken down": (id) => assert.ok(store.recordTakedown({ kind: "event", id, reason: "scam", by: "op" }).ok),
  };
  for (const [what, happens] of Object.entries(how)) {
    const eventId = await gig(o);
    const site = await publish(o, [eventId, await gig(o, { title: "Stays" })]);
    await publishedPages([site]);
    assert.deepEqual(await behind(o), NONE, what);
    await happens(eventId);
    assert.deepEqual(await behind(o), { ...NONE, sites: [site.id] }, what);
    await publishedPages([await publishAgain(o, site.id)]);
    assert.deepEqual(await behind(o), NONE, `${what}, published again`);
  }
});

test("putting an event on a website, taking one off or giving it the front place puts it behind; one no page shows does not", async () => {
  const o = organiser();
  const [a, b] = [await gig(o), await gig(o, { title: "Second" })];
  const site = await publish(o, [a]);
  const onlyOne = await publish(o, [a], { pages: [{ sections: [{ id: "f", type: "featuredEvent", eventId: a }] }] });
  await publishedPages([site, onlyOne]);
  const put = (id: string, ids: string[], first = false) => {
    const index = indexOf(id, o, ids);
    if (first) index.events[0]!.featured = true;
    feeds.set(indexTopic(id), index);
    list.siteEventsChanged(id);
  };
  for (const { id } of [site, onlyOne]) put(id, [a, b]);
  assert.deepEqual(await behind(o), { ...NONE, sites: [site.id] }, "the other website has one place, for the first event");
  for (const { id } of [site, onlyOne]) put(id, [a]);
  assert.deepEqual(await behind(o), NONE);
  put(site.id, []);
  assert.deepEqual((await behind(o)).sites, [site.id]);
  put(site.id, [a], true);
  assert.deepEqual((await behind(o)).sites, [site.id]);
});

test("an event that has finished since the publish puts a website behind only when its lists show another one for it", async () => {
  const o = organiser();
  const over = await gig(o, { startDate: "2026-02-01T19:00:00.000Z", endDate: "2026-02-01T23:00:00.000Z" });
  const before = { at: Date.parse("2026-01-01T00:00:00.000Z") };
  const site = await publish(o, [over], before);
  const nextOne = await publish(o, [over, await gig(o)], { ...before, pages: [{ sections: [{ id: "g", type: "eventsGrid", mode: "upcoming", max: 1 }] }] });
  await publishedPages([site, nextOne]);
  assert.deepEqual(await behind(o), { ...NONE, sites: [nextOne.id] }, "the next one is on it now, with no page of its own");
  await publishedPages([site, await publishAgain(o, nextOne.id, Date.now())]);
  assert.deepEqual(await behind(o), NONE);
  await change(o, over, { startDate: "2026-02-01T19:00:00.000Z", endDate: "2026-02-01T23:00:00.000Z", title: "Renamed" });
  assert.deepEqual((await behind(o)).sites.sort(), [site.id, nextOne.id].sort(), "it has a page on both, so its words count");
});

test("what cannot be read just now is never taken for a change", async () => {
  const o = organiser();
  const eventId = await gig(o);
  const site = await publish(o, [eventId]);
  const page = await publishPage(o, eventId);
  await publishedPages([site, page]);
  assert.deepEqual(await behind(o), NONE);
  const UNSURE = { ...NONE, unsure: true };

  const soc = await signed(o, eventId, { ...GIG, title: "Renamed" });
  chunks.set(soc.address, soc.raw);
  faulty.add(soc.address);
  saved.organiserSaved(o.account.address.toLowerCase());
  assert.deepEqual(await behind(o), UNSURE, "the event: only the version before could be read");
  faulty.clear();
  saved.organiserSaved(o.account.address.toLowerCase());
  assert.deepEqual(await behind(o), { sites: [site.id], events: [{ eventId }], unsure: false });

  await change(o, eventId, {});
  await publishedPages([site]);
  const index = feeds.get(indexTopic(site.id))!;
  for (const broken of [undefined, "error"] as const) {
    if (broken) feeds.set(indexTopic(site.id), broken);
    else feeds.delete(indexTopic(site.id));
    list.siteEventsChanged(site.id);
    assert.deepEqual(await behind(o), UNSURE, `its list of events: ${broken ?? "not found, though a publish writes one"}`);
  }
  feeds.set(indexTopic(site.id), index);
  list.siteEventsChanged(site.id);
  const settings = topicHex(shared.siteConfigTopic(site.id));
  const kept = feeds.get(settings)!;
  feeds.set(settings, "error");
  assert.deepEqual(await behind(o), UNSURE, "its settings");
  feeds.set(settings, kept);
  assert.deepEqual(await behind(o), NONE);
});

test("settings that name no end of events are read no further than a publish asks, and one account's questions wait for each other", async () => {
  const o = organiser();
  const site = await publish(o, [await gig(o)]);
  await publishedPages([site]);
  const topic = topicHex(shared.siteConfigTopic(site.id));
  const settings = feeds.get(topic) as Record<string, unknown>;
  const { siteEventIds, SITE_EVENTS_MAX } = shared;
  const many = Object.fromEntries(Array.from({ length: 5_000 }, (_, i) => [`${i.toString(16).padStart(8, "0")}-0000-4000-8000-000000000000`, ""]));
  assert.equal(siteEventIds({ eventNames: many }, []).length, SITE_EVENTS_MAX);
  feeds.set(topic, { ...settings, eventNames: { "../../etc": "x" } });
  assert.deepEqual(await behind(o), { ...NONE, unsure: true });
  feeds.set(topic, settings);
  assert.deepEqual(await Promise.all([behind(o), behind(o)]), [NONE, NONE]);
  const src = readFileSync(new URL("../src/lib/site/pages-behind.ts", import.meta.url), "utf8");
  assert.match(src, /siteEventAnswers\(ids, owner\)/);
  assert.match(src, /const ids = siteEventIds\(/, "the ceiling is the publish's own");
  assert.match(src, /pagesBehind = \(owner: string\).*=> oneAtATime\(owner\.toLowerCase\(\)/);
});

test("an event page is behind once its event says something else, and is named with its WoCo name", async () => {
  const o = organiser();
  const [changed, same, deleted] = [await gig(o, { subEnsLabel: "gig" }), await gig(o), await gig(o)];
  await publishedPages([await publishPage(o, changed), await publishPage(o, same), await publishPage(o, deleted)]);
  assert.deepEqual(await behind(o), NONE);
  await change(o, changed, { subEnsLabel: "gig", location: "Elsewhere" });
  await change(o, deleted, { deleted: true });
  const { events, ...rest } = await behind(o);
  assert.deepEqual(rest, { sites: [], unsure: false });
  assert.deepEqual(events.sort((a, b) => (a.label ? -1 : 1)), [{ eventId: changed, label: "gig" }, { eventId: deleted }]);

  // Cancelled where its organiser's own signature of it never arrived: the page still has to say so.
  const { recordCancellation } = await import("../src/lib/event/cancellations.js");
  await publishedPages([await publishPage(o, same)]);
  assert.ok(recordCancellation({ eventId: same, by: o.account.address, feeReturned: false }));
  assert.deepEqual(await behind(o), { ...NONE, events: [{ eventId: same }] });
  await publishedPages([await publishPage(o, same)]);
  assert.deepEqual(await behind(o), NONE);
});

test("an event's page read only in part is not taken for a changed one; one account can ask so often and no more", async () => {
  const o = organiser();
  const eventId = await gig(o);
  await publishedPages([{ ...(await publishPage(o, eventId)), words: "00" }]);
  assert.deepEqual(await behind(o), { ...NONE, events: [{ eventId }] });
  const soc = await signed(o, eventId, { ...GIG, title: "Renamed" });
  chunks.set(soc.address, soc.raw);
  faulty.add(soc.address);
  saved.organiserSaved(o.account.address.toLowerCase());
  assert.deepEqual(await behind(o), { ...NONE, unsure: true });
  faulty.clear();
  saved.organiserSaved(o.account.address.toLowerCase());

  const other = organiser();
  await publishedPages([]);
  const answers: number[] = [];
  for (let i = 0; i < 21; i++) answers.push((await send(other, "/api/sites/mine/behind", null, "GET")).status);
  assert.deepEqual(answers, [...Array(20).fill(200), 429]);
  assert.deepEqual(await behind(o), NONE, "each account has its own count");
});

test("only the asker's own pages, by their last publish, and never one WoCo took down", async () => {
  const [o, other] = [organiser(), organiser()];
  const mine = await gig(o);
  const theirs = await gig(other);
  const [site, down, old] = [await publish(o, [mine]), await publish(o, [mine]), await publish(o, [mine])];
  const stale = "00";
  const store = await import("../src/lib/takedown/store.js");
  assert.ok(store.recordTakedown({ kind: "site", id: down.id, reason: "scam", by: "op" }).ok);
  await publishedPages([
    { ...site, words: stale, at: "2026-12-01T00:00:00.000Z" }, site, // the same website, published again under new keys
    { ...down, words: stale },
    { ...old, words: undefined }, // published before words were kept
    { ...(await publish(other, [theirs])), words: stale },
  ]);
  assert.deepEqual(await behind(o), NONE);
  assert.equal((await behind(other)).sites.length, 1);
  assert.equal((await app.request("/api/sites/mine/behind")).status, 401);
});

test("the words a page was published with outlive a restart, and are the last publish's", async () => {
  const names = await publishedPages([]);
  const owner = `0x${"ab".repeat(20)}`;
  const record = (latestRef: string, words?: string) =>
    assert.ok(names.recordNameTarget("ee".repeat(32), { kind: "site", id: "s", owner, latestRef: latestRef.repeat(32), words }));
  const kept = () => (names.__resetNameTargetsForTest(), names.nameTargetFor("ee".repeat(32))?.words);
  for (const [ref, words] of [["01", "a"], ["02", "b"], ["03", ""]] as const) {
    record(ref, words);
    assert.equal(kept(), words, "not signed for yet (none) is not the same as nobody can say");
  }
  record("04");
  assert.equal(kept(), undefined, "a publish that did not say has none, never the one before's");
});

test("a publish its organiser has not signed for is behind; only its own signature ends that, and only for the last build", async () => {
  const { onceSigned, updateStored } = await import("../src/lib/site/page-words.js");
  const { calculateSocAddress, beeFeedUpdateIdentifier } = shared;
  const o = organiser();
  const [eventId, names] = [await gig(o), await publishedPages([])];
  const page = await publishPage(o, eventId);
  const manifest = "ef".repeat(32);
  const owner = `0x${"5e".repeat(20)}`;
  const addressOf = (index: number) =>
    Buffer.from(calculateSocAddress(beeFeedUpdateIdentifier("a-page", index), new Uint8Array(20).fill(0x5e))).toString("hex");
  const deploy = (index: number, latestRef: string) => {
    const words = onceSigned(page.words!, { owner, topic: "a-page", index }, { manifest, latestRef });
    assert.ok(names.recordNameTarget(manifest, { kind: "event", id: eventId, owner: o.account.address, latestRef, words }));
  };
  const BEHIND = { ...NONE, events: [{ eventId }] };
  deploy(0, "01".repeat(32));
  assert.deepEqual(await behind(o), BEHIND);
  deploy(1, "02".repeat(32));
  updateStored(addressOf(0));
  updateStored(addressOf(7));
  assert.deepEqual(await behind(o), BEHIND, "the first build's signature says nothing of the second");
  updateStored(addressOf(1));
  assert.deepEqual(await behind(o), NONE);
});

test("a page published again by itself is never built on a read that is not certain", async () => {
  const o = organiser();
  const eventId = await gig(o);
  const config = async (more: string) => {
    const { status, json } = await send(o, `/api/site/${eventId}/page-config?apiUrl=x&head=2&details=1${more}`, null, "GET");
    return [status, (json as { data?: { head: { title: string } } }).data?.head.title];
  };
  assert.deepEqual(await config("&sure=1"), [200, "Friday Gig"]);
  const soc = await signed(o, eventId, { ...GIG, title: "Renamed" });
  chunks.set(soc.address, soc.raw);
  faulty.add(soc.address);
  saved.organiserSaved(o.account.address.toLowerCase());
  assert.deepEqual(await config("&sure=1"), [503, undefined]);
  faulty.clear();
  saved.organiserSaved(o.account.address.toLowerCase());
  assert.deepEqual(await config("&sure=1"), [200, "Renamed"]);
});
