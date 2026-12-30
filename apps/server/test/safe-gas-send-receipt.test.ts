/**
 * `send` and `receipt` (Phase 4 rules 24-28): only ops this server sponsored are relayed or looked up,
 * the owner's signature is checked here with the server's clock, a send is forwarded once, and a
 * receipt is the EntryPoint's own event read from our Base RPC, every field checked.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { planAddOwner } from "@woco/shared/safe/calls";
import { BundlerError } from "../src/lib/safe-gas/bundler.js";
import { USER_OPERATION_EVENT_TOPIC } from "../src/lib/safe-gas/base-chain.js";
import { matchUserOpEvent, SafeSponsorError, type SafeSponsorRefusal } from "../src/lib/safe-gas/policy.js";
import { A1, A2, A3, ACCOUNT, body, deployedState, harness, IP, K1, K2, K3, NOW_S, ownerSignature, type Harness } from "./safe-gas-fixtures.js";

async function refused(p: Promise<unknown>, code: SafeSponsorRefusal, what?: string): Promise<void> {
  try {
    await p;
  } catch (e) {
    assert.ok(e instanceof SafeSponsorError, `${what ?? code}: ${String(e)}`);
    assert.equal(e.code, code, `${what ?? code}: ${e.message}`);
    return;
  }
  assert.fail(`${what ?? code}: went through`);
}

async function sponsored(h: Harness = harness()) {
  h.chain.state = deployedState({ owners: [A2, A1] });
  const b = body(planAddOwner([A2, A1], A3));
  const answer = await h.policy.sponsor(b, h.caller);
  return { h, b, answer };
}

const t6 = (n: number) => n.toString(16).padStart(12, "0");

// ── send ─────────────────────────────────────────────────────────────────────

test("send: the owner's signature for an op this server sponsored, forwarded with it", async () => {
  const { h, b, answer } = await sponsored();
  const { signature } = ownerSignature(b, answer, K1);
  const r = await h.policy.send({ userOpHash: answer.userOpHash, signature }, IP);
  assert.equal(r.userOpHash, answer.userOpHash);
  assert.equal(h.bundler.sent.length, 1);
  const s = h.bundler.sent[0]!;
  assert.equal(s.signature, signature.toLowerCase());
  assert.equal(s.paymaster, answer.paymasterAndData.slice(0, 42));
  assert.equal(s.callGasLimit, answer.gas.callGasLimit);
  // Any owner at sponsor time may sign (A2 is listed too).
  const two = await sponsored();
  await two.h.policy.send({ userOpHash: two.answer.userOpHash, signature: ownerSignature(two.b, two.answer, K2).signature }, IP);
});

test("send: an unknown hash is refused without any upstream call", async () => {
  const { h } = await sponsored();
  await refused(h.policy.send({ userOpHash: `0x${"ab".repeat(32)}`, signature: "0x" }, IP), "unknown_op");
  await refused(h.policy.send({ userOpHash: "0x12", signature: "0x" }, IP), "bad_request");
  await refused(h.policy.send(null, IP), "bad_request");
  assert.equal(h.bundler.sent.length, 0);
});

test("send (rule 24): exactly 77 bytes, valid from now, expiring within five minutes, signed by an owner", async () => {
  const { h, b, answer } = await sponsored();
  const good = ownerSignature(b, answer, K1).signature;
  const send = (signature: unknown) => h.policy.send({ userOpHash: answer.userOpHash, signature }, IP);
  await refused(send(good.slice(0, -2)), "bad_request", "76 bytes");
  await refused(send(`${good}00`), "bad_request", "78 bytes");
  await refused(send(42), "bad_request", "not a string");
  await refused(send(ownerSignature(b, answer, K1, { validAfter: NOW_S - 1 }).signature), "bad_request", "validAfter not 0");
  await refused(send(ownerSignature(b, answer, K1, { validUntil: NOW_S }).signature), "bad_request", "expired");
  await refused(send(ownerSignature(b, answer, K1, { validUntil: NOW_S + 301 }).signature), "bad_request", "past five minutes");
  await refused(send(ownerSignature(b, answer, K3).signature), "not_your_account", "a key not on the account");
  // Times that are not the signed ones: A1's signature over +180, relabelled +200.
  const relabelled = `0x${t6(0)}${t6(NOW_S + 200)}${good.slice(26)}`;
  await refused(send(relabelled), "not_your_account", "times outside the signature");
  assert.equal(h.bundler.sent.length, 0);
  await send(ownerSignature(b, answer, K1, { validUntil: NOW_S + 300 }).signature);
  assert.equal(h.bundler.sent.length, 1);
});

test("send: the owners are those at sponsor time; a key added after cannot sign it", async () => {
  const { h, b, answer } = await sponsored();
  h.chain.state = deployedState({ owners: [A3, A2, A1] });
  await refused(h.policy.send({ userOpHash: answer.userOpHash, signature: ownerSignature(b, answer, K3).signature }, IP), "not_your_account");
});

test("send (rule 25): forwarded once; repeats, concurrent or later, get the first outcome", async () => {
  const { h, b, answer } = await sponsored();
  let release!: () => void;
  h.bundler.sendGate = new Promise<void>((r) => (release = r));
  const sig = ownerSignature(b, answer, K1).signature;
  const p1 = h.policy.send({ userOpHash: answer.userOpHash, signature: sig }, IP);
  const p2 = h.policy.send({ userOpHash: answer.userOpHash, signature: ownerSignature(b, answer, K2).signature }, IP);
  release();
  await Promise.all([p1, p2]);
  await h.policy.send({ userOpHash: answer.userOpHash, signature: sig }, IP);
  assert.equal(h.bundler.sent.length, 1);
  // A refusal is remembered too.
  const r = await sponsored();
  r.h.bundler.sendError = new BundlerError("AA23 reverted", "rejected");
  const s = ownerSignature(r.b, r.answer, K1).signature;
  await refused(r.h.policy.send({ userOpHash: r.answer.userOpHash, signature: s }, IP), "not_payable");
  r.h.bundler.sendError = null;
  await refused(r.h.policy.send({ userOpHash: r.answer.userOpHash, signature: s }, IP), "not_payable");
  assert.equal(r.h.bundler.sent.length, 1);
});

test("send (finding 6): a forward lost to the network, an HTTP status or a rate limit is forwarded again, three forwards in all", async () => {
  for (const kind of ["network", "http", "rate-limited"] as const) {
    const { h, b, answer } = await sponsored();
    const send = () => h.policy.send({ userOpHash: answer.userOpHash, signature: ownerSignature(b, answer, K1).signature }, IP);
    h.bundler.sendError = new BundlerError("eth_sendUserOperation: no answer", kind);
    await refused(send(), "unavailable", `${kind} 1`);
    await refused(send(), "unavailable", `${kind} 2`);
    h.bundler.sendError = null;
    assert.equal((await send()).userOpHash, answer.userOpHash, `${kind}: the third forward goes through`);
    assert.equal(h.bundler.sent.length, 3, kind);
    // Accepted: repeats get it with no upstream call.
    await send();
    assert.equal(h.bundler.sent.length, 3, kind);
  }
  // At most three forwards: the third failure is remembered.
  const { h, b, answer } = await sponsored();
  const send = () => h.policy.send({ userOpHash: answer.userOpHash, signature: ownerSignature(b, answer, K1).signature }, IP);
  h.bundler.sendError = new BundlerError("HTTP 502", "http");
  for (let i = 0; i < 3; i++) await refused(send(), "unavailable", `try ${i + 1}`);
  h.bundler.sendError = null;
  await refused(send(), "unavailable", "the fourth try is not forwarded");
  assert.equal(h.bundler.sent.length, 3);
  // A retry after the paymaster's window is stale, not forwarded.
  const late = harness();
  late.bundler.validity = 60;
  const r = await sponsored(late);
  late.bundler.sendError = new BundlerError("no answer", "network");
  const s = ownerSignature(r.b, r.answer, K1).signature;
  await refused(late.policy.send({ userOpHash: r.answer.userOpHash, signature: s }, IP), "unavailable");
  late.bundler.sendError = null;
  late.clock.ms += 60_000;
  await refused(late.policy.send({ userOpHash: r.answer.userOpHash, signature: s }, IP), "stale");
  assert.equal(late.bundler.sent.length, 1);
});

/** Pimlico's answer, MEASURED on Base 12-05 (5b2 paid gate), to the same op sent again while it waits to be included. */
const ALREADY_KNOWN = () => new BundlerError("eth_sendUserOperation: Already known", "known", -32602);

