/**
 * One payment, one set of tickets, through the real queue, ledger code and ethers, against a
 * small chain on this machine that lies, loses and lags as told. What is counted is what the
 * chain holds, never what our code reports.
 */
import test, { after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Interface, Transaction, computeAddress, keccak256 } from "ethers";
import type { MintJournal } from "../src/lib/chain/event-contract-ledger.js";

process.chdir(mkdtempSync(join(tmpdir(), "woco-mint-one-")));
process.env.EMAIL_HASH_SECRET ??= "0".repeat(64);
const CHAIN = 42161;
const LEDGER = "0x" + "0e".repeat(20);
const EVENT = "0x" + "ab".repeat(32);
const KEY = "0x" + "01".repeat(32);
const OWNERS = ["0x" + "0c".repeat(20), "0x" + "0d".repeat(20)];
const L = new Interface([
  "function batchClaimBearer(bytes32 eventId, address[] owners, bytes32 orderRef)",
  "function batchClaimSeatsBearer(bytes32 eventId, address[] owners, uint256[] seats, bytes32 orderRef)",
  "function getEvent(bytes32) view returns (uint64 totalSupply, uint64 nextSlot, address organiser, bytes32 manifestRef)",
  "function slotOwner(bytes32 eventId, uint256 slot) view returns (address)",
  "event SlotClaimed(bytes32 indexed eventId, uint256 indexed slot, address indexed owner, address claimer, bytes32 orderRef)",
]);
const MC = new Interface(["function aggregate3((address target, bool allowFailure, bytes callData)[] calls) payable returns ((bool success, bytes returnData)[])"]);

type Fail = { code: number; message: string };
/** What the node does with a raw send: takes it (`mine`) or not, and what it then says. */
type SendRule = { mine: boolean; say?: Fail };
const LOW: Fail = { code: -32000, message: "nonce too low" };

interface State { nonce: number; slots: string[]; ended?: number; }
let states: State[];
let receipts: Map<string, { block: number; slots: number[]; status: number }>;
let seen: string[];
let rules: SendRule[];
/** Another program's transaction takes the next number just before a send. */
let rivals: number;
let pendingLie: number | null;
let answersAnyBlock: boolean;
let byHash: boolean;
/** What the node says for a block it has not got. */
let noBlock: Fail;
let estimate: () => unknown;
/** Set: sends, blocks and reads all misbehave at random, and transactions wait for their number. */
let chaos: (() => number) | null = null;
const pool = new Map<number, string>();
/** Logs and receipts read as if nothing had happened. */
let blindLogs: boolean;
let finalisedBehind: number;
/** A slot whose read fails inside the batch; a block whose state the node no longer keeps. */
let badSlot: number | null;
let forgotten: number | null;
/** A second node behind the same address, this many blocks behind, answering calls for any block from its own head. */
let strayBehind: number;
/** Who names the newest block is this far behind; account numbers come from a node at the head, whatever block was asked. */
let headBehind: number;
let numbersAhead: boolean;
/** The next mints run and revert. */
let reverting: number;

/** This chain's clock is ahead of ours, inside what the proof allows for: a displaced order waits 1-2 s here, not 5. */
const SKEW = 4_000;
const settle = () => new Promise((r) => setTimeout(r, 2_300));
const hashOf = (n: number) => "0x" + (n + 1).toString(16).padStart(64, "0");
const head = () => states.length - 1;
const step = (change: (s: State) => void) => {
  const s = { nonce: states[head()]!.nonce, slots: [...states[head()]!.slots] };
  states[head()]!.ended = Date.now();
  change(s);
  states.push(s);
};
beforeEach(() => {
  // A block for every test, so nothing ethers remembers from the last one fits this one.
  states = [{ nonce: 7, slots: ["0x" + "77".repeat(20), "0x" + "78".repeat(20)] }];
  receipts = new Map(); seen = []; rules = []; rivals = 0; pendingLie = null;
  answersAnyBlock = false; byHash = true; noBlock = { code: -32000, message: "header not found" }; blindLogs = false; finalisedBehind = 0; badSlot = null; forgotten = null; strayBehind = 0; reverting = 0; headBehind = 0; numbersAhead = false;
  estimate = () => "0x5208"; pool.clear();
});

