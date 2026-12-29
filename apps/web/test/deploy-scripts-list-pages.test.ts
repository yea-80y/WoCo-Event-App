/**
 * The gateway serves at /bzz only what it lists as a PAGE (bee-slam proxy/src/page-gate.ts);
 * an address listed with no kind is data. The deploy scripts list our own builds as pages and
 * nothing else: the scanner build and its feed manifest, and each site runtime release root.
 * The app and the sign-in window upload through the gateway's POST /bzz, which lists its
 * upload as a page itself, so their scripts list only feed updates (data).
 *
 * MUTATION: drop either `kind: 'page'`, or list the release's feed updates as pages, and a
 * case below goes red.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const script = (name: string) => readFileSync(new URL(`../../../scripts/${name}`, import.meta.url), "utf8");

test("the scanner deploy lists its build and feed manifest as pages", () => {
  assert.match(script("upload-scanner-to-swarm.cjs"), /\/admin\/whitelist`, \{ hashes: \[siteRef, manifestRef\], kind: 'page' \}/);
});

test("a site runtime release lists its root as a page and its feed updates as data", () => {
  const src = script("publish-site-runtime.cjs");
  assert.match(src, /body: JSON\.stringify\(kind === 'page' \? \{ hashes, kind \} : \{ hashes \}\)/);
  assert.match(src, /const whitelist = async \(hashes, kind = 'data'\) =>/);
  const calls = [...src.matchAll(/await whitelist\(([^\n]*)\);/g)].map((m) => m[1]);
  assert.deepEqual(calls, ["reachable.map((i) => feedUpdateAddress(topic, i, ownerHex))", "[root.root], 'page'"]);
});

test("no other deploy script lists anything as a page", () => {
  for (const name of ["upload-to-swarm-feed.cjs", "upload-auth-window.cjs", "upload-site-to-swarm.cjs"]) {
    assert.doesNotMatch(script(name), /kind:\s*'page'|kind:\s*"page"/, name);
  }
});
