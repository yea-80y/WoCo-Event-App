/**
 * The removal's live steps (#186), pinned on their source: a name is re-pointed with no
 * tap only when every value is one this device knows, and the organiser's own feeds are
 * read thorough and clean before anything is copied.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const LIVE = readFileSync(new URL("../src/lib/keyring/rotate-live.ts", import.meta.url), "utf8");
function body(sig: string): string {
  const start = LIVE.indexOf(sig);
  assert.ok(start >= 0, `${sig} must exist`);
  return LIVE.slice(start, LIVE.indexOf("\n  }\n", start));
}

test("a name is re-pointed only for the organiser's own label, a deploy this device signed, at that deploy's feed", () => {
  const r = body("async function repoint(");
  for (const cond of [
    /!!ownLabel &&/,
    /p\.label === ownLabel &&/,
    /signedUnderNewKey &&/,
    /p\.target === deploy\.feedManifestHash &&/,
    /pointerBlockedReason\("passkey", "site", "client", true, ownLabel\) === null/,
  ]) {
    assert.match(r, cond);
  }
  assert.match(r, /if \(!ok\) throw new Error/);
  // The label signed is ours, never the reply's; the target is checked against the
  // manifest worked out here for the new signer and topic (no fetch).
  assert.match(r, /await pointNameAtFeed\(ownLabel!, p\.target!, expected, \(typed\) => h\.signTypedDataAsHolder\(typed\)\);/);
  assert.doesNotMatch(LIVE, /\bpointNameAt\(|fetch\(/, "no unchecked pointer, no manifest fetch");
  assert.match(LIVE, /await repoint\(site\.subEnsLabel, dep\.data, !!dep\.data\.multisiteFeed, \{\s*owner: keys\.feedSigner\.address,\s*topic: multisiteFeedTopic\(entry\.siteId\),/);
  assert.match(LIVE, /await repoint\(feed\.subEnsLabel, dep\.data, dep\.feedSigned && dep\.data\.feedOwner === "client", \{\s*owner: keys\.feedSigner\.address,\s*topic: eventPageFeedTopic\(e\.eventId\),/);
});

test("own feeds are read thorough, and an unreadable or inconclusive one stops the removal", () => {
  const r = body("async function readOwn<");
  assert.match(r, /thorough: true/);
  assert.match(r, /if \(res\.status === "unavailable" \|\| \(res\.status === "found" && !res\.scanClean\)\) \{\s*throw/);
});

test("each copied event's seated ticket types carry their seat state to the new signer, before the flip (S6)", () => {
  const c = body("copyEvents: async");
  assert.match(c, /await signEventFeedSoc\(next[^\n]*\n[\s\S]*?if \(seatIO\) await seats\.copySeatStates\(seatIO, feed, old, keys\.feedSigner\.privKey\);/);
});

test("the server is counted as told only when it names the ring just set, or one built on it", () => {
  const s = body("server: async");
  assert.match(s, /const told = ref === ctx\.ring \|\| \(await builtOnFlip\(ringLinkReader\(fetchKeyRing\), ref, \{ prev: ctx\.prevRing, next: ctx\.ring, gen: ctx\.gen \}\)\);\s*if \(!told\) throw new Error/);
});

test("the events' key move: found from the chain, never the platform index; never blocks the flip, never clears unread", () => {
  const due = body("async function organiserKeyDue(");
  // The chain is the source (organiserKeysDue's behaviour: organiser-event-scan.test.ts).
  assert.match(due, /return organiserKeysDue\(parent, key, deployment, \{ strict: opts\.strict, extraIds \}\)/);
  assert.doesNotMatch(due, /getEventsByCreator/, "the platform's index is no source of the move");
  // The own-feed ids only add: an unreadable feed never stops the move.
  assert.match(due, /\} catch \{\s*\/\/ The chain is the source; the feeds only add to it\.\s*\}/);
  assert.match(LIVE, /organiserKeyDue\(keys\.organiserKey, \{ ownFeedSigners: \[leavingNow\(\)\.signer\.address\], strict: false \}\)/, "the flip");
  assert.match(LIVE, /organiserKeyDue\(keys\.organiserKey, \{ ownFeedSigners: \[\], strict: true \}\)/, "the after-step");
  // The flip's op carries fewer than one op may: a gas refusal must not refuse the removal.
  assert.match(LIVE, /due\.ids\.slice\(0, ORGANISER_KEY_IDS_WITH_FLIP\)/);
});

test("5b4b-1 under Safe: the account key rides the flip, the organiser step finds nothing, and the server reads the removal first", () => {
  const LIVE = readFileSync(new URL("../src/lib/keyring/rotate-live.ts", import.meta.url), "utf8");
  const between = (a: string, b: string) => LIVE.slice(LIVE.indexOf(a), LIVE.indexOf(b, LIVE.indexOf(a)));
  // Fable Q3 a: no event scan on Base - the account key, from the host (null only with no ledger pinned).
  // (Each order check needs both lines present: a deleted line's -1 would read as "before" - the 5b4b-1 mutation run.)
  const before = (s: string, a: string, b: string, why: string) => {
    assert.ok(s.includes(a), `${why}: ${a}`);
    assert.ok(s.indexOf(a) < s.indexOf(b), why);
  };
  const move = between("organiserKeyMove: async (keys) => {", "flip: (going, ring, move)");
  before(move, "if (safe) return safe.accountKeyMove(keys.organiserKey);", "organiserKeyDue(", "before any scan");
  // ...so the organiser step has nothing to move, and never reaches the Kernel-era scan (gate G4).
  const org = between("organiser: async (keys: NewKeys) => {", "organiserKeyDue(");
  assert.match(org, /if \(safe\) return;/);
  // Rule 14: the server step and the records step both wait for the server's read of the removal, at the flip's block.
  assert.match(between("server: async (_keys: NewKeys, ctx", "sites: async"), /\{\n\s+await safeServerSaw\(ctx\.flipBlock, ctx\.going\);/);
  const records = between("records: async (_keys: NewKeys, { going, flipBlock, grantNonces }) => {", "organiser: async");
  before(records, "await safeServerSaw(flipBlock, going);", "await removeRecordsOffList(going, listed, (key) =>", "seen before any record goes");
  // Fable 5b4b-2 consult Q4: under Safe the list is read at or above the flip's block, and each revoke names its record.
  assert.match(records, /const listed = safe \? \(\) => safe\.listedAt\(flipBlock\) : readCoOwners;/);
  assert.match(records, /h\.removeRecord\(key, grantNonces \? \{ grantNonce: grantNonces\[key\.toLowerCase\(\)\] \?\? null \} : undefined\)/);
  // One answer per run, a failure included, and "not seen" is a failure (retried at the next open), never a pass.
  const saw = between("function safeServerSaw(", "\n  return {");
  assert.match(saw, /if \(!safe\) return Promise\.resolve\(\);/);
  // Asked only about the passkeys still off at or above the flip's block (Q4): one added back is never seen gone.
  assert.match(
    saw,
    /return \(serverSaw \?\?= \(async \(\) => \{\s*const listed = await safe\.listedAt\(minBlock\);\s*if \(listed === "error"\) throw new Error\([^)]*\);\s*const off = going\.filter\(\(g\) => !listed\.includes\(g\.toLowerCase\(\)\)\);\s*if \(off\.length === 0\) return;\s*if \(!\(await safe\.serverSaw\(minBlock, off\)\)\) throw new Error\(/,
  );
  // The end's read and the planning's record read: Safe only.
  assert.match(LIVE, /listedAfterFlip: safe \? \(minBlock\) => safe\.listedAt\(minBlock\) : undefined,/);
  assert.match(LIVE, /grantNoncesOf: safe \? \(going\) => safe\.grantNonces\(going\) : undefined,/);
  // The readers follow the stack: never a Kernel reader under Safe.
  assert.match(LIVE, /readAnchor: safe \? \(\) => safe\.readAnchor\(\) : async \(\) =>/);
  assert.match(LIVE, /const readCoOwners: RotationSteps\["readCoOwners"\] = safe\n\s+\? \(\) => safe\.readCoOwners\(\)/);
});

test("5b4b-1b: the server's read of the removal starts at the flip's receipt, and the safe-head wait is the host's (absent on the Kernel)", () => {
  const between = (a: string, b: string) => {
    const i = LIVE.indexOf(a);
    assert.ok(i >= 0, a);
    return LIVE.slice(i, LIVE.indexOf(b, i));
  };
  // Fable 5b4b-1 Q7: a read only - the records still wait for it AND for the safe head - so the removed passkey's
  // sessions do not last the wait longer. Started with the flip's own block, the one the after steps reuse.
  const flip = between("flip: async (going, ring, move) => {", "adopt: (chain)");
  assert.match(flip, /const r = await h\.flip\(going, ring, move\);\n(\s+\/\/[^\n]*\n)*\s+if \(safe && r\.block\) void safeServerSaw\(r\.block, going\)\.catch\(\(\) => \{\}\);\n\s+return r;/);
  // The wait is passed through as given; a Kernel host has none, so the sequencer skips it.
  assert.match(LIVE, /confirmFlip: h\.confirmFlip \? \(f\) => h\.confirmFlip!\(f\) : undefined,/);
});

test("events left on an old key are moved from ANY passkey at its unlock, once per ring, never on a partial read", () => {
  const KEYS = readFileSync(new URL("../src/lib/keyring/account-keys.ts", import.meta.url), "utf8");
  // On the Kernel. Under Safe (5b4b-1) the account key replaced the catch-up: the unlock only reads it.
  assert.match(KEYS, /void removalLeftHere\(h, seedAddr\)\.then\(\(\) => \(h\.safe\(\) \? accountKeyAtUnlock\(h\) : organiserKeysLeftBehind\(h, seedAddr\)\)\)/);
  const start = KEYS.indexOf("async function moveKeysLeftBehind(");
  const fn = KEYS.slice(start, KEYS.indexOf("\n}\n", start));
  assert.match(fn, /\(u\.chain\?\.gen \?\? 0\) < 1\) return/, "generation 0 never moved");
  assert.match(fn, /h\.deviceRole\(\) \|\| !\(await h\.currentKeysConfirmed\(\)\)\) return/, "only a co-owner on confirmed keys");
  assert.match(fn, /if \(await hasPendingRotation\(seedAddr\)\) return/, "a removal finishing here moves them itself");
  assert.match(fn, /organiserKeysDue\(u\.parent, key, deployment, \{ strict: true \}\)/, "only on a whole read");
  assert.match(fn, /derived\.privateKey\.fill\(0\)/, "only the address is kept");
  // The mark only after every move, and only for the ring it checked.
  const moves = fn.indexOf("flows.moveOrganiserKey(");
  const mark = fn.indexOf("setItem(organiserKeysMark(seedAddr), ring)");
  assert.ok(moves > 0 && mark > moves, "marked before the moves landed");
  // The chain's anchor, re-read before each op and the mark: a removal elsewhere mid-scan
  // must never see its events moved back to the key the removed passkey holds.
  assert.match(fn, /\(await readAnchor\(h, u\.parent, \{ fresh: true \}\)\) === ring/);
  assert.match(fn, /if \(!\(await stillHere\(\)\)\) return;\s*await flows\.moveOrganiserKey\(/);
  assert.match(fn, /if \(await stillHere\(\)\) globalThis\.localStorage\?\.setItem\(organiserKeysMark\(seedAddr\), ring\)/);
  assert.ok(fn.indexOf("if (enrolling) await enrolling") < fn.indexOf("const ring = "), "the ring is read before this passkey's enrolment lands");
  assert.match(KEYS, /if \(movingKeys\) await movingKeys\.catch\(\(\) => \{\}\);/, "a removal waits for a catch-up op");
});

test("a removal reads what it moves under the generation it LEAVES - before the flip and on a resume after adopt (Fable 12-07 F1)", () => {
  // The host lends keys by generation, never "current": after adopt, current is the new generation.
  assert.match(LIVE, /leaving\(nextGen: number\): \{ signer: ContentFeedSigner; secrets: string\[\] \};/);
  assert.doesNotMatch(LIVE, /oldSigner|oldSecrets/);
  // Before the flip a removal always moves to the device's generation + 1 (rotate.ts).
  assert.match(LIVE, /const leavingNow = \(\) => h\.leaving\(\(h\.chain\?\.gen \?\? 0\) \+ 1\);/);
  for (const step of ["copyEvents: async", "copySiteConfigs: async", "copyProfile: async"]) {
    assert.match(body(step), /const old = leavingNow\(\)\.signer\.address;/, step);
  }
  // After it, each step moves from the pending removal's own generation.
  for (const [step, use] of [
    // ...and the new one's too: a list sealed since the flip must still open (Fable sign-off R1).
    ["list: async", /const from = \[\.\.\.h\.leaving\(run\.gen\)\.secrets, keys\.secret\];\s*const \{ secretKeys \} = await orderKeysOf\(\{ current: keys\.secret, all: from \}\);/],
    ["receipts: async", /h\.leaving\(ctx\.gen\)\.secrets\.map\(/],
    ["social: async", /const old = h\.leaving\(ctx\.gen\)\.signer\.address;[\s\S]*social\.readLive\(old, kind\)/],
  ] as const) {
    assert.match(LIVE.slice(LIVE.indexOf(`      ${step}`)), use, step);
  }
  const keys = readFileSync(new URL("../src/lib/keyring/account-keys.ts", import.meta.url), "utf8");
  assert.match(
    keys,
    /leaving: \(nextGen\) => \{\s*const from = secretsThrough\(u\.seed, u\.chain, nextGen - 1\);\s*if \(!from\) throw new Error\([^)]*\);\s*return \{ signer: deriveFeedSignerKey\(from\.current\), secrets: from\.all \};\s*\},/,
  );
});

test("websites to move come from Swarm, never the directory entry's signer - a stale entry no longer hides one (Fable 12-07 F1)", () => {
  const sites = body("async function ownSites(");
  assert.match(sites, /return \(res\.data \?\? \[\]\)\.filter\(\(s\) => !!s\.siteFeedSigner\);/);
  assert.doesNotMatch(sites, /siteFeedSigner\?\.toLowerCase\(\) ===/);
  // A complete read finding none under that key = not this account's there; a mismatched or unread one stops it.
  const cfg = body("async function ownSiteConfig(");
  assert.match(cfg, /if \(!site\) return null;\s*if \(site\.siteId !== siteId\) throw new Error/);
  // Copy: skipped when none under the old keys. After the flip: skipped when nothing was copied.
  assert.match(body("copySiteConfigs: async"), /const site = await ownSiteConfig\(entry\.siteId, old\);\s*if \(!site\) \{\s*console\.warn\([^\n]*\);\s*continue;\s*\}/);
  // Passed over, it still counts towards "n of m".
  assert.match(LIVE.slice(LIVE.indexOf("      sites: async")), /const site = await ownSiteConfig\(entry\.siteId, keys\.feedSigner\.address\);\s*if \(!site\) \{\s*console\.warn\([^\n]*\);\s*progress\(\+\+done, sites\.length\);\s*continue;\s*\}/);
});

test("a resumed removal never brings back a like or follow withdrawn under the new keys (Fable sign-off S1)", () => {
  const social = LIVE.slice(LIVE.indexOf("      social: async"));
  assert.match(
    social,
    /for \(const subject of subjects\) \{\s*(\/\/[^\n]*\s*)*const now = await social\.readStatement\(keys\.feedSigner\.address, kind, subject\);\s*if \(now === "unavailable"\) throw new Error\([^)]*\);\s*if \(now !== null\) continue;\s*if \(!\(await social\.write\(keys\.feedSigner, kind, subject, true\)\)\) throw/,
  );
});

