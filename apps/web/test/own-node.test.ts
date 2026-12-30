/** A page opened from the visitor's own Bee node reads from it: pictures, and what an organiser signed. */
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { ETHERNA_GATEWAY_URL, WOCO_GATEWAY_URL, contentFeedSocIdentifier, versionedSocIdentifier } from "@woco/shared";
import { ownNodeUrl } from "../src/lib/swarm/own-node.js";
import { probeSoc } from "../src/lib/swarm/probe-soc.js";
import { firstImageUrl, imageUrlCandidates, publicImageUrl } from "../src/lib/components/site/image-fallback.js";
import { OTHER_KEY, OWNER, soc } from "./fake-swarm-net.js";

const NODE = "http://localhost:1633", PAGE = `/bzz/${"ab".repeat(32)}/`, PIC = "cd".repeat(32);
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

test("a picture is asked of the own node first, then where it always was", () => {
  const before = imageUrlCandidates(PIC, undefined, ETHERNA_GATEWAY_URL);
  openedAt(NODE);
  assert.deepEqual(imageUrlCandidates(PIC, undefined, ETHERNA_GATEWAY_URL), [`${NODE}/bytes/${PIC}`, ...before]);
  assert.equal(firstImageUrl(PIC), `${NODE}/bytes/${PIC}`);
  assert.deepEqual(imageUrlCandidates("0".repeat(64)), []);
  assert.deepEqual(imageUrlCandidates(undefined), []);
});

test("an address that leaves the page never names the visitor's own machine", () => {
  const before = publicImageUrl(PIC, undefined, ETHERNA_GATEWAY_URL);
  openedAt(NODE);
  assert.equal(publicImageUrl(PIC, undefined, ETHERNA_GATEWAY_URL), before);
  assert.ok(before?.startsWith("https://"));
});

const ID = versionedSocIdentifier(contentFeedSocIdentifier("woco/test/own-node"), 0);
const real = soc(ID, { v: "signed" }), forged = soc(ID, { v: "forged" }, OTHER_KEY);
type Answer = "down" | "hangs" | "404" | "gate" | typeof real;
let asked: string[] = [];
function network(own: Answer, ours: Answer, server: Answer = "down"): void {
  asked = [];
  const say = (a: Answer): Promise<Response> => {
    if (a === "hangs") return new Promise(() => {});
    if (a === "down") return Promise.reject(new TypeError("network error"));
    if (a === "404") return Promise.resolve(new Response("Not Found", { status: 404 }));
    if (a === "gate") return Promise.resolve(new Response("no", { status: 403, headers: { "X-Chunk-Gate": "not-whitelisted" } }));
    return Promise.resolve(new Response(a.raw as BodyInit));
  };
  g.fetch = ((input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input);
    const [who, answer] = url.startsWith(NODE) ? ["own", own] as const : url.startsWith(WOCO_GATEWAY_URL) ? ["ours", ours] as const : ["server", server] as const;
    asked.push(who);
    return say(answer);
  }) as typeof fetch;
}
const text = async (opts = {}) => { const r = await probeSoc(OWNER, ID, opts); return r.status === "found" ? (JSON.parse(new TextDecoder().decode(r.bytes)) as { v: string }).v : r.status; };

test("signed details are read from the own node when nothing of ours answers", async () => {
  openedAt(NODE);
  for (const ours of ["down", "hangs"] as const) { network(real, ours); assert.equal(await text(), "signed", `ours ${ours}`); }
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
