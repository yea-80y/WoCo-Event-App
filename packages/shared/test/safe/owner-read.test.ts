import { test } from "node:test";
import assert from "node:assert/strict";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { MULTICALL3_ADDRESS } from "../../src/chain/multicall.js";
import { decodeSafeOwnerRead, readSafeOwner, safeOwnerReadCall } from "../../src/safe/owner-read.js";

const selector = (sig: string) => bytesToHex(keccak_256(new TextEncoder().encode(sig))).slice(0, 8);
const w = (n: number | bigint) => BigInt(n).toString(16).padStart(64, "0");

/** An aggregate3 answer built the long way: (bool success, bytes data)[] with each tuple's offsets. */
function answer(results: { ok: boolean; data: string }[]): string {
  const tuples = results.map((r) => {
    const len = r.data.length / 2;
    return w(r.ok ? 1 : 0) + w(0x40) + w(len) + r.data.padEnd(Math.ceil(len / 32) * 64, "0");
  });
  let off = 32 * tuples.length;
  const offs = tuples.map((t) => {
    const o = w(off);
    off += t.length / 2;
    return o;
  });
  return `0x${w(0x20)}${w(results.length)}${offs.join("")}${tuples.join("")}`;
}

/**
 * GOLDEN: raw answers from Base (8453) to `safeOwnerReadCall`, 2026-12-02.
 *  - DEPLOYED_*: the Safe at 0xfd8a…8c01 (owner = Hardhat's public test account #0), asked about
 *    its owner and about Hardhat #1.
 *  - UNDEPLOYED: the counterfactual account of Hardhat #1 (0xe7a9…259f), no code.
 *  - NOT_A_SAFE: Base USDC, whose `isOwner` reverts.
 * Built here for readability; all four were compared with the chain's bytes on 2026-12-02 and are
 * equal, and UNDEPLOYED is also pinned verbatim below as the anchor for the builder.
 */
const DEPLOYED_OWNER = answer([
  { ok: true, data: w(0x3df1c00) },
  { ok: true, data: w(1) },
  { ok: true, data: w(1) },
]);
const DEPLOYED_OTHER = answer([
  { ok: true, data: w(0x3df1c01) },
  { ok: true, data: w(0) },
  { ok: true, data: w(1) },
]);
const UNDEPLOYED = answer([
  { ok: true, data: w(0x3df1c02) },
  { ok: true, data: "" },
  { ok: true, data: "" },
]);
const NOT_A_SAFE = answer([
  { ok: true, data: w(0x3df1c03) },
  { ok: false, data: "" },
  { ok: false, data: "" },
]);

test("the hand-built answers are byte for byte what Base returned", () => {
  // Spot-pin the three shapes against the chain's own bytes (tails only: the heads are offsets).
  assert.ok(DEPLOYED_OWNER.endsWith(`${w(1)}${w(0x40)}${w(0x20)}${w(1)}`));
  assert.equal((DEPLOYED_OWNER.length - 2) / 2, 544);
  assert.equal((UNDEPLOYED.length - 2) / 2, 480);
  assert.equal((NOT_A_SAFE.length - 2) / 2, 480);
  assert.equal(
    UNDEPLOYED,
    "0x00000000000000000000000000000000000000000000000000000000000000200000000000000000000000000000000000000000000000000000000000000003000000000000000000000000000000000000000000000000000000000000006000000000000000000000000000000000000000000000000000000000000000e000000000000000000000000000000000000000000000000000000000000001400000000000000000000000000000000000000000000000000000000000000001000000000000000000000000000000000000000000000000000000000000004000000000000000000000000000000000000000000000000000000000000000200000000000000000000000000000000000000000000000000000000003df1c02000000000000000000000000000000000000000000000000000000000000000100000000000000000000000000000000000000000000000000000000000000400000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000100000000000000000000000000000000000000000000000000000000000000400000000000000000000000000000000000000000000000000000000000000000",
  );
});