function stateAt(tag: unknown): State {
  if (typeof tag === "object" && tag !== null) {
    if (!byHash) throw { code: -32602, message: "invalid argument" };
    const { blockHash, requireCanonical } = tag as { blockHash: string; requireCanonical?: boolean };
    assert.equal(requireCanonical, true);
    const n = Number(BigInt(blockHash)) - 1;
    const i = n < states.length ? n : -1;
    if (i < 0 && !answersAnyBlock) throw noBlock;
    if (i === forgotten) throw { code: -32000, message: "missing trie node" };
    return states[i < 0 ? 0 : i]!;
  }
  return states[head()]!;
}
function call(tx: { to: string; data: string }, tag: unknown): string {
  const s = strayBehind ? states[Math.max(0, head() - strayBehind)]! : stateAt(tag);
  const sel = tx.data.slice(0, 10);
  // ArbSys: the block this ran at.
  if (sel === "0xa3b1b31d") return "0x" + states.indexOf(s).toString(16).padStart(64, "0");
  if (sel === L.getFunction("getEvent")!.selector) return L.encodeFunctionResult("getEvent", [100, s.slots.length, LEDGER, EVENT]);
  if (sel === L.getFunction("slotOwner")!.selector) {
    const [, slot] = L.decodeFunctionData("slotOwner", tx.data);
    return L.encodeFunctionResult("slotOwner", [s.slots[Number(slot)] ?? "0x" + "00".repeat(20)]);
  }
  const [calls] = MC.decodeFunctionData("aggregate3", tx.data);
  return MC.encodeFunctionResult("aggregate3", [(calls as Array<{ target: string; callData: string }>).map((c) => c.callData.startsWith(L.getFunction("slotOwner")!.selector) && Number(L.decodeFunctionData("slotOwner", c.callData)[1]) === badSlot
    ? { success: false, returnData: "0x" }
    : { success: true, returnData: call({ to: c.target, data: c.callData }, tag) })]);
}
function mine(raw: string): void {
  const tx = Transaction.from(raw);
  if (tx.nonce !== states[head()]!.nonce) return;
  const p = L.parseTransaction({ data: tx.data })!;
  const slots: number[] = [];
  if (reverting > 0) {
    reverting--;
    step((s) => { s.nonce++; });
    receipts.set(tx.hash!, { block: head(), slots, status: 0 });
    return;
  }
  step((s) => {
    s.nonce++;
    for (const o of p.args.owners as string[]) slots.push(s.slots.push(o.toLowerCase()) - 1);
  });
  receipts.set(tx.hash!, { block: head(), slots, status: 1 });
}
/** A pool that loses, delays and lies. Whatever it says, a kept transaction may still land. */
function chaosSend(raw: string, rnd: () => number): string {
  const tx = Transaction.from(raw);
  seen.push(tx.hash!);
  const used = tx.nonce < states[head()]!.nonce || pool.has(tx.nonce);
  const lot = rnd();
  if (!used && lot < 0.9) {
    if (rnd() < 0.2) setTimeout(() => { if (!pool.has(tx.nonce)) pool.set(tx.nonce, raw); }, 200 + rnd() * 1_500);
    else pool.set(tx.nonce, raw);
  }
  const say = rnd();
  if (used || say < 0.12) throw rnd() < 0.5 ? LOW : { code: -32000, message: "replacement transaction underpriced" };
  if (say < 0.2) throw { code: -32603, message: "upstream timed out" };
  if (say < 0.25) throw { code: -32000, message: "already known" };
  return tx.hash!;
}
/** One block: the next transaction if the pool has it; now and then another program takes its number. */
let idle = 0;
function block(rnd: () => number): void {
  const next = states[head()]!.nonce;
  const raw = pool.get(next);
  if (raw && rnd() > 0.05) { pool.delete(next); mine(raw); idle = 0; }
  else if (raw || ++idle > 12) { pool.delete(next); step((s) => { s.nonce++; }); idle = 0; }
  else step(() => {});
}
const logsOf = (hash: string) => {
  const r = receipts.get(hash)!;
  return r.slots.map((slot, i) => {
    const e = L.encodeEventLog("SlotClaimed", [EVENT, slot, states[head()]!.slots[slot]!, LEDGER, EVENT]);
    return { address: LEDGER, ...e, blockNumber: "0x" + r.block.toString(16), blockHash: hashOf(r.block), transactionHash: hash, transactionIndex: "0x0", logIndex: "0x" + i.toString(16), removed: false };
  });
};
function answer(m: string, p: any[]): unknown {
  const hex = (n: number) => "0x" + n.toString(16);
  switch (m) {
    case "eth_chainId": return hex(CHAIN);
    case "eth_blockNumber": return hex(head());
    case "eth_gasPrice":
    case "eth_maxPriorityFeePerGas": return "0x1";
    case "eth_estimateGas": return estimate();
    case "eth_getBlockByNumber": {
      const n = p[0] === "finalized" ? Math.max(0, head() - finalisedBehind) : Math.max(0, head() - (chaos ? Math.floor(chaos() * 3) : headBehind));
      return { hash: hashOf(n), parentHash: hashOf(0), number: hex(n), timestamp: hex(Math.floor(((states[n]!.ended ?? Date.now()) + SKEW) / 1000)), nonce: "0x0000000000000000", difficulty: "0x0", gasLimit: "0x1c9c380", gasUsed: "0x0", miner: LEDGER, extraData: "0x", baseFeePerGas: "0x1", transactions: [] };
    }
    case "eth_getTransactionCount": {
      if (p[1] === "pending" && pendingLie !== null) return hex(pendingLie);
      const asked = stateAt(p[1]);
      let n = (numbersAhead ? states[head()]! : asked).nonce;
      // An honest node counts what is waiting; one in five here does not.
      if (p[1] === "pending" && chaos && chaos() < 0.8) while (pool.has(n)) n++;
      return hex(n);
    }
    case "eth_call": return call(p[0], p[1]);
    case "eth_getTransactionReceipt": {
      const r = receipts.get(p[0]);
      if (!r || blindLogs || (chaos && chaos() < 0.7)) return null;
      return { transactionHash: p[0], transactionIndex: "0x0", blockHash: hashOf(r.block), blockNumber: hex(r.block), from: LEDGER, to: LEDGER, cumulativeGasUsed: "0x1", gasUsed: "0x1", effectiveGasPrice: "0x1", contractAddress: null, logsBloom: "0x" + "00".repeat(256), type: "0x2", status: hex(r.status), logs: r.status ? logsOf(p[0]) : [] };
    }
    case "eth_getLogs": {
      if (blindLogs || (chaos && chaos() < 0.7)) return [];
      const want = (p[0].topics[3] as string[]).map((t) => t.toLowerCase());
      return [...receipts].filter(([, r]) => r.status).flatMap(([h]) => logsOf(h)).filter((l) => want.includes(l.topics[3]!.toLowerCase()));
    }
    case "eth_sendRawTransaction": {
      if (chaos) return chaosSend(p[0], chaos);
      if (rivals > 0) { rivals--; step((s) => { s.nonce++; }); }
      const rule = rules.shift() ?? { mine: true };
      const tx = Transaction.from(p[0]);
      seen.push(tx.hash!);
      const taken = tx.nonce < states[head()]!.nonce;
      if (rule.mine) mine(p[0]);
      if (rule.say) throw rule.say;
      if (taken) throw LOW;
      return tx.hash;
    }
    default: throw { code: -32601, message: `no ${m}` };
  }
}
let sendDelay = 0;
const node = createServer((req, res) => {
  let body = "";
  req.on("data", (d) => (body += d));
  req.on("end", () => {
    const one = (r: { id: number; method: string; params: unknown[] }) => {
      try { return { jsonrpc: "2.0", id: r.id, result: answer(r.method, r.params) }; }
      catch (e) { const f = e as Fail; return { jsonrpc: "2.0", id: r.id, error: { code: f.code ?? -32603, message: f.message } }; }
    };
    const q = JSON.parse(body);
    res.setHeader("content-type", "application/json");
    const out = JSON.stringify(Array.isArray(q) ? q.map(one) : one(q));
    setTimeout(() => res.end(out), body.includes("eth_sendRawTransaction") ? sendDelay : 0);
  });
});
await new Promise<void>((r) => node.listen(0, "127.0.0.1", r));
process.env[`RPC_URL_${CHAIN}`] = `http://127.0.0.1:${(node.address() as AddressInfo).port}`;
after(() => { node.closeAllConnections(); node.close(); setTimeout(() => process.exit(), 200).unref(); });

