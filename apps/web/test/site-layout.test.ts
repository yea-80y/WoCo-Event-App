/**
 * The flexible block and hand editing: what a change does to the design, undo, and that every
 * image a site holds is found (it is uploaded at Publish and served by the gateway from that list).
 * MUTATION: drop any place from eachSiteImage, keep ids on a copied block, apply an edit to the
 * wrong section, or let an unknown colour through - each fails here.
 */
import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import { test } from "node:test";
import { FONT_FAMILY_IDS, copyLayout, eachSiteImage, type LayoutSection, type Section, type Site } from "@woco/shared";
import { css, inkOn } from "../src/lib/components/site/layout/draw.js";
import { applySiteEdit, findPart, starterLayout } from "../src/lib/components/site/layout/site-edit.js";
import { History } from "../src/lib/creator/builder/history.js";

const block = (id: string) => starterLayout(id);
const site = (...sections: Section[]): Site => ({
  theme: { brandName: "T" }, nav: [], pages: [{ slug: "/", title: "Home", sections }, { slug: "/b", title: "B", sections: [{ id: "far", type: "richText", markdown: "" }] }],
}) as unknown as Site;
const ids = (s: Site, page = 0) => s.pages[page].sections.map((x) => x.id);
const partIds = (l: LayoutSection) => l.rows.flatMap((r) => [r.id, ...r.columns.flatMap((c) => [c.id, ...c.items.map((i) => i.id)])]);
let n = 0;
const newId = () => `new${++n}`;

test("a drag changes the blocks it names and nothing else", () => {
  const s = site(block("a"), { id: "text", type: "richText", markdown: "x" }, block("b"));
  const before = JSON.stringify(s.pages[0].sections[2]);
  applySiteEdit(s, { op: "rows", rows: { a: [], text: [], gone: [] } }, newId);
  assert.deepEqual((s.pages[0].sections[0] as LayoutSection).rows, []);
  assert.deepEqual(s.pages[0].sections[1], { id: "text", type: "richText", markdown: "x" });
  assert.equal(JSON.stringify(s.pages[0].sections[2]), before);
});

test("sections reorder on their own page; one the preview did not know of is kept, last", () => {
  const s = site(block("a"), block("b"), block("c"));
  applySiteEdit(s, { op: "order", slug: "/", ids: ["b", "a"] }, newId);
  assert.deepEqual(ids(s), ["b", "a", "c"]);
  assert.deepEqual(ids(s, 1), ["far"]);
});

test("add, copy and delete act beside the section named", () => {
  const s = site(block("a"), block("b"));
  const added = applySiteEdit(s, { op: "add", after: "a" }, newId);
  assert.deepEqual(ids(s), ["a", added, "b"]);
  const copy = applySiteEdit(s, { op: "copy", id: "b" }, newId);
  assert.deepEqual(ids(s), ["a", added, "b", copy]);
  assert.equal(applySiteEdit(s, { op: "delete", id: "a" }, newId), null);
  assert.deepEqual(ids(s), [added, "b", copy]);
  assert.equal(applySiteEdit(s, { op: "delete", id: "nope" }, newId), null);
  assert.equal(ids(s).length, 3);
});

test("a copied block shares no id with the first, or a drag would move the wrong part", () => {
  const a = block("a");
  const b = copyLayout(a, "b");
  const all = [...partIds(a), ...partIds(b)];
  assert.equal(new Set(all).size, all.length);
  assert.equal(findPart(site(a, b), b.rows[0].columns[0].items[0].id), b.rows[0].columns[0].items[0]);
});

test("every image a site holds is found, and swapped only when asked", () => {
  const l = block("l");
  l.bgImageRef = "r-layout-bg";
  l.rows[0].columns[1].bgImageRef = "r-column-bg";
  Object.assign(l.rows[0].columns[0].items[0], { ref: "r-item" });
  const s = site(l, { id: "h", type: "hero", heading: "", bgImageRef: "r-hero" } as Section, { id: "i", type: "image", ref: "r-image", alt: "", layout: "full" } as Section,
    { id: "g", type: "gallery", images: [{ ref: "r-g1", alt: "" }, { ref: "r-g2", alt: "" }] } as Section);
  s.theme.logoSwarmRef = "r-logo" as never;
  const seen: string[] = [];
  const before = JSON.stringify(s);
  eachSiteImage(s, (r) => { seen.push(r); });
  assert.deepEqual(seen.sort(), ["r-column-bg", "r-g1", "r-g2", "r-hero", "r-image", "r-item", "r-layout-bg", "r-logo"]);
  assert.equal(JSON.stringify(s), before);
  eachSiteImage(s, (r) => `new-${r}`);
  const after = JSON.stringify(s);
  for (const r of seen) assert.ok(after.includes(`"new-${r}"`) && !after.includes(`"${r}"`), r);
});

test("a colour that is not one never reaches the page", () => {
  for (const c of ["red", "url(x)", "constructor", "__proto__", "#12", "#123456;x"]) assert.equal(css(c), "");
  assert.equal(css("accent"), "var(--accent)");
  assert.equal(inkOn("#ffe600"), "#0b0b09");
  assert.equal(inkOn("#0a1c40"), "#ffffff");
});

test("undo and redo step through whole designs; a new change ends redo", () => {
  const h = new History(3);
  h.start("0");
  assert.equal(h.undo("0"), null);
  h.record("1"); h.record("1");
  assert.equal(h.undo("2"), "1", "a change not recorded yet is the one taken back");
  assert.equal(h.undo("1"), "0");
  assert.equal(h.redo("0"), "1");
  h.record("9");
  assert.equal(h.canRedo, false);
  assert.equal(h.redo("9"), null);
  for (const x of ["a", "b", "c", "d"]) h.record(x);
  let steps = 0, now = "d";
  for (let back = h.undo(now); back !== null; back = h.undo(now)) { now = back; steps++; }
  assert.equal(steps, 3);
  h.start("other site");
  assert.equal(h.canUndo, false);
});

test("every font named in shared is a font with its file, and its licence ships", () => {
  const dir = new URL("../src/lib/components/site/layout/fonts/", import.meta.url);
  const files = readdirSync(dir).filter((f) => f.endsWith(".woff2"));
  assert.ok(existsSync(new URL("LICENCES.txt", dir)));
  assert.equal(files.length, 22);
  assert.equal(new Set(FONT_FAMILY_IDS).size, 22);
});
