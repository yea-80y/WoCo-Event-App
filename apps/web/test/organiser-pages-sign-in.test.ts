/**
 * Organiser pages around signing in (2026-12-30): they open once a sign-in has finished, start again for each account, and
 * every one that needs an account offers the sign-in itself.
 *
 * MUTATION: drop `now.busy` from `openAccount` and "an account opens once its sign-in has finished" goes red; make it close
 * on any `busy` and "a later prompt" goes red; take a page out of ACCOUNT_PAGES, or the key or the button away, and
 * "the organiser area" goes red.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { openAccount } from "../src/lib/creator/open-account.js";

const read = (p: string) => readFileSync(new URL(`../src/${p}`, import.meta.url), "utf8");
const A = "0x" + "aB".repeat(20), a = A.toLowerCase(), B = "0x" + "cd".repeat(20);

/** What the page sees, in order; the open account after each. */
function follow(steps: Array<{ ready?: boolean; parent?: string | null; busy?: boolean }>): Array<string | null> {
  let open: string | null = null;
  const now = { ready: true, parent: null as string | null, busy: false };
  return steps.map((s) => (open = openAccount(open, Object.assign(now, s))));
}

test("an account opens once its sign-in has finished, never while its keys are on their way", () => {
  assert.deepEqual(follow([{}, { busy: true }, { parent: A }, { busy: false }]), [null, null, null, a]);
});

test("a later prompt on the same account never closes the page", () => {
  assert.deepEqual(follow([{ parent: A }, { busy: true }, { busy: false }]), [a, a, a]);
});

test("signing out closes at once, and another account waits for its own sign-in", () => {
  assert.deepEqual(follow([{ parent: A }, { busy: true, parent: null }, { parent: B }, { busy: false }]), [a, null, null, B]);
  assert.deepEqual(follow([{ parent: A }, { busy: true, parent: B }, { busy: false }]), [a, null, B], "switched in one step");
});

test("nothing opens before the saved sign-in is restored", () => {
  assert.deepEqual(follow([{ ready: false, parent: A }, { ready: true }]), [null, a]);
});

test("the organiser area: these pages wait for the account, and offer the sign-in", () => {
  const app = read("CreatorApp.svelte").replace(/\s+/g, " ");
  assert.match(app, /ACCOUNT_PAGES: readonly string\[\] = \["dashboard-index", "dashboard", "privacy-notice-editor"\]/);
  assert.match(app, /openFor = openAccount\(untrack\(\(\) => openFor\), \{ ready: auth\.ready, parent: auth\.parent, busy: auth\.busy \}\)/);
  const wait = app.indexOf("{:else if ACCOUNT_PAGES.includes(router.route) && !openFor && !signedOut}");
  const ask = app.indexOf('{:else if signedOut && (router.route === "dashboard-index" || router.route === "dashboard")}');
  const pages = ["<DashboardIndex />", "<Dashboard eventId={router.params.id} />", "PrivacyNoticeEditor.svelte"].map((s) => app.indexOf(s, ask));
  assert.ok(wait > 0 && ask > wait && pages.every((p) => p > ask), "both checks come before the pages they guard");
  assert.match(app.slice(ask, pages[0]), /<button class="btn btn--primary" onclick=\{\(\) => loginRequest\.request\(/);
  assert.match(app, /\{#key openFor\} <DashboardIndex \/> \{\/key\}/);
  assert.match(app, /\{#key openFor\} <Dashboard eventId=\{router\.params\.id\} \/> \{\/key\}/);

  const tab = read("lib/creator/builder/tabs/EventsTab.svelte").replace(/\s+/g, " ");
  assert.match(tab, /loadState === "unauth"\}.{0,260}<button class="retry-btn" onclick=\{signIn\}>Sign in<\/button>/);
  assert.match(tab, /const ok = await loginRequest\.request\(\{ context: "creator" \}\); if \(ok\) await loadEvents\(\);/);
});