test("send (5b2 gate 12-05): a re-forward answered 'Already known' is accepted - the op is in the mempool; not an outage", async () => {
  const { h, b, answer } = await sponsored();
  const send = () => h.policy.send({ userOpHash: answer.userOpHash, signature: ownerSignature(b, answer, K1).signature }, IP);
  // The first forward arrived; its answer was lost.
  h.bundler.sendError = new BundlerError("eth_sendUserOperation: failed", "network");
  await refused(send(), "unavailable", "the lost answer");
  assert.equal(h.policy.health().bundlerFailuresInARow, 1);
  h.bundler.sendError = ALREADY_KNOWN();
  assert.equal((await send()).userOpHash, answer.userOpHash, "the re-forward is accepted");
  const health = h.policy.health();
  assert.equal(health.bundlerFailuresInARow, 0, "Pimlico answered sensibly: the streak clears");
  assert.equal(health.sent24h, 1, "counted as sent");
  assert.equal((health.inFlight as { sentAwaitingReceipt: number }).sentAwaitingReceipt, 1, "awaiting its receipt");
  // Accepted: repeats get it with no upstream call.
  h.bundler.sendError = null;
  await send();
  assert.equal(h.bundler.sent.length, 2);
});

test("send: 'Already known' on a FIRST forward is accepted too (the same signed op reached the bundler another way)", async () => {
  const { h, b, answer } = await sponsored();
  h.bundler.sendError = ALREADY_KNOWN();
  assert.equal((await h.policy.send({ userOpHash: answer.userOpHash, signature: ownerSignature(b, answer, K1).signature }, IP)).userOpHash, answer.userOpHash);
  assert.equal(h.policy.health().bundlerFailuresInARow, 0);
  assert.equal(h.policy.health().sent24h, 1);
});

