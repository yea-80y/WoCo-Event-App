/**
 * `woco.eth.limo/passkey.txt`, what an AI reads to help somebody stuck on their passkey. It
 * names buttons, messages and settings, so it is held to the app that shows them: an AI
 * sending somebody to a button that is no longer there is worse than no help.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { AI_TXT, PASSKEY_HELP_URL } from "@woco/shared/ai/instructions";
import { PASSKEY_HELP_TXT } from "@woco/shared/ai/passkey-help";
import { PASSKEY_PROVIDERS } from "@woco/shared/auth/passkey-providers";
import { passkeyCreateRefusedAdvice, passkeySetupSteps } from "../src/lib/auth/passkey-refusal-copy.ts";

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), "utf8");
const section = (title: string) => PASSKEY_HELP_TXT.split("\n## ").find((s) => s.startsWith(title))!;

test("the iPhone steps are the app's own, in its order", () => {
  const app = passkeySetupSteps("iPhone").replaceAll("your name", "their name");
  const ours = section("iPhone and iPad");
  const settings = [...app.matchAll(/Settings › [^:.]+/g)].map(([s]) => s);
  assert.equal(settings.length, 3);
  let from = 0;
  for (const s of [...settings, "Screen Time"]) {
    const at = ours.indexOf(s, from);
    assert.ok(at >= from, `${s}, in order`);
    from = at;
  }
  for (const words of ["turn on AutoFill Passwords and Passkeys", "tick Passwords", "install Apple's Passwords app from the App Store", "turn on Sync this iPhone", "a passcode must be set"]) {
    assert.ok(app.includes(words) && ours.includes(words), words);
  }
  for (const words of ["Choose how to manage your passkeys", "not More Options"]) {
    assert.ok(passkeyCreateRefusedAdvice("iPhone", true).includes(words) && ours.includes(words), words);
  }
});

test("every button it names is one the app shows", () => {
  const login = read("../src/lib/components/auth/PasskeyLogin.svelte");
  for (const label of ["Create an account", "I already have an account", "Sign in with Passkey", "Add this device"]) {
    assert.ok(PASSKEY_HELP_TXT.includes(`"${label}"`) && login.includes(label), label);
  }
  assert.ok(PASSKEY_HELP_TXT.includes(`"Need a hand?"`) && read("../src/lib/creator/builder/MultiSiteBuilder.svelte").includes(">Need a hand?</button>"));
});

test("it never lets an AI talk somebody out of their account", () => {
  const never = section("Never");
  assert.match(never, /Never tell them to delete a WoCo passkey: it is the key to their account/);
  // The app does ask for one to be deleted, when it was saved where it can never work.
  assert.match(never, /The one exception is when WoCo's own message says it cannot be used and names the one to delete/);
  assert.match(read("../src/lib/auth/passkey-account.ts"), /so it can't be used\. ` \+\s*`Delete the /);
  assert.match(never, /Never tell them to reset or clear their password manager/);
  assert.match(never, /Never ask for a password, PIN or code/);
  assert.match(never, /Never suggest a security key, or the browser's own QR code/);
  assert.ok(PASSKEY_HELP_TXT.indexOf("## Never") < PASSKEY_HELP_TXT.indexOf("## Which button"), "before any step: a reader may stop early");
  assert.match(section("Which button"), /makes a second, empty account/);
});

test("where a passkey works comes from the app's table, and ai.txt says where the page is", () => {
  for (const id of ["apple-passwords", "google-password-manager", "samsung-pass", "windows-hello"] as const) {
    assert.ok(section("It worked on one device").includes(`- ${PASSKEY_PROVIDERS[id].name}. ${PASSKEY_PROVIDERS[id].worksOn}.\n`), id);
  }
  assert.equal(PASSKEY_HELP_URL, "https://woco.eth.limo/passkey.txt");
  assert.ok(AI_TXT.includes(PASSKEY_HELP_URL));
  assert.ok(PASSKEY_HELP_TXT.length < 5_500, "assistants often read a page through a summary: keep it short");
  assert.doesNotMatch(PASSKEY_HELP_TXT, /—|PRF|undefined|\$\{/);
});