const { batchClaimBearerLedger2, batchClaimSeatsBearerLedger2, readSentMint, finalMint, checkMintProofNode } = await import("../src/lib/chain/event-contract-ledger.js");
const { resetSponsorNonce } = await import("../src/lib/chain/sponsor-nonce.js");
const { chainFault, forgetPassed, mintProofHealth, mintProofHealth: proofHealth } = await import("../src/lib/chain/mint-proof.js");
const { __restartForTests, beginPaidOrder, paidOrdersOnRecord } = await import("../src/lib/stripe/paid-orders.js");
const { mintJournal } = await import("../src/lib/stripe/paid-orders-live.js");
const { __forgetAccountsForTests, checkSponsorAccounts, sponsorAccountHealth } = await import("../src/lib/chain/sponsor-account.js");
const SPONSOR = computeAddress(KEY);
/** Past the hour a wrong answer is remembered for. */
const later = () => Date.now() + 61 * 60_000;
// ethers answers a repeated request from memory for 250 ms.
beforeEach(async () => { resetSponsorNonce(CHAIN, SPONSOR); forgetPassed(); await new Promise((r) => setTimeout(r, 300)); });

const signed: Array<{ hash: string; nonce: number; from: string; fromBlock: number }> = [];
beforeEach(() => { signed.length = 0; });
/** What the order's record is told, in order; whether it takes a signature. */
let told: Array<[string, unknown]>, writes: boolean;
beforeEach(() => { told = []; writes = true; });
const journal: MintJournal = {
  signed: ({ raw, ...t }) => { if (writes) { signed.push(t); told.push(["signed", raw]); } return writes; },
  dead: (hash, count, at) => void told.push(["dead", { hash, count, ...at }]),
  landed: (slots, at) => void told.push(["landed", { slots, ...at }]),
};
const order = (sendBy?: number) => batchClaimBearerLedger2(EVENT, OWNERS, EVENT, LEDGER, KEY, CHAIN, journal, sendBy);
/** How many slots each of the order's keys owns on the chain itself. */
const held = () => OWNERS.map((o) => states[head()]!.slots.filter((s) => s === o).length);

