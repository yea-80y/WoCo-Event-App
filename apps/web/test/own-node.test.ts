/** A page opened from the visitor's own Bee node reads from that node and our gateway at once (own-node.ts), and nobody waits for the node. */
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { ETHERNA_GATEWAY_URL, WOCO_GATEWAY_URL, contentFeedSocIdentifier, versionedSocIdentifier } from "@woco/shared";
import { ownNodeUrl, startOwnNode, swarmFetch } from "../src/lib/swarm/own-node.js";
import { FEED_ROUTES } from "../src/lib/swarm/gateways.js";
import { probeSoc } from "../src/lib/swarm/probe-soc.js";
import { OTHER_KEY, OWNER, soc } from "./fake-swarm-net.js";

const NODE = "http://localhost:1633", PAGE = `/bzz/${"ab".repeat(32)}/`, REF = "cd".repeat(32);
const g = globalThis as { location?: unknown; fetch: typeof fetch };
const realFetch = g.fetch;
const openedAt = (origin: string, pathname = PAGE) => { g.location = { origin, pathname }; };
afterEach(() => { delete g.location; g.fetch = realFetch; });

test("only a page opened under /bzz/ on somebody's own node has one", () => {
  assert.equal(ownNodeUrl({ origin: NODE, pathname: PAGE }), NODE);
  assert.equal(ownNodeUrl({ origin: NODE, pathname: "/bzz/party.woco.eth/" }), NODE);
  for (const origin of [WOCO_GATEWAY_URL, ETHERNA_GATEWAY_URL, "null", "file://", "bzz://abc"]) assert.equal(ownNodeUrl({ origin, pathname: PAGE }), null, origin);
  for (const pathname of ["/", "/events/x", "/bzz", "/x/bzz/y/"]) assert.equal(ownNodeUrl({ origin: "https://party.woco.eth.limo", pathname }), null, pathname);
  assert.equal(ownNodeUrl(undefined), null);
});

const ID = versionedSocIdentifier(contentFeedSocIdentifier("woco/test/own-node"), 0);
const real = soc(ID, { v: "signed" }), forged = soc(ID, { v: "forged" }, OTHER_KEY);
type Answer = "down" | "hangs" | "404" | "gate" | "busy" | typeof real;
let asked: string[] = [], inits: (RequestInit | undefined)[] = [];
function network(own: Answer, ours: Answer, server: Answer = "down"): void {
  asked = []; inits = [];
  const say = (a: Answer): Promise<Response> => {
    if (a === "hangs") return new Promise(() => {});
    if (a === "busy") return Promise.resolve(new Response("no", { status: 502 }));
    if (a === "down") return Promise.reject(new TypeError("network error"));
    if (a === "404") return Promise.resolve(new Response("Not Found", { status: 404 }));
    if (a === "gate") return Promise.resolve(new Response("no", { status: 403, headers: { "X-Chunk-Gate": "not-whitelisted" } }));
    return Promise.resolve(new Response(a.raw as BodyInit));
  };
  g.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const [who, answer] = url.startsWith(NODE) ? ["own", own] as const : url.startsWith(WOCO_GATEWAY_URL) ? ["ours", ours] as const : ["server", server] as const;
    asked.push(who); inits.push(init);
    return say(answer);
  }) as typeof fetch;
}
const text = async (opts = {}) => { const r = await probeSoc(OWNER, ID, opts); return r.status === "found" ? (JSON.parse(new TextDecoder().decode(r.bytes)) as { v: string }).v : r.status; };

test("signed details are read from the own node when nothing of ours answers", async () => {
  openedAt(NODE);
  for (const ours of ["down", "hangs", "busy"] as const) { network(real, ours); assert.equal(await text(), "signed", `ours ${ours}`); }
  network(real, "down");
  assert.equal(await text({ thorough: true }), "signed");
});

test("our gateway's answer is not held back by an own node still searching", async () => {
  openedAt(NODE);
  network("hangs", real);
  assert.equal(await text(), "signed");
  for (const ours of ["404", "gate"] as const) { network("hangs", ours); assert.equal(await text(), "absent", `ours ${ours}`); }
});

test("what the own node says is checked, and its 'not found' decides nothing", async () => {
  openedAt(NODE);
  network(forged, real);
  assert.equal(await text(), "signed");
  for (const own of [forged, "404"] as const) { network(own, "down"); await assert.rejects(text(), /network error/, "nobody could answer: never 'there is none'"); }
  network("404", "404");
  assert.equal(await text(), "absent");
});

test("on a name or a domain only our addresses are asked, as before", async () => {
  openedAt("https://party.woco.eth.limo", "/");
  network(real, real);
  assert.equal(await text(), "signed");
  assert.deepEqual(asked, ["ours"]);
});

