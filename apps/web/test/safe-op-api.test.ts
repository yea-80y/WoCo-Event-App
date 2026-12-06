/**
 * Phase 5b2: the browser's client for `/api/safe-op/*` and `/api/auth/safe-refresh`. The sponsor and the
 * refresh are session-signed; send and receipt need no session (so a device whose record was just revoked
 * can still hand its signed op over and see it land). Every refusal comes back as an envelope with the
 * server's code, never a throw; the refresh's answers map onto what `refreshUntilSeen` acts on.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { AuthErrorCode, type ApiResponse } from "@woco/shared/types";
import { SAFE_REFRESH_REFUSALS } from "@woco/shared/safe/op-codes";
import { get } from "../src/lib/api/http.js";
import { NotAuthenticatedError } from "../src/lib/api/not-authenticated.js";
import {
  liveSafeOpIo,
  REFRESH_REFUSAL_ANSWER,
  safeOpApi,
  safeRefresh,
  SAFE_RECEIPT_TIMEOUT_MS,
  SAFE_SEND_TIMEOUT_MS,
  SAFE_SPONSOR_TIMEOUT_MS,
  type SafeOpIo,
} from "../src/lib/api/safe-op.js";

const HASH = `0x${"ab".repeat(32)}`;
const A = `0x${"11".repeat(20)}`;
const B = `0x${"22".repeat(20)}`;
/** Letters, so upper case differs from lower. */
const C = `0x${"ab".repeat(20)}`;

type Call = { via: "authPost" | "post" | "get"; path: string; body?: unknown; timeoutMs?: number; opts?: unknown };

function io(answer: (c: Call) => ApiResponse<unknown> | Promise<ApiResponse<unknown>>): SafeOpIo & { calls: Call[] } {
  const calls: Call[] = [];
  const run = async (c: Call) => {
    calls.push(c);
    return answer(c);
  };
  return {
    calls,
    authPost: (path, body, opts) => run({ via: "authPost", path, body, opts }) as never,
    post: (path, body, timeoutMs) => run({ via: "post", path, body, timeoutMs }) as never,
    get: (path, timeoutMs) => run({ via: "get", path, timeoutMs }) as never,
  };
}

test("sponsor is session-signed; send and receipt go unauthenticated, each to its own route", async () => {
  const x = io(() => ({ ok: true, data: {} }));
  const api = safeOpApi(x);
  const sponsorBody = { sender: A, nonce: "0", initCode: "0x", callData: "0x", validUntil: 1 };
  await api.sponsor(sponsorBody);
  await api.send({ userOpHash: HASH, signature: "0x01" });
  await api.receipt(HASH);
  assert.deepEqual(
    x.calls.map((c) => [c.via, c.path]),
    [
      ["authPost", "/api/safe-op/sponsor"],
      ["post", "/api/safe-op/send"],
      ["get", `/api/safe-op/receipt/${HASH}`],
    ],
  );
  assert.equal(x.calls[0]!.body, sponsorBody, "the body as given: the transport chose its five fields");
  assert.deepEqual(x.calls[1]!.body, { userOpHash: HASH, signature: "0x01" });
  assert.equal(x.calls[1]!.timeoutMs, SAFE_SEND_TIMEOUT_MS);
  assert.equal(x.calls[2]!.timeoutMs, SAFE_RECEIPT_TIMEOUT_MS);
  // 5b2 carried: a hung sponsor ask gives up inside the server's 30 s repeat window, so the transport's next ask
  // gets the stored answer, never a second signature after the op's minutes have run down.
  assert.deepEqual(x.calls[0]!.opts, { timeoutMs: SAFE_SPONSOR_TIMEOUT_MS });
  assert.ok(SAFE_SPONSOR_TIMEOUT_MS > 0 && SAFE_SPONSOR_TIMEOUT_MS <= 20_000);
});

