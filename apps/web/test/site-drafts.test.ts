/**
 * Unpublished websites and their photos live only in the browser until a verified organiser
 * publishes, so losing one here loses it for good, and showing one to the wrong account shows
 * someone's unpublished work.
 */
import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { newSiteFromTemplate, type Site } from "@woco/shared";
import { siteEventsIndexTopic } from "@woco/shared";
import { allDraftText, changeDraft, claimDeviceDrafts, draftChange, dropDraft, forgetMadeFrom, listDrafts, readDraft, rememberMadeFrom, saveDraft, siteMadeFrom } from "../src/lib/creator/builder/site-drafts.js";

/** "new": what is there can be written over, nothing more fits. */
let full: boolean | "new" = false;
const items = new Map<string, string>();
const g = globalThis as Record<string, unknown>;
Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  value: {
    get length() { return items.size; },
    key: (i: number) => [...items.keys()][i] ?? null,
    getItem: (k: string) => items.get(k) ?? null,
    setItem: (k: string, v: string) => { if (full === "new" ? !items.has(k) : full) throw new Error("quota"); items.set(k, v); },
    removeItem: (k: string) => void items.delete(k),
  },
});

// A minimal IndexedDB: one store, commits on the next tick.
const photos = new Map<string, unknown>();
let diskFull = false;
g.indexedDB = {
  open() {
    const req: Record<string, any> = {};
    req.result = {
      createObjectStore() {},
      close() {},
      transaction() {
        const tx: Record<string, any> = {};
        const done = (result: unknown) => {
          const r = { result };
          setTimeout(() => (diskFull ? tx.onabort?.() : tx.oncomplete?.()));
          return r;
        };
        tx.error = new Error("full");
        tx.objectStore = () => ({
          put: (v: unknown, k: string) => { if (!diskFull) photos.set(k, v); return done(k); },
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
g.$state = <T>(v: T) => v;
g.FileReader = class {
  result = ""; onload?: () => void;
  readAsDataURL(b: Blob) { void b.arrayBuffer().then((a) => { this.result = `data:${b.type};base64,${Buffer.from(a).toString("base64")}`; this.onload?.(); }); }
};
const held = await import("../src/lib/creator/builder/held-photos.svelte.js");

const A = "0xAAAA", B = "0xbbbb";
const PNG = `data:image/png;base64,${Buffer.from("picture").toString("base64")}`;
const site = (id: string, name = id): Site => {
  let n = 0;
  const s = newSiteFromTemplate({ siteId: id, ownerAddress: "0x0", templateId: "pub-venue-v1", idGen: () => `${id}-${n++}` });
  s.theme.brandName = name;
  return s;
};
beforeEach(() => { items.clear(); photos.clear(); full = false; diskFull = false; });

test("each site keeps its own draft, newest first", () => {
  saveDraft(A, site("one"), [], 1);
  saveDraft(A, site("two"), [], 2);
  assert.deepEqual(listDrafts(A).map((d) => d.site.siteId), ["two", "one"]);
  dropDraft(A, "two");
  assert.deepEqual(listDrafts(A).map((d) => d.site.siteId), ["one"]);
});

test("an account sees only its own, whatever case its address arrives in", () => {
  saveDraft(A, site("mine"), []);
  assert.equal(listDrafts(B).length, 0);
  assert.equal(listDrafts("").length, 0);
  assert.equal(readDraft(B, "mine"), null);
  assert.equal(readDraft(A.toLowerCase(), "mine")?.site.siteId, "mine");
});

test("a design made signed out goes to the account that signs in, and stops being the device's", () => {
  saveDraft(A, site("old"), []);
  saveDraft("", site("new"), [], 9);
  claimDeviceDrafts(A);
  assert.deepEqual(listDrafts(A).map((d) => d.site.siteId).sort(), ["new", "old"]);
  assert.equal(listDrafts("").length, 0);
});

test("the same link opened on the account and signed out: both designs are kept, neither poured over the other", () => {
  const origin = { unread: ["map=1"], outside: ["https://a.example/"], hidden: true };
  saveDraft(A, site("link-1", "the account's"), [], 5, origin);
  saveDraft("", site("link-1", "on screen"), [], 9, origin);
  claimDeviceDrafts(A);
  assert.equal(readDraft(A, "link-1")!.site.theme.brandName, "on screen", "the one on screen keeps its id");
  const moved = listDrafts(A).find((d) => d.site.siteId !== "link-1")!;
  assert.equal(moved.site.theme.brandName, "the account's");
  assert.equal(moved.site.eventsIndexTopic, siteEventsIndexTopic(moved.site.siteId));
  assert.equal(moved.updatedAt, 5);
  assert.deepEqual(moved.link, origin, "still to be gone through");
  assert.deepEqual(readDraft(A, "link-1")!.link, origin);
  assert.equal(listDrafts(A).length, 2);
  assert.equal(listDrafts("").length, 0);
});

test("with no room to keep both, signing in changes neither", () => {
  saveDraft(A, site("link-1", "the account's"), []);
  saveDraft("", site("link-1", "on screen"), []);
  for (const room of [true, "new"] as const) {
    full = room;
    claimDeviceDrafts(A);
    assert.equal(readDraft(A, "link-1")!.site.theme.brandName, "the account's");
    assert.equal(readDraft("", "link-1")!.site.theme.brandName, "on screen");
  }
});

test("a draft keeps which events it saw online, through a sign-in, a rename and a change", () => {
  saveDraft("", site("on"), [], 1, null, ["e1", "e2"]);
  assert.deepEqual(readDraft("", "on")!.online, ["e1", "e2"]);
  claimDeviceDrafts(A);
  assert.deepEqual(readDraft(A, "on")!.online, ["e1", "e2"]);
  assert.equal(changeDraft([A], "on", (on) => { on.theme.brandName = "B"; return true; }), true);
  assert.deepEqual([readDraft(A, "on")!.site.theme.brandName, readDraft(A, "on")!.online], ["B", ["e1", "e2"]]);
  items.set("woco:site-design:0xaaaa:on", JSON.stringify({ site: site("on"), events: [], updatedAt: 1, online: "x" }));
  assert.equal("online" in readDraft(A, "on")!, false);
});

test("a link that no longer leads to a website is forgotten for that account only", () => {
  rememberMadeFrom(A, "link-9", "s1");
  rememberMadeFrom("0xbbbb", "link-9", "s2");
  forgetMadeFrom(A, "link-9");
  assert.deepEqual([siteMadeFrom(A, "link-9"), siteMadeFrom("0xbbbb", "link-9")], [null, "s2"]);
});

test("a draft keeps what its link still has to be checked for, and only a whole record of it", () => {
  const origin = { unread: ["map=1"], outside: ["https://a.example/"], hidden: false };
  saveDraft(A, site("l"), [], 1, origin);
  assert.deepEqual(readDraft(A, "l")!.link, origin);
  saveDraft(A, site("l"), [], 2, null);
  assert.equal("link" in readDraft(A, "l")!, false);
  for (const link of [{}, { unread: "x", outside: [] }, { unread: [] }, "x", 1]) {
    items.set("woco:site-design:0xaaaa:l", JSON.stringify({ site: site("l"), events: [], updatedAt: 1, link }));
    assert.equal("link" in readDraft(A, "l")!, false, JSON.stringify(link));
  }
});

test("a picture ready after its website left the screen goes into that one, where it is kept", () => {
  const A = "0x" + "a".repeat(40), named = (id: string, name: string): Site => { const s = newSiteFromTemplate({ siteId: id, ownerAddress: "0x0", templateId: "pub-venue-v1", idGen: () => id }); s.theme.brandName = name; return s; };
  const logo = (on: Site) => { on.theme.logoSwarmRef = "held:1"; return true; };
  saveDraft("", named("one", "Mine"), [], 1, { unread: [], outside: [], hidden: false, seen: ["about"] });
  assert.equal(changeDraft([""], "one", logo), true);
  assert.deepEqual([readDraft("", "one")!.site.theme.logoSwarmRef, readDraft("", "one")!.site.theme.brandName, readDraft("", "one")!.link!.seen], ["held:1", "Mine", ["about"]], "and the rest of it stays");
  claimDeviceDrafts(A);
  saveDraft("", named("other", "Other"), []);
  assert.equal(changeDraft([A, ""], "one", (on) => { on.theme.brandName = "Claimed"; return true; }), true);
  assert.equal(readDraft(A, "one")!.site.theme.brandName, "Claimed", "signed in meanwhile, it is the account's");
  assert.equal(readDraft("", "one"), null);
  saveDraft("", named("three", "Signed out"), []);
  assert.equal(changeDraft([A, ""], "three", logo), true);
  assert.equal(readDraft("", "three")!.site.theme.logoSwarmRef, "held:1", "it stays with whoever has it");
  assert.equal(readDraft(A, "three"), null);
  assert.equal(changeDraft([A], "one", () => false), false, "its place is gone: nothing is written");
  dropDraft(A, "one");
  assert.equal(changeDraft([A, ""], "one", logo), false);
  assert.equal(readDraft(A, "one"), null, "deleted meanwhile, it stays deleted");
});

test("which website a link became is remembered per account, and is not a draft", () => {
  rememberMadeFrom(A, "link-1", "s2-x");
  assert.equal(siteMadeFrom(A.toLowerCase(), "link-1"), "s2-x");
  assert.equal(siteMadeFrom(B, "link-1"), null);
  assert.equal(siteMadeFrom("", "link-1"), null);
  assert.equal(listDrafts(A).length, 0);
  saveDraft(A, site("link-1"), []);
  rememberMadeFrom(A, "link-1", "s2-z");
  assert.equal(readDraft(A, "link-1")?.site.siteId, "link-1", "a second design from the same link is left alone");
  full = true;
  assert.doesNotThrow(() => rememberMadeFrom(A, "link-2", "s2-y"));
});

test("another tab's save is told apart: this design, another one, or nothing of ours", () => {
  saveDraft(A, site("two-tabs"), []);
  const key = [...items.keys()].find((k) => k.endsWith(":two-tabs"))!;
  assert.equal(draftChange(key, A, "two-tabs"), "this");
  assert.equal(draftChange(key, A.toUpperCase().replace("0X", "0x"), "two-tabs"), "this");
  assert.equal(draftChange(key, B, "two-tabs"), "other", "another account's design never comes on screen");
  assert.equal(draftChange(key, "", "two-tabs"), "other");
  assert.equal(draftChange(key, A, "two"), "other");
  rememberMadeFrom(A, "link-9", "s2-x");
  assert.equal(draftChange([...items.keys()].find((k) => k.endsWith(":link-9"))!, A, "two-tabs"), "other");
  for (const k of [null, "", "woco:my-sites"]) assert.equal(draftChange(k, A, "two-tabs"), null);
});

test("a claim the browser refuses leaves the design where it was", () => {
  saveDraft("", site("new"), []);
  full = true;
  claimDeviceDrafts(A);
  assert.equal(listDrafts("").length, 1);
});

test("a refused save says so, and a damaged entry is skipped", () => {
  full = true;
  assert.equal(saveDraft(A, site("x"), []), false);
  full = false;
  saveDraft(A, site("good"), []);
  items.set("woco:site-design:0xaaaa:bad", "{not json");
  assert.deepEqual(listDrafts(A).map((d) => d.site.siteId), ["good"]);
});

function withPhotos(ref: string): Site {
  const s = site("p");
  s.theme.logoSwarmRef = ref;
  s.pages[0].sections = [
    { id: "h", type: "hero", heading: "x", bgImageRef: ref },
    { id: "i", type: "image", ref, alt: "" },
    { id: "g", type: "gallery", images: [{ ref: "a".repeat(64), alt: "" }, { ref, alt: "" }] },
  ] as Site["pages"][0]["sections"];
  return s;
}

test("publishing uploads a held photo once and leaves no held reference anywhere", async () => {
  const s = withPhotos(await held.holdPhoto(PNG));
  const sent: string[] = [];
  await held.uploadHeldPhotos(s, async (d) => { sent.push(d); return "b".repeat(64); });
  assert.deepEqual(sent, [PNG]);
  assert.doesNotMatch(JSON.stringify(s), /held:/);
  assert.equal(JSON.stringify(s).split("b".repeat(64)).length - 1, 4);
  assert.match(JSON.stringify(s), new RegExp("a".repeat(64)));
});

test("a failed upload keeps what is left, and the retry sends only that", async () => {
  const s = withPhotos(await held.holdPhoto(PNG));
  s.theme.logoSwarmRef = await held.holdPhoto(PNG);
  let calls = 0;
  await assert.rejects(held.uploadHeldPhotos(s, async () => { if (++calls === 2) throw new Error("offline"); return "b".repeat(64); }), /offline/);
  assert.equal(held.heldRefs(s).length, 1);
  await held.uploadHeldPhotos(s, async () => { calls++; return "c".repeat(64); });
  assert.equal(calls, 3);
  assert.equal(held.heldRefs(s).length, 0);
});

test("a photo that has gone from this device stops the publish", async () => {
  await assert.rejects(held.uploadHeldPhotos(withPhotos("held:gone"), async () => "b".repeat(64)), /no longer on this device/);
});

test("a photo the browser can't keep is refused, not half-added", async () => {
  diskFull = true;
  await assert.rejects(held.holdPhoto(PNG), /couldn't keep the photo/);
});

test("the preview is sent the pictures themselves, and draws them from its own address", async () => {
  // The live app frames its preview from another origin, where this page's blob: addresses do not open.
  const ref = await held.holdPhoto(PNG);
  const sent = held.previewPhotos(withPhotos(ref));
  assert.deepEqual(Object.keys(sent), [ref]);
  assert.ok(sent[ref] instanceof Blob);
  assert.deepEqual(held.previewPhotos(withPhotos("held:gone")), {});
  const frozen = withPhotos(ref);
  Object.freeze(frozen.theme);
  frozen.pages.forEach((p) => p.sections.forEach(Object.freeze));
  assert.doesNotThrow(() => held.previewPhotos(frozen), "looking must not write: the builder looks from a $derived");

  const { siteImageUrl, takePreviewPhotos } = await import("../src/lib/components/site/site-image-url.svelte.js");
  assert.equal(siteImageUrl("https://gw", ref), "");
  takePreviewPhotos(sent);
  const url = siteImageUrl("https://gw", ref);
  assert.match(url, /^blob:/);
  assert.notEqual(url, held.builderImageUrl("https://gw", ref));
  takePreviewPhotos(sent);
  assert.equal(siteImageUrl("https://gw", ref), url);
  takePreviewPhotos({ "held:x": "javascript:1", ["a".repeat(64)]: new Blob(["x"]) });
  assert.equal(siteImageUrl("https://gw", "held:x"), "");
  assert.equal(siteImageUrl("https://gw", "a".repeat(64)), `https://gw/bytes/${"a".repeat(64)}`);
  assert.equal(held.builderImageUrl("https://gw", "ab"), "https://gw/bytes/ab");
});

test("only photos no account's draft uses are deleted, and none when drafts can't be read", async () => {
  const kept = await held.holdPhoto(PNG);
  const loose = await held.holdPhoto(PNG);
  saveDraft(B, withPhotos(kept), []);
  await held.forgetUnusedPhotos(null);
  assert.equal(photos.size, 2);
  await held.forgetUnusedPhotos(allDraftText());
  assert.deepEqual([...photos.keys()], [kept]);
  assert.notEqual(kept, loose);
});
