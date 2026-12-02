import { test } from "node:test";
import assert from "node:assert/strict";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { MULTICALL3_ADDRESS, RpcError } from "../../src/chain/multicall.js";
import {
  decodeSafeOwnersRead,
  readSafeOwners,
  SafeShapeError,
  safeOwnersReadCall,
  SAFE_MAX_OWNERS,
  SAFE_OWNER_READ_MAX_BYTES,
} from "../../src/safe/owner-read.js";

const selector = (sig: string) => bytesToHex(keccak_256(new TextEncoder().encode(sig))).slice(0, 8);
const w = (n: number | bigint) => BigInt(n).toString(16).padStart(64, "0");
const addr = (a: string) => a.slice(2).toLowerCase().padStart(64, "0");
const ownersData = (list: string[]) => w(0x20) + w(list.length) + list.map(addr).join("");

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

const HH0 = "0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266";
const A = "0x00000000000000000000000000000000000000a1";
const B = "0x00000000000000000000000000000000000000b2";
const C = "0x00000000000000000000000000000000000000c3";

/**
 * GOLDEN: Base (8453) answers to `safeOwnersReadCall`, 2026-12-02, blocks 0x3df2f35-37.
 *  - DEPLOYED: the Safe at 0xfd8a…8c01 (one owner, Hardhat's public test account #0, threshold 1).
 *  - UNDEPLOYED: Hardhat #1's counterfactual account (0xe7a9…259f), no code. A plain EOA answers the same.
 *  - NOT_A_SAFE: Base USDC: both Safe calls revert.
 *  - SINGLETON: the SafeL2 1.4.1 singleton: threshold 1 (its constructor locks it), getOwners reverts.
 * Built here for readability; each was compared with the chain's bytes and is equal (provenance:
 * woco-ops/safe-oracles/safe-owner-read-oracle.mts). DEPLOYED is also pinned verbatim.
 */
const DEPLOYED = answer([
  { ok: true, data: w(0x3df2f35) },
  { ok: true, data: ownersData([HH0]) },
  { ok: true, data: w(1) },
]);
const UNDEPLOYED = answer([
  { ok: true, data: w(0x3df2f35) },
  { ok: true, data: "" },
  { ok: true, data: "" },
]);
const NOT_A_SAFE = answer([
  { ok: true, data: w(0x3df2f36) },
  { ok: false, data: "" },
  { ok: false, data: "" },
]);
const SINGLETON = answer([
  { ok: true, data: w(0x3df2f37) },
  { ok: false, data: "" },
  { ok: true, data: w(1) },
]);

test("the hand-built deployed answer is byte for byte what Base returned", () => {
  assert.equal(
    DEPLOYED,
    `0x${[0x20, 3, 0x60, 0xe0, 0x1a0, 1, 0x40, 0x20, 0x3df2f35, 1, 0x40, 0x60, 0x20, 1].map(w).join("")}${addr(HH0)}${[1, 0x40, 0x20, 1].map(w).join("")}`,
  );
  assert.equal((DEPLOYED.length - 2) / 2, 608);
  assert.equal((UNDEPLOYED.length - 2) / 2, 480);
  assert.equal((NOT_A_SAFE.length - 2) / 2, 480);
  assert.equal((SINGLETON.length - 2) / 2, 512);
});

test("decodes the two shapes the chain gives for a WoCo account", () => {
  assert.deepEqual(decodeSafeOwnersRead(DEPLOYED), { block: 0x3df2f35, deployed: true, owners: [HH0], threshold: 1 });
  assert.deepEqual(decodeSafeOwnersRead(UNDEPLOYED), { block: 0x3df2f35, deployed: false, owners: [], threshold: 0 });
});

test("owners come back as a sorted lowercase set; threshold up to the owner count", () => {
  const read = (owners: string[], threshold: number) =>
    decodeSafeOwnersRead(answer([{ ok: true, data: w(7) }, { ok: true, data: ownersData(owners) }, { ok: true, data: w(threshold) }]));
  assert.deepEqual(read([C, A.toUpperCase().replace("0X", "0x"), B], 2), { block: 7, deployed: true, owners: [A, B, C], threshold: 2 });
  assert.equal(read([A, B, C], 3).threshold, 3);
  const many = Array.from({ length: SAFE_MAX_OWNERS }, (_, i) => `0x${(i + 2).toString(16).padStart(40, "0")}`);
  assert.equal(read(many, 1).owners.length, SAFE_MAX_OWNERS);
});

