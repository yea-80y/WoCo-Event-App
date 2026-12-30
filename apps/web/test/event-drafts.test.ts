/**
 * An event someone has started lives only in this browser until it is published. Losing one here
 * loses it for good, and showing one to the wrong account shows someone's unpublished work.
 */
import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import {
  claimDeviceEventDrafts, dropEventDraft, eventPublishedFrom, forgetUnusedDraftPhotos, keepDraftPhoto, listEventDrafts,
  markLinkPublished, readDraftPhoto, readEventDraft, saveEventDraft, worthKeeping, type EventDraft, type EventFormState,
} from "../src/lib/creator/events/event-drafts.js";
import { blankEventForm } from "../src/lib/creator/events/prepared-event.js";
import { newTier, newWave } from "../src/lib/creator/events/ticket-tiers.js";

let full = false;
const items = new Map<string, string>();
Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  value: {
    get length() { return items.size; },
    key: (i: number) => [...items.keys()][i] ?? null,
    getItem: (k: string) => items.get(k) ?? null,
    setItem: (k: string, v: string) => { if (full) throw new Error("quota"); items.set(k, v); },
    removeItem: (k: string) => void items.delete(k),
  },
});

// A minimal IndexedDB: one store, commits on the next tick.
const photos = new Map<string, unknown>();
let diskFull = false;
let tooBig = false;
(globalThis as Record<string, unknown>).indexedDB = {
  open() {
    const req: Record<string, any> = {};
    req.result = {
      createObjectStore() {},
      close() {},
      transaction() {
        const tx: Record<string, any> = { error: new Error("full") };
        const done = (result: unknown) => {
          setTimeout(() => (diskFull ? tx.onabort?.() : tx.oncomplete?.()));
          return { result };
        };
        tx.objectStore = () => ({
          put: (v: unknown, k: string) => { if (tooBig) throw new Error("too large"); if (!diskFull) photos.set(k, v); return done(k); },
          get: (k: string) => done(photos.get(k)),
          getAllKeys: () => done([...photos.keys()]),
          delete: (k: string) => { photos.delete(k); return done(undefined); },
        });
        return tx;
      },
    };
    setTimeout(() => req.onsuccess?.());
    return req;
  },
};

const A = "0xAAAA", B = "0xbbbb";
const draft = (id: string, title = id, updatedAt = 1, extra: Partial<EventDraft> = {}): EventDraft => ({
  v: 1, id, updatedAt, form: { ...blankEventForm(), title }, ...extra,
});
const titles = (owner: string) => listEventDrafts(owner).map((d) => d.form.title);
beforeEach(() => { items.clear(); photos.clear(); full = false; diskFull = false; });

test("each event keeps its own entry, newest first, and comes back whole", () => {
  const one = draft("one", "One", 1, { link: { timeZone: "Europe/Madrid", place: "Sala", currency: "EUR", unread: ["note"] }, photo: "p" });
  assert.equal(saveEventDraft(A, one), true);
  saveEventDraft(A, draft("two", "Two", 2));
  assert.deepEqual(titles(A), ["Two", "One"]);
  assert.deepEqual(readEventDraft(A, "one"), JSON.parse(JSON.stringify(one)));
  dropEventDraft(A, "two");
  assert.deepEqual(titles(A), ["One"]);
});

test("an account sees only its own, whatever case its address arrives in", () => {
  saveEventDraft(A, draft("one"));
  assert.deepEqual(titles(A.toLowerCase()), ["one"]);
  assert.deepEqual([titles(B), titles("")], [[], []]);
  assert.equal(readEventDraft(B, "one"), null);
});

test("what was started signed out goes to the account that signs in, once", () => {
  saveEventDraft("", draft("one"));
  claimDeviceEventDrafts("");
  assert.deepEqual(listEventDrafts("").map((d) => d.id), ["one"], "nobody has signed in: the entry, and its id, stay");
  claimDeviceEventDrafts(A);
  assert.deepEqual([titles(""), titles(A)], [[], ["one"]]);
  claimDeviceEventDrafts(B);
  assert.deepEqual(titles(B), [], "the next account does not get it as well");
});

test("signing in with the same link already edited keeps both copies", () => {
  saveEventDraft(A, draft("link-1", "Edited last week", 1));
  saveEventDraft("", draft("link-1", "Opened just now", 2));
  claimDeviceEventDrafts(A);
  assert.equal(readEventDraft(A, "link-1")!.form.title, "Opened just now", "the one on screen keeps its id");
  assert.deepEqual(titles(A), ["Opened just now", "Edited last week"]);
  assert.equal(new Set(listEventDrafts(A).map((d) => d.id)).size, 2);
});

test("a browser with no room loses nothing at sign-in, and saving says so", () => {
  saveEventDraft(A, draft("link-1", "Edited last week"));
  saveEventDraft("", draft("link-1", "Opened just now"));
  saveEventDraft("", draft("other"));
  full = true;
  assert.equal(saveEventDraft(A, draft("new")), false);
  claimDeviceEventDrafts(A);
  assert.deepEqual(titles(A), ["Edited last week"]);
  assert.deepEqual(titles("").sort(), ["Opened just now", "other"], "still there for the next time");
});

