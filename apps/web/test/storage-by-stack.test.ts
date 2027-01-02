/**
 * Device storage by account stack (5b3, Fable consult Q7; tests 34-35).
 *
 * Every `woco:` storage literal in the app and the embed is classed below, and the test fails on one
 * that is not - so a new key is a decision, not an accident. The classes:
 *
 *   by-stack     both stacks would read the same name for DIFFERENT accounts (keyed by a key's
 *                address, or by nothing): every use goes through `stackKey(...)`.
 *   safe         already under `woco:safe:8453:` - Safe-only state.
 *   parent       keyed by the account's own address: a Safe and a Kernel account never share one.
 *   kernel-only  Kernel state the Safe paths never read (the Kernel code stays as it is).
 *   neutral      not account state, or unscoped ON PURPOSE (each with its reason).
 *
 * Everything in the auth IndexedDB (`StorageKeys`) moves with the database, which is named by stack.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { IDB_NAME } from "@woco/shared/auth/constants";
import { authDbName, stackKey } from "../src/lib/auth/stack-key.js";

type StorageClass = "by-stack" | "safe" | "parent" | "kernel-only" | "neutral";

const CLASSES: Readonly<Record<string, [StorageClass, string]>> = {
  // by-stack
  "woco:keyring:enrolled:": ["by-stack", "keyed by the passkey key, which is a co-owner of a different account per stack"],
  "woco:keyring:organiser-keys:": ["by-stack", "keyed by the passkey key, as above"],
  "woco:passkey-record-pending": ["by-stack", "one slot naming an account: a Kernel one written in v2 would pin the passkey wrong"],
  // safe
  "woco:safe:": ["safe", "the Safe device marks' prefix"],
  "woco:safe:8453:bundlers": ["safe", "the self-pay bundler list"],
  // parent
  "woco:account-setup-explained:": ["parent", "+ parent"],
  "woco:audience-sync:": ["parent", "+ parent"],
  "woco:audience-sync-status:": ["parent", "+ parent"],
  "woco:auth:passkey-meta:": ["parent", "+ parent"],
  "woco:email-draft:": ["parent", "+ parent + draft id"],
  "woco:email-sent:": ["parent", "+ parent + draft id"],
  "woco:holding:collect:": ["parent", "+ parent (web lock name)"],
  "woco:holding:collected:": ["parent", "+ parent"],
  "woco:holding:save:": ["parent", "+ owner (web lock name)"],
  "woco:manifest:": ["parent", "+ owner (web lock name)"],
  "woco:names:save:": ["parent", "+ owner (web lock name: saves of one names list take turns)"],
  "woco:onboarding:": ["parent", "+ parent"],
  "woco:organiser:": ["parent", "+ parent"],
  "woco:passkeys:seen:": ["parent", "+ parent"],
  "woco:passkeys:looked:": ["parent", "+ parent (when that list was last remembered)"],
  "woco:passkey-upgrade:": ["parent", "+ parent (the upgrade marker)"],
  "woco:passkey-removal:": ["parent", "+ parent (web lock name: one removal at a time per account)"],
  "woco:pending-record-removal:": ["parent", "+ parent"],
  "woco:subens-labels:v2": ["parent", "a display cache keyed inside by account address"],
  // kernel-only
  "woco:kaddr:": ["kernel-only", "the Kernel address cache"],
  "woco:kbindok:": ["kernel-only", "the Kernel binding check"],
  "woco:kreprobe:": ["kernel-only", "the Kernel envelope re-probe"],
  "woco:korphan:": ["kernel-only", "the Kernel orphan tombstone; under Safe the chain read says 'upgraded'"],
  "woco:linked-envelope:": ["kernel-only", "the Kernel link-to-main-key flow"],
  "woco:recovery:landing-block:": ["kernel-only", "the Kernel recovery's floor; Safe has its own marks"],
  "woco:backup:snoozed-until": ["kernel-only", "the backup nudge; recovery is dark under Safe"],
  // neutral
  "woco:publish": ["neutral", "a web lock name: one publish at a time in this browser, whoever is signed in"],
  "woco:w3aid:": ["neutral", "ON PURPOSE (Fable C8): the #1051 reference, keyed by the person, compared by key only"],
  "woco:web3auth-session-established": ["neutral", "ON PURPOSE: sign-out correctness (#182)"],
  "woco:w3a-redirect": ["neutral", "the Web3Auth redirect in flight"],
  "woco:client-id": ["neutral", "ON PURPOSE: the device's checkout id"],
  "woco:ref": ["neutral", "ON PURPOSE: the referral campaign"],
  "woco:ref-name": ["neutral", "ON PURPOSE: the referral campaign"],
  "woco:ref-notice-dismissed": ["neutral", "ON PURPOSE: the referral campaign"],
  "woco:pairing-credential": ["neutral", "sessionStorage, one tab's pairing (Fable: harmless and needless to scope)"],
  "woco:auth-failure": ["neutral", "a sign-in failure notice for the next screen"],
  "woco:auth-notice": ["neutral", "a notice for the next screen"],
  "woco:cfb:": ["neutral", "Swarm feed hints keyed by the feed owner: facts about Swarm, not the stack"],
  "woco:cfv:": ["neutral", "Swarm feed hints, as above"],
  "woco:v1:": ["neutral", "the response cache; account data in it is keyed by address"],
  "woco:feed-hw:": ["neutral", "the app feed's high water"],
  "woco:boot:reloaded-for": ["neutral", "boot"],
  "woco:boot:self-heal": ["neutral", "boot"],
  "woco:pwa:install-offer": ["neutral", "the install offer"],
  "woco:geo:last-place": ["neutral", "a place search"],
  "woco:doorpass:": ["neutral", "+ event id"],
  "woco:reservation:": ["neutral", "a ticket hold"],
  "woco:stripe-form:": ["neutral", "checkout"],
  "woco:stripe-returning:": ["neutral", "checkout"],
  "woco:stripe-refresh-at": ["neutral", "Stripe onboarding"],
  "woco:shop-storefront:": ["neutral", "the shop editor"],
  "woco:webhook:": ["neutral", "the dashboard's webhook (flag off)"],
  "woco:webhook-sent:": ["neutral", "the dashboard's webhook (flag off)"],
  "woco:dismissed-broadcast": ["neutral", "the composer"],
  "woco:test-send-email": ["neutral", "the composer"],
  "woco:import-prefill": ["neutral", "the event form"],
  "woco:event-draft:": ["neutral", "the event form; + account + draft id"],
  "woco:event-link-done:": ["neutral", "the event form; + account + draft id"],
  "woco:builder-canvas-collapsed": ["neutral", "the builder"],
  "woco:last-site-id": ["neutral", "the builder"],
  "woco:preview-timestamp": ["neutral", "the builder's preview"],
  "woco:site-preview": ["neutral", "the builder's preview"],
  "woco:site-design:": ["neutral", "the builder; + account + site id"],
  "woco:site-from-link:": ["neutral", "the builder; + account + link id"],
  "woco:sent-links:": ["neutral", "the builder; + account + site id"],
  "woco:site-content-hash:": ["neutral", "+ site id"],
  "woco:site-feed-hash": ["neutral", "the builder"],
  "woco:site-name-follows:": ["neutral", "+ site id"],
  "woco:site-shopid:": ["neutral", "+ site id"],
};

const ROOTS = ["../src", "../../../packages/embed/src"].map((p) => fileURLToPath(new URL(p, import.meta.url)));

function files(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...files(p));
    else if (/\.(ts|svelte)$/.test(name)) out.push(p);
  }
  return out;
}

// The helper itself spells the prefixes it maps; it holds no key.
const SOURCES = ROOTS.flatMap(files)
  .filter((path) => !path.endsWith("lib/auth/stack-key.ts"))
  .map((path) => ({ path, src: readFileSync(path, "utf8") }));
/** A `woco:` storage literal (not a `woco://` link) as it opens a string. */
const LITERAL = /["'`](woco:(?!\/\/)[A-Za-z0-9_:.\-]*)/g;

test("34: the Kernel database name and every Kernel-side key are the literals used today", () => {
  assert.equal(authDbName("kernel"), "woco-auth");
  assert.equal(authDbName("kernel"), IDB_NAME);
  assert.equal(authDbName("safe"), "woco-auth-safe");
  for (const base of Object.keys(CLASSES).filter((k) => !k.startsWith("woco:safe:"))) {
    assert.equal(stackKey(base, "kernel"), base, base);
    assert.equal(stackKey(base, "safe"), `woco:safe:8453:${base.slice(5)}`, base);
  }
  assert.equal(stackKey("woco:keyring:enrolled:0xab", "safe"), "woco:safe:8453:keyring:enrolled:0xab");
  assert.throws(() => stackKey("other:key", "safe"), /base key/);
  assert.throws(() => stackKey("woco:safe:8453:bundlers", "safe"), /base key/, "never scoped twice");
  assert.throws(() => stackKey("woco:x", "other" as never), /stack/);
  assert.throws(() => authDbName("other" as never), /stack/);
});

test("35: every woco: literal in apps/web/src and packages/embed/src is classed; an unclassed one fails", () => {
  const seen = new Set<string>();
  const unclassed: string[] = [];
  for (const { path, src } of SOURCES) {
    for (const m of src.matchAll(LITERAL)) {
      const lit = m[1]!;
      seen.add(lit);
      if (!CLASSES[lit]) unclassed.push(`${path.split("/apps/").pop()}: ${lit}`);
    }
  }
  assert.deepEqual(unclassed, [], "class each new key in this file");
  const stale = Object.keys(CLASSES).filter((k) => !seen.has(k));
  assert.deepEqual(stale, [], "a class for a key no source uses any more");
});

test("by-stack keys are only ever used through stackKey(...)", () => {
  const byStack = Object.entries(CLASSES).filter(([, [c]]) => c === "by-stack").map(([k]) => k);
  for (const { path, src } of SOURCES) {
    for (const key of byStack) {
      let i = src.indexOf(key);
      while (i >= 0) {
        const before = src.slice(Math.max(0, i - 12), i);
        assert.match(before, /stackKey\(\s*[`"']$/, `${path.split("/apps/").pop()}: ${key} outside stackKey(`);
        i = src.indexOf(key, i + 1);
      }
    }
  }
});

test("the auth database is opened under its stack's name, and only there", () => {
  const idb = SOURCES.find((s) => s.path.endsWith("lib/auth/storage/indexeddb.ts"))!.src;
  assert.match(idb, /const AUTH_DB_NAME = authDbName\(\);/);
  assert.match(idb, /indexedDB\.open\(AUTH_DB_NAME, 1\)/);
  for (const { path, src } of SOURCES) {
    if (path.endsWith("lib/auth/storage/indexeddb.ts")) continue;
    assert.doesNotMatch(src, /indexedDB\.open\([^)]*(IDB_NAME|"woco-auth)/, path);
  }
});
