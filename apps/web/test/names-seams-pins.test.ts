/**
 * Every screen reaches the account's names through the two seams (Fable 12-15, Q6; test 16): the claim seam
 * (`claim-name.ts`, which mints only once the list holds the name) and the list seam (`own-names-source.ts`,
 * which answers "unknown", never "no names", for a read that could not answer). A screen that called the
 * server's claim or list itself would mint unlisted names under Safe, or show "no domains" over a fault.
 *
 * A scan of the source rather than a unit test: the calls sit in Svelte components. Comments are stripped
 * first, so prose about a call cannot trip it.
 * MUTATION: call `claimSubEnsLabel(` or `getOwnedSubEns(` from any screen, or read the names list on any route
 * but `FEED_ROUTES.names`, and this goes red.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const SRC = fileURLToPath(new URL("../src/", import.meta.url));

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? walk(p) : /\.(ts|svelte)$/.test(name) ? [p] : [];
  });
}

const FILES = walk(SRC).map((p) => ({
  rel: relative(SRC, p).split("\\").join("/"),
  code: readFileSync(p, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/[^\n]*/g, "$1").replace(/<!--[\s\S]*?-->/g, ""),
}));

const callersOf = (pattern: RegExp) => FILES.filter((f) => pattern.test(f.code)).map((f) => f.rel).sort();

test("the server's claim is called by the claim seam alone", () => {
  assert.deepEqual(callersOf(/\bclaimSubEnsLabel\(/), ["lib/api/sub-ens.ts", "lib/sub-ens/claim-name.ts"]);
});

test("the server's list is called by the list seam alone", () => {
  assert.deepEqual(callersOf(/\bgetOwnedSubEns\(/), ["lib/api/sub-ens.ts", "lib/sub-ens/own-names-source.ts"]);
});

test("the names list is read and written on its own route only", () => {
  assert.deepEqual(callersOf(/FEED_ROUTES\.names\b/), ["lib/keyring/rotate-live.ts", "lib/sub-ens/names-record-io.ts"]);
  // Its topic: built by the two seams and the removal's copy, nowhere else.
  assert.deepEqual(callersOf(/\bnamesRecordTopic\(/), ["lib/keyring/rotate-live.ts", "lib/sub-ens/claim-name.ts", "lib/sub-ens/own-names-source.ts"]);
});

test("the scan reads the tree (a moved folder would pass every pin above)", () => {
  assert.ok(FILES.length > 300, `only ${FILES.length} files read`);
  assert.ok(FILES.some((f) => f.rel === "lib/creator/builder/SubENSPicker.svelte"));
});
