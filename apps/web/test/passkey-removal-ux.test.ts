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
  REMOVAL_STEPS,
  removalEstimate,
  removalMinutes,
  removalStepCount,
  removalStepIndex,
} from "../src/lib/keyring/removal-steps.js";
import { AFTER_STEPS, type RotationProgress } from "../src/lib/keyring/rotate.js";

const read = (p: string) => readFileSync(new URL(p, import.meta.url), "utf8");
const flat = (s: string) => s.replace(/\s+/g, " ");

test("every progress report lands on the line that names its work, in order", () => {
  assert.deepEqual(
    REMOVAL_STEPS.map((s) => s.id),
    ["keys", "events", "copy", "onchain", "signout", "sites", "pages", "finish"],
  );
  const at = (p: RotationProgress) => REMOVAL_STEPS[removalStepIndex(p)]!.id;
  assert.equal(at({ step: "keys" }), "keys");
  assert.equal(at({ step: "events", done: 0, total: 0 }), "events");
  assert.equal(at({ step: "sites" }), "copy", "before the flip, only the settings are copied");
  assert.equal(at({ step: "profile" }), "copy");
  assert.equal(at({ step: "onchain" }), "onchain");
  const after = Object.fromEntries(AFTER_STEPS.map((part) => [part, at({ step: "after", part, done: 0, total: 0 })]));
  assert.deepEqual(after, {
    server: "signout",
    records: "signout",
    organiser: "signout",
    sites: "sites",
    pages: "pages",
    list: "finish",
    receipts: "finish",
    social: "finish",
  });
  // Never backwards through a run: the after steps come in AFTER_STEPS order.
  const idx = AFTER_STEPS.map((part) => removalStepIndex({ step: "after", part, done: 0, total: 0 }));
  assert.deepEqual(idx, [...idx].sort((a, b) => a - b));
  assert.ok(Math.min(...idx) > removalStepIndex({ step: "onchain" }));
});

test("counts show for events, websites and event pages once they know their total - nowhere else", () => {
  assert.deepEqual(removalStepCount({ step: "events", done: 3, total: 8 }), { done: 3, total: 8 });
  assert.equal(removalStepCount({ step: "events", done: 0, total: 0 }), null, "not yet counted");
  assert.deepEqual(removalStepCount({ step: "after", part: "sites", done: 2, total: 5 }), { done: 2, total: 5 });
  assert.deepEqual(removalStepCount({ step: "after", part: "pages", done: 0, total: 1 }), { done: 0, total: 1 });
  assert.equal(removalStepCount({ step: "after", part: "social", done: 1, total: 4 }), null);
  assert.equal(removalStepCount({ step: "after", part: "sites", done: 0, total: 0 }), null, "no websites: no count");
  assert.equal(removalStepCount({ step: "onchain" }), null);
});

test("the confirm says how long, from what it will move; unread counts promise no number", () => {
  // Measured 12-07: 8 events and 5 websites took about 5 minutes.
  assert.equal(removalMinutes({ events: 8, sites: 5 }), 5);
  assert.equal(removalEstimate({ events: 8, sites: 5 }), "With 8 events and 5 websites to move, this takes about 5 minutes - keep this page open.");
  assert.equal(removalEstimate({ events: 1, sites: 0 }), "With 1 event to move, this takes about 2 minutes - keep this page open.");
  assert.equal(removalEstimate({ events: 0, sites: 1 }), "With 1 website to move, this takes about 2 minutes - keep this page open.");
  assert.equal(removalEstimate({ events: 0, sites: 0 }), "This takes about 2 minutes - keep this page open.");
  assert.equal(removalEstimate(null), "This can take a few minutes - keep this page open.");
  assert.ok(removalMinutes({ events: 30, sites: 10 }) > removalMinutes({ events: 8, sites: 5 }));
  // Opening the confirm never starts a sign-in: the list is read on a session already here, or not at all.
  const steps = read("../src/lib/keyring/removal-steps.ts");
  assert.match(steps, /authGet<unknown\[\]>\("\/api\/sites\/mine", undefined, \{ establish: false \}\)/);
  assert.doesNotMatch(steps, /getCreatorSites/);
});

