/** A record that cannot be read stops what its file's name says it is about, and nothing else. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Damage, loadScoped, scopedName, type About } from "../src/lib/util/scoped-files.js";

const ID = "00000000-0000-4000-8000-00000000000a";
type Row = About & { id: string };
const load = (files: Record<string, string>) => {
  const dir = mkdtempSync(join(tmpdir(), "woco-scoped-")), rows = new Map<string, Row>(), damage = new Damage();
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  const was = console.error;
  console.error = () => {};
  try {
    loadScoped<Row>({ dir, tag: "t", rows, damage, read: (x, id) => ((x as Row)?.id === id ? (x as Row) : null), aboutOf: (r) => r });
  } finally { console.error = was; }
  return { dir, rows, damage };
};

test("a name says what the record is about, and only a name that reads back the same is given", () => {
  assert.equal(scopedName(ID, { eventId: "ev-1", account: "acct_1" }), `ev-1.acct_1.${ID}.json`);
  assert.equal(scopedName(ID, { eventId: "ev-1" }), `ev-1.${ID}.json`);
  for (const bad of ["", "a.b", "../a", "a/b", "a b", "x".repeat(81)]) {
    assert.equal(scopedName(ID, { eventId: bad }), null, bad);
    assert.equal(scopedName(ID, { eventId: "ev", account: bad }), null, bad);
  }
  assert.equal(scopedName("not-an-id", { eventId: "ev" }), null);
});

test("good records load; one that will not parse, or is no such record, marks its event and account", () => {
  const good: Row = { id: ID, eventId: "a", account: "x" }, other = ID.replace(/a$/, "b"), third = ID.replace(/a$/, "c");
  const { rows, damage } = load({
    [`a.x.${ID}.json`]: JSON.stringify(good), [`b.y.${other}.json`]: "{", [`c.z.${third}.json`]: JSON.stringify({ id: "another" }), [`d.q.${third}.json.tmp`]: "{",
  });
  assert.deepEqual([[...rows.keys()], damage.files, damage.dir], [[ID], 2, false]);
  const touched = (at: Partial<About>) => damage.touches(at);
  assert.deepEqual(["a", "b", "c", "d"].map((eventId) => touched({ eventId })), [false, true, true, false]);
  assert.deepEqual(["x", "y", "z", "q"].map((account) => touched({ account })), [false, true, true, false]);
  assert.deepEqual([touched({ eventId: "b", account: "z" }), touched({ eventId: "b", account: "y" }), touched({}), damage.touches()], [false, true, true, true], "both must fit");
  damage.clear();
  assert.deepEqual([damage.touches(), damage.files], [false, 0]);
});

test("nobody can say what it is about: it could be anything's", () => {
  for (const [name, text] of [
    [`${ID}.json`, "{}"], ["copy of a.json", "{}"], [`a.b.c.${ID}.json`, "{}"],
    // Readable, but not about what its name says.
    [`b.x.${ID}.json`, JSON.stringify({ id: ID, eventId: "a", account: "x" })], [`a.${ID}.json`, JSON.stringify({ id: ID, eventId: "a", account: "x" })],
  ] as const) {
    const { rows, damage } = load({ [name]: text });
    assert.deepEqual([rows.size, damage.files, damage.touches({ eventId: "zz" }), damage.touches({ account: "zz" })], [0, 1, true, true], name);
  }
});

test("a file with no account in its name could be any account's at that event", () => {
  const { damage } = load({ [`a.${ID}.json`]: "{" });
  assert.deepEqual([damage.touches({ account: "zz" }), damage.touches({ eventId: "a", account: "zz" }), damage.touches({ eventId: "b", account: "zz" })], [true, true, false]);
});

test("no directory is no records; one that cannot be listed is damage to everything", () => {
  const rows = new Map<string, Row>(), damage = new Damage(), base = mkdtempSync(join(tmpdir(), "woco-scoped-"));
  const at = (dir: string) => loadScoped<Row>({ dir, tag: "t", rows, damage, read: () => null, aboutOf: (r) => r });
  at(join(base, "none"));
  assert.equal(damage.touches(), false);
  const shut = join(base, "shut");
  mkdirSync(shut);
  chmodSync(shut, 0o000);
  const was = console.error;
  console.error = () => {};
  try { at(shut); } finally { console.error = was; chmodSync(shut, 0o700); }
  assert.deepEqual([damage.dir, damage.files, damage.touches({ eventId: "any", account: "any" })], [true, 0, true]);
});