const URL_ = `${WOCO_GATEWAY_URL}/bytes/${REF}`;
const got = async (r: Promise<Response>) => { const a = await r; return a.ok ? Buffer.from(await a.arrayBuffer()).equals(Buffer.from(real.raw)) : a.status; };

test("anywhere but on an own node, a read is the one request it always was", async () => {
  openedAt("https://woco.eth.limo", "/");
  const init = { cache: "no-store" } as const;
  network(real, "busy");
  assert.equal(await got(swarmFetch(URL_, init)), 502);
  assert.deepEqual(asked, ["ours"]);
  assert.equal(inits[0], init, "the caller's own options, untouched");
  startOwnNode();
  assert.deepEqual(asked, ["ours"]);
});

test("on an own node both are asked at once, and the first that has it answers", async () => {
  openedAt(NODE);
  network(real, "hangs");
  assert.equal(await got(swarmFetch(URL_)), true);
  assert.deepEqual(asked, ["ours", "own"]);
  network("hangs", real);
  assert.equal(await got(swarmFetch(URL_)), true);
});

test("our 'not here' is never held back; when ours cannot say, the own node's find is waited for", async () => {
  openedAt(NODE);
  for (const [ours, status] of [["404", 404], ["gate", 403]] as const) { network("hangs", ours); assert.equal(await got(swarmFetch(URL_)), status); }
  for (const ours of ["busy", "down"] as const) { network(real, ours); assert.equal(await got(swarmFetch(URL_)), true, ours); }
  network("404", "busy");
  assert.equal(await got(swarmFetch(URL_)), 502, "ours is the answer when neither has it");
  network("404", "down");
  await assert.rejects(swarmFetch(URL_), /network error/);
});

test("the own node's search ends when ours has answered, or when the caller gives up", async () => {
  openedAt(NODE);
  network("hangs", real);
  await swarmFetch(URL_);
  assert.equal(inits[1]?.signal?.aborted, true);
  network("hangs", "hangs");
  const caller = new AbortController();
  void swarmFetch(URL_, { signal: caller.signal, cache: "no-store" });
  assert.deepEqual([inits[0]?.signal, inits[1]?.signal?.aborted, inits[1]?.cache], [caller.signal, false, "no-store"]);
  caller.abort();
  assert.equal(inits[1]?.signal?.aborted, true);
  network(real, real);
  const first = await swarmFetch(URL_);
  assert.equal(first.ok, true);
});

test("an answer already taken from the own node is not cut off when ours arrives", async () => {
  openedAt(NODE);
  let late!: (r: Response) => void;
  const signals: (AbortSignal | null | undefined)[] = [];
  g.fetch = ((url: string, init?: RequestInit) => { signals.push(init?.signal); return url.startsWith(NODE) ? Promise.resolve(new Response("own")) : new Promise((r) => { late = r; }); }) as typeof fetch;
  const r = await swarmFetch(URL_);
  late(new Response("ours"));
  await new Promise((done) => setTimeout(done, 5));
  assert.equal(signals[1]?.aborted, false);
  assert.equal(await r.text(), "own");
});

test("sealed personal data is asked of the own node only once ours has failed", async () => {
  openedAt(NODE);
  network(real, real);
  await swarmFetch(URL_, undefined, "after");
  assert.deepEqual(asked, ["ours"]);
  network(real, "404");
  assert.equal(await got(swarmFetch(URL_, undefined, "after")), 404);
  assert.deepEqual(asked, ["ours"]);
  network(real, "down");
  assert.equal(await got(swarmFetch(URL_, undefined, "after")), true);
  assert.deepEqual(asked, ["ours", "own"]);
});

test("so are the feeds an account keeps for itself; every other family is asked of both at once", async () => {
  openedAt(NODE);
  for (const [family, route] of Object.entries(FEED_ROUTES)) {
    const sealed = ["manifest", "holding", "names", "recoveryPortability", "recoveryEnvelope", "guardianIndex"].includes(family);
    network(real, real);
    assert.equal(await text({ ...route, thorough: true }), "signed", family);
    assert.deepEqual(asked, sealed ? ["ours"] : ["ours", "own"], family);
    network(real, "down");
    assert.equal(await text({ ...route, thorough: true }), "signed", family);
  }
});

test("anything that is not a Swarm address on our gateway is a plain fetch", async () => {
  openedAt(NODE);
  for (const url of [`${WOCO_GATEWAY_URL}/bytes-bundle`, `${WOCO_GATEWAY_URL}/bzz/${REF}/`, `https://rpc.example/chunks/${REF}`]) {
    network(real, "404", "404");
    await swarmFetch(url);
    assert.equal(asked.length, 1, url);
    assert.ok(!asked.includes("own"));
  }
});