test("the steps show where Remove was pressed; the box at the top stands aside on Account & security", () => {
  const passkeys = read("../src/lib/components/passkeys/YourPasskeys.svelte");
  assert.match(
    flat(passkeys),
    /\{:else if removing === r\.key && auth\.removalProgress\} <div role="status" aria-live="polite" class="running"> <p class="confirm-title">Removing this passkey<\/p> <RemovalSteps \/> <p class="hint">Keep this page open\.<\/p> <\/div> \{:else\} <p class="confirm-title">Remove this passkey\?<\/p>/,
  );
  // A removal this list did not start (Finish removing): its steps at the top of the list.
  assert.match(flat(passkeys), /\{#if auth\.removalProgress && removing === null\} <div class="panel" role="status" aria-live="polite"> <p class="panel-title">Securing your account<\/p> <RemovalSteps \/>/);
  // No "confirm it's you" while it runs.
  assert.match(flat(passkeys), /\{#if !\(removing === r\.key && auth\.removalProgress\)\} <p class="hint">Your device will ask you to confirm it's you\.<\/p> \{\/if\}/);
  // The estimate, read when the confirm opens; the words without a number until it answers.
  assert.match(flat(passkeys), /over to them\. \{estimate \?\? "This can take a few minutes - keep this page open\."\}/);
  assert.match(passkeys, /const text = m\.removalEstimate\(await m\.readRemovalWorkload\(parent\)\);\s*if \(confirming === key\) estimate = text;/);

  const status = read("../src/lib/components/passkeys/KeyRingStatus.svelte");
  assert.match(status, /const shownBelow = \$derived\(router\.route === "account"\);/);
  // Only the progress box stands aside: a pending or finished removal still shows up here.
  assert.match(flat(status), /\{#if progress\} \{#if !shownBelow\} <div class="box" role="status" aria-live="polite"> <p class="title">Securing your account<\/p> <RemovalSteps \/>/);
  assert.match(flat(status), /\{\/if\} \{:else if auth\.pendingRemoval\}/);
  assert.doesNotMatch(status, /Saving onchain/, "the old five-line list is gone");
});

test("each step after the flip says which it is, and websites and event pages count as they go", () => {
  const rotate = read("../src/lib/keyring/rotate.ts");
  assert.match(
    rotate,
    /for \(const step of p\.after \?\? AFTER_STEPS\) \{\s*s\.progress\(\{ step: "after", part: step, done: 0, total: 0 \}\);\s*const progress = \(done: number, total: number\) => s\.progress\(\{ step: "after", part: step, done, total \}\);/,
  );
  assert.match(rotate, /\}, progress\);\s*\} catch \(e\) \{/);
  const live = read("../src/lib/keyring/rotate-live.ts");
  const sites = live.slice(live.indexOf("      sites: async (keys: NewKeys, "), live.indexOf("      pages: async ("));
  assert.match(sites, /const sites = await ownSites\(\);\s*let done = 0;\s*progress\(0, sites\.length\);\s*for \(const entry of sites\) \{/);
  assert.match(sites, /topic: multisiteFeedTopic\(entry\.siteId\),\s*\}\);\s*progress\(\+\+done, sites\.length\);/);
  const pages = live.slice(live.indexOf("      pages: async ("), live.indexOf("      list: async ("));
  assert.match(pages, /const named = \(await ownEvents\(keys\.feedSigner\.address\)\)\.filter\(\(f\) => !!f\.subEnsLabel\);\s*let done = 0;\s*progress\(0, named\.length\);/);
  assert.match(pages, /topic: eventPageFeedTopic\(e\.eventId\),\s*\}\);\s*progress\(\+\+done, named\.length\);/);
});

test("an add-a-device panel only waiting for a code no longer greys out Remove: pressing Remove closes it", () => {
  const passkeys = read("../src/lib/components/passkeys/YourPasskeys.svelte");
  assert.match(passkeys, /const busy = \$derived\(\(linking && linkWorking\) \|\| \(adding !== "closed" && adding !== "explain" && adding !== "done"\) \|\| removing !== null\);/);
  assert.match(passkeys, /function openConfirm\(key: string\): void \{\s*\/\/[^\n]*\n\s*if \(linking\) closeLink\(\);\s*confirming = key;/);
  assert.match(passkeys, /function closeLink\(\): void \{\s*linking = false;\s*linkWorking = false;\s*linkMode = "link";\s*\}/);
  assert.match(passkeys, /<LinkAnotherDevice mode=\{linkMode\} bind:working=\{linkWorking\} onlinked=\{[^}]*\}[^}]*\} onclose=\{closeLink\} \/>/);
  const link = read("../src/lib/components/passkeys/LinkAnotherDevice.svelte");
  // Reading, confirming or saving a code is working; waiting for one is not.
  assert.match(link, /\$effect\(\(\) => \{\s*working = stage === "reading" \|\| stage === "confirm" \|\| stage === "working";\s*\}\);/);
  assert.match(link, /working = \$bindable\(false\),/);
  // One passkey change at a time: every Remove that starts one waits while a link, an add or a removal runs.
  const flatPk = flat(passkeys);
  assert.equal(flatPk.split('<button class="btn btn--danger" onclick={() => remove(r)} disabled={busy}>').length - 1, 2);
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
