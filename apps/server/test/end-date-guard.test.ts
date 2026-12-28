/**
 * Chain-end guard (#294).
 *
 * Properties pinned: the immutable chain end is read ONCE and memoized (the
 * sale-time backstop must cost zero RPCs after warm-up); an EXTENSION past any
 * registered series' chain end refuses with the organiser-facing message; an
 * unverifiable chain refuses the extension rather than allowing it.
 */

import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import {
  chainEventEndMs,
  checkEndDateExtension,
  END_DATE_PAST_SALES_CLOSE,
  _resetChainEndMemoForTests,
} from "../src/lib/event/end-date-guard.js";

const CHAIN = 421614;
const END_SEC = 1_900_000_000;

beforeEach(() => _resetChainEndMemoForTests());

function reader(ends: Record<string, number | null>, calls: string[] = []) {
  return async (id: string) => {
    calls.push(id);
    if (!(id in ends)) throw new Error("rpc down");
    return ends[id];
  };
}

test("the chain end is memoized — the second read costs no RPC", async () => {
  const calls: string[] = [];
  const read = reader({ "0xa": END_SEC }, calls);
  assert.equal(await chainEventEndMs("0xa", CHAIN, read), END_SEC * 1000);
  assert.equal(await chainEventEndMs("0xa", CHAIN, read), END_SEC * 1000);
  assert.equal(calls.length, 1);
});

test("EventNotFound is NOT pinned — a later read may answer", async () => {
  const calls: string[] = [];
  const read = reader({ "0xb": null }, calls);
  assert.equal(await chainEventEndMs("0xb", CHAIN, read), null);
  assert.equal(await chainEventEndMs("0xb", CHAIN, read), null);
  assert.equal(calls.length, 2);
});

test("no registered series — nothing to diverge from, extension allowed", async () => {
  const v = await checkEndDateExtension({
    series: [{}, {}],
    newEndMs: Number.MAX_SAFE_INTEGER,
    chainId: CHAIN,
    read: reader({}),
  });
  assert.deepEqual(v, { ok: true });
});

test("an extension past the earliest registered chain end refuses, with the stable message prefix", async () => {
  const v = await checkEndDateExtension({
    series: [{ onChainEventId: "0xa" }, { onChainEventId: "0xlater" }],
    newEndMs: END_SEC * 1000 + 1,
    chainId: CHAIN,
    read: reader({ "0xa": END_SEC, "0xlater": END_SEC + 9999 }),
  });
  assert.equal(v.ok, false);
  assert.ok(!v.ok && v.error.startsWith(END_DATE_PAST_SALES_CLOSE));
});

test("an extension at or under every chain end is allowed", async () => {
  const v = await checkEndDateExtension({
    series: [{ onChainEventId: "0xa" }],
    newEndMs: END_SEC * 1000,
    chainId: CHAIN,
    read: reader({ "0xa": END_SEC }),
  });
  assert.deepEqual(v, { ok: true });
});

test("an unreadable chain refuses the extension — never allows unverifiable", async () => {
  const v = await checkEndDateExtension({
    series: [{ onChainEventId: "0xdead" }],
    newEndMs: 1,
    chainId: CHAIN,
    read: reader({}),
  });
  assert.equal(v.ok, false);
  assert.ok(!v.ok && v.error.startsWith("Could not verify when ticket sales close"));
});

// ── #563: the money path reads the end on the contract the registration lives on ──

test("chainEventEndMsAt reads the RECORDED contract and memoizes per contract", async () => {
  const { chainEventEndMsAt } = await import("../src/lib/event/end-date-guard.js");
  const A = { chainId: CHAIN, address: "0x" + "0a".repeat(20), version: "v2" as const };
  const B = { chainId: CHAIN, address: "0x" + "0b".repeat(20), version: "ledger" as const };
  const asked: string[] = [];
  const read = async (t: { address: string }, id: string) => {
    asked.push(`${t.address}:${id}`);
    return t.address === A.address ? END_SEC : END_SEC + 100;
  };
  // Same id on two contracts: V2 ids are not domain-separated by contract.
  assert.equal(await chainEventEndMsAt(A, "0xsame", read), END_SEC * 1000);
  assert.equal(await chainEventEndMsAt(B, "0xsame", read), (END_SEC + 100) * 1000);
  assert.equal(await chainEventEndMsAt(A, "0xsame", read), END_SEC * 1000);
  assert.deepEqual(asked, [`${A.address}:0xsame`, `${B.address}:0xsame`], "one read per contract, then memo");
});
