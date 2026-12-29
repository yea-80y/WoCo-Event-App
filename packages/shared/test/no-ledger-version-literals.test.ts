/**
 * No code asks whether a ticket ledger IS one version by name (`version === "ledger2"`).
 *
 * Such a line is right for the version it names and silently wrong for the next: when version 3
 * came, one of them would have stopped receipts and another kept an end date for good, with no
 * error anywhere. Ask `ledgerTraits(version)` for the difference instead, or `switch` on the
 * version with a default that throws. The table itself is the one place that names versions.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { LEDGER_VERSIONS } from "../src/ticket/ledger-traits.js";

const ROOT = join(import.meta.dirname, "../../..");
const SOURCES = ["apps/server/src", "apps/web/src", "packages/shared/src", "packages/embed/src"];

const NAMES = LEDGER_VERSIONS.filter((v) => v.startsWith("ledger")).join("|");
const QUOTED = `["'\`](?:${NAMES})["'\`]`;
/** `=== "ledger2"`, `"ledger2" !==`, and `["ledger2", …].includes(` / `new Set(["ledger2"…`. */
const COMPARES = new RegExp(`[=!]==?\\s*${QUOTED}|${QUOTED}\\s*[=!]==?|${QUOTED}[^\\]\\n]*\\]\\s*(?:as const\\s*)?\\)?\\s*\\.\\s*(?:includes|has|indexOf|some)\\s*\\(|new Set(?:<[^>]*>)?\\(\\[[^\\]]*${QUOTED}`, "g");

function* files(dir: string): Generator<string> {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) yield* files(p);
    else if (/\.(ts|svelte|js|mjs|cjs)$/.test(e.name)) yield p;
  }
}

/** The code with its comments blanked out (line numbers kept): prose may name a version. */
const code = (s: string) =>
  s.replace(/\/\*[\s\S]*?\*\/|<!--[\s\S]*?-->/g, (c) => c.replace(/[^\n]/g, " ")).replace(/(^|[^:"'`\\])\/\/[^\n]*/g, "$1");

const hits = (s: string) => [...code(s).matchAll(COMPARES)].map((m) => code(s).slice(0, m.index).split("\n").length);

test("the rule catches each way of asking, and leaves a switch, a call and prose alone", () => {
  for (const bad of [
    `if (v === "ledger2") x();`, `if (v !== 'ledger3') x();`, `if ("ledger" == v) x();`, "a(v === `ledger2`)",
    `["ledger", "ledger2"].includes(v)`, `(["ledger2"] as const).includes(v)`, `const S = new Set(["v2", "ledger"]);`,
  ]) assert.equal(hits(bad).length, 1, bad);
  for (const fine of [
    `case "ledger2": return A;`, `f("ledger2", 1)`, `{ version: "ledger3" }`, `// was v === "ledger2"`, `/* v === "ledger2" */`,
    `const u = "https://x.y/z"; f(u)`,
  ]) assert.equal(hits(fine).length, 0, fine);
});

test("no source file compares a ledger version by name", () => {
  const found: string[] = [];
  let read = 0;
  for (const dir of SOURCES) {
    for (const f of files(join(ROOT, dir))) {
      read++;
      const s = readFileSync(f, "utf8");
      if (s.includes("ledger")) for (const line of hits(s)) found.push(`${relative(ROOT, f)}:${line}`);
    }
  }
  assert.ok(read > 500, `only ${read} files read: the folders moved`);
  assert.deepEqual(found, []);
});