test("a node that takes a mint and says 'nonce too low': one set, one signature", async () => {
  rules = [{ mine: true, say: LOW }];
  assert.deepEqual(await order(), [2, 3]);
  assert.deepEqual(held(), [1, 1]);
  assert.equal(seen.length, 1);
});

test("the same, when nothing but the slots themselves shows it landed", async () => {
  rules = [{ mine: true, say: LOW }];
  blindLogs = true;
  assert.deepEqual(await order(), [2, 3]);
  assert.deepEqual(held(), [1, 1]);
});

test("another transaction took the number: proved, and minted with the same keys at a new one", async () => {
  rivals = 1;
  assert.deepEqual(await order(), [2, 3]);
  assert.deepEqual(held(), [1, 1]);
  assert.deepEqual(signed.map((t) => t.nonce), [7, 8]);
});

test("the new number is never one the proof saw used, whatever the node says is pending", async () => {
  rivals = 1;
  pendingLie = 7;
  await order();
  assert.deepEqual(signed.map((t) => t.nonce), [7, 8]);
});

test("sent, silent, and displaced: found out without the node ever refusing it", async () => {
  // Taken, dropped, and its number used by somebody else.
  rules = [{ mine: false }];
  const p = order();
  while (seen.length === 0) await new Promise((r) => setTimeout(r, 20));
  step((s) => { s.nonce++; });
  assert.deepEqual(await p, [2, 3]);
  assert.deepEqual(held(), [1, 1]);
});

test("the network loses it: the same bytes are sent again, and it mints with no second signature", async () => {
  rules = [{ mine: false }];
  assert.deepEqual(await order(), [2, 3]);
  assert.deepEqual([held(), signed.length, new Set(seen).size, seen.length], [[1, 1], 1, 1, 2]);
});

test("the wallet is out of gas, then topped up: the same bytes go through", async () => {
  rules = [{ mine: false, say: { code: -32000, message: "insufficient funds for gas * price + value" } }];
  assert.deepEqual(await order(), [2, 3]);
  assert.deepEqual([held(), signed.length], [[1, 1], 1]);
});

test("refused for gas: the wallet's alarm is told all the same, as a later copy may be taken", async () => {
  __forgetAccountsForTests();
  rules = [{ mine: false, say: { code: -32000, message: "insufficient funds for gas * price + value" } }];
  const p = order();
  while (seen.length === 0) await new Promise((r) => setTimeout(r, 20));
  await new Promise((r) => setTimeout(r, 200));
  for (const t of [0, 3 * 60_000]) await checkSponsorAccounts(async () => 7, () => t);
  assert.deepEqual(sponsorAccountHealth(), { ok: false, stuckAt: 7 });
  await p;
});

test("a copy the node may have been given keeps the reading open ten minutes from THAT copy", async () => {
  rules = [{ mine: false }, { mine: false, say: { code: -32000, message: "already known" } }];
  const began = Date.now(), t = Date.now;
  const p = order(began + 60_000).then((s) => s, (e: Error) => e.name);
  while (seen.length < 2) await new Promise((r) => setTimeout(r, 20));
  await new Promise((r) => setTimeout(r, 300));
  // Past ten minutes from the first, not yet from the second. The clock stands still there.
  Date.now = () => began + 10 * 60_000 + 3_000;
  try {
    assert.equal(await Promise.race([p, new Promise((r) => setTimeout(r, 6_000, "still reading"))]), "still reading");
    mine(told[0]![1] as string);
    assert.deepEqual(await p, [2, 3]);
  } finally {
    Date.now = t;
  }
});

