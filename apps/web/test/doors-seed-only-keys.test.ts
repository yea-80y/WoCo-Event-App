/**
 * 5b4b-3 PR 1 (Fable design consult 12-08 Q3): a sign-in with no box key - an email door, whose only secret is the
 * identity seed its own signature derives - holds generation 0 of the account's keys and never a later one. Under
 * Safe it signs and seals only when the chain names no ring, or a generation-0 ring whose keys are this seed's.
 * Every gate that used to ask "is this a passkey sign-in" asks what the account holds instead (owner rule (a)).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Wallet } from "ethers";
import { bytesToHex } from "@noble/hashes/utils.js";
import { buildKeyRing, boxKeyRefOf, NO_RING, type KeyRing } from "@woco/shared/keyring/ring";
import { newAccountSecret } from "@woco/shared/keyring/account-secret";
import { passkeyBoxKeypair } from "@woco/shared/keyring/passkey-box";
import { signBoxKeyStatement } from "@woco/shared/keyring/box-key";
import { keysVerdictMessage, PASSKEYS_ONLY_MESSAGE, verifySeedOnlyKeys } from "../src/lib/keyring/account-keys.ts";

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
  assert.ok(require.indexOf("if (!_holdsBoxSeed())") < require.indexOf("_chainLoad"), "before the ring/unlock path");
  assert.match(require, /if \(!_holdsBoxSeed\(\)\) \{\s*(?:\/\/[^\n]*\n\s*)?const v = await _seedOnlyKeys\(\{ fresh: true \}\);\s*if \(v !== "ok"\) throw new ShownError\(\(await _keys\(\)\)\.keysVerdictMessage\(v\)\);\s*return;\s*\}/);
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
  assert.match(confirm, /readSafeDoorsSealed\(await _safeReader\(\), who\.account, who\.key, box, _ringEntries\)/);
  assert.match(confirm, /if \(sealed === "error"\) return false;/);
  assert.match(confirm, /let run = !opts\.fresh && _doorsRun\?\.who === id \? _doorsRun\.run : null;/);
  assert.match(confirm, /if \(now && `\$\{now\.account\}:\$\{now\.key\}` === id\) _doors = \{ who: id, sealed, at: Date\.now\(\) \};/, "never another sign-in's answer");
  // Read with the background check and after every ring change this tab commits.
  assert.match(body("function _safeCheckSoon("), /void _confirmDoors\(\{ fresh: opts\.force \}\)\.catch\(\(\) => \{\}\);/);
  assert.match(STORE, /void _confirmDoors\(\{ fresh: true \}\)\.catch\(\(\) => \{\}\);\n\s*\/\/ The account's keys are confirmed current here: its receipts can be collected\./);
  assert.match(STORE, /get doors\(\) \{ return _doorsState\(\); \},/);
  assert.match(STORE, /confirmDoors: \(opts\?: \{ fresh\?: boolean \}\) => _confirmDoors\(opts\),/);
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