test("send: only kind 'known' is an op taken - the same words or code under another kind are not", async () => {
  const others = [
    new BundlerError("eth_sendUserOperation: Already known", "http", -32602),
    new BundlerError("eth_sendUserOperation: Already known", "rejected", -32500),
    new BundlerError("eth_sendUserOperation: failed", "network"),
  ];
  for (const e of others) {
    const { h, b, answer } = await sponsored();
    h.bundler.sendError = e;
    await assert.rejects(h.policy.send({ userOpHash: answer.userOpHash, signature: ownerSignature(b, answer, K1).signature }, IP), SafeSponsorError, e.message);
    assert.equal(h.policy.health().sent24h, 0, e.message);
  }
});

test("send (finding 6): a refused or unanswered send is neither awaiting a receipt nor 'never landed'", async () => {
  // Refused by the bundler's simulation.
  const r = await sponsored();
  r.h.bundler.sendError = new BundlerError("AA23 reverted", "rejected");
  await refused(r.h.policy.send({ userOpHash: r.answer.userOpHash, signature: ownerSignature(r.b, r.answer, K1).signature }, IP), "not_payable");
  assert.equal(r.h.policy.health().sent24h, 0);
  assert.equal((r.h.policy.health().inFlight as { sentAwaitingReceipt: number }).sentAwaitingReceipt, 0);
  r.h.clock.ms += 601_000;
  await r.h.policy.sweep();
  assert.equal(r.h.policy.health().neverLanded24h, 0);
  // Unanswered (the network): it may still have reached the bundler, so the sweep looks once, and
  // still does not call it never-landed.
  const n = await sponsored();
  n.h.bundler.sendError = new BundlerError("no answer", "network");
  await refused(n.h.policy.send({ userOpHash: n.answer.userOpHash, signature: ownerSignature(n.b, n.answer, K1).signature }, IP), "unavailable");
  assert.equal((n.h.policy.health().inFlight as { sentAwaitingReceipt: number }).sentAwaitingReceipt, 0);
  n.h.clock.ms += 601_000;
  await n.h.policy.sweep();
  assert.equal(n.h.chain.counts.logs, 1, "looked once");
  assert.equal(n.h.policy.health().neverLanded24h, 0);
});

