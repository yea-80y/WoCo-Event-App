/** The new-passkey alert's diff and wiring (#746, Fable consult 9 Q5). */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { newSince } from "../src/lib/auth/new-passkey-alert.js";

const a = (n: number) => `0x${n.toString(16).padStart(40, "0")}`;

test("only keys that were not there before, never this device's own", () => {
  assert.deepEqual(newSince([a(1)], [a(1), a(2)], a(1)), [a(2)]);
  assert.deepEqual(newSince([a(1), a(2)], [a(1)], a(1)), [], "a removal is not news");
  assert.deepEqual(newSince([a(1)], [a(1), a(3)], a(3)), [], "the passkey signed in here is never news");
  assert.deepEqual(newSince([a(1).toUpperCase().replace("0X", "0x")], [a(1)], a(9)), [], "case-insensitive");
});

test("a first look is remembered silently; additions wait for an answer; own additions are remembered", () => {
  const src = readFileSync(new URL("../src/lib/auth/new-passkey-alert.ts", import.meta.url), "utf8");
  assert.match(src, /if \(seen === null\) \{\s*writeSeen\(parent, now\);\s*writeLooked\(parent\);\s*return \[\];/);
  assert.match(src, /if \(added\.length === 0\) \{\s*writeSeen\(parent, now\);\s*writeLooked\(parent\);\s*\}/);
  const flows = readFileSync(new URL("../src/lib/auth/co-owner-flows.ts", import.meta.url), "utf8");
  assert.match(flows, /if \(added && parent\) \{[\s\S]{0,200}rememberOwnPasskey\(parent, key\)/);
});

test("5b4b: the diff runs on whatever list the stack reads - first look silent, an addition waits, an unread list is never news", async () => {
  const store = new Map<string, string>();
  (globalThis as { localStorage?: unknown }).localStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
  };
  const { passkeysAddedSinceLastLook } = await import("../src/lib/auth/new-passkey-alert.js");
  const parent = a(7);
  let list: readonly string[] | "error" = "error";
  const read = async () => list;
  assert.deepEqual(await passkeysAddedSinceLastLook(parent, a(1), read), []);
  assert.equal(store.size, 0, "an unread list is not remembered either");
  list = [a(1), a(2)];
  assert.deepEqual(await passkeysAddedSinceLastLook(parent, a(1), read), [], "first look: remembered silently");
  list = [a(1), a(2), a(3)];
  assert.deepEqual(await passkeysAddedSinceLastLook(parent, a(1), read), [a(3)]);
  assert.deepEqual(await passkeysAddedSinceLastLook(parent, a(1), read), [a(3)], "still news until answered");
  list = "error";
  assert.deepEqual(await passkeysAddedSinceLastLook(parent, a(1), read), []);
  list = [a(1), a(3)];
  assert.deepEqual(await passkeysAddedSinceLastLook(parent, a(1), read), [a(3)], "a removal meanwhile does not clear the news");
});

test("two doors must-do 7: 'since' is the last time this device saw nothing new - an unanswered addition never moves it", async () => {
  const store = new Map<string, string>();
  (globalThis as { localStorage?: unknown }).localStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
  };
  const m = await import("../src/lib/auth/new-passkey-alert.js");
  const now = Date.now;
  const parent = a(8);
  let list: readonly string[] = [a(1)];
  const look = (at: number) => ((Date.now = () => at), m.passkeysAddedSinceLastLook(parent, a(1), async () => list));
  try {
    assert.equal(m.lastLooked(parent), null, "a device that never kept the time says no date");
    await look(1_000);
    assert.equal(m.lastLooked(parent), 1_000);
    list = [a(1), a(2)];
    assert.deepEqual(await look(2_000), [a(2)]);
    assert.equal(m.lastLooked(parent), 1_000);
    m.acknowledgePasskeys(parent, [a(2)]);
    assert.equal(m.lastLooked(parent), 1_000, "the answer is not a look: something may have come between");
    await look(3_000);
    assert.equal(m.lastLooked(parent), 3_000);
  } finally {
    Date.now = now;
  }
});

