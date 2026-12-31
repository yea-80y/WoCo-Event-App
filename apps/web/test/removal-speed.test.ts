/**
 * Passkey removal speed-up (Fable 12-07 design): the pieces around the sequencer - the write hold from the first copy
 * to adopt, one runner per account in the browser, the done screen across the background finish, and a website moved
 * by its pointer alone.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { assertWritable, bindWritesTo, holdWritesBy, writesHeld, WritesHeldError, WritesStoppedError, WRITES_HELD_MESSAGE } from "../src/lib/swarm/write-hold.ts";
import { takeRemovalLock, type LockManagerLike } from "../src/lib/keyring/removal-lock.ts";
import { pendingRemovalOf, removalDoneAfterFinish, removalDoneOf, type RemovalDone } from "../src/lib/keyring/account-keys.ts";

const read = (p: string) => readFileSync(new URL(p, import.meta.url), "utf8");
const OWNER = "0x" + "f1".repeat(20);

test("write hold: only the owner held is refused, case and 0x aside; each hold releases once; nested holds stack", () => {
  assert.equal(writesHeld(), false);
  const a = holdWritesBy(OWNER.toUpperCase().replace("0X", "0x"));
  assert.throws(() => assertWritable(OWNER.slice(2)), (e: Error) => e instanceof WritesHeldError && e.message === WRITES_HELD_MESSAGE);
  assertWritable("0x" + "f2".repeat(20));
  const b = holdWritesBy(OWNER);
  a();
  a();
  assert.throws(() => assertWritable(OWNER), WritesHeldError, "the second hold still stands");
  b();
  assertWritable(OWNER);
  assert.equal(writesHeld(), false);
  // Under Safe the wait for a safe head alone takes a few minutes (Fable 12-07 sign-off, words).
  assert.equal(WRITES_HELD_MESSAGE, "Your account is being secured - try again in a few minutes.");
});

test("F4 at send time: a key bound to an account is refused at each send once that account is gone - a retry included", async () => {
  const KEY = "0x" + "a7".repeat(20);
  let signedIn = true;
  const release = bindWritesTo(KEY.toUpperCase().replace("0X", "0x"), () => signedIn);
  assertWritable(KEY.slice(2));
  assertWritable("0x" + "a8".repeat(20));
  // A paced send re-runs its send on each retry: the check runs again inside it.
  const { pacedSend } = await import("../src/lib/swarm/relay-pacing.ts");
  let sends = 0;
  const busy = new Error("Too many writes - try again in a minute");
  await assert.rejects(
    pacedSend(
      async () => {
        assertWritable(KEY);
        sends++;
        signedIn = false;
        throw busy;
      },
      async () => {},
    ),
    WritesStoppedError,
  );
  assert.equal(sends, 1, "the retry after the sign-out is refused before it sends");
  assert.throws(() => assertWritable(KEY), WritesStoppedError);
  // Released (more than once is fine): the key is free again; others never bound.
  release();
  release();
  assertWritable(KEY);
  // Two removals of the same key: each check must hold, and releasing one leaves the other bound.
  let first = true;
  const r1 = bindWritesTo(KEY, () => first);
  const r2 = bindWritesTo(KEY, () => false);
  assert.throws(() => assertWritable(KEY), WritesStoppedError);
  r2();
  assertWritable(KEY);
  first = false;
  assert.throws(() => assertWritable(KEY), WritesStoppedError, "the first binding outlives the second's release");
  r1();
  assertWritable(KEY);
});

test("write hold: checked where every client-signed chunk leaves, and up front at the store's two action gates", () => {
  const soc = read("../src/lib/swarm/client-soc.ts");
  assert.match(soc, /\): Promise<SocWriteResult> \{\n  assertWritable\(body\.owner\);\n  const res = await authPost/);
  // Paced sends go through the same door.
  assert.match(soc, /return pacedSend\(\(\) => postSignedSoc\(body, \{ establish \}\), /);
  const store = read("../src/lib/auth/auth-store.svelte.ts");
  for (const gate of ["async function ensureContentSigner(): Promise<boolean> {", "async function ensureOrganiserUnlock(opts: { holderKey?: boolean } = {}): Promise<void> {"]) {
    const i = store.indexOf(gate);
    assert.ok(i > 0, gate);
    assert.match(store.slice(i, i + 400), /if \(await _writesHeldHere\(\)\) throw new ShownError\(WRITES_HELD_MESSAGE\);/, gate);
  }
  // The gates ask about the signer this account signs with now, never "anything held" (Fable 12-08 gap 1 consult).
  assert.match(store, /async function _writesHeldHere\(\): Promise<boolean> \{\n\s+if \(!writesHeld\(\)\) return false;\n\s+return writesHeldBy\(\(await _feedSignerIfPresent\(\)\)\?\.address\);\n\}/);
  // Held by the removal from its first copy until the new keys are adopted (rotate.ts; order in keyring-rotate.test.ts).
  const rotate = read("../src/lib/keyring/rotate.ts");
  assert.match(rotate, /holdNow\(\);\n\s+const copied = await copyAll\(s, keys, fresh\);/);
  assert.match(rotate, /const holdNow = \(\) => void \(releaseHold \?\?= s\.holdWrites\(\)\);/);
});

/** A lock manager like the browser's: one holder per name, `ifAvailable` answers null when taken. */
function fakeLocks(): LockManagerLike & { held: Set<string> } {
  const held = new Set<string>();
  return {
    held,
    request: async (name, opts, cb) => {
      if (held.has(name)) return cb(null);
      assert.equal(opts.ifAvailable, true);
      held.add(name);
      try {
        return await cb({ name });
      } finally {
        held.delete(name);
      }
    },
  };
}

