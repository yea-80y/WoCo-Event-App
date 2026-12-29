/**
 * The server on WoCoTicketLedger version 3.
 *
 *  - No path sells what it could not mint and finish: the checkout gate refuses before reading
 *    anything. Version 2's mints have the same names on version 3 with one argument fewer, so
 *    one sent by mistake would revert AFTER the charge.
 *  - A registration names the organiser key, as on version 2.
 *  - Who holds a ticket is read from its slot now: version 3 moves tickets without a claim log.
 */

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Interface, Wallet, getAddress, keccak256, toUtf8Bytes } from "ethers";
import { NO_RECEIPT_ROOT } from "@woco/shared/holding/no-receipt";

const CHAIN = 8453;
process.env.WOCO_SPONSOR_PRIVATE_KEY = Wallet.createRandom().privateKey;

const {
  batchClaimForOnChain, batchClaimSeatsOnChain, checkSponsorCanMint, claimForOnChain, missingToSell, OrganiserKeyRequiredError,
  readTicketMintPolicy, registerEventOnChain,
} = await import("../src/lib/chain/sponsor-wallet.js");
const { LEDGER2_ABI } = await import("../src/lib/chain/event-contract-ledger.js");
const { getOnChainHolding } = await import("../src/lib/object/holdings.js");
const { sponsorGateRefusal } = await import("../src/lib/stripe/sponsor-gate.js");
const { registerOnChainErrorResponse, REGISTER_REFUSALS } = await import("../src/routes/events.js");
const { AccountKeyRuleError } = await import("../src/lib/event/account-key-rule.js");
const { chainEventEndMsAt } = await import("../src/lib/event/end-date-guard.js");

import type { EventContractTarget } from "../src/lib/chain/event-contract.js";
import type { SponsorMintReads } from "../src/lib/chain/sponsor-wallet.js";

const iface = new Interface(LEDGER2_ABI as unknown as string[]);
const mc = new Interface([
  "function aggregate3((address target, bool allowFailure, bytes callData)[] calls) returns ((bool success, bytes returnData)[])",
  "function slotOwner(bytes32 eventId, uint256 slot) view returns (address)",
  "function getBlockNumber() view returns (uint256)",
]);
const LEDGER3: EventContractTarget = { chainId: CHAIN, address: "0x" + "3f".repeat(20), version: "ledger3" };
const ORGANISER = "0x" + "0a".repeat(20);
const ORG_KEY = "0x" + "0b".repeat(20);
const MANIFEST = "0x" + "4d".repeat(32);
const ORDER_REF = "0x" + "33".repeat(32);
const BURNERS = ["0x" + "22".repeat(20), "0x" + "23".repeat(20)];

type Answer = { result: unknown } | { error: { code: number; message: string; data?: string } };
let answer: (method: string, params: unknown[]) => Answer = () => ({ result: null });
let asked: string[] = [];
let server: Server;

before(async () => {
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      type Msg = { id: number; method: string; params: unknown[] };
      const parsed = JSON.parse(body) as Msg | Msg[];
      const one = (m: Msg) => {
        if (m.method !== "eth_chainId") asked.push(m.method);
        return { jsonrpc: "2.0", id: m.id, ...(m.method === "eth_chainId" ? { result: "0x" + CHAIN.toString(16) } : answer(m.method, m.params)) };
      };
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(Array.isArray(parsed) ? parsed.map(one) : one(parsed)));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  process.env[`RPC_URL_${CHAIN}`] = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  process.env.WOCO_EVENT_CHAIN_ID = String(CHAIN);
  process.env[`WOCO_EVENT_VERSION_${CHAIN}`] = "ledger3";
  process.env[`WOCO_EVENT_ADDRESS_LEDGER3_${CHAIN}`] = LEDGER3.address;
});
after(() => {
  server?.close();
  server?.closeAllConnections?.();
});

const callData = (params: unknown[]) => String((params[0] as { data?: string })?.data ?? "");

/** Records each mint asked for, then refuses it, so nothing is sent. */
function recordMint(sent: string[], refusal: string): typeof answer {
  return (m, params) => {
    switch (m) {
      case "eth_getTransactionCount": return { result: "0x0" };
      case "eth_estimateGas":
        sent.push(callData(params));
        return { error: { code: 3, message: "execution reverted", data: refusal } };
      case "eth_gasPrice": case "eth_maxPriorityFeePerGas": return { result: "0x1" };
      default: return { result: null };
    }
  };
}

