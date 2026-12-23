/**
 * The proof behind calling a ticket move off. Wrong once, and the only copy of a live
 * ticket is deleted: so every read must name one block, and "not yet" must win every doubt.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { reissueNeverLanded } from "../src/lib/chain/event-contract-ledger.js";

const OWNER = "0x" + "a1".repeat(20), NEW = "0x" + "b2".repeat(20), S1 = "0x" + "51".repeat(20), S2 = "0x" + "52".repeat(20);
const word = (a: string) => "0x" + a.slice(2).padStart(64, "0");

/** A chain on which S1's nonce 7 is spent at block 100; `moves`: whether by our own transaction. */
function node(o: { head: number; moves?: boolean; s2?: number }) {
  const tags: unknown[] = [];
  return {
    tags,
    async getBlockNumber() { return o.head; },
    async getTransactionCount(a: string, tag: number) { tags.push(tag); return a === S2 ? (o.s2 ?? 0) : tag >= 100 ? 8 : 7; },
    async call(tx: { data: string; blockTag: number }) {
      tags.push(tx.blockTag);
      assert.equal(tx.data.slice(0, 10), "0x17e7f2ff", "slotOwner(bytes32,uint256)");
      return word(o.moves && tx.blockTag >= 100 ? NEW : OWNER);
    },
  };
}
const ask = (n: ReturnType<typeof node>, txs = [{ nonce: 7, from: S1 }]) =>
  reissueNeverLanded({ onChainEventId: "0x" + "ab".repeat(32), slot: 3, owner: OWNER, contract: "0x" + "c1".repeat(20), chainId: 1, txs }, n as never);

test("the nonce went to another transaction and the slot never moved: proven", async () => {
  const n = node({ head: 101 });
  assert.equal(await ask(n), true);
  assert.deepEqual(new Set(n.tags), new Set([101]), "every read names the same block");
});

test("the transaction landed, or the node is still behind it: never proven", async () => {
  assert.equal(await ask(node({ head: 101, moves: true })), false);
  assert.equal(await ask(node({ head: 99, moves: true })), false, "a lagging node still shows the old owner, and the old nonce with it");
});

test("each transaction is judged by the wallet that signed it", async () => {
  const txs = [{ nonce: 7, from: S1 }, { nonce: 2, from: S2 }];
  assert.equal(await ask(node({ head: 101, s2: 2 }), txs), false);
  assert.equal(await ask(node({ head: 101, s2: 3 }), txs), true);
});

test("nothing was ever signed: the owner alone decides", async () => {
  assert.equal(await ask(node({ head: 5 }), []), true);
});