test("nothing is sent again after the last moment to send", async () => {
  rules = [{ mine: false }];
  const p = assert.rejects(order(Date.now() + 3_000), /too late for another/);
  await new Promise((r) => setTimeout(r, 9_000));
  assert.deepEqual([seen.length, held()], [1, [0, 0]]);
  step((s) => { s.nonce++; });
  await p;
});

test("a node that answers for a block it has not got proves nothing: no second is signed", async () => {
  rivals = 1;
  answersAnyBlock = true;
  const p = order();
  await new Promise((r) => setTimeout(r, 5_000));
  assert.equal(signed.length, 1);
  assert.equal(mintProofHealth().nodeAnswersAnyBlock, true);
  assert.equal(mintProofHealth().ok, false);
  // Honest again: the waiting order is freed. The alarm stays up an hour: there may be other nodes.
  answersAnyBlock = false;
  // To its end: a reply after the next test's reset would leave its number behind for that one.
  await p;
  assert.deepEqual(held(), [1, 1]);
  assert.equal(mintProofHealth().ok, false);
  assert.equal(mintProofHealth(later()).ok, true);
});

test("one node of several answers from its own head: seen in its answer, and no second is signed", async () => {
  // The mint lands; the node with the block numbers is honest, the one the calls reach is behind.
  step(() => {}); step(() => {});
  rules = [{ mine: true, say: LOW }];
  blindLogs = true;
  strayBehind = 1;
  const p = order();
  await new Promise((r) => setTimeout(r, 3_000));
  assert.equal(signed.length, 1);
  strayBehind = 0;
  assert.deepEqual(await p, [2, 3]);
  assert.deepEqual([held(), seen.length], [[1, 1], 1]);
});

test("the number from a node ahead, the block from one behind: the slots are read later than both", async () => {
  rules = [{ mine: true, say: LOW }];
  blindLogs = true;
  headBehind = 1;
  numbersAhead = true;
  const p = order();
  await new Promise((r) => setTimeout(r, 4_000));
  assert.equal(signed.length, 1);
  headBehind = 0;
  assert.deepEqual(await p, [2, 3]);
  assert.deepEqual([held(), seen.length], [[1, 1], 1]);
});

test("a second that reverts while nothing can be proved: asked again, never called unminted", async () => {
  rivals = 1;
  const p = order();
  while (signed.length < 1) await new Promise((r) => setTimeout(r, 5));
  reverting = 1;
  while (signed.length < 2) await new Promise((r) => setTimeout(r, 5));
  noBlock = { code: -32005, message: "rate limited" };
  step((s) => { s.slots.push(...OWNERS); });
  await new Promise((r) => setTimeout(r, 2_500));
  noBlock = { code: -32000, message: "header not found" };
  assert.deepEqual(await p, [2, 3]);
});

test("a second that reverts and is never proved either way: unresolved at the bound, so its hold is kept", async () => {
  rivals = 1;
  const p = order();
  while (signed.length < 1) await new Promise((r) => setTimeout(r, 5));
  reverting = 1;
  while (signed.length < 2) await new Promise((r) => setTimeout(r, 5));
  noBlock = { code: -32005, message: "rate limited" };
  await new Promise((r) => setTimeout(r, 1_000));
  const t = Date.now;
  Date.now = () => t() + 16 * 60_000;
  try {
    await assert.rejects(p, (e: Error) => e.name === "MintUnresolvedError");
  } finally {
    Date.now = t;
  }
});

test("a second that reverts because the first landed after all: the first's slots, not a refund", async () => {
  rivals = 1;
  reverting = 0;
  const p = order();
  while (signed.length < 1) await new Promise((r) => setTimeout(r, 5));
  // The first was displaced. Before the second runs, a reorg puts the first back.
  reverting = 1;
  while (signed.length < 2) await new Promise((r) => setTimeout(r, 5));
  step((s) => { s.slots.push(...OWNERS); });
  assert.deepEqual(await p, [2, 3]);
});

test("a mint that runs and reverts is refunded, not tried again", async () => {
  reverting = 1;
  await assert.rejects(order(), /reverted/);
  assert.equal(seen.length, 1);
});

test("the reading of a sent mint ends ten minutes after the last moment to send, however long the send took", async () => {
  // Handed over in time; its answer comes back when that moment is long gone.
  rules = [{ mine: false }];
  const began = Date.now(), by = began + 1_500;
  sendDelay = 4_000;
  const t = Date.now;
  const p = order(by).then(() => "minted", (e: Error) => e.name);
  while (seen.length === 0) await new Promise((r) => setTimeout(r, 10));
  await new Promise((r) => setTimeout(r, 4_200));
  // Past ten minutes from the deadline, not yet ten from the answer. The clock stands still there.
  Date.now = () => by + 10 * 60_000 + 1_000;
  try {
    assert.equal(await Promise.race([p, new Promise((r) => setTimeout(r, 6_000, "still reading"))]), "MintUnresolvedError");
  } finally {
    Date.now = t;
    sendDelay = 0;
  }
});

