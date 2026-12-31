/**
 * Signing in with an ADDED passkey (#746 step 3), pinned at the source: the store
 * is a runes module this suite cannot load, as identity-seed.test.ts notes. What
 * must hold: the server's verdict comes before anything is written; a device never
 * takes an owner's fast paths; a device cannot reach the Kernel; a removal is
 * forgotten; and a credential recovered away from keeps what it had.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { ascending, inOrder } from "./order.ts";

const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf8");
const STORE = read("../src/lib/auth/auth-store.svelte.ts");
function body(src: string, signature: string): string {
  const start = src.indexOf(signature);
  assert.ok(start >= 0, `${signature} must exist`);
  return src.slice(start, src.indexOf("\n}\n", start));
}

test("a device's sign-in is dispatched after the tombstone check and before the owner fast path", () => {
  const login = body(STORE, "async function loginPasskeyResult(");
  const tombstone = login.indexOf("readOrphanTombstone(");
  const dispatch = login.indexOf('if (bound?.role === "device") {');
  const fastPath = login.indexOf('readCachedKernelAddress("passkey", account.address)');
  assert.ok(tombstone > 0 && dispatch > tombstone && fastPath > dispatch);
  assert.match(login, /account\.handleKind === "added" \? null : readCachedKernelAddress/);
});

test("the server's verdict comes before anything is written, and only a verdict stores the session", () => {
  const b = body(STORE, "async function _loginAddedPasskey(");
  assert.match(b, /requestSessionDelegation\([\s\S]*?\{ persist: false \},?\s*\)/);
  const verdict = b.indexOf("await deviceVerdict(");
  const firstWrite = Math.min(
    ...["_clearStaleAuthForSwitch(", "putKV(", "storeLockedSeed(", "_putDeviceBinding(", "storeSession("]
      .map((w) => b.indexOf(w))
      .filter((i) => i >= 0),
  );
  assert.ok(verdict > 0 && firstWrite > verdict, "every write after the verdict");
  assert.match(b, /if \(verdict !== "unreachable"\) \{\s*await storeSession\(/);
});

test("a device never takes the owner's caches or background owner checks", () => {
  const b = body(STORE, "async function _loginAddedPasskey(");
  for (const forbidden of ["writeCachedKernelAddress", "writeVerifiedBinding", "_scheduleKernelPrebuild", "_verifyRecoveredBindingInBackground", "_scheduleEnvelopeReprobe"]) {
    assert.doesNotMatch(b, new RegExp(forbidden), `${forbidden} must not run for a device`);
  }
});

test("a removal is forgotten; a credential recovered away from keeps its seed and binding", () => {
  const b = body(STORE, "async function _loginAddedPasskey(");
  assert.match(b, /if \(verdict === "removed"\) \{\s*await _forgetAddedPasskey\(seedAddr\);[\s\S]*?throw new DeviceRemovedError\(\);/);
  const invalid = b.slice(b.indexOf('if (verdict === "invalid"'), b.indexOf("await _clearStaleAuthForSwitch("));
  assert.match(invalid, /throw refuseOrphanedCredential\(/);
  const forget = body(STORE, "async function _forgetAddedPasskey(");
  assert.match(forget, /_clearDeviceBinding\(seedAddress\)/);
  assert.match(forget, /_clearSeedEverywhere\(seedAddress\)/);
});

test("a device cannot reach the Kernel: the gate is the first thing _ensureKernel does", () => {
  const b = body(STORE, "async function _ensureKernel(");
  const gate = b.indexOf('?.role === "device") {');
  assert.ok(gate > 0 && gate < b.indexOf("await _ensurePasskeyKey()"), "gate before any ceremony");
  assert.match(b, /throw new MainPasskeyRequiredError\(\)/);
});

test("the envelope check reads the signer strictly and keeps the seed when someone else owns it", () => {
  const b = body(STORE, "async function _verifyPortabilityEnvelope(");
  // Co-owners (#746): this key on the account's list reads as itself, off it as foreign.
  assert.match(b, /readKernelSignerFor\(opened\.preservedKernelAddress, seedAddress\)/);
  assert.match(b, /if \(owner === "error"\) \{[\s\S]*?return "unavailable";/);
  assert.match(b, /foreign: \{\s*preserved: opened\.preservedKernelAddress,\s*identitySeed: opened\.identitySeed,/);
});

test("an added passkey without its envelope never falls through to an account of its own", () => {
  const login = body(STORE, "async function loginPasskeyResult(");
  const guard = login.indexOf('if (account.handleKind === "added" && !override) {');
  assert.ok(guard > 0 && guard < login.indexOf("await buildKernelFromPrivateKey("), "refused before the Kernel is built");
});

test("a removal reported on any request signs the passkey device out, once - a co-owner too", () => {
  const client = read("../src/lib/api/client.ts");
  // 5b4b: only for the session the request was sent with - a late answer for a passkey that was removed and
  // replaced by another sign-in must not forget the new one (under Safe the handler forgets whoever is signed in).
  assert.equal(
    client.match(/AuthErrorCode\.DEVICE_REMOVED\) \{\s*(\/\/[^\n]*\n\s*)*if \(stillSessionAtSend\(sessionAtSend\)\) void auth\.onDeviceRemoved\(\);/g)?.length,
    2,
    "authFetch and authStream",
  );
  assert.doesNotMatch(client, /\n\s+void auth\.onDeviceRemoved\(\);/, "never unguarded");
  const hook = body(STORE, "async function onDeviceRemoved(");
  // Since #746 every added passkey is a co-owner holding the account through its recovery binding.
  assert.match(hook, /if \(_forgettingDevice \|\| _kind !== "passkey" \|\| !seedAddr\) return;/);
  assert.match(hook, /await _clearRecoveryBinding\(seedAddr\);[\s\S]*?await _forgetAddedPasskey\(seedAddr\);/);
});

test("the never-derive rule and the Kernel override hold for either binding", () => {
  // On the Kernel either binding marks a carried seed (under Safe: C6, stack-entry-points.test.ts).
  assert.match(body(STORE, "async function _unlockPasskeySeed("), /: !!\(await _boundKernelAddress\(seedAddr\)\);\n\s+if \(carried\) \{/);
  assert.match(body(STORE, "async function _ensureKernel("), /const override = await _boundKernelAddress\(_seedAddress\);/);
  assert.match(STORE, /recoveryKernelFor: _boundKernelAddress,/);
  const bound = body(STORE, "async function _boundKernelFor(");
  inOrder(bound, "_recoveryKernelFor(", "_getDeviceBindings()", "recovered wins");
});

test("a new credential gets a new session even for the same account", () => {
  const b = body(STORE, "async function _loginAddedPasskey(");
  const clear = b.indexOf("await clearSession();");
  ascending("a new session after the verdict, before the switch clears", b.indexOf("await deviceVerdict("), clear, b.indexOf("await _clearStaleAuthForSwitch(parent);"));
  assert.match(body(STORE, "async function _restoreCachedAuth("), /restoreSession\(_parent, _kind === "passkey" \? \(_seedAddress \?\? undefined\) : undefined\)/);
});

test("an uncertain refusal leaves the device as it found it; an orphan without a verdict is still refused", () => {
  const b = body(STORE, "async function _loginAddedPasskey(");
  const refusals = b.slice(b.indexOf('if (verdict === "invalid"'), b.indexOf("await clearSession();"));
  assert.doesNotMatch(refusals, /_forgetAddedPasskey/, "only `removed` forgets");
  assert.match(refusals, /if \(\(verdict === "invalid" \|\| verdict === "unreachable"\) && !added && start\.onChainOwner\) \{[\s\S]*?throw refuseOrphanedCredential/);
});

test("a restored passkey session knows whether it is a device", () => {
  assert.match(body(STORE, "async function _restoreCachedAuth("), /_deviceRole = \(await _boundKernelFor\(seedAddr\)\)\?\.role === "device";/);
});

test("a session held in memory (the verdict's, a recovery's) sends exactly the headers every other request sends", () => {
  const names = (src: string) => [...src.matchAll(/"(X-Session-[A-Za-z]+)"/g)].map((m) => m[1]).sort();
  const verdict = names(read("../src/lib/auth/session-headers.ts"));
  const client = names(read("../src/lib/api/client.ts"));
  assert.ok(verdict.length === 5, "five session headers");
  assert.deepEqual(verdict, [...new Set(client)].sort());
});
