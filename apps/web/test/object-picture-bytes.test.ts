/**
 * An object's picture is stored as plain bytes (the site image upload) and read at /bytes.
 * The gateway shows at /bzz only what it lists as a page (bee-slam proxy/src/page-gate.ts),
 * so a picture read there would not load.
 *
 * MUTATION: put either `/bzz/` back in ObjectEditDrawer and the case goes red.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

for (const name of ["ObjectEditDrawer.svelte", "ObjectCreateModal.svelte"]) {
  test(`${name} reads the picture at /bytes`, () => {
    const src = readFileSync(new URL(`../src/lib/components/object/${name}`, import.meta.url), "utf8");
    assert.doesNotMatch(src, /\/bzz\//);
    assert.match(src, /`\$\{BEE_GATEWAY\}\/bytes\/\$\{/);
  });
}
