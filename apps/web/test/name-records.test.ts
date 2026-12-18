/**
 * What the chain says about a set of names, read in ONE request through a fake chain that answers
 * Multicall3's `aggregate3` the way an endpoint does (Fable 12-15, R0).
 *
 * The read fails closed as a whole: a request that failed, an endpoint for another chain, or any
 * call answered out of shape makes it null - "couldn't check" - never "nobody holds these".
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { namehash } from "viem";
import { SUB_ENS_DEPLOYMENTS, subEnsName } from "@woco/shared";
import { MULTICALL3_ADDRESS } from "@woco/shared/chain/multicall";
import { readNameRecords } from "../src/lib/sub-ens/name-records.js";

const CHAIN = 8453 as const;
/** No 0x, as a decoded call names its target. */
const REGISTRY = SUB_ENS_DEPLOYMENTS[CHAIN].registry.slice(2).toLowerCase();
const HOLDER = "0xAbCdEf0000000000000000000000000000000001";
const OTHER = "0x00000000000000000000000000000000000000b2";
const SWARM = "0xe40101fa011b20" + "ab".repeat(32);
const TIME = 1_797_607_157n;
const RPC_A = "https://rpc-a.test";
const RPC_B = "https://rpc-b.test";

const w = (n: number | bigint) => BigInt(n).toString(16).padStart(64, "0");
const strip = (h: string) => h.replace(/^0x/i, "").toLowerCase();
const nodeOf = (label: string) => strip(namehash(subEnsName(label)));

interface Answer { ok: boolean; data: string }

/** A chain behind a fake endpoint. Each request is logged; `answerFor` may replace any call's answer. */
class FakeChain {
  chainId = CHAIN;
  time = TIME;
  registryHasCode = true;
  readonly holders = new Map<string, string>();
  readonly pointers = new Map<string, string>();
  readonly requests: { url: string; calls: number }[] = [];
  /** Endpoints that fail the request itself, and how. */
  readonly down = new Map<string, "throw" | "http500" | "http429" | "rpc-error">();
  /** Endpoints that stay down for only this many more requests. */
  readonly downFor = new Map<string, number>();
  answerFor: ((target: string, data: string, normal: Answer) => Answer) | null = null;
  /** A clock that each request moves on by `perRequestMs`; the pauses the read asked for. */
  clock = 0;
  perRequestMs = 50;
  readonly pauses: number[] = [];

  hold(label: string, holder: string, pointer?: string) {
    this.holders.set(nodeOf(label), holder.toLowerCase());
    if (pointer !== undefined) this.pointers.set(nodeOf(label), pointer);
  }

  private answer(target: string, data: string): Answer {
    const sel = data.slice(0, 8);
    if (target === strip(MULTICALL3_ADDRESS)) {
      if (sel === "3408e470") return { ok: true, data: w(this.chainId) };
      if (sel === "0f28c97d") return { ok: true, data: w(this.time) };
    }
    if (target === REGISTRY) {
      // A call to an address with no code succeeds and returns nothing.
      if (!this.registryHasCode) return { ok: true, data: "" };
      const node = data.slice(8, 72);
      if (sel === "02571be3") return { ok: true, data: w(BigInt(this.holders.get(node) ?? "0x0")) };
      if (sel === "bc1c58d1") {
        const p = strip(this.pointers.get(node) ?? "0x");
        const len = p.length / 2;
        return { ok: true, data: w(0x20) + w(len) + p.padEnd(Math.ceil(len / 32) * 64, "0") };
      }
    }
    return { ok: false, data: "" };
  }

