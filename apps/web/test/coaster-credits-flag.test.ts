/**
 * Coaster credits are OFF (FEATURES.coasterCreditsAllowed, owner 2026-12-03) until the
 * rail is rebuilt for the coaster credits campaign. Every way into it in the app is
 * closed by the flag: the /coaster route, the profile's Credits list and its feed read,
 * the verify page's count, and the sign-out warning about unsent laps (it points at
 * the coaster page). The server half is apps/server/test/coaster-credits-flag-gate.test.ts.
 *
 * MUTATION: drop any one gate below and its case goes red.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { FEATURES } from "@woco/shared";

const src = (p: string) => readFileSync(new URL(`../src/${p}`, import.meta.url), "utf8");

test("the flag is off", () => {
  assert.equal(FEATURES.coasterCreditsAllowed, false);
});

test("router: /coaster/:subject matches only with the flag on", () => {
  assert.match(
    src("lib/router/router.svelte.ts"),
    /const coasterMatch = FEATURES\.coasterCreditsAllowed \? path\.match\(\/\^\\\/coaster\\\//,
  );
});

test("profile: the Credits section and its feed read are behind the flag", () => {
  const s = src("lib/attendee/passport/PassportTab.svelte");
  assert.match(s, /onMount\(async \(\) => \{\s*if \(!FEATURES\.coasterCreditsAllowed\) return;\s*try \{\s*const \{ readMyCredits \}/);
  const open = s.indexOf("{#if FEATURES.coasterCreditsAllowed}");
  assert.ok(open > 0, "the section is wrapped");
  const section = s.slice(open, s.indexOf("{/if}\n\n  <section>", open) + 5);
  assert.match(section, /<h2 class="section-label">Credits<\/h2>/);
  assert.match(section, /Tap a coaster to add a lap/);
  // Nothing about coasters is left outside the wrapped section's markup.
  const markup = s.slice(s.indexOf("</script>"));
  assert.equal(markup.replace(section, "").search(/coaster|Credits<\/h2>/i), -1);
});

test("verify page: says it is paused and never asks the counter", () => {
  const s = src("VerifyApp.svelte");
  assert.match(s, /onMount\(\(\) => \{\s*if \(!FEATURES\.coasterCreditsAllowed\) return;\s*void check\(\);/);
  assert.match(s, /<main[^>]*>\s*\{#if !FEATURES\.coasterCreditsAllowed\}/, "the paused notice is the first branch");
});

test("sign-out: no unsent-laps warning while the coaster page is gone", () => {
  assert.match(
    src("lib/components/auth/SessionStatus.svelte"),
    /if \(!opts\.discard && FEATURES\.coasterCreditsAllowed\) \{\s*const found = unsentLapsOnDevice/,
  );
});
