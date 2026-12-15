/**
 * The website builder opens only for a Stripe-verified organiser (owner 2026-12-15),
 * the same up-front rule as the event form and broadcasts. The server refuses every
 * website save, logo upload and go-live without it (server test
 * storage-doors-unverified); this pins the front door so nobody designs a whole site
 * and meets the refusal only at Publish.
 *
 * MUTATION: drop the gate branch, move it below the sites list or the editor, key the
 * answer by anything but the account, or let a missing answer count as verified, and a
 * case goes red.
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
  assert.match(markup.slice(gate, list), /<BuilderStripeGate bind:verified=\{stripeVerdicts\[gateAccount\]\} \/>/);
});

test("an answer belongs to the account it was asked for, and none means not yet", () => {
  assert.match(BUILDER, /const gateAccount = \$derived\(auth\.isConnected && auth\.parent \? auth\.parent\.toLowerCase\(\) : ''\);/);
  assert.match(BUILDER, /const stripeVerified = \$derived\(stripeVerdicts\[gateAccount\] \?\? null\);/);
  assert.match(BUILDER, /\{#key gateAccount\}\s*<BuilderStripeGate/);
});

test("the front door asks the same Stripe question as every other gate", () => {
  assert.match(GATE, /import StripeVerifyGate from "\.\.\/events\/StripeVerifyGate\.svelte";/);
  assert.match(GATE, /<StripeVerifyGate\s+bind:verified/);
});
