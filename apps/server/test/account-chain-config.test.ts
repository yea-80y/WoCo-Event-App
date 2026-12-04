/**
 * The env-side chains are bound to the accounts' chain at boot (Phase 5, Fable consult 12-03,
 * answer 1). `ACCOUNT_CHAIN_ID` is derived from the selector; the names' chain and the events
 * contract's chain come from env, so a build on one stack cannot boot on the other's env.
 *
 *  - SUB_ENS_CHAIN_ID (or its shared default) off the accounts' chain refuses to start: a holder
 *    proves control of a name with an account that exists on one chain only.
 *  - ledger2 off the accounts' chain refuses (an organiser account signs for its ledger).
 *  - the key-ring anchor's viem chain comes from a table that throws, never a testnet fallback.
 */

import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { ACCOUNT_CHAIN_ID } from "@woco/shared/account/stack";
import { SUB_ENS_DEFAULT_CHAIN_ID } from "@woco/shared";

process.env.ALLOWED_HOSTS ??= "test.woco.local";
const { assertAccountChainConfig } = await import("../src/lib/chain/account-chain.js");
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

test("ledger2 on a chain that is not the accounts' chain refuses to start", () => {
  const other = ACCOUNT_CHAIN_ID === 8453 ? 42161 : 8453;
  process.env.WOCO_EVENT_CHAIN_ID = String(other);
  process.env[`WOCO_EVENT_VERSION_${other}`] = "ledger2";
  process.env[`WOCO_EVENT_ADDRESS_LEDGER2_${other}`] = "0x" + "12".repeat(20);
  assert.throws(() => assertEventContractConfig(), new RegExp(`accounts live on chain ${ACCOUNT_CHAIN_ID}`));
});

test("the anchor's chain is a table: Arbitrum One and Base only, anything else throws", () => {
  assert.equal(anchorViemChain(42161).id, 42161);
  assert.equal(anchorViemChain(8453).id, 8453);
  for (const id of [421614, 84532, 1, 0]) assert.throws(() => anchorViemChain(id), /not an accounts' chain/);
});
