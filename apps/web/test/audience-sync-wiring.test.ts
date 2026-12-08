/**
 * The automatic buyer add, wired: the screens and the runtime do what the pure
 * rules in `audience-sync.ts` assume. By SOURCE SCAN - the components and the
 * auth store declare `$state`, which Node cannot load.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { inOrder } from "./order.ts";

const SRC = new URL("../src/", import.meta.url).pathname;
const read = (p: string) => readFileSync(SRC + p, "utf-8");
const code = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/<!--[\s\S]*?-->/g, "").replace(/(^|[^:])\/\/[^\n]*/g, "$1");

/** From `signature` to the close of its body: `\n  }` in a component script, `\n}` in a module. */
function fn(src: string, signature: string): string {
  const start = src.indexOf(signature);
  assert.ok(start >= 0, `${signature} must exist - a rename would make this pass vacuously`);
  const indent = src.lastIndexOf("\n", start);
  const close = "\n" + " ".repeat(start - indent - 1) + "}";
  const end = src.indexOf(close, start);
  assert.ok(end > start, `${signature} must close`);
  return src.slice(start, end + close.length);
}

const SCREEN = code(read("lib/creator/audience/AudienceScreen.svelte"));
const RUNTIME = code(read("lib/creator/audience/audience-sync.svelte.ts"));
const STATUS = read("lib/creator/audience/AudienceSyncStatus.svelte");
const APP = code(read("CreatorApp.svelte"));

test("the manual per-event import is gone; the screen shows the automatic status instead", () => {
  assert.ok(!existsSync(SRC + "lib/creator/audience/AttendeeImport.svelte"));
  assert.doesNotMatch(SCREEN, /AttendeeImport|Add from your events|"attendees"/);
  assert.match(SCREEN, /<AudienceSyncStatus \/>/);
  assert.match(SCREEN, /Ticket buyers who said yes at checkout are added for you\./);
});

test("deleting a contact writes a tombstone, with or without the unsubscribe", () => {
  const del = fn(SCREEN, "async function handleDelete");
  assert.match(del, /const deletedAt = new Date\(\)\.toISOString\(\);/, "dated, so a later 'Email me' can be told from an earlier one");
  const write = del.indexOf("removed: addRemoved(list.removed, organiser, email, deletedAt)");
  assert.ok(write > 0, "the tombstone is part of the same save as the delete");
  assert.ok(write < del.indexOf("if (alsoSuppress)"), "before, and independent of, the unsubscribe");
});

test("a CSV import clears the tombstone of every address it adds back", () => {
  assert.match(fn(SCREEN, "async function handleWizardCommit"), /removed: clearRemoved\(list\.removed, organiser, added\.map\(\(c\) => c\.email\)\)/);
});

