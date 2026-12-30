/**
 * Every passkey a co-owner (#746): the wiring in the store, pinned at the source
 * (the flows touch WebAuthn, the chain and the server, so their ORDER is what a unit
 * test can hold). What each pin protects is in its message.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ascending, inOrder } from "./order.ts";

const read = (p: string) => readFileSync(new URL(p, import.meta.url), "utf8");
const STORE = read("../src/lib/auth/auth-store.svelte.ts");
const FLOWS = read("../src/lib/auth/co-owner-flows.ts");
function body(src: string, signature: string): string {
  const start = src.indexOf(signature);
  assert.ok(start >= 0, `missing: ${signature}`);
  const ends = ["\nasync function ", "\nfunction ", "\nexport "].map((m) => src.indexOf(m, start + signature.length));
  const end = ends.filter((i) => i > 0).sort((x, y) => x - y)[0] ?? src.length;
  return src.slice(start, end);
}

test("the Kernel used for signing is opened with the validator the account really has", () => {
  const b = body(STORE, "async function _ensureKernel(");
  assert.match(b, /if \(_kernel\?\.rootChecked\) return;/, "a sign-in build (ECDSA assumed) is re-checked before the first signature");
  assert.match(b, /const root = at \? await readKernelRoot\(at\) : "none";/);
  assert.match(b, /root: root === "weighted" \? "weighted" : "ecdsa",/);
});

test("linking and adding put the new key on the list BEFORE its device record (and before the new device is told)", () => {
  const approve = body(STORE, "async function approveDeviceLink(");
  assert.match(approve, /grant: async \(grantee, credentialTag\) => \{\s*const \{ value: grant, sent, listedAt, added \} = await _addCoOwnerWithRecord\(\s*grantee,\s*\(plannedAt\) => _grantDevice\(ownerKey, parent, grantee, credentialTag, plannedAt\),\s*ring \?\? undefined,\s*\);\s*grantNonce = grant\.nonce;\s*addedHere = added === true;/);
  // 5b4b-2 PR 3: the answer carries the block the key is listed at (Safe; the Kernel gives none).
  assert.match(approve, /return listedAt !== undefined \? \{ listedAt \} : \{\};/);
  // #186: the key ring is ready BEFORE the grant, so it rides in the same op.
  inOrder(approve, "const ring = await _ringForChange([], { coOwnerAdded: true });", "runApproveDeviceLink(");
  // A key already on the list sends no op, so the ring planned for it never lands: held only when the op went.
  assert.match(approve, /if \(ring && sent\) await _adoptOwnRing\(parent, ring\.chain\)/);
  assert.doesNotMatch(approve, /if \(ring\) await _adoptOwnRing/);
  // An add from a sign-in with no box key (email, 5b4b-3 PR 2) holds no ring of its own: it records the anchor instead.
  const addFlow = body(STORE, "async function _addPasskeyHere(");
  assert.match(addFlow, /if \(ring && sent && boxKey\) await _adoptOwnRing\(parent, ring\.chain\)/);
  assert.match(addFlow, /if \(ring && sent && !boxKey\) _seedOnlyRingNamed\(parent, ring\.chain\.ringRef\);/);
  assert.doesNotMatch(addFlow, /if \(ring\) await _adoptOwnRing|if \(ring && !boxKey\)/);
  assert.match(body(FLOWS, "export async function addCoOwnerWithRecord<T>("), /return \{ value: result, sent: added \};/);
  assert.match(approve, /: \(grantee\) => _removePasskeyConfirmed\(grantee\),/, "the Kernel's undelivered-answer cleanup does not ask again");
  // Safe (Fable X1): the warning first - the cleanup is started, never awaited - and it is a plain removal + record,
  // only for a key THIS approval's op put on the list (sign-off change 3): one listed before may hold the secrets.
  const safeRevoke = approve.slice(approve.indexOf('ACCOUNT_STACK === "safe"\n        ? async (grantee) => {'), approve.indexOf(": (grantee) => _removePasskeyConfirmed(grantee),"));
  assert.ok(safeRevoke.length > 0, "the Safe revoke branch");
  assert.match(safeRevoke, /if \(!addedHere\) \{\n(\s+\/\/[^\n]*\n)*\s+if \(_parent\?\.toLowerCase\(\) === parent\) _linkNotice = LINK_CLEANUP_UNFINISHED_MESSAGE;\n\s+return;\n\s+\}/);
  inOrder(safeRevoke, "if (!addedHere)", "_cleanupUndeliveredLinkSafe(", "checked before any removal");
  assert.doesNotMatch(safeRevoke, /\bawait\b/, "nothing awaited: the warning shows first");
  assert.match(safeRevoke, /_linkCleanup = run;/);
  // No new approval while a cleanup runs: the next code is for the same key.
  const refuse = approve.indexOf("if (_linkCleanup) throw new ShownError(LINK_CLEANUP_RUNNING_MESSAGE);");
  assert.ok(refuse > 0 && refuse < approve.indexOf("await _freshMainPasskey();"), "refused before the passkey sheet");
  const cleanup = body(STORE, "async function _cleanupUndeliveredLinkSafe(");
  // The take-back itself is one function, shared with the one press's mismatch (5b4b-3 PR 3b rule 6.3).
  assert.match(cleanup, /\n    await _takeBackAddedSafe\(parent, grantee, grantNonce\);\n/);
  const takeBack = body(STORE, "async function _takeBackAddedSafe(");
  assert.match(takeBack, /flows\.removeCoOwners\(await _safeCoOwnerHost\(\), \[grantee\]\)/, "keys off with no ring move: no rotation");
  for (const b of [cleanup, takeBack]) assert.doesNotMatch(b, /_removePasskeyConfirmed|_rotateOnRemoval|removeCoOwnersWithRing|_freshOwnerConfirm/);
  inOrder(takeBack, "refreshUntilSeen(", "_removeRecordAfterList(", "the record goes once the server read the list without it");
  assert.match(takeBack, /if \(off && !\(await flows\.refreshUntilSeen\(/, "unseen by the server = unfinished: the record stays");
  assert.match(takeBack, /_removeRecordAfterList\(parent, grantee, \{ grantNonce \}\)/, "bound to the grant this approval wrote");
  // Said to the signed-in person (sign-off change 1): the login sheet's slot is read only at the next sign-in.
  assert.match(cleanup, /if \(_parent\?\.toLowerCase\(\) === parent\) _linkNotice = LINK_CLEANUP_UNFINISHED_MESSAGE;/, "a cleanup that did not finish is said, never thrown - to the sign-in it ran for");
  assert.doesNotMatch(cleanup, /_postAuthNotice/);
  const add = body(STORE, "async function _addPasskeyHere(");
  // Adding asks fresh: this sign-in's own confirm - a passkey's sheet, or an email sign-in's code (5b4b-3 PR 2).
  assert.match(add, /await _freshOwnerConfirm\(\);/, "adding asks fresh");
  assert.match(body(STORE, "async function _freshOwnerConfirm("), /return _holdsBoxSeed\(\) \? _freshMainPasskey\(\) : _freshEmailConfirm\(\);/);
  assert.match(add, /const grantAdded = \(plannedAt\?: number\) => _grantDevice\(ownerKey, parent, added\.address, credentialTagOf\(credentialId\), plannedAt\);/);
  assert.match(add, /await _addCoOwnerWithRecord\(\s*added\.address,\s*safe\n[\s\S]*?\n      : grantAdded,\n    ring \?\? undefined,\n  \);/);
  // The ring (prev = the fresh anchor it replaces, G12) is built before the op that carries it. The search string
  // used to name a call that no longer exists, so this held whatever the order (5b4b-2 PR 3b).
  // A sign-in with no box key (email) builds a generation-0 ring with no entry of its own (5b4b-3 PR 2).
  const ringAt = add.indexOf("const ring = boxKey ? await _ringForChange([member]) : await (await _keys()).ringForSeedOnlyAdd(_keysHost(), seed, member);");
  assert.ok(ringAt > 0 && ringAt < add.indexOf("await _addCoOwnerWithRecord("));
  // On the list first; a failed record takes it off again - never full control without a record.
  const both = body(FLOWS, "export async function addCoOwnerWithRecord<T>(");
  inOrder(both, "const added = await addCoOwner(h, key, ring);", "const result = await record();");
  // Only what this call added is taken back, and a failed undo is never silent.
  assert.match(both, /if \(added\) \{\s*try \{\s*await removeCoOwner\(h, key\);/);
  assert.match(both, /throw new Error\(\s*"The new passkey was added to your account but couldn't be saved/);
  assert.match(body(FLOWS, "export async function addCoOwner("), /if \(list\.includes\(key\.toLowerCase\(\)\)\) return false;/);
  // The flows load on the tap; the store only lends its state.
  const storeAdd = body(STORE, "async function _addCoOwnerWithRecord(");
  assert.match(storeAdd, /if \(ACCOUNT_STACK !== "safe"\) return \(await import\("\.\/co-owner-flows\.js"\)\)\.addCoOwnerWithRecord\(_coOwnerHost\(\), key, record, ring\);/);
  // Safe: its own flow (record first, then the op), and a dead op's record revoked bound to itself.
  assert.match(storeAdd, /\(await import\("\.\/safe-co-owner-flows\.js"\)\)\.addCoOwnerWithRecord\(\s*await _safeCoOwnerHost\(\),/);
  assert.match(storeAdd, /_revokeRecordOnce\(parent, key, \{ grantNonce: written\.nonce \}\)/);
  assert.doesNotMatch(STORE, /^import [^\n]*co-owner-flows/m);
});

test("a list change is signed by this device and the Kernel is rebuilt after it", () => {
  for (const sig of ["export async function addCoOwner(", "export async function removeCoOwners("]) {
    const b = body(FLOWS, sig);
    assert.match(b, /await h\.ensureKernel\(\);/);
    assert.match(b, /await setCoOwners\(h\.kernel\(\)!,/);
    assert.match(b, /h\.dropKernel\(\);/, "its root may have changed");
  }
  assert.match(body(FLOWS, "export async function removeCoOwners("), /listWithout\(acc, k\)/, "never the last passkey");
});

test("the chain decides a passkey's role: on the list = an owner here", () => {
  const login = body(STORE, "async function _loginAddedPasskey(");
  assert.match(login, /const onList = \(await readKernelSignerFor\(parent, seedAddr\)\) === seedAddr\.toLowerCase\(\);/);
  assert.match(login, /if \(verdict === "owner" \|\| onList\) \{/);
  inOrder(login, "const onList", "await clearSession();", "read before any commit");
  assert.match(body(STORE, "async function _restoreCachedAuth("), /if \(_deviceRole && _parent\) void _upgradeIfCoOwner\(seedAddr, _parent\);/);
});

test("every owner check that decides a sign-in reads the co-owner list too", () => {
  assert.match(body(STORE, "async function _verifyPortabilityEnvelope("), /readKernelSignerFor\(opened\.preservedKernelAddress, seedAddress\)/);
  assert.match(body(STORE, "function _verifyRecoveredBindingInBackground("), /readKernelSignerFor\(kernel, eoa\)/);
  assert.match(body(STORE, "function _scheduleEnvelopeReprobe("), /readKernelOwner: \(kernel\) => readKernelSignerFor\(kernel, eoa\),/);
  assert.match(STORE, /const ownerRead = await readKernelSignerFor\(override, account\.address\);/);
  assert.doesNotMatch(body(STORE, "async function loginPasskeyResult("), /readKernelEcdsaOwnerStrict/);
});

test("sign-off fixes: list reads floored, record removal retried, removed passkeys noticed, 1271 re-checked", () => {
  const kernel = read("../src/lib/auth/kernel-account.ts");
  const rc = kernel.slice(kernel.indexOf("export async function readCoOwners("), kernel.indexOf("export async function setCoOwners("));
  assert.match(rc, /decidePinnedBlock\(\{ head: await d\.publicClient\.getBlockNumber\(\), minBlock: rememberedLandingBlock\(kernelAddress\) \}\)/, "MUST-1");
  assert.match(rc, /if \("lagging" in pin\) return "error";/);
  const sc = kernel.slice(kernel.indexOf("export async function setCoOwners("));
  inOrder(sc, "rememberLandingBlock(builtKernel.address, blockNumber)", "const after = await readCoOwners(", "floor raised before the read-back");
  const rm = body(STORE, "async function _removeRecordAfterList(");
  assert.match(rm, /for \(const waitMs of \[0, 1500, 4000\]\)/, "SHOULD-1: retried");
  assert.match(rm, /_writePendingRemovals\(parent, \[\.\.\._readPendingRemovals\(parent\), bind \? \{ \.\.\.signed, bind \} : signed\]\);\s*throw new Error\(RECORD_NOT_YET_REMOVED_MESSAGE\);/);
  // Safe only (Fable 5b4b-2 consult Q4 + Q5): the revoke names its record, and "no record" or "another record" is done.
  assert.match(rm, /const res = await revokeDeviceGrant\(signed\.revoke, signed\.revokeSig, bind\)/);
  assert.match(rm, /if \(res\.ok \|\| _recordRemovalDone\(res\)\) return;/);
  assert.match(
    body(STORE, "function _recordRemovalDone("),
    /return ACCOUNT_STACK === "safe" && !res\.ok && \(res\.code === "not-found" \|\| res\.code === "record-changed"\);/,
  );
  // ...and the request carries it, in the session-signed body (never in the signed statement).
  assert.match(
    read("../src/lib/api/device-grants.ts"),
    /post: GrantPost = signedIn,\n\): Promise<ApiResponse<unknown>> \{\n  return post\("\/api\/auth\/device-grants\/revoke", bind \? \{ revoke, revokeSig, grantNonce: bind\.grantNonce \} : \{ revoke, revokeSig \}\)/,
  );
  const retry = body(STORE, "async function _retryPendingRemovals(");
  assert.match(retry, /revokeDeviceGrant\(p\.revoke, p\.revokeSig, p\.bind\)/);
  // Kept unless finished; what was appended meanwhile stays (PR 3a sign-off Q3, pinned in stack-entry-points).
  assert.match(retry, /if \(res\.ok \|\| _recordRemovalDone\(res\)\) finished\.add\(p\.revokeSig\);/);
  assert.match(body(STORE, "async function _restoreCachedAuth("), /void _retryPendingRemovals\(\)/);
  const conf = body(STORE, "async function _removePasskeyConfirmed(");
  // The row's words ride along ("Turn off email sign-in", 5b4b-3 PR 3 Q4); the removal is the same.
  assert.match(conf, /await _rotateOnRemoval\(\[target\], opts\);/);
  const rot = read("../src/lib/keyring/rotate.ts");
  // 5b4b: the after steps get the flip's block too (rule 14).
  // 5b4b-3 PR 3: the lock-out runs over the removed passkeys, or for "Finish removing" the owed ones (rule 1.6).
  const ctx = rot.indexOf("const ctx: AfterContext = {\n      going: lockedOut,\n      ring: p.nextRing!,\n      flipBlock: p.flipBlock ?? 0,");
  const after = rot.indexOf("const out = await s.after[step](keys, ctx);");
  ascending("#186: off the list in the flip, records after", rot.indexOf("await s.flip(pending.going"), ctx, after);
  assert.match(STORE, /_scheduleEnvelopeReprobe\(cachedKernel, account\.address, account\.keys\);\s*_verifyCoOwnerInBackground\(cachedKernel, account\.address\);/, "SHOULD-3");
  assert.match(body(STORE, "async function _offListConfirmed("), /setTimeout\(r, 10_000\)/, "confirmed twice, never on one lagging read");
  assert.match(body(STORE, "async function _forgetThisPasskey("), /clearCachedKernelAddress\("passkey", self\);/);
  assert.match(STORE, /if \(_kind === "passkey" && _kernel\?\.sudo\.kind === "ecdsa"\) _kernel\.rootChecked = false;\s*await _ensureKernelForKind\(opts\);/, "SHOULD-2");
  const login = body(STORE, "async function _loginAddedPasskey(");
  inOrder(login, 'if (verdict === "removed")', "const onList", "NIT-6: no chain read before a removal");
});

test("removing your own passkey: its record first (while the session verifies), then the list, then forget - always", () => {
  const b = body(STORE, "async function _removePasskeyConfirmed(");
  const self = b.slice(b.indexOf("} else if (target === self) {"), b.indexOf("} else {", b.indexOf("} else if (target === self) {")));
  inOrder(self, "await revokeDeviceGrant(signed.revoke, signed.revokeSig);", "await _removeCoOwner(self);", "record before list");
  assert.match(self, /if \(!res\.ok && res\.code !== "not-found"\) throw/, "the first passkey has no record");
  assert.match(self, /\} finally \{\s*await _forgetThisPasskey\(self\);\s*\}/, "forgotten here whatever the list change did");
  // Other devices: off the list first.
  const other = b.slice(b.lastIndexOf("} else {"));
  assert.match(other, /await _rotateOnRemoval\(\[target\], opts\);/);
});