test("5b2 carried: a sponsor ask that times out is 'unreached', as a dropped connection is", async () => {
  const r = await safeOpApi(io(() => Promise.reject(new DOMException("The operation timed out.", "TimeoutError")))).sponsor({});
  assert.equal(r.ok, false);
  assert.equal(r.status, undefined);
  assert.equal(r.code, undefined);
});

test("receipt: anything but a 32-byte hash is refused before a request (no path of our choosing)", async () => {
  const x = io(() => ({ ok: true, data: null }));
  const api = safeOpApi(x);
  for (const bad of ["", "0x01", `${HASH}/../../auth`, HASH.slice(0, -2), `${HASH}00`, HASH.replace("0x", ""), `0x${"zz".repeat(32)}`]) {
    const r = await api.receipt(bad);
    assert.equal(r.ok, false, bad);
    assert.equal(r.code, "bad_request", bad);
  }
  assert.equal(x.calls.length, 0);
  await api.receipt(HASH.toUpperCase().replace("0X", "0x"));
  assert.equal(x.calls[0]!.path, `/api/safe-op/receipt/${HASH}`, "lower-cased");
});

test("a request that never reached the server is an envelope with no code and no status, never a throw", async () => {
  const x = io(() => {
    throw new TypeError("fetch failed");
  });
  const api = safeOpApi(x);
  for (const r of [await api.sponsor({}), await api.send({ userOpHash: HASH, signature: "0x" }), await api.receipt(HASH)]) {
    assert.equal(r.ok, false);
    assert.equal(r.code, undefined);
    assert.equal(r.status, undefined);
    assert.ok(r.error && !r.error.includes("fetch failed"), "a fixed message");
  }
});

test("no session could be made: SESSION_INVALID 403 with client.ts's words, never a code-less 'unreached' (Fable 12-05)", async () => {
  const x = io(() => {
    throw new NotAuthenticatedError();
  });
  const r = await safeOpApi(x).sponsor({});
  assert.deepEqual(r, { ok: false, error: "Your session has expired. Please sign in again to continue.", code: AuthErrorCode.SESSION_INVALID, status: 403 });
  assert.equal(await safeRefresh(x, 10), "refused", "a refresh does not keep asking");
  // Any other throw is still a request that never reached the server.
  const net = await safeOpApi(io(() => Promise.reject(new TypeError("Failed to fetch")))).sponsor({});
  assert.equal(net.code, undefined);
  assert.equal(net.status, undefined);
});

test("no session is told apart by TYPE: client.ts throws NotAuthenticatedError, and an Error with the same words is a network failure (5b2 Fable delta)", async () => {
  const src = readFileSync(new URL("../src/lib/api/client.ts", import.meta.url), "utf8");
  assert.match(src, /if \(!signed\) throw new NotAuthenticatedError\(\);/);
  assert.match(src, /e instanceof NotAuthenticatedError/);
  assert.doesNotMatch(src, /message === "Not authenticated"/);
  // Older callers still match on the words; they stay.
  assert.equal(new NotAuthenticatedError().message, "Not authenticated");
  assert.ok(new NotAuthenticatedError() instanceof Error);
  const lookalike = await safeOpApi(io(() => Promise.reject(new Error("Not authenticated")))).sponsor({});
  assert.equal(lookalike.code, undefined, "words alone are not a missing session");
});

test("a refusal is passed on as the server gave it", async () => {
  const refusal = { ok: false, error: "busy: try again in a minute", code: "busy", status: 429 };
  const api = safeOpApi(io(() => refusal));
  assert.deepEqual(await api.sponsor({}), refusal);
  assert.deepEqual(await api.send({ userOpHash: HASH, signature: "0x" }), refusal);
});

// ── The refresh ─────────────────────────────────────────────────────────────

