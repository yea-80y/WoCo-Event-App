/**
 * Which of an organiser's published pages no longer say what their events say
 * (`lib/site/pages-behind.ts`), through the real route: any change of an event a page shows makes
 * it one, nothing else does, and what cannot be read is never taken for a change.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { PageBehind, PagesBehind, Site, SiteEventAnswer, SiteEventCopies, SiteEventEntry } from "@woco/shared";
import { mantarayNodeAddress } from "@woco/shared/swarm/mantaray";
import { app, chunks, event, faulty, feeds, indexOf, indexTopic, list, organiser, publishedPages, save, saved, send, shared, signed, topicHex, type Organiser } from "./helpers/kept-pages.js";

const GIG = { title: "Friday Gig", description: "Long text", startDate: "2030-08-01T19:00:00.000Z", endDate: "2030-08-01T23:00:00.000Z", location: "The Lock Tavern" };
const PUBLISHED_AT = Date.parse("2027-01-01T00:00:00.000Z");

type Behind = { sites: string[]; events: { eventId: string; label?: string }[]; unsure: boolean };
type Page = Parameters<typeof publishedPages>[0][number];

async function ask(o: Organiser): Promise<PagesBehind> {
  const { status, json } = await send(o, "/api/sites/mine/behind", null, "GET");
  assert.equal(status, 200, JSON.stringify(json));
  return (json as { data: PagesBehind }).data;
}
/** Which pages, without what each wants and is called. */
async function behind(o: Organiser): Promise<Behind> {
  const { pages, unsure } = await ask(o);
  const ofKind = (kind: PageBehind["kind"]) => pages.filter((p) => p.kind === kind);
  return { sites: ofKind("site").map((p) => p.id), events: ofKind("event").map((p) => ({ eventId: p.id, ...(p.label ? { label: p.label } : {}) })), unsure };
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
  return { kind: "site", id: siteId, o, at: "2027-01-01T00:00:00.000Z", words: siteWords(settings, sent) };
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

test("an event that has started since the publish puts a website behind when one of its lists shows other events for it, or in another order", async () => {
  const o = organiser();
  const START = { startDate: "2026-02-01T19:00:00.000Z", endDate: "2026-02-01T23:00:00.000Z" };
  const [over, later] = [await gig(o, START), await gig(o)];
  const before = { at: Date.parse("2026-01-01T00:00:00.000Z") };
  const listing = (grid: object) => ({ ...before, pages: [{ sections: [{ id: "g", type: "eventsGrid", ...grid }] }] });
  const upcoming = await publish(o, [over], before);
  const nextOne = await publish(o, [over, later], listing({ mode: "upcoming", max: 1 }));
  const byDate = await publish(o, [over, later], listing({ mode: "all" }));
  const chosen = await publish(o, [over, later], listing({ mode: "all", sortMode: "manual" }));
  const oneOnly = await publish(o, [over], { ...before, pages: [{ sections: [{ id: "f", type: "featuredEvent", eventId: over }] }] });
  await publishedPages([upcoming, nextOne, byDate, chosen, oneOnly]);
  assert.deepEqual((await behind(o)).sites.sort(), [upcoming.id, nextOne.id, byDate.id].sort(), "off the list of what is on, the next one in its place, and no longer first");

  const again = await Promise.all([upcoming, nextOne, byDate].map((p) => publishAgain(o, p.id, Date.now())));
  await publishedPages([...again, chosen, oneOnly]);
  assert.deepEqual(await behind(o), NONE);
  await change(o, over, { ...START, title: "Renamed" });
  assert.equal((await behind(o)).sites.length, 5, "it still has a page on each, so its words count");
});

test("events sold elsewhere count by their place: one that is over leaves the list too", async () => {
  const o = organiser();
  const eventId = await gig(o);
  const siteId = shared.newOwnedSiteId(o.account.address);
  feeds.set(indexTopic(siteId), indexOf(siteId, o, [eventId]));
  const outsideEvents = [{ title: "Elsewhere", href: "https://example.com/e", starts: "2026-02-01T19:00", place: "Hall" }];
  feeds.set(topicHex(shared.siteConfigTopic(siteId)), { siteId, ownerAddress: o.account.address.toLowerCase(), pages: LISTS_ALL, outsideEvents });
  assert.equal(shared.outsideCards({ outsideEvents } as never).length, 1, "one that can be shown");
  await publishedPages([await publishAgain(o, siteId, Date.parse("2026-01-01T00:00:00.000Z"))]);
  assert.deepEqual((await behind(o)).sites, [siteId]);
  await publishedPages([await publishAgain(o, siteId, Date.now())]);
  assert.deepEqual(await behind(o), NONE);
});

test("the marks themselves are fixed: another way to make them is another number", async () => {
  const { siteWords, eventPageWords, saysWhat } = await import("../src/lib/site/page-words.js");
  const [A, B] = ["aaaaaaaa-2222-4333-8444-555555555555", "bbbbbbbb-2222-4333-8444-555555555555"];
  const head = (title: string, startDate: string, when = "In words") => ({
    title, imageHash: "ab".repeat(32), description: "About it",
    event: { startDate, when, location: "Hall", price: "£5.50", series: [{ seriesId: "s1", name: "Entry", price: "£5.50", fee: "£0.50", supply: 50 }] },
  });
  const site = { pages: [{ sections: [{ id: "g", type: "eventsGrid", mode: "upcoming" }] }] } as never;
  const copies = (when?: string) => ({ at: PUBLISHED_AT, events: [
    { eventId: A, featured: true, head: head("Friday Gig", "2027-02-01T19:00:00.000Z", when) }, { eventId: B, head: head("Last year's", "2026-02-01T19:00:00.000Z") },
  ] }) as SiteEventCopies;
  // Every page of every organiser goes out again at once if these change and `MADE_AS` does not.
  assert.equal(siteWords(site, copies()), "w1:f9f8129bba0885921f4181b56c594ee7");
  assert.equal(eventPageWords(head("Friday Gig", "2027-02-01T19:00:00.000Z")), "w1:33db3a00783a70157d625c7f3e5020bc");
  assert.equal(siteWords(site, copies("In other words, from another Node.js")), siteWords(site, copies()), "the same day");
  assert.deepEqual(["", "w1:00", "w2:00", "00", undefined].map(saysWhat), [true, true, false, false, false]);

  const o = organiser();
  const page = await publish(o, [await gig(o)]);
  for (const [words, sites] of [["w1:00", [page.id]], ["", [page.id]], ["w0:00", []], [undefined, []]] as const) {
    await publishedPages([{ ...page, words }]);
    assert.deepEqual(await behind(o), { ...NONE, sites }, `${words}: one made another way says nothing`);
  }
});

test("each page is named, with what it wants: the same until something else changes", async () => {
  const o = organiser();
  const eventId = await gig(o, { subEnsLabel: "gig" });
  const site = await publish(o, [eventId]);
  const settings = topicHex(shared.siteConfigTopic(site.id));
  feeds.set(settings, { ...(feeds.get(settings) as object), theme: { brandName: "The Lock Tavern" } });
  await publishedPages([site, await publishPage(o, eventId)]);
  await change(o, eventId, { subEnsLabel: "gig", title: "Friday Gig (late)" });
  const first = (await ask(o)).pages.sort((a, b) => b.kind.localeCompare(a.kind));
  assert.deepEqual(first.map(({ wants: _, ...p }) => p), [
    { kind: "site", id: site.id, name: "The Lock Tavern" }, { kind: "event", id: eventId, name: "Friday Gig (late)", label: "gig" },
  ]);
  assert.deepEqual((await ask(o)).pages.sort((a, b) => b.kind.localeCompare(a.kind)), first);
  await change(o, eventId, { subEnsLabel: "gig", title: "Friday Gig (later)" });
  const wants = new Map((await ask(o)).pages.map((p) => [p.id, p.wants]));
  for (const p of first) assert.notEqual(wants.get(p.id), p.wants);
  assert.equal(wants.get(site.id), (await publishAgain(o, site.id, Date.now())).words, "the mark its next publish leaves");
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
  const lists = [{ sections: Array.from({ length: shared.SITE_EVENT_LISTS_MAX + 1 }, (_, i) => ({ id: `g${i}`, type: "eventsGrid", mode: "all" })) }];
  feeds.set(topic, { ...settings, pages: lists });
  assert.deepEqual(await behind(o), { ...NONE, unsure: true }, "more lists than a publish takes");
  feeds.set(topic, settings);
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
  await publishedPages([{ ...(await publishPage(o, eventId)), words: "w1:00" }]);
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
  const [site, down, old, moved] = [await publish(o, [mine]), await publish(o, [mine]), await publish(o, [mine]), await publish(o, [mine])];
  const stale = "w1:00";
  const store = await import("../src/lib/takedown/store.js");
  assert.ok(store.recordTakedown({ kind: "site", id: down.id, reason: "scam", by: "op" }).ok);
  await publishedPages([
    { ...site, words: stale, at: "2026-12-01T00:00:00.000Z" }, site, // the same website, published again under new keys
    { ...down, words: stale },
    { ...old, words: undefined }, // published before words were kept
    { ...moved, words: stale, at: "2026-12-01T00:00:00.000Z" }, { ...moved, words: undefined }, // nor does its older record speak for it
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
  const { updateStored } = await import("../src/lib/site/page-signed.js");
  const { beginDeploy, updateAddress } = await import("../src/lib/site/deploy-guard.js");
  const { signSoc } = await import("../../web/src/lib/swarm/soc-sign.js");
  const o = organiser();
  const [eventId, names] = [await gig(o), await publishedPages([])];
  const { words } = await publishPage(o, eventId);
  const manifest = "ef".repeat(32);
  const updateOf = (index: number) => ({ owner: o.signer.address, topic: "a-page", index });
  /** A build whose root node is one byte over and over, handed to the browser to sign. */
  const deploy = (index: number) => {
    const latestRef = mantarayNodeAddress(new Uint8Array(64).fill(index + 1));
    assert.ok(names.recordNameTarget(manifest, { kind: "event", id: eventId, owner: o.account.address, latestRef, words: "" }));
    beginDeploy(`page:${index}`)!({ ...updateOf(index), build: { manifest, latestRef, words: words!, dest: "etherna" } });
  };
  const store = (index: number, build = index) => {
    const soc = signSoc({ signerPrivKey: o.signer.privateKey, identifier: shared.beeFeedUpdateIdentifier("a-page", index), payload: new Uint8Array(64).fill(build + 1) });
    const address = updateAddress(updateOf(index));
    chunks.set(address, Buffer.from([soc.identifier, soc.signature, soc.span, soc.payload].map((h) => h.replace(/^0x/, "")).join(""), "hex"));
    updateStored(address);
  };
  const BEHIND = { ...NONE, events: [{ eventId }] };
  deploy(0);
  assert.deepEqual(await behind(o), BEHIND);
  deploy(1);
  store(0);
  store(7);
  assert.deepEqual(await behind(o), BEHIND, "the first build's signature says nothing of the second");
  store(1);
  assert.deepEqual(await behind(o), NONE, "asked while it is still being read back, the answer waits for it");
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