test("removal lock: one runner per account across tabs - a second is refused until the first lets go", async () => {
  const locks = fakeLocks();
  const first = await takeRemovalLock(OWNER, locks);
  assert.ok(first);
  assert.equal(await takeRemovalLock(OWNER.toUpperCase().replace("0X", "0x"), locks), null, "the same account, however written");
  const other = await takeRemovalLock("0x" + "aa".repeat(20), locks);
  assert.ok(other, "another account's removal is not blocked");
  first();
  first();
  await new Promise((r) => setImmediate(r));
  const again = await takeRemovalLock(OWNER, locks);
  assert.ok(again, "free once released");
  again();
  other!();
});

test("removal lock: with no Web Locks (or refused), this tab's own set still stops a second runner in it", async () => {
  const first = await takeRemovalLock(OWNER, undefined);
  assert.ok(first);
  assert.equal(await takeRemovalLock(OWNER, undefined), null);
  first();
  const refusing: LockManagerLike = { request: async () => Promise.reject(new DOMException("denied", "SecurityError")) };
  const viaFallback = await takeRemovalLock(OWNER, refusing);
  assert.ok(viaFallback);
  assert.equal(await takeRemovalLock(OWNER, refusing), null);
  viaFallback();
});

test("the store's removal: refused while another runs (the resume at open leaves it be), lock kept through the background finish", () => {
  const keys = read("../src/lib/keyring/account-keys.ts");
  const rot = keys.slice(keys.indexOf("export async function rotateOnRemovalFor("), keys.indexOf("\n}\n", keys.indexOf("export async function rotateOnRemovalFor(")));
  assert.match(rot, /const release = await takeRemovalLock\(u\.parent\);\s*if \(!release\) \{[^}]*if \(opts\.resume && opts\.quiet\) return \{[^}]*\};\s*throw new RotationRefusedError\(REMOVAL_BUSY_MESSAGE\);/);
  // Released by the finish when there is one, else on the way out.
  assert.match(rot, /handedOff = true;\n\s+void finishInBackground\(h, res\.finishing, \{ opts, alive, release \}\);/);
  assert.match(rot, /\} finally \{\n\s+if \(!handedOff\) release\(\);\n\s+\}/);
  // F4: the account changing here stops it; progress for another account is never shown.
  assert.match(rot, /const alive = \(\) => h\.parent\(\)\?\.toLowerCase\(\) === parent;/);
  assert.match(rot, /progress: \(p\) => \{\s*if \(alive\(\)\) h\.setRemovalProgress\(p\);\s*\}/);
  assert.match(rot, /finishProgress: \(p\) => \{\s*if \(alive\(\)\) h\.setRemovalFinishing\(p\);\s*\}/);
  // The store forgets the finish with the account.
  const store = read("../src/lib/auth/auth-store.svelte.ts");
  assert.equal(store.split("_removalFinishing = null;").length - 1, 2, "on an account switch and at sign-out");
  // ...and the running steps: a removal stopped by the change never leaves its box up (Fable 12-07 sign-off, finding 1).
  assert.equal(store.split("_removalFinishing = null;\n    _removalProgress = null;").length - 1, 1, "on an account switch");
  assert.equal(store.split("_removalFinishing = null;\n  _removalProgress = null;").length - 1, 1, "at sign-out");
  // Nothing is said to an account no longer signed in here: no done box, no "finish removing", no second run.
  assert.match(
    rot,
    /res = opts\.owed \? await finishOwedRemoval\(steps\) : await rotateOnRemoval\(steps, going, \{ resume: opts\.resume, emailSignIn: opts\.emailSignIn, code: opts\.code \}\);[^]*?if \(alive\(\)\) \{\s*h\.setPendingRemoval\(null\);\s*if \(res\.ran\) h\.setRemovalDone\(removalDoneOf\(res, \{ owed: opts\.owed \}\)\);\s*if \(res\.finishing\) h\.setRemovalFinishing\(/,
  );
  assert.match(rot, /if \(alive\(\) && !\(e instanceof RotationRefusedError\) && !\(e instanceof RemovalStoppedError\)\) \{\s*await notePendingRemoval\(/);
  assert.match(rot, /if \(!alive\(\)\) return res;\n\s+return await secondRunAfter\(h, res, opts\);/);
});

test("done screen: 'removed' from the lock-out, then brought up to date by the finish - re-shown only for a passkey on the account again", () => {
  const shown = removalDoneOf({ unfinished: [], keyless: ["0xk"], relisted: [], removed: true, events: 3 });
  assert.deepEqual(shown, { unfinished: [], keyless: ["0xk"], relisted: [], hadEvents: true, removed: true });
  // Websites left: still removed (they only move).
  assert.deepEqual(removalDoneAfterFinish(shown, { unfinished: ["sites"], relisted: [] }), { ...shown, unfinished: ["sites"] });
  // A passkey on the account again at the end: no longer "removed".
  const relisted = removalDoneAfterFinish(shown, { unfinished: [], relisted: ["0xr"] });
  assert.equal(relisted?.removed, false);
  // Dismissed meanwhile: nothing comes back, except that.
  assert.equal(removalDoneAfterFinish(null, { unfinished: ["sites"], relisted: [] }), null);
  const back = removalDoneAfterFinish(null, { unfinished: [], relisted: ["0xr"] }) as RemovalDone;
  assert.deepEqual(back, { unfinished: [], keyless: [], relisted: ["0xr"], hadEvents: false, removed: false });
  // Not removed at the lock-out stays not removed.
  assert.equal(removalDoneAfterFinish({ ...shown, removed: false }, { unfinished: [], relisted: [] })?.removed, false);
  // 5b4b-3 PR 3 rule 1.5: another passkey taken off while this ran and still in the new ring - not "removed", said,
  // and re-shown even when dismissed (it needs one more press).
  const owed = removalDoneAfterFinish(shown, { unfinished: [], relisted: [], owedAfter: ["0xb"] });
  assert.deepEqual(owed, { ...shown, removed: false, owedAgain: true });
  assert.deepEqual(removalDoneAfterFinish(null, { unfinished: [], relisted: [], owedAfter: ["0xb"] }), {
    unfinished: [],
    keyless: [],
    relisted: [],
    hadEvents: false,
    removed: false,
    owedAgain: true,
  });
  assert.equal(removalDoneAfterFinish(shown, { unfinished: [], relisted: [], owedAfter: [] })?.owedAgain, undefined);
  // Owed at the hand-off (S2), listed again by the end: the end's read is the final word - no line, no button, removed
  // (Fable PR 3a delta check D1). Not removed for another reason (someone on the account again) stays not removed.
  const owedAtHandOff = { ...shown, removed: false, owedAgain: true as const };
  const cleared = removalDoneAfterFinish(owedAtHandOff, { unfinished: [], relisted: [], owedAfter: [] });
  assert.deepEqual(cleared, shown);
  assert.equal(removalDoneAfterFinish(owedAtHandOff, { unfinished: [], relisted: [], owedAfter: ["0xb"] })?.owedAgain, true);
  const alsoBack = { ...owedAtHandOff, relisted: ["0xr"] };
  assert.equal(removalDoneAfterFinish(alsoBack, { unfinished: [], relisted: [], owedAfter: [] })?.removed, false);
  // At the lock-out (no finish to run): from the result, and "Finish removing" says it was that.
  const lockout = { unfinished: [], keyless: [], relisted: [], removed: false, events: 0 };
  assert.equal(removalDoneOf({ ...lockout, owedAfter: ["0xb"] }).owedAgain, true);
  assert.equal(removalDoneOf({ ...lockout, owedAfter: [] }).owedAgain, undefined);
  assert.equal(removalDoneOf({ ...lockout, removed: true }, { owed: true }).finishedOwed, true);
  assert.equal(removalDoneOf({ ...lockout, removed: true }).finishedOwed, undefined);
});

test("T4.5 'Turn off email sign-in': its done screen and its box say so, from the result and the stored record", () => {
  const lockout = { unfinished: [], keyless: [], relisted: [], removed: true, events: 0 };
  const done = removalDoneOf({ ...lockout, emailSignIn: true });
  assert.equal(done.emailSignIn, true);
  assert.equal(removalDoneOf(lockout).emailSignIn, undefined);
  // Kept as the finish brings the screen up to date - and "not removed" if the key came back.
  assert.equal(removalDoneAfterFinish(done, { unfinished: ["sites"], relisted: [] })?.emailSignIn, true);
  const back = removalDoneAfterFinish(done, { unfinished: [], relisted: ["0xe"] });
  assert.equal(back?.emailSignIn, true);
  assert.equal(back?.removed, false);
  // The box for one that stopped before its flip, rebuilt from the stored record at the next open.
  assert.deepEqual(pendingRemovalOf({ going: ["0xe"], emailSignIn: true }), { going: ["0xe"], emailSignIn: true });
  assert.deepEqual(pendingRemovalOf({ going: ["0xe"], emailSignIn: true }, true), { going: ["0xe"], confirming: true, emailSignIn: true });
  assert.deepEqual(pendingRemovalOf({ going: [] }, false), { going: [], confirming: false, owed: true });
  assert.deepEqual(pendingRemovalOf({ going: ["0xb"] }), { going: ["0xb"] });
  // A recovery code's words travel the same way (two doors PR 3).
  assert.deepEqual(pendingRemovalOf({ going: ["0xc"], code: true }), { going: ["0xc"], code: true });
  assert.equal(removalDoneOf({ unfinished: [], keyless: [], relisted: [], removed: true, events: 0, code: true }).code, true);
  // The screens: "Email sign-in is off", never "Passkey removed", for this row (rule 4.4).
  const status = read("../src/lib/components/passkeys/KeyRingStatus.svelte");
  assert.match(status, /\{#if done\.removed && done\.emailSignIn\}\s*<p class="title">\{EMAIL_OFF_TITLE\}<\/p>\s*<p class="body">\{EMAIL_OFF_DONE_LINE\}<\/p>\s*\{:else if done\.removed && done\.code\}\s*<p class="title">Recovery code removed\.<\/p>\s*<p class="body">[^<]*<\/p>\s*\{:else if done\.removed\}\s*<p class="title">Passkey removed\.<\/p>/);
  assert.match(status, /\{done\.emailSignIn \? EMAIL_OFF_PARTLY_TITLE : done\.code \? "The recovery code isn't fully removed yet\." : "The passkey isn't fully removed yet\."\}/);
  assert.match(status, /\{:else if auth\.pendingRemoval\.emailSignIn\}\s*<!--[^]*?-->\s*<p class="title">\{EMAIL_OFF_UNFINISHED_TITLE\}<\/p>/);
});

test("a website is moved by its pointer alone: publishSitePointer never writes the settings again", () => {
  const sites = read("../src/lib/api/sites.ts");
  const i = sites.indexOf("export async function publishSitePointer(");
  const fn = sites.slice(i, sites.indexOf("\n}\n", i));
  assert.ok(i > 0);
  assert.doesNotMatch(fn, /writeContentFeed/);
  assert.match(fn, /authPost<\{ siteId: string \}>\("\/api\/sites", \{ site, events, siteFeedSigner: feedSigner, gatewayUrl \}\)/);
  // publishSite itself: the settings, then the same pointer.
  assert.match(sites, /route: feedRouteFor\(gatewayUrl\),\n\s+\}\);\n\s+return \{ \.\.\.\(await publishSitePointer\(site, events, feedSigner\.address, gatewayUrl, retry\)\), settingsVersion \};/);
});