test("every mint on version 3 carries the fixed no-receipt value, and version 2's do not", async () => {
  assert.equal(NO_RECEIPT_ROOT, keccak256(toUtf8Bytes("woco.no-receipt.v1")));
  const id = "0x" + "d1".repeat(32);
  const v3 = new Interface([
    "function claimFor(bytes32 eventId, address to, bytes32 orderRef, bytes32 holdingRoot)",
    "function batchClaimBearer(bytes32 eventId, address[] owners, bytes32 orderRef, bytes32 holdingRoot)",
    "function batchClaimSeatsBearer(bytes32 eventId, address[] owners, uint256[] seats, bytes32 orderRef, bytes32 holdingRoot)",
    "error SalesClosed()",
  ]);
  const sent: string[] = [];
  answer = recordMint(sent, v3.encodeErrorResult("SalesClosed", []));
  await assert.rejects(() => batchClaimForOnChain(id, BURNERS, ORDER_REF, LEDGER3), /SalesClosed|has ended/);
  await assert.rejects(() => batchClaimForOnChain(id, BURNERS.slice(0, 1), ORDER_REF, LEDGER3));
  await assert.rejects(() => batchClaimSeatsOnChain(id, BURNERS, [1, 2], ORDER_REF, LEDGER3));
  await assert.rejects(() => claimForOnChain(id, BURNERS[0]!, ORDER_REF, LEDGER3));
  const got = sent.map((d) => { const p = v3.parseTransaction({ data: d })!; return [p.name, ...p.args.map((a: unknown) => (Array.isArray(a) ? [...a].map(String) : String(a)))]; });
  assert.deepEqual(got, [
    ["batchClaimBearer", id, BURNERS, ORDER_REF, NO_RECEIPT_ROOT],
    ["batchClaimBearer", id, BURNERS.slice(0, 1), ORDER_REF, NO_RECEIPT_ROOT],
    ["batchClaimSeatsBearer", id, BURNERS, ["1", "2"], ORDER_REF, NO_RECEIPT_ROOT],
    ["claimFor", id, BURNERS[0], ORDER_REF, NO_RECEIPT_ROOT],
  ]);
  sent.length = 0;
  await assert.rejects(() => batchClaimForOnChain(id, BURNERS, ORDER_REF, { ...LEDGER3, version: "ledger2" }));
  assert.equal(sent[0]!.slice(0, 10), iface.getFunction("batchClaimBearer")!.selector);
});

test("the checkout refuses before the charge and before any read, and promises no retry", async () => {
  const read = async (): Promise<never> => assert.fail("read the chain");
  const reads = { isSponsorReady: read, readSponsorMintAllowance: read, readBearerMintsOn: read } as unknown as SponsorMintReads;
  const had = process.env.LEDGER3_MINT_SEED_SECRET;
  delete process.env.LEDGER3_MINT_SEED_SECRET;
  try {
    assert.deepEqual(await checkSponsorCanMint(LEDGER3, 1, reads), { ok: false, reason: "no-key-secret" });
  } finally {
    if (had !== undefined) process.env.LEDGER3_MINT_SEED_SECRET = had;
  }
  for (const reason of ["no-key-secret", "mint-not-built"] as const) {
    const r = sponsorGateRefusal({ ok: false, reason }, 1, Date.now())!;
    assert.equal(r.status, 503);
    assert.equal(r.retryAfterSeconds, undefined);
    assert.doesNotMatch(r.error, /minute|shortly|again/i);
  }
});

test("once it can be sold on, a server without the key secret still sells nothing there", () => {
  assert.equal(missingToSell({ mintBuilt: false, keysRemade: true }, true), "mint-not-built");
  assert.equal(missingToSell({ mintBuilt: true, keysRemade: true }, false), "no-key-secret");
  assert.equal(missingToSell({ mintBuilt: true, keysRemade: true }, true), null);
  assert.equal(missingToSell({ mintBuilt: true, keysRemade: false }, false), null);
  const r = sponsorGateRefusal({ ok: false, reason: "no-key-secret" }, 1, Date.now())!;
  assert.deepEqual([r.status, r.retryAfterSeconds, /LEDGER3_MINT_SEED_SECRET/.test(r.log), /SECRET|key/i.test(r.error)], [503, undefined, true, false]);
});

const REGISTER = { organiser: ORGANISER, eventEndTs: 2_000_000_000 } as unknown as Parameters<typeof registerEventOnChain>[2];

/** Records what a registration asked to send, then reverts it so nothing is sent. */
function recordSend(sent: string[]): typeof answer {
  return (m, params) => {
    switch (m) {
      case "eth_getTransactionCount": return { result: "0x0" };
      case "eth_estimateGas":
        sent.push(callData(params));
        return { error: { code: 3, message: "execution reverted", data: iface.encodeErrorResult("InvalidEventEnd", []) } };
      case "eth_gasPrice": case "eth_maxPriorityFeePerGas": return { result: "0x1" };
      default: return { result: null };
    }
  };
}

test("a registration names the organiser key beside the organiser, and without one is never sent", async () => {
  const sent: string[] = [];
  answer = recordSend(sent);
  await assert.rejects(() => registerEventOnChain(7, MANIFEST, { ...REGISTER, organiserKey: ORG_KEY }));
  assert.equal(sent.length, 1);
  const args = iface.decodeFunctionData("registerEvent", sent[0]!);
  assert.deepEqual([args[0].toLowerCase(), args[1].toLowerCase(), args[2]], [ORGANISER, ORG_KEY, 7n]);
  await assert.rejects(() => registerEventOnChain(7, MANIFEST, REGISTER), (e: unknown) => e instanceof OrganiserKeyRequiredError);
  assert.equal(sent.length, 1);
});

