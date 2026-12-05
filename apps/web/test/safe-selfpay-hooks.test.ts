/**
 * Phase 5b5, as the owner settled it on 12-05: the screens that would ask a person to pay for their own
 * account change are PARKED until after Phase 7 ("99.99% of users wouldn't know what to do with the gas").
 * What every Safe env is built with is therefore the ticket-unlock sheet ONLY: WoCo pays for changes to
 * an unlocked account, so a "locked" refusal opens that sheet once and the change is planned again. No
 * offer to pay and no ask - a change is paid by WoCo or refused with the plain sponsor copy.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { onSafeSignOut, safeEnvPrompts } from "../src/lib/auth/safe-selfpay-hooks.js";
import { liveSafeAccountEnv } from "../src/lib/auth/safe-account-env.js";
import { DEFAULT_SAFE_BUNDLERS, loadSafeBundlers, saveSafeBundlers } from "../src/lib/auth/safe-bundlers.js";
import type { SafeOpApi } from "../src/lib/auth/safe-op-transport.js";
import { safeOpsEnv } from "../src/lib/auth/safe-store.js";

const HOOKS_SRC = readFileSync(new URL("../src/lib/auth/safe-selfpay-hooks.ts", import.meta.url), "utf8");
const NO_API: SafeOpApi = {
  sponsor: async () => assert.fail("no sponsor in this test"),
  send: async () => assert.fail("no send in this test"),
  receipt: async () => assert.fail("no receipt in this test"),
};
const quiet = async <T>(f: () => Promise<T>): Promise<T> => {
  const w = console.warn;
  console.warn = () => {};
  try {
    return await f();
  } finally {
    console.warn = w;
  }
};

test("only the unlock sheet: no offer to pay and no ask, so nobody is ever asked about gas", () => {
  assert.deepEqual(Object.keys(safeEnvPrompts()), ["unlock"]);
  assert.deepEqual(Object.keys(safeEnvPrompts({ openUnlock: async () => true })), ["unlock"]);
});

test("the sheet's answer is a yes only when it says true; a sheet that cannot open is a no, never a throw", async () => {
  for (const [given, want] of [
    [true, true],
    [false, false],
    ["true", false],
    [1, false],
    [undefined, false],
  ] as const) {
    let opened = 0;
    const h = safeEnvPrompts({ openUnlock: async () => (opened++, given as unknown as boolean) });
    assert.equal(await h.unlock!(), want, String(given));
    assert.equal(opened, 1, "opened once per ask");
  }
  const thrown = safeEnvPrompts({
    openUnlock: () => {
      throw new Error("no sheet module");
    },
  });
  assert.equal(await quiet(() => thrown.unlock!()), false);
  const rejected = safeEnvPrompts({ openUnlock: async () => Promise.reject(new Error("chunk failed to load")) });
  assert.equal(await quiet(() => rejected.unlock!()), false);
});

test("an env built with them: the unlock sheet on 'locked'; no offer to pay on 'not_payable' or 'unavailable'", async () => {
  let opened = 0;
  const env = liveSafeAccountEnv({
    readRpcs: ["https://read.example"],
    logRpcs: ["https://logs.example"],
    payer: "sponsor",
    api: NO_API,
    bundlers: [],
    ...safeEnvPrompts({ openUnlock: async () => (opened++, true) }),
  });
  assert.equal(env.transport.payer, "sponsor");
  assert.ok(env.sponsorHooks?.unlock);
  assert.equal(env.sponsorHooks.offerSelfPay, undefined, "a logs RPC is there, so only the missing ask keeps the offer out");
  assert.equal(env.selfPay, undefined);
  assert.equal(await env.sponsorHooks.unlock(), true);
  assert.equal(opened, 1);
});

test("the store's env (safeOpsEnv) is built with them: the unlock sheet, and no offer to pay", () => {
  const env = safeOpsEnv();
  assert.equal(env.transport.payer, "sponsor");
  assert.equal(typeof env.sponsorHooks?.unlock, "function");
  assert.equal(env.sponsorHooks?.offerSelfPay, undefined);
  assert.equal(env.selfPay, undefined);
});

test("the default sheet is the app's ticket-unlock sheet, loaded only when asked for", () => {
  assert.match(HOOKS_SRC, /const \{ gate \} = await import\("\.\.\/attendee\/gate\/gate\.svelte\.js"\);\n\s+return gate\.request\(\);/);
  // Nothing from a Svelte module is imported up front: the store's Safe half stays loadable without one.
  assert.doesNotMatch(HOOKS_SRC, /^import [^\n]*\.svelte(\.js)?["'];$/m);
  // No prompt that could put a question about paying in front of a person.
  assert.doesNotMatch(HOOKS_SRC, /\b(confirmSelfPay|offerSelfPay)\s*:/);
});

test("sign-out under Safe: the person's own services go, the defaults stay as ordered", async () => {
  const store = new Map<string, string>();
  const ls = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
  } as unknown as Storage;
  const g = globalThis as { localStorage?: Storage };
  const had = g.localStorage;
  g.localStorage = ls;
  try {
    const reversed = [...DEFAULT_SAFE_BUNDLERS].reverse();
    saveSafeBundlers([reversed[0]!, { url: "https://my.example/rpc/KEY", custom: true }, reversed[1]!], ls);
    await onSafeSignOut();
    assert.deepEqual(
      loadSafeBundlers(ls).map((b) => b.url),
      reversed.map((b) => b.url),
    );
  } finally {
    g.localStorage = had;
  }
});
