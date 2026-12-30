/**
 * The question a page asks beside its own read. Only a plain "removed" hides anything: a server that
 * is down, old or unsure must never blank a page that came from Swarm.
 */

import test from "node:test";
import assert from "node:assert/strict";

const kept = new Map<string, string>();
Object.assign(globalThis, {
  localStorage: {
    getItem: (k: string) => kept.get(k) ?? null,
    setItem: (k: string, v: string) => void kept.set(k, v),
    removeItem: (k: string) => void kept.delete(k),
  },
});

const { takenDown, forgetEvent } = await import("../src/lib/takedown/taken-down.js");
const { cacheGet, cacheKey, cacheSet, TTL } = await import("../src/lib/cache/cache.js");

const asked: string[] = [];
const answer = (body: string, status = 200) => {
  globalThis.fetch = (async (url: string) => {
    asked.push(String(url));
    return new Response(body, { status });
  }) as unknown as typeof fetch;
};
const verdict = (v: string) => JSON.stringify({ ok: true, data: { verdict: v } });

test("only a plain yes hides a page", async () => {
  answer(verdict("removed"));
  assert.equal(await takenDown("event", "ev-1", "https://api.example"), true);
  assert.equal(asked.at(-1), "https://api.example/api/verdict?event=ev-1");
  assert.equal(await takenDown("account", "0xab&event=x", "https://api.example"), true);
  assert.equal(asked.at(-1), "https://api.example/api/verdict?account=0xab%26event%3Dx");

  assert.equal(await takenDown("site", "s2-one", "https://api.example"), true);
  assert.equal(asked.at(-1), "https://api.example/api/verdict?site=s2-one");

  for (const [body, status] of [
    [verdict("open"), 200], [verdict("unknown"), 200], ["404 Not Found", 404], ["<html>", 502], ["", 200],
    [JSON.stringify({ ok: false, error: "removed" }), 410], [JSON.stringify({ ok: true, data: null }), 200],
  ] as const) {
    answer(body, status);
    assert.equal(await takenDown("event", "ev-1"), false, `${status} ${body}`);
  }
  globalThis.fetch = (async () => { throw new TypeError("offline"); }) as unknown as typeof fetch;
  assert.equal(await takenDown("event", "ev-1"), false);
});

test("the copy on this device goes, and no other event's", () => {
  cacheSet(cacheKey.event("ev-1"), { title: "One" }, TTL.EVENT);
  cacheSet(cacheKey.event("ev-2"), { title: "Two" }, TTL.EVENT);
  forgetEvent("ev-1");
  assert.equal(cacheGet(cacheKey.event("ev-1")), null);
  assert.deepEqual(cacheGet(cacheKey.event("ev-2")), { title: "Two" });
});
