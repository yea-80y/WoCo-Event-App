/**
 * Phase 5b3: how the auth store reaches the Safe stack. The store is a runes module the node tests
 * cannot load, so its decisions live in `safe-store.ts` (runtime-tested in safe-store.test.ts) and
 * this file pins the wiring: where each Safe branch sits, what it must run before, and what it must
 * never touch. Numbers are the rows of the Fable reply (phase5b3-signin-fable-20261205.md).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const SRC = fileURLToPath(new URL("../src/", import.meta.url));
const read = (rel: string) => readFileSync(join(SRC, rel), "utf8");
const STORE = read("lib/auth/auth-store.svelte.ts");

/** A top-level function's text, from its declaration to its closing brace at column 0. */
function body(decl: string, src = STORE): string {
  const i = src.indexOf(decl);
  assert.ok(i >= 0, `not found: ${decl}`);
  assert.equal(src.indexOf(decl, i + 1), -1, `declared twice: ${decl}`);
  return src.slice(i, src.indexOf("\n}\n", i) + 2);
}

/** `a` appears in `text`, and before `b` (which must appear too). */
function before(text: string, a: string, b: string, why: string): void {
  const ia = text.indexOf(a);
  const ib = text.indexOf(b);
  assert.ok(ia >= 0, `${why}: missing ${a}`);
  assert.ok(ib >= 0, `${why}: missing ${b}`);
  assert.ok(ia < ib, `${why}: ${a} must come before ${b}`);
}

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? walk(p) : /\.(ts|svelte)$/.test(name) ? [p] : [];
  });
}

// ── 36: every read of the stack in this app, so a new one is added on purpose ──

const STACK_READS: Record<string, number> = {
  // 5b4b-1: +3 - the key ring's Safe handle, and the own-passkey branch of each removal entry.
  // 5b4b-2: +1 - a record revoke's "no record" / "another record" is done only under Safe.
  // 5b4b-2 names: +1 - holder signing by stack.
  // 5b4b-2 PR 3a: +6 - the add's flow, the link's sign-in, the approval's undelivered cleanup, the link's unfinished
  // mark, the retries after a passkey unlock, and "Try again".
  // 5b4b-2 PR 3b: +1 - the add on this device by stack (its cap check, envelope and record step).
  // 5b4b-3 PR 1: +4 - the doors' answer shown and confirmed, the seed-only key check, and the organiser confirm's
  // doors gate (the Kernel keeps its login-kind answer until 5e).
  // 5b4b-3 PR 2: +2 - an email sign-in's plain removal and `managesPasskeys` (Safe only; the add reads it once).
  // 5b4b-3 PR 3a: +2 - Guard G before a removal (the Kernel's own refusals stand), and "Finish removing" going on to
  // the owed move when nothing of this device's was left (Safe only; the owed state itself is the doors', Safe's).
  // 5b4b-3 PR 3b: +1 - the one press's offer is Safe's (the Kernel card plans its own).
  // Two doors PR 3: +4 - a recovery code is added, offered and named only under Safe, and its removal's words.
  // Two doors PR 4: +2 - getting back in with a code is Safe's, and so is naming it when a passkey's secret moved.
  "lib/auth/auth-store.svelte.ts": 45,
  "lib/auth/stack-key.ts": 2,
  "lib/auth/passkey-record.ts": 1,
  // Two doors PR 4: +1 - the recovery code's own rail.
  "lib/auth/backup-prompt.ts": 2,
  "lib/auth/new-passkey-alert.ts": 1,
  // 5b4b-1: Your passkeys reads the Safe owner list. Two doors PR 3: +1 - which of them are recovery codes.
  "lib/auth/your-passkeys-data.ts": 2,
  "lib/components/auth/SessionEndedBanner.svelte": 1,
  // 5b4b-3 PR 3b: the upgrade card - the one press under Safe, the Kernel's marker and Undo otherwise.
  "lib/creator/gate/UpgradeToPasskey.svelte": 1,
  // 5b4b-2 names PR A: the names list and the claim before it are the account's own under Safe, the server's
  // under the Kernel - one read in each entry point.
  "lib/sub-ens/claim-name.ts": 1,
  "lib/sub-ens/own-names-source.ts": 1,
};

test("36: ACCOUNT_STACK is read only in the files listed, as many times as listed", () => {
  const found: Record<string, number> = {};
  for (const file of walk(SRC)) {
    const src = readFileSync(file, "utf8");
    // Reads, not the import line or a comment naming it.
    const n = src
      .split("\n")
      .filter((l) => !/^\s*(import|\/\/|\*|\/\*\*)/.test(l))
      .reduce((sum, l) => sum + (l.match(/\bACCOUNT_STACK\b/g)?.length ?? 0), 0);
    if (n) found[file.slice(SRC.length)] = n;
  }
  assert.deepEqual(found, STACK_READS);
});

// ── C7: owner changes refused up front, the Kernel refused at its leaf ──