test("a node that cannot read by block hash: health says so", async () => {
  const mintProofHealth = () => proofHealth(later());
  byHash = false;
  for (let i = 0; i < 2; i++) await checkMintProofNode(CHAIN);
  assert.equal(mintProofHealth().ok, true, "a blip");
  await checkMintProofNode(CHAIN);
  assert.equal(mintProofHealth().readsByHashFail, true);
  byHash = true;
  await checkMintProofNode(CHAIN);
  assert.equal(mintProofHealth().ok, true);
});

test("a fault while asking for an unknown block is not a refusal: nothing is proved", async () => {
  const q = { txs: [{ hash: "0x" + "99".repeat(32), nonce: 7, from: SPONSOR, fromBlock: 0 }], eventId: EVENT, contract: LEDGER, owners: OWNERS, chainId: CHAIN };
  step((s) => { s.nonce++; });
  for (const f of [{ code: -32005, message: "rate limited" }, { code: -32603, message: "internal error" }]) {
    noBlock = f;
    await assert.rejects(readSentMint(q), undefined, f.message);
  }
  await settle();
  for (const f of [{ code: -32001, message: "block not found: hash 0x11" }, { code: -32000, message: "unknown block" }, { code: -32000, message: "header for hash not found" }]) {
    noBlock = f;
    assert.deepEqual(await readSentMint(q), { kind: "not-minted" }, f.message);
  }
});

test("a slot that could not be read is never taken for nobody's", async () => {
  const q = { txs: [{ hash: "0x" + "99".repeat(32), nonce: 7, from: SPONSOR, fromBlock: 0 }], eventId: EVENT, contract: LEDGER, owners: OWNERS, chainId: CHAIN };
  step((s) => { s.nonce++; });
  badSlot = 1;
  await assert.rejects(readSentMint(q), /view 1 could not be read/);
});

test("a proof that fails is asked for again: the order is not given up", async () => {
  rivals = 1;
  noBlock = { code: -32005, message: "rate limited" };
  const p = order();
  while (signed.length === 0) await new Promise((r) => setTimeout(r, 20));
  await new Promise((r) => setTimeout(r, 1_000));
  noBlock = { code: -32000, message: "header not found" };
  assert.deepEqual(await p, [2, 3]);
  assert.deepEqual(held(), [1, 1]);
});

test("a fault is logged without the node's address", async () => {
  const { JsonRpcProvider } = await import("ethers");
  const url = `http://127.0.0.1:${(node.address() as AddressInfo).port}/v2/SECRET`;
  const p = new JsonRpcProvider(url, CHAIN, { staticNetwork: true });
  const refused = await p.send("eth_nothing", []).catch((e) => e);
  assert.match(chainFault(refused), /no eth_nothing/);
  const http = Object.assign(new Error(`server response 500 (requestUrl="${url}")`), { code: "SERVER_ERROR", shortMessage: "server response 500 Internal Server Error" });
  for (const e of [refused, http, new Error(`fetch ${url} failed`), null]) assert.doesNotMatch(chainFault(e), /SECRET/);
  p.destroy();
});

test("too late: nothing is sent at all, and a displaced one is not replaced", async () => {
  await assert.rejects(order(Date.now() - 1), (e: Error) => e.name === "MintNotSentError");
  assert.equal(seen.length + signed.length, 0);
  rivals = 1;
  const by = Date.now() + 400;
  rules = [{ mine: false, say: LOW }];
  const slow = order(by);
  // Its proof only succeeds once the deadline has gone.
  answersAnyBlock = true;
  while (Date.now() < by) await new Promise((r) => setTimeout(r, 20));
  answersAnyBlock = false;
  await assert.rejects(slow, (e: Error) => /too late for another/.test(e.message) && e.name === "Error");
  assert.deepEqual(held(), [0, 0]);
  assert.equal(seen.length, 1);
});

test("not written down is not sent: neither the first, nor the one after a displaced one", async () => {
  writes = false;
  await assert.rejects(order(), (e: Error) => e.name === "MintNotSentError");
  assert.equal(seen.length, 0);
  writes = true;
  rivals = 1;
  const p = order();
  while (seen.length < 1) await new Promise((r) => setTimeout(r, 5));
  writes = false;
  await assert.rejects(p, (e: Error) => e.name === "MintNotSentError");
  assert.deepEqual([seen.length, held()], [1, [0, 0]]);
});