  readonly fetch = (async (input: unknown, init?: { body?: unknown }) => {
    const url = String(input);
    this.clock += this.perRequestMs;
    const left = this.downFor.get(url) ?? 0;
    if (left > 0) this.downFor.set(url, left - 1);
    const mode = left > 0 ? "http429" : this.down.get(url);
    if (mode === "throw") throw new TypeError("network down");
    if (mode === "http500") return new Response("bad gateway", { status: 500 });
    if (mode === "http429") return new Response("slow down", { status: 429 });
    const body = JSON.parse(String(init?.body)) as { id: number; method: string; params: [{ to: string; data: string }, string] };
    assert.equal(body.method, "eth_call");
    assert.equal(body.params[0].to.toLowerCase(), MULTICALL3_ADDRESS);
    const calls = decodeRequest(body.params[0].data);
    this.requests.push({ url, calls: calls.length });
    if (mode === "rpc-error") return Response.json({ jsonrpc: "2.0", id: body.id, error: { code: -32000, message: "execution reverted" } });
    const answers = calls.map(({ target, data }) => {
      const normal = this.answer(target, data);
      return this.answerFor ? this.answerFor(target, data, normal) : normal;
    });
    return Response.json({ jsonrpc: "2.0", id: body.id, result: encodeAnswer(answers) });
  }) as typeof fetch;

  /** Every request the fetch saw, answered or refused. */
  get tried(): number {
    return this.clock / this.perRequestMs;
  }

  read(labels: string[], rpcUrls = [RPC_A, RPC_B]) {
    return readNameRecords(labels, {
      chainId: CHAIN,
      rpcUrls,
      doFetch: this.fetch,
      now: () => this.clock,
      sleep: async (ms) => void this.pauses.push(ms),
    });
  }
}

/** `aggregate3((address,bool,bytes)[])` calldata back into its calls. */
function decodeRequest(hex: string): { target: string; data: string }[] {
  const h = strip(hex);
  assert.equal(h.slice(0, 8), "82ad56cb");
  const b = h.slice(8);
  const at = (byte: number) => Number(BigInt(`0x${b.slice(byte * 2, byte * 2 + 64)}`));
  const arr = at(0);
  const n = at(arr);
  const base = arr + 32;
  return Array.from({ length: n }, (_, i) => {
    const t = base + at(base + 32 * i);
    const dataAt = t + at(t + 64);
    const len = at(dataAt);
    return { target: b.slice(t * 2 + 24, t * 2 + 64), data: b.slice((dataAt + 32) * 2, (dataAt + 32 + len) * 2) };
  });
}

/** An aggregate3 answer: (bool success, bytes returnData)[]. */
function encodeAnswer(results: Answer[]): string {
  const tuples = results.map((r) => {
    const len = r.data.length / 2;
    return w(r.ok ? 1 : 0) + w(0x40) + w(len) + r.data.padEnd(Math.ceil(len / 32) * 64, "0");
  });
  let off = 32 * tuples.length;
  const offs = tuples.map((t) => { const o = w(off); off += t.length / 2; return o; });
  return `0x${w(0x20)}${w(results.length)}${offs.join("")}${tuples.join("")}`;
}

// --- what a record says -----------------------------------------------------------------------

test("a held name that points at a Swarm collection", async () => {
  const chain = new FakeChain();
  chain.hold("punkpub", HOLDER, SWARM);
  const read = await chain.read(["punkpub"]);
  assert.deepEqual(read, {
    blockTime: Number(TIME),
    records: [{ label: "punkpub", owner: HOLDER.toLowerCase(), points: true, swarmHash: "ab".repeat(32) }],
  });
});

test("the zero holder is nobody; a held name is its holder, in lower case", async () => {
  const chain = new FakeChain();
  chain.hold("theirs", OTHER.toUpperCase().replace("0X", "0x"));
  const read = await chain.read(["nobody-has", "theirs"]);
  assert.deepEqual(read?.records.map((r) => r.owner), [null, OTHER]);
});

test("an unset contenthash does not load and names no Swarm reference", async () => {
  const chain = new FakeChain();
  chain.hold("spare", HOLDER);
  const r = (await chain.read(["spare"]))!.records[0]!;
  assert.equal(r.points, false);
  assert.equal(r.swarmHash, null);
});

