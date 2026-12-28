/**
 * How the screens use the names seams (Fable 12-15, Q4-Q6): the rules sit in Svelte components the node tests
 * cannot render, so they are pinned on the source. Comments are stripped first.
 * MUTATION: show "No domains yet" over a list that could not be checked, offer the add box on the Kernel, let the
 * re-link skip the list, poll the whole list for one name, or release without taking the name off the list - each
 * goes red here.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

function code(rel: string): string {
  const src = readFileSync(fileURLToPath(new URL(`../src/lib/${rel}`, import.meta.url)), "utf8");
  return src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/[^\n]*/g, "$1").replace(/<!--[\s\S]*?-->/g, "");
}

/** `text` holds each of `parts`, in that order. */
function inOrder(text: string, parts: string[], why: string): void {
  let at = -1;
  for (const p of parts) {
    const i = text.indexOf(p, at + 1);
    assert.ok(i > at, `${why}: "${p}" missing or out of order`);
    at = i;
  }
}

test("Your domains: a list that could not be checked, or is stuck, is said so - before 'No domains yet' is ever reached", () => {
  const home = code("creator/home/CreatorHome.svelte");
  inOrder(home, ['{#if loadingNames}', '{:else if namesProblem === "stuck"}', "Try again", "Start my list again", '{:else if namesProblem === "unknown"}', "Couldn't check your domains", "{:else if ownedNames.length === 0}"], "the panel's branches");
  // The load: a result that is not "ok" is a problem, never an empty list shown as such; and a fresh read
  // clears an earlier add's or restart's words (Fable 12-28, 2).
  inOrder(home, ["function loadNames(token: number): void {", 'namesError = "";', "ownNames().then(", 'if (res.status === "ok") {', "ownedNames = res.rows;", "} else failed(res.stuck === true);"], "the load");
});

test("Your domains: the add box only where the list is the account's own (Safe), and only over a list that read", () => {
  const home = code("creator/home/CreatorHome.svelte");
  assert.match(home, /\{#if NAMES_LIST_IS_OWN && !loadingNames && namesProblem === null\}\s*<form class="name-add"/);
  inOrder(home, ["async function addHeldName()", "await addOwnName(label);", "if (res.ok) {", "loadNames(token);"], "the add");
});

test("the picker: a re-link puts the name back on the list before handing it over, and stops if it could not", () => {
  const picker = code("creator/builder/SubENSPicker.svelte");
  const start = picker.indexOf("async function doRelink(");
  assert.ok(start >= 0, "doRelink moved");
  const body = picker.slice(start, picker.indexOf("\n  }\n", start));
  // The hook's passkey sheet first (event-name-one-tap.test.ts: nothing awaits before it), then the list, then the hand-over.
  inOrder(body, ["await onbeforeclaim?.(label);", "const added = await addOwnName(label);", "if (!added.ok) {", "return;", "claimedLabel = label;", "onclaim?.(label);"], "doRelink");
});

test("the picker: its poll reads one name's pointer, never the whole list", () => {
  const picker = code("creator/builder/SubENSPicker.svelte");
  const start = picker.indexOf("const read = async () => {");
  assert.ok(start >= 0, "the poll moved");
  const body = picker.slice(start, picker.indexOf("void read();", start));
  assert.match(body, /await ownNamePointer\(label\)\.catch\(\(\) => null\);/);
  assert.doesNotMatch(body, /\bownNames\(/);
});

test("the discard: the release runs inside releaseOwnName, so the list follows only a release that went through", () => {
  const dialog = code("creator/builder/DiscardNameDialog.svelte");
  assert.match(dialog, /await releaseOwnName\(label, \(\) => releaseName\(label, rails\)\);/);
  assert.equal((dialog.match(/\breleaseName\(/g) ?? []).length, 1, "no release outside the wrapper");
});