const BLOCK = { hash: "0x" + "b1".repeat(32), parentHash: "0x" + "b0".repeat(32), number: "0x10", timestamp: "0x68000000", nonce: "0x0000000000000000", difficulty: "0x0", gasLimit: "0x1c9c380", gasUsed: "0x0", miner: ORGANISER, extraData: "0x", baseFeePerGas: "0x1", transactions: [] };
/** The block each read named. */
let pinnedTo: unknown[] = [];

/** `getEvent` says `owners.length` are sold; `slotOwner` answers from `owners`, null = that read fails. */
function slotsOf(owners: (string | null)[]): typeof answer {
  return (m, params) => {
    if (m === "eth_blockNumber") return { result: "0x10" };
    if (m === "eth_getBlockByNumber") return { result: BLOCK };
    if (m !== "eth_call") return { result: null };
    pinnedTo.push(params[1]);
    const data = callData(params);
    if (data.startsWith(iface.getFunction("getEvent")!.selector)) {
      return { result: iface.encodeFunctionResult("getEvent", [100, owners.length, ORGANISER, MANIFEST]) };
    }
    const [calls] = mc.decodeFunctionData("aggregate3", data) as unknown as [Array<{ callData: string }>];
    return {
      result: mc.encodeFunctionResult("aggregate3", [calls.map((c) => {
        if (c.callData.startsWith(mc.getFunction("getBlockNumber")!.selector)) return [true, mc.encodeFunctionResult("getBlockNumber", [16])];
        if (c.callData.startsWith(iface.getFunction("getEvent")!.selector)) return [true, iface.encodeFunctionResult("getEvent", [100, owners.length, ORGANISER, MANIFEST])];
        const slot = Number(mc.decodeFunctionData("slotOwner", c.callData)[1]);
        const o = owners[slot];
        return o === null || o === undefined ? [false, "0x"] : [true, mc.encodeFunctionResult("slotOwner", [o])];
      })]),
    };
  };
}

const holder = "0x" + "ab".repeat(20);
const holding = (eventId: string) =>
  getOnChainHolding({ holder: getAddress(holder) as `0x${string}`, onChainEventId: eventId, chainId: CHAIN, manifestRef: MANIFEST.slice(2) as never });

test("holdings are the slots the holder has NOW: a replaced ticket's new owner, never its old one", async () => {
  const id = "0x" + "e1".repeat(32);
  answer = slotsOf([holder, "0x" + "cd".repeat(20), holder]);
  assert.deepEqual((await holding(id)).slots, [0, 2]);
  assert.ok(!asked.includes("eth_getLogs"), "claim logs miss a replaced ticket's new owner");
  // All of an event's slots at ONE block: a ticket moving meanwhile is neither missed nor counted twice.
  const pinned = pinnedTo.filter((t) => typeof t === "object" && t !== null) as Array<{ blockHash: string }>;
  assert.ok(pinned.length >= 2 && pinned.every((t) => t.blockHash === BLOCK.hash));
  // Slot 0 is replaced a moment later: read again at once, from no cache (ethers keeps an identical call 250 ms).
  await new Promise((r) => setTimeout(r, 300));
  answer = slotsOf(["0x" + "cd".repeat(20), "0x" + "cd".repeat(20), holder]);
  assert.deepEqual((await holding(id)).slots, [2]);
});

test("a ticket that cannot be read makes the holding unknown, not smaller", async () => {
  answer = slotsOf([holder, null, holder]);
  await assert.rejects(() => holding("0x" + "e2".repeat(32)), /could not be read/);
});

test("a version 3 end can move, so it is not remembered for good", async () => {
  let reads = 0;
  const read = async () => (reads++, 2_000_000_000);
  const at = (now: number, version: EventContractTarget["version"], id: string) =>
    chainEventEndMsAt({ ...LEDGER3, version }, id, read as never, now);
  const [a, b] = ["0x" + "f1".repeat(32), "0x" + "f2".repeat(32)];
  for (const now of [0, 59_000, 61_000]) await at(now, "ledger3", a);
  assert.equal(reads, 2, "read again after a minute");
  reads = 0;
  for (const now of [0, 61_000, 9e9]) await at(now, "ledger", b);
  assert.equal(reads, 1, "version 1's never moves");
});

test("each refused organiser key has its own answer, and only a passing cause invites another try", () => {
  const answers = (["not_account", "not_a_key", "moving", "mismatch", "rotated_without_key", "unavailable"] as const).map((reason) => {
    const { status, body } = registerOnChainErrorResponse(new AccountKeyRuleError(reason)) as { status: number; body: { error: string; message: string } };
    return [reason, status, body.error, /moment|minute/.test(body.message)];
  });
  assert.deepEqual(answers, [
    ["not_account", 409, "organiser_not_account", false],
    ["not_a_key", 409, "organiser_key_invalid", false],
    ["moving", 409, "organiser_key_moving", true],
    ["mismatch", 409, "organiser_key_mismatch", false],
    ["rotated_without_key", 409, "organiser_key_not_moved", false],
    ["unavailable", 503, "organiser_key_unavailable", true],
  ]);
  assert.equal(REGISTER_REFUSALS.endOver.includes("already ended"), true);
});
