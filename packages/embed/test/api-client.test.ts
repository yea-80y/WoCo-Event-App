/**
 * The embed's API client sends what its caller asks for: the hold's X-Client-Key
 * (so one browser keeps one hold, and gets its own hold back after a reload) and
 * keepalive (a release on Cancel that must outlive the navigation). Both were
 * accepted by `post` and silently dropped.
 */

import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { createApiClient } from "../src/api/client.js";

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

function capture(): Array<{ url: string; init: RequestInit }> {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  }) as typeof fetch;
  return calls;
}

test("post sends the caller's headers beside its own Content-Type", async () => {
  const calls = capture();
  await createApiClient("https://api.example/").post("/r", { a: 1 }, { headers: { "X-Client-Key": "key-123456" } });
  const h = calls[0].init.headers as Record<string, string>;
  assert.equal(h["X-Client-Key"], "key-123456");
  assert.equal(h["Content-Type"], "application/json");
  assert.equal(calls[0].url, "https://api.example/r");
});

test("post passes keepalive only when asked", async () => {
  const calls = capture();
  const api = createApiClient("https://api.example");
  await api.post("/r", {}, { keepalive: true });
  await api.post("/r", {});
  assert.equal(calls[0].init.keepalive, true);
  assert.equal("keepalive" in calls[1].init, false);
});

test("a caller cannot replace the JSON Content-Type", async () => {
  const calls = capture();
  await createApiClient("https://api.example").post("/r", {}, { headers: { "Content-Type": "text/plain" } });
  assert.equal((calls[0].init.headers as Record<string, string>)["Content-Type"], "application/json");
});

test("an error status still answers with its JSON body", async () => {
  globalThis.fetch = (async () => new Response(JSON.stringify({ ok: false, code: "SUPPLY_UNKNOWN", error: "paused" }), { status: 503 })) as typeof fetch;
  const r = await createApiClient("https://api.example").post("/r", {});
  assert.equal(r.ok, false);
  assert.equal(r.code, "SUPPLY_UNKNOWN");
});