test("send: past the paymaster's window it is 'stale' and nothing goes upstream", async () => {
  const h = harness();
  h.bundler.validity = 60;
  const r = await sponsored(h);
  const signature = ownerSignature(r.b, r.answer, K1).signature;
  h.clock.ms += 60_000;
  await refused(h.policy.send({ userOpHash: r.answer.userOpHash, signature }, IP), "stale");
  assert.equal(h.bundler.sent.length, 0);
});

test("send: the nonce spent by another op (AA25) is 'stale', any other simulation refusal 'not payable'", async () => {
  const r = await sponsored();
  r.h.bundler.sendError = new BundlerError("eth_sendUserOperation: UserOperation reverted with reason: AA25 invalid account nonce", "rejected");
  await refused(r.h.policy.send({ userOpHash: r.answer.userOpHash, signature: ownerSignature(r.b, r.answer, K1).signature }, IP), "stale");
});

test("send (rule 25): the bundler must name our hash", async () => {
  const { h, b, answer } = await sponsored();
  h.bundler.sendHash = `0x${"cd".repeat(32)}`;
  await refused(h.policy.send({ userOpHash: answer.userOpHash, signature: ownerSignature(b, answer, K1).signature }, IP), "unavailable");
});

test("send: a record past its paymaster window and grace is gone", async () => {
  const { h, b, answer } = await sponsored();
  h.clock.ms += (600 + 20 * 60 + 1) * 1000;
  await refused(h.policy.send({ userOpHash: answer.userOpHash, signature: ownerSignature(b, answer, K1).signature }, IP), "unknown_op");
});

test("send: 120 an hour per network", async () => {
  const { h } = await sponsored();
  for (let i = 0; i < 120; i++) await refused(h.policy.send({ userOpHash: `0x${"ab".repeat(32)}`, signature: "0x" }, IP), "unknown_op");
  await refused(h.policy.send({ userOpHash: `0x${"ab".repeat(32)}`, signature: "0x" }, IP), "rate_limited");
});

// ── receipt ──────────────────────────────────────────────────────────────────

const word = (n: bigint | number) => BigInt(n).toString(16).padStart(64, "0");
const topic = (a: string) => `0x${a.slice(2).padStart(64, "0")}`;

function logFor(answer: { userOpHash: string; paymasterAndData: string }, over: Record<string, unknown> = {}) {
  return {
    address: "0x0000000071727De22E5E9d8BAf0edAc6f37da032",
    topics: [USER_OPERATION_EVENT_TOPIC, answer.userOpHash, topic(ACCOUNT), topic(answer.paymasterAndData.slice(0, 42))],
    data: `0x${word(5)}${word(1)}${word(3_400_000_000_000n)}${word(400_000)}`,
    blockNumber: "0x3e9",
    removed: false,
    ...over,
  };
}

test("receipt: only a stored hash, and nothing upstream for any other", async () => {
  const { h } = await sponsored();
  assert.equal(await h.policy.receipt(`0x${"ab".repeat(32)}`, IP), null);
  assert.equal(h.chain.counts.logs, 0);
  await refused(h.policy.receipt("0x12", IP), "bad_request");
});

