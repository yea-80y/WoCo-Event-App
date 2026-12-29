/**
 * The env-side chains are bound to the accounts' chain at boot (Phase 5, Fable consult 12-03,
 * answer 1). `ACCOUNT_CHAIN_ID` is derived from the selector; the names' chain and the events
 * contract's chain come from env, so a build on one stack cannot boot on the other's env.
 *
 *  - SUB_ENS_CHAIN_ID (or its shared default) off the accounts' chain refuses to start: a holder
 *    proves control of a name with an account that exists on one chain only.
 *  - on the Safe stack, a names address override other than the compiled holder pins refuses too.
 *  - ledger2 off the accounts' chain refuses (an organiser account signs for its ledger).
 *  - the key-ring anchor's viem chain comes from a table that throws, never a testnet fallback.
 */

import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ACCOUNT_CHAIN_ID, ACCOUNT_STACK } from "@woco/shared/account/stack";
import { SUB_ENS_DEFAULT_CHAIN_ID, SUB_ENS_DEPLOYMENTS } from "@woco/shared";
import { SAFE_HOLDER_PINS } from "@woco/shared/safe/message";

process.env.ALLOWED_HOSTS ??= "test.woco.local";
const { assertAccountChainConfig, assertSafeNamesPins } = await import("../src/lib/chain/account-chain.js");
const { ticketLedger2Address } = await import("@woco/shared/ticket/ledger2");
const { assertEventContractConfig } = await import("../src/lib/chain/event-contract.js");
const { anchorViemChain } = await import("../src/lib/keyring/current-ring.js");

const saved = { ...process.env };
afterEach(() => {
  for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
  Object.assign(process.env, saved);
});

test("the names' default chain is the accounts' chain (the flip PR must move both)", () => {
  assert.equal(SUB_ENS_DEFAULT_CHAIN_ID, ACCOUNT_CHAIN_ID);
});

test("SUB_ENS_CHAIN_ID unset = the shared default = the accounts' chain: boots", () => {
  delete process.env.SUB_ENS_CHAIN_ID;
  assert.doesNotThrow(() => assertAccountChainConfig());
  process.env.SUB_ENS_CHAIN_ID = String(ACCOUNT_CHAIN_ID);
  assert.doesNotThrow(() => assertAccountChainConfig());
});

test("SUB_ENS_CHAIN_ID on another chain, or not a number, refuses to start", () => {
  // The last three are the accounts' chain to `Number()`: only plain decimal digits are a chain id here.
  const id = ACCOUNT_CHAIN_ID;
  for (const v of ["421614", id === 8453 ? "42161" : "8453", "", "base", "42161x", `0x${id.toString(16)}`, `${id}.0`, `${id}e0`]) {
    process.env.SUB_ENS_CHAIN_ID = v;
    assert.throws(() => assertAccountChainConfig(), /SUB_ENS_CHAIN_ID/, `value ${JSON.stringify(v)}`);
  }
});

test("Safe build: a names address override other than the compiled pins refuses to start (5b4b-2 names)", () => {
  assert.doesNotThrow(() => assertSafeNamesPins({}));
  // The pins themselves, in any case or with stray whitespace, are the same contract.
  assert.doesNotThrow(() =>
    assertSafeNamesPins({
      SUB_ENS_REGISTRY_ADDRESS: ` ${SAFE_HOLDER_PINS.registry.toLowerCase()} `,
      SUB_ENS_REGISTRAR_ADDRESS: SAFE_HOLDER_PINS.registrar.toUpperCase().replace("0X", "0x"),
    }),
  );
  // The Kernel env's Arbitrum pair (what production sets today), an empty value, a swap.
  const arb = SUB_ENS_DEPLOYMENTS[42161];
  for (const [name, v] of [
    ["SUB_ENS_REGISTRY_ADDRESS", arb.registry],
    ["SUB_ENS_REGISTRAR_ADDRESS", arb.registrar],
    ["SUB_ENS_REGISTRY_ADDRESS", ""],
    ["SUB_ENS_REGISTRAR_ADDRESS", SAFE_HOLDER_PINS.registry],
    ["SUB_ENS_REGISTRY_ADDRESS", SAFE_HOLDER_PINS.registrar],
  ] as const) {
    assert.throws(() => assertSafeNamesPins({ [name]: v }), new RegExp(name), `${name}=${v}`);
  }
});

