/**
 * The website builder opens only for a Stripe-verified organiser (owner 2026-12-15),
 * the same up-front rule as the event form and broadcasts. The server refuses every
 * website save, logo upload, go-live and event add without it (server test
 * storage-doors-unverified); this pins the front door so nobody designs a whole site
 * and meets the refusal only at Publish.
 *
 * These read the source: this suite has no DOM to mount a component in. The first
 * version bound the gate's answer straight into the per-account map
 * (`bind:verified={stripeVerdicts[gateAccount]}`). The map starts empty, so that bound
 * `undefined` to a prop with a fallback, which Svelte refuses at mount
 * (props_invalid_value): the builder crashed for everyone, and a source pin that
 * matched the crashing line passed. Before changing this gate, load `#/build` signed
 * out in a real browser and check the gate renders with no page error.
 *
 * MUTATION: drop the gate branch, move it below the sites list or the editor, key the
 * answer by anything but the account the gate was opened for, let a missing answer
 * count as verified, or bind the answer into the map again, and a case goes red.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const BUILDER = readFileSync(new URL("../src/lib/creator/builder/MultiSiteBuilder.svelte", import.meta.url), "utf-8");
const GATE = readFileSync(new URL("../src/lib/creator/builder/BuilderStripeGate.svelte", import.meta.url), "utf-8");

test("the gate comes before the sites list and the editor", () => {
  const markup = BUILDER.slice(BUILDER.indexOf('<div class="builder"'));
  const gate = markup.indexOf("{:else if stripeVerified !== true}");
  const list = markup.indexOf("{:else if screen === 'my-sites'}");
  assert.ok(gate > 0, "the builder has no Stripe gate branch");
  assert.ok(list > gate, "the sites list renders before the gate is checked");
  assert.match(
    markup.slice(gate, list),
    /\{#key gateAccount\}\s*<BuilderStripeGate account=\{gateAccount\} onverdict=\{recordStripeVerdict\} \/>\s*\{\/key\}/,
  );
});

test("an answer belongs to the account it was asked for, and none means not yet", () => {
  assert.match(BUILDER, /const gateAccount = \$derived\(auth\.isConnected && auth\.parent \? auth\.parent\.toLowerCase\(\) : ''\);/);
  assert.match(BUILDER, /const stripeVerified = \$derived\(stripeVerdicts\[gateAccount\] \?\? null\);/);
  assert.match(BUILDER, /function recordStripeVerdict\(account: string, verified: boolean \| null\): void \{\s*stripeVerdicts\[account\] = verified;\s*\}/);
  // The gate names the account it was opened for, read once, and reports through an
  // effect, so a replaced copy's late Stripe answer is never filed under the next account.
  assert.match(GATE, /const askedFor = untrack\(\(\) => account\);/);
  assert.match(GATE, /\$effect\(\(\) => \{\s*const answer = verified;\s*untrack\(\(\) => onverdict\(askedFor, answer\)\);\s*\}\);/);
  assert.match(GATE, /let verified = \$state<boolean \| null>\(null\);/);
});

test("the answer is never bound into the map (props_invalid_value crashed the builder)", () => {
  assert.doesNotMatch(BUILDER, /bind:verified=\{stripeVerdicts/);
  assert.doesNotMatch(GATE, /\$bindable/);
});

test("the front door asks the same Stripe question as every other gate", () => {
  assert.match(GATE, /import StripeVerifyGate from "\.\.\/events\/StripeVerifyGate\.svelte";/);
  assert.match(GATE, /<StripeVerifyGate\s+bind:verified/);
});
