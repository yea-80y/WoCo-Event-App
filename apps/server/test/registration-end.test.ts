/**
 * The sales end a registration sends. On ledger v3 it is the organiser's own date or a refusal:
 * the ledger takes any future value there, and nothing can bring a wrong one back.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { MAX_REGISTRATION_END_SECS } from "@woco/shared/ticket/ledger-traits";
import { registrationEnd } from "../src/lib/event/registration-end.js";

const CHAIN_NOW = 1_900_000_000;
/** The server's own clock, a day off the chain's: which one is judged against shows. */
const SERVER_NOW = CHAIN_NOW + 86_400;
const deps = { chainTimeMs: async () => CHAIN_NOW * 1000, now: () => SERVER_NOW * 1000 };
const V3 = { version: "ledger3" as const, chainId: 8453 };
const iso = (ts: number) => new Date(ts * 1000).toISOString();

test("v3 sends the organiser's own end, to the second", async () => {
  const end = CHAIN_NOW + 3 * 86_400;
  assert.deepEqual(await registrationEnd(V3, iso(end), deps), { ok: true, endTs: end });
});

test("v3 judges 'over' on the chain's clock, not the server's: a second ahead is allowed, now is not", async () => {
  assert.deepEqual(await registrationEnd(V3, iso(CHAIN_NOW + 1), deps), { ok: true, endTs: CHAIN_NOW + 1 });
  assert.deepEqual(await registrationEnd(V3, iso(CHAIN_NOW), deps), { ok: false, reason: "over" });
  assert.deepEqual(await registrationEnd(V3, "2001-01-01T00:00:00Z", deps), { ok: false, reason: "over" });
});

test("v3 refuses an end past what the ledger would ever extend to, instead of clamping it", async () => {
  const limit = CHAIN_NOW + MAX_REGISTRATION_END_SECS;
  assert.deepEqual(await registrationEnd(V3, iso(limit), deps), { ok: true, endTs: limit });
  assert.deepEqual(await registrationEnd(V3, iso(limit + 1), deps), { ok: false, reason: "too_far" });
  // Milliseconds read as seconds: the year 62,000, which v3 would register for good.
  assert.deepEqual(await registrationEnd(V3, iso((CHAIN_NOW + 86_400) * 1000), deps), { ok: false, reason: "too_far" });
});

test("v3 refuses a date it cannot read, and a clock it cannot read", async () => {
  for (const bad of ["", "next friday", "NaN"]) {
    assert.deepEqual(await registrationEnd(V3, bad, deps), { ok: false, reason: "invalid" }, bad);
  }
  const end = iso(CHAIN_NOW + 86_400);
  const down = { ...deps, chainTimeMs: async (): Promise<number> => { throw new Error("rpc down"); } };
  assert.deepEqual(await registrationEnd(V3, end, down), { ok: false, reason: "unavailable" });
  for (const t of [NaN, 0]) {
    assert.deepEqual(await registrationEnd(V3, end, { ...deps, chainTimeMs: async () => t }), { ok: false, reason: "unavailable" });
  }
});

test("before v3 a passed end is still raised to an hour from now, with no chain read", async () => {
  const noChain = { ...deps, chainTimeMs: async (): Promise<number> => assert.fail("read the chain's clock") };
  for (const version of ["v1", "v2", "ledger", "ledger2"] as const) {
    const c = { version, chainId: 42161 };
    assert.deepEqual(await registrationEnd(c, "2001-01-01T00:00:00Z", noChain), { ok: true, endTs: SERVER_NOW + 3600 }, version);
    const end = SERVER_NOW + 5 * 86_400;
    assert.deepEqual(await registrationEnd(c, iso(end), noChain), { ok: true, endTs: end }, version);
  }
});
