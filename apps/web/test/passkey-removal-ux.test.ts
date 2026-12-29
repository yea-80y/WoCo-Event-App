/**
 * Removing a passkey, as the person sees it (owner test 12-07): what each line of the progress says, the time the
 * confirm promises, the steps shown where Remove was pressed, Remove not blocked by an idle add-a-device panel, and
 * a newly linked device's own picture once its keys arrive. Runtime where Node can import the module; source
 * scans where it declares `$state`.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  CONFIRMING_ON_BASE_MESSAGE,
  REMOVAL_STEPS,
  RECORD_NOT_YET_REMOVED_MESSAGE,
  finishingLine,
  removalEstimate,
  removalMinutes,
  removalStepCount,
  removalStepIndex,
  unfinishedLines,
} from "../src/lib/keyring/removal-steps.js";
import { LOCKOUT_STEPS, type RotationProgress } from "../src/lib/keyring/rotate.js";

const read = (p: string) => readFileSync(new URL(p, import.meta.url), "utf8");
const flat = (s: string) => s.replace(/\s+/g, " ");

test("every progress report lands on the line that names its work, in order - up to the lock-out, nothing after it", () => {
  assert.deepEqual(
    REMOVAL_STEPS.map((s) => s.id),
    ["keys", "copy", "onchain", "lockout"],
  );
  const at = (p: RotationProgress) => REMOVAL_STEPS[removalStepIndex(p)]!.id;
  assert.equal(at({ step: "keys" }), "keys");
  assert.equal(at({ step: "copy", done: 0, total: 0 }), "copy");
  assert.equal(at({ step: "onchain" }), "onchain");
  // Under Safe the wait for Base's safe head stays on the onchain line: not removed yet.
  assert.equal(at({ step: "confirming" }), "onchain");
  for (const part of LOCKOUT_STEPS) assert.equal(at({ step: "lockout", part, failed: [] }), "lockout");
  // The websites, pages, list and likes have no line: they run after "Passkey removed", on a line of their own
  // (Fable sign-off item 5: no line ticked for work that has not run, or that failed).
  assert.equal(REMOVAL_STEPS.length, 4);
  const idx = (["keys", "copy", "onchain", "lockout"] as const).map((step) =>
    removalStepIndex(step === "copy" ? { step, done: 0, total: 0 } : step === "lockout" ? { step, part: "server", failed: [] } : { step }),
  );
  assert.deepEqual(idx, [0, 1, 2, 3]);
});

test("one count over the copy once it knows its total - nowhere else", () => {
  assert.deepEqual(removalStepCount({ step: "copy", done: 9, total: 23 }), { done: 9, total: 23 });
  assert.equal(removalStepCount({ step: "copy", done: 0, total: 0 }), null, "not yet counted");
  assert.equal(removalStepCount({ step: "lockout", part: "records", failed: [] }), null);
  assert.equal(removalStepCount({ step: "onchain" }), null);
});

test("the finish's line under 'Passkey removed', and the done screen's sentences for what is left", () => {
  assert.equal(
    finishingLine({ sites: { done: 2, total: 4 }, pages: { done: 0, total: 1 }, failed: [] }),
    "Finishing up - websites 2 of 4, event pages 0 of 1. You can keep using WoCo. If you close it, this finishes next time you open it. Your websites stay online throughout.",
  );
  assert.equal(
    finishingLine({ sites: { done: 0, total: 0 }, pages: { done: 0, total: 0 }, failed: [] }),
    "Finishing up. You can keep using WoCo. If you close it, this finishes next time you open it.",
  );
  assert.deepEqual(unfinishedLines([]), []);
  // A lock-out step left: only the lock-out's sentences (the removed passkey may still reach something). Nothing after
  // it ran, and naming the moves would claim websites or lists the account may not have (Fable 12-07 sign-off, finding 4).
  const lines = unfinishedLines(["social", "records", "sites", "server", "organiser", "list"]);
  assert.equal(lines.length, 3);
  assert.match(lines[0]!, /may still be able to sign in/);
  assert.equal(lines[1], RECORD_NOT_YET_REMOVED_MESSAGE);
  assert.match(lines[2]!, /could still change their ticket settings/);
  assert.deepEqual(unfinishedLines(["records", "sites", "list", "receipts", "social"]), [RECORD_NOT_YET_REMOVED_MESSAGE]);
  // The lock-out whole: what only moves.
  const moves = unfinishedLines(["social", "sites", "list"]);
  assert.equal(moves.length, 2);
  assert.match(moves[0]!, /websites or event pages haven't moved .* They stay online as they are/);
  assert.equal(moves[1], "Your contact list and likes and follows haven't moved to the new keys yet - WoCo tries again the next time you open it.");
  // Receipts named only where they exist (FEATURES.holdingReceiptsAllowed): off today, so never said.
  assert.equal(unfinishedLines(["receipts"], true)[0], "Your saved receipts haven't moved to the new keys yet - WoCo tries again the next time you open it.");
  assert.deepEqual(unfinishedLines(["receipts"], false), []);
  assert.equal(unfinishedLines(["list", "receipts"], false)[0], "Your contact list hasn't moved to the new keys yet - WoCo tries again the next time you open it.");
  // The store throws the record sentence from here, so the screen and the error say the same.
  assert.match(read("../src/lib/auth/auth-store.svelte.ts"), /import \{ RECORD_NOT_YET_REMOVED_MESSAGE \} from "\.\.\/keyring\/removal-steps\.js";/);
  assert.match(read("../src/lib/auth/auth-store.svelte.ts"), /throw new Error\(RECORD_NOT_YET_REMOVED_MESSAGE\);/);
});

test("the confirm says how long until 'Passkey removed', from what it will copy; unread counts promise no number", () => {
  // Estimated by the 12-07 design (copy four at a time, no probe under the new keys): the measured account's
  // 15 events and 5 websites are removed in about 40 s. Websites move after, in the background: not in the wait.
  assert.equal(removalMinutes({ events: 15, sites: 5 }), 1);
  assert.equal(removalEstimate({ events: 8, sites: 5 }), "With 8 events and 5 websites to move, this takes about a minute - keep this page open.");
  assert.equal(removalEstimate({ events: 1, sites: 0 }), "With 1 event to move, this takes about a minute - keep this page open.");
  assert.equal(removalEstimate({ events: 0, sites: 1 }), "With 1 website to move, this takes about a minute - keep this page open.");
  assert.equal(removalEstimate({ events: 0, sites: 0 }), "This takes about a minute - keep this page open.");
  assert.equal(removalEstimate({ events: 120, sites: 40 }), "With 120 events and 40 websites to move, this takes about 3 minutes - keep this page open.");
  assert.equal(removalEstimate(null), "This can take a minute or two - keep this page open.");
  assert.ok(removalMinutes({ events: 300, sites: 10 }) > removalMinutes({ events: 8, sites: 5 }));
  // Opening the confirm never starts a sign-in: the list is read on a session already here, or not at all.
  const steps = read("../src/lib/keyring/removal-steps.ts");
  assert.match(steps, /authGet<unknown\[\]>\("\/api\/sites\/mine", undefined, \{ establish: false \}\)/);
  assert.doesNotMatch(steps, /getCreatorSites/);
});

test("the steps show where Remove was pressed; the box at the top stands aside on Account & security", () => {
  const passkeys = read("../src/lib/components/passkeys/YourPasskeys.svelte");
  assert.match(
    flat(passkeys),
    /\{:else if removing === r\.key && auth\.removalProgress\} <div role="status" aria-live="polite" class="running"> <p class="confirm-title">\{isEmailDoor\(r\) \? "Turning off email sign-in" : r\.kind === "code" \? "Removing this recovery code" : "Removing this passkey"\}<\/p> <RemovalSteps what=\{r\.kind === "code" \? "recovery code" : "passkey"\} \/> <p class="hint">\{runningHint\}<\/p> <\/div> \{:else if !boxKey\} <!--[^>]*--> <p class="confirm-title">\{r\.kind === "code" \? "Remove this recovery code\?" : "Remove this passkey\?"\}<\/p> <p>\{EMAIL_REMOVAL_LINE\}<\/p>/,
  );
  // A sign-in with a box key moves the keys; one without (email, 5b4b-3 PR 2) only takes the passkey off the list.
  assert.match(flat(passkeys), /\{:else\} <p class="confirm-title">Remove this passkey\?<\/p> <p> It stops working right away\. To keep your future orders safe, WoCo gives your account new keys/);
  // A removal this list did not start (Finish removing): its steps at the top of the list.
  assert.match(flat(passkeys), /\{#if auth\.removalProgress && removing === null\} <div class="panel" role="status" aria-live="polite"> <p class="panel-title">Securing your account<\/p> <RemovalSteps what=\{coding\?\.replace \? "recovery code" : "passkey"\} \/>/);
  // No "confirm it's you" while it runs.
  assert.match(flat(passkeys), /\{#if !\(removing === r\.key && auth\.removalProgress\)\} <p class="hint">\{boxKey \? "Your device will ask you to confirm it's you\." : EMAIL_CONFIRM_HINT\}<\/p> \{\/if\}/);
  // The estimate, read when the confirm opens; the words without a number until it answers.
  assert.match(flat(passkeys), /over to them\. \{estimate \?\? "This can take a minute or two - keep this page open\."\}/);
  // Under Safe, while Base's safe head is awaited, the page may be left; never "removed" yet.
  assert.match(passkeys, /const runningHint = \$derived\(auth\.removalProgress\?\.step === "confirming" \? CONFIRMING_ON_BASE_MESSAGE : "Keep this page open\."\);/);
  assert.equal(flat(passkeys).split('<p class="hint">{runningHint}</p>').length - 1, 2, "both places the steps show");
  assert.match(CONFIRMING_ON_BASE_MESSAGE, /^The passkey is off your account\. WoCo is confirming it on Base/);
  assert.doesNotMatch(CONFIRMING_ON_BASE_MESSAGE, /removed/);
  assert.match(passkeys, /const text = m\.removalEstimate\(await m\.readRemovalWorkload\(parent\)\);\s*if \(confirming === key\) estimate = text;/);

  const status = read("../src/lib/components/passkeys/KeyRingStatus.svelte");
  assert.match(status, /const shownBelow = \$derived\(router\.route === "account"\);/);
  // Only the progress box stands aside: a pending or finished removal still shows up here.
  assert.match(flat(status), /\{#if progress\} \{#if !shownBelow\} <div class="box" role="status" aria-live="polite"> <p class="title">Securing your account<\/p> <RemovalSteps \/> <p class="body">\{progress\.step === "confirming" \? CONFIRMING_ON_BASE_MESSAGE : "Keep this page open\."\}<\/p>/);
  assert.match(flat(status), /\{\/if\} \{:else if auth\.pendingRemoval\}/);
  assert.doesNotMatch(status, /Saving onchain/, "the old five-line list is gone");
});

test("the done screen: 'Passkey removed' only when locked out, the finish's line under it, and Try again for a lock-out left", () => {
  const status = flat(read("../src/lib/components/passkeys/KeyRingStatus.svelte"));
  // "Finish removing" has its own line: the passkey was already off the list (5b4b-3 PR 3).
  assert.match(
    status,
    /\{#if done\.removed && done\.emailSignIn\} <p class="title">\{EMAIL_OFF_TITLE\}<\/p> <p class="body">\{EMAIL_OFF_DONE_LINE\}<\/p> \{:else if done\.removed && done\.code\} <p class="title">Recovery code removed\.<\/p> <p class="body">It can no longer get into your account\.<\/p> \{:else if done\.removed\} <p class="title">Passkey removed\.<\/p> <p class="body">\{done\.finishedOwed \? OWED_FINISHED_LINE : "It can no longer sign in or change your account\."\}<\/p> \{:else\} <p class="title">\{done\.emailSignIn \? EMAIL_OFF_PARTLY_TITLE : done\.code \? "The recovery code isn't fully removed yet\." : "The passkey isn't fully removed yet\."\}<\/p> \{\/if\}/,
  );
  assert.match(status, /\{#each unfinishedLines\(done\.unfinished\) as line \(line\)\} <p class="body">\{line\}<\/p> \{\/each\}/);
  assert.match(status, /\{#if auth\.removalFinishing\} <p class="body finishing" role="status" aria-live="polite">\{finishingLine\(auth\.removalFinishing\)\}<\/p> \{\/if\}/);
  // Try again only once the finish is over (a press meanwhile would meet the removal lock).
  assert.match(status, /\{#if lockoutLeft && !auth\.removalFinishing\} <button class="btn btn--primary" onclick=\{finish\}/);
  assert.match(status, /\{@const lockoutLeft = done\.unfinished\.some\(\(s\) => s === "server" \|\| s === "records" \|\| s === "organiser"\)\}/);
  // Never the data claim: what the removed passkey already opened, it keeps (Fable 12-07, Words). The owed move's
  // words too (5b4b-3 PR 3): they say what stops from now on, never what it loses.
  const ORG = read("../src/lib/auth/organiser-account.ts");
  for (const src of [status, ORG]) {
    assert.doesNotMatch(src, /out of (its|the passkey's) reach|can no longer (see|read|open)|can(not|'t) (see|read|open) (your|the|its)[^"]*any more/);
  }
});

test("an add-a-device panel only waiting for a code no longer greys out Remove: pressing Remove closes it", () => {
  const passkeys = read("../src/lib/components/passkeys/YourPasskeys.svelte");
  assert.match(passkeys, /const busy = \$derived\(\(linking && linkWorking\) \|\| \(adding !== "closed" && adding !== "explain" && adding !== "done"\) \|\| removing !== null \|\| codeWorking\);/);
  assert.match(passkeys, /function openConfirm\(key: string\): void \{\s*\/\/[^\n]*\n\s*if \(linking\) closeLink\(\);\s*closeCode\(\);\s*confirming = key;/);
  assert.match(passkeys, /function closeLink\(\): void \{\s*linking = false;\s*linkWorking = false;\s*linkMode = "link";\s*\}/);
  assert.match(passkeys, /<LinkAnotherDevice mode=\{linkMode\} bind:working=\{linkWorking\} onlinked=\{[^}]*\}[^}]*\} onclose=\{closeLink\} \/>/);
  const link = read("../src/lib/components/passkeys/LinkAnotherDevice.svelte");
  // Reading, confirming or saving a code is working; waiting for one is not.
  assert.match(link, /\$effect\(\(\) => \{\s*working = stage === "reading" \|\| stage === "confirm" \|\| stage === "working";\s*\}\);/);
  assert.match(link, /working = \$bindable\(false\),/);
  // One passkey change at a time: every Remove that starts one waits while a link, an add or a removal runs.
  const flatPk = flat(passkeys);
  // Five: your own passkey, an email sign-in's plain removal (5b4b-3 PR 2), a removal that moves the keys, "Turn off
  // email sign-in" (PR 3 Q4), and one of several recovery codes (two doors PR 3).
  assert.equal(flatPk.split('<button class="btn btn--danger" onclick={() => remove(r)} disabled={busy}>').length - 1, 5);
  assert.doesNotMatch(flatPk, /onclick=\{\(\) => remove\(r\)\} disabled=\{removing !== null\}/);
  assert.match(flatPk, /onclick=\{\(\) => \{ openConfirm\(current\.key\); adding = "closed"; \}\} disabled=\{busy\}>/);
});

test("a newly linked device's own picture: the early read is not remembered, and it reads again once the keys arrive", () => {
  const store = read("../src/lib/auth/auth-store.svelte.ts");
  // Every place the store learns the signer goes through one function, which bumps the revision on a change.
  assert.equal(store.split("_feedSignerAddressMemo = {").length - 1, 1, "one writer of a non-null signer");
  assert.match(
    store,
    /function _rememberFeedSigner\(parent: string, address: string\): void \{\s*const changed = _feedSignerAddressMemo\?\.parent !== parent \|\| _feedSignerAddressMemo\.address !== address;\s*_feedSignerAddressMemo = \{ parent, address \};\s*if \(changed\) _feedSignerRevision\+\+;\s*\}/,
  );
  assert.ok(store.split("_rememberFeedSigner(").length - 1 >= 7, "the helper plus every site that learns a signer");
  assert.match(store, /get feedSignerRevision\(\) \{\s*return _feedSignerRevision;\s*\}/);

  const profiles = read("../src/lib/api/profiles.ts");
  assert.match(profiles, /const flightKey = `\$\{addr\}\|\$\{signerHint\?\.toLowerCase\(\) \?\? ""\}\|\$\{auth\.feedSignerRevision\}`;/);
  assert.match(
    profiles,
    /const inconclusive = !signerLc && !!auth\.parent && addr === auth\.parent\.toLowerCase\(\) && \(auth\.kind === "passkey" \|\| auth\.kind === "web3auth"\);/,
  );
  assert.match(profiles, /if \(!inconclusive\) cacheStore\(addr, null\);\s*return null;/);
  // Not even a profile found on an inconclusive read is kept: an older server copy would stand in for the feed.
  assert.match(profiles, /\n    if \(!inconclusive\) cacheStore\(addr, profile\);/);
  assert.doesNotMatch(profiles, /profile \|\| !inconclusive/);
  assert.match(profiles, /if \(!profile && resp\.ok && !inconclusive\) \{/);

  const avatar = read("../src/lib/components/profile/UserAvatar.svelte");
  assert.doesNotMatch(avatar, /onMount/, "not once per mount: per address, and again for our own");
  assert.match(
    avatar,
    /\$effect\(\(\) => \{\s*if \(propProfile !== undefined\) return;\s*const addr = address;\s*if \(auth\.parent && addr\.toLowerCase\(\) === auth\.parent\.toLowerCase\(\)\) void auth\.feedSignerRevision;\s*let live = true;\s*getProfile\(addr\)\.then\(\(p\) => \{\s*if \(live\) remote = p;\s*\}\);\s*return \(\) => \{\s*live = false;\s*\};\s*\}\);/,
  );

  const page = read("../src/lib/components/profile/ProfilePage.svelte");
  assert.match(
    page,
    /let _loadSeq = 0;\s*async function loadProfile\(\) \{\s*if \(!viewAddress\) \{ loading = false; return; \}\s*const seq = \+\+_loadSeq;\s*const addr = viewAddress;\s*try \{\s*const p = await getProfile\(addr\);\s*if \(seq !== _loadSeq\) return;\s*profile = p;/,
  );
  // An earlier read answering late never ends the newer one's loading either.
  assert.match(page, /finally \{ if \(seq === _loadSeq\) loading = false; \}/);
  assert.match(
    page,
    /let _seenSignerRevision = auth\.feedSignerRevision;\s*\$effect\(\(\) => \{\s*const r = auth\.feedSignerRevision;\s*if \(r === _seenSignerRevision\) return;\s*_seenSignerRevision = r;\s*if \(isOwner && viewAddress && !formDirty\) void loadProfile\(\);\s*\}\);/,
  );
});
