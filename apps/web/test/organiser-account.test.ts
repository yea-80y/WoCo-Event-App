/**
 * Organising needs a passkey account (#746 step 5, Fable consult 8 Q5): the
 * workspace opens only for one, deep links included, and "Start hosting" offers
 * no other way in. The server half (a wallet account cannot start Stripe
 * onboarding) is apps/server/test/organiser-passkey-gate.test.ts.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  canOrganise,
  isOrganiserSignIn,
  ORGANISER_DOORS_MESSAGE,
  ORGANISER_NEW_PASSKEY_NOTE,
  ORGANISER_OWED_MESSAGE,
  ORGANISER_PASSKEY_MESSAGE,
  organiserRefusal,
  PASSKEY_ONLY_RECOVERY_NOTE,
} from "../src/lib/auth/organiser-account.js";

const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf8");

test("organising follows what the account holds (auth.doors, 5b4b-3), never the sign-in kind", () => {
  assert.equal(canOrganise("yes"), true);
  // A check under way is never shown as a refusal: every organiser action waits for `confirmDoors`.
  assert.equal(canOrganise("checking"), true);
  assert.equal(canOrganise("no"), false);
  assert.equal(PASSKEY_ONLY_RECOVERY_NOTE, "If every passkey is lost, the account can't be recovered.");
  // A passkey sign-in is told what is missing; any other is offered a passkey account.
  assert.equal(organiserRefusal(true), ORGANISER_DOORS_MESSAGE);
  assert.equal(organiserRefusal(false), ORGANISER_PASSKEY_MESSAGE);
  // 5b4b-3 PR 3: a removal owed is said as that to a passkey sign-in - it has an action; any other is offered a passkey.
  assert.equal(organiserRefusal(true, true), ORGANISER_OWED_MESSAGE);
  assert.equal(organiserRefusal(false, true), ORGANISER_PASSKEY_MESSAGE);
  assert.ok(!/quantum|—/i.test(ORGANISER_OWED_MESSAGE));
  assert.ok(!/quantum|—/i.test(ORGANISER_DOORS_MESSAGE));
  // Owner rule (a): the rule's own source tests no login kind.
  const src = read("../src/lib/auth/organiser-account.ts");
  assert.doesNotMatch(src.slice(src.indexOf("export function canOrganise")), /"passkey"|"web3auth"|kind/);
});

test("a passkey sign-in on an account not ready to host is told what is missing, never offered a new account", () => {
  const page = read("../src/lib/creator/gate/OrganiserNeedsPasskey.svelte");
  const markup = page.slice(page.indexOf('<section class="needs-passkey">'));
  const branch = markup.slice(0, markup.indexOf('{:else if auth.kind === "web3auth" || auth.onePressRunning}'));
  // 5b4b-3 PR 3b: not while a one press runs - this device switches to the new passkey under its card.
  assert.match(branch, /^<section class="needs-passkey">\s*\{#if auth\.kind === "passkey" && !auth\.onePressRunning\}/, "the first branch");
  // Where a press stopped after the switch, said here: the card that started it is gone by then.
  assert.match(branch, /\{#if auth\.onePressNotice\}<p class="error" role="alert">\{auth\.onePressNotice\}<\/p>\{\/if\}/);
  // A removal owed is said first: it has an action (5b4b-3 PR 3 rule 3.3 iii).
  assert.match(branch, /<p>\{auth\.doorsOwed\.length > 0 \? ORGANISER_OWED_MESSAGE : ORGANISER_DOORS_MESSAGE\}<\/p>/);
  // The press's notice goes once the person goes to act on it (Fable 3b N3).
  assert.match(branch, /onclick=\{\(\) => \{\n\s+auth\.dismissOnePressNotice\(\);\n\s+navigate\("\/account"\);\n\s+\}\}>Your passkeys<\/button/);
  assert.doesNotMatch(branch, /createPasskeyAccount|UpgradeToPasskey|ORGANISER_PASSKEY_MESSAGE/);
  // Both Stripe screens pick their words the same way.
  for (const file of ["StripeConnect", "StripeConnectModal"]) {
    const src = read(`../src/lib/creator/dashboard/${file}.svelte`);
    assert.ok(src.includes('{organiserRefusal(auth.kind === "passkey", auth.doorsOwed.length > 0)}'), file);
    assert.doesNotMatch(src, /\{ORGANISER_PASSKEY_MESSAGE\}/, `${file}: never the old words alone`);
  }
});

test("every organiser action waits for the doors' answer under Safe, before anything is asked", () => {
  const store = read("../src/lib/auth/auth-store.svelte.ts");
  const fn = store.slice(store.indexOf("async function ensureOrganiserUnlock("));
  const doors = fn.indexOf("await _requireDoors();");
  assert.ok(doors > 0, "the doors are read");
  assert.ok(doors < fn.indexOf('if (_kind !== "passkey") return;'), "before the Kernel's kind gate, so every sign-in kind meets it");
  // The hold asked of this account's own signer (safe-removal gaps, gap 1): another account's or older keys' hold is
  // not this one's.
  const held = fn.indexOf("if (await _writesHeldHere()) throw new ShownError(WRITES_HELD_MESSAGE);");
  assert.ok(held >= 0 && held < doors, "a removal under way is said first: it is the true reason");
  assert.ok(doors < fn.indexOf("_expireUnlockIfDue()"), "before anything is asked");
});

test("the note for a new organiser account: positive, no em dash, never against email", () => {
  assert.equal(
    ORGANISER_NEW_PASSKEY_NOTE,
    "There's no password to reset - your passkey is how you get in. Once you're set up, add a backup passkey or a second device so a lost phone never locks you out.",
  );
  assert.ok(!ORGANISER_NEW_PASSKEY_NOTE.includes("—"));
  assert.ok(!/quantum|email|insecure/i.test(ORGANISER_NEW_PASSKEY_NOTE));
  // UpgradeToPasskey's confirm step still says the plain fact before an account gives up its email.
  assert.ok(read("../src/lib/creator/gate/UpgradeToPasskey.svelte").includes("{PASSKEY_ONLY_RECOVERY_NOTE}"));
});

test("the workspace checks before ANY organiser route, so a deep link lands on the explanation", () => {
  const app = read("../src/CreatorApp.svelte");
  const markup = app.slice(app.indexOf("<CreatorShell>"));
  // `|| auth.onePressRunning`: the one press keeps the gate (and its card) up through its switch (5b4b-3 PR 3b R2).
  const gate = markup.indexOf('{#if auth.ready && auth.isConnected && (!canOrganise(auth.doors) || auth.onePressRunning) && router.route !== "profile" && router.route !== "account"}');
  assert.ok(gate > 0, "the gate exists");
  for (const route of ["creator-home", "create", "dashboard", "audience", "payouts", "stripe-return"]) {
    const at = markup.indexOf(`router.route === "${route}"`);
    assert.ok(at > gate, `${route} sits behind the gate`);
  }
});

test("an organiser sign-in is decided by where it was asked from", () => {
  // Start hosting, and the organiser portal's own Sign in.
  assert.equal(isOrganiserSignIn("invite", "neutral"), true);
  assert.equal(isOrganiserSignIn("creator", "attendee"), true);
  // Any organiser screen's bare Sign in button.
  assert.equal(isOrganiserSignIn(undefined, "creator"), true);
  // Attendees keep email, including an explicit attendee/ticket ask on an organiser screen.
  for (const surface of ["attendee", "neutral", undefined]) assert.equal(isOrganiserSignIn(undefined, surface), false);
  assert.equal(isOrganiserSignIn("attendee", "creator"), false);
  assert.equal(isOrganiserSignIn("ticket", "creator"), false);
});

test("an organiser sign-in offers a passkey only, and says how the account is kept only while one is created", () => {
  const modal = read("../src/lib/components/auth/LoginModal.svelte");
  assert.match(modal, /const organiserSignIn = \$derived\(isOrganiserSignIn\(loginRequest\.context, router\.surface\)\)/);
  const only = modal.indexOf("{#if !organiserSignIn}", modal.indexOf("<PasskeyLogin"));
  assert.ok(only > 0 && only < modal.indexOf("<Web3AuthLogin", only) && only < modal.indexOf('class="wallet-door"'));
  assert.match(modal, /<PasskeyLogin\s+organiser=\{organiserSignIn\}/);
  const passkey = read("../src/lib/components/auth/PasskeyLogin.svelte");
  // Not on the sign-in screen: every returning organiser saw it, and "link a
  // second device once you're in" is refused until the account is unlocked.
  assert.ok(!passkey.includes("PASSKEY_ONLY_RECOVERY_NOTE") && !passkey.includes("recovery-note"));
  // In the scene of an organiser's CREATE only - the mode comes from the button that started it.
  assert.ok(passkey.includes("onstart?.(mode);"));
  assert.ok(modal.includes('onstart={(mode) => start("passkey", mode === "create")}'));
  assert.match(modal, /function start\(method: Method, create = false\) \{\s*authing = method;\s*creatingPasskey = create;/);
  const scene = modal.slice(modal.indexOf("{#if authing && sceneShown}"), modal.indexOf("{#if !offCanonicalHost}"));
  assert.match(scene, /\{#if authing === "passkey" && creatingPasskey && organiserSignIn\}\s*<!--[^>]*-->\s*<p class="scene-note">\{ORGANISER_NEW_PASSKEY_NOTE\}<\/p>/);
  assert.equal(modal.split("ORGANISER_NEW_PASSKEY_NOTE").length - 1, 2, "imported once, shown once");
  // A browser with no passkeys gets a way out, never an empty sheet.
  assert.match(passkey, /\{:else if checked && organiser\}[\s\S]*?can't use passkeys, and organising needs one/);
});

test("the organiser portal's Profile tab asks for an organiser sign-in", () => {
  const shell = read("../src/lib/layouts/CreatorShell.svelte");
  assert.match(shell, /loginRequest\.request\(\{ context: "creator" \}\)/);
});
