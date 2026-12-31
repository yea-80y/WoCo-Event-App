/** What a publish of a website does with the server's answers about its events (api/site-events.ts): all of them, or no publish. */
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Site, SiteEventAnswer } from "@woco/shared";
import { readSiteEvents, withPublishedNames } from "../src/lib/api/site-events.js";

const [A, B] = ["1a2b3c40-0000-4000-8000-000000000001", "1a2b3c41-0000-4000-8000-000000000001"];
const NOW = Date.parse("2027-01-10T12:00:00.000Z");
const site = { pages: [{ slug: "/", title: "", sections: [{ id: "g", type: "eventsGrid", mode: "all" }] }], eventNames: { [A]: "summer-party" } } as unknown as Site;
const events = [A, B].map((eventId) => ({ eventId, addedAt: 1 }));
const head = (title: string) => ({ title, event: { startDate: "2027-02-01T19:00:00.000Z", when: "Monday", series: [] } }) as never;
const says = (...answers: SiteEventAnswer[]) => async () => ({ ok: true, data: { at: NOW, answers } });

test("every event on the site, and every one with a page, is asked about once", async () => {
  let asked: string[] = [];
  const read = await readSiteEvents(site, events, async (ids) => { asked = ids; return says({ eventId: A, head: head("New name") }, { eventId: B, head: head("Quiz") })(); });
  assert.deepEqual(asked, [A, B]);
  assert.deepEqual(read.data?.names, { [A]: "summer-party", [B]: "quiz" });
  const none = await readSiteEvents({ ...site, eventNames: undefined }, [], () => assert.fail("a site with no events asks nothing"));
  assert.deepEqual(none.data?.copies.events, []);
});

test("one event that could not be read stops the publish, by name: going on would take its page down", async () => {
  const read = await readSiteEvents(site, events, says({ eventId: A, unread: true }, { eventId: B, head: head("Quiz") }));
  assert.equal(read.ok, false);
  assert.deepEqual([read.data?.names, read.data?.copies.events.map((e) => e.eventId)], [{ [A]: "summer-party", [B]: "quiz" }, [B]], "what a publish without it would be");
  assert.match(read.error!, /"summer-party".*nothing was published - try again/);
  assert.match((await readSiteEvents(site, events, says({ eventId: A, head: head("x") }, { eventId: B, unread: true }))).error!, /one of this website's events/, "never published, it has no words yet");
  assert.equal((await readSiteEvents(site, events, says({ eventId: B, head: head("Quiz") }))).ok, true, "one that can have no page stops nothing");
});

test("an address given by a publish this copy never saw is kept, words and all", async () => {
  const published = (eventNames?: Record<string, string>) => async () => ({ status: "found", scanClean: true, version: 3, value: { ...site, theme: "older", eventNames } }) as never;
  const merged = await withPublishedNames({ ...site, eventNames: { [A]: "old-words", x: "mine" } }, "0x1", published({ [A]: "summer-party", [B]: "quiz" }));
  assert.deepEqual(merged, { ...site, eventNames: { [A]: "summer-party", [B]: "quiz", x: "mine" } }, "the published words win, and nothing else of that publish is taken");
  assert.deepEqual((await withPublishedNames(site, "0x1", published(undefined))).eventNames, site.eventNames);
  assert.equal(await withPublishedNames(site, "0x1", async () => ({ status: "absent" }) as never), site, "nothing published under this key: nothing to keep");
});

test("addresses that could not be read for certain stop the publish: an event would change its address in silence", async () => {
  const found = { status: "found", version: 3, value: { ...site, eventNames: { [B]: "quiz" } } };
  for (const read of [{ status: "unavailable", reason: "timeout" }, { ...found, scanClean: false }]) {
    await assert.rejects(withPublishedNames(site, "0x1", async () => read as never), /Could not check the addresses.*nothing was published - try again/);
  }
});

test("a refusal is passed on as it is; a gateway's error page is not", async () => {
  const no = (status: number, error: string, code?: string) => readSiteEvents(site, events, async () => ({ ok: false, status, error, code }));
  assert.deepEqual([(await no(403, "Verify first", "STRIPE_VERIFICATION_REQUIRED")).error, (await no(403, "x", "STRIPE_VERIFICATION_REQUIRED")).code], ["Verify first", "STRIPE_VERIFICATION_REQUIRED"]);
  assert.equal((await no(429, "Too many tries")).error, "Too many tries");
  assert.equal((await no(524, "HTTP 524: <html>")).error, "Could not read this website's events - try again in a minute.");
});