test("the record hears each step with its proof: the bytes before they are sent, dead and landed with their block", async () => {
  rivals = 1;
  await order();
  assert.deepEqual(told.map((t) => t[0]), ["signed", "dead", "signed", "landed"]);
  assert.deepEqual([keccak256(told[0]![1] as string), keccak256(told[2]![1] as string)], signed.map((t) => t.hash));
  const dead = told[1]![1] as { hash: string; count: number; number: number; blockHash: string };
  assert.deepEqual([dead.hash, dead.count, dead.blockHash], [signed[0]!.hash, 8, hashOf(dead.number)]);
  const landed = told[3]![1] as { slots: number[]; number: number; blockHash: string };
  assert.deepEqual([landed.slots, landed.number, landed.blockHash], [[2, 3], receipts.get(signed[1]!.hash)!.block, hashOf(landed.number)]);
});

test("a record that throws at what the chain said changes nothing: the tickets are there, and reported", async () => {
  rivals = 1;
  const boom = () => { throw new Error("disk"); };
  const slots = await batchClaimBearerLedger2(EVENT, OWNERS, EVENT, LEDGER, KEY, CHAIN, { ...journal, dead: boom, landed: boom });
  assert.deepEqual([slots, held()], [[2, 3], [1, 1]]);
});

test("a day later, by the first keys: a ticket moved to a new key reads as partly there, all moved as dead", async () => {
  await order();
  step(() => {});
  await settle();
  step(() => {});
  const q = { eventId: EVENT, contract: LEDGER, owners: OWNERS, chainId: CHAIN, txs: [...signed] };
  assert.equal((await finalMint(q)).kind, "minted");
  step((s) => { s.slots[2] = "0x" + "e1".repeat(20); });
  assert.partialDeepStrictEqual(await finalMint(q), { kind: "unknown", partly: true });
  step((s) => { s.slots[3] = "0x" + "e2".repeat(20); });
  await settle();
  step(() => {});
  assert.equal((await finalMint(q)).kind, "dead");
});

test("the operator's look covers every transaction of the order: one of them still open is not known", async () => {
  const at = (nonce: number) => ({ hash: "0x" + `${nonce}9`.repeat(32), nonce, from: SPONSOR, fromBlock: 0 });
  const q = { eventId: EVENT, contract: LEDGER, owners: OWNERS, chainId: CHAIN };
  step((s) => { s.nonce++; });
  await readSentMint({ ...q, txs: [at(7)] }).catch(() => {});
  await settle();
  assert.equal((await readSentMint({ ...q, txs: [at(7)] })).kind, "not-minted");
  assert.equal((await readSentMint({ ...q, txs: [at(7), at(8)] })).kind, "unknown");
  assert.equal((await readSentMint({ ...q, txs: [at(8), at(7)] })).kind, "unknown");
});

test("seats: the same rule", async () => {
  rules = [{ mine: true, say: LOW }];
  assert.deepEqual((await batchClaimSeatsBearerLedger2(EVENT, OWNERS, [4, 5], EVENT, LEDGER, KEY, CHAIN)).map((s) => s.slot), [2, 3]);
  assert.deepEqual(held(), [1, 1]);
});

test("a big event is read to the last slot", async () => {
  states[0]!.slots = Array.from({ length: 2_600 }, () => "0x" + "77".repeat(20));
  rules = [{ mine: true, say: LOW }];
  blindLogs = true;
  assert.deepEqual(await order(), [2_600, 2_601]);
});

test("the operator's look: refund only when it is final", async () => {
  const q = { txs: [{ hash: "0x" + "99".repeat(32), nonce: 7, from: SPONSOR, fromBlock: 0 }], eventId: EVENT, contract: LEDGER, owners: OWNERS, chainId: CHAIN };
  assert.equal((await readSentMint(q)).kind, "unknown", "its number is still free");
  step((s) => { s.nonce++; });
  finalisedBehind = 1;
  const first = await readSentMint(q);
  assert.ok(first.kind === "unknown" && /only just now/.test(first.why));
  await settle();
  // The second time, the number at the finalised block is answered by a node ahead of it.
  for (numbersAhead of [false, true]) {
    const soon = await readSentMint(q);
    assert.ok(soon.kind === "unknown" && /not final/.test(soon.why));
    await new Promise((r) => setTimeout(r, 300));
  }
  numbersAhead = false;
  forgotten = 0;
  const unread = await readSentMint(q);
  assert.ok(unread.kind === "unknown" && /could not be read .*missing trie node.*block explorer/.test(unread.why));
  forgotten = null;
  finalisedBehind = 0;
  assert.deepEqual(await readSentMint(q), { kind: "not-minted" });
  step((s) => { s.slots.push(...OWNERS); });
  assert.deepEqual(await readSentMint(q), { kind: "minted", slots: [2, 3] });
  step((s) => { s.slots.pop(); });
  assert.equal((await readSentMint(q)).kind, "unknown", "one ticket of two is not an answer");
});

