/**
 * Which failures of a card mint may be tried again (`MintNotSentError`), through the real
 * ledger code and ethers, against a node on this machine that answers as told.
 */
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Interface } from "ethers";

const CHAIN = 42161;
type Answer = { result: unknown } | { error: { code: number; message: string; data?: string } };
let estimate: () => Answer = () => ({ result: "0x5208" });
let send: () => Answer = () => ({ result: "0x" + "11".repeat(32) });
let sends = 0;

const h = (b: string) => "0x" + b.repeat(32);
const BLOCK = {
  hash: h("01"), parentHash: h("02"), number: "0x64", timestamp: "0x68000000", nonce: "0x0000000000000000", difficulty: "0x0",
  gasLimit: "0x1c9c380", gasUsed: "0x0", miner: "0x" + "03".repeat(20), extraData: "0x", baseFeePerGas: "0x1", transactions: [],
};

const node = createServer((req, res) => {
  let body = "";
  req.on("data", (d) => (body += d));
  req.on("end", () => {
    const one = (r: { id: number; method: string }) => {
      const a: Answer = (() => {
        switch (r.method) {
          case "eth_chainId": return { result: "0x" + CHAIN.toString(16) };
          case "eth_blockNumber": return { result: "0x64" };
          case "eth_getTransactionCount": return { result: "0x7" };
          case "eth_gasPrice":
          case "eth_maxPriorityFeePerGas": return { result: "0x1" };
          case "eth_getBlockByNumber": return { result: BLOCK };
          case "eth_estimateGas": return estimate();
          case "eth_sendRawTransaction": sends++; return send();
          default: return { error: { code: -32601, message: `no ${r.method}` } };
        }
      })();
      return { jsonrpc: "2.0", id: r.id, ...a };
    };
    const q = JSON.parse(body);
    res.setHeader("content-type", "application/json");
    const out = JSON.stringify(Array.isArray(q) ? q.map(one) : one(q));
    // Longer than ethers remembers an estimate, so the queue's second go asks again.
    setTimeout(() => res.end(out), body.includes("eth_sendRawTransaction") ? 400 : 0);
  });
});
await new Promise<void>((r) => node.listen(0, "127.0.0.1", r));
process.env[`RPC_URL_${CHAIN}`] = `http://127.0.0.1:${(node.address() as AddressInfo).port}`;
after(() => {
  node.closeAllConnections();
  node.close();
  setTimeout(() => process.exit(), 200).unref();
});

const { batchClaimBearerLedger2, batchClaimSeatsBearerLedger2 } = await import("../src/lib/chain/event-contract-ledger.js");
const ERRORS = new Interface(["error SalesClosed()", "error SeatTaken()", "error MintCapExceeded(address sponsor, uint64 windowResetsAt)"]);
const reverts = (name: string, args: unknown[] = []): Answer => ({ error: { code: 3, message: "execution reverted", data: ERRORS.encodeErrorResult(name, args) } });

// Its own event each time: ethers answers a repeated request from memory for 250 ms.
let event = 0;
async function nameOf(seated = false): Promise<string> {
  sends = 0;
  try {
    const id = "0x" + String(++event).padStart(64, "0"), owners = ["0x" + "0c".repeat(20)];
    const rest = ["0x" + "0d".repeat(32), "0x" + "0e".repeat(20), "0x" + "01".repeat(32), CHAIN] as const;
    if (seated) await batchClaimSeatsBearerLedger2(id, owners, [4], ...rest);
    else await batchClaimBearerLedger2(id, owners, ...rest);
  } catch (err) {
    return (err as Error).name;
  }
  return "minted";
}

test("a node that fails before the send: may be tried again", async () => {
  estimate = () => ({ error: { code: -32000, message: "header not found" } });
  assert.equal(await nameOf(), "MintNotSentError");
  assert.equal(sends, 0);
  assert.equal(await nameOf(true), "MintNotSentError", "seats too");
  // A revert that names no reason: the same shape as a node fault, so it is tried again, within the bound.
  estimate = () => ({ error: { code: 3, message: "execution reverted", data: "0x" } });
  assert.equal(await nameOf(), "MintNotSentError");
});

test("the contract's own refusal is final", async () => {
  for (const name of ["SalesClosed", "SeatTaken"]) {
    estimate = () => reverts(name);
    assert.equal(await nameOf(name === "SeatTaken"), "Error", name);
  }
  estimate = () => reverts("MintCapExceeded", ["0x" + "0a".repeat(20), 1_900_000_000]);
  assert.equal(await nameOf(), "MintCapExceededError");
  assert.equal(sends, 0);
});

test("once a node was handed one, no failure may be tried again", async () => {
  // Refused outright.
  estimate = () => ({ result: "0x5208" });
  send = () => ({ error: { code: -32000, message: "insufficient funds for gas * price + value" } });
  assert.notEqual(await nameOf(), "MintNotSentError");
  assert.equal(sends, 1);
  // Refused on its nonce, and the queue's second go fails before sending.
  let n = 0;
  estimate = () => (++n === 1 ? { result: "0x5208" } : { error: { code: -32000, message: "header not found" } });
  send = () => ({ error: { code: -32000, message: "nonce too low" } });
  assert.notEqual(await nameOf(), "MintNotSentError");
  assert.equal(sends, 1);
});