test("receipt (rule 27): the EntryPoint's event, from the sponsor-read block, once found remembered; spend recorded", async () => {
  const { h, answer } = await sponsored();
  h.chain.logs = [];
  assert.equal(await h.policy.receipt(answer.userOpHash, IP), null);
  // Re-asked within 2 s: no new read.
  assert.equal(await h.policy.receipt(answer.userOpHash, IP), null);
  assert.equal(h.chain.counts.logs, 1);
  h.clock.ms += 2_000;
  h.chain.logs = [logFor(answer)];
  assert.deepEqual(await h.policy.receipt(answer.userOpHash, IP), { success: true, block: 1001 });
  assert.deepEqual(await h.policy.receipt(answer.userOpHash.toUpperCase().replace("0X", "0x"), IP), { success: true, block: 1001 });
  assert.equal(h.chain.counts.logs, 2);
  const hl = h.policy.health();
  assert.equal(hl.spendWei24h, "3400000000000");
  assert.equal(hl.landed24h, 1);
});

test("finding 9: one journald line at sponsor and one at the receipt (the bill's only record), no key material", async () => {
  const lines: string[] = [];
  const orig = console.log;
  console.log = (...a: unknown[]) => void lines.push(a.map(String).join(" "));
  let r: Awaited<ReturnType<typeof sponsored>>;
  try {
    r = await sponsored();
  } finally {
    console.log = orig;
  }
  const { h, answer } = r;
  const at = lines.filter((l) => l.includes(answer.userOpHash));
  assert.equal(at.length, 1, lines.join("\n"));
  assert.ok(at[0]!.includes(ACCOUNT) && at[0]!.includes("class=standard") && /maxCostWei=[1-9]\d*\b/.test(at[0]!), at[0]);
  lines.length = 0;
  h.chain.logs = [logFor(answer)];
  console.log = (...a: unknown[]) => void lines.push(a.map(String).join(" "));
  try {
    await h.policy.receipt(answer.userOpHash, IP);
    h.clock.ms += 3_000;
    await h.policy.receipt(answer.userOpHash, IP);
  } finally {
    console.log = orig;
  }
  assert.equal(lines.length, 1, `once, when found: ${lines.join("\n")}`);
  const l = lines[0]!;
  assert.ok(l.includes(answer.userOpHash) && /block=1001\b/.test(l) && l.includes("success=true") && /actualGasCostWei=3400000000000\b/.test(l), l);
});

test("receipt (rule 27): every field of the log is checked", async () => {
  const bad: [string, Record<string, unknown>][] = [
    ["another contract", { address: "0x5ff137d4b0fdcd49dca30c7cf57e578a026d2789" }],
    ["removed", { removed: true }],
    ["another event", { topics: [`0x${"11".repeat(32)}`] }],
    ["three topics", { topics: [USER_OPERATION_EVENT_TOPIC, `0x${"00".repeat(32)}`, topic(ACCOUNT)] }],
    ["another op's hash", { otherHash: true }],
    ["another sender", { sender: true }],
    ["another paymaster", { paymaster: true }],
    ["another nonce", { data: `0x${word(6)}${word(1)}${word(1)}${word(1)}` }],
    ["success word 2", { data: `0x${word(5)}${word(2)}${word(1)}${word(1)}` }],
    ["short data", { data: `0x${word(5)}${word(1)}${word(1)}` }],
    ["block NaN", { blockNumber: "0xzz" }],
    ["block 0", { blockNumber: "0x0" }],
    ["block before the read", { blockNumber: "0x3e7" }],
    ["block past safe integers", { blockNumber: `0x${"f".repeat(16)}` }],
    ["block as a number", { blockNumber: 1001 }],
  ];
  for (const [what, over] of bad) {
    const { h, answer } = await sponsored();
    const log = logFor(answer, over);
    if (over.sender) log.topics[2] = topic(A3);
    if (over.paymaster) log.topics[3] = topic(A3);
    if (over.otherHash) log.topics[1] = `0x${"ee".repeat(32)}`;
    if (what === "another event") log.topics = [`0x${"11".repeat(32)}`, answer.userOpHash, topic(ACCOUNT), topic(answer.paymasterAndData.slice(0, 42))];
    h.chain.logs = [log];
    assert.equal(await h.policy.receipt(answer.userOpHash, IP), null, what);
  }
  // A good log after a bad one is still found; a reverted op is found as one.
  const { h, answer } = await sponsored();
  h.chain.logs = [logFor(answer, { removed: true }), logFor(answer, { data: `0x${word(5)}${word(0)}${word(9)}${word(9)}` })];
  assert.deepEqual(await h.policy.receipt(answer.userOpHash, IP), { success: false, block: 1001 });
  assert.equal(h.policy.health().reverted24h, 1);
  // Not a list at all.
  const n = await sponsored();
  n.h.chain.logs = { result: [] };
  assert.equal(await n.h.policy.receipt(n.answer.userOpHash, IP), null);
});