test("two doors must-do 7: what the alert says - never that a recovery code was used", async () => {
  const { addedTitle } = await import("../src/lib/auth/new-passkey-alert.js");
  const say = (n: number, safe: boolean, codes: boolean, since: string | null = null) => addedTitle(n, { safe, codes, since });
  assert.equal(say(1, false, false), "A new passkey was added to your account");
  assert.equal(say(2, false, false), "2 new passkeys were added to your account");
  assert.equal(say(1, true, false, "3 December"), "A new way in was added to your account since 3 December");
  assert.equal(say(3, true, false), "3 new ways in were added to your account");
  assert.equal(say(1, true, true, "3 December"), "A new recovery code was added to your account since 3 December");
  const banner = readFileSync(new URL("../src/lib/components/passkeys/NewPasskeyBanner.svelte", import.meta.url), "utf8");
  // The date is read before the look, which moves it; the Kernel's words are as they were.
  assert.match(banner, /const at = m\.lastLooked\(parent\);\s*const keys = await m\.passkeysAddedSinceLastLook\(parent, self\);/);
  assert.match(banner, /safe: RECOVERY_CODE_RAIL, codes, since: RECOVERY_CODE_RAIL \? since : null/);
  assert.match(banner, /\{#if RECOVERY_CODE_RAIL\}\s*<p class="body">Then, if you have a recovery code, replace it/);
  assert.doesNotMatch(banner, /code was used/);
});

test("5b4b: under Safe the list is the account's owners on Base, never the Kernel's chain", () => {
  const src = readFileSync(new URL("../src/lib/auth/new-passkey-alert.ts", import.meta.url), "utf8");
  const reader = src.slice(src.indexOf("const chainPasskeys"), src.indexOf("\n};\n", src.indexOf("const chainPasskeys")));
  const branch = reader.indexOf('if (ACCOUNT_STACK === "safe") {');
  assert.ok(branch >= 0 && branch < reader.indexOf('import("./kernel-account.js")'), "the Safe branch returns before the Kernel read");
  assert.match(reader, /return m\.readSafePasskeyList\(m\.safeSignInReader\(\), parent, self\);/);
});

test("mounted in both shells, only for a passkey account with a session, loaded lazily", () => {
  for (const shell of ["../src/lib/layouts/AttendeeShell.svelte", "../src/lib/layouts/CreatorShell.svelte"]) {
    const src = readFileSync(new URL(shell, import.meta.url), "utf8");
    assert.match(src, /\{#if auth\.kind === "passkey" && auth\.hasSession\}\s*\{#await import\("\.\.\/components\/passkeys\/NewPasskeyBanner\.svelte"\)/);
    assert.doesNotMatch(src, /import NewPasskeyBanner from/);
  }
});

test("acknowledging remembers exactly the passkeys shown - never a fresh read (no check-then-act gap)", async () => {
  const store = new Map<string, string>();
  (globalThis as { localStorage?: unknown }).localStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
  };
  const { acknowledgePasskeys } = await import("../src/lib/auth/new-passkey-alert.js");
  const parent = a(9);
  store.set(`woco:passkeys:seen:${parent}`, JSON.stringify([a(1)]));
  acknowledgePasskeys(parent, [a(2)]);
  assert.deepEqual(JSON.parse(store.get(`woco:passkeys:seen:${parent}`)!), [a(1), a(2)]);
  const src = readFileSync(new URL("../src/lib/auth/new-passkey-alert.ts", import.meta.url), "utf8");
  const ack = src.slice(src.indexOf("export function acknowledgePasskeys("));
  assert.doesNotMatch(ack.slice(0, ack.indexOf("\n}\n")), /readCoOwners/);
});
