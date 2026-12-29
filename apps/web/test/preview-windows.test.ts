/**
 * The builder's unpublished design goes only to its own previews.
 * MUTATION: drop the origin check, drop the window check, or trust a window for its origin alone - each fails here.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

const GATEWAY = "https://gateway.example";
const tab = { parent: null as unknown };
tab.parent = tab;
const win = { open: () => tab } as Record<string, unknown>;
Object.assign(globalThis, { window: win, document: { baseURI: `${GATEWAY}/bzz/${"a".repeat(64)}/` } });
const { isOwnPreview, openPreviewTab } = await import("../src/lib/creator/builder/preview-windows.js");
const ask = (source: unknown, origin = GATEWAY) => isOwnPreview({ source, origin } as MessageEvent);

test("the frame in the builder and the tab it opened are answered", () => {
  assert.equal(ask({ parent: win }), true);
  assert.equal(ask(tab), false, "not before the builder opened it");
  openPreviewTab();
  assert.equal(ask(tab), true);
});

test("nobody else is", () => {
  const stranger = { parent: null as unknown };
  stranger.parent = stranger;
  assert.equal(ask(stranger, "https://evil.example"), false);
  assert.equal(ask(stranger), false, "someone else's site on the same gateway");
  assert.equal(ask({ parent: stranger }), false, "a frame inside another page");
  assert.equal(ask({ parent: win }, "https://evil.example"), false, "our frame, gone to another site");
  assert.equal(ask(win), false);
  assert.equal(ask(null), false);
});