test("every save is an operation on the list as stored now, inside the list lock, with the compare-and-swap", () => {
  const commit = fn(SCREEN, "async function commitList");
  assert.match(commit, /await withListLock\(async \(\) => \{[\s\S]*?const saved = await saveListChange\(/);
  assert.match(commit, /const resp = await getMarketingList\(\);/, "re-read inside the lock");
  assert.match(commit, /writeList: \(sealed, emails, ifUpdatedAt\) => uploadMarketingList\(sealed, emails, \{ ifUpdatedAt \}\),/);
  assert.match(commit, /\s+change,\s+opts,\s+\);/, "the screen's edit is passed as an operation");
  assert.doesNotMatch(commit, /change\(\{ contacts, removed \}\)/, "never applied to this tab's own copy");
  assert.match(fn(SCREEN, "async function handleSave"), /commitList\(\(list\) => \(\{ \.\.\.list, contacts:/);
});

test("a save that lost the race reloads the screen and says so plainly", () => {
  const commit = fn(SCREEN, "async function commitList");
  assert.match(
    commit,
    /if \(isListChanged\(err\)\) reloadNotice = LIST_CHANGED_NOTICE;\s*else if \(isListFound\(err\)\) reloadNotice = LIST_FOUND_NOTICE;\s*else if \(isListMissing\(err\)\) reloadNotice = LIST_LOST_NOTICE;\s*else throw err;/,
    "saved elsewhere, found again or lost since it was opened: never saved over",
  );
  assert.match(commit, /if \(reloadNotice\) \{\s*await load\(\);\s*listNotice = reloadNotice;\s*throw new Error\(reloadNotice\);/);
  assert.match(SCREEN, /"Your list was changed in another tab or on another device, so nothing was saved\. We've loaded the latest version - please make your change again\."/);
  assert.match(SCREEN, /\{#if listNotice\}\s*<p class="list-notice" role="status">\{listNotice\}<\/p>/);
});

test("the screen opens the tombstones, reads under the lock, starts a sync, and shows each sync write", () => {
  const load = fn(SCREEN, "async function load");
  assert.match(load, /await withListLock\(async \(\) => \{[\s\S]*?removed = normaliseRemoved\(payload\.removed\);/);
  assert.match(load, /void syncAudience\(\);/);
  assert.match(SCREEN, /onListWritten\(\(payload, written\) => \{\s*if \(listLocked\) return;\s*listMissing = null;\s*contacts = payload\.contacts;\s*removed = normaliseRemoved\(payload\.removed\);/);
});

test("a background run never prompts: open keys as held, seal only on a confirmed generation, an existing session only", () => {
  assert.match(RUNTIME, /const secrets = await auth\.getAccountSecrets\(\);/);
  assert.match(RUNTIME, /const secrets = manual\s*\? await confirmedSecrets\(\)\s*: await auth\.getAccountSecrets\(\{ toSeal: true, silent: true \}\)\.catch\(\(\) => null\);/);
  assert.equal(RUNTIME.match(/getAccountSecrets\(\{ toSeal: true, silent: true \}\)/g)?.length, 2, "every background seal-side read is silent");
  assert.doesNotMatch(RUNTIME, /ensureOrganiserUnlock|ensureSession|loginRequest|ensureIdentitySeed/);
  assert.match(fn(RUNTIME, "export function syncAudience"), /if \(!parent \|\| !auth\.isConnected \|\| !auth\.hasSession \|\| !canOrganise\(auth\.doors\)\) return null;/);
  // The list is sealed only once the doors' answer is read (5b4b-3): "checking" lets the run start, never seal.
  const run = fn(RUNTIME, "async function runFor");
  assert.match(run, /const doors = await auth\.confirmDoors\(\)\.catch\(\(\) => false\);\s*if \(live && doors\) run = liveDeps\(parent, manual, live\);/);
  inOrder(run, "auth.confirmDoors()", "runAudienceSync(", "read before the sync runs");
});

test("only a Check now tap may ask the organiser to confirm it's them (Fable sign-off 2026-10-14)", () => {
  assert.equal(RUNTIME.match(/ensureAccountSetup\(/g)?.length, 1);
  assert.match(fn(RUNTIME, "async function confirmedSecrets"), /if \(!\(await auth\.ensureAccountSetup\(\{ identity: true \}\)\)\) return null;/);
  assert.equal(RUNTIME.match(/await confirmedSecrets\(\)/g)?.length, 1, "called from the manual branch only");
  assert.match(fn(RUNTIME, "export function syncAudience"), /const manual = opts\.manual === true;/);
  assert.match(STATUS, /void syncAudience\(\{ force: true, manual: true \}\);/);
  assert.match(APP, /untrack\(\(\) => void syncAudience\(\)\);/, "the background trigger is never manual");
  assert.match(fn(SCREEN, "async function load"), /void syncAudience\(\);/, "nor is the screen opening");
});

test("a failed background check is logged, and shown only on the Audience screen", () => {
  const run = fn(RUNTIME, "async function runFor");
  assert.match(run, /if \(res\.status === "failed"\) console\.warn\(/);
  assert.match(run, /if \(res\.added > 0\) markAudienceImported\(parent\);/);
  assert.doesNotMatch(RUNTIME, /alert\(|confirm\(|toast/i);
  // The status component is the one place that reads the record.
  assert.match(STATUS, /describeSync\(audienceSync\.record, audienceSync\.running, now, audienceSync\.progress\)/);
});

test("the runtime re-confirms the seal key before the upload, and names the list it merged onto", () => {
  // A passkey removal (#186) mid-run must not get a list sealed to the replaced key.
  assert.match(RUNTIME, /async unchanged\(\) \{\s*const again = await auth\.getAccountSecrets\(\{ toSeal: true, silent: true \}\)\.catch\(\(\) => null\);\s*if \(again === null \|\| !current\(\) \|\| again\.current !== secrets\.current\) return false;\s*return auth\.keyRingStillCurrent\(\)\.catch\(\(\) => false\);/);
  assert.match(RUNTIME, /writeList: \(sealed, emails, ifUpdatedAt\) => uploadMarketingList\(sealed, emails, \{ ifUpdatedAt \}\),/);
  const api = code(read("lib/api/marketing.ts"));
  assert.match(api, /\.\.\.\("ifUpdatedAt" in opts \? \{ ifUpdatedAt: opts\.ifUpdatedAt \?\? null \} : \{\}\),/);
  // An ApiError carries the server's code, so a refusal (LIST_CHANGED) can be told from a failure.
  assert.match(api, /if \(!resp\.data\) throw apiError\(resp, "List upload failed"\);/);
});

test("cost: the cheap count first, and the last start kept per organiser so a reload honours the hour", () => {
  assert.match(RUNTIME, /orderCount: \(eventId\) => getEventOrderCount\(eventId\),/);
  assert.match(fn(RUNTIME, "export function syncAudience"), /stamp: startStamp\(parent\),/);
  assert.match(RUNTIME, /write: \(t\) => writeBlob\(parent, \{ startedAt: t \?\? undefined \}\),/);
  // The note beside the background routes: they already read with the session, so no new prompt trigger.
  assert.match(read("CreatorApp.svelte"), /so the sync adds no new prompt trigger/);
});

test("the runtime guards the account: no write into another account's list", () => {
  assert.match(RUNTIME, /const current = \(\) => auth\.isConnected && auth\.parent\?\.toLowerCase\(\) === parent;/);
  assert.match(RUNTIME, /stillCurrent: current,/);
  assert.match(RUNTIME, /withLock: withListLock,/);
});

test("background trigger: organiser home and event pages, only an unlocked account with a session, never forced", () => {
  const start = APP.indexOf("const AUDIENCE_SYNC_ROUTES");
  assert.ok(start > 0);
  const block = APP.slice(start, APP.indexOf("});", start));
  assert.match(block, /new Set\(\["creator-home", "dashboard-index", "dashboard"\]\)/);
  assert.match(block, /if \(!auth\.hasSession \|\| !auth\.hasIdentitySeed\) return;/);
  assert.match(block, /canOrganise\(auth\.doors\)/);
  assert.match(block, /untrack\(\(\) => void syncAudience\(\)\);/);
  assert.equal(APP.match(/syncAudience\(/g)?.length, 1, "one call site in the shell");
});

test("the status copy: what happens, who stays out, one button - spaced hyphen, no em dash", () => {
  const markup = STATUS.slice(STATUS.indexOf("</script>"));
  assert.match(markup, /Buyers who said yes to your emails at checkout are added automatically - those who ticked\s+"Email me", and, if you only email about your own events, those who didn't tick\s+"Don't email me"\. Anyone who said no, or who you delete, stays off your list\./);
  assert.match(markup, /"Check now"/);
  assert.match(markup, /onclick=\{checkNow\}/);
  assert.doesNotMatch(markup, /[–—]/);
  assert.doesNotMatch(markup, /consent|lawful|GDPR|PECR/i, "no legal jargon");
});

test("a list that can't be found: shown as such, never checked onto, replaced only by Start a new list", () => {
  const load = fn(SCREEN, "async function load");
  assert.match(load, /if \(resp\.sealedList === null\) \{/);
  const stop = load.indexOf("if (listMissing) return;");
  assert.ok(stop > 0 && stop < load.indexOf("syncAudience("), "no buyer check onto a list that can't be found");
  assert.equal(SCREEN.match(/replaceMissing: /g)?.length, 1, "one write may replace it");
  assert.match(
    fn(SCREEN, "async function startNewList"),
    /commitList\(\(\) => \(\{ contacts: \[\], removed: \[\] \}\), \{ replaceMissing: seen\.updatedAt \}\)/,
    "and only the record the organiser was shown",
  );
  assert.match(SCREEN, /onListWritten\(\(payload, written\) => \{\s*if \(listLocked\) return;\s*listMissing = null;/, "a newer list landing clears the panel");
  const markup = read("lib/creator/audience/AudienceScreen.svelte");
  const panel = markup.slice(markup.indexOf("{:else if listMissing}"), markup.indexOf("{#if listNotice}"));
  assert.ok(panel.length > 0);
  assert.match(panel, /onclick=\{\(\) => void startNewList\(\)\}/);
  assert.doesNotMatch(panel, /[–—]/);
});

// ── The browser read (#201) ────────────────────────────────────────────────

const LIVE = code(read("lib/creator/audience/sync-live.ts"));
const ORDERS = code(read("lib/creator/audience/sync-orders.ts"));
const DASH = code(read("lib/creator/dashboard/Dashboard.svelte"));

test("orders are read in the browser; the server's full read only for a ledger the browser cannot read", () => {
  assert.match(RUNTIME, /getOrders: \(eventId, progress\) => live\.readOrders\(eventId, progress\),/);
  assert.doesNotMatch(RUNTIME, /getEventOrders\b/, "the runtime never calls the full read itself");
  assert.equal(LIVE.match(/getEventOrders\(/g)?.length, 1);
  assert.match(LIVE, /serverRead: async \(\) => \(await getEventOrders\(eventId, \{ establish: false \}\)\)\.orders,/);
  // Reached only from the "cannot read this ledger" branch - never from a catch.
  assert.equal(ORDERS.match(/\.serverRead\(/g)?.length, 1);
  assert.match(ORDERS, /const read = await deps\.reader\.loadRows\(BACKGROUND\);\s*if \(!read\) return await deps\.serverRead\(\);/);
});

test("every request of the browser read is a background one: it never starts a sign-in", () => {
  assert.match(ORDERS, /const BACKGROUND: RequestSigningOptions = \{ establish: false \};/);
  assert.equal(ORDERS.match(/\.loadRows\(/g)?.length, 2);
  assert.equal(ORDERS.match(/\.loadRows\(BACKGROUND\)/g)?.length, 2);
});

test("the sync's queue keeps half the allowance and holds behind a foreground read; the dashboard registers as one", () => {
  assert.match(ORDERS, /export const SYNC_HEADROOM_SHARE = 0\.5;/);
  assert.match(LIVE, /headroomShare: SYNC_HEADROOM_SHARE,\s*holdWhile: foregroundBusy,/);
  assert.match(LIVE, /foregroundBusy,\s*now: Date\.now,/, "and waits for it before the chain read");
  const reading = fn(DASH, "function readingNow");
  assert.match(reading, /if \(destroyed\) return false;\s*if \(ordersLoad !== null\) return true;/, "a read in progress holds the sync");
  assert.match(
    reading,
    /return !!queue && queue\.progress\(\)\.waiting > 0 && queue\.waitingOn\(\) !== "erasure-check";/,
    "orders still to fetch do; a queue stuck on the erasure answer does not",
  );
  assert.match(DASH, /\$effect\(\(\) => registerForeground\(readingNow\)\);/, "unregistered when the page goes (the effect's cleanup)");
});

test("the run holds no key: bound to its account and unlock, read directly, a watcher locks at once, disposed on every way out", () => {
  const live = fn(RUNTIME, "function liveDeps");
  assert.match(live, /const account = auth\.seedAddress;/);
  assert.match(
    live,
    /const bound = \(\) =>\s*current\(\) && account !== null && auth\.seedAddress === account && !\(auth\.kind === "passkey" && !auth\.hasIdentitySeed\);/,
  );
  assert.match(live, /\$effect\.root\(\(\) => \{\s*\$effect\(\(\) => \{\s*if \(!bound\(\)\) opener\.lock\(\);/);
  assert.match(live, /stillOpen: bound,/);
  // Sealing needs only the public key: the secret keys derived with it are wiped at once.
  assert.match(fn(live, "async sealKeys()"), /const keys = await listKeysOf\(secrets, parent\);\s*for \(const k of keys\.secretKeys\) k\.fill\(0\);/);
  assert.match(live, /dispose\(\) \{\s*unwatch\(\);\s*opener\.lock\(\);/);
  // openKeys only probes: no derived key is kept in the run's closure.
  const probe = live.slice(live.indexOf("async openKeys()"), live.indexOf("openOrders:"));
  assert.doesNotMatch(probe, /listKeysOf|orderKeysOf/);
  const run = fn(RUNTIME, "async function runFor");
  assert.match(run, /\} finally \{\s*run\?\.dispose\(\);/);
  assert.match(run, /live = await import\("\.\/sync-live\.js"\);/, "loaded on first use, not with the organiser pages");
  assert.doesNotMatch(RUNTIME, /from "\.\/sync-live\.js"/);
  assert.doesNotMatch(RUNTIME + LIVE, /Dashboard\.svelte/, "never a dashboard's pool or keys");
});

test("a check cut short never costs the hour: the live gate keeps a refreshed in-progress mark", () => {
  const sync = fn(RUNTIME, "export function syncAudience");
  assert.match(sync, /lease: runningMark\(parent\),/);
  assert.match(sync, /every: \(ms, fn\) => \{\s*const h = setInterval\(fn, ms\);\s*return \(\) => clearInterval\(h\);/);
  assert.match(RUNTIME, /write: \(t\) => writeBlob\(parent, \{ runningAt: t \?\? undefined \}\),/);
  // Progress reaches the status line for the bound organiser only, and goes when the run does.
  assert.match(RUNTIME, /onProgress\(p\) \{\s*if \(audienceSync\.parent === parent\) audienceSync\.progress = p;/);
  assert.match(fn(RUNTIME, "async function runFor"), /if \(audienceSync\.parent === parent\) audienceSync\.progress = null;/);
});