test("Safe build: the gateway's cutover list may name only the pinned registry (Fable 12-07)", () => {
  const pinned = SAFE_HOLDER_PINS.registry;
  for (const v of [pinned, ` ${pinned.toLowerCase()} `, `${pinned},${pinned.toLowerCase()},`]) {
    assert.doesNotThrow(() => assertSafeNamesPins({ ENS_GATEWAY_REGISTRY_ADDRESSES: v }), v);
  }
  const arb = SUB_ENS_DEPLOYMENTS[42161].registry;
  for (const v of [arb, `${pinned},${arb}`, `${arb},${pinned}`, "", " , ", SAFE_HOLDER_PINS.registrar]) {
    assert.throws(() => assertSafeNamesPins({ ENS_GATEWAY_REGISTRY_ADDRESSES: v }), /ENS_GATEWAY_REGISTRY_ADDRESSES/, JSON.stringify(v));
  }
});

test("the Safe pin check runs at boot exactly when the build is the Safe stack", () => {
  const src = readFileSync(new URL("../src/lib/chain/account-chain.ts", import.meta.url), "utf8");
  const body = src.slice(src.indexOf("export function assertAccountChainConfig"), src.indexOf("\n}\n", src.indexOf("export function assertAccountChainConfig")));
  assert.ok(body.endsWith('  if (ACCOUNT_STACK === "safe") assertSafeNamesPins(process.env);'), "the last step, after the chain check");
  // An unset SUB_ENS_CHAIN_ID (the shared default) is exactly the Safe env that still carries the
  // Arbitrum addresses: no way out of the function may skip the pin check.
  assert.ok(!/\breturn\b/.test(body), "no early return before it");
  // Kernel today: the live env's Arbitrum overrides boot.
  if (ACCOUNT_STACK === "kernel") {
    process.env.SUB_ENS_REGISTRY_ADDRESS = SUB_ENS_DEPLOYMENTS[42161].registry;
    process.env.SUB_ENS_REGISTRAR_ADDRESS = SUB_ENS_DEPLOYMENTS[42161].registrar;
    assert.doesNotThrow(() => assertAccountChainConfig());
  }
});

test("ledger2 on a chain that is not the accounts' chain refuses to start", () => {
  const other = ACCOUNT_CHAIN_ID === 8453 ? 42161 : 8453;
  process.env.WOCO_EVENT_CHAIN_ID = String(other);
  process.env[`WOCO_EVENT_VERSION_${other}`] = "ledger2";
  process.env[`WOCO_EVENT_ADDRESS_LEDGER2_${other}`] = "0x" + "12".repeat(20);
  assert.throws(() => assertEventContractConfig(), new RegExp(`accounts live on chain ${ACCOUNT_CHAIN_ID}`));
});

test("a ledger address that disagrees with the shared table refuses to boot, whichever version is selected", () => {
  const shared = ticketLedger2Address(ACCOUNT_CHAIN_ID)!;
  const other = "0x" + "12".repeat(20);
  process.env.WOCO_EVENT_CHAIN_ID = String(ACCOUNT_CHAIN_ID);
  process.env[`WOCO_EVENT_VERSION_${ACCOUNT_CHAIN_ID}`] = "ledger2";
  const names = { ledger2: `WOCO_EVENT_ADDRESS_LEDGER2_${ACCOUNT_CHAIN_ID}`, ledger3: `WOCO_EVENT_ADDRESS_LEDGER3_${ACCOUNT_CHAIN_ID}` };
  const boot = (env: Partial<Record<keyof typeof names, string>>) => {
    for (const v of ["ledger2", "ledger3"] as const) {
      if (env[v] === undefined) delete process.env[names[v]];
      else process.env[names[v]] = env[v];
    }
    assertEventContractConfig();
  };
  assert.doesNotThrow(() => boot({}));
  assert.doesNotThrow(() => boot({ ledger2: shared.toUpperCase().replace("0X", "0x") }), "the same address, spelt out");
  assert.throws(() => boot({ ledger2: other }), /disagrees with the shared table/);
  assert.throws(() => boot({ ledger3: shared }), /disagrees with the shared table/, "version 3's name on version 2's contract");
  assert.doesNotThrow(() => boot({ ledger3: other }));
});

test("version 3 on a chain the accounts do not live on refuses to boot too", () => {
  const elsewhere = ACCOUNT_CHAIN_ID === 8453 ? 42161 : 8453;
  process.env.WOCO_EVENT_CHAIN_ID = String(elsewhere);
  process.env[`WOCO_EVENT_VERSION_${elsewhere}`] = "ledger3";
  assert.throws(() => assertEventContractConfig(), new RegExp(`accounts live on chain ${ACCOUNT_CHAIN_ID}`));
});

test("the anchor's chain is a table: Arbitrum One and Base only, anything else throws", () => {
  assert.equal(anchorViemChain(42161).id, 42161);
  assert.equal(anchorViemChain(8453).id, 8453);
  for (const id of [421614, 84532, 1, 0]) assert.throws(() => anchorViemChain(id), /not an accounts' chain/);
});