test("after one is proved dead, a failure is the next one's: tried again, or the contract's own no", async () => {
  let asked = 0;
  rivals = 1;
  estimate = () => { if (++asked > 1) throw { code: -32000, message: "header not found" }; return "0x5208"; };
  await assert.rejects(order(), (e: Error) => e.name === "MintNotSentError");
  assert.deepEqual([held(), seen.length], [[0, 0], 1]);
});

/** `ORDERS` and `SEED`: a longer run by hand. */
const ORDERS = Number(process.env.ORDERS ?? 8);
test(`${ORDERS} orders at once on a chain that lies, loses, delays and lags: one set each`, { skip: ORDERS === 0 }, async () => {
  let s = Number(process.env.SEED ?? 20261229);
  const rnd = () => ((s = (Math.imul(s, 1103515245) + 12345) & 0x7fffffff) / 0x7fffffff);
  chaos = rnd;
  const blocks = setInterval(() => block(rnd), 15);
  try {
    const orders = Array.from({ length: ORDERS }, (_, n) => [1, 2].map((k) => "0x" + (0x1000 + n * 4 + k).toString(16).padStart(40, "0")));
    const began = performance.now();
    let signatures = 0;
    const out = await Promise.all(orders.map(async (owners, n) => {
      await new Promise((r) => setTimeout(r, n * 25));
      const id = `cs_${n}`;
      assert.equal(beginPaidOrder(id, { contract: { chainId: CHAIN, address: LEDGER, version: "ledger2" }, onChainEventId: EVENT, orderRef: "ab", owners }, { startedAt: 0, sendBy: 1 }), "begun");
      const real = mintJournal(id);
      return batchClaimBearerLedger2(EVENT, owners, EVENT, LEDGER, KEY, CHAIN, { ...real, signed: (tx) => { signatures++; return real.signed(tx); } }).then((slots) => ({ slots }), (e: Error) => ({ e }));
    }));
    if (process.env.SHOW) console.log(`${signatures} signatures, ${states.length} blocks, ${Math.round(performance.now() - began)} ms`);
    // Anything still on its way has landed or lost its number.
    await new Promise((r) => setTimeout(r, 3_000));
    const all = states[head()]!.slots;
    const where = new Map<string, number[]>();
    all.forEach((o, i) => where.set(o, [...(where.get(o) ?? []), i]));
    orders.forEach((owners, n) => {
      const r = out[n]!;
      const has = owners.map((o) => where.get(o) ?? []);
      assert.ok(has.every((x) => x.length <= 1), `order ${n}: a key owns two slots`);
      if ("slots" in r) assert.deepEqual(r.slots, has.map((x) => x[0]), `order ${n}: told the slots its keys own`);
      else assert.fail(`order ${n}: ${r.e.message}`);
    });
    // After a restart, the disk alone says as much: every signature, each earlier one dead, and where it landed.
    __restartForTests();
    const kept = paidOrdersOnRecord();
    assert.equal(kept.reduce((a, o) => a + o.mint.attempts.length, 0), signatures);
    for (const o of kept) {
      assert.deepEqual(o.mint.landed?.slots, o.mint.owners.map((k) => where.get(k)![0]), o.id);
      assert.ok(o.mint.attempts.slice(0, -1).every((a) => a.dead), `${o.id}: an earlier one is not known dead`);
    }
    assert.ok(signatures > ORDERS, `the chain was kind: ${signatures} signatures`);
    assert.equal(mintProofHealth().mintedTwice, 0);
  } finally {
    chaos = null;
    clearInterval(blocks);
  }
});

// Last: the alarm it raises stays up until the server is looked at.
test("a second set that lands all the same is seen", async () => {
  rivals = 1;
  const before = order();
  while (signed.length < 2) await new Promise((r) => setTimeout(r, 10));
  step((s) => { s.slots.push(...OWNERS); });
  await before;
  for (let i = 0; i < 100 && mintProofHealth().mintedTwice === 0; i++) await new Promise((r) => setTimeout(r, 20));
  assert.equal(mintProofHealth().mintedTwice, 2);
  assert.equal(mintProofHealth().ok, false);
});
