/**
 * The Keep page's screens and the places around it (spec-receipt-note 5.2, section 10
 * "the Keep page does nothing on load", 13a items 6 and 11):
 * - KeepPage's load reads only the link and this device (`acceptKeepLink`,
 *   `listDeviceReceipts`); every network step in KeepCard is a button press;
 * - the save takes keys from a CONFIRMED-current account secret;
 * - sign-out clears the receipt feed hints and the receipts kept on the device;
 * - the payment page says where the receipt is and never carries a secret.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { forgetVersionHintsUnder, hintKey } from "../src/lib/swarm/content-feed.ts";
import { ascending, inOrder } from "./order.ts";

const read = (rel: string) => readFileSync(join(fileURLToPath(new URL(".", import.meta.url)), "../src", rel), "utf8");
const scriptOf = (svelte: string) => svelte.slice(svelte.indexOf("<script"), svelte.indexOf("</script>"));

/** The body of `name`'s declaration in a script: `async function name(` ... up to the next top-level function. */
function fnBody(script: string, name: string): string {
  const at = script.search(new RegExp(`(async )?function ${name}\\(`));
  assert.ok(at >= 0, `${name} is declared`);
  const next = script.slice(at + 1).search(/\n  (async )?function \w+\(|\n  onMount\(|\n  const \w+ = \$derived/);
  return next === -1 ? script.slice(at) : script.slice(at, at + 1 + next);
}

const NETWORK = /showReceipt|saveToAccount|finishErase|fetchHoldingBox|eraseServerCopy|keepInAccount|pickupHolding|erasePickup|getEvent|fetch\(|loginRequest|ensureAccountSetup|getAccountSecrets/;

test("KeepPage on load: only the link and this device - no network step, no sign-in", () => {
  const script = scriptOf(read("lib/attendee/keep/KeepPage.svelte"));
  assert.doesNotMatch(script, /\$effect/, "nothing runs on a state change either");
  const mount = script.slice(script.indexOf("onMount("));
  assert.match(mount, /void loadLocal\(\);\s*return onKeepLink\(\(\) => void loadLocal\(\)\);/);
  const load = fnBody(script, "loadLocal");
  assert.doesNotMatch(load, NETWORK);
  assert.match(load, /acceptKeepLink\(fragment, \{ device \}\)/);
  // The latest link decides the warning: a good one after a broken one clears it.
  assert.match(load, /malformed = got === "malformed";/);
  assert.match(load, /device\.listDeviceReceipts\(\)/);
  // A storage failure puts the link back in memory, QUIETLY: never dropped, and never a
  // notification its own listener would answer with another failing attempt (Fable 3b).
  assert.match(load, /catch \{[\s\S]*?if \(fragment\) returnKeepLink\(fragment\);/);
  assert.doesNotMatch(script, /holdKeepLink/);
  assert.doesNotMatch(fnBody(script, "reload"), NETWORK);
});

test("KeepCard: every network step is a button press; on mount only the device's own box, checked again", () => {
  const card = read("lib/attendee/keep/KeepCard.svelte");
  const script = scriptOf(card);
  assert.doesNotMatch(script, /\$effect/);
  // Mount runs one LOCAL step (Fable 3b, carried to 3c): the device's box re-checked, so a
  // page that reloaded mid-save offers Save at once. Given the device store alone.
  assert.equal(script.match(/onMount\(/g)!.length, 1);
  assert.match(script, /onMount\(\(\) => \{\s*void recheck\(\);\s*\}\);/);
  const recheck = fnBody(script, "recheck");
  assert.doesNotMatch(recheck, NETWORK);
  assert.doesNotMatch(recheck, /liveKeepFlowDeps|loadTitle/);
  assert.match(recheck, /flow\.recheckDeviceBox\(kept\.pickupId, \{ device \}\)/);
  assert.equal((script.match(/(?<!function )\brecheck\(\)/g) ?? []).length, 1, "called from mount only");
  // The network steps live in the press handlers...
  assert.match(fnBody(script, "show"), /showReceipt\(/);
  assert.match(fnBody(script, "save"), /saveToAccount\(/);
  assert.match(fnBody(script, "eraseAgain"), /finishErase\(/);
  // ...and those handlers are reached only from buttons.
  const markup = card.slice(card.indexOf("</script>"));
  for (const name of ["show", "save", "eraseAgain"]) {
    assert.match(markup, new RegExp(`onclick=\\{${name}\\}`), name);
    assert.equal((script.match(new RegExp(`(?<!function )\\b${name}\\(\\)`, "g")) ?? []).length, 0, `${name} is never called from the script itself`);
  }
  // The event name: cache first, one read of the public page only after a press shows the receipt.
  assert.match(fnBody(script, "show"), /void loadTitle\(/);
  assert.equal(script.match(/loadTitle\(/g)!.length, 2, "declared once, called once - from show()");
});

test("KeepCard save: keys from the CURRENT, confirmed generation; key material zeroed after", () => {
  const save = fnBody(scriptOf(read("lib/attendee/keep/KeepCard.svelte")), "save");
  assert.match(save, /loginRequest\.request\(\{ context: "receipt" \}\)/);
  assert.match(save, /auth\.ensureAccountSetup\(\{ identity: true \}\)/);
  assert.match(save, /auth\.getAccountSecrets\(\{ toSeal: true \}\)/);
  assert.match(save, /holdingGenKeysOf\(secrets\.current\)/);
  assert.doesNotMatch(save, /secrets\.all/, "never an older generation to save under");
  assert.match(save, /finally \{\s*orderSecretKey\?\.fill\(0\);/);
});

test("KeepCard: receipts are saved only to an account every way into which holds its keys - else the ticket email keeps it", () => {
  const card = read("lib/attendee/keep/KeepCard.svelte");
  const save = fnBody(scriptOf(card), "save");
  // Checked right after any sign-in, before a key is asked for or derived: of the ACCOUNT (`auth.confirmDoors`, 5b4b-3),
  // never of the sign-in kind (owner rule (a)).
  const signIn = save.indexOf('loginRequest.request({ context: "receipt" })');
  const check = save.indexOf("if (!(await auth.confirmDoors())) {");
  assert.ok(signIn >= 0 && check > signIn && check < save.indexOf("auth.ensureAccountSetup("), "after the sign-in, before any key");
  // Not an error after an email sign-in: no red line, the status line below says it.
  assert.doesNotMatch(save, /problem = PASSKEY_ONLY/);
  // Read again after the waits, before anything is opened or saved.
  const recheck = save.indexOf("if (!secrets || !account || !(await auth.confirmDoors())) {");
  ascending("after the secrets wait, before any copy", save.indexOf("auth.getAccountSecrets("), recheck, save.indexOf('import("../../holding/account-copy.js")'));
  assert.doesNotMatch(save, /auth\.kind !== "passkey"|auth\.kind === "passkey"/);
  // The page's own lede never tells an email account to save to it.
  assert.match(read("lib/attendee/keep/KeepPage.svelte"), /Save it to a WoCo account with a passkey to keep it\./);
  assert.doesNotMatch(read("lib/attendee/keep/KeepPage.svelte"), /free WoCo account/);
  // An email sign-in is never told a passkey is enough: adding one leaves email sign-in on (5b4b-3 PR 2).
  assert.match(card, /const PASSKEY_ONLY_WORDS =\s*"Your receipt is in your ticket email - keep that email\. Your account can keep it too once it signs in with passkeys only\.";/);
  // A passkey sign-in on an account still waiting for a door is told what is missing, never offered a passkey - by
  // what the sign-in holds, not its kind.
  assert.match(card, /const PASSKEY_ONLY = \$derived\(auth\.holdsBoxSeed \? DOORS_NOT_READY : PASSKEY_ONLY_WORDS\);/);
  // Every device copy goes at sign-out (device-store.ts): the device is never named as where it stays.
  for (const name of ["PASSKEY_ONLY_WORDS", "DOORS_NOT_READY"]) {
    const words = card.match(new RegExp(`const ${name} =\\s*"([^"]*)";`))?.[1];
    assert.ok(words, name);
    assert.doesNotMatch(words, /device|—/, name);
  }
  // Signed in with one already: no Save button, the same words instead. "checking" is not a refusal.
  assert.match(card, /const passkeyOnly = \$derived\(auth\.isConnected && auth\.doors === "no"\);/);
  assert.match(card, /\{#if checked && !savedHere && !passkeyOnly\}\s*<button class="btn btn--primary"/);
  assert.match(card, /\{#if checked && !savedHere && passkeyOnly && !problem\}\s*<p class="status">\{PASSKEY_ONLY\}<\/p>/);
  assert.doesNotMatch(card, /quantum|insecure|not secure|less secure/i, "the passkey is described by what it does");
  // The sign-in it opens says so before the choice, not after.
  const modal = read("lib/components/auth/LoginModal.svelte");
  assert.match(modal, /\{:else if loginRequest\.context === "receipt"\}[\s\S]{0,200}<p class="context-sub">Sign in with a passkey, or create a free account with one\. Your private receipt is saved into it\.<\/p>/);
  // The email button stays (passkey refusals point "below" to it) but is never promoted there,
  // and the line under it says where an email account's receipt is.
  assert.match(modal, /const receiptSignIn = \$derived\(loginRequest\.context === "receipt"\);/);
  assert.match(modal, /<Web3AuthLogin oncomplete=\{handleComplete\}[^\n]*lastUsed=\{sheet === "email" && !receiptSignIn\}/);
  assert.match(modal, /lastUsed=\{sheet === "email" && !receiptSignIn\}[^\n]*\/>\s*\{#if receiptSignIn\}\s*<p class="receipt-note">With email or social sign-in, your receipt stays in your ticket email\.<\/p>/);
  // In an app's built-in browser no passkey can be made, so no email fallback is offered for a receipt.
  assert.match(modal, /\{#if receiptSignIn\}\s*<p class="in-app-invite">Receipts are kept in accounts with a passkey, which this browser can't create\. Open the Keep my receipt link from your ticket email in your browser\.<\/p>\s*\{:else if !organiserSignIn\}\s*<div class="group-label"><span>Or try here anyway<\/span><\/div>/);
  // No wallet door on the receipt sheet: a wallet account's keys come from a signature too.
  assert.match(modal, /\{#if !organiserSignIn && !receiptSignIn\}\s*\{#if FEATURES\.walletLoginAllowed\}/);
});

test("KeepCard wording: the order's keys, never 'valid'; no 'never' claims", () => {
  const card = read("lib/attendee/keep/KeepCard.svelte");
  const markup = card.slice(card.indexOf("</script>"), card.indexOf("<style>"));
  assert.match(markup, /Your order's keys/);
  const copy = card
    .slice(0, card.indexOf("<style>"))
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\/\/.*$/gm, "");
  assert.doesNotMatch(copy, /\bvalid\b/i);
  // Words in quotes on one line: what the screen can say.
  assert.doesNotMatch(copy, /"[^"\n]*\bnever\b[^"\n]*"/i);
});

test("sign-out: the receipt feed hints go, every other hint stays", () => {
  const store = new Map<string, string>();
  const ls = {
    get length() { return store.size; },
    key: (i: number) => [...store.keys()][i] ?? null,
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
  };
  (globalThis as { localStorage?: unknown }).localStorage = ls;
  try {
    const owner = "0x" + "ab".repeat(20);
    store.set(hintKey(owner, "woco/holding/v1/" + "11".repeat(32)), "3");
    store.set(hintKey(owner.toUpperCase().replace("0X", "0x"), "woco/holding/v1/" + "22".repeat(32)), "0");
    store.set(`woco:cfb:${"ab".repeat(20)}:woco/holding/v1/${"33".repeat(32)}`, "1");
    store.set(hintKey(owner, "woco/profile/data/" + owner), "4");
    store.set("woco:cache:collection:x", "{}");
    assert.equal(forgetVersionHintsUnder("woco/holding/v1/"), 3);
    assert.deepEqual([...store.keys()].sort(), [hintKey(owner, "woco/profile/data/" + owner), "woco:cache:collection:x"].sort());
  } finally {
    delete (globalThis as { localStorage?: unknown }).localStorage;
  }
});

test("sign-out: every clear drops the hints and the SAVED device receipts; every sign-out drops them all", () => {
  const auth = read("lib/auth/auth-store.svelte.ts");
  const clear = auth.slice(auth.indexOf("async function clearAllAuth()"), auth.indexOf("// A pending empty-accounts logout"));
  assert.match(clear, /await step\("holding-hints", async \(\) => \{[\s\S]*?forgetVersionHintsUnder\(HOLDING_TOPIC_PREFIX\);/);
  assert.match(clear, /await step\("holding-device-saved", async \(\) => \(await import\("\.\.\/holding\/device-store\.js"\)\)\.forgetSavedDeviceReceipts\(\)\);/);
  inOrder(clear, 'step("identity-keys"', 'step("holding-hints"', "after the identity keys, as every other sweep step");
  // Fable 3b condition 2: `clearAllAuth` also runs at boot for a stale session - a Keep
  // link opened seconds earlier (not saved yet) must survive it.
  assert.doesNotMatch(clear, /forgetAllDeviceReceipts/);
  // Every sign-out, forced ones included (each is a security decision): all of them go.
  const logout = auth.slice(auth.indexOf("async function logout("), auth.indexOf("async function clearAllAuth()"));
  assert.match(
    logout,
    /await clearAllAuth\(\);[\s\S]*?\n  try \{\s*await \(await import\("\.\.\/holding\/device-store\.js"\)\)\.forgetAllDeviceReceipts\(\);/,
  );
  assert.doesNotMatch(logout.slice(logout.indexOf("await clearAllAuth();")), /opts\.force/, "not gated on who asked");
  assert.equal(auth.match(/forgetAllDeviceReceipts/g)!.length, 1, "nowhere else");
});

test("KeepCard: only messages written for people reach the screen (Fable 3b condition 5)", () => {
  const script = scriptOf(read("lib/attendee/keep/KeepCard.svelte"));
  // Raw error text on two lines only: the account's own sign-in and key step, and
  // sayable()'s HoldingSaveError branch.
  assert.equal(script.split("\n").filter((l) => l.includes("e.message")).length, 2);
  // The sign-in and key step: only the key-verdict messages, never the browser's own words
  // for a cancelled passkey prompt or a network fault (Fable 3b, carried to 3c).
  // The fallback is set FIRST, so a failing import (the same network fault) still shows it.
  assert.match(
    script,
    /problem = NOT_READY;\s*try \{\s*const \{ keysVerdictMessage \} = await import\("\.\.\/\.\.\/keyring\/account-keys\.js"\);\s*const written = \[\.\.\.\(\["behind", "keyless", "foreign", "unknown", "passkeys-only"\] as const\)\.map\(keysVerdictMessage\), DOORS_UNREAD_MESSAGE\];\s*if \(e instanceof Error && written\.includes\(e\.message\)\) problem = e\.message;\s*\} catch \{/,
  );
  // 5b4b-3: the sealing keys now wait for the doors; their "couldn't check" is written for people too.
  assert.match(fnBody(script, "sayable"), /if \(HoldingSaveError && e instanceof HoldingSaveError\) return/);
  // A box that no longer checks is said plainly; nothing else gets past sayable.
  assert.match(script, /problem = e instanceof HoldingBoxRefusedError \? SAVE_REFUSED : sayable\(e, SAVE_FAILED, copy\.HoldingSaveError\);/);
  for (const name of ["show", "eraseAgain"]) assert.doesNotMatch(fnBody(script, name), /e\.message|\(e\)/, `${name} shows only its own words`);
  assert.match(read("lib/attendee/keep/KeepPage.svelte"), /A private record of your order, that only your link opens\./);
});

test("payment page: the receipt line whenever no sealed secret went with the checkout, behind the flag, and no secret on the page", () => {
  const page = read("lib/attendee/events/EventPurchased.svelte");
  // A guest, an email/Google account (never sealed to) and a passkey account whose key was not to hand all get the
  // emailed receipt (fulfilment's guest plan) - the line follows what was SENT, not who was signed in.
  assert.match(page, /\{#if FEATURES\.holdingReceiptsAllowed && _stash\.receiptInEmail\}\s*<li><span class="bullet"><\/span>Your private receipt is in your ticket email\.<\/li>/);
  // A stash from before the field: a guest's checkout only, as before.
  assert.match(page, /receiptInEmail = typeof parsed\.receiptInEmail === "boolean" \? parsed\.receiptInEmail : !linked;/);
  const claim = read("lib/attendee/events/ClaimButton.svelte");
  const pay = claim.slice(claim.indexOf("async function handleStripeCheckout()"));
  const known = pay.indexOf("const holding = await holdingPrep;");
  const stash = pay.indexOf("sessionStorage.setItem(STRIPE_FORM_KEY");
  assert.ok(known >= 0 && stash > known && stash < pay.indexOf("await createCheckoutSession({"), "written once the request is known, before the redirect");
  assert.match(pay, /linked: linkAccount,\s*receiptInEmail: !holding,/);
  assert.match(page, /FEATURES\.holdingReceiptsAllowed && !_stash\.linked\}\s*<button class="btn-secondary" onclick=\{\(\) => void loginRequest\.request\(\)\}>Create your free WoCo profile<\/button>/);
  assert.doesNotMatch(page, /#\/keep|keep-capture|holding\/derive|holdingKeepFragment/);
});
