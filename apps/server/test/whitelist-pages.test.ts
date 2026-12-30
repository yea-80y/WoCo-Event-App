// Which listed addresses the gateway may serve as web pages (bee-slam proxy/src/page-gate.ts).
// Every page at gateway /bzz shares one browser origin, so only a collection this server built
// itself is listed as a page; everything else it lists is data (/bytes and /chunks only).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

const PROXY = "http://proxy.test";
process.env.PROXY_URL = PROXY;
process.env.UPLOAD_SECRET = "s";

const sent: Array<{ url: string; body: unknown }> = [];
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  sent.push({ url: String(input), body: JSON.parse(String(init?.body)) });
  return new Response("{}", { status: 200 });
}) as typeof fetch;

const { whitelistHashes, whitelistPages } = await import("../src/lib/swarm/whitelist.js");

const A = "a".repeat(64);
const B = "b".repeat(64);

test("whitelistPages lists as a page; whitelistHashes names no kind, which the gateway reads as data", async () => {
  sent.length = 0;
  await whitelistPages([A, ""]);
  await whitelistHashes([B]);
  assert.deepEqual(sent, [
    { url: `${PROXY}/admin/whitelist`, body: { hashes: [A], kind: "page" } },
    { url: `${PROXY}/admin/whitelist`, body: { hashes: [B] } },
  ]);
});

test("nothing to list sends nothing", async () => {
  sent.length = 0;
  await whitelistPages(["", ""]);
  assert.equal(sent.length, 0);
});

const SRC = new URL("../src/", import.meta.url).pathname;
function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? sources(p) : p.endsWith(".ts") ? [p] : [];
  });
}

test("only the two deploy routes list pages", () => {
  const callers = sources(SRC)
    .filter((p) => !p.endsWith("lib/swarm/whitelist.ts"))
    .filter((p) => /\bwhitelistPages\b/.test(readFileSync(p, "utf8")))
    .map((p) => p.slice(SRC.length))
    .sort();
  assert.deepEqual(callers, ["routes/site.ts", "routes/sites.ts"]);
});

test("a deploy lists only its own collection as a page: never its feed manifest or images", () => {
  // sites.ts lists the root twice: on the WoCo rail before its feed update, and at the end.
  for (const [file, count] of [["routes/sites.ts", 2], ["routes/site.ts", 1]] as const) {
    const src = readFileSync(join(SRC, file), "utf8");
    const calls = [...src.matchAll(/whitelistPages\(([^)]*)\)/g)].map((m) => m[1].replace(/\s+/g, ""));
    assert.equal(calls.length, count, `${file} lists its page ${count} time(s)`);
    for (const arg of calls) assert.equal(arg, "[contentHash]", `${file}: whitelistPages(${arg})`);
    // And never as data: a page listed as data is refused at /bzz once the gate enforces.
    for (const m of src.matchAll(/whitelistHashes\(([^)]*)\)/g)) {
      assert.doesNotMatch(m[1], /contentHash/, `${file}: whitelistHashes(${m[1].trim()})`);
    }
  }
});

test("the collection a deploy lists is the one this server built", () => {
  // `contentHash` is the root of the server's own rebuild (collection-publish.ts): a
  // browser's build is admitted only when it is byte-identical.
  for (const file of ["routes/sites.ts", "routes/site.ts"]) {
    const src = readFileSync(join(SRC, file), "utf8");
    const defs = [...src.matchAll(/const contentHash = ([^;]+);/g)].map((m) => m[1]);
    assert.deepEqual(defs, ["collection.root"], `${file}: contentHash`);
    assert.equal([...src.matchAll(/const collection = ([^;]+);/g)].map((m) => m[1]).join(), "verdict.collection", `${file}: collection`);
    assert.doesNotMatch(src, /\bcontentHash\s*=(?!=)(?<!const contentHash =)/, `${file}: contentHash is never reassigned`);
  }
});

test("only the two deploy routes record a page as built here, and each records its own collection", () => {
  // The relay lets an account sign the pointer of any page recorded this way (`builtPageOf`).
  const found = sources(SRC).flatMap((p) => {
    const src = readFileSync(p, "utf8");
    return [...src.matchAll(/recordUpload\(\w+, \{\s*ref: (\w+),[^}]*?\bkind: ([^,\n]+),/g)].map((m) => [p.slice(SRC.length), m[2], m[1]].join(" "));
  }).sort();
  assert.deepEqual(found, [
    'routes/site.ts "event-site-deploy" contentHash',
    'routes/sites.ts "site-deploy" contentHash',
    'routes/sites.ts "site-image" imageRef',
  ]);
  // Every call is one of those: none in another shape, and nobody imports it under another name.
  for (const p of sources(SRC)) assert.doesNotMatch(readFileSync(p, "utf8"), /\brecordUpload\s+as\b/, p);
  const calls = sources(SRC).flatMap((p) => [...readFileSync(p, "utf8").matchAll(/(?<!function )\brecordUpload\(/g)]);
  assert.equal(calls.length, found.length);
});