test("C7: owner changes are the Kernel's until 5b4, one constant, refused with words for the person", () => {
  assert.match(STORE, /\nconst OWNER_CHANGES = ACCOUNT_STACK === "kernel";\n/);
  assert.match(body("function _refuseUntilOwnerChanges("), /if \(!OWNER_CHANGES\) throw new ShownError\(NOT_YET_MESSAGE\);/);
});

// 5b4b-1 took the two removal entries out on purpose (pinned below), 5b4b-2 PR 3a the link's two (pinned in
// "5b4b-2 PR 3a" below), PR 3b the add on this device (pinned below); the rest are 5b4b-3's and Phase 6's.
const OWNER_CHANGE_ENTRIES = [
  "async function cancelPasskeyUpgrade(",
  "async function setupAccountRecovery(",
  "async function removeAccountBackups(",
  "async function revokeAccountBackup(",
  "async function recoverAndRekey(",
];

test("C7: each owner-change entry refuses as its first statement, before any ceremony, read or write", () => {
  for (const decl of OWNER_CHANGE_ENTRIES) {
    const b = body(decl);
    // The first statement after the signature's opening brace (comments skipped).
    const open = b.indexOf("{\n", b.search(/\)(: Promise<[^\n]*>)? \{\n/));
    const first = b
      .slice(open + 2)
      .split("\n")
      .map((l) => l.trim())
      .find((l) => l && !l.startsWith("//"));
    assert.equal(first, "_refuseUntilOwnerChanges();", decl);
  }
  // 5b4b-3 PR 3b: the upgrade runs under Safe as the one press - the Kernel's swap flow only where owner changes are
  // the Kernel's. A plain function returning one promise, shared by every caller while it runs.
  assert.match(
    body("function upgradeToPasskey("),
    /\{\n  if \(!_upgradeInFlight\) \{\n(\s+\/\/[^\n]*\n)*\s+_upgradeInFlight = \(OWNER_CHANGES \? _upgradeFlow\(\)\.then\(\(\{ flow, host, io \}\) => flow\.runUpgrade\(host, io, opts\.onProgress\)\) : _onePress\(opts\.onProgress\)\)/,
  );
  assert.doesNotMatch(body("function upgradeToPasskey("), /NOT_YET_MESSAGE/);
});

// ── 5b4b-1: removal under Safe ──

test("5b4b-1: the removal entries run under Safe - another passkey through the rotation, this device's own through rule 15", () => {
  for (const decl of ["async function removePasskey(grantee", "async function removePasskeys("]) {
    assert.doesNotMatch(body(decl), /_refuseUntilOwnerChanges|OWNER_CHANGES/, decl);
  }
  const one = body("async function _removePasskeyConfirmed(");
  // The Safe branch sits before the Kernel's own-removal branch, which stays as it was.
  before(one, '} else if (target === self && ACCOUNT_STACK === "safe") {\n    await _removeOwnPasskeySafe(parent, self);\n    return;', "} else if (target === self) {", "Safe first");
  assert.match(one, /await _rotateOnRemoval\(\[target\], opts\);/);
  const many = body("async function removePasskeys(");
  before(many, "if (others.length > 0) await _rotateOnRemoval(others);", 'if (ACCOUNT_STACK === "safe") return _removeOwnPasskeySafe(parent, self);', "the others first");
  before(many, 'if (ACCOUNT_STACK === "safe") return _removeOwnPasskeySafe(parent, self);', 'await import("./co-owner-flows.js")', "never the Kernel's flows");
});

test("5b4b-1: the own removal under Safe - stopped before the record = nothing changed; past it = forgotten and signed out, saying why", () => {
  const b = body("async function _removeOwnPasskeySafe(");
  // The record's revoke stops the removal only when the server certainly kept it (5b2 carried).
  assert.match(b, /if \(res && flows\.ownRecordRevokeVerdict\(res\) === "stands"\) throw new Error\(_grantRefusalMessage\(res\)\);\n\s+pastRecord = true;/);
  assert.match(b, /\.catch\(\(e: unknown\) => \{\n[^\n]*\n\s+return null;/, "an unanswered revoke goes on");
  // A DEVICE_REMOVED meanwhile waits: the self-pay retry re-signs with the owner key (5b2 carried).
  before(b, "_ownRemovalInFlight = true;", "await flows.removeOwnPasskey(", "set before the flow");
  assert.match(b, /\} finally \{\n\s+_ownRemovalInFlight = false;\n\s+\}/);
  assert.match(b, /if \(stopped && !pastRecord\) \{\n(\s+\/\/[^\n]*\n)*\s+if \(removedMeanwhile\) void _onSafeKeyRemoved\(\);\n\s+throw stopped\.e;/);
  before(b, "await m.forgetSafePasskey(await _safeHost(), self);", "await logout({ force: true });", "forgotten, then signed out");
  before(b, "if (message) _postAuthNotice(message);", "await logout({ force: true });", "the words survive the sign-out");
  assert.match(b, /if \(message\) throw new ShownError\(message\);\n\}$/);
  assert.match(body("async function _onSafeKeyRemoved("), /\{\n\s+if \(_ownRemovalInFlight\) \{\n\s+_removedDuringOwnRemoval = true;\n\s+return;\n\s+\}/);
});

// ── 5b4b-2 PR 3b: adding a passkey on this device under Safe ──

test("5b4b-3 PR 3b: \"Add a passkey\" is exactly the add the one press runs - one body, handed back whole", () => {
  assert.match(
    body("async function addPasskeyOnThisDevice("),
    /\): Promise<\{ provider: PasskeyProviderId; grantee: string \}> \{\n  const r = await _addPasskeyHere\(onStep\);\n  return \{ provider: r\.passkey\.provider, grantee: r\.grant\.grantee \};\n\}/,
  );
  assert.equal(STORE.split("await _addPasskeyHere(").length - 1, 2, "the button and the one press, nothing else");
});

test("5b4b-2 PR 3b: adding a passkey on this device runs under Safe - the new passkey's envelope the last thing before its op (Fable 3b consult Q1)", () => {
  const add = body("async function _addPasskeyHere(");
  assert.doesNotMatch(add, /_refuseUntilOwnerChanges|OWNER_CHANGES/);
  assert.equal(add.match(/\bACCOUNT_STACK\b/g)?.length, 1, "one read");
  assert.match(add, /\n  const safe = ACCOUNT_STACK === "safe";\n/);
  // Kernel (live): unchanged - its envelope first, before the ring and the op.
  const kernel = add.slice(add.indexOf("  if (!safe) {\n"), add.indexOf('  onStep?.("linking");'));
  assert.match(kernel, /^  if \(!safe\) \{\n    onStep\?\.\("saving"\);\n    try \{\n      const \{ writePortabilityEnvelope \} = await import\("\.\/recovery-portability\.js"\);/);
  assert.doesNotMatch(kernel, /writeSafePortability/);
  before(add, "await writePortabilityEnvelope(", "await _ringForChange(", "Kernel: its envelope before the ring");
  // Safe: nothing that hands the new passkey the secrets where it can find them alone before the op is ready to go -
  // the envelope sits in the record step, which the flow runs after the plan, the sponsor and the signature.
  const call = add.slice(add.indexOf("await _addCoOwnerWithRecord("), add.indexOf("ring ?? undefined,\n  );"));
  assert.equal(add.indexOf("writeSafePortability"), add.indexOf("writeSafePortability", add.indexOf("await _addCoOwnerWithRecord(")), "only inside the add's record step");
  assert.match(
    call,
    /safe\n      \? \(plannedAt, secsLeft\) =>\n          addedPasskeyRecord\(\n            \{\n              grant: grantAdded,/,
  );
  // The NEW passkey's keys, naming this account and seed, first write: never the signed-in passkey's.
  assert.match(
    call,
    /\(await import\("\.\/safe-portability\.js"\)\)\.writeSafePortability\(\{\s*portability: added\.keys,\s*account: parent,\s*identitySeed: seed,\s*firstWrite: true,\s*\}\),/,
  );
  assert.doesNotMatch(call, /_safeBackfillEnvelope|_passkeyKeys|recovery-portability/);
  assert.match(call, /revoke: \(grantNonce\) => _revokeRecordOnce\(parent, added\.address, \{ grantNonce \}\),/);
  assert.match(call, /plannedAt!,\n            secsLeft!,\n          \)\n      : grantAdded,/);
  // Q1 rule 1: no add while an undelivered link's cleanup runs - before any passkey sheet.
  before(add, "  if (_linkCleanup) throw new ShownError(LINK_CLEANUP_RUNNING_MESSAGE);\n", "await _freshOwnerConfirm();", "no add during an X1 cleanup");
  before(add, "await _freshOwnerConfirm();", "await createAddedPasskey(", "confirmed fresh before the new passkey is made");
  // An email sign-in's key check (5b4b-3 PR 2): read fresh before its confirm, so no code is asked for nothing.
  before(add, "const verdict = await _seedOnlyKeys({ fresh: true });", "await _freshOwnerConfirm();", "an email door past generation 0 refused first");
  // Q3: a full account refused before a passkey is made that could only be left unused.
  const cap = add.slice(add.indexOf("  if (safe) {\n"), add.indexOf("await createAddedPasskey("));
  assert.match(cap, /^  if \(safe\) \{\n[\s\S]*const listed = await \(await _keys\(\)\)\.listedPasskeys\(_keysHost\(\)\);\n[^\n]*MAX_ORDINARY_OWNERS[^\n]*\n    if \(listed !== "error" && listed\.length >= MAX_ORDINARY_OWNERS\) throw new ShownError\(TOO_MANY_OWNERS_MESSAGE\);\n  \}/);
});

test("5b4b-2 PR 3b (2b sign-off note 1): every Safe add writes a NEW grant before its op - both callers, through the Safe flow", () => {
  // The flow writes the record before the op on every call (safe-co-owner-flows.test.ts); here, what it writes is a
  // grant signed now with a fresh nonce - never one kept from an earlier attempt - so a removal's revoke bound to the
  // record it planned against can never take an added-back passkey's.
  assert.equal(STORE.split("await _addCoOwnerWithRecord(").length - 1, 2, "the add and the approval are the only callers");
  assert.match(
    body("async function _addPasskeyHere("),
    /const grantAdded = \(plannedAt\?: number\) => _grantDevice\(ownerKey, parent, added\.address, credentialTagOf\(credentialId\), plannedAt\);\n  const \{ value: grant, sent, added: addedNow, listedAt \} = await _addCoOwnerWithRecord\(\n    added\.address,\n    safe\n      \? \(plannedAt, secsLeft\) =>\n          addedPasskeyRecord\(\n            \{\n              grant: grantAdded,/,
  );
  assert.match(
    body("async function approveDeviceLink("),
    /await _addCoOwnerWithRecord\(\s*grantee,\s*\(plannedAt\) => _grantDevice\(ownerKey, parent, grantee, credentialTag, plannedAt\),/,
  );
  assert.match(body("async function _addCoOwnerWithRecord("), /async \(plannedAt, secsLeft\) => \(written = await record\(plannedAt, secsLeft\)\),/);
  assert.match(body("async function _grantDevice("), /const \{ grant, grantSig \} = await signDeviceGrant\(ownerKey, parent, grantee, credentialTag\);/);
  const signs = readFileSync(new URL("../src/lib/auth/device-grant-sign.ts", import.meta.url), "utf8");
  assert.match(signs.slice(signs.indexOf("export async function signDeviceGrant("), signs.indexOf("export async function signDeviceGrantRevoke(")), /nonce: randomNonce\(\),/);
});

test("C7: no Kernel is built under Safe, whoever asks - and nothing prefetches or prebuilds one", () => {
  for (const decl of ["async function _ensureKernel(", "async function _ensureKernelForWeb3Auth("]) {
    assert.match(body(decl), /\{\n(  \/\/[^\n]*\n)*  if \(ACCOUNT_STACK !== "kernel"\) throw new ShownError\(NOT_YET_MESSAGE\);/, decl);
  }
  assert.match(body("function _scheduleKernelPrebuild("), /\{\n  if \(ACCOUNT_STACK !== "kernel"\) return;\n  setTimeout/);
  assert.match(body("function prefetchPasskeySdk("), /const heavy = ACCOUNT_STACK !== "kernel" \|\| hasAnyCachedKernelAddress\(\)/);
});

// ── Sign-in: the Safe branch sits right after the key arrives, before anything of the Kernel's ──

test("13, C12: a passkey sign-in under Safe leaves the Kernel path right after the ceremony; the module restores the pin", () => {
  const b = body("async function loginPasskeyResult(");
  before(b, '_loginStage = "finalizing";', 'if (ACCOUNT_STACK === "safe") {', "after the ceremony");
  const branch = b.slice(b.indexOf('if (ACCOUNT_STACK === "safe") {'), b.indexOf("return { ok: true };") + 20);
  assert.match(branch, /replacedPin = undefined;\n\s+await _loginPasskeySafe\(account, mode\);/);
  for (const kernelStep of ["readOrphanTombstone", "buildKernelFromPrivateKey", "_guardPasskeyRecord", "_boundKernelFor", "_verifyPortabilityEnvelope", "_putRecoveryBinding"]) {
    before(b, 'if (ACCOUNT_STACK === "safe") {', kernelStep, "before the Kernel's steps");
  }
  // The catch's pin restore cannot fire a second time for a Safe refusal.
  assert.match(b, /if \(replacedPin !== undefined && RECORD_REFUSALS\.has\(err\.name\)\) await _restoreReplacedPin\(replacedPin\);/);
});

test("19: an email sign-in under Safe leaves before the tombstone; the #1051 guard runs first, every time", () => {
  const b = body("async function _runWeb3AuthSignIn(");
  before(b, 'if (ACCOUNT_STACK === "safe") {', 'step = "tombstone";', "before the Kernel's steps");
  before(b, "if (isOrphanedCredentialError(e) || isWeb3AuthSignInError(e)) throw e;", 'if ((e as Error | null)?.name === "SafeSignInRefusedError") throw e;', "catch");
  before(b, '"SafeSignInRefusedError") throw e;', "signInFailureCode(", "a refusal keeps its words");
  const safe = body("async function _runSafeEmailSignIn(");
  before(safe, "if (!who) throw", ".runSafeEmailSignIn(", "who signed in is known before any read");
  before(safe, "if (keyChanged(known, address)) throw await _refuseChangedEmailKey(", ".runSafeEmailSignIn(", "#1051 before any read");
  assert.doesNotMatch(safe, /fastOverride|writeCachedKernelAddress|buildKernel|_ensureKernel|_scheduleKernelPrebuild/);
  // The reference stays unscoped (C8): written as before, naming the Safe account.
  assert.match(safe, /writeIdentityRecord\(who\.tag, \{ eoa: address, kernel: c\.account, identity: who\.identity \}\);/);
});

test("20: an upgraded email key's refusal clears the Kernel's caches only on the Kernel", () => {
  assert.match(
    body("async function _refuseUpgradedEmailLogin("),
    /if \(ACCOUNT_STACK === "kernel"\) \{\n\s+clearCachedKernelAddress\("web3auth", eoa\);\n\s+clearVerifiedBinding\("web3auth", eoa\);\n\s+\}/,
  );
});

test("21, 33: the passkey commit names the account, no device role and no Kernel, and the session slot follows the key", () => {
  const b = body("async function _commitSafePasskey(");
  for (const line of ["_parent = c.account;", "_seedAddress = account.address;", "_kernel = null;", "_deviceRole = false;"]) {
    assert.ok(b.includes(line), line);
  }
  // restoreSession keeps only a delegation THIS key signed: the key must be set before the restore.
  before(b, "_seedAddress = account.address;", "await _restoreCachedAuth();", "33");
  before(b, 'if (mode === "create") _setPendingPasskeyRecord(', "await _restoreCachedAuth();", "the record is queued before any session");
  before(b, "if (c.identitySeed) _setUnlockedSeed(", "if (!c.identitySeed) await _establishPasskeySeedEagerly();", "a carried seed is never re-derived");
  assert.doesNotMatch(b, /writeCachedKernelAddress|writeVerifiedBinding|_putRecoveryBinding|DEVICE_KERNEL_BINDING/);
});

test("the Safe helpers in the store reach no Kernel code", () => {
  for (const decl of [
    "async function _safeHost(",
    "async function _loginPasskeySafe(",
    "async function _commitSafePasskey(",
    "async function _runSafeEmailSignIn(",
    "function _safeCheckSoon(",
    "async function _onSafeKeyRemoved(",
    "function _safeBackfillEnvelope(",
    "async function _safeAccount(",
    "async function _safeCoOwnerHost(",
    "async function _removeOwnPasskeySafe(",
    // 5b4b-2 PR 3a
    "async function _linkSignInSafe(",
    "async function _settleLinkedPasskeySafe(",
    "async function _cleanupUndeliveredLinkSafe(",
    "function _safeAfterUnlock(",
    "async function finishLinkedPasskey(",
    // 5b4b-3 PR 3b
    "async function _safeCarriedCheck(",
    "async function _takeBackAddedSafe(",
    "async function onePressOffer(",
    "async function _onePress(",
    "async function _upgradeToPasskeySafe(",
    "async function _switchToAddedSafe(",
    "async function _forgetEmailSignIn(",
  ]) {
    assert.doesNotMatch(body(decl), /kernel-account|buildKernel|_ensureKernel|_kernel\b(?! = null)|recovery-finalize|envelope-reprobe/, decl);
  }
});

// ── Restore (C11) ──

test("C11: both restores keep a stored sign-in only if the module allows it, else clear everything", () => {
  const b = body("async function init(");
  assert.match(b, /if \(hasCredential && storedParent && storedSeedAddr && !\(await _safeRestoreOk\("passkey", storedParent, storedSeedAddr\)\)\) \{\n\s+await clearAllAuth\(\);/);
  assert.match(
    b,
    /\(decision\.action === "adopt" \|\| decision\.action === "adopt-without-key"\) &&\n\s+!\(await _safeRestoreOk\("email", storedParent, storedSeedAddr\)\)\n\s+\) \{\n\s+await clearAllAuth\(\);/,
  );
  assert.match(body("async function _safeRestoreOk("), /if \(ACCOUNT_STACK !== "safe"\) return true;/);
  // The background check is scheduled at every restore that keeps a sign-in (no read blocks the load).
  assert.equal(b.match(/_safeCheckSoon\(\);/g)?.length, 3);
});

test("24: the Kernel's restore follow-ups run only on the Kernel; under Safe no passkey is a device", () => {
  const b = body("async function _restoreCachedAuth(");
  const kernelOnly = b.slice(b.indexOf('if (ACCOUNT_STACK === "kernel") {'), b.indexOf("} else {", b.indexOf('if (ACCOUNT_STACK === "kernel") {')));
  for (const call of ["_boundKernelFor(", "_upgradeIfCoOwner(", "_retryLinkedEnvelope(", "_retryPendingRemovals(", "_resumeUpgrade("]) {
    assert.ok(kernelOnly.includes(call), call);
    assert.equal(b.split(call).length, 2, `${call} only there`);
  }
  // Under Safe a restore holds no passkey keys: it only shows an unfinished link; the retries need the keys.
  assert.match(b, /\} else \{\n(\s+\/\/[^\n]*\n)*\s+_deviceRole = false;\n\s+_refreshLinkUnfinished\(\);\n\s+\}/);
});

test("5b4b-2 PR 3a: under Safe the kept removals and a link's envelope are retried at every mint and every passkey unlock with a session", () => {
  const mint = body("async function ensureSession(");
  const safe = mint.slice(mint.indexOf('if (_kind === "passkey" && ACCOUNT_STACK === "safe") {'), mint.indexOf('} else if (_kind === "passkey") {'));
  assert.match(safe, /void _retryPendingRemovals\(\)\.catch\(\(\) => \{\}\);/);
  // The unlock: once the eager seed is in, never before it (the envelope needs the seed).
  assert.match(body("async function _ensurePasskeyKey("), /void _establishPasskeySeedEagerly\(\)\.then\(_safeAfterUnlock\);\n\}$/);
  const after = body("function _safeAfterUnlock(");
  assert.match(after, /if \(ACCOUNT_STACK !== "safe" \|\| _kind !== "passkey" \|\| !_sessionAddress\) return;/, "never mints a session for it");
  assert.match(after, /if \(_linkUnfinished\) void _safeBackfillEnvelope\(\);/, "the envelope only for a marked link");
  assert.match(after, /void _retryPendingRemovals\(\)\.catch\(\(\) => \{\}\);/);
});

// ── Session mint, seeds (C6), removal (C5), the session refused (C4), sign-out ──

test("26: after a session mint under Safe, the Safe envelope back-fill and the record - no upgrade resume", () => {
  const b = body("async function ensureSession(");
  const safe = b.slice(b.indexOf('if (_kind === "passkey" && ACCOUNT_STACK === "safe") {'), b.indexOf("} else if (_kind === \"passkey\") {"));
  assert.match(safe, /void _safeBackfillEnvelope\(\);\n\s+void _maybeWritePasskeyRecord\(\);/);
  assert.doesNotMatch(safe, /_maybeBackfillPortabilityEnvelope|_resumeUpgrade/);
  const fill = body("function _safeBackfillEnvelope(");
  before(fill, 'if (_kind !== "passkey" || !_parent || !_seedAddress || !_passkeyKeys || !seed) return Promise.resolve("later" as const);', "backfillSafeEnvelope(", "only with the keys unlocked");
  // PR 3a sign-off change 2: everything the write names is taken before any await; a run is joined only by the same
  // passkey on the same account, and only its own run clears the slot.
  assert.ok(fill.indexOf("const a = {") > 0 && fill.indexOf("const a = {") < fill.indexOf("await _safe()"), "nothing the write names is read after an await");
  assert.match(fill, /const who = `\$\{a\.seedAddr\}:\$\{a\.account\}`;\n\s+if \(_safeBackfillInFlight\?\.who === who\) return _safeBackfillInFlight\.run;/);
  assert.match(fill, /backfillSafeEnvelope\(await _safeHost\(\), a\)/);
  assert.match(fill, /if \(_safeBackfillInFlight\?\.run === run\) _safeBackfillInFlight = null;/);
  // Q2 rule 4: the link's mark goes on "wrote" or "skipped" (an envelope naming this account and seed) only.
  assert.match(fill, /if \(r\?\.action === "wrote" \|\| r\?\.action === "skipped"\) \{\n\s+_clearLinkEnvelopeMark\(a\.seedAddr\);/);
  assert.equal(fill.split("_clearLinkEnvelopeMark(").length, 2, "cleared nowhere else in the back-fill");
  // Item 5: a refused back-fill is said once per app open to the signed-in person (sign-off change 1); the mark stays.
  // Only to the sign-in the run started for (delta check): a sign-out meanwhile already reset the notice.
  assert.match(fill, /if \(_seedAddress\?\.toLowerCase\(\) === a\.seedAddr && _parent\?\.toLowerCase\(\) === a\.account && !_envelopeRefusedShown\) \{\n\s+_envelopeRefusedShown = true;\n\s+_linkNotice = ENVELOPE_REFUSED_MESSAGE;/);
  assert.doesNotMatch(fill, /_postAuthNotice/);
  // Cleared with the person: a switch and a sign-out drop the notice, a sign-out the unfinished flag too.
  assert.match(body("async function _clearStaleAuthForSwitch("), /_keyRingNotice = null;\n\s+_linkNotice = null;/);
  assert.match(body("async function clearAllAuth("), /_keyRingNotice = null;\n\s+_linkNotice = null;\n\s+_linkUnfinished = false;/);
  // 5b4b-3 PR 3b: where a one press stopped is this account's, never the next one's.
  for (const decl of ["async function _clearStaleAuthForSwitch(", "async function clearAllAuth("]) {
    assert.match(body(decl), /\n\s+_onePressNotice = null;\n/, decl);
  }
});

test("PR 3a sign-off Q3: the removal retry keeps what was appended while it ran; only what it finished goes", () => {
  const b = body("async function _retryPendingRemovals(");
  assert.match(b, /if \(res\.ok \|\| _recordRemovalDone\(res\)\) finished\.add\(p\.revokeSig\);/);
  assert.match(b, /_writePendingRemovals\(parent, _readPendingRemovals\(parent\)\.filter\(\(p\) => !finished\.has\(p\.revokeSig\)\)\);/);
  assert.doesNotMatch(b, /_writePendingRemovals\(parent, left\)/);
});

test("C6: under Safe a passkey's own seed is derived only for the account that key made", () => {
  const b = body("async function _unlockPasskeySeed(");
  assert.match(b, /ACCOUNT_STACK === "safe"\n\s+\? !\(await import\("\.\/safe-signin\.js"\)\)\.maySafeDerivePasskeySeed\(seedAddr, parent\)\n\s+: !!\(await _boundKernelAddress\(seedAddr\)\);/);
  before(b, "if (carried) {", "establishPasskeyIdentitySeed(", "refused before the derivation");
});

test("C5: a removed key under Safe goes through one handler, for either kind", () => {
  assert.match(body("async function onDeviceRemoved("), /\{\n(\s+\/\/[^\n]*\n)*\s+if \(ACCOUNT_STACK === "safe"\) return _onSafeKeyRemoved\(\);/);
  const b = body("async function _onSafeKeyRemoved(");
  assert.match(b, /if \(_forgettingDevice \|\| !who\) return;/);
  // Fable PR 3 rule 9b: one decision and one sentence - what the device holds for the key is forgotten whatever
  // `_kind` says, never a branch by kind.
  assert.match(b, /\n\s+await \(await _safe\(\)\)\.forgetSafePasskey\(await _safeHost\(\), who\.key\);\n\s+_postAuthNotice\(KEY_OFF_ACCOUNT_MESSAGE\);\n\s+await logout\(\{ force: true \}\);/);
  assert.doesNotMatch(b, /_kind/);
  assert.doesNotMatch(b, /UPGRADED_TO_PASSKEY_MESSAGE|DEVICE_REMOVED_MESSAGE/);
});

test("9b: a Safe sign-in refused for a key off its account gets one sentence, and the email runner ends its own session", () => {
  const host = body("async function _safeHost(");
  assert.match(host, /removedError: \(who\) => \{\n\s+_postAuthNotice\(KEY_OFF_ACCOUNT_MESSAGE\);\n\s+return new OrphanedCredentialError\(null, who\.account, KEY_OFF_ACCOUNT_MESSAGE\);/);
  assert.doesNotMatch(host, /upgradedError|_refuseUpgradedEmailLogin/);
  const email = body("async function _runSafeEmailSignIn(");
  assert.match(email, /if \(\(e as Error \| null\)\?\.name === "SafeSignInRefusedError" \|\| isOrphanedCredentialError\(e\)\) \{\n\s+try \{\n\s+const \{ logoutWeb3Auth \} = await import\("\.\/web3auth-account\.js"\);/);
});

test("C4: a session the server refused runs the Safe check at once, either kind", () => {
  assert.match(body("function onSessionRejected("), /\{\n(\s+\/\/[^\n]*\n)*\s+if \(ACCOUNT_STACK === "safe"\) return _safeCheckSoon\(\{ force: true \}\);/);
  const b = body("function _safeCheckSoon(");
  // The removal acts only for the sign-in the check was started for.
  assert.match(b, /const now = _safeWho\(\);\n\s+return !!now && now\.account === account && now\.key === key;/);
});

test("sign-off 3: a sign-in committed without the chain's word runs the check at once, past a restore's throttle", () => {
  for (const decl of ["async function _commitSafePasskey(", "async function _runSafeEmailSignIn("]) {
    const b = body(decl);
    assert.match(b, /if \(c\.checkSoon\) _safeCheckSoon\(\{ force: true \}\);/, decl);
    assert.doesNotMatch(b, /_safeCheckSoon\(\);/, decl);
  }
});

test("sign-off 4: a refused email sign-in under Safe ends the Web3Auth session before the refusal is shown", () => {
  const b = body("async function _runSafeEmailSignIn(");
  // The key off its account too (PR 3 rule 9b): the store's one refusal no longer ends the session for it.
  const cond = 'if ((e as Error | null)?.name === "SafeSignInRefusedError" || isOrphanedCredentialError(e)) {';
  const refused = b.slice(b.indexOf(cond));
  before(refused, "await logoutWeb3Auth();", "throw e;", "the session ends before the refusal goes up");
  before(b, ".runSafeEmailSignIn(", cond, "around the module's refusal");
});

test("sign-off 2: the store's host raises the tab's read floor, the one every Safe read honours", () => {
  assert.match(body("async function _safeHost("), /raiseFloor: \(account, block\) => m\.raiseSafeFloor\(account, block\),/);
  assert.match(read("lib/auth/safe-store.ts"), /export function raiseSafeFloor\(account: string, block: number\): void \{\n\s+tabSafeDeviceMarks\(\)\.raiseFloor\(account, block\);\n\}/);
});

test("sign-off 5, 5b4b-1: under Safe the new-passkey alert diffs the account's owners, never the Kernel's chain", () => {
  const src = read("lib/auth/new-passkey-alert.ts");
  const reader = src.slice(src.indexOf("const chainPasskeys"), src.indexOf("\n};\n", src.indexOf("const chainPasskeys")));
  before(reader, 'if (ACCOUNT_STACK === "safe") {', 'await import("./kernel-account.js")', "the Safe branch returns before the Kernel read");
  assert.match(body("export async function passkeysAddedSinceLastLook(", src), /readList: PasskeyListReader = chainPasskeys/);
  const rows = read("lib/auth/your-passkeys-data.ts");
  before(rows, 'if (ACCOUNT_STACK === "safe") {', 'await import("./kernel-account.js")', "Your passkeys too");
});

test("31: sign-out under Safe drops the person's payment services and keeps the binding and the locked seed", () => {
  const b = body("async function logout(");
  assert.match(b, /if \(ACCOUNT_STACK === "safe"\) \{\n\s+try \{\n\s+await \(await import\("\.\/safe-selfpay-hooks\.js"\)\)\.onSafeSignOut\(\);/);
  assert.doesNotMatch(b, /SAFE_ACCOUNT_BINDING|clearSafeBinding|forgetSafePasskey|_clearSeedEverywhere/);
});

test("C9, 5b4b-1: the key ring's anchor is read by stack, and under Safe the ring flows get the Safe handle", () => {
  assert.match(
    body("function _keysHost("),
    /readRingAnchor: \(account\) => _readRingAnchorByStack\(account\),\n(\s+\/\/[^\n]*\n)*\s+safe: \(\) => \(ACCOUNT_STACK === "safe" \? \{ coOwnerHost: _safeCoOwnerHost \} : null\),/,
  );
  assert.doesNotMatch(body("function _keysHost("), /ownerChanges|OWNER_CHANGES/);
  // The handle is the D9 one: the account and its signer taken together, "locked" without the key, never a ceremony.
  const h = body("async function _safeCoOwnerHost(");
  assert.match(h, /const a = await _safeAccount\(\);/);
  assert.match(h, /if \(!a\) throw new Error\(_seedLockedMessage\(\)\);/);
  assert.doesNotMatch(h, /ensure|authenticatePasskey|_freshMainPasskey/);
  assert.match(
    body("async function _readRingAnchorByStack("),
    /if \(ACCOUNT_STACK === "safe"\) return \(await _safe\(\)\)\.readSafeRingAnchor\(await _safeReader\(\), account\);\n\s+return \(await import\("\.\/kernel-account\.js"\)\)\.readRingAnchor\(account\);/,
  );
});

test("D9: the Safe account handle never starts a ceremony and its signer dies with the unlock or the account", () => {
  const b = body("async function _safeAccount(");
  assert.match(b, /if \(!hexKey \|\| _parent\?\.toLowerCase\(\) !== account\) return null;/);
  assert.match(b, /const alive = \(\) => gen === _lockGen && _parent\?\.toLowerCase\(\) === account;/);
  // 5b4b-2 names: the op signer and the name signer die with the same unlock.
  assert.match(b, /m\.safeUnlockSigner\(key, account, alive\)/);
  assert.match(b, /signHolder: \(typed\) => m\.signSafeHolder\(env, key, account, typed, alive\)/);
  assert.doesNotMatch(b, /ensure|authenticatePasskey|ensureOrganiserUnlock|_freshMainPasskey/);
});

test("5b4b-2 names: a Safe signs as the holder through its own branch, the statement checked before any sheet", () => {
  const b = body("async function signTypedDataAsHolder(");
  // The Safe branch comes before the Kernel's chain check and build: no Kernel module on the Safe stack.
  before(b, 'ACCOUNT_STACK === "safe") return _signAsHolderSafe(typed, opts);', "if (typed.domain.chainId !== ", "Safe first");
  before(b, 'ACCOUNT_STACK === "safe") return _signAsHolderSafe(typed, opts);', "_ensureKernelForKind(opts)", "never the Kernel's build");
  const s = body("async function _signAsHolderSafe(");
  before(s, "m.checkSafeHolderStatement(typed);", "await _ensurePasskeyKey();", "refused before the passkey sheet");
  // Silent never opens a sheet: the same test the Kernel build makes.
  before(s, "if (opts.silent && !(_passkeyPrivateKey && _passkeyKeys && _seedAddress)) throw new HolderKeyLockedError();", "await _ensurePasskeyKey();", "silent first");
  // The key that signs is the signed-in account's, re-checked after the sheet.
  before(s, "await _ensurePasskeyKey();", "_parent?.toLowerCase() !== parent", "account re-checked after the sheet");
  assert.match(s, /if \(!a \|\| a\.account !== parent\) throw new Error\(_seedLockedMessage\(\)\);\n  return a\.signHolder\(typed\);/);
});

test("the Safe modules stay out of the store's eager graph: type imports and dynamic imports only", () => {
  const statics = [...STORE.matchAll(/^import (?!type )[^;]*?from "\.\/(safe-[^"]+)";/gm)].map((m) => m[1]);
  assert.deepEqual(statics, []);
  assert.match(STORE, /\nconst _safe = \(\) => import\("\.\/safe-store\.js"\);\n/);
});

// ── 40: the session-ended banner's one extra sentence ──

test("40: the clock sentence shows only under Safe, only for a passkey", () => {
  const banner = read("lib/components/auth/SessionEndedBanner.svelte");
  assert.match(banner, /const clockHint = \$derived\(ACCOUNT_STACK === "safe" && auth\.kind === "passkey"\);/);
  assert.match(banner, /\{#if clockHint\}If you just added this passkey back, check this device's date and time\.\{\/if\}/);
});