test("anything else is unreadable, never a default", () => {
  const block = { ok: true, data: w(100) };
  const one = { ok: true, data: w(1) };
  const owners = (data: string) => answer([block, { ok: true, data }, one]);
  const tooMany = Array.from({ length: SAFE_MAX_OWNERS + 1 }, (_, i) => `0x${(i + 2).toString(16).padStart(40, "0")}`);
  const cases: [string, string][] = [
    ["a contract that is not a Safe", NOT_A_SAFE],
    ["the singleton: a threshold with no owners", SINGLETON],
    ["no block", answer([{ ok: false, data: "" }, { ok: true, data: ownersData([A]) }, one])],
    ["block zero", answer([{ ok: true, data: w(0) }, { ok: true, data: ownersData([A]) }, one])],
    ["block past a safe integer", answer([{ ok: true, data: w(2n ** 53n) }, { ok: true, data: ownersData([A]) }, one])],
    ["a long block", answer([{ ok: true, data: w(100) + w(0) }, { ok: true, data: ownersData([A]) }, one])],
    ["owners answered, threshold failed", answer([block, { ok: true, data: ownersData([A]) }, { ok: false, data: "" }])],
    ["owners empty, threshold answered", answer([block, { ok: true, data: "" }, one])],
    ["owners answered, threshold empty", answer([block, { ok: true, data: ownersData([A]) }, { ok: true, data: "" }])],
    ["owners empty, threshold failed", answer([block, { ok: true, data: "" }, { ok: false, data: "" }])],
    ["a long threshold", answer([block, { ok: true, data: ownersData([A]) }, { ok: true, data: w(1) + w(0) }])],
    ["threshold zero", answer([block, { ok: true, data: ownersData([A]) }, { ok: true, data: w(0) }])],
    ["threshold above the owner count", answer([block, { ok: true, data: ownersData([A, B]) }, { ok: true, data: w(3) }])],
    ["threshold huge", answer([block, { ok: true, data: ownersData([A]) }, { ok: true, data: "f".repeat(64) }])],
    ["no owners", owners(ownersData([]))],
    ["too many owners", owners(ownersData(tooMany))],
    ["a wrong array offset", owners(w(0x40) + w(1) + addr(A))],
    ["a count longer than the list", owners(w(0x20) + w(2) + addr(A))],
    ["a list longer than the count", owners(w(0x20) + w(1) + addr(A) + addr(B))],
    ["a half word", owners(w(0x20) + w(1) + addr(A) + "00")],
    ["only an offset", owners(w(0x20))],
    ["a dirty address word", owners(w(0x20) + w(1) + `01${addr(A).slice(2)}`)],
    ["the zero address", owners(ownersData([`0x${"0".repeat(40)}`]))],
    ["the sentinel", owners(ownersData([`0x${"0".repeat(39)}1`]))],
    ["an owner twice", owners(ownersData([A, B, A]))],
    ["an owner twice, case apart", owners(ownersData([A, A.toUpperCase().replace("0X", "0x")]))],
    ["two calls", answer([block, { ok: true, data: ownersData([A]) }])],
    ["not hex", "0xzz"],
  ];
  // The read itself failed (no usable aggregate3 or block): unknown. Everything else answered with
  // code that is not an acceptable Safe: SafeShapeError, which a caller must never treat as unknown.
  const readFailed = new Set(["no block", "block zero", "block past a safe integer", "a long block", "two calls", "not hex"]);
  for (const [what, hex] of cases) {
    assert.throws(
      () => decodeSafeOwnersRead(hex),
      (e: unknown) => e instanceof Error && (e instanceof SafeShapeError) === !readFailed.has(what),
      what,
    );
  }
});

test("the call is one aggregate3 to Multicall3: block, getOwners, getThreshold on the account", () => {
  const account = "0xFD8A78ae7924a1097c048672da0c131dc5e68c01";
  const call = safeOwnersReadCall(account);
  assert.equal(call.target, MULTICALL3_ADDRESS);
  assert.ok(call.data.startsWith(`0x${selector("aggregate3((address,bool,bytes)[])")}`));
  const body = call.data.slice(10);
  for (const sig of ["getBlockNumber()", "getOwners()", "getThreshold()"]) assert.ok(body.includes(selector(sig)), sig);
  assert.equal(body.split(account.slice(2).toLowerCase()).length - 1, 2, "both Safe calls target the account");
  assert.equal(body.split(MULTICALL3_ADDRESS.slice(2)).length - 1, 1, "the block comes from Multicall3");
  assert.throws(() => safeOwnersReadCall("0x1234"));
  assert.throws(() => safeOwnersReadCall(42 as unknown as string));
});

const rpcBody = (result: string, pad = 0) => JSON.stringify({ jsonrpc: "2.0", id: 1, result }) + " ".repeat(pad);

test("readSafeOwners sends that call and decodes the answer", async () => {
  let sent: { params: [{ to: string; data: string }, string] } | undefined;
  const fakeFetch = (async (_url: string, init: { body: string }) => {
    sent = JSON.parse(init.body);
    return new Response(rpcBody(DEPLOYED), { status: 200 });
  }) as unknown as typeof fetch;
  const read = await readSafeOwners("https://rpc.invalid", "0xfd8a78ae7924a1097c048672da0c131dc5e68c01", fakeFetch);
  assert.deepEqual(read, { block: 0x3df2f35, deployed: true, owners: [HH0], threshold: 1 });
  assert.equal(sent!.params[0].to, MULTICALL3_ADDRESS);
  assert.equal(sent!.params[0].data, safeOwnersReadCall("0xfd8a78ae7924a1097c048672da0c131dc5e68c01").data);
  assert.equal(sent!.params[1], "latest");
});

