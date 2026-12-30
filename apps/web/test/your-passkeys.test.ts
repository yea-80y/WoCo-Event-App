/**
 * "Your passkeys" (#746 step 3, part 2): the list the browser checks itself, the
 * device-local labels, the add flow's order, and the screens that must tell an
 * added passkey it cannot act as the owner before any passkey sheet opens.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Wallet, TypedDataEncoder } from "ethers";
import { DEVICE_GRANT_DOMAIN, DEVICE_GRANT_TYPES, credentialTagOf, type DeviceGrantMessage } from "@woco/shared";
import { ascending } from "./order.ts";

const data = new Map<string, unknown>();
(globalThis as { indexedDB?: unknown }).indexedDB = (() => {
  const stores = new Set<string>();
  const fire = (req: Record<string, unknown>, result?: unknown) =>
    queueMicrotask(() => {
      req.result = result;
      (req.onsuccess as ((e: unknown) => void) | undefined)?.({ target: req });
    });
  const objectStore = () => ({
    get: (k: string) => { const req: Record<string, unknown> = {}; fire(req, data.has(k) ? data.get(k) : undefined); return req; },
    put: (v: unknown, k: string) => { const req: Record<string, unknown> = {}; data.set(k, v); fire(req); return req; },
    delete: (k: string) => { const req: Record<string, unknown> = {}; data.delete(k); fire(req); return req; },
    clear: () => { const req: Record<string, unknown> = {}; data.clear(); fire(req); return req; },
  });
  const db = {
    objectStoreNames: { contains: (n: string) => stores.has(n) },
    createObjectStore: (n: string) => { stores.add(n); return {}; },
    transaction: () => ({ objectStore }),
    onclose: null,
  };
  return {
    open: () => {
      const req: Record<string, unknown> = {};
      queueMicrotask(() => {
        req.result = db;
        (req.onupgradeneeded as ((e: unknown) => void) | undefined)?.({ target: req });
        (req.onsuccess as ((e: unknown) => void) | undefined)?.({ target: req });
      });
      return req;
    },
  };
})();

const { verifyDeviceGrantList, ownerFromOwnGrant } = await import("../src/lib/auth/device-grant-verify.ts");
const { readPasskeyMeta, writePasskeyMeta } = await import("../src/lib/auth/passkey-meta.ts");

const PARENT = Wallet.createRandom().address.toLowerCase();
const owner = Wallet.createRandom();
const types = DEVICE_GRANT_TYPES as unknown as Parameters<typeof TypedDataEncoder.hash>[1];

async function record(signer: Wallet, grantee: string, over: Partial<DeviceGrantMessage> = {}, revokedAt?: number) {
  const grant: DeviceGrantMessage = {
    parent: PARENT,
    grantee: grantee.toLowerCase(),
    credentialTag: credentialTagOf(new TextEncoder().encode(grantee)),
    issuedAt: 1790812800,
    nonce: "0x" + "ab".repeat(32),
    ...over,
  };
  return { grant, grantSig: await signer.signTypedData(DEVICE_GRANT_DOMAIN, types, grant), ...(revokedAt ? { revokedAt } : {}) };
}

test("only grants the current owner signed for THIS account are shown; removals as recorded", async () => {
  const a = Wallet.createRandom().address;
  const b = Wallet.createRandom().address;
  const records = [
    await record(owner, a),
    await record(Wallet.createRandom(), Wallet.createRandom().address), // someone else signed
    await record(owner, Wallet.createRandom().address, { parent: Wallet.createRandom().address.toLowerCase() }),
    await record(owner, b, {}, 1790900000000),
    { grant: { nope: true }, grantSig: "0x00" },
  ];
  const shown = verifyDeviceGrantList(records, { parent: PARENT, owner: owner.address });
  assert.deepEqual(shown.map((r) => r.grantee), [a.toLowerCase(), b.toLowerCase()]);
  assert.equal(shown[0]!.removedAt, null);
  assert.equal(shown[1]!.removedAt, 1790900000000);
});

test("a previous owner's grants are left out after the owner changes", async () => {
  const old = Wallet.createRandom();
  const records = [await record(old, Wallet.createRandom().address)];
  assert.deepEqual(verifyDeviceGrantList(records, { parent: PARENT, owner: owner.address }), []);
});

test("an added passkey finds the owner through its own live grant", async () => {
  const me = Wallet.createRandom().address;
  const records = [await record(owner, Wallet.createRandom().address), await record(owner, me)];
  assert.equal(ownerFromOwnGrant(records, me), owner.address.toLowerCase());
  assert.equal(ownerFromOwnGrant([await record(owner, me, {}, 1)], me), null, "a removed grant names no owner");
});

test("5b4b: a passkey still listed whose record went is a removal that did not finish - shown, flagged; one added again is not", async () => {
  const { buildPasskeyRows } = await import("../src/lib/auth/your-passkeys-data.ts");
  const me = owner.address.toLowerCase();
  const half = Wallet.createRandom().address.toLowerCase();
  const added = Wallet.createRandom().address.toLowerCase();
  const back = Wallet.createRandom().address.toLowerCase();
  const gone = Wallet.createRandom().address.toLowerCase();
  const keys = [me, half, added, back];
  const records = verifyDeviceGrantList(
    [
      await record(owner, half, {}, 1790900000000),
      await record(owner, added),
      await record(owner, back, {}, 1790900000000),
      await record(owner, back, { issuedAt: 1790900001, nonce: "0x" + "cd".repeat(32) }),
      await record(owner, gone, {}, 1790900000000),
    ],
    { parent: PARENT, signers: keys },
  );
  const out = buildPasskeyRows({ keys, coOwned: true, records, meta: {}, pinned: undefined, self: me, canAdd: true });
  const by = new Map(out.rows.map((r) => [r.key, r]));
  assert.equal(by.get(half)?.removalUnfinished, true);
  assert.equal(by.get(half)?.linkedBefore, false);
  assert.equal(by.get(added)?.removalUnfinished, false);
  assert.equal(by.get(back)?.removalUnfinished, false, "added again since: its live record counts");
  assert.equal(by.get(back)?.addedAt, 1790900001 * 1000);
  assert.equal(by.get(me)?.removalUnfinished, false, "the first passkey has no record at all");
  assert.equal(by.has(gone), false, "off the list with its record gone: a finished removal, not shown");
  assert.equal(out.rows[0]?.key, me, "the passkey in use first");
  assert.deepEqual({ coOwned: out.coOwned, canAdd: out.canAdd }, { coOwned: true, canAdd: true });
});

test("labels stay on this device, per account", async () => {
  data.clear();
  await writePasskeyMeta(PARENT, "0x" + "cd".repeat(32), { provider: "samsung-pass", addedAt: 1, credentialId: "AQID" });
  assert.equal((await readPasskeyMeta(PARENT))["0x" + "cd".repeat(32)]?.provider, "samsung-pass");
  assert.deepEqual(await readPasskeyMeta(Wallet.createRandom().address), {});
});

// ── Pinned at the source ────────────────────────────────────────────────────

const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf8");
const STORE = read("../src/lib/auth/auth-store.svelte.ts");
function body(src: string, signature: string): string {
  const start = src.indexOf(signature);
  assert.ok(start >= 0, `${signature} must exist`);
  return src.slice(start, src.indexOf("\n}\n", start));
}

test("adding: envelope first, then on the list with its record, then the passkey record; never from a linked device", () => {
  const b = body(STORE, "async function _addPasskeyHere(");
  // Never from a linked device; a sign-in with no box key (email) only under Safe (5b4b-3 PR 2).
  assert.match(b, /const boxKey = _holdsBoxSeed\(\);\s*const safe = ACCOUNT_STACK === "safe";\s*if \(_deviceRole \|\| \(!boxKey && !safe\)\) throw new MainPasskeyRequiredError\(\);/);
  const envelope = b.indexOf("await writePortabilityEnvelope(");
  // Under Safe (5b4b-2 PR 3b; Fable 3b consult Q1): the envelope inside the record step, the last thing before the op.
  const safeEnvelope = b.indexOf(".writeSafePortability({");
  const register = b.indexOf("await _addCoOwnerWithRecord(\n    added.address,");
  const recordWrite = b.indexOf("await writePasskeyRecord(");
  assert.ok(envelope > 0 && register > envelope && safeEnvelope > register && recordWrite > safeEnvelope);
  const grant = body(STORE, "async function _grantDevice(");
  assert.match(grant, /const res = await registerDeviceGrantInTime\(grant, grantSig, plannedAt\);/);
  assert.match(grant, /\n  if \(!res\.ok\) throw new Error\(_grantRefusalMessage\(res\)\);\n  return grant;$/);
  // Under Safe (5b4b-2 PR 3b) only "the server's read is behind" is asked again - the same signed grant, never on the
  // Kernel (no plannedAt there), and never past a real refusal.
  const inTime = body(read("../src/lib/api/device-grants.ts"), "export async function registerDeviceGrantInTime(");
  assert.match(inTime, /for \(const waitMs of minBlock === undefined \? \[\] : GRANT_BEHIND_WAITS_MS\) \{\n\s+if \(res\.ok \|\| res\.code !== "chain_unavailable"\) break;/);
  assert.equal(grant.split("signDeviceGrant(").length - 1, 1, "the same grant, not a new one per try");
  // The plan block reaches the server (the Safe route refuses a grant without one); the Kernel sends the old body.
  assert.match(
    read("../src/lib/api/device-grants.ts"),
    /return post\("\/api\/auth\/device-grants", minBlock !== undefined \? \{ grant, grantSig, minBlock \} : \{ grant, grantSig \}\);/,
  );
  assert.match(
    body(STORE, "function _grantRefusalMessage("),
    /if \(res\.code === "chain_unavailable"\) return "Couldn't reach your account just now - try again\.";/,
  );
});

test("the provider never leaves the device: not in the grant, the envelope or the record", () => {
  const b = body(STORE, "async function _addPasskeyHere(");
  assert.doesNotMatch(body(STORE, "async function _grantDevice("), /provider/);
  for (const call of ["await writePortabilityEnvelope(", ".writeSafePortability({"]) {
    assert.ok(b.indexOf(call) > 0, call);
    assert.doesNotMatch(b.slice(b.indexOf(call), b.indexOf(");", b.indexOf(call))), /provider/, call);
  }
  const rec = b.slice(b.indexOf("await writePasskeyRecord("), b.indexOf(");", b.indexOf("await writePasskeyRecord(")));
  assert.doesNotMatch(rec, /provider/);
  assert.doesNotMatch(read("../src/lib/api/device-grants.ts"), /provider/i);
});

test("removing: a legacy device only itself, a co-owner any - confirmed fresh, off the list before the record", () => {
  const confirm = body(STORE, "async function removePasskey(");
  assert.match(confirm, /if \(!_deviceRole\) await _freshMainPasskey\(\);\s*await _removePasskeyConfirmed\(grantee, words\);/);
  const b = body(STORE, "async function _removePasskeyConfirmed(");
  assert.match(b, /if \(_deviceRole && target !== self\) throw new MainPasskeyRequiredError\(\);/);
  // The list change lands before the device record is removed (Fable sign-off).
  assert.match(b, /await _rotateOnRemoval\(\[target\], opts\);/);
  // #186: another passkey leaves through the removal's rotation - off the list in the flip,
  // its device record only after it (rotate.ts runs the after steps past the flip).
  const rot = read("../src/lib/keyring/rotate.ts");
  // 5b4b: the after steps get the flip's block too (rule 14 waits for the server to read at or past it).
  // 5b4b-3 PR 3: the lock-out runs over the removed passkeys, or for "Finish removing" the owed ones (rule 1.6).
  const ctx = rot.indexOf("const ctx: AfterContext = {\n      going: lockedOut,\n      ring: p.nextRing!,\n      flipBlock: p.flipBlock ?? 0,");
  const after = rot.indexOf("const out = await s.after[step](keys, ctx);");
  ascending("off the list first", rot.indexOf("await s.flip(pending.going"), ctx, after);
  assert.ok(read("../src/lib/keyring/rotate.ts").includes('"records"'));
  const keys = read("../src/lib/keyring/account-keys.ts");
  assert.match(keys, /removeRecord: \(key, bind\) => h\.removeRecordAfterList\(u\.parent, key, bind\),/);
  assert.match(body(STORE, "function _keysHost("), /removeRecordAfterList: \(parent, key, bind\) => _removeRecordAfterList\(parent, key, bind\),/);
  assert.match(b, /if \(target === self\) await _forgetThisPasskey\(self\);/);
  assert.match(
    body(STORE, "async function _forgetThisPasskey("),
    /await _clearRecoveryBinding\(self\);\s*clearVerifiedBinding\("passkey", self\);[\s\S]*?await _forgetAddedPasskey\(self\);\s*await logout\(\{ force: true \}\);/,
  );
});

test("the screen never asks for a passkey on page open, never loops, and never leaves this origin", () => {
  const screen = read("../src/lib/components/passkeys/YourPasskeys.svelte");
  // Once per visit, from a NON-reactive flag: a reactive one re-ran a failing load
  // in a tight loop against the server (Fable sign-off #1).
  assert.match(screen, /let autoTried = false;\s*\$effect\(\(\) => \{\s*if \(manages && auth\.hasSession && !autoTried\) \{\s*autoTried = true;\s*void load\(\);/);
  assert.doesNotMatch(screen, /let autoTried = \$state/);
  // One add at a time: busy from the tap.
  assert.match(screen, /if \(adding !== "explain"\) return;[\s\S]*?adding = "creating";\s*try \{/);
  assert.doesNotMatch(screen, /href="#\//);
  assert.doesNotMatch(read("../src/lib/components/profile/ProfilePage.svelte"), /href="#\/passkeys"/);
});

test("every live owner-only action tells an added passkey so before any passkey sheet", () => {
  const sources: Array<[string, string]> = [
    ["../src/lib/components/sub-ens/NamePointerPrompt.svelte", "async function point()"],
    ["../src/lib/creator/builder/DiscardNameDialog.svelte", "async function discard()"],
    ["../src/lib/components/recovery/AccountRecoverySetup.svelte", "async function chooseAndConnect("],
    ["../src/lib/components/recovery/AccountRecoverySetup.svelte", "async function confirmAndInstall()"],
    ["../src/lib/components/recovery/AccountRecoverySetup.svelte", "async function confirmRemove()"],
    ["../src/lib/components/recovery/AccountRecoverySetup.svelte", "async function revokeOne("],
    ["../src/lib/creator/builder/SubENSPicker.svelte", "async function doRelink()"],
  ];
  for (const [file, fn] of sources) {
    const src = read(file);
    const start = src.indexOf(fn);
    assert.ok(start > 0, `${fn} in ${file}`);
    const head = src.slice(start, start + 600);
    assert.match(head, /if \(!auth\.isAccountOwner\) \{[\s\S]*?MAIN_PASSKEY_REQUIRED_MESSAGE;[\s\S]*?return;/, `${fn} must check first`);
  }
});

test("a name an added passkey could never point is not minted by it", () => {
  const picker = read("../src/lib/creator/builder/SubENSPicker.svelte");
  const start = picker.indexOf("async function doClaim()");
  assert.match(picker.slice(start, start + 500), /if \(auth\.isConnected && !auth\.isAccountOwner\) \{\s*claimError = MAIN_PASSKEY_REQUIRED_MESSAGE;\s*return;/);
});

test("adding excludes the main passkey AND every passkey this device added before", () => {
  const b = body(STORE, "async function _addPasskeyHere(");
  assert.match(b, /\.\.\.\(pinned\?\.credentialId \? \[pinned\.credentialId\] : \[\]\),\s*\.\.\.Object\.values\(await readPasskeyMeta\(parent\)\)\.map\(\(m\) => m\.credentialId\),/);
});

test("more than one passkey needs an unlocked account: the screen follows the server's answer", () => {
  const src = readFileSync(fileURLToPath(new URL("../src/lib/components/passkeys/YourPasskeys.svelte", import.meta.url)), "utf8");
  const data = readFileSync(fileURLToPath(new URL("../src/lib/auth/your-passkeys-data.ts", import.meta.url)), "utf8");
  assert.match(data, /canAdd: res\.data\.canAddDevices === true/);
  assert.match(src, /canAdd = res\.canAdd;/);
  const markup = src.slice(src.indexOf("</script>"));
  // Both sections gate their own button: each offer sits in the {:else} of an {#if !canAdd}.
  for (const [section, button] of [
    ['id="backup-title"', '"Add a backup passkey" : "Add another passkey"'],
    ['id="devices-title"', ">Add a device</button>"],
  ]) {
    const from = markup.indexOf(section);
    const gate = markup.indexOf("{#if !canAdd}", from);
    const unlocked = markup.indexOf("{:else}", gate);
    const end = markup.indexOf("{/if}", unlocked);
    const offer = markup.indexOf(button, from);
    assert.ok(from > 0 && gate > from, `${section} is gated`);
    assert.ok(!markup.slice(gate, unlocked).includes("{/if}"), `${section}: the {:else} belongs to the gate`);
    assert.ok(offer > unlocked && offer < end, `${section}: the add offer only in the unlocked branch`);
  }
});

test("TG.4 Guard G (5b4b-3 PR 3): every removal entry checks what it leaves from a fresh read, before any prompt", () => {
  // The single removal: before the fresh confirm (a co-owner; a legacy device removes only its own record).
  const one = body(STORE, "async function removePasskey(");
  ascending("removePasskey", one.indexOf("if (!_deviceRole) await _removalGuard([grantee], { evenLastCode });"), one.indexOf("if (!_deviceRole) await _freshMainPasskey();"));
  // Several at once (the new-passkey alert), this passkey possibly among them.
  const many = body(STORE, "async function removePasskeys(");
  ascending("removePasskeys", many.indexOf("await _removalGuard(targets, opts);"), many.indexOf("await _freshMainPasskey();"));
  // An email sign-in: before its records are read and its code is asked for.
  const plain = body(STORE, "async function _removePasskeysPlain(");
  ascending("_removePasskeysPlain", plain.indexOf("await _removalGuard(targets, opts);"), plain.indexOf("activeGrantNonces("), plain.indexOf("await _freshOwnerConfirm();"));
  // The guard itself: Safe only, a FRESH read (never the kept doors answer), and "refused" throws its sentence.
  const act = body(STORE, "async function _removalGuard(");
  assert.match(act, /const verdict = await _removalVerdict\(going\);/);
  const guard = body(STORE, "async function _removalVerdict(");
  assert.match(guard, /if \(ACCOUNT_STACK !== "safe"\) return null;/);
  assert.match(guard, /m\.readSafeDoors\(await _safeReader\(\), who\.account, who\.key, _holdsBoxSeed\(\), _ringEntries\)/);
  assert.doesNotMatch(guard, /_doors\b|reusableDoorsAnswer/);
  assert.match(guard, /if \(read === "error"\) throw new ShownError\(/);
  assert.match(act, /if \(verdict === "refused"\) throw new ShownError\(LAST_OPENER_SELF_MESSAGE\);/);
  // Two doors PR 3: what each key is, read fresh; an unread answer stops it; the only code goes when the person says so.
  assert.match(guard, /kindsForRemoval\(read\.removal, going, who\.key, \(keys\) => readDoorKinds\(who\.account, keys, \{ fresh: true \}\)\)/);
  assert.match(act, /if \(verdict === "unread"\) throw new ShownError\(OPENERS_UNREAD_MESSAGE\);/);
  assert.match(act, /if \(verdict === "last-code" && !opts\.evenLastCode\) throw new ShownError\(LAST_CODE_MESSAGE\);/);
  const banner = read("../src/lib/components/passkeys/NewPasskeyBanner.svelte");
  assert.match(banner, /await auth\.removePasskeys\(shown, \{ evenLastCode: true \}\);/);
  // That a key is a code is its own claim: a stolen passkey can make it. A row the account knows as a passkey is removed
  // as one, and a code always has "I didn't add it" - from an email sign-in too.
  const rows = read("../src/lib/components/passkeys/YourPasskeys.svelte");
  assert.match(rows, /auth\.removePasskey\(r\.key, \{ evenLastCode: notMine \|\| r\.known \}\)\);/);
  assert.match(rows, /verdict === "last-code" && !r\.known\s*\? LAST_CODE_MESSAGE/);
  assert.match(rows, /\{#if verdict === "last-code"\}\s*<button class="btn btn--danger" onclick=\{\(\) => remove\(r, true\)\} disabled=\{busy\}>I didn't add it - remove it<\/button>/);
  assert.match(rows, /\{#if !linkedOnly && confirming !== r\.key\}\s*<button class="remove" onclick=\{\(\) => openConfirm\(r\.key\)\}[^>]*>Not yours\?<\/button>/);
  assert.match(one, /if \(!_holdsBoxSeed\(\)\) return _removePasskeysPlain\(\[grantee\], \{ evenLastCode \}\);/);
  // The screen: the refused confirm offers no Remove, only "Keep it"; the warning and the pause line by the verdict.
  const screen = read("../src/lib/components/passkeys/YourPasskeys.svelte");
  const refused = screen.slice(screen.indexOf("{#if refusalFor(r) && removing !== r.key}"), screen.indexOf("{:else if r.signedInWith}"));
  assert.ok(refused.length > 0 && refused.includes("{refusalFor(r)}"));
  assert.match(screen, /verdict === "refused"\s*\? LAST_OPENER_SELF_MESSAGE\s*: verdict === "unread"\s*\? OPENERS_UNREAD_MESSAGE/);
  assert.doesNotMatch(refused, /onclick=\{\(\) => remove\(r\)\}/);
  assert.match(screen, /\{#if verdict === "ok"\}<p class="hint">\{OWN_REMOVAL_PAUSE_LINE\}<\/p>\{\/if\}/);
  // Every confirm for another key: an email sign-in's plain removal, a passkey's, and "Turn off email sign-in" (PR 3 Q4).
  assert.equal(screen.split('{#if verdict === "last-opener"}<p class="hint">{LAST_OPENER_WARNING}</p>{/if}').length - 1, 3, "every confirm for another key");
  // Read for the confirm that is open: a late answer for another row never lands.
  assert.match(screen, /void auth\.removalVerdict\(\[key\]\)\.then\(\(v\) => \{ if \(confirming === key\) verdict = v; \}\);/);
});

test("the owed box: never beside an unfinished removal's box (its button finishes that one first), the button only for a sign-in that can (Fable PR 3a sign-off N2)", () => {
  const screen = read("../src/lib/components/passkeys/YourPasskeys.svelte");
  assert.match(
    screen,
    /\{#if auth\.doorsOwed\.length > 0 && !auth\.removalProgress && !auth\.pendingRemoval\}\s*<div class="panel" role="alert">\s*<p class="panel-title">\{OWED_BOX_TITLE\}<\/p>\s*<p>\{OWED_BOX_BODY\}<\/p>\s*\{#if auth\.owedFinish === "here"\}/,
  );
  // On every other screen the status box is one chain: the unfinished removal's box comes first.
  const status = read("../src/lib/components/passkeys/KeyRingStatus.svelte");
  assert.ok(status.indexOf("{:else if auth.pendingRemoval}") < status.indexOf('{:else if auth.doorsOwed.length > 0 && auth.owedFinish === "here"'));
});

// ── "Turn off email sign-in" (5b4b-3 PR 3 Q4, Fable rules 4.1-4.4) ──────────────────────────────────────────────

test("T4.1 the email sign-in's row offers 'Turn off' only to a sign-in that can move the keys, and the press is the ordinary removal", () => {
  const screen = read("../src/lib/components/passkeys/YourPasskeys.svelte");
  // Offered on the row the device names by a positive signal, from a passkey (a box key), never a device linked the old way.
  assert.match(screen, /\{:else if isEmailDoor\(r\) && boxKey && !linkedOnly && confirming !== r\.key\}\s*<button class="remove" onclick=\{\(\) => openConfirm\(r\.key\)\} disabled=\{busy\} aria-label="Turn off email sign-in">Turn off<\/button>/);
  assert.match(screen, /await \(isEmailDoor\(r\) && boxKey \? auth\.turnOffEmailSignIn\(r\.key\) : auth\.removePasskey\(r\.key, \{ evenLastCode: notMine \|\| r\.known \}\)\);/);
  // No second implementation: the words ride on the same removal, to the same rotation.
  const off = body(STORE, "function turnOffEmailSignIn(");
  assert.match(off, /\{\n\s+return removePasskey\(emailKey, \{ emailSignIn: true \}\);$/);
  assert.match(body(STORE, "async function _removePasskeyConfirmed("), /await _rotateOnRemoval\(\[target\], opts\);/);
  // The flag is Safe's, for one key, never a resume or an owed move.
  const keys = read("../src/lib/keyring/account-keys.ts");
  assert.match(
    body(keys, "export async function rotateOnRemovalFor("),
    /if \(opts\.emailSignIn && \(!h\.safe\(\) \|\| going\.length !== 1 \|\| opts\.resume \|\| opts\.owed\)\) throw new Error\(/,
  );
});

test("T4.4 the email sign-in goes only once the passkey that stays has just given the same key again - both branches compare", () => {
  const remove = body(STORE, "async function removePasskey(");
  assert.match(remove, /if \(!_deviceRole\) await _freshMainPasskey\(\);\s*await _removePasskeyConfirmed\(grantee, words\);/);
  const fresh = body(STORE, "async function _freshMainPasskey(");
  // The key in memory: a new answer compared against it.
  assert.match(fresh, /if \(material\.address\.toLowerCase\(\) !== _seedAddress\.toLowerCase\(\)\) \{\n\s+if \(answeredByPinned\(pinned, material\)\) throw _passkeyMovedError\(\);\n\s+throw new Error\(/);
  // The key not in memory: `_ensurePasskeyKey`, which compares against the in-memory address `_freshMainPasskey` requires.
  assert.match(fresh, /if \(_kind !== "passkey" \|\| _deviceRole \|\| !_seedAddress\) throw new MainPasskeyRequiredError\(\);/);
  const ensure = body(STORE, "async function _ensurePasskeyKey(");
  assert.match(ensure, /const sessionSeedAddr = _seedAddress \?\? \(await getKV<string>\(StorageKeys\.SEED_ADDRESS\)\);\n\s+if \(sessionSeedAddr && sessionSeedAddr\.toLowerCase\(\) !== result\.address\.toLowerCase\(\)\) \{/);
});

test("T4.4b its confirm says what goes, that passkeys alone sign in after, and the recovery note - never a claim on what it opened", () => {
  const screen = read("../src/lib/components/passkeys/YourPasskeys.svelte");
  const confirm = screen.slice(screen.indexOf("{:else if isEmailDoor(r)}"), screen.indexOf("{:else}", screen.indexOf("{:else if isEmailDoor(r)}")));
  assert.ok(confirm.includes("Turn off email sign-in?"));
  assert.ok(confirm.includes("{EMAIL_OFF_CONFIRM_LINE}"));
  // The passkey confirm's "already downloaded stays on it", said for the email sign-in (Fable PR 3a sign-off N7).
  assert.ok(confirm.includes('<p class="hint">{EMAIL_OFF_KEEPS_LINE}</p>'));
  assert.ok(confirm.includes("{PASSKEY_ONLY_RECOVERY_NOTE}"));
  assert.match(confirm, /onclick=\{\(\) => remove\(r\)\}/);
  // Fable 12-07: what stops from now on, never what a removed sign-in loses.
  const data = read("../src/lib/auth/your-passkeys-data.ts");
  const words = data.slice(data.indexOf("export const EMAIL_OFF_CONFIRM_LINE"), data.indexOf(";", data.indexOf("export const EMAIL_OFF_CONFIRM_LINE")));
  assert.doesNotMatch(words, /can't open|cannot open|loses|no longer open/i);
  assert.match(words, /only your passkeys will/);
});

// ── Bare rows (5b4b-3 PR 3 Q5, Fable rule 5): a record signed by a key no longer listed is never re-signed ──

test("T5.1 a passkey whose record was signed by a key now gone: a plain row from the chain - no date, never the email sign-in", async () => {
  const { buildPasskeyRows, doorsWithoutBoxKey } = await import("../src/lib/auth/your-passkeys-data.ts");
  const me = owner.address.toLowerCase();
  const gone = Wallet.createRandom(); // added `other`, then was removed: off the list
  const other = Wallet.createRandom().address.toLowerCase();
  const email = Wallet.createRandom().address.toLowerCase(); // the account's creating key, no entry, no record
  const keys = [me, other, email];
  const records = verifyDeviceGrantList([await record(gone, other)], { parent: PARENT, signers: keys });
  assert.deepEqual(records, [], "a signer off the list verifies nothing");
  const out = buildPasskeyRows({ keys, coOwned: true, records, meta: {}, pinned: undefined, self: me, canAdd: true });
  const row = out.rows.find((r) => r.key === other);
  assert.deepEqual(row, {
    key: other,
    addedAt: null,
    provider: null,
    onThisDevice: false,
    signedInWith: false,
    linkedBefore: false,
    removalUnfinished: false,
    kind: "passkey",
    known: true,
  });
  // Named by what can be checked, never by a missing record: only the creating key is the email sign-in.
  assert.deepEqual(doorsWithoutBoxKey(out.rows, [email], email), [email]);
  assert.deepEqual(doorsWithoutBoxKey(out.rows, [other, email], email), [email]);
  assert.deepEqual(doorsWithoutBoxKey(out.rows, [other], me), []);
  // Removable like any passkey: the button asks nothing of its record or date.
  const screen = read("../src/lib/components/passkeys/YourPasskeys.svelte");
  assert.match(screen, /\{:else if \(linkedOnly \? r\.signedInWith : rows\.length > 1\) && confirming !== r\.key && !isEmailDoor\(r\)\}/);
});

test("T5.2 removing that row revokes the record the SERVER holds - its nonce from the server's own list, never the verified one", async () => {
  const { grantNoncesFrom } = await import("../src/lib/keyring/account-keys.ts");
  const gone = Wallet.createRandom();
  const other = Wallet.createRandom().address.toLowerCase();
  const nonce = "0x" + "77".repeat(32);
  const grants = [await record(gone, other, { nonce })];
  assert.deepEqual(verifyDeviceGrantList(grants, { parent: PARENT, signers: [owner.address] }), [], "not shown as verified");
  assert.deepEqual(grantNoncesFrom(grants, PARENT, [other]), { [other]: nonce }, "but its revoke is bound to it");
  // A removed record, or none: no nonce (the revoke goes unbound; the server answers not-found and floors the key).
  assert.deepEqual(grantNoncesFrom([await record(gone, other, { nonce }, 1790900000000)], PARENT, [other]), { [other]: null });
  assert.deepEqual(grantNoncesFrom([], PARENT, [other]), { [other]: null });
  // The rotation reads them through that list (`activeGrantNonces`), never through the verified rows.
  const keys = read("../src/lib/keyring/account-keys.ts");
  assert.match(body(keys, "export async function activeGrantNonces("), /const res = await listDeviceGrants\(\)\.catch\(\(\) => null\);[^]*return grantNoncesFrom\(res\.data\.grants, parent, going\);/);
  assert.doesNotMatch(body(keys, "export function grantNoncesFrom("), /verifyDeviceGrant|grantSigner|signers/);
});

test("T5.3 nothing under lib/keyring signs or sends a device record: a removal re-signs nothing (Fable rule 5)", async () => {
  const { readdirSync } = await import("node:fs");
  const dir = fileURLToPath(new URL("../src/lib/keyring/", import.meta.url));
  for (const f of readdirSync(dir).filter((n) => n.endsWith(".ts"))) {
    const src = read(`../src/lib/keyring/${f}`);
    assert.doesNotMatch(src, /registerDeviceGrant|DEVICE_GRANT_TYPES|DEVICE_GRANT_DOMAIN|_grantDevice|grantDevice\(/, f);
  }
});

// ── Recovery codes in the list (two doors PR 3) ──

test("a recovery code's row: named by its own record, dated by the ring, below the passkeys; an unread one claims nothing", async () => {
  const { buildPasskeyRows, doorsWithoutBoxKey } = await import("../src/lib/auth/your-passkeys-data.ts");
  const me = owner.address.toLowerCase();
  const [code, unread, plain] = [1, 2, 3].map(() => Wallet.createRandom().address.toLowerCase()) as [string, string, string];
  const out = buildPasskeyRows({
    keys: [code, me, unread, plain.toUpperCase().replace("0X", "0x")],
    coOwned: true,
    records: [],
    meta: {},
    pinned: undefined,
    self: me,
    canAdd: true,
    kinds: { [code]: "code", [unread]: "unread", [plain]: "not-code" },
    codeDates: { [code]: 5_000, [plain]: 9_000 },
  });
  assert.deepEqual(out.rows.map((r) => [r.key, r.kind, r.addedAt]).at(-1), [code, "code", 5_000]);
  assert.equal(out.rows[0]!.key, me);
  const by = new Map(out.rows.map((r) => [r.key, r]));
  assert.deepEqual([by.get(unread)!.kind, by.get(plain)!.kind, by.get(me)!.kind], ["unread", "passkey", "passkey"]);
  assert.equal(by.get(plain)!.addedAt, null, "only a code takes its date from the ring");
  // Known = never asked. A key that only read "not a code" may be one by now (another tab was adding it): its removal
  // still says so (Fable PR 3 review R2).
  assert.deepEqual([me, code, unread, plain].map((k) => by.get(k)!.known), [true, false, false, false]);
  assert.deepEqual(doorsWithoutBoxKey(out.rows, [code, unread], null), []);
  // With nothing read (the Kernel, or no key without a record): every row a passkey, as before.
  const before = buildPasskeyRows({ keys: [me, code], coOwned: true, records: [], meta: {}, pinned: undefined, self: me, canAdd: true });
  assert.ok(before.rows.every((r) => r.kind === "passkey" && r.known));
});

test("a Replace says of the old code only what was read, or what was never tried (Fable PR 3 review R3)", async () => {
  const { oldCodeLines } = await import("../src/lib/auth/your-passkeys-data.ts");
  const { OLD_CODE_CONFIRMING_MESSAGE } = await import("../src/lib/keyring/removal-steps.ts");
  const r = (over: Partial<Parameters<typeof oldCodeLines>[0]>) => oldCodeLines({ proved: true, labelled: true, replaced: false, oldCodeProblem: null, ...over });
  assert.deepEqual(r({ replaced: null }), []);
  assert.deepEqual(r({ replaced: true }), ["The old code no longer works - delete it, and its kit."]);
  assert.deepEqual(r({ replaced: true, proved: false }), ["The old code no longer works - delete it, and its kit."]);
  // Never tried: it is still there.
  assert.match(r({}).join(), /still on your account\. Remove it/);
  assert.match(r({ proved: false }).join(), /still works\. Keep it for now/);
  assert.match(r({ labelled: false }).join(), /still works\. Keep it for now/);
  // Begun and stopped: the list says where it is, this does not.
  const stopped = r({ oldCodeProblem: "offline" });
  assert.equal(stopped[1], "offline");
  assert.doesNotMatch(stopped[0]!, /is still on your account\.|Remove it|no longer works/);
  assert.deepEqual(r({ oldCodeProblem: OLD_CODE_CONFIRMING_MESSAGE }), [OLD_CODE_CONFIRMING_MESSAGE]);
  const panel = read("../src/lib/components/passkeys/RecoveryCodePanel.svelte");
  assert.equal(panel.split("{#each oldCode as line, i (i)}").length - 1, 2, "both endings");
  assert.doesNotMatch(panel, /old code (is|no longer)/i, "the words come from the one place");
  // A code that may still land is not made again on the spot.
  assert.match(panel, /maybe = e instanceof Error && e\.name === "CodeMaybeAddedError";/);
  assert.match(panel, /\{:else if maybe\}\s*<div class="pair"><button class="btn btn--primary" onclick=\{onclose\}>Done<\/button><\/div>\s*\{:else\}/);
});

test("a row nobody could check says what else it may be before it goes", () => {
  const screen = read("../src/lib/components/passkeys/YourPasskeys.svelte");
  assert.equal(screen.split('{#if r.kind === "unread"}<p class="hint">{UNREAD_REMOVAL_LINE}</p>{/if}').length - 1, 2, "from a passkey and from an email sign-in");
});

test("the screen: an only code is replaced, never just removed; codes are no backup passkey and take no keys", () => {
  const screen = read("../src/lib/components/passkeys/YourPasskeys.svelte");
  assert.match(
    screen,
    /\{#if r\.kind === "code" && \(codes\.length === 1 \|\| !boxKey\)\}\s*\{#if auth\.canMakeRecoveryCode && canAdd && coding === null\}\s*<button class="remove" onclick=\{\(\) => openCode\(r\.key\)\} disabled=\{busy\} aria-label="Replace your recovery code">Replace<\/button>\s*\{\/if\}\s*\{#if !linkedOnly/,
  );
  assert.match(screen, /const fullPasskeys = \$derived\(rows\.filter\(\(r\) => r\.kind === "passkey" && /);
  assert.match(screen, /\{#if auth\.canMakeRecoveryCode && codes\.length === 0\}/);
  assert.match(STORE, /get canMakeRecoveryCode\(\) \{ return ACCOUNT_STACK === "safe" && _holdsBoxSeed\(\) && !_deviceRole; \}/);
});
