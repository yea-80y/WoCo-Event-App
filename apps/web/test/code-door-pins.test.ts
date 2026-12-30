/**
 * What a recovery code must never become, pinned on the source (two doors PR 3; plan check T2.8): a login, or something
 * this device keeps. And the store's entry: Safe only, a passkey sign-in only, the confirm before the code window.
 *
 * MUTATIONS these catch: a storage write of the code or its keys; an `AuthKind` for it; `code-make` opened from a second
 * place; the entry offered under the Kernel; the flow's fresh confirm swapped for a kept unlock.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const SRC = fileURLToPath(new URL("../src/", import.meta.url));
const read = (p: string) => readFileSync(join(SRC, p), "utf8");
const code = (s: string) => s.replace(/\/\*[^]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
const STORE = read("lib/auth/auth-store.svelte.ts");
const LIVE = code(read("lib/auth/code-door-live.ts"));

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? walk(p) : /\.(ts|svelte)$/.test(name) ? [p] : [];
  });
}
function body(decl: string): string {
  const at = STORE.indexOf(decl);
  assert.ok(at >= 0, `missing: ${decl}`);
  return STORE.slice(at, STORE.indexOf("\n}\n", at));
}

test("T2.8 nothing on the code's path writes to this device", () => {
  const files = ["lib/auth/code-door.ts", "lib/auth/code-door-live.ts", "lib/auth/door-kinds.ts", "lib/components/passkeys/RecoveryCodePanel.svelte",
    // Getting back in (PR 4).
    "lib/auth/code-recover.ts", "lib/auth/code-recover-live.ts", "lib/auth/code-recovery.ts", "lib/auth/code-session.ts", "lib/components/passkeys/RecoverWithCode.svelte",
  ];
  for (const f of files) {
    assert.doesNotMatch(code(read(f)), /localStorage|sessionStorage|indexedDB|putKV|delKV|caches\.|document\.cookie/, f);
  }
  // One read of this device's storage: which passkey is signed in, for its own record.
  assert.equal(LIVE.split("getKV").length - 1, 2, "the import and the one read");
  assert.match(LIVE, /getKV<\{ credentialId\?: string \}>\(StorageKeys\.PASSKEY_CREDENTIAL\)/);
});

test("T2.8 the code's keys leave the window for one caller, which hands them to the flow that zeroes them", () => {
  const users = walk(SRC)
    .filter((f) => !f.includes("auth-window"))
    .filter((f) => /(?:inWindow|passkeyWindow|_runWindow)\("code-make"|\bmakeRecoveryCode\b/.test(code(readFileSync(f, "utf8"))))
    .map((f) => f.slice(SRC.length))
    .sort();
  assert.deepEqual(users, ["lib/auth/code-door-live.ts", "lib/auth/passkey-account.ts"]);
  assert.match(code(read("lib/auth/code-door.ts")), /finally \{\s*for \(const k of Object\.values\(door\.keys\) as Uint8Array\[\]\) k\.fill\(0\);\s*\}/);
  // Nothing logs the door or its keys.
  assert.doesNotMatch(LIVE, /console\./);
  assert.doesNotMatch(code(read("lib/auth/code-door.ts")), /console\.\w+\([^)]*\bdoor\b/);
});

test("PR 4: an entered code's keys leave the window for one caller, which holds them until the recovery ends", () => {
  const using = (re: RegExp) =>
    walk(SRC)
      .filter((f) => !f.includes("auth-window") && re.test(code(readFileSync(f, "utf8"))))
      .map((f) => f.slice(SRC.length))
      .sort();
  assert.deepEqual(using(/(?:inWindow|passkeyWindow|_runWindow)\("code-recover"|\benterRecoveryCode\b/), ["lib/auth/auth-store.svelte.ts", "lib/auth/passkey-account.ts"]);
  assert.deepEqual(using(/\bstartRecovery\b/), ["lib/auth/auth-store.svelte.ts", "lib/auth/code-recovery.ts"]);
  const b = body("async function startCodeRecovery(");
  assert.match(b, /\{\s*if \(ACCOUNT_STACK !== "safe"\) throw new ShownError\(NOT_YET_MESSAGE\);/);
  assert.match(b, /enterCode: \(\) => enterRecoveryCode\(\),/);
  // Another account signed in here is never replaced; the passkey that stopped working never blocks a new one.
  assert.match(b, /if \(isConnected && _parent\?\.toLowerCase\(\) !== account\.toLowerCase\(\)\) throw new ShownError\(m\.RECOVER_SIGNED_IN_ELSEWHERE_MESSAGE\);/);
  assert.match(b, /createAddedPasskey\(\{\s*exclude: \[\],/);
  // The answer it hands on throws once this device's sign-in is another, a sign-out included.
  assert.match(b, /const \[kind, parent, key, outs\] = \[_kind, _parent, _getSeedAddress\(\), _signOuts\];\s*return \(\) => \{\s*if \(_kind !== kind \|\| _parent !== parent \|\| _getSeedAddress\(\) !== key \|\| _signOuts !== outs\) throw/);
  // Counted as it begins: the account leaves memory only at a sign-out's end.
  assert.match(STORE, /async function logout\(opts: \{ force\?: boolean \} = \{\}\): Promise<void> \{\s*_signOuts\+\+;/);
  // A stale session cleared after start-up never passes through `logout`.
  assert.match(STORE, /async function clearAllAuth\(\): Promise<void> \{\s*\/\/[^\n]*\n\s*_signOuts\+\+;/);
  // By the clock: a timer sleeps with the laptop.
  assert.match(b, /setInterval\(\(\) => \{\s*if \(Date\.now\(\) < at\) return;/);
  // The two spare places are a recovery's alone, whatever else learns to add a way in.
  // Twice: the ring that carries the passkey, and the change that adds it.
  assert.deepEqual(using(/recovery: true/), ["lib/auth/code-recover-live.ts", "lib/auth/code-recover.ts"]);
  for (const f of ["lib/auth/code-recover.ts", "lib/auth/code-recover-live.ts", "lib/auth/code-recovery.ts", "lib/auth/code-session.ts"]) {
    assert.doesNotMatch(code(read(f)), /console\.\w+\([^)]*\b(?:door|keys)\b[^."']/, f);
  }
});

test("PR 4: the recovered passkey signs in by the linked device's rule - checked before anything is kept, another account never replaced", () => {
  const b = body("async function _signInRecovered(");
  const order = [
    'if (_busy) throw new Error("A sign-in is already in progress.");',
    "const commit = await _safeCarriedCheck(login, got, got.listedAt);",
    "still();",
    "const before = isConnected ? {",
    "if (before) await resetSession();",
    "still();\n    await _commit",
    'await _commitSafePasskey(login, commit, "signin", still);',
    "if (before) await _restoreAuthAfterRotation();",
    // What opened the account here without the old sign-in: a later sign-out clears only the new key's.
    'if (before.kind === "web3auth") {',
    "await _forgetEmailSignIn(before.key)",
    "await clearDeviceUnlock(before.key)",
    "await clearChainWindow(before.key)",
    "return _settleLinkedPasskeySafe(",
  ].map((s) => {
    const i = b.indexOf(s);
    assert.ok(i >= 0, `missing: ${s}`);
    return i;
  });
  assert.deepEqual(order, [...order].sort((x, y) => x - y));
});

test("a sign-out begun while a replacing sign-in is being saved stands: asked after the writes, before memory, and the writes go", () => {
  const b = body("async function _commitSafePasskey(");
  assert.match(
    b,
    /await putKV\(StorageKeys\.SEED_ADDRESS, account\.address\);\s*try \{\s*still\(\);\s*\} catch \(e\) \{[^}]*await Promise\.all\(\[delKV\(StorageKeys\.AUTH_KIND\), delKV\(StorageKeys\.PARENT_ADDRESS\), delKV\(StorageKeys\.SEED_ADDRESS\)\]\);\s*throw e;\s*\}\s*_kind = "passkey";/,
  );
  // Nothing is awaited between that question and the whole of memory's switch.
  const flip = b.slice(b.indexOf('_kind = "passkey";'), b.indexOf("_deviceRole = false;"));
  assert.ok(flip.includes("_seedAddress = account.address;") && !flip.includes("await "));
});

test("T2.8 a recovery code is no way to sign in: no login kind names it", () => {
  const types = readFileSync(fileURLToPath(new URL("../../../packages/shared/src/auth/types.ts", import.meta.url)), "utf8");
  const kinds = types.slice(types.indexOf("export type AuthKind"), types.indexOf(";", types.indexOf("export type AuthKind")));
  assert.ok(kinds.includes('"passkey"'));
  assert.doesNotMatch(kinds, /code|recover/i);
});

test("the store's entry: Safe, a passkey sign-in, no link cleanup running - all before anything is read or asked", () => {
  const b = body("async function addRecoveryCode(");
  const at = (s: string) => {
    const i = b.indexOf(s);
    assert.ok(i >= 0, `missing: ${s}`);
    return i;
  };
  const order = [
    'if (ACCOUNT_STACK !== "safe") throw new ShownError(NOT_YET_MESSAGE);',
    "if (!_holdsBoxSeed() || _deviceRole) throw new MainPasskeyRequiredError();",
    "if (_linkCleanup) throw new ShownError(LINK_CLEANUP_RUNNING_MESSAGE);",
    "await ensureAccountSetup({ identity: true })",
    "addCodeDoor(io, opts)",
  ].map(at);
  assert.deepEqual(order, [...order].sort((x, y) => x - y));
  // The confirm is the fresh one every owner change asks for, never a kept unlock.
  assert.match(b, /confirm: _freshMainPasskey,/);
  assert.match(b, /remove: \(key\) => _rotateOnRemoval\(\[key\]\),/);
  assert.match(b, /return res\.ok \? \(res\.data\?\.canAddDevices \?\? null\) : null;/);
  assert.match(b, /removalMoving: \(\) => _removalProgress !== null \|\| !!_pendingRemoval\?\.confirming,/);
});

test("the live wiring: the strict record check, the room asked before the code, and the last slot for a Replace alone", () => {
  assert.match(LIVE, /return requirePasskeyRecord\(\{ credentialId: pinned\.credentialId, parent: h\.account, kind \}\);/);
  assert.match(LIVE, /if \(!pinned\?\.credentialId\) return "unavailable";/);
  assert.match(LIVE, /opts\.replacing \? \{ lastSlot: true \} : \{\},/);
  assert.equal(walk(SRC).filter((f) => /lastSlot: true/.test(code(readFileSync(f, "utf8")))).length, 1, "nothing else takes it");
  // Only a key whose own record says "code" is ever taken off by a Replace.
  assert.match(LIVE, /const kind = await readDoorKind\(h\.account, replacing, \{ fresh: true \}\);\s*if \(kind === "unread"\) throw new ShownError\(CODE_ACCOUNT_UNREAD_MESSAGE\);\s*if \(kind !== "code"\) throw new ShownError\(NOT_A_CODE_MESSAGE\);/);
  // The enrolment the confirm's unlock may have started is waited for: both move the ring from the same place.
  assert.match(LIVE, /await kh\.requireCurrentKeys\(\{ prompt: true \}\);\s*await \(await import\("\.\.\/keyring\/account-keys\.js"\)\)\.enrolSelfInKeyRing\(kh\);/);
  // The code's envelope is a first write, of the seed read after the keys were confirmed.
  assert.match(LIVE, /writeSafePortability\(\{ portability: door\.keys, account: h\.account, identitySeed: seed, firstWrite: true \}\)/);
});
