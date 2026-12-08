/**
 * Stripe set-up is for organisers, and organising needs a passkey (#746). The server
 * cannot tell a passkey smart account from an email one (`routes/stripe.ts`
 * requireSmartAccountOrganiser), so the app is the check - in the two components every
 * Stripe entry goes through, not at each screen. Found 2026-10-08: Profile's Wallet tab
 * and its name picker sent an email account into Stripe onboarding.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { canOrganise } from "../src/lib/auth/organiser-account.js";
import { nameLockFrom } from "../src/lib/attendee/gate/name-lock.js";

const read = (p: string) => readFileSync(new URL(p, import.meta.url), "utf8");
const ORGANISER = 'const organiser = $derived(!auth.isConnected || canOrganise(auth.doors));';

test("only an account every way into which holds its keys organises; a check under way is never a refusal", () => {
  // `auth.doors` (5b4b-3): what the account holds, never how this person signed in.
  assert.equal(canOrganise("yes"), true);
  assert.equal(canOrganise("checking"), true);
  assert.equal(canOrganise("no"), false);
});

test("both Stripe components refuse any other account, in the markup and on the button", () => {
  for (const file of ["StripeConnect", "StripeConnectModal"]) {
    const src = read(`../src/lib/creator/dashboard/${file}.svelte`);
    assert.ok(src.includes(ORGANISER), `${file}: organiser check`);
    assert.match(src, /async function handleConnect\(\) \{\n\s*if \(!organiser\) return;/, `${file}: handleConnect`);
    const cont = file === "StripeConnect" ? "handleContinueOnboarding" : "handleContinue";
    assert.match(src, new RegExp(`async function ${cont}\\(\\) \\{\\n\\s*if \\(!organiser\\) return;`), `${file}: ${cont}`);
    assert.ok(src.includes("{#if !organiser}"), `${file}: markup`);
  }
  const modal = read("../src/lib/creator/dashboard/StripeConnectModal.svelte");
  assert.ok(modal.indexOf("{#if !organiser}") < modal.indexOf("{:else if loading}"), "refused before any status shows");
  const panel = read("../src/lib/creator/dashboard/StripeConnect.svelte");
  assert.ok(panel.indexOf("{#if !organiser}") < panel.indexOf('<div class="stripe-panel"'));
});

test("Profile's Wallet tab offers card payments to organisers only", () => {
  const tab = read("../src/lib/components/profile/WalletTab.svelte");
  const branch = tab.slice(tab.indexOf("{#if auth.isConnected && !canOrganise(auth.doors)}"), tab.indexOf("{:else if auth.isConnected}"));
  assert.ok(branch.length > 0);
  assert.doesNotMatch(branch, /Card Payments|payouts/);
});

test("the name picker shows its Stripe panel to organisers only, from the server verdict", () => {
  // The lock is the server's unlock verdict through one rule (attendee/gate/name-lock.ts),
  // never a Stripe read of the picker's own. The rule itself keeps the panel, and its
  // "Set up Stripe" button, from every account that cannot organise - even one the
  // server calls locked, since the claim's refusal opens the unlock flow instead.
  const lock = nameLockFrom({ connected: true, organiserKind: canOrganise("no"), gate: { gated: false }, gateLoading: false });
  assert.equal(lock, "open", "an account that cannot organise never sees the Stripe panel");
  assert.equal(
    nameLockFrom({ connected: true, organiserKind: canOrganise("yes"), gate: { gated: false }, gateLoading: false }),
    "locked",
  );
  const picker = read("../src/lib/creator/builder/SubENSPicker.svelte");
  assert.ok(picker.includes("organiserKind: canOrganise(auth.doors),"), "the picker feeds the rule the same check");
  assert.ok(picker.includes('{#if lock !== "open"}'), "the panel branches on the rule's answer alone");
  assert.doesNotMatch(picker, /getStripeAccountStatus|stripeStatus/, "no Stripe read of its own");
  assert.doesNotMatch(picker, /Connect wallet/);
});