test("receipt: our RPC down is unavailable, never a 'not landed'", async () => {
  const { h, answer } = await sponsored();
  h.chain.logsError = true;
  await refused(h.policy.receipt(answer.userOpHash, IP), "unavailable");
});

test("matchUserOpEvent: the real event of the key-ring deploy on Base (12-03)", () => {
  const log = {
    address: "0x0000000071727de22e5e9d8baf0edac6f37da032",
    topics: [
      "0x49628fd1471006c1482da88028e9ce4dbb080b815c9b0344d39e5a8e6ec1419f",
      "0xc3beb92983dbde40f8d3a92a576614aa46ed819a89bd390035c9f30ae2b56cdb",
      "0x000000000000000000000000b3fb736ec0c92f110dfa8ac654b9c210cd38d5da",
      "0x000000000000000000000000777777777777aec03fd955926dbf81597e66834c",
    ],
    data: "0x0000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000100000000000000000000000000000000000000000000000000000318b45aada00000000000000000000000000000000000000000000000000000000000085e78",
    blockNumber: "0x3e4e558",
    logIndex: "0x46",
    removed: false,
  };
  const expect = {
    userOpHash: "0xc3beb92983dbde40f8d3a92a576614aa46ed819a89bd390035c9f30ae2b56cdb",
    sender: "0xb3fb736ec0c92f110dfa8ac654b9c210cd38d5da",
    paymaster: "0x777777777777aec03fd955926dbf81597e66834c",
    nonce: 0n,
    fromBlock: 65_332_500,
  };
  assert.deepEqual(matchUserOpEvent([log], expect), { success: true, block: 65_332_568, actualGasCost: 0x318b45aada0n });
  assert.equal(matchUserOpEvent([log], { ...expect, fromBlock: 65_332_569 }), null);
});

test("sweep: a sent op that never landed is counted once its paymaster window passes; records then age out", async () => {
  const { h, b, answer } = await sponsored();
  await h.policy.send({ userOpHash: answer.userOpHash, signature: ownerSignature(b, answer, K1).signature }, IP);
  // An op sponsored and never sent is not "never landed", but is looked for: another bundler may have had it.
  h.chain.state = deployedState({ owners: [A2, A1], nonce: 6n });
  await h.policy.sponsor(body(planAddOwner([A2, A1], "0x00000000000000000000000000000000000000c5"), { nonce: "6" }), h.caller);
  assert.deepEqual(h.policy.health().inFlight, { preparing: 0, sponsoredNotSent: 1, sentAwaitingReceipt: 1 });
  h.clock.ms += 601_000;
  await h.policy.sweep();
  assert.equal(h.policy.health().neverLanded24h, 1);
  assert.equal(h.chain.counts.logs, 2, "each looked for once");
  h.clock.ms += 20 * 60_000;
  await h.policy.sweep();
  assert.equal(await h.policy.receipt(answer.userOpHash, IP), null);
  assert.equal(h.chain.counts.logs, 2, "an aged-out record is not looked up");
});

test("no refusal, health field or forwarded op carries anything but the op (no key material)", async () => {
  const { h, b, answer } = await sponsored();
  await h.policy.send({ userOpHash: answer.userOpHash, signature: ownerSignature(b, answer, K1).signature }, IP);
  const text = JSON.stringify(h.policy.health()) + JSON.stringify(h.bundler.sent);
  assert.ok(!/apikey/i.test(text));
  void A1;
});