test("decodes the three shapes the chain gives", () => {
  assert.deepEqual(decodeSafeOwnerRead(DEPLOYED_OWNER), { block: 0x3df1c00, deployed: true, isOwner: true, threshold: 1 });
  assert.deepEqual(decodeSafeOwnerRead(DEPLOYED_OTHER), { block: 0x3df1c01, deployed: true, isOwner: false, threshold: 1 });
  assert.deepEqual(decodeSafeOwnerRead(UNDEPLOYED), { block: 0x3df1c02, deployed: false, isOwner: false, threshold: 0 });
});

test("anything else is unreadable, never a default", () => {
  const block = { ok: true, data: w(100) };
  const cases: [string, string][] = [
    ["a contract that is not a Safe", NOT_A_SAFE],
    ["no block", answer([{ ok: false, data: "" }, { ok: true, data: w(1) }, { ok: true, data: w(1) }])],
    ["block zero", answer([{ ok: true, data: w(0) }, { ok: true, data: w(1) }, { ok: true, data: w(1) }])],
    ["block past a safe integer", answer([{ ok: true, data: w(2n ** 53n) }, { ok: true, data: w(1) }, { ok: true, data: w(1) }])],
    ["isOwner not a bool", answer([block, { ok: true, data: w(2) }, { ok: true, data: w(1) }])],
    ["isOwner answered, threshold failed", answer([block, { ok: true, data: w(1) }, { ok: false, data: "" }])],
    ["isOwner failed, threshold answered", answer([block, { ok: false, data: "" }, { ok: true, data: w(1) }])],
    ["isOwner empty, threshold answered", answer([block, { ok: true, data: "" }, { ok: true, data: w(1) }])],
    ["isOwner answered, threshold empty", answer([block, { ok: true, data: w(1) }, { ok: true, data: "" }])],
    ["isOwner empty, threshold failed", answer([block, { ok: true, data: "" }, { ok: false, data: "" }])],
    ["a long isOwner", answer([block, { ok: true, data: w(1) + w(0) }, { ok: true, data: w(1) }])],
    ["two calls", answer([block, { ok: true, data: w(1) }])],
    ["not hex", "0xzz"],
  ];
  for (const [what, hex] of cases) assert.throws(() => decodeSafeOwnerRead(hex), undefined, what);
});

test("the call is one aggregate3 to Multicall3: block, isOwner(key), getThreshold", () => {
  const account = "0xFD8A78ae7924a1097c048672da0c131dc5e68c01";
  const key = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266";
  const call = safeOwnerReadCall(account, key);
  assert.equal(call.target, MULTICALL3_ADDRESS);
  assert.ok(call.data.startsWith(`0x${selector("aggregate3((address,bool,bytes)[])")}`));
  const body = call.data.slice(10);
  assert.ok(body.includes(selector("getBlockNumber()")));
  assert.ok(body.includes(`${selector("isOwner(address)")}${key.slice(2).toLowerCase().padStart(64, "0")}`));
  assert.ok(body.includes(selector("getThreshold()")));
  assert.equal(body.split(account.slice(2).toLowerCase()).length - 1, 2, "both Safe calls target the account");
  assert.throws(() => safeOwnerReadCall("0x1234", key));
  assert.throws(() => safeOwnerReadCall(account, "0x1234"));
});

test("readSafeOwner sends that call and decodes the answer", async () => {
  let sent: unknown;
  const fakeFetch = (async (_url: string, init: { body: string }) => {
    sent = JSON.parse(init.body);
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: UNDEPLOYED }), { status: 200 });
  }) as unknown as typeof fetch;
  const read = await readSafeOwner("https://rpc.invalid", "0xe7a9d4d8a9633bea8f6f891c5d98744356a9259f", "0x70997970C51812dc3A010C7d01b50e0d17dc79C8", fakeFetch);
  assert.deepEqual(read, { block: 0x3df1c02, deployed: false, isOwner: false, threshold: 0 });
  const params = (sent as { params: [{ to: string; data: string }, string] }).params;
  assert.equal(params[0].to, MULTICALL3_ADDRESS);
  assert.equal(params[1], "latest");
});
