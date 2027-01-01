/**
 * Anyone may design a website; publishing needs a Stripe-verified organiser (owner
 * 2026-12-28). The server refuses every save, photo upload and go-live without it (server
 * test storage-doors-unverified). This pins the browser's half: the notice never blocks the
 * builder, and Publish asks Stripe before a passkey sheet or an upload.
 *
 * These read the source: this suite has no DOM. An earlier version bound the notice's answer
 * straight into the per-account map, which Svelte refuses at mount (props_invalid_value): the
 * builder crashed for everyone while a source pin passed. After changing it, load `#/build`
 * signed out in a real browser.
 *
 * MUTATION: put the notice back in the screen's if/else chain, key the answer by anything but
 * the account asked about, count a missing answer as verified, bind into the map, or move the
 * Stripe question after the unlock, and a case goes red.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (f: string) => readFileSync(new URL(`../src/lib/creator/builder/${f}`, import.meta.url), "utf-8");
const BUILDER = read("MultiSiteBuilder.svelte");
const GATE = read("BuilderStripeGate.svelte");

test("the notice stands beside the builder, never instead of it", () => {
  assert.match(
    BUILDER,
    /\{#if stripeVerified !== true && !arriving\}\s*\{#key gateAccount\}\s*<BuilderStripeGate account=\{gateAccount\} onverdict=\{recordStripeVerdict\} \/>\s*\{\/key\}\s*\{\/if\}/,
  );
  assert.doesNotMatch(BUILDER, /\{:else if stripeVerified/);
});

test("Publish asks Stripe before the unlock, and again before anything is sent", () => {
  const publish = BUILDER.slice(BUILDER.indexOf("async function handlePublish()"));
  const known = publish.indexOf("stripeVerified === false");
  const unlock = publish.indexOf("auth.ensureOrganiserUnlock(");
  const unknown = publish.indexOf("if (stripeVerified !== true && !(await stripeLetsPublish())) return;");
  const upload = publish.indexOf("uploadHeldPhotos(");
  assert.ok(known > 0 && known < unlock, "a known no is asked about before the passkey sheet");
  assert.ok(unknown > 0 && unknown < upload, "an unknown answer is settled before the first upload");
});

test("photos upload as they are added only for a verified organiser", () => {
  assert.match(BUILDER, /<PagesTab bind:site[^>]*canUpload=\{stripeVerified === true\}/);
  assert.match(BUILDER, /addSitePhoto\([^;]*canUpload: stripeVerified === true/, "photos added on the page itself");
  assert.match(read("add-photo.ts"), /if \(!o\.canUpload\) return holdPhoto\(base64\);\s*const res = await uploadSiteImage/);
  assert.doesNotMatch(read("SectionEditor.svelte"), /uploadSiteImage/, "one way in, the checked one");
});

test("an answer belongs to the account it was asked for, and none means not yet", () => {
  assert.match(BUILDER, /const gateAccount = \$derived\(auth\.isConnected && auth\.parent \? auth\.parent\.toLowerCase\(\) : ''\);/);
  assert.match(BUILDER, /const stripeVerified = \$derived\(stripeVerdicts\[gateAccount\] \?\? null\);/);
  assert.match(BUILDER, /function recordStripeVerdict\(account: string, verified: boolean \| null\): void \{\s*stripeVerdicts\[account\] = verified;\s*\}/);
  assert.match(GATE, /const askedFor = untrack\(\(\) => account\);/);
  assert.match(GATE, /\$effect\(\(\) => \{\s*const answer = verified;\s*untrack\(\(\) => onverdict\(askedFor, answer\)\);\s*\}\);/);
  assert.match(GATE, /let verified = \$state<boolean \| null>\(null\);/);
  assert.doesNotMatch(BUILDER, /bind:verified=\{stripeVerdicts/);
  assert.doesNotMatch(GATE, /\$bindable/);
});
