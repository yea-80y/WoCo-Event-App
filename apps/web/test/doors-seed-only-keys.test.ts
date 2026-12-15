/**
 * 5b4b-3 PR 1 (Fable design consult 12-08 Q3): a sign-in with no box key - an email door, whose only secret is the
 * identity seed its own signature derives - holds generation 0 of the account's keys and never a later one. Under
 * Safe it signs and seals only when the chain names no ring, or a generation-0 ring whose keys are this seed's.
 * Every gate that used to ask "is this a passkey sign-in" asks what the account holds instead (owner rule (a)).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DOORS_UNREAD_MESSAGE } from "../src/lib/auth/organiser-account.ts";
import { Wallet } from "ethers";
import { bytesToHex } from "@noble/hashes/utils.js";
import { buildKeyRing, boxKeyRefOf, NO_RING, type KeyRing } from "@woco/shared/keyring/ring";
import { newAccountSecret } from "@woco/shared/keyring/account-secret";
import { passkeyBoxKeypair } from "@woco/shared/keyring/passkey-box";
import { signBoxKeyStatement } from "@woco/shared/keyring/box-key";
import { keysVerdictMessage, PASSKEYS_ONLY_MESSAGE, verifySeedOnlyKeys } from "../src/lib/keyring/account-keys.ts";
import { inOrder } from "./order.ts";

const PARENT = "0x" + "ab".repeat(20);
const OTHER = "0x" + "cd".repeat(20);
const hex = (b: Uint8Array) => `0x${bytesToHex(b)}`;
const SEED = newAccountSecret();
const S1 = newAccountSecret();

function member(parent: string) {
  const priv = new Uint8Array(32).fill(3);
  const address = new Wallet(`0x${bytesToHex(priv)}`).address.toLowerCase();
  const box = passkeyBoxKeypair(new Uint8Array(32).fill(103));
  return { statement: signBoxKeyStatement({ parent, coOwner: address, boxKeyRef: boxKeyRefOf(box.publicKey), issuedAt: 1 }, priv), boxPublicKey: box.publicKey };
}
const ring = (gen: number, secret: Uint8Array, prior: (Uint8Array | null)[] = [], parent = PARENT): Promise<KeyRing> =>
  buildKeyRing({ parent, gen, prev: NO_RING, secret, prior, members: [member(parent)] });

function host(anchor: string | null | "error") {
  let memo: { account: string; ref: string | null; at: number } | null = null;
  const reads: string[] = [];
  return {
    reads,
    h: {
      readRingAnchor: async (a: string) => (reads.push(a), anchor),
      anchorMemo: () => memo,
      setAnchorMemo: (m: { account: string; ref: string | null; at: number }) => void (memo = m),
    },
  };
}
const fetchOf = (r: KeyRing | Error) => async (ref: string) => {
  assert.equal(ref, "ref");
  if (r instanceof Error) throw r;
  return r;
};

test("no ring: the email door's seed IS the account's keys", async () => {
  const { h, reads } = host(null);
  assert.equal(await verifySeedOnlyKeys(h, PARENT.toUpperCase().replace("0X", "0x"), hex(SEED), { fetchRing: async () => assert.fail("no ring") }), "ok");
  assert.deepEqual(reads, [PARENT], "the account's anchor, lower case");
});

test("a generation-0 ring of this seed: ok; any later generation: passkeys only, before anything is opened", async () => {
  const g0 = await ring(0, SEED);
  assert.equal(await verifySeedOnlyKeys(host("ref").h, PARENT, hex(SEED), { fetchRing: fetchOf(g0) }), "ok");
  const g1 = await ring(1, S1, [SEED]);
  assert.equal(await verifySeedOnlyKeys(host("ref").h, PARENT, hex(SEED), { fetchRing: fetchOf(g1) }), "passkeys-only");
  // Even a seed that IS the ring's generation 0: a removal has rotated past it, and an email door cannot follow.
  assert.equal(await verifySeedOnlyKeys(host("ref").h, PARENT, hex(S1), { fetchRing: fetchOf(g1) }), "passkeys-only");
});

test("a ring that is not this seed's, or names another account: foreign - nothing signs", async () => {
  assert.equal(await verifySeedOnlyKeys(host("ref").h, PARENT, hex(SEED), { fetchRing: fetchOf(await ring(0, S1)) }), "foreign");
  assert.equal(await verifySeedOnlyKeys(host("ref").h, PARENT, hex(SEED), { fetchRing: fetchOf(await ring(0, SEED, [], OTHER)) }), "foreign");
});

test("unread is unknown, never ok: the anchor, or the ring's bytes", async () => {
  assert.equal(await verifySeedOnlyKeys(host("error").h, PARENT, hex(SEED), { fetchRing: async () => assert.fail("no read") }), "unknown");
  assert.equal(await verifySeedOnlyKeys(host("ref").h, PARENT, hex(SEED), { fetchRing: fetchOf(new Error("gateway down")) }), "unknown");
});

test("fresh skips the 30 s anchor memo; without it the memo answers", async () => {
  const { h, reads } = host(null);
  await verifySeedOnlyKeys(h, PARENT, hex(SEED));
  await verifySeedOnlyKeys(h, PARENT, hex(SEED));
  assert.equal(reads.length, 1, "memoised");
  await verifySeedOnlyKeys(h, PARENT, hex(SEED), { fresh: true });
  assert.equal(reads.length, 2, "fresh reads again");
});

test("the passkeys-only words: what to do, no em dash, never 'quantum'", () => {
  assert.equal(keysVerdictMessage("passkeys-only"), PASSKEYS_ONLY_MESSAGE);
  assert.equal(PASSKEYS_ONLY_MESSAGE, "Your account's keys are with your passkeys now - sign in with one.");
  assert.doesNotMatch(PASSKEYS_ONLY_MESSAGE, /—|quantum/i);
});

// ── the store's wiring ──

const STORE = readFileSync(new URL("../src/lib/auth/auth-store.svelte.ts", import.meta.url), "utf8");
const body = (sig: string) => {
  const i = STORE.indexOf(sig);
  assert.ok(i >= 0, sig);
  return STORE.slice(i, STORE.indexOf("\n}\n", i));
};

test("every key gate routes a sign-in with no box key to the seed-only verdict, before the ring/unlock path", () => {
  const require = body("async function _requireCurrentKeys(");
  inOrder(require, "if (!_holdsBoxSeed())", "_chainLoad", "before the ring/unlock path");
  // The 30 s memo here (every email like, follow, save and sign-in comes this way); fresh only before a background write.
  assert.match(require, /if \(!_holdsBoxSeed\(\)\) \{\s*(?:\/\/[^\n]*\n\s*)*const v = await _seedOnlyKeys\(\);\s*if \(v !== "ok"\) throw new ShownError\(\(await _keys\(\)\)\.keysVerdictMessage\(v\)\);\s*return;\s*\}/);
  assert.match(body("async function _currentKeysConfirmed("), /if \(!_holdsBoxSeed\(\)\) return \(await _seedOnlyKeys\(\)\) === "ok";/);
  assert.match(body("async function _keyRingStillCurrent("), /if \(!_holdsBoxSeed\(\)\) return \(await _seedOnlyKeys\(\{ fresh: true \}\)\) === "ok";/);
  // The Kernel keeps "ok" for these logins until 5e; an unread answer is never kept.
  const seedOnly = body("async function _seedOnlyKeys(");
  assert.match(seedOnly, /if \(ACCOUNT_STACK !== "safe"\) return "ok";/);
  assert.match(seedOnly, /if \(verdict !== "unknown" && /);
  assert.match(seedOnly, /const id = `\$\{parent\}:\$\{seedAddress\}`;/, "per account and seed");
});

test("the doors' answer: one store read, 'checking' until in, unread = false, fresh never joins an older read", () => {
  const state = body("function _doorsState(");
  assert.match(state, /if \(ACCOUNT_STACK !== "safe"\) return _holdsBoxSeed\(\) \? "yes" : "no";/, "the Kernel as before");
  assert.match(state, /return held\?\.who === `\$\{who\.account\}:\$\{who\.key\}` \? \(held\.sealed \? "yes" : "no"\) : "checking";/);
  const confirm = body("async function _confirmDoors(");
  // 5b4b-3 PR 3: the same one read, with what the words and Guard G need beside the answer (`readSafeDoors`).
  assert.match(confirm, /readSafeDoors\(await _safeReader\(\), who\.account, who\.key, box, _ringEntries\)/);
  assert.match(confirm, /if \(read === "error"\) return false;/);
  assert.match(confirm, /let current = !opts\.fresh && _doorsRun\?\.who === id \? _doorsRun : null;/);
  // The Kernel answers by the login, as it always has: the live build's receipts and hosting gates hang on this line.
  assert.match(confirm, /^async function _confirmDoors\(opts: \{ fresh\?: boolean \} = \{\}\): Promise<boolean> \{\n  if \(ACCOUNT_STACK !== "safe"\) return _holdsBoxSeed\(\);\n  const who = _safeWho\(\);\n  if \(!who\) return false;/);
  // The kept answer: 30 s from its read's start, never another sign-in's, never an older read over a newer one
  // (behaviour in doors-answer.test.ts).
  assert.match(confirm, /if \(!opts\.fresh\) \{\s*const kept = reusableDoorsAnswer\(_doors, id, Date\.now\(\)\);\s*if \(kept !== null\) return kept;\s*\}/);
  assert.match(confirm, /const at = Date\.now\(\);\s*const started/, "dated when the read begins");
  // What is owed rides with the answer, for the words and the box only (PR 3 rule 3.2).
  assert.match(
    confirm,
    /_doors = nextDoorsAnswer\(_doors, now \? `\$\{now\.account\}:\$\{now\.key\}` : null, \{\s*who: id,\s*sealed: read\.sealed,\s*at: current\.at,\s*\.\.\.\(read\.owed\.length > 0 \? \{ owed: read\.owed, finish: owedFinish\(read\.removal, who\.key, _holdsBoxSeed\(\)\) \} : \{\}\),\s*\}\);/,
  );
  // A failed ring fetch is never kept for the tab.
  assert.match(body("function _ringEntries("), /p\.catch\(\(\) => _ringEntriesMemo\.delete\(ref\)\);/);
  // Read with the background check and after every ring change this tab commits.
  assert.match(body("function _safeCheckSoon("), /void _confirmDoors\(\{ fresh: opts\.force \}\)\.catch\(\(\) => \{\}\);/);
  assert.match(STORE, /void _confirmDoors\(\{ fresh: true \}\)\.catch\(\(\) => \{\}\);\n\s*\/\/ The account's keys are confirmed current here: its receipts can be collected\./);
  assert.match(STORE, /get doors\(\) \{ return _doorsState\(\); \},/);
  assert.match(STORE, /confirmDoors: \(opts\?: \{ fresh\?: boolean \}\) => _confirmDoors\(opts\),/);
});

test("every seal under Safe waits for the doors: the sealing keys and the organiser confirm, words by the answer", () => {
  const req = body("async function _requireDoors(");
  assert.match(req, /if \(ACCOUNT_STACK !== "safe"\) return;\s*if \(await _confirmDoors\(\)\) return;/, "Safe only: the Kernel keeps its gates");
  // A removal owed is said as that (PR 3 rule 3.3 iii): it has an action.
  assert.match(req, /throw new ShownError\(_doorsState\(\) === "no" \? organiserRefusal\(_holdsBoxSeed\(\), _doorsOwed\(\)\.length > 0\) : DOORS_UNREAD_MESSAGE\);/);
  const secrets = body("async function _accountSecretsIfPresent(");
  assert.match(secrets, /if \(opts\.toSeal\) await _requireDoors\(\);/);
  inOrder(secrets, "_requireDoors()", "_seedIfPresent()", "before anything is read");
  assert.match(body("async function ensureOrganiserUnlock("), /await _requireDoors\(\);/);
});

test("every caller that asks for sealing keys is hosting or a saved receipt (a new one is classified on purpose)", () => {
  const SEALERS: Record<string, number> = {
    // saved receipts
    "lib/attendee/keep/KeepCard.svelte": 1,
    "lib/holding/collect-live.ts": 2,
    // hosting
    "lib/auth/organiser-key.ts": 1,
    "lib/creator/events/PublishButton.svelte": 1,
    "lib/creator/audience/audience-sync.svelte.ts": 4,
    "lib/ledger2/organiser-changes-live.ts": 1,
    "lib/creator/dashboard/CheckinPanel.svelte": 1,
    "lib/api/events.ts": 1,
    // its own `getAccountSecrets(prompt, toSeal)` passes `{ toSeal }` on, before and after its unlock
    "lib/creator/audience/AudienceScreen.svelte": 2,
  };
  // Any call naming toSeal, however written (`toSeal: true`, `{ toSeal }`, `toSeal: x`) - Fable delta note (a).
  const SEALS = /getAccountSecrets\(\{[^}]*\btoSeal\b[^}]*\}\)/g;
  const SRC = new URL("../src/", import.meta.url).pathname;
  const found: Record<string, number> = {};
  const walk = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.(ts|svelte)$/.test(e.name) && !p.endsWith("auth-store.svelte.ts")) {
        const n = readFileSync(p, "utf8").match(SEALS)?.length ?? 0;
        if (n) found[p.slice(SRC.length)] = n;
      }
    }
  };
  walk(SRC);
  assert.deepEqual(found, SEALERS);
  // The pattern itself sees both spellings.
  assert.equal("auth.getAccountSecrets({ toSeal }); auth.getAccountSecrets({ toSeal: true, silent: true })".match(SEALS)?.length, 2);
});

test("an unread doors answer is said as unread, never as not ready", () => {
  const card = readFileSync(new URL("../src/lib/attendee/keep/KeepCard.svelte", import.meta.url), "utf8");
  assert.match(card, /if \(!\(await auth\.confirmDoors\(\)\)\) \{\s*if \(auth\.doors !== "no"\) problem = DOORS_UNREAD_MESSAGE;\s*return;\s*\}/);
  const sync = readFileSync(new URL("../src/lib/creator/audience/audience-sync.svelte.ts", import.meta.url), "utf8");
  assert.match(
    sync,
    /error: doors\s*\? "Could not load the check\."\s*: auth\.doors === "no"\s*\? auth\.doorsOwed\.length > 0\s*\? ORGANISER_OWED_MESSAGE\s*: ORGANISER_DOORS_MESSAGE\s*: DOORS_UNREAD_MESSAGE,/,
  );
  // Any sign-in may meet it, an email one too (Fable PR 1 delta note b): "sign-ins", never "passkeys".
  assert.equal(DOORS_UNREAD_MESSAGE, "Couldn't check your account's sign-ins right now - try again in a moment.");
});

test("owner rule (a): the doors' one kind read is a capability (holds a box key), and no receipt or hosting gate tests a kind", () => {
  assert.match(body("function _holdsBoxSeed("), /return _kind === "passkey";/);
  const files = [
    "../src/lib/holding/order-seal-key.ts",
    "../src/lib/holding/collect-live.ts",
    "../src/lib/holding/marks.ts",
    "../src/lib/auth/organiser-account.ts",
  ];
  for (const f of files) {
    const src = readFileSync(new URL(f, import.meta.url), "utf8").split("\n").filter((l) => !/^\s*(\/\/|\*|\/\*\*)/.test(l)).join("\n");
    assert.doesNotMatch(src, /kind (?:!==|===) "passkey"|canOrganise\(auth\.kind\)/, f);
  }
  const card = readFileSync(new URL("../src/lib/attendee/keep/KeepCard.svelte", import.meta.url), "utf8");
  assert.doesNotMatch(card, /auth\.kind !== "passkey"/, "KeepCard: no kind gate (its words alone follow the sign-in)");
});
