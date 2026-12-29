/**
 * A published website draws the config baked into it, never one from browser storage. A site
 * on a path gateway shares its origin with every page that gateway serves,
 * and any of them could write `woco:site-preview` plus a fresh `woco:preview-timestamp`, then
 * send a visitor to the organiser's site: it showed the other page's design instead of its own.
 * The builder's preview now gets the design by message only, from the window that framed or
 * opened it.
 *
 * The runtime's `getInitialConfig` is taken from the component source and run as written.
 *
 * MUTATION: let the function read storage again, or the builder write the keys again, and a case
 * goes red.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";

const read = (rel: string) => readFileSync(new URL(`../src/${rel}`, import.meta.url), "utf8");
const app = read("MultiSiteApp.svelte");
const builder = read("lib/creator/builder/MultiSiteBuilder.svelte");

/** The function's source, from its signature to its matching close brace. */
function fnSource(src: string, name: string): string {
  const start = src.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `${name} found`);
  const open = src.indexOf("{", src.indexOf(")", start));
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === "{") depth++;
    if (src[i] === "}" && --depth === 0) return src.slice(start, i + 1);
  }
  throw new Error(`${name}: no end`);
}

type Probe = { config: unknown; previewMode: boolean; storageTouched: boolean };

/** Runs the runtime's own getInitialConfig against a window whose storage is poisoned. */
function run(siteConfig: unknown): Probe {
  const js = ts.transpileModule(fnSource(app, "getInitialConfig"), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  let storageTouched = false;
  const poisoned = {
    getItem(key: string) {
      storageTouched = true;
      if (key === "woco:preview-timestamp") return String(Date.now());
      if (key === "woco:site-preview") return JSON.stringify({ site: { id: "someone-else" } });
      return null;
    },
  };
  const win: Record<string, unknown> = { SITE_CONFIG: siteConfig };
  for (const name of ["localStorage", "sessionStorage"]) {
    Object.defineProperty(win, name, { get: () => { storageTouched = true; return poisoned; } });
  }
  // The source is this repo's own component, compiled above; nothing else goes in.
  const body = `let previewMode = false; ${js}; return { config: getInitialConfig(), previewMode };`;
  const result = new Function("window", "localStorage", "sessionStorage", body)(win, poisoned, poisoned) as Omit<Probe, "storageTouched">;
  return { ...result, storageTouched };
}

test("a published page draws its baked config, whatever storage says", () => {
  const baked = { site: { id: "the-organisers-own" } };
  const r = run(baked);
  assert.equal(r.config, baked);
  assert.equal(r.previewMode, false);
  assert.equal(r.storageTouched, false, "storage is not read");
});

test("the preview page waits for the builder's message and never reads storage", () => {
  const r = run(undefined);
  assert.equal(r.config, null);
  assert.equal(r.previewMode, true);
  assert.equal(r.storageTouched, false);
});

test("the preview takes a design only from the builder that framed or opened it", () => {
  const start = app.indexOf("const handler = (e: MessageEvent) => {");
  assert.ok(start > 0);
  const firstStatement = app.slice(start).split("\n").slice(1).find((l) => l.trim() && !l.trim().startsWith("//"));
  assert.equal(firstStatement?.trim(), "if (!e.source || (e.source !== window.parent && e.source !== window.opener)) return;");
});

test("opening a preview clears what an older build left in storage, an unpublished draft included", () => {
  const open = builder.slice(builder.indexOf("function openPreview()"), builder.indexOf("openPreviewTab();", builder.indexOf("function openPreview()")));
  assert.match(open, /localStorage\.removeItem\(OLD_PREVIEW_KEY\);/);
  assert.match(open, /localStorage\.removeItem\('woco:preview-timestamp'\);/);
  assert.match(builder, /const OLD_PREVIEW_KEY = 'woco:site-preview';/);
});

test("nothing in the runtime reads the preview keys, and the builder no longer writes them", () => {
  assert.ok(!/getItem\(\s*['"]woco:(site-preview|preview-timestamp)/.test(app), "runtime reads none");
  assert.ok(!/setItem\(\s*(OLD_PREVIEW_KEY|['"]woco:(site-preview|preview-timestamp))/.test(builder), "builder writes none");
});
