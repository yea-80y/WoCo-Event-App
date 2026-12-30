/**
 * May a sale start, by what the chain holds (`lib/event/sale-end.ts`): version 3 never charges on an end
 * it does not know; every earlier version answers as it always has.
 */
import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { EventContractTarget, EventContractVersion } from "../src/lib/chain/event-contract.js";
import { REMEMBERED_END_MARGIN_MS, SALE_END_MARGIN_MS, readSaleEnd, type SaleEndDeps } from "../src/lib/event/sale-end.js";
import { _resetChainEndMemoForTests, chainEventEndMsAt, lastKnownChainEndMs, rememberChainEnd } from "../src/lib/event/end-date-guard.js";

const NOW = 1_800_000_000_000;
const ID = "0x" + "e1".repeat(32);
const on = (version: EventContractVersion): EventContractTarget => ({ chainId: 8453, address: "0x" + "3f".repeat(20), version });
const down = async (): Promise<never> => { throw new Error("no node"); };
const ask = (version: EventContractVersion, deps: Partial<SaleEndDeps>) =>
  readSaleEnd(on(version), ID, { status: down, endMs: down, lastKnownEndMs: lastKnownChainEndMs, now: () => NOW, ...deps });
const status = (endMs: number, cancelled = false) => ({ status: async () => ({ endMs, cancelled }) });
beforeEach(() => _resetChainEndMemoForTests());

test("version 3, the end read: a sale needs a few minutes before it, version 2 none", async () => {
  const at = async (v: EventContractVersion, endMs: number) => (await ask(v, status(endMs))).kind;
  assert.equal(await at("ledger3", NOW + SALE_END_MARGIN_MS + 1), "open");
  assert.equal(await at("ledger3", NOW + SALE_END_MARGIN_MS), "ended");
  assert.equal(await at("ledger2", NOW + 1), "open");
  assert.equal(await at("ledger2", NOW), "ended");
  assert.deepEqual(await ask("ledger3", status(NOW - 5)), { kind: "ended", endMs: NOW - 5 });
});

test("cancelled on chain sells nothing, whatever its end", async () => {
  for (const v of ["ledger2", "ledger3"] as const) assert.equal((await ask(v, status(NOW + 9e9, true))).kind, "cancelled");
});

test("version 3, the end not readable: only on one read before that is well ahead", async () => {
  assert.equal((await ask("ledger3", {})).kind, "unknown", "never read here");
  const known = async (endMs: number) => { rememberChainEnd(on("ledger3"), ID, endMs, 0); return (await ask("ledger3", {})).kind; };
  assert.equal(await known(NOW + REMEMBERED_END_MARGIN_MS + 1), "open");
  assert.equal(await known(NOW + REMEMBERED_END_MARGIN_MS), "unknown");
  assert.equal(await known(NOW - 1), "unknown", "it may have been moved later since: not 'ended'");
  assert.ok(REMEMBERED_END_MARGIN_MS >= 30 * 60_000, "as long as Stripe's shortest payment page");
});

test("version 3 does not sell for a registration the chain does not have", async () => {
  assert.equal((await ask("ledger3", { status: async () => null })).kind, "unknown");
});

test("earlier versions: a failed read, or no record, lets the sale go on as before", async () => {
  for (const v of ["v2", "ledger", "ledger2"] as const) {
    assert.equal((await ask(v, {})).kind, "open", v);
    assert.equal((await ask(v, { status: async () => null, endMs: async () => null })).kind, "open", v);
  }
  assert.equal((await ask("ledger", { endMs: async () => NOW })).kind, "ended");
  assert.equal((await ask("ledger", { endMs: async () => NOW + 1 })).kind, "open");
});

test("an end read fresh is the one gone by later, and a movable one is still read again after a minute", async () => {
  rememberChainEnd(on("ledger3"), ID.toUpperCase().replace("0X", "0x"), 5_000_000, 0);
  assert.equal(lastKnownChainEndMs(on("ledger3"), ID), 5_000_000);
  let reads = 0;
  const read = async () => (reads++, 6_000);
  await chainEventEndMsAt(on("ledger3"), ID, read as never, 59_000);
  assert.equal(reads, 0);
  await chainEventEndMsAt(on("ledger3"), ID, read as never, 61_000);
  assert.equal(reads, 1);
});

test("create-checkout asks before it charges, and refuses each answer but open", () => {
  const src = readFileSync(new URL("../src/routes/stripe.ts", import.meta.url), "utf-8");
  const at = src.indexOf("await readSaleEnd(");
  assert.ok(at > 0 && at < src.indexOf("checkSponsorCanMint(mintTarget") && at < src.indexOf("openHeldSession("));
  const block = src.slice(at, src.indexOf("One contract read serves", at));
  for (const [kind, code] of [["cancelled", 409], ["unknown", 503], ["ended", 409]] as const) {
    assert.match(block, new RegExp(`saleEnd\\.kind === "${kind}"[\\s\\S]*?${code}\\b`), kind);
  }
});

test("a failed read is logged without the node's address, which holds its key", async (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  const refused = Object.assign(new Error("server response 403 (requestUrl=\"https://node.example/v2/K3Y\")"), {
    code: "SERVER_ERROR", shortMessage: "server response 403", info: { requestUrl: "https://node.example/v2/K3Y" },
  });
  await ask("ledger3", { status: async () => { throw refused; } });
  assert.deepEqual(warn.mock.calls.map((c) => c.arguments), [["[sale-end] chain-end read failed:", "server response 403"]]);
});
