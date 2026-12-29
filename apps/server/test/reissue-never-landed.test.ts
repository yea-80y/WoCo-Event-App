/**
 * The proof behind calling a ticket move off. Wrong once, and the only copy of a live
 * ticket is deleted: so every read must name one block, and "not yet" must win every doubt.
 */
import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { Interface } from "ethers";
import { reissueNeverLanded } from "../src/lib/chain/event-contract-ledger.js";
import { forgetPassed } from "../src/lib/chain/mint-proof.js";

beforeEach(forgetPassed);

const OWNER = "0x" + "a1".repeat(20), NEW = "0x" + "b2".repeat(20), S1 = "0x" + "51".repeat(20), S2 = "0x" + "52".repeat(20);
const word = (a: string) => "0x" + a.slice(2).padStart(64, "0");

const HASH = (n: number) => "0x" + n.toString(16).padStart(64, "0");

/** A chain on which S1's nonce 7 is spent at block 100; `moves`: whether by our own transaction. */
const MC = new Interface(["function aggregate3((address target, bool allowFailure, bytes callData)[] calls) payable returns ((bool success, bytes returnData)[])"]);
function node(o: { head: number; moves?: boolean; s2?: number; answersAt?: number }) {
  const blocks: unknown[] = [];
  const at = (ref: unknown) => {
    blocks.push(ref);
    assert.deepEqual(ref, { blockHash: HASH(o.head), requireCanonical: true });
    return o.head;
  };
  const rpc = async (method: string, p: any[]) => {
    if (method === "eth_getBlockByNumber") return { hash: HASH(o.head), number: "0x" + o.head.toString(16), timestamp: "0x" + Math.floor(Date.now() / 1000 + 7).toString(16) };
    if (method === "eth_getTransactionCount") return "0x" + (at(p[1]) >= 100 ? (p[0] === S2 ? (o.s2 ?? 0) : 8) : 7).toString(16);
    assert.equal(method, "eth_call");
    const block = at(p[1]), [calls] = MC.decodeFunctionData("aggregate3", p[0].data);
    assert.equal(calls[1].callData.slice(0, 10), "0x17e7f2ff", "slotOwner(bytes32,uint256)");
    const ran = HASH(o.answersAt ?? block), owner = word(o.moves && block >= 100 && !o.answersAt ? NEW : OWNER);
    return MC.encodeFunctionResult("aggregate3", [[ran, owner].map((returnData) => ({ success: true, returnData }))]);
  };
  return { blocks, rpc };
}
const ask = (n: ReturnType<typeof node>, txs = [{ nonce: 7, from: S1 }]) =>
  reissueNeverLanded({ onChainEventId: "0x" + "ab".repeat(32), slot: 3, owner: OWNER, contract: "0x" + "c1".repeat(20), chainId: 42161, txs }, n.rpc);

test("the nonce went to another transaction and the slot never moved: proven", async () => {
  const n = node({ head: 101 });
  assert.equal(await ask(n), true);
  assert.ok(n.blocks.length >= 2, "both reads name the block, by its hash");
});

test("the transaction landed, or the node is still behind it: never proven", async () => {
  assert.equal(await ask(node({ head: 101, moves: true })), false);
  assert.equal(await ask(node({ head: 99, moves: true })), false, "a lagging node still shows the old owner, and the old nonce with it");
});

test("the number may come from a node ahead: only a block later than it was first seen decides", async () => {
  const began = Date.now();
  let head = 99, stamp = began + 4_000;
  const rpc = async (method: string, p: any[]) => {
    if (method === "eth_getBlockByNumber") return { hash: HASH(head), number: "0x" + head.toString(16), timestamp: "0x" + Math.floor(stamp / 1000).toString(16) };
    if (method === "eth_getTransactionCount") return "0x8";
    const block = Number(BigInt(p[1].blockHash));
    return MC.encodeFunctionResult("aggregate3", [[HASH(block), word(block >= 100 ? NEW : OWNER)].map((returnData) => ({ success: true, returnData }))]);
  };
  assert.equal(await ask({ blocks: [], rpc }), false, "a block from before the move, its clock a little ahead of ours");
  assert.equal(await ask({ blocks: [], rpc }), false, "asking again does not make it later");
  head = 101; stamp = began + 60_000;
  assert.equal(await ask({ blocks: [], rpc }), false, "and by then the move is there to see");
});

test("a node that answers at another block than the one asked: no answer, never proven", async () => {
  await assert.rejects(ask(node({ head: 101, moves: true, answersAt: 99 })), /asked for block 101, answered at 99/);
});

test("each transaction is judged by the wallet that signed it", async () => {
  const txs = [{ nonce: 7, from: S1 }, { nonce: 2, from: S2 }];
  assert.equal(await ask(node({ head: 101, s2: 2 }), txs), false);
  assert.equal(await ask(node({ head: 101, s2: 3 }), txs), true);
});

test("nothing was ever signed: the owner alone decides", async () => {
  assert.equal(await ask(node({ head: 5 }), []), true);
});