test("an entry that is not a whole event is passed over, not opened", () => {
  saveEventDraft(A, draft("good"));
  const good = readEventDraft(A, "good")!;
  const bad: unknown[] = ["{", "null", { ...good, v: 2 }, { ...good, id: 7 }, { ...good, form: undefined },
    { ...good, form: { ...good.form, tiers: "x" } }, { ...good, form: { ...good.form, seated: undefined } }];
  bad.forEach((b, i) => items.set(`woco:event-draft:0xaaaa:bad${i}`, typeof b === "string" ? b : JSON.stringify(b)));
  assert.deepEqual(titles(A), ["good"]);
  assert.ok(bad.every((_, i) => readEventDraft(A, `bad${i}`) === null));
});

test("a form is kept once anything is put in it, and not before", () => {
  const form = (change: Partial<EventFormState>): EventFormState => ({ ...blankEventForm(), ...change });
  assert.equal(worthKeeping(form({})), false);
  assert.equal(worthKeeping(form({ title: "  ", tagline: "\n", description: " " })), false);
  const tier = (change: object) => form({ tiers: [{ ...newTier(), ...change }] });
  const kept: [string, EventFormState, string?][] = [
    ["title", form({ title: "x" })], ["sub-heading", form({ tagline: "x" })], ["description", form({ description: "x" })],
    ["start", form({ startDate: "2027-01-01T10:00" })], ["end", form({ endDate: "2027-01-01T10:00" })],
    ["place", form({ geo: { lat: 1, lng: 2 } as never })], ["genre", form({ tags: ["music" as never] })],
    ["photo", form({}), "key"], ["price", tier({ waves: [newWave(10, "5")] })], ["ticket words", tier({ description: "x" })],
    ["a second ticket", form({ tiers: [newTier(), newTier()] })], ["no ticket", form({ tiers: [] })],
    ["a second wave", tier({ waves: [newWave(), newWave()] })],
    ["a seat plan", form({ seated: { ...blankEventForm().seated, layout: {} as never } })],
  ];
  for (const [what, f, photo] of kept) assert.equal(worthKeeping(f, photo), true, what);
});

test("a published link is remembered per account", () => {
  assert.equal(eventPublishedFrom(A, "link-1"), null);
  markLinkPublished(A, "link-1", "0xevent");
  assert.equal(eventPublishedFrom(A.toLowerCase(), "link-1"), "0xevent");
  assert.equal(eventPublishedFrom(B, "link-1"), null);
  assert.equal(eventPublishedFrom(A, "link-2"), null);
  assert.deepEqual(titles(A), [], "and is not itself a draft");
  full = true;
  markLinkPublished(A, "link-2", "0xevent");
});

test("a photo goes when no event on the device names it, whoever's event that is", async () => {
  await keepDraftPhoto("mine", "data:mine");
  await keepDraftPhoto("theirs", "data:theirs");
  await keepDraftPhoto("nobody", "data:nobody");
  saveEventDraft(A, draft("one", "One", 1, { photo: "mine" }));
  saveEventDraft(B, draft("two", "Two", 1, { photo: "theirs" }));
  await forgetUnusedDraftPhotos();
  assert.deepEqual([...photos.keys()], ["mine", "theirs"]);
  assert.equal(await readDraftPhoto("mine"), "data:mine");
  assert.equal(await readDraftPhoto("nobody"), null);
});

test("a draft kept while a ticket had one price for all its waves opens with that price on each", () => {
  const { price: _, ...wave } = newWave(100);
  const old = { ...draft("old", "Old", 1), form: { ...blankEventForm(), tiers: [{ ...newTier(), price: "12.50", waves: [wave, { ...wave, id: "b" }] }] } };
  localStorage.setItem("woco:event-draft:device:old", JSON.stringify(old));
  const [t] = readEventDraft("", "old")!.form.tiers;
  assert.deepEqual([t!.waves.map((w) => w.price), "price" in t!], [["12.50", "12.50"], false]);
  saveEventDraft("", draft("new", "New", 2, { form: { ...blankEventForm(), tiers: [{ ...newTier(), waves: [newWave(1, "5"), newWave(1)] }] } }));
  assert.deepEqual(readEventDraft("", "new")!.form.tiers[0]!.waves.map((w) => w.price), ["5", ""], "a blank one stays blank");
});

test("a photo another tab adds while the tidy-up runs is kept", async () => {
  await keepDraftPhoto("old", "data:old");
  // As the photos are about to be listed, the other tab saves an entry and then its photo.
  const list = photos.keys.bind(photos);
  photos.keys = () => {
    saveEventDraft(A, draft("two", "Two", 1, { photo: "new" }));
    photos.set("new", "data:new");
    return list();
  };
  try { await forgetUnusedDraftPhotos(); } finally { photos.keys = list; }
  assert.deepEqual([...photos.keys()], ["new"]);
});

test("a photo the browser refuses on the spot is reported too, not left unanswered", async () => {
  tooBig = true;
  try {
    const late = new Promise((_, no) => { setTimeout(() => no(new Error("no answer")), 200); });
    await assert.rejects(Promise.race([keepDraftPhoto("p", "data:big"), late]), /too large/);
  } finally { tooBig = false; }
});

test("a photo the browser would not keep is an error, never a silent loss", async () => {
  diskFull = true;
  await assert.rejects(keepDraftPhoto("mine", "data:mine"));
  assert.equal(await readDraftPhoto("mine"), null);
});