test("refresh: session-signed, minBlock always sent, signing options passed through", async () => {
  const x = io(() => ({ ok: true, data: "behind" }));
  assert.equal(await safeRefresh(x, 1_234, { establish: false }), "behind");
  assert.deepEqual(x.calls, [{ via: "authPost", path: "/api/auth/safe-refresh", body: { minBlock: 1_234 }, opts: { establish: false } }]);
  for (const bad of [-1, 1.5, Number.NaN, 2 ** 53, "5" as unknown as number]) {
    await assert.rejects(safeRefresh(x, bad), /minBlock/, String(bad));
  }
  assert.equal(x.calls.length, 1, "no request for a bad minBlock");
});

test("refresh: a read is { block, owners } lower-cased; the threshold is not needed; a malformed read is 'error', never 'seen'", async () => {
  const read = (data: unknown) => safeRefresh(io(() => ({ ok: true, data })), 10);
  assert.deepEqual(await read({ block: 12, owners: [C.toUpperCase().replace("0X", "0x"), B], threshold: 1 }), { block: 12, owners: [C, B] });
  assert.deepEqual(await read({ block: 0, owners: [] }), { block: 0, owners: [] });
  for (const bad of [
    null,
    "seen",
    { owners: [A] },
    { block: "12", owners: [A] },
    { block: -1, owners: [A] },
    { block: 1.5, owners: [A] },
    { block: 2 ** 53, owners: [A] },
    { block: 12 },
    { block: 12, owners: A },
    { block: 12, owners: [A, "0x12"] },
    { block: 12, owners: [A, 5] },
    [12, [A]],
  ]) {
    assert.equal(await read(bad), "error", JSON.stringify(bad));
  }
});

test("refresh: 503 and 429 (and no answer) are 'error' - retry; a refusal that a retry cannot fix is 'refused'", async () => {
  const refresh = (r: ApiResponse<unknown> | (() => never)) => safeRefresh(io(() => (typeof r === "function" ? r() : r)), 10);
  assert.equal(await refresh({ ok: false, code: "chain_unavailable", status: 503 }), "error");
  assert.equal(await refresh({ ok: false, code: "rate_limited", status: 429 }), "error");
  assert.equal(await refresh({ ok: false, error: "HTTP 500", status: 500 }), "error");
  assert.equal(await refresh({ ok: false, error: "HTTP 502", status: 502 }), "error");
  assert.equal(await refresh({ ok: false, error: "HTTP 504", status: 504 }), "error");
  assert.equal(await refresh({ ok: false, error: "Too Many Requests", status: 429 }), "error", "a proxy's limit, no code");
  assert.equal(await refresh({ ok: false, error: "HTTP 499", status: 499 }), "refused");
  assert.equal(await refresh({ ok: false, error: "Could not reach the server" }), "error");
  assert.equal(
    await refresh(() => {
      throw new TypeError("network");
    }),
    "error",
  );
  assert.equal(await refresh({ ok: false, code: "bad_min_block", status: 400 }), "refused");
  assert.equal(await refresh({ ok: false, code: "bad_request", status: 400 }), "refused");
  assert.equal(await refresh({ ok: false, code: "not_safe_owner_session", status: 403 }), "refused");
  assert.equal(await refresh({ ok: false, code: "not_safe", status: 409 }), "refused");
  assert.equal(await refresh({ ok: false, code: "SESSION_INVALID", status: 403 }), "refused", "an auth refusal the client already acted on");
  assert.equal(await refresh({ ok: false, code: "DEVICE_REMOVED", status: 401 }), "refused");
  assert.equal(await refresh({ ok: false, error: "HTTP 404", status: 404 }), "refused");
});

test("refresh: every code of the shared union has an answer, and only these two retry", () => {
  assert.deepEqual(Object.keys(REFRESH_REFUSAL_ANSWER).sort(), [...SAFE_REFRESH_REFUSALS].sort());
  assert.deepEqual(
    Object.entries(REFRESH_REFUSAL_ANSWER)
      .filter(([, v]) => v === "error")
      .map(([k]) => k)
      .sort(),
    ["chain_unavailable", "rate_limited"],
  );
  assert.ok(Object.isFrozen(REFRESH_REFUSAL_ANSWER));
});

