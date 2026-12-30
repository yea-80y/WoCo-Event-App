/**
 * Where the recovery code is offered (two doors PR 4, must-do 4 and 9; T5.5): one button, in the same words every kit
 * tells its holder to look for, and pointed at after the refusals it answers.
 *
 * MUTATIONS these catch: a refusal dropped from the list; a cancel or a failed read added to it; the button's words
 * changed in one place; the button shown where accounts have no code; a moved passkey unpinned as a wrong pick.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { RECOVERY_CODE_USE_LABEL } from "../src/auth-window/code-door.ts";
import { refusalOffersCode } from "../src/lib/auth/code-offer.ts";
import { OrphanedCredentialError } from "../src/lib/auth/orphaned-credential.ts";
import {
  PasskeyAssertionUnavailableError,
  PasskeyBadPrfLengthError,
  PasskeyCeremonyCancelledError,
  PasskeyFromAnotherDeviceError,
  PasskeyPrfUnsupportedError,
} from "../src/lib/auth/passkey-account.ts";
import { answeredByPinned, PasskeyMovedError, pinOfSignIn, PASSKEY_MOVED_CODE_MESSAGE, PASSKEY_MOVED_MESSAGE } from "../src/lib/auth/passkey-moved.ts";
import { PasskeyRecordMismatchError, PasskeyRecordUnreadableError } from "../src/lib/auth/passkey-record.ts";
import { SAFE_SIGNIN_REFUSALS, SafeSignInRefusedError } from "../src/lib/auth/safe-signin.ts";

const read = (p: string) => readFileSync(new URL(`../src/${p}`, import.meta.url), "utf8");
const STORE = read("lib/auth/auth-store.svelte.ts");

test("T5.5: the code is offered after every refusal that says this passkey does not open the account", () => {
  for (const e of [
    new PasskeyRecordMismatchError(),
    new PasskeyFromAnotherDeviceError(),
    new PasskeyMovedError(true),
    new PasskeyPrfUnsupportedError(),
    new PasskeyBadPrfLengthError(),
    new OrphanedCredentialError(null, "0x00", "off the account"),
    new SafeSignInRefusedError("not-set-up"),
    new SafeSignInRefusedError("removed-or-unfinished"),
  ]) {
    assert.equal(refusalOffersCode(e), true, e.name);
  }
  // The store's own class, which a test cannot load: its name is what is matched.
  assert.match(STORE, /class DeviceRemovedError extends Error \{[^}]*this\.name = "DeviceRemovedError";/);
  const others = SAFE_SIGNIN_REFUSALS.filter((r) => r !== "not-set-up" && r !== "removed-or-unfinished");
  for (const e of [
    ...others.map((r) => new SafeSignInRefusedError(r)),
    new PasskeyRecordUnreadableError(),
    new PasskeyCeremonyCancelledError("authentication"),
    new PasskeyAssertionUnavailableError(),
    new Error("Failed to fetch"),
    undefined,
  ]) {
    assert.equal(refusalOffersCode(e), false, String(e));
  }
});

test("must-do 4: every place says exactly what the kits say, and only where accounts have codes", () => {
  const button = `>${RECOVERY_CODE_USE_LABEL}</button>`;
  const sheet = read("lib/components/auth/PasskeyLogin.svelte");
  for (const f of ["lib/components/auth/PasskeyLogin.svelte", "lib/components/auth/PasskeyHelp.svelte", "lib/components/passkeys/PasskeyMovedBanner.svelte"]) {
    assert.ok(read(f).includes(button), f);
  }
  assert.ok(read("lib/components/passkeys/RecoverWithCode.svelte").includes(`<h2>${RECOVERY_CODE_USE_LABEL}</h2>`));
  assert.ok(read("lib/components/auth/PasskeyWindowSheet.svelte").includes(`"code-recover": "${RECOVERY_CODE_USE_LABEL}"`));
  assert.match(sheet, /\{#if oncode\}\s*<button class="create-btn" class:emphasised=\{offerCode\} onclick=\{oncode\}/);
  assert.match(sheet, /offerCode = mode === "signin" && refusalOffersCode\(res\.error\);\s*if \(res\.orphaned/);
  assert.match(read("lib/components/auth/LoginModal.svelte"), /oncode=\{RECOVERY_CODE_RAIL \? \(\) => \{ close\(\); navigate\("\/recovery-code"\); \} : undefined\}/);
  assert.match(read("lib/components/passkeys/PasskeyMovedBanner.svelte"), /\{#if RECOVERY_CODE_RAIL\}\s*<button/);
  assert.match(read("lib/auth/backup-prompt.ts"), /export const RECOVERY_CODE_RAIL = ACCOUNT_STACK === "safe";/);
  assert.match(read("lib/router/router.svelte.ts"), /if \(path === "\/recovery-code" && RECOVERY_CODE_RAIL\) return \{ route: "recovery-code"/);
  assert.match(read("AttendeeApp.svelte"), /router\.route === "recovery-code"\}\s*<LazyRoute loader=\{loadRecoverWithCode\}/);
});

test("must-do 10: each window opens inside its own tap, before anything is awaited - and none for a passkey already made", () => {
  const s = read("lib/components/passkeys/RecoverWithCode.svelte");
  const fn = (name: string) => s.slice(s.indexOf(`async function ${name}(`), s.indexOf("\n  }\n", s.indexOf(`async function ${name}(`)));
  for (const [name, prime] of [
    ["enter", "    primePasskeyWindow();"],
    ["addPasskey", "if (!recovery.passkeyMade && !recovery.ended) primePasskeyWindow();"],
  ] as const) {
    const b = fn(name);
    assert.ok(b.includes(prime), name);
    assert.ok(b.indexOf(prime) < b.indexOf("await "), name);
  }
});

test("a passkey that may be on the account is never one to delete: only 'off' says so, and 'maybe' says keep it", () => {
  const s = read("lib/components/passkeys/RecoverWithCode.svelte");
  assert.match(s, /spare = recovery\.passkeyLeft;/);
  const said = (state: string) => [...s.matchAll(new RegExp(`\\{[#:](?:else )?if spare === "${state}"\\}\\s*<p class="muted">([^<]*)</p>`, "g"))].map((m) => m[1]!);
  assert.deepEqual([said("off").length, said("maybe").length, (s.match(/spare === /g) ?? []).length], [2, 2, 4]);
  for (const line of said("off")) assert.match(line, /delete it from your password manager/i);
  for (const line of said("maybe")) {
    assert.match(line, /keep it/);
    assert.doesNotMatch(line, /delete|isn't on|doesn't open/i);
  }
});

test("must-do 9: the pinned passkey's own answer is told apart from a pick of another one", () => {
  assert.equal(answeredByPinned("cred", { credentialId: "cred" }), true);
  assert.equal(answeredByPinned("cred", { credentialId: "another" }), false);
  assert.equal(answeredByPinned(null, { credentialId: "cred" }), false, "no pin of this sign-in's own: nothing is known");
  // The pin is this sign-in's own only when it gave this sign-in's key: another tab's sign-in, one closed half-way, and
  // one whose pin never saved all leave a pin that opens another account and works perfectly well.
  const key = `0x${"ab".repeat(20)}`;
  assert.equal(pinOfSignIn({ credentialId: "cred", key }, key.toUpperCase().replace("0X", "0x")), "cred");
  assert.equal(pinOfSignIn({ credentialId: "cred", key: `0x${"cd".repeat(20)}` }, key), null);
  assert.equal(pinOfSignIn({ credentialId: "cred" }, key), null, "a pin from before it kept the key");
  for (const [pin, k] of [[null, key], [{ credentialId: "cred", key }, null]] as const) assert.equal(pinOfSignIn(pin, k), null);
  // Stay signed in, keep the passkey; a code is named only where there are any.
  for (const m of [PASSKEY_MOVED_MESSAGE, PASSKEY_MOVED_CODE_MESSAGE]) assert.match(m, /Stay signed in here and keep the passkey/);
  assert.doesNotMatch(new PasskeyMovedError(false).message, /code/);
  assert.match(new PasskeyMovedError(true).message, /use your recovery code/);
  // Linking this device again needs it signed out, which the same message says not to do.
  assert.doesNotMatch(PASSKEY_MOVED_CODE_MESSAGE, /add this device/);
});

test("must-do 9: a moved passkey keeps its pin - the check comes before the unpin, on a pin read before the sheet", () => {
  const at = STORE.indexOf("async function _ensurePasskeyKey(");
  const b = STORE.slice(at, STORE.indexOf("\n}\n", at));
  const order = [
    "const pinned = await _pinnedForThisSignIn();",
    "result = await restorePasskeyAccount(",
    "if (answeredByPinned(pinned, result)) throw _passkeyMovedError();",
    "await clearPasskeyCredential();",
  ].map((s) => b.indexOf(s));
  assert.ok(order.every((i) => i >= 0), String(order));
  assert.deepEqual(order, [...order].sort((x, y) => x - y));
  assert.match(STORE, /return pinOfSignIn\(await getKV<PasskeyCredentialHandle>\(StorageKeys\.PASSKEY_CREDENTIAL\)\.catch\(\(\) => null\), _seedAddress\);/);
  // Every pin made past a sign-in names its key too.
  for (const f of ["lib/auth/auth-store.svelte.ts", "lib/auth/device-link.ts"]) {
    const pins = read(f).match(/pinPasskeyCredential\(passkeyHandleOnThisOrigin\([^)]*\)\)/g) ?? [];
    assert.ok(pins.length > 0 && pins.every((x) => /, \w+\.address\)\)$/.test(x)), `${f}: ${pins.join(" | ")}`);
  }
  // A right answer takes the banner down, whichever confirm it was given to.
  assert.match(b, /_seedAddress = result\.address;[^\n]*\n\s+_passkeyMoved = null;/);
  assert.match(STORE, /throw new Error\("That passkey opens a different account\. Use the one you signed in with\."\);\n\s+\}\n\s+_passkeyMoved = null;/);
  for (const shell of ["lib/layouts/AttendeeShell.svelte", "lib/layouts/CreatorShell.svelte"]) {
    assert.match(read(shell), /\{#if auth\.passkeyMoved\}\s*\{#await import\("\.\.\/components\/passkeys\/PasskeyMovedBanner\.svelte"\)/, shell);
  }
});