test("a non-Swarm contenthash loads something but names no Swarm reference", async () => {
  // An IPFS record (0xe301...): the name points somewhere, just not at a collection the app can preview.
  const chain = new FakeChain();
  chain.hold("elsewhere", HOLDER, "0xe3010170122029f2d17be6139079dc48696d1f582a8530eb9805b561eda517e22a892c7e3f1f");
  const r = (await chain.read(["elsewhere"]))!.records[0]!;
  assert.equal(r.points, true);
  assert.equal(r.swarmHash, null);
});

test("a record of a Swarm record's length under another codec names no Swarm reference", async () => {
  // Same 7-byte header length, first byte changed: only the prefix tells it apart.
  const chain = new FakeChain();
  chain.hold("other", HOLDER, "0xe50101fa011b20" + "ab".repeat(32));
  const r = (await chain.read(["other"]))!.records[0]!;
  assert.equal(r.points, true);
  assert.equal(r.swarmHash, null);
});

test("a Swarm record one byte too long names no Swarm reference", async () => {
  const chain = new FakeChain();
  chain.hold("long", HOLDER, SWARM + "00");
  assert.equal((await chain.read(["long"]))!.records[0]!.swarmHash, null);
});

test("the read carries the block time the batch ran at, not this device's clock", async () => {
  const chain = new FakeChain();
  chain.time = 1_234_567n;
  assert.equal((await chain.read(["punkpub"]))?.blockTime, 1_234_567);
});

// --- one request ------------------------------------------------------------------------------

test("40 names go out as ONE request, each asked once, in lower case", async () => {
  const chain = new FakeChain();
  const labels = Array.from({ length: 40 }, (_, i) => `name-${i}`);
  const read = await chain.read([...labels, "NAME-3", "Name-7"]);
  assert.equal(chain.requests.length, 1);
  assert.equal(chain.requests[0]!.calls, 2 + 2 * 40);
  assert.deepEqual(read?.records.map((r) => r.label), labels);
});

// --- failing closed ---------------------------------------------------------------------------

test("a request that fails at every endpoint is unknown, never 'nobody holds these'", async () => {
  for (const mode of ["throw", "http500", "http429", "rpc-error"] as const) {
    const chain = new FakeChain();
    chain.hold("punkpub", HOLDER);
    chain.down.set(RPC_A, mode).set(RPC_B, mode);
    assert.equal(await chain.read(["punkpub"]), null, mode);
  }
});

test("a failed endpoint hands over to the next one", async () => {
  const chain = new FakeChain();
  chain.hold("punkpub", HOLDER);
  chain.down.set(RPC_A, "throw");
  const read = await chain.read(["punkpub"]);
  assert.equal(read?.records[0]?.owner, HOLDER.toLowerCase());
  assert.deepEqual(chain.requests.map((r) => r.url), [RPC_B]);
});

test("a quick refusal everywhere is tried once more after a pause, and the second pass can answer", async () => {
  const chain = new FakeChain();
  chain.hold("punkpub", HOLDER);
  chain.downFor.set(RPC_A, 1).set(RPC_B, 1);
  const read = await chain.read(["punkpub"]);
  assert.equal(read?.records[0]?.owner, HOLDER.toLowerCase());
  assert.deepEqual(chain.pauses, [400]);
  // A, B refused; A answered.
  assert.equal(chain.tried, 3);
});

test("the second pass is the last: a chain still refusing is unknown", async () => {
  const chain = new FakeChain();
  chain.down.set(RPC_A, "http429").set(RPC_B, "http429");
  assert.equal(await chain.read(["punkpub"]), null);
  assert.deepEqual(chain.pauses, [400]);
  assert.equal(chain.tried, 4);
});

