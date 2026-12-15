/**
 * The seat hold's chain read (seating/seat-reads.ts `readSeatChain`): one Multicall3
 * batch whose block comes from the ledger's own chain (5a2) - ArbSys on Arbitrum,
 * Multicall3's `getBlockNumber` on Base - and nothing sent for a chain with no block source.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readSeatChain } from "../src/lib/seating/seat-reads.js";

const LEDGER = `0x${"5c".repeat(20)}`;
const EVENT = `0x${"7e".repeat(32)}`;
const ARBSYS = "0x0000000000000000000000000000000000000064";
const MULTICALL3 = "0xca11bde05977b3631167028862be2a173976ca11";
const w = (n: bigint | number) => BigInt(n).toString(16).padStart(64, "0");

/** The (target, calldata) pairs inside aggregate3 calldata. */
function calls(data: string): { target: string; data: string }[] {
  const b = Buffer.from(data.slice(10), "hex");
  const u = (at: number) => Number(b.readBigUInt64BE(at + 24));
  const base = u(0) + 32;
  return Array.from({ length: u(u(0)) }, (_, i) => {
    const t = base + u(base + 32 * i);
    const at = t + u(t + 64);
    return { target: `0x${b.subarray(t + 12, t + 32).toString("hex")}`, data: `0x${b.subarray(at + 32, at + 32 + u(at)).toString("hex")}` };
  });
}

/** A chain answering like the real ones: ArbSys only on Arbitrum, Multicall3's L1 block there. */
function rpc(chainId: number, block: bigint, seen: { target: string; data: string }[][]) {
  const arbitrum = chainId === 42161;
  return (async (_url: string, init: RequestInit) => {
    const cs = calls(JSON.parse(String(init.body)).params[0].data);
    seen.push(cs);
    const answers = cs.map((c) => {
      if (c.target === ARBSYS) return arbitrum && c.data === "0xa3b1b31d" ? w(block) : "";
      if (c.target === MULTICALL3 && c.data === "0x42cbb15c") return w(arbitrum ? block / 20n : block);
      if (c.target === MULTICALL3) return w(1_800_000_000); // getCurrentBlockTimestamp
      const sel = c.data.slice(2, 10);
      if (sel === "8c172fa2") return w(100) + w(3) + w(0) + "44".repeat(32);
      if (sel === "4b0ecb30") return w(2_000_000_000) + w(0);
      return w(sel === "b2db691d" ? 1 : 5);
    });
    const tuples = answers.map((a) => w(1) + w(0x40) + w(a.length / 2) + a.padEnd(Math.ceil(a.length / 64) * 64, "0"));
    let off = 32 * tuples.length;
    const offs = tuples.map((t) => { const o = w(off); off += t.length / 2; return o; });
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: `0x${w(0x20)}${w(tuples.length)}${offs.join("")}${tuples.join("")}` }));
  }) as unknown as typeof fetch;
}

test("Arbitrum: the block from ArbSys, as before", async () => {
  const seen: { target: string; data: string }[][] = [];
  const r = await readSeatChain({ chainId: 42161, address: LEDGER }, EVENT, [7], rpc(42161, 530_176_821n, seen));
  assert.equal(r.block, 530_176_821n);
  assert.deepEqual(seen[0][0], { target: ARBSYS, data: "0xa3b1b31d" });
  assert.equal(r.event?.nextSlot, 3n);
});

test("Base: the block from Multicall3's getBlockNumber, the same views after it", async () => {
  const seen: { target: string; data: string }[][] = [];
  const r = await readSeatChain({ chainId: 8453, address: LEDGER }, EVENT, [7], rpc(8453, 66_079_749n, seen));
  assert.equal(r.block, 66_079_749n);
  assert.deepEqual(seen[0][0], { target: MULTICALL3, data: "0x42cbb15c" });
  assert.equal(r.event?.nextSlot, 3n);
  assert.deepEqual([...r.nonces], [[7, 5n]]);
});

test("a chain with no block source: refused before anything is sent", async () => {
  const seen: { target: string; data: string }[][] = [];
  await assert.rejects(readSeatChain({ chainId: 1, address: LEDGER }, EVENT, [7], rpc(1, 1n, seen)), /no block source for chain 1/);
  assert.equal(seen.length, 0);
});
