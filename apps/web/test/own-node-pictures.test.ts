/** A website opened from the visitor's own Bee node: its photos come from there until one cannot, then all from the site's gateway. */
import { test } from "node:test";
import assert from "node:assert/strict";

const NODE = "http://localhost:1633", GW = "https://gw", REF = "ab".repeat(32);
(globalThis as { location?: unknown }).location = { origin: NODE, pathname: `/bzz/${"cd".repeat(32)}/` };
(globalThis as { $state?: unknown }).$state = <T>(v: T): T => v;
const { siteImageUrl, watchOwnNodePictures } = await import("../src/lib/components/site/site-image-url.svelte.js");

test("photos come from the own node until it cannot give one", () => {
  let heard: ((e: unknown) => void) | undefined, capture: unknown;
  watchOwnNodePictures({ addEventListener: (_: string, fn: never, c: unknown) => { heard = fn; capture = c; } } as never);
  assert.equal(capture, true, "before the picture's own handler, which would drop it");
  const fail = (src: unknown) => { let stopped = false; heard!({ target: { src }, stopImmediatePropagation: () => { stopped = true; } }); return stopped; };

  assert.equal(siteImageUrl(GW, REF), `${NODE}/bytes/${REF}`);
  for (const other of [`${GW}/bytes/${REF}`, `${NODE}/bzz/x/assets/a.png`, undefined]) assert.equal(fail(other), false, String(other));
  assert.equal(siteImageUrl(GW, REF), `${NODE}/bytes/${REF}`, "somebody else's failure changes nothing");
  assert.equal(fail(`${NODE}/bytes/${REF}`), true);
  assert.equal(siteImageUrl(GW, REF), `${GW}/bytes/${REF}`);
  assert.equal(fail(`${NODE}/bytes/${REF}`), false, "a second one is left to its own handler");
});
