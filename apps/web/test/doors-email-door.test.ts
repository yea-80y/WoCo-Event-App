/**
 * 5b4b-3 PR 2 (Fable design consult 12-08 Q1, Q4): under Safe an email sign-in - a door with no box key - adds and
 * removes passkeys, and a passkey device names that door for what it is. Each rule here fails with its line out.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  doorsWithoutBoxKey,
  EMAIL_ADD_SENTENCE,
  EMAIL_AFTER_REMOVAL_LINE,
  EMAIL_CONFIRM_HINT,
  EMAIL_DOOR_LINE,
  EMAIL_REMOVAL_LINE,
  type PasskeyRow,
} from "../src/lib/auth/your-passkeys-data.ts";

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), "utf8");
const STORE = read("../src/lib/auth/auth-store.svelte.ts");
const KEYS = read("../src/lib/keyring/account-keys.ts");
const PASSKEYS = read("../src/lib/components/passkeys/YourPasskeys.svelte");
const BANNER = read("../src/lib/components/passkeys/NewPasskeyBanner.svelte");
const flat = (s: string) => s.replace(/\s+/g, " ");
function body(src: string, signature: string): string {
  const start = src.indexOf(signature);
  assert.ok(start >= 0, `${signature} must exist`);
  return src.slice(start, src.indexOf("\n}\n", start));
}

// ── Which listed sign-in is the email door, as a passkey device sees it ──

const row = (key: string, o: Partial<PasskeyRow> = {}): PasskeyRow => ({
  key,
  addedAt: null,
  provider: null,
  onThisDevice: false,
  signedInWith: false,
  linkedBefore: false,
  removalUnfinished: false,
  kind: "passkey",
  ...o,
});
const E = "0x" + "e1".repeat(20);
const P0 = "0x" + "a0".repeat(20);
const P1 = "0x" + "a1".repeat(20);
const L = "0x" + "b1".repeat(20);
const U = "0x" + "c1".repeat(20);

test("the email door: the key that made the account, listed with no ring entry and no device record - nothing else", () => {
  const R = "0x" + "d1".repeat(20);
  const rows = [
    row(P0, { signedInWith: true }), // a passkey: no record, has an entry
    row(E), // the email sign-in: made the account, no record, no entry
    row(P1, { addedAt: 1 }), // an added passkey with no entry: it needs the account's keys
    row(L, { linkedBefore: true }), // linked the old way: not on the list
    row(U, { removalUnfinished: true }), // a removal that stopped: its record removed, still listed
    row(R), // an owner added onchain with no record (security review 12-08): never hidden as the email sign-in
  ];
  const without = [E.toUpperCase().replace("0X", "0x"), P1, L, U, R];
  assert.deepEqual(doorsWithoutBoxKey(rows, without, E.toUpperCase().replace("0X", "0x")), [E]);
  assert.deepEqual(doorsWithoutBoxKey(rows, without, null), [], "no creating key among the rows (the Kernel): none named");
  assert.deepEqual(doorsWithoutBoxKey(rows, [R], E), [], "a recordless owner that did not make the account is no email sign-in");
  assert.deepEqual(doorsWithoutBoxKey(rows, [], E), [], "the creating key with an entry (or no ring yet): no email door named");
  assert.deepEqual(doorsWithoutBoxKey(rows, without, P1), [], "a creating key with a record is a passkey");
  assert.deepEqual(doorsWithoutBoxKey(rows, without, U), [], "nor one whose removal stopped");
  assert.deepEqual(doorsWithoutBoxKey(rows, without, L), [], "nor one linked the old way");
});

test("after an email sign-in's add: the anchor it named, its key verdict read again, the doors re-read", () => {
  const b = body(STORE, "function _seedOnlyRingNamed(");
  assert.match(b, /_anchorMemo = \{ account: parent, ref, at: Date\.now\(\) \};\n  _seedOnlyVerdict = null;\n  void _confirmDoors\(\{ fresh: true \}\);/);
});

test("the key ring's host asks what the sign-in holds, through the one capability (owner rule (a))", () => {
  assert.match(STORE, /\n    holdsBoxSeed: \(\) => _holdsBoxSeed\(\),\n/);
});

test("the passkey page names the creating key from the account's own address, never from a missing record", () => {
  assert.match(PASSKEYS, /creator = res\.rows\.find\(\(r\) => safeAccountAddress\(r\.key\) === account\)\?\.key \?\? null;/);
  assert.match(PASSKEYS, /const account = auth\.parent\.toLowerCase\(\);/);
  assert.match(PASSKEYS, /doorsWithoutBoxKey\(rows, needsKeys, creator\)/);
  // "Your first passkey" is the creating key under Safe - never an unrecorded owner standing alone.
  assert.match(PASSKEYS, /const first = creator !== null \? r\.key === creator : undated === 1;/);
});

// ── The store: an email sign-in removes passkeys by the list change alone, never itself ──

test("removal from a sign-in with no box key goes the plain way first, on both entry points", () => {
  assert.match(body(STORE, "async function removePasskey("), /^async function removePasskey\(grantee: string, opts: \{ emailSignIn\?: boolean; evenLastCode\?: boolean \} = \{\}\): Promise<void> \{\n  const \{ evenLastCode, \.\.\.words \} = opts;\n  if \(!_holdsBoxSeed\(\)\) return _removePasskeysPlain\(\[grantee\], \{ evenLastCode \}\);/);
  assert.match(body(STORE, "async function removePasskeys("), /^async function removePasskeys\(grantees: string\[\], opts: \{ evenLastCode\?: boolean \} = \{\}\): Promise<void> \{\n  if \(!_holdsBoxSeed\(\)\) return _removePasskeysPlain\(grantees, opts\);/);
});

test("the plain removal: Safe only, never itself, a fresh confirm before the op, no key check or new keys, records after the server's read", () => {
  const b = body(STORE, "async function _removePasskeysPlain(");
  assert.match(b, /if \(ACCOUNT_STACK !== "safe" \|\| _holdsBoxSeed\(\) \|\| !parent \|\| !who\) throw new MainPasskeyRequiredError\(\);/);
  const self = b.indexOf("if (targets.includes(who.key)) throw new ShownError(DOOR_CANNOT_REMOVE_ITSELF_MESSAGE);");
  const nonces = b.indexOf("const nonces = await (await _keys()).activeGrantNonces(parent, targets);");
  const confirm = b.indexOf("await _freshOwnerConfirm();");
  const op = b.indexOf("await flows.removeCoOwners(await _safeCoOwnerHost(), targets);");
  const seen = b.indexOf("await flows.refreshUntilSeen((b) => safeRefresh(liveSafeOpIo(), b), off.block, targets);");
  const records = b.indexOf("await _removeRecordAfterList(parent, t, { grantNonce: nonces[t] ?? null })");
  assert.ok(
    self > 0 && self < nonces && nonces < confirm && confirm < op && op < seen && seen < records,
    "itself refused first; the records read (no code spent on a refusal); confirm; op; server read; records",
  );
  // Each revoke bound to the record read before the op (Fable PR 2 sign-off change 2): never one written since.
  assert.match(b, /if \(nonces === "error"\) throw new ShownError\("Couldn't read your passkeys - nothing was changed\. Try again\."\);/);
  assert.doesNotMatch(b, /_removeRecordAfterList\(parent, t\)/);
  const cleanup = b.indexOf("if (_linkCleanup) throw new ShownError(LINK_CLEANUP_RUNNING_MESSAGE);");
  assert.ok(cleanup > 0 && cleanup < confirm, "no op at the link cleanup's nonce");
  // No ring move and no key check: past generation 0 the key check says "passkeys-only", and "not me" must work.
  assert.doesNotMatch(b, /_requireCurrentKeys|_seedOnlyKeys|_rotateOnRemoval|ringFor|removeCoOwnersWithRing/);
  assert.match(b, /if \(!recorded\) throw new ShownError\(RECORD_NOT_YET_REMOVED_MESSAGE\);/);
  assert.match(STORE, /export const DOOR_CANNOT_REMOVE_ITSELF_MESSAGE = "Email sign-in is switched off from one of your passkeys, not from here\.";/);
});

test("whichever owner removes signs the record removal; the Safe signer is the same key", () => {
  assert.match(body(STORE, "async function _signRecordRemoval("), /const key = _ownerKeyHex\(\);/);
  assert.match(body(STORE, "async function _safeAccount("), /const hexKey = _ownerKeyHex\(\);/);
  assert.match(body(STORE, "function _ownerKeyHex("), /return _kind === "passkey" \? _passkeyPrivateKey : _kind === "web3auth" \? _web3authPrivateKey : null;/);
});

// ── The email sign-in's fresh confirm ──

test("the email confirm: the sign-in pop-up must hand back THIS sign-in's key; another is signed out, never kept", () => {
  const b = body(STORE, "async function _freshEmailConfirm(");
  assert.match(b, /const got = await m\.loginWithWeb3Auth\(\);/);
  const mismatch = b.indexOf("if (got.address.toLowerCase() !== expected) {");
  const logout = b.indexOf("await m.logoutWeb3Auth()");
  const refused = b.indexOf("throw new ShownError(EMAIL_CONFIRM_OTHER_MESSAGE);");
  const stillHere = b.indexOf("if (_kind !== \"web3auth\" || _parent?.toLowerCase() !== account || _web3authSeedAddress?.toLowerCase() !== expected) {");
  const kept = b.indexOf("_web3authPrivateKey = got.privateKey;");
  assert.ok(mismatch > 0 && mismatch < logout && logout < refused && refused < stillHere && stillHere < kept);
  assert.equal(b.split("_web3authPrivateKey =").length - 1, 1, "the key is set in one place, after both checks");
});

test("an add or a removal asks this sign-in's own confirm; an email sign-in past generation 0 is refused before it", () => {
  assert.match(body(STORE, "async function _freshOwnerConfirm("), /return _holdsBoxSeed\(\) \? _freshMainPasskey\(\) : _freshEmailConfirm\(\);/);
  const add = body(STORE, "async function _addPasskeyHere(");
  assert.match(add, /if \(!boxKey\) \{\n[^\n]*\n    const verdict = await _seedOnlyKeys\(\{ fresh: true \}\);\n    if \(verdict !== "ok"\) throw new Error\(\(await _keys\(\)\)\.keysVerdictMessage\(verdict\)\);\n  \}/);
  // The email door's seed is its own (the device copy); a passkey's the unlocked one - one call for both.
  assert.match(add, /const seed = await _seedIfPresent\(\);/);
  assert.match(add, /const ownerKey = _ownerKeyHex\(\);/);
});

test("who may manage passkeys: a sign-in with a box key, or under Safe any owner sign-in", () => {
  assert.match(STORE, /get managesPasskeys\(\) \{ return _holdsBoxSeed\(\) \|\| \(ACCOUNT_STACK === "safe" && _safeWho\(\) !== null\); \},/);
  // Under Safe the account's list is its owners whoever asks; only the Kernel's answer needs this passkey.
  assert.match(body(KEYS, "export async function listedPasskeys("), /if \(!parent \|\| \(!self && !h\.safe\(\)\)\) return "error";/);
});

// ── Your passkeys: the email sign-in is named, never removed there, never "needs keys" ──

test("the passkey page: the email sign-in is named, keeps no Remove, and never reads as a passkey needing keys", () => {
  assert.match(PASSKEYS, /function title\(r: PasskeyRow\): string \{\n    if \(isEmailDoor\(r\)\) return "Email sign-in";/);
  assert.match(PASSKEYS, /const emailDoors = \$derived\(boxKey \? doorsWithoutBoxKey\(rows, needsKeys, creator\) : rows\.filter\(\(r\) => r\.signedInWith\)\.map\(\(r\) => r\.key\)\);/);
  assert.match(PASSKEYS, /const passkeysNeedingKeys = \$derived\(needsKeys\.filter\(\(k\) => !emailDoors\.includes\(k\) && rows\.some\(\(r\) => r\.key === k && r\.kind === "passkey"\)\)\);/);
  const m = flat(PASSKEYS.slice(PASSKEYS.indexOf("</script>")));
  assert.match(m, /\{:else if \(linkedOnly \? r\.signedInWith : rows\.length > 1\) && confirming !== r\.key && !isEmailDoor\(r\)\}/);
  assert.match(m, /\{#if passkeysNeedingKeys\.includes\(r\.key\) && !linkedOnly && confirming !== r\.key\}/);
  assert.doesNotMatch(m, /\{#if needsKeys\.includes/);
  assert.match(m, /\{#if isEmailDoor\(r\)\} <span class="where">\{EMAIL_DOOR_LINE\}<\/span> \{:else if r\.kind === "code"\}/);
  // A passkey's removal with email sign-in on: the email door is not "set up again", it keeps signing in only.
  assert.match(m, /\{#each withoutKeys\.filter\(\(k\) => !emailDoors\.includes\(k\)\) as k \(k\)\}/);
  assert.match(m, /\{#if emailDoors\.length > 0\}<p class="hint">\{EMAIL_AFTER_REMOVAL_LINE\}<\/p>\{\/if\}/);
});

test("the passkey page for an email sign-in: the add says email stays on, and no device is linked from it", () => {
  const m = flat(PASSKEYS.slice(PASSKEYS.indexOf("</script>")));
  assert.equal(m.split("{EMAIL_ADD_SENTENCE}").length - 1, 3, "the add panel, its done panel, the section");
  assert.match(m, /<!-- Linking another device hands it the account's keys: a sign-in with a box key only\. --> \{#if boxKey\} <section class="block" aria-labelledby="devices-title">/);
  assert.match(PASSKEYS, /const addDeviceOffered = \$derived\(sectionsShown && boxKey && canAdd && !busy\);/);
  // The done panel never offers to remove the sign-in this is (the email door cannot remove itself).
  assert.match(m, /\{#if current && boxKey\}/);
  // An email sign-in's removal moves nothing, so no estimate is read for it.
  assert.match(PASSKEYS, /if \(key !== self && parent && boxKey\) \{/);
});

test("the new-passkey alert follows what the sign-in may do, never its kind", () => {
  assert.match(BANNER, /if \(checked \|\| !auth\.managesPasskeys \|\| !auth\.hasSession/);
  assert.doesNotMatch(BANNER, /auth\.kind/);
});

test("the new-passkey alert never tells an email sign-in its removal stops the passkey working (Fable PR 2 sign-off change 1)", () => {
  assert.match(BANNER, /const EMAIL_ALERT_LINE = "A passkey removed from here can't sign in or change your account, but it still holds your account's keys\.";/);
  const m = flat(BANNER.slice(BANNER.indexOf("</script>")));
  assert.match(
    m,
    /\{#if auth\.holdsBoxSeed\} <p class="body">If that wasn't you, remove \{added\.length === 1 \? "it" : "them"\} now - \{added\.length === 1 \? "it stops" : "they stop"\} working straight away\.<\/p> \{:else\} <p class="body">If that wasn't you, remove \{added\.length === 1 \? "it" : "them"\} now\. \{EMAIL_ALERT_LINE\}<\/p> \{\/if\}/,
  );
  assert.equal(m.split("working straight away").length - 1, 1, "only on the box-key branch");
});

test("the email door's words never promise new keys, and say the account is only as safe as the email", () => {
  for (const w of [EMAIL_ADD_SENTENCE, EMAIL_DOOR_LINE]) assert.match(w, /only as safe as your email/);
  for (const w of [EMAIL_ADD_SENTENCE, EMAIL_DOOR_LINE, EMAIL_AFTER_REMOVAL_LINE, EMAIL_CONFIRM_HINT, EMAIL_REMOVAL_LINE]) {
    assert.doesNotMatch(w, /new keys/i);
  }
  assert.match(EMAIL_AFTER_REMOVAL_LINE, /still sign you in/);
});

test("an email sign-in's removal never says the passkey loses the private data: it keeps the current keys (security review 12-08)", () => {
  assert.equal(
    EMAIL_REMOVAL_LINE,
    "It can't sign in or change your account from now on, but it can still open your account's private data. Remove it from one of your passkeys instead to stop that too.",
  );
  const m = flat(PASSKEYS.slice(PASSKEYS.indexOf("</script>")));
  assert.match(m, /\{:else if !boxKey\} <!--[^>]*--> <p class="confirm-title">\{r\.kind === "code" \? "Remove this recovery code\?" : "Remove this passkey\?"\}<\/p> <p>\{EMAIL_REMOVAL_LINE\}<\/p>/);
  assert.doesNotMatch(m, /<p>It stops opening your account right away\.<\/p>/);
});