// ── The live binding (text: client.ts imports a runes module this suite cannot run) ──

test("live: only the sponsor and the refresh reach client.ts's authPost; send and receipt never load it", () => {
  const src = readFileSync(new URL("../src/lib/api/safe-op.ts", import.meta.url), "utf8");
  assert.doesNotMatch(src, /^import[^;]*["']\.\/client\.js["']/m, "client.ts is imported on use, never at load");
  const live = src.slice(src.indexOf("export function liveSafeOpIo"));
  assert.ok(live.length > 0, "liveSafeOpIo exists");
  const body = live.slice(0, live.indexOf("\n}\n"));
  assert.match(body, /authPost:[^\n]*import\("\.\/client\.js"\)/);
  assert.doesNotMatch(body.replace(/authPost:[^\n]*/, ""), /client\.js|authPost|authGet/, "send and receipt carry no session");
});

test("live: an authenticated request's time limit reaches its fetch - the re-signed retry gets a fresh one", () => {
  const client = readFileSync(new URL("../src/lib/api/client.ts", import.meta.url), "utf8");
  const start = client.indexOf("async function authFetch<T>(");
  const send = client.slice(start, client.indexOf("\n  };\n", start));
  assert.match(send, /opts: AuthRequestOptions = \{\}/);
  assert.match(send, /const send = async \(\): Promise<ApiResponse<T>> => \{/);
  assert.match(send, /\.\.\.\(opts\.timeoutMs === undefined \? \{\} : \{ signal: AbortSignal\.timeout\(opts\.timeoutMs\) \}\),/);
  assert.match(client, /export async function authPost<T>\([^)]*opts: AuthRequestOptions = \{\},/);
});

/** `fetch` replaced for one call: what it was asked with. */
async function fetched(run: () => Promise<unknown>): Promise<{ url: string; init?: RequestInit }[]> {
  const seen: { url: string; init?: RequestInit }[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
    seen.push({ url: String(url), init });
    return new Response(JSON.stringify({ ok: true, data: null }), { status: 200 });
  }) as typeof fetch;
  try {
    await run();
  } finally {
    globalThis.fetch = real;
  }
  return seen;
}

test("live: send and receipt give up after their timeouts (an AbortSignal on the request); a plain get has none", async () => {
  const live = liveSafeOpIo();
  const [send] = await fetched(() => live.post("/api/safe-op/send", { userOpHash: HASH }, SAFE_SEND_TIMEOUT_MS));
  assert.ok(send!.url.endsWith("/api/safe-op/send"));
  assert.ok(send!.init?.signal instanceof AbortSignal);
  assert.equal(send!.init?.method, "POST");
  const [receipt] = await fetched(() => live.get(`/api/safe-op/receipt/${HASH}`, SAFE_RECEIPT_TIMEOUT_MS));
  assert.ok(receipt!.init?.signal instanceof AbortSignal);
  const [plain] = await fetched(() => get("/api/x", "https://api.example"));
  assert.equal(plain!.init?.signal, undefined, "no timeout asked, none set");
  const [timed] = await fetched(() => get("/api/x", "https://api.example", { timeoutMs: 1_000 }));
  assert.equal(timed!.url, "https://api.example/api/x");
  assert.ok(timed!.init?.signal instanceof AbortSignal);
});

test("http get: the timeout aborts a request that hangs", async () => {
  const real = globalThis.fetch;
  globalThis.fetch = ((_u: RequestInfo | URL, init?: RequestInit) =>
    new Promise((_, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason)))) as typeof fetch;
  try {
    await assert.rejects(get("/api/x", "https://api.example", { timeoutMs: 20 }), (e: unknown) => (e as Error).name === "TimeoutError");
  } finally {
    globalThis.fetch = real;
  }
});
