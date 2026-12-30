/**
 * A site's lists of events: the kept one or the published one at once, the live one after it, and
 * the published one alone when our server says nothing (site-cards.ts).
 * MUTATION: draw the published list after the live one, ask the server once per list, call an
 * empty site's list an error, or read the published list where the site has none.
 */
import assert from "node:assert/strict";
import test, { beforeEach } from "node:test";
import { cacheKey, cacheSet } from "../src/lib/cache/cache.js";
import { publishedEventFile } from "../src/lib/components/site/event-shown.js";

const A = "1a2b3c4d-0000-4000-8000-000000000001";
const B = "9f8e7d6c-0000-4000-8000-000000000002";
const API = "https://api.test";
const ROOT = `https://gateway.woco-net.com/bzz/${"ab".repeat(32)}/`;
const live = (eventId: string, title: string) => ({ eventId, title, startDate: "2027-01-01T19:00:00.000Z", series: [], description: "x" });
const full = (...events: ReturnType<typeof live>[]) => ({ index: { events: events.map(({ eventId }) => ({ eventId })) }, events });

const stored = new Map<string, string>();
Object.assign(globalThis, { localStorage: { getItem: (k: string) => stored.get(k) ?? null, setItem: (k: string, v: string) => void stored.set(k, v), removeItem: (k: string) => void stored.delete(k) } });

type Reply = { after?: number; body?: unknown; text?: string; fails?: boolean };
let asked: string[] = [];
let n = 0;
/** A module of its own for each site opened: a page remembers the list it was published with. */
async function site({ file, api, eventNames = { [A]: "gig" } }: { file?: Reply; api: Reply; eventNames?: object | null }) {
  asked = [];
  Object.assign(globalThis, {
    window: { location: new URL(`${ROOT}events/gig-1a2b3c4d`), SITE_CONFIG: { site: { siteId: "s", pages: [], eventNames } } },
    document: { querySelector: () => ({ content: "/" }) },
    fetch: async (url: string) => {
      asked.push(url);
      const r = url.startsWith(API) ? api : file ?? { fails: true };
      await new Promise((done) => setTimeout(done, r.after ?? 0));
      if (r.fails) throw new TypeError("no answer");
      return { ok: true, json: async () => r.body, text: async () => r.text ?? "" };
    },
  });
  const { drawCards } = await import(`../src/lib/components/site/site-cards.js?${++n}`) as typeof import("../src/lib/components/site/site-cards.js");
  const drawn: string[][] = [];
  const draw = () => drawCards("s", API, (cards) => void drawn.push(cards.map((c) => c.title)));
  return { drawn, draw };
}
beforeEach(() => stored.clear());

test("the list the site was published with shows first, and the live one takes its place", async () => {
  const { drawn, draw } = await site({ file: { body: [{ eventId: A, title: "Then" }] }, api: { after: 30, body: { ok: true, data: full(live(B, "Now"), live(A, "Then")) } } });
  assert.equal(await draw(), true);
  assert.deepEqual(drawn, [["Then"], ["Now", "Then"]], "in the organiser's order");
  assert.ok(asked.includes(`${ROOT}site-events.json`), "from the site's root, wherever the page is");
});

test("a published list that comes late never covers the live one", async () => {
  const { drawn, draw } = await site({ file: { after: 30, body: [{ eventId: A, title: "Then" }] }, api: { body: { ok: true, data: full(live(B, "Now")) } } });
  await draw();
  await new Promise((done) => setTimeout(done, 60));
  assert.deepEqual(drawn, [["Now"]]);
});

test("without our server the published list stays; with neither, the page says so", async () => {
  for (const api of [{ fails: true }, { body: { ok: false, error: "down" } }]) {
    const some = await site({ file: { after: 20, body: [{ eventId: A, title: "Then" }] }, api });
    assert.equal(await some.draw(), true);
    assert.deepEqual(some.drawn, [["Then"]]);
    const none = await site({ api });
    assert.equal(await none.draw(), false);
    const older = await site({ api, file: { body: [{ eventId: A, title: "Then" }] }, eventNames: null });
    assert.equal(await older.draw(), false, "a site from before has no such file to ask for");
    assert.ok(asked.every((u) => u.startsWith(API)));
  }
  const empty = await site({ api: { body: { ok: true, data: full() } } });
  assert.equal(await empty.draw(), true, "a site with no events is not an error");
});

test("a list kept from the last visit is drawn before anything is asked, and the published one is not", async () => {
  cacheSet(cacheKey.siteEvents("s"), full(live(A, "Kept")), 7200);
  const { drawn, draw } = await site({ api: { fails: true } });
  const done = draw();
  assert.deepEqual(drawn, [["Kept"]]);
  assert.equal(await done, true);
  assert.deepEqual(asked, [`${API}/api/sites/s/events-full`]);
});

test("two lists on a page ask the server once, and a later visit asks again", async () => {
  const { draw } = await site({ file: { body: [] }, api: { after: 10, body: { ok: true, data: full(live(A, "Now")) } } });
  await Promise.all([draw(), draw()]);
  assert.equal(asked.filter((u) => u.startsWith(API)).length, 1);
  await draw();
  assert.equal(asked.filter((u) => u.startsWith(API)).length, 2);
});

test("an event come to from another page is read from its own file, and only as itself", async () => {
  const block = (eventId: string) => `<html><script type="application/json" id="woco-event-data">${JSON.stringify({ eventId, title: "Gig", startDate: "2027-01-01T19:00:00.000Z", when: "Friday", series: [] })}</script></html>`;
  await site({ api: { fails: true }, file: { text: block(A) } });
  assert.equal((await publishedEventFile(A))?.title, "Gig");
  assert.deepEqual(asked, [`${ROOT}events/gig-1a2b3c4d`]);
  assert.equal(await publishedEventFile(B), null, "one with no file is not asked for");
  assert.equal(asked.length, 1);
  await site({ api: { fails: true }, file: { text: block(B) } });
  assert.equal(await publishedEventFile(A), null, "another event's file");
  await site({ api: { fails: true }, file: { text: block(A).replace('"series":[]', '"series":"none"') } });
  assert.equal(await publishedEventFile(A), null, "not an event as a publish writes one");
  await site({ api: { fails: true }, file: { fails: true } });
  assert.equal(await publishedEventFile(A), null);
});