const serveStatus = (status: number, body: string, headers: Record<string, string> = {}) =>
  (async () => new Response(body, { status, headers })) as unknown as typeof fetch;

test("an answer over the cap is refused as code that is not an owner set, declared or streamed; one at the cap is read", async () => {
  const account = "0xfd8a78ae7924a1097c048672da0c131dc5e68c01";
  const exact = rpcBody(DEPLOYED);
  const atCap = rpcBody(DEPLOYED, SAFE_OWNER_READ_MAX_BYTES - exact.length);
  assert.equal(atCap.length, SAFE_OWNER_READ_MAX_BYTES);
  const serve = (body: string, headers: Record<string, string> = {}) =>
    (async () => new Response(body, { status: 200, headers })) as unknown as typeof fetch;
  const oversize = (e: unknown) => e instanceof SafeShapeError && /larger than any owner set/.test(e.message);
  assert.equal((await readSafeOwners("https://rpc.invalid", account, serve(atCap))).threshold, 1);
  await assert.rejects(readSafeOwners("https://rpc.invalid", account, serve(`${atCap} `)), oversize);
  await assert.rejects(
    readSafeOwners("https://rpc.invalid", account, serve(exact, { "content-length": String(SAFE_OWNER_READ_MAX_BYTES + 1) })),
    oversize,
  );
  // A failed fetch is NOT that: it stays an RpcError (unknown).
  const down = (async () => {
    throw new Error("connection refused");
  }) as unknown as typeof fetch;
  await assert.rejects(readSafeOwners("https://rpc.invalid", account, down), (e: unknown) => e instanceof RpcError && !(e instanceof SafeShapeError));
  // Nor is an outage with a large error page, declared or not: its status decides, unread.
  const page = "x".repeat(20 * 1024);
  for (const headers of [{}, { "content-length": String(page.length) }] as Record<string, string>[]) {
    await assert.rejects(
      readSafeOwners("https://rpc.invalid", account, serveStatus(502, page, headers)),
      (e: unknown) => e instanceof RpcError && !(e instanceof SafeShapeError) && /HTTP 502/.test(e.message),
    );
    await assert.rejects(
      readSafeOwners("https://rpc.invalid", account, serveStatus(429, page, headers)),
      (e: unknown) => e instanceof RpcError && e.rateLimited && !(e instanceof SafeShapeError),
    );
  }
  // Streamed in small pieces with no length declared: refused once the running total passes the cap.
  const chunk = new TextEncoder().encode(" ".repeat(1024));
  let pulled = 0;
  const endless = (async () =>
    new Response(
      new ReadableStream({
        pull(ctrl) {
          pulled++;
          ctrl.enqueue(chunk);
        },
      }),
      { status: 200 },
    )) as unknown as typeof fetch;
  await assert.rejects(readSafeOwners("https://rpc.invalid", account, endless), oversize);
  assert.ok(pulled <= SAFE_OWNER_READ_MAX_BYTES / 1024 + 3, `stopped reading (pulled ${pulled})`);
});

test("the HTTP status survives the cap: a 429 is still a rate limit", async () => {
  const limited = (async () => new Response("slow down", { status: 429 })) as unknown as typeof fetch;
  await assert.rejects(readSafeOwners("https://rpc.invalid", "0xfd8a78ae7924a1097c048672da0c131dc5e68c01", limited), (e: unknown) => e instanceof RpcError && e.rateLimited);
});

test("a read that hangs is abandoned at the time limit, or when the caller gives up", async () => {
  const account = "0xfd8a78ae7924a1097c048672da0c131dc5e68c01";
  // Settles only when aborted; with no signal at all it never settles.
  const hang = ((_url: string, init: { signal?: AbortSignal }) =>
    new Promise((_, reject) => init.signal?.addEventListener("abort", () => reject(init.signal!.reason)))) as unknown as typeof fetch;
  const quickly = async (p: Promise<unknown>, what: string) => {
    const started = Date.now();
    let guard: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise((_, reject) => {
      guard = setTimeout(() => reject(new Error(`${what}: still waiting after 2 s`)), 2_000);
    });
    await assert.rejects(Promise.race([p, late]), RpcError, what);
    clearTimeout(guard);
    assert.ok(Date.now() - started < 2_000, what);
  };
  await quickly(readSafeOwners("https://rpc.invalid", account, hang, undefined, 30), "time limit, no caller signal");
  await quickly(readSafeOwners("https://rpc.invalid", account, hang, new AbortController().signal, 30), "time limit beside a caller signal");
  const ctrl = new AbortController();
  const pending = readSafeOwners("https://rpc.invalid", account, hang, ctrl.signal, 60_000);
  ctrl.abort();
  await quickly(pending, "the caller gave up");
});
