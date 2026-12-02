/**
 * The one read an account op is signed against (Phase 3, Fable rule 3) and the shape check
 * (rule 6). Answers are built the long way here; the same read runs against Base on the fork
 * (apps/web/test-fork).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { decodeAggregate3Data, MULTICALL3_ADDRESS, RpcError } from "../../src/chain/multicall.js";
import {
  decodeSafeAccountState,
  readSafeAccountState,
  SAFE_FALLBACK_HANDLER_SLOT,
  SAFE_GUARD_SLOT,
  safeAccountShapeIssues,
  safeAccountStateCall,
} from "../../src/safe/account-state.js";
import { SafeShapeError } from "../../src/safe/owner-read.js";
import { ENTRY_POINT_V07_ADDRESS, SAFE_4337_MODULE_ADDRESS, SAFE_L2_SINGLETON_ADDRESS } from "../../src/safe/stack.js";
import { KEY_RING_ANCHOR_ADDRESS } from "../../src/keyring/anchor.js";

const w = (n: number | bigint) => BigInt(n).toString(16).padStart(64, "0");
const aw = (a: string) => a.slice(2).toLowerCase().padStart(64, "0");
const SENTINEL = `0x${"0".repeat(39)}1`;
const ACCOUNT = "0x00000000000000000000000000000000000acc01";
const A = "0x00000000000000000000000000000000000000a1";
const B = "0x00000000000000000000000000000000000000b2";
const C = "0x00000000000000000000000000000000000000c3";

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

const ok = (data: string) => ({ ok: true, data });
const storage = (word: string) => w(0x20) + w(32) + word;
const ownersData = (list: string[]) => w(0x20) + w(list.length) + list.map(aw).join("");
const modulesData = (list: string[], next: string) => w(0x40) + aw(next) + w(list.length) + list.map(aw).join("");

interface Parts {
  chainId: number; block: number; time: number;
  owners: string[]; threshold: number;
  modules: string[]; next: string;
  handler: string; guard: string; singleton: string;
  nonce: number; ring: string;
}
const OURS: Parts = {
  chainId: 8453, block: 1000, time: 1_800_000_000,
  owners: [C, A, B], threshold: 1,
  modules: [SAFE_4337_MODULE_ADDRESS], next: SENTINEL,
  handler: aw(SAFE_4337_MODULE_ADDRESS), guard: w(0), singleton: aw(SAFE_L2_SINGLETON_ADDRESS),
  nonce: 3, ring: w(0xabc),
};
function deployed(p: Partial<Parts> = {}): string {
  const s = { ...OURS, ...p };
  return answer([
    ok(w(s.chainId)), ok(w(s.block)), ok(w(s.time)),
    ok(ownersData(s.owners)), ok(w(s.threshold)), ok(modulesData(s.modules, s.next)),
    ok(storage(s.handler)), ok(storage(s.guard)), ok(storage(s.singleton)),
    ok(w(s.nonce)), ok(s.ring),
  ]);
}
const undeployed = (nonce = 0, ring = w(0)) =>
  answer([ok(w(8453)), ok(w(7)), ok(w(1_800_000_000)), ok(""), ok(""), ok(""), ok(""), ok(""), ok(""), ok(w(nonce)), ok(ring)]);

test("the read is one aggregate3 of eleven calls, in the documented order", () => {
  const call = safeAccountStateCall(ACCOUNT, KEY_RING_ANCHOR_ADDRESS);
  assert.equal(call.target, MULTICALL3_ADDRESS);
  const d = call.data.toLowerCase();
  for (const piece of [
    "3408e470", "42cbb15c", "0f28c97d", "a0e67e2b", "e75235b8",
    `cc2f8452${aw(SENTINEL)}${w(10)}`,
    `5624b25b${SAFE_FALLBACK_HANDLER_SLOT.slice(2)}${w(1)}`,
    `5624b25b${SAFE_GUARD_SLOT.slice(2)}${w(1)}`,
    `5624b25b${w(0)}${w(1)}`,
    `35567e1a${aw(ACCOUNT)}${w(0)}`,
    `8075257a${aw(ACCOUNT)}`,
    ENTRY_POINT_V07_ADDRESS.slice(2).toLowerCase(),
    KEY_RING_ANCHOR_ADDRESS.slice(2),
  ]) {
    assert.ok(d.includes(piece), piece);
  }
  assert.throws(() => safeAccountStateCall("nope", KEY_RING_ANCHOR_ADDRESS));
});

test("a deployed account of our shape: owners in LIST order, no issues", () => {
  const s = decodeSafeAccountState(deployed());
  assert.deepEqual(s.owners, [C, A, B], "list order, not sorted");
  assert.equal(s.deployed, true);
  assert.equal(s.threshold, 1);
  assert.equal(s.nonce, 3n);
  assert.equal(s.ring, w(0xabc));
  assert.equal(s.block, 1000);
  assert.equal(s.timestamp, 1_800_000_000);
  assert.deepEqual(safeAccountShapeIssues(s), []);
});

test("undeployed is an answer; a used nonce with no code is not", () => {
  const s = decodeSafeAccountState(undeployed());
  assert.equal(s.deployed, false);
  assert.deepEqual(s.owners, []);
  assert.equal(s.ring, null);
  assert.deepEqual(safeAccountShapeIssues(s), []);
  assert.throws(() => decodeSafeAccountState(undeployed(1)), (e: Error) => !(e instanceof SafeShapeError));
});

test("another chain, no anchor, a failed nonce or block: unknown, never an answer", () => {
  assert.throws(() => decodeSafeAccountState(deployed({ chainId: 42161 })), /not Base/);
  const parts = (over: Record<number, { ok: boolean; data: string }>) => {
    const base = [ok(w(8453)), ok(w(9)), ok(w(9)), ok(ownersData([A])), ok(w(1)), ok(modulesData([SAFE_4337_MODULE_ADDRESS], SENTINEL)),
      ok(storage(OURS.handler)), ok(storage(OURS.guard)), ok(storage(OURS.singleton)), ok(w(0)), ok(w(0))];
    for (const [i, v] of Object.entries(over)) base[Number(i)] = v;
    return answer(base);
  };
  for (const [i, v, why] of [
    [10, ok(""), "no anchor code"],
    [10, { ok: false, data: "" }, "ring call failed"],
    [10, ok(w(1) + w(2)), "a ring answer longer than one word"],
    [9, { ok: false, data: "" }, "nonce failed"],
    [1, ok(w(0)), "block 0"],
    [2, { ok: false, data: "" }, "no timestamp"],
    [0, ok(""), "no chain id"],
  ] as const) {
    assert.throws(() => decodeSafeAccountState(parts({ [i]: v })), (e: Error) => !(e instanceof SafeShapeError), why);
  }
  assert.throws(() => decodeSafeAccountState("0x1234"), Error, "garbage is not an answer");
});

test("code that is not a Safe we accept: SafeShapeError", () => {
  const bad: Partial<Parts>[] = [{ threshold: 0 }, { threshold: 4 }, { owners: [] }, { owners: [A, A] }, { owners: [SENTINEL] }];
  for (const p of bad) assert.throws(() => decodeSafeAccountState(deployed(p)), SafeShapeError, JSON.stringify(p));
  // owners answered, threshold empty: neither a Safe nor undeployed
  const mixed = answer([ok(w(8453)), ok(w(9)), ok(w(9)), ok(ownersData([A])), ok(""), ok(""), ok(""), ok(""), ok(""), ok(w(0)), ok(w(0))]);
  assert.throws(() => decodeSafeAccountState(mixed), SafeShapeError);
  // a storage read that is not one word
  const badSlot = deployed().replace(storage(OURS.guard), w(0x20) + w(31) + w(0));
  assert.throws(() => decodeSafeAccountState(badSlot), SafeShapeError);
  // a module page past the page size
  const many = Array.from({ length: 11 }, (_, i) => `0x${(0x100 + i).toString(16).padStart(40, "0")}`);
  assert.throws(() => decodeSafeAccountState(deployed({ modules: many })), SafeShapeError);
  // a module word with dirty high bytes
  assert.throws(() => decodeSafeAccountState(deployed().replace(modulesData([SAFE_4337_MODULE_ADDRESS], SENTINEL), w(0x40) + aw(SENTINEL) + w(1) + `ff${aw(SAFE_4337_MODULE_ADDRESS).slice(2)}`)), SafeShapeError);
});

test("shape issues: every way the account differs from the one we create (rule 6)", () => {
  const issues = (p: Partial<Parts>) => safeAccountShapeIssues(decodeSafeAccountState(deployed(p)));
  assert.deepEqual(issues({ modules: [SAFE_4337_MODULE_ADDRESS, A] }), ["modules"], "an extra module");
  assert.deepEqual(issues({ modules: [A] }), ["modules"], "another module");
  assert.deepEqual(issues({ modules: [] }), ["modules"], "no module");
  assert.deepEqual(issues({ next: A }), ["modules"], "a page that does not end");
  assert.deepEqual(issues({ handler: aw(A) }), ["fallback handler"]);
  assert.deepEqual(issues({ handler: `ff${aw(SAFE_4337_MODULE_ADDRESS).slice(2)}` }), ["fallback handler"], "junk above the address");
  assert.deepEqual(issues({ guard: aw(A) }), ["guard"]);
  assert.deepEqual(issues({ singleton: aw(A) }), ["singleton"]);
  assert.deepEqual(issues({ modules: [A], handler: aw(A), guard: aw(B), singleton: aw(C) }), ["modules", "fallback handler", "guard", "singleton"]);
});

test("the fetch: an oversized answer is not a Safe, a failed status is unknown", async () => {
  const big = async () => new Response("x".repeat(20 * 1024), { status: 200 });
  await assert.rejects(readSafeAccountState("http://rpc", ACCOUNT, KEY_RING_ANCHOR_ADDRESS, big as typeof fetch), SafeShapeError);
  const down = async () => new Response("<html>".repeat(10_000), { status: 502 });
  await assert.rejects(readSafeAccountState("http://rpc", ACCOUNT, KEY_RING_ANCHOR_ADDRESS, down as typeof fetch), RpcError);
  const good = async () => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: deployed() }), { status: 200 });
  const s = await readSafeAccountState("http://rpc", ACCOUNT, KEY_RING_ANCHOR_ADDRESS, good as typeof fetch);
  assert.deepEqual(s.owners, [C, A, B]);
  // sanity: the helper's answers are well-formed aggregate3
  assert.equal(decodeAggregate3Data(deployed(), 11).length, 11);
});
