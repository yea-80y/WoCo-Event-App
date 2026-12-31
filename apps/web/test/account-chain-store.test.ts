/**
 * The auth store's handling of the account's later secrets (#186). The store's state
 * is module-private, so these pin the invariants on its source, as seed-lock.test.ts does.
 * The rule they guard: nothing signs, seals or is cached as the account's signer until
 * the chain has CONFIRMED which generation is current - and any failure is a refusal.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { ascending, inOrder } from "./order.ts";

const STORE = readFileSync(fileURLToPath(new URL("../src/lib/auth/auth-store.svelte.ts", import.meta.url)), "utf8");
// The flows load lazily from account-keys.ts, working on the store's state through its host.
const KEYS = readFileSync(fileURLToPath(new URL("../src/lib/keyring/account-keys.ts", import.meta.url)), "utf8");
function bodyIn(src: string, signature: string): string {
  const start = src.indexOf(signature);
  assert.ok(start >= 0, `${signature} must exist - a rename would make this pass vacuously`);
  return src.slice(start, src.indexOf("\n}\n", start));
}
const body = (signature: string) => bodyIn(STORE, signature);
const kbody = (signature: string) => bodyIn(KEYS, signature);

test("the store lends its real state and gates to the lazy flows", () => {
  const host = body("function _keysHost(");
  for (const wire of [
    /setVerdict: \(v\) => \{\s*_keysVerdict = v;/,
    /commitSigner: \(\) => _commitSigner\(\),/,
    /requireCurrentKeys: \(o\) => _requireCurrentKeys\(o\),/,
    /currentKeysConfirmed: \(\) => _currentKeysConfirmed\(\),/,
    /relock: \(\) => _relockPasskey\(\),/,
    /removeRecordAfterList: \(parent, key, bind\) => _removeRecordAfterList\(parent, key, bind\),/,
  ]) {
    assert.match(host, wire);
  }
});

test("an unlock derives and caches no signer itself; it resets the verdict and loads the chain", () => {
  const set = body("function _setUnlockedSeed");
  assert.doesNotMatch(set, /deriveFeedSignerKey|storeFeedSignerCache|writePublicKeys|_feedSignerCache =/);
  assert.match(set, /_keysVerdict = "pending";/);
});

test("the signer is committed only on an \"ok\" verdict, and any failure is short of ok", () => {
  const load = kbody("export async function loadAccountChain");
  assert.match(load, /h\.setVerdict\(verdict\);\s*if \(verdict === "ok"\) \{\s*h\.commitSigner\(\);/);
  assert.match(load, /catch \(e\) \{[\s\S]*h\.setVerdict\("unknown"\);/);
  // The module failing to load is a failure too.
  assert.match(body("async function _loadAccountChain"), /catch \(e\) \{[\s\S]*_keysVerdict = "unknown";/);
  assert.match(body("function _commitSigner"), /_contentKeysOf\(currentSecretOf\(u\.seed, u\.chain\)\)/);
  // The feed signer and the manifest key always come from the one secret, together.
  assert.match(
    body("function _contentKeysOf"),
    /return \{ signer: deriveFeedSignerKey\(secretHex\), manifestKey: deriveManifestSealKey\(secretHex\) \};/,
  );
});

test("an unreadable chain is unknown, never ok; a lagging \"none\" keeps the ring held", () => {
  const v = kbody("export async function verifyCurrentKeys");
  assert.match(v, /if \(ref === "error"\) return "unknown";/);
  assert.match(v, /if \(ref === held \|\| ref === null\) return "ok";/);
  assert.match(v, /if \(!keys\) return "behind";/);
});

test("signing and sealing demand the confirmed generation; silent paths sign nothing otherwise", () => {
  const inner = body("async function _getContentFeedSignerInner");
  const req = inner.indexOf("await _requireCurrentKeys(");
  assert.ok(req > 0 && req < inner.indexOf("deriveFeedSignerKey("), "require before derive");
  for (const [sig, derive] of [
    ["async function _contentKeysIfPresent", "_contentKeysOf("],
    ["async function _getContentFeedSignerAddress", "deriveFeedSignerKey("],
  ] as const) {
    const b = body(sig);
    const gate = b.indexOf("if (!(await _currentKeysConfirmed())) return null;");
    assert.ok(gate > 0 && gate < b.indexOf(derive), `${sig}: gate before derive`);
  }
  // Sealing prompts the catch-up only for a caller that may ask; the audience sync seals in the
  // background (`silent`) and gets a refusal instead, never a sheet.
  assert.match(body("async function _accountSecretsIfPresent"), /if \(opts\.toSeal\) await _requireCurrentKeys\(\{ prompt: !opts\.silent \}\);/);
  assert.match(body("async function _requireCurrentKeys"), /if \(_keysVerdict !== "ok"\) throw new ShownError/);
});

test("the background seal's last check reads the key-ring anchor fresh, never a prompt (Fable sign-off 2026-10-14)", () => {
  const b = body("async function _keyRingStillCurrent");
  assert.match(b, /const ref = await \(await _keys\(\)\)\.readAnchor\(_keysHost\(\), u\.parent, \{ fresh: true \}\);/);
  assert.match(b, /return ref !== "error" && ref === \(u\.chain\?\.ringRef \?\? null\) && _unlocked === u;/);
  assert.match(b, /if \(!u\) return false;/);
  assert.doesNotMatch(b, /catchUp|ensurePasskeyKey|ensureAccountSetup|_requireCurrentKeys/);
  assert.match(kbody("export async function readAnchor"), /if \(!opts\.fresh && memo/);
});

test("a device behind catches up only with the passkey, and enrols itself only on a confirmed verdict", () => {
  assert.match(body("async function _requireCurrentKeys"), /if \(_keysVerdict === "behind" && opts\.prompt\) await \(await _keys\(\)\)\.catchUp\(_keysHost\(\)\);/);
  assert.match(kbody("export async function catchUp"), /await h\.ensurePasskeyKey\(\);[\s\S]*if \(verdict === "ok"\) h\.commitSigner\(\);/);
  assert.match(kbody("async function enrolSelf("), /if \(!h\.holdsBoxSeed\(\) \|\| h\.deviceRole\(\) \|\| !\(await h\.currentKeysConfirmed\(\)\)\) return;/);
  // A link's sign-in starts it twice at once: one ring, one sponsored op.
  assert.match(kbody("export function enrolSelfInKeyRing"), /return \(enrolling \?\?= enrolSelf\(h\)\.finally\(\(\) => \(enrolling = null\)\)\);/);
  // Nothing before the confirm but the owed move's and the email sign-in's own refusals (5b4b-3 PR 3 Q1, Q4), which ask
  // nothing and read nothing.
  assert.match(
    kbody("export async function rotateOnRemovalFor"),
    /\): Promise<RotationResult> \{\n(\s*\/\/[^\n]*\n)*\s*if \(opts\.owed && \(!h\.safe\(\) \|\| going\.length > 0 \|\| opts\.resume\)\) throw new Error\([^\n]*\);\n(\s*\/\/[^\n]*\n)*\s*if \(opts\.emailSignIn && \(!h\.safe\(\) \|\| going\.length !== 1 \|\| opts\.resume \|\| opts\.owed\)\) throw new Error\([^\n]*\);\n\s*await h\.requireCurrentKeys\(\{ prompt: true \}\);/,
  );
  // The confirm's own unlock may start an enrolment from the same anchor: it lands first,
  // and the removal then reads the chain it left (Fable sign-off, PR #881).
  const rot = kbody("export async function rotateOnRemovalFor");
  const wait = rot.indexOf("if (enrolling) await enrolling.catch(() => {});");
  ascending("the enrolment waited for after the confirm, before the account is read", rot.indexOf("await h.requireCurrentKeys("), wait, rot.indexOf("const u = h.unlocked();"));
  // An enrolment never names its ring on another account's Kernel.
  const en = kbody("async function enrolSelf(");
  const guard = en.indexOf("if (!kernel || !parent || gen !== h.lockGen() || h.unlocked()?.parent !== parent) return;");
  assert.ok(en.indexOf("const gen = h.lockGen();") >= 0);
  ascending("the account checked again after the Kernel, before the ring is named", en.indexOf("await h.ensureKernel();"), guard, en.indexOf("setKeyRingAlone("));
});

test("a cached signer signs only for the ring it was committed under", () => {
  const b = body("async function _contentKeysIfPresent");
  assert.match(b, /if \(anchor === "error" \|\| \(anchor !== null && anchor !== cached\.ringRef\)\) return null;/);
  // ... and the manifest key it holds goes out only past that same check.
  inOrder(b, "anchor !== cached.ringRef", "return { signer: cached.signer, manifestKey: cached.manifestKey };");
});

test("a seed restored without the chain's window copy - while a locked chain exists - is relocked", () => {
  assert.match(kbody("export async function loadAccountChain"), /else if \(!keys && \(await hasLockedChain\(seedAddr\)\)\) \{[\s\S]*h\.relock\(\);/);
});

test("a relock drops the chain and the verdict with the seed", () => {
  assert.match(body("function _relockPasskey"), /_unlocked = null;\s*_chainLoad = null;\s*_keysVerdict = "pending";/);
});

test("an adopted ring is stored locked BEFORE it is used, and the box key is zeroed", () => {
  const sync = kbody("async function syncKeyRing");
  const store = sync.indexOf("await storeLockedChain(");
  assert.ok(store > 0 && store < sync.indexOf("applyChain(h, res.chain"), "store, then apply");
  assert.match(sync, /finally \{\s*box\.secretKey\.fill\(0\);/);
  assert.match(sync, /if \(!stillOurs\) return "unknown";/);
});

test("sign-out and an account switch close the chain's window copy too", () => {
  // Sign-out, an account switch, a passkey leaving this device with its seed, and one replaced here by a recovery's.
  assert.equal((STORE.match(/clearChainWindow\(/g) ?? []).length, 4);
});

test("adding or linking: the ring includes this device, is built from the CONFIRMED generation, and never re-seals to a key off the list", () => {
  const r = kbody("export async function ringForChange");
  const gate = r.indexOf("await h.requireCurrentKeys({ prompt: true });");
  assert.ok(gate > 0 && gate < r.indexOf("members.ringWithMembers("));
  assert.match(r, /if \(ref !== held\) throw new Error\(keysVerdictMessage\("behind"\)\);/);
  assert.match(r, /onChain: \[\.\.\.listed, \.\.\.add\.map\(\(m\) => m\.statement\.coOwner\)\]/);
  assert.match(r, /const selfMember = inRing\.has\(self\) \? \[\] : \[await members\.memberOf\(/);
  // A first link: the linked device's member is not here, but this device still goes in -
  // else the newcomer's own enrolment makes a ring without it.
  assert.match(r, /if \(add\.length === 0 && !coOwned && !opts\.coOwnerAdded\) return null;/);
  // 5b4b-1: "co-owned" by stack - on the Kernel exactly the weighted root, as before; under Safe a ring already,
  // or more than one owner. The list is read through the host's Safe handle, never a Kernel reader.
  const listed = kbody("async function listedOnChain(");
  assert.match(listed, /return \{ listed, coOwned: root === "weighted" \};/);
  assert.match(listed, /return \{ listed, coOwned: hasRing \|\| listed\.length > 1 \};/);
  const safeAt = listed.indexOf("if (safe) {");
  assert.ok(safeAt > 0 && safeAt < listed.indexOf('await import("../auth/kernel-account.js")'), "Safe first");
  assert.match(r, /const onChain = await listedOnChain\(h, u\.parent, self, current !== null\);\n\s+if \(onChain === "error"\) throw new Error\(keysVerdictMessage\("unknown"\)\);/);
});

test("a linked device stores the handed-over secrets BEFORE it signs in, then adds itself", () => {
  const link = body("async function linkThisDevice");
  const store = link.indexOf("await storeLockedChain(");
  assert.ok(store > 0 && store < link.indexOf("await _loginAddedPasskey("), "chain before the sign-in's unlock");
  inOrder(link, "await _loginAddedPasskey(", "void _enrolSelfInKeyRing();");
});


test("an unfinished removal: past the flip it finishes by itself, before it the person decides", () => {
  const load = kbody("export async function loadAccountChain");
  // ...on both stacks since 5b4b-1; under Safe nothing is moved after it, the account key is only read (Fable Q3 test 15).
  assert.match(
    load,
    /if \(verdict === "ok"\) \{[\s\S]*if \(keys\) \{[\s\S]*void removalLeftHere\(h, seedAddr\)\.then\(\(\) => \(h\.safe\(\) \? accountKeyAtUnlock\(h\) : organiserKeysLeftBehind\(h, seedAddr\)\)\);/,
    "only on a confirmed unlock",
  );
  assert.doesNotMatch(load, /ownerChanges/);
  const left = kbody("async function removalLeftHere");
  // Nobody tapped for the unlock's own finish: quiet (5b5). "Finish removing" is a tap and passes no `quiet`.
  // An owed move left before its flip keeps its own words (rule 1.8): the passkey is already off.
  // The box from what was stored: owed, and the email sign-in's words (5b4b-3 PR 3 Q1, Q4) - `pendingRemovalOf`.
  assert.match(left, /if \(flipped\) await rotateOnRemovalFor\(h, \[\], \{ resume: true, quiet: true \}\);\s*else h\.setPendingRemoval\(pendingRemovalOf\(p\)\);/);
  // "Finish removing": confirmed fresh, this device's own removal resumed first, else (Safe) the owed move.
  assert.match(STORE, /finishRemoval: \(\) => _finishRemoval\(\),/);
  assert.match(
    STORE,
    /async function _finishRemoval\(\)[^{]*\{\n\s+await _freshMainPasskey\(\);\n\s+try \{\n(\s*\/\/[^\n]*\n)*\s+const resumed = await _rotateOnRemoval\(\[\], \{ resume: true \}\);\n\s+if \(resumed\.ran \|\| ACCOUNT_STACK !== "safe"\) return resumed;\n\s+return await _rotateOnRemoval\(\[\], \{ owed: true \}\);/,
  );
  assert.match(kbody("export async function rotateOnRemovalFor"), /const flip = safe \? await safeRotation\(h, safe, u, !!opts\.quiet\) : await kernelRotation\(h\);/);
  assert.match(left, /if \(!p \|\| p\.parent !== u\.parent\) return;/);
});

test("a passkey leaving this device takes the account's later secrets with its seed", () => {
  const clear = body("async function _clearSeedEverywhere");
  for (const step of ["await clearLockedSeed(eoa);", "await clearLockedChain(eoa);", "await clearChainWindow(eoa);", ".clearPendingRotation(eoa);"]) {
    assert.ok(clear.includes(step), step);
  }
  assert.match(body("async function _forgetAddedPasskey"), /await _clearSeedEverywhere\(seedAddress\);/);
  // In memory too: nothing decided about those keys survives them.
  assert.match(clear, /_keysVerdict = "pending";\s*_chainLoad = null;\s*_anchorMemo = null;\s*_feedSignerAddressMemo = null;/);
});

test("5b4b-2 PR 3b (Fable 3b consult Q4): a press that only finished an earlier removal goes on to remove the re-listed passkey - once", async () => {
  const { secondRun } = await import("../src/lib/keyring/account-keys.js");
  const R = "0x" + "33".repeat(20);
  assert.deepEqual(secondRun({ again: [R] }, {}), [R]);
  assert.equal(secondRun({ again: [] }, {}), null);
  assert.equal(secondRun({ again: [R] }, { resume: true }), null, "never on the automatic resume at open");
  assert.equal(secondRun({ again: [R] }, { second: true }), null, "never a third run");
  const rot = kbody("export async function rotateOnRemovalFor");
  // The first result is on screen before the second starts, and stays if that one is refused; the ring taken fresh
  // first, without which a device that linked again and put itself in a ring on ours would read as "changed".
  // A removal with a background finish decides only at its end (the end's read), from the background.
  const done = rot.indexOf("h.setRemovalDone(removalDoneOf(res, { owed: opts.owed }));");
  const handOff = rot.indexOf("void finishInBackground(h, res.finishing, { opts, alive, release });");
  const inline = rot.indexOf("return await secondRunAfter(h, res, opts);");
  assert.ok(done > 0 && handOff > done && inline > handOff, "setRemovalDone, then the finish or the second run");
  const tryEnd = rot.indexOf("    } finally {\n      if (alive()) h.setRemovalProgress(null);\n    }");
  assert.ok(tryEnd > 0 && handOff > tryEnd && inline > tryEnd, "outside the first run's try: its error handling never sees the second's");
  const after = kbody("async function secondRunAfter");
  const ask = after.indexOf("const again = secondRun(res, opts);");
  const run = after.indexOf('if (again && (await catchUp(h)) === "ok") return rotateOnRemovalFor(h, again, { second: true });');
  assert.ok(ask > 0 && run > ask, "secondRun, then catchUp before the second call");
  const bg = kbody("async function finishInBackground");
  const bgDone = bg.indexOf("if (done) h.setRemovalDone(done);");
  const bgAsk = bg.indexOf("const again = secondRun(fin, run.opts);");
  const bgRun = bg.indexOf('if ((await catchUp(h)) === "ok") await rotateOnRemovalFor(h, again, { second: true });');
  assert.ok(bgDone > 0 && bgAsk > bgDone && bgRun > bgAsk, "in the background: the done screen updated, then secondRun, then catchUp");
  // Nothing decided for an account no longer here, and the lock let go before a second run takes it again.
  assert.ok(bg.indexOf("if (fin.stopped || !run.alive()) return;") < bgDone);
  assert.ok(bg.indexOf("run.release();") > 0 && bg.indexOf("run.release();") < bgRun);
});
