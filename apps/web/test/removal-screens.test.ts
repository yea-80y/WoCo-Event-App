/**
 * The passkey-removal screens (#186): loaded only when there is something to say, the
 * confirm says what a removal does, and an unfinished one is finished by the person.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (p: string) => readFileSync(new URL(p, import.meta.url), "utf8");

test("the status loads lazily, in both shells, only when there is something to say", () => {
  for (const shell of ["CreatorShell", "AttendeeShell"]) {
    const src = read(`../src/lib/layouts/${shell}.svelte`);
    assert.match(
      src,
      // 5b4b-3 PR 3: and a removal owed that this sign-in can finish - on every screen (rule 3.3 ii).
      /\{#if auth\.removalProgress \|\| auth\.pendingRemoval \|\| auth\.removalDone \|\| auth\.keyRingNotice \|\| \(auth\.doorsOwed\.length > 0 && auth\.owedFinish === "here"\)\}\s*\{#await import\("\.\.\/components\/passkeys\/KeyRingStatus\.svelte"\)/,
      shell,
    );
  }
});

test("5b4b-1: what the status says - a removal whose server step did not finish, and an account key this device does not expect", () => {
  const status = read("../src/lib/components/passkeys/KeyRingStatus.svelte");
  const done = status.slice(status.indexOf("{:else if auth.removalDone}"), status.indexOf('{:else if auth.keyRingNotice === "changed"}'));
  // The lock-out's own sentences, from one place (removal-steps.ts), under "isn't fully removed yet".
  assert.match(done, /\{#each unfinishedLines\(done\.unfinished\) as line \(line\)\}/);
  assert.match(done, /\{:else if done\.removed\}[\s\S]*\{:else\}\s*<p class="title">\{done\.emailSignIn \? EMAIL_OFF_PARTLY_TITLE : done\.code \? "The recovery code isn't fully removed yet\." : "The passkey isn't fully removed yet\."\}<\/p>/);
  // Its own notice, shown and dismissed - never a move, never read as "this device lacks keys".
  const attention = status.slice(status.indexOf('{:else if auth.keyRingNotice === "attention"}'), status.indexOf('{:else if auth.keyRingNotice === "keyless"}'));
  assert.match(attention, /<div class="box warn" role="alert">\s*<p class="body">\s*Your account's key for managing your events isn't the one this device expects\./);
  assert.match(attention, /onclick=\{auth\.dismissKeyRingNotice\}>OK</);
  const undelivered = read("../src/lib/creator/dashboard/UndeliveredTickets.svelte");
  assert.match(undelivered, /r\.code === "CANNOT_OPEN"\s*\?\s*auth\.keyRingNotice === "keyless" \|\| auth\.keyRingNotice === "changed"\s*\?/);
  // A Your-passkeys row whose removal stopped half-way says so, and its Remove finishes it.
  const screen = read("../src/lib/components/passkeys/YourPasskeys.svelte");
  assert.match(screen, /\{#if r\.removalUnfinished\}[\s\S]{0,200}Removing it didn't finish - it's still on your account\. Remove it to finish\./);
});

test("5b4b-1b: a removal still being confirmed (no safe head in time) never says 'didn't finish' - its own words, the same button", () => {
  const status = read("../src/lib/components/passkeys/KeyRingStatus.svelte");
  const box = status.slice(status.indexOf("{:else if auth.pendingRemoval}"), status.indexOf("{:else if auth.removalDone}"));
  // The words are the thrown error's, from one place (rotate.ts), so the box and Your passkeys never disagree.
  assert.match(status, /import \{ FLIP_UNCONFIRMED_MESSAGE, relistedMessage \} from "\.\.\/\.\.\/keyring\/rotate\.js";/);
  // An owed move left over (5b4b-3 PR 3 rule 1.8) never says the passkey still works: it is already off.
  assert.match(
    box,
    /\{#if auth\.pendingRemoval\.confirming\}\s*<p class="body">\{auth\.pendingRemoval\.code \? OLD_CODE_CONFIRMING_MESSAGE : FLIP_UNCONFIRMED_MESSAGE\}<\/p>\s*\{:else if auth\.pendingRemoval\.owed\}\s*(<!--[^]*?-->\s*)?<p class="title">Removal didn't finish\.<\/p>\s*<p class="body">\{OWED_BOX_BODY\}<\/p>\s*\{:else if auth\.pendingRemoval\.emailSignIn\}\s*(<!--[^]*?-->\s*)?<p class="title">\{EMAIL_OFF_UNFINISHED_TITLE\}<\/p>\s*<p class="body">\{EMAIL_OFF_UNFINISHED_BODY\}<\/p>\s*\{:else if auth\.pendingRemoval\.code\}\s*<p class="title">Removal didn't finish\.<\/p>\s*<p class="body">The recovery code still works until it does - nothing else changed\.<\/p>\s*\{:else\}\s*<p class="title">Removal didn't finish\.<\/p>\s*<p class="body">The passkey still works until it does - nothing else changed\.<\/p>\s*\{\/if\}/,
  );
  assert.match(box, /onclick=\{finish\}/, "finishing now is still offered");
});

test("5b4b-1b: Your passkeys reloads after a removal still being confirmed - the removed row never stays beside the words", () => {
  const screen = read("../src/lib/components/passkeys/YourPasskeys.svelte");
  const rm = screen.slice(screen.indexOf("async function remove("), screen.indexOf("</script>"));
  // The words sit below the list (not in the row), so they outlive the reload.
  // 5b4b-3 PR 3 (Fable rule 9a): the list is read again after ANY outcome but a cancel - this one closes the confirm too.
  assert.match(rm, /if \(e instanceof Error && e\.name === "FlipUnconfirmedError"\) confirming = null;/);
  assert.match(rm, /if \(!cancelled\) \{\s*loaded = false;\s*if \(auth\.isConnected\) await load\(\);\s*\}/);
  assert.ok(rm.indexOf('e.name === "FlipUnconfirmedError"') < rm.indexOf("if (!cancelled)"), "closed before the reload");
  const words = rm.indexOf("removeError =");
  assert.ok(words >= 0 && words < rm.indexOf('e.name === "FlipUnconfirmedError"'), "the words are set before the reload");
  assert.match(screen, /<\/ul>\s*\{#if removeError\}<p class="err" role="alert">\{removeError\}<\/p>\{\/if\}/);
});

test("an unfinished removal is finished on the person's press; the confirm names what moves", () => {
  const status = read("../src/lib/components/passkeys/KeyRingStatus.svelte");
  assert.match(status, /onclick=\{finish\}[^>]*>\{finishing \? "Finishing…" : "Finish removing"\}/);
  assert.match(status, /await auth\.finishRemoval\(\);/);
  const screen = read("../src/lib/components/passkeys/YourPasskeys.svelte");
  assert.match(screen, /WoCo gives your account new keys and moves\s+your events, websites and profile over to them\./);
  assert.match(screen, /\{removing === r\.key \? "Removing…" : "Remove passkey"\}/);
  // A hint only, never a prompt: the confirm reads no passkey.
  assert.match(screen, /void auth\.passkeysWithoutKeys\(\)\.then/);
  // The row's "needs keys" only once a ring exists: before one, every passkey has the seed.
  assert.match(screen, /if \(coOwned\) void auth\.passkeysWithoutKeys\(\{ withRing: true \}\)\.then\(\(k\) => \(needsKeys = k\)\);/);
});
