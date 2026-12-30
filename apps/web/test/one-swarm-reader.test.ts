/**
 * Every read by Swarm address goes through `swarmFetch` / `fromEitherNode` (lib/swarm/own-node.ts), so a page opened from
 * the visitor's own Bee node works with nothing of ours running. A read that names our gateway alone fails here.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";

const SRC = new URL("../src/", import.meta.url);
/** Files that name our gateway and read nothing from it alone. Anything new belongs in own-node.ts, not here. */
const NO_READ: Record<string, string> = {
  "lib/swarm/own-node.ts": "the reader itself",
  "lib/swarm/own-node-pictures.ts": "the picture watcher itself",
  "lib/swarm/gateways.ts": "names the storage routes",
  "lib/creator/builder/gateways.ts": "the builder's list of gateways to choose from",
  "lib/boot/build-check.ts": "already asks the node the page came from (pageSources)",
  "lib/creator/audience/MarketingComposer.svelte": "an email's picture, opened by somebody else",
};
const files = (readdirSync(SRC, { recursive: true }) as string[]).filter((f) => /\.(ts|svelte)$/.test(f));
const code = (f: string) => readFileSync(new URL(f, SRC), "utf-8").replace(/\/\*[\s\S]*?\*\/|^\s*(?:\/\/|import \{ swarmFetch).*$/gm, "");
export const bareRead = (s: string): boolean => /(?<![\w$])fetch\(\s*(`[^`]*|"[^"]*|'[^']*)\/(bytes|chunks)\//.test(s);

test("no read by Swarm address uses fetch directly", () => {
  assert.ok(bareRead("await fetch(`${gw}/bytes/${ref}`)") && !bareRead("await swarmFetch(`${gw}/bytes/${ref}`)"));
  const found = files.filter((f) => !(f in NO_READ) && f !== "lib/swarm/probe-soc.ts" && bareRead(code(f)));
  assert.deepEqual(found, []);
});

test("a file that names our gateway hands its reads to the shared reader", () => {
  const found = files.filter((f) => { const s = code(f); return !(f in NO_READ) && s.includes("WOCO_GATEWAY_URL") && !s.includes("swarmFetch"); });
  assert.deepEqual(found, []);
  for (const f of Object.keys(NO_READ)) assert.ok(files.includes(f), `${f} is gone: take it off the list`);
});

test("signed content is read by the shared reader, and sealed personal data asks our gateway first", () => {
  assert.match(code("lib/swarm/probe-soc.ts"), /fromEitherNode\(/);
  for (const f of ["lib/holding/box-source.ts", "lib/creator/dashboard/browser-orders-live.ts"]) assert.match(code(f), /swarmFetch\([^;]*"after"\)/, f);
});

test("each page starts the picture watcher", () => {
  for (const f of ["main.ts", "site-main.ts", "multi-site-main.ts"]) assert.match(code(f), /^startOwnNode\(\)/m, f);
});