test("a slow failure is not tried again", async () => {
  const chain = new FakeChain();
  chain.perRequestMs = 2_500;
  chain.down.set(RPC_A, "throw").set(RPC_B, "throw");
  assert.equal(await chain.read(["punkpub"]), null);
  assert.deepEqual(chain.pauses, []);
  assert.equal(chain.tried, 2);
});

test("an answer on the first pass asks nothing more", async () => {
  const chain = new FakeChain();
  chain.hold("punkpub", HOLDER);
  assert.ok(await chain.read(["punkpub"]));
  assert.deepEqual(chain.pauses, []);
  assert.equal(chain.tried, 1);
});

test("no endpoint for the chain is unknown", async () => {
  assert.equal(await new FakeChain().read(["punkpub"], []), null);
});

test("ONE call that failed makes the whole read unknown", async () => {
  // The chain id, the block time, or one name's holder or contenthash; the other name's calls succeed.
  for (const which of ["02571be3", "bc1c58d1", "3408e470", "0f28c97d"]) {
    const chain = new FakeChain();
    chain.hold("punkpub", HOLDER, SWARM);
    chain.hold("spare", HOLDER);
    const failsHere = (data: string) => data.startsWith(which) && (data.length === 8 || data.includes(nodeOf("punkpub")));
    chain.answerFor = (_t, data, normal) => (failsHere(data) ? { ok: false, data: "" } : normal);
    assert.equal(await chain.read(["punkpub", "spare"]), null, which);
  }
});

test("a registry with no code answers empty successes: the read is unknown, not 'nobody'", async () => {
  const chain = new FakeChain();
  chain.registryHasCode = false;
  assert.equal(await chain.read(["punkpub"]), null);
});

test("an endpoint for another chain is refused", async () => {
  const chain = new FakeChain();
  chain.chainId = 42161 as typeof CHAIN;
  chain.hold("punkpub", HOLDER);
  assert.equal(await chain.read(["punkpub"]), null);
});

test("a block time of zero is refused", async () => {
  const chain = new FakeChain();
  chain.time = 0n;
  assert.equal(await chain.read(["punkpub"]), null);
});

test("a holder word that is not an address is refused", async () => {
  const chain = new FakeChain();
  chain.answerFor = (_t, data, normal) => (data.startsWith("02571be3") ? { ok: true, data: "01" + normal.data.slice(2) } : normal);
  assert.equal(await chain.read(["punkpub"]), null);
});

test("a contenthash answer out of shape is refused", async () => {
  const shapes: Record<string, string> = {
    "wrong offset": w(0x40) + w(0),
    "length past the answer": w(0x20) + w(64) + "ab".repeat(32),
    "extra word": w(0x20) + w(0) + w(0),
    "dirty padding": w(0x20) + w(1) + "ab" + "cd".repeat(31),
    "half a word": w(0x20),
  };
  for (const [what, data] of Object.entries(shapes)) {
    const chain = new FakeChain();
    chain.answerFor = (_t, d, normal) => (d.startsWith("bc1c58d1") ? { ok: true, data } : normal);
    assert.equal(await chain.read(["punkpub"]), null, what);
  }
});

test("an answer for another number of calls is refused", async () => {
  const chain = new FakeChain();
  const fetchOne = chain.fetch;
  const short = (async (input: unknown, init?: { body?: unknown }) => {
    const resp = await fetchOne(input as string, init as RequestInit);
    const body = (await resp.json()) as { id: number; result: string };
    // Drop the last call's answer and say there was one call fewer.
    const n = 2 + 2 * 1;
    const cut = encodeAnswer(Array.from({ length: n - 1 }, () => ({ ok: true, data: w(0) })));
    return Response.json({ jsonrpc: "2.0", id: body.id, result: cut });
  }) as typeof fetch;
  assert.equal(await readNameRecords(["punkpub"], { chainId: CHAIN, rpcUrls: [RPC_A], doFetch: short }), null);
});
