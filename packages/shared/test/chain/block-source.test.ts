/**
 * Which call answers "the L2 block this batch ran at", by chain (Phase 5a2).
 *
 * Arbitrum: ArbSys `arbBlockNumber()`; there Multicall3's `getBlockNumber` is the L1
 * block. Base: Multicall3's `getBlockNumber` is the L2 block, and ArbSys has no code.
 * Checked live 2026-12-04 by eth_call pinned at one block on all four chains:
 *   42161  head 530,176,821  ArbSys = head  Multicall3 = 26,558,370 (L1)
 *   421614 head 335,008,992  ArbSys = head  Multicall3 = 12,270,925 (L1)
 *   8453   head  66,079,749  ArbSys = "0x"  Multicall3 = head
 *   84532  head  67,422,433  ArbSys = "0x"  Multicall3 = head
 * Any other chain is refused: a default would order reads by the wrong block on one
 * family and drop every batch on the other.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join, relative, resolve } from "node:path";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import * as multicallModule from "../../src/chain/multicall.js";
import { MULTICALL3_ADDRESS, blockNumberCall } from "../../src/chain/multicall.js";
import { ACCOUNT_CHAIN_IDS } from "../../src/account/stack.js";
import { TICKET_LEDGER2_ADDRESSES } from "../../src/ticket/ledger2.js";

const selector = (sig: string) => `0x${bytesToHex(keccak_256(new TextEncoder().encode(sig))).slice(0, 8)}`;
const ARBSYS = { target: "0x0000000000000000000000000000000000000064", data: selector("arbBlockNumber()") };
const MULTICALL3_BLOCK = { target: MULTICALL3_ADDRESS, data: selector("getBlockNumber()") };

test("Arbitrum reads ArbSys, Base reads Multicall3's getBlockNumber", () => {
  assert.equal(ARBSYS.data, "0xa3b1b31d");
  assert.equal(MULTICALL3_BLOCK.data, "0x42cbb15c");
  assert.deepEqual(blockNumberCall(42161), ARBSYS);
  assert.deepEqual(blockNumberCall(421614), ARBSYS);
  assert.deepEqual(blockNumberCall(8453), MULTICALL3_BLOCK);
  assert.deepEqual(blockNumberCall(84532), MULTICALL3_BLOCK);
});

test("any other chain is refused, never a default", () => {
  for (const id of [1, 10, 137, 11155111, 31337, 0, -1, 42161.5, Number.NaN, 8454]) {
    assert.throws(() => blockNumberCall(id), /no block source for chain/, String(id));
  }
  for (const id of ["42161", "8453", null, undefined, 42161n]) {
    assert.throws(() => blockNumberCall(id as never), /no block source for chain/, String(id));
  }
  // The table is not an object a prototype key could be read from.
  for (const id of ["constructor", "__proto__", "toString"]) assert.throws(() => blockNumberCall(id as never));
});

test("each answer is a copy: a caller cannot change the table", () => {
  const c = blockNumberCall(8453);
  c.target = ARBSYS.target;
  c.data = ARBSYS.data;
  assert.deepEqual(blockNumberCall(8453), MULTICALL3_BLOCK);
});

test("every chain the accounts or a ledger2 deployment can be on has a block source", () => {
  for (const id of Object.values(ACCOUNT_CHAIN_IDS)) assert.doesNotThrow(() => blockNumberCall(id), String(id));
  const ledgerChains = Object.keys(TICKET_LEDGER2_ADDRESSES).map(Number);
  assert.ok(ledgerChains.length > 0);
  for (const id of ledgerChains) assert.doesNotThrow(() => blockNumberCall(id), String(id));
});

test("ArbSys is not exported: a block read cannot skip the table", () => {
  const names = Object.keys(multicallModule);
  for (const n of ["ARBSYS_ADDRESS", "ARB_BLOCK_NUMBER"]) assert.ok(!names.includes(n), n);
  const arbSys = (v: unknown): boolean =>
    typeof v === "string"
      ? v.toLowerCase().includes("a3b1b31d") || /^0x0{38}64$/i.test(v)
      : typeof v === "object" && v !== null && Object.values(v).some(arbSys);
  for (const [name, v] of Object.entries(multicallModule)) assert.ok(!arbSys(v), `${name} carries ArbSys`);
});

// ── Source ratchet, both directions ─────────────────────────────────────────
// A block call is taken from this table, never written out. ArbSys off Arbitrum fails
// dead (every batch dropped); Multicall3's getBlockNumber on Arbitrum fails WRONG (the L1
// block orders the reads). Allowed besides the table: the Kernel owner read (ArbSys,
// deleted with the Kernel stack in 5e) and the Safe reads (Multicall3, Base only by
// construction: SAFE_ACCOUNT_CHAIN_ID).

const ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
const SRC_ROOTS = ["packages/shared/src", "packages/seatmap/src", "packages/embed/src", "apps/web/src", "apps/server/src", "apps/server/scripts"];
const TABLE = "packages/shared/src/chain/multicall.ts";
const RULES: { what: string; patterns: RegExp[]; allowed: Set<string> }[] = [
  {
    what: "ArbSys",
    patterns: [/0x0{38}64(?![0-9a-f])/i, /a3b1b31d/i, /arbBlockNumber/],
    allowed: new Set([
      TABLE,
      "apps/server/src/lib/auth/kernel-owner.ts", // Kernel-only, deleted in 5e
      "apps/server/src/lib/auth/kernel-owner-ordering.ts", // Kernel-only, deleted in 5e
    ]),
  },
  {
    what: "Multicall3 getBlockNumber",
    patterns: [/42cbb15c/i],
    allowed: new Set([
      TABLE,
      "packages/shared/src/safe/owner-read.ts", // Base only
      "packages/shared/src/safe/account-state.ts", // Base only
      "apps/web/src/lib/auth/safe-selfpay-transport.ts", // Base only
    ]),
  },
];

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (/\.(ts|mts|svelte|js|mjs|cjs)$/.test(name)) out.push(full);
  }
  return out;
}

function blockCallOffences(roots: readonly string[] = SRC_ROOTS): { files: number; offences: string[] } {
  const all = roots.flatMap((r) => walk(resolve(ROOT, r)));
  const offences: string[] = [];
  for (const full of all) {
    const rel = relative(ROOT, full).split("\\").join("/");
    const text = readFileSync(full, "utf-8");
    for (const { what, patterns, allowed } of RULES) {
      if (allowed.has(rel)) continue;
      for (const re of patterns) if (re.test(text)) offences.push(`${rel}: ${what} ${re}`);
    }
  }
  return { files: all.length, offences };
}

test("no source writes out a block call outside the block-source table", () => {
  const { files, offences } = blockCallOffences();
  assert.ok(files > 500, `the walk found only ${files} files`);
  assert.deepEqual(offences, []);
});

test("the ratchet sees what it forbids (each allowed file would fail it)", () => {
  for (const { what, patterns, allowed } of RULES) {
    for (const rel of allowed) {
      const text = readFileSync(resolve(ROOT, rel), "utf-8");
      assert.ok(patterns.some((re) => re.test(text)), `${rel} no longer names ${what}: drop it from that rule's allowed list`);
    }
  }
});
