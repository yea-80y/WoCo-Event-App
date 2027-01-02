/**
 * What the organiser app keeps to show of its pages being behind (creator/pages/page-refresh.svelte.ts):
 * the notice, the line under a change, and what stands there once the button was pressed. The real
 * module, compiled as the app compiles it; the looking itself is a stand-in this test speaks for.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { RefreshStatus, StuckPage } from "../src/lib/creator/pages/refresh-run.ts";
import type { WhenIO } from "../src/lib/creator/pages/refresh-when.ts";

const here = fileURLToPath(new URL(".", import.meta.url));
const { compileModule } = await import("svelte/compiler");
const { transform } = await import("esbuild");
// Inside the package, so the compiled module resolves `svelte/internal/client`; removed after.
const out = mkdtempSync(join(here, "../node_modules/.pages-shown-"));
test.after(() => rmSync(out, { recursive: true, force: true }));

writeFileSync(join(out, "world.js"), `
  export const world = { show: null, asked: [] };
  export const auth = { parent: "0x1" };
  export const onPagesChanged = (then) => { world.changed = then; };
  export const refreshWhen = (io) => {
    world.show = io.show;
    const ask = (how) => () => { world.asked.push(how); return Promise.resolve(null); };
    return { soon: ask("soon"), now: ask("now"), again: ask("again"), cameBack: ask("cameBack") };
  };`);
const { code } = await transform(readFileSync(join(here, "../src/lib/creator/pages/page-refresh.svelte.ts"), "utf8"), { loader: "ts", format: "esm", target: "es2022" });
writeFileSync(join(out, "page-refresh.js"), compileModule(code, { generate: "client", filename: "page-refresh.svelte.js" }).js.code
  .replace(/from "[^"]*(pages-changed|auth-store\.svelte|refresh-when)\.js"/g, 'from "./world.js"'));

const load = async (name: string) => import(pathToFileURL(join(out, name)).href);
const { world } = (await load("world.js")) as { world: { show: WhenIO["show"]; asked: string[]; changed(): void } };
const { pageRefresh } = (await load("page-refresh.js")) as {
  pageRefresh: {
    readonly status: RefreshStatus | null; readonly stuck: StuckPage[]; readonly notice: StuckPage[]; readonly slow: boolean;
    now(): void; again(): void; line(): () => void; putOff(): void; forget(): void;
  };
};

const page = (id = "s2-a", wants = "w1:a"): StuckPage => ({ kind: "site", id, wants });
const BEHIND: RefreshStatus = { kind: "behind", pages: [page()] };
const show = (...said: (RefreshStatus | null)[]) => { for (const s of said) world.show(s); };
const shown = () => [pageRefresh.stuck.length, pageRefresh.slow, pageRefresh.status?.kind];
test.beforeEach(() => pageRefresh.forget());

test("pages that need their organiser stay named until it is known that they no longer do", () => {
  show(BEHIND);
  assert.equal(pageRefresh.notice.length, 1);
  show({ kind: "looking" }, { kind: "updating", pages: [page()] }, { kind: "later" });
  assert.equal(pageRefresh.notice.length, 1, "not told, or not finished");
  show({ kind: "updated", pages: [page()] });
  assert.equal(pageRefresh.notice.length, 0);
  show(BEHIND, { kind: "nothing" });
  assert.equal(pageRefresh.notice.length, 0);
  show(BEHIND, null);
  assert.equal(pageRefresh.notice.length, 0, "stopped: another account, or signed out");
});

test("once pressed, 'not finished' is said, and stays said until it has ended", () => {
  show(BEHIND, { kind: "later" });
  assert.equal(pageRefresh.slow, false, "nobody pressed: the button stays");
  pageRefresh.again();
  show({ kind: "looking" }, { kind: "updating", pages: [page()] });
  assert.equal(pageRefresh.slow, false, "only once it takes long");
  show({ kind: "later" });
  assert.deepEqual(shown(), [1, true, "later"]);
  show({ kind: "looking" }, { kind: "updating", pages: [page()] });
  assert.equal(pageRefresh.slow, true, "the next round does not put the button back");
  show({ kind: "updated", pages: [page()] });
  assert.deepEqual(shown(), [0, false, "updated"]);
  show(BEHIND, { kind: "later" });
  assert.equal(pageRefresh.slow, false, "that press is over");
  pageRefresh.again();
  show({ kind: "later" }, BEHIND);
  assert.deepEqual(shown(), [1, false, "behind"], "refused after all: the reason and the button again");
});

test("another account starts with nothing said", () => {
  show(BEHIND);
  pageRefresh.again();
  show({ kind: "later" });
  assert.deepEqual(shown(), [1, true, "later"]);
  pageRefresh.forget();
  assert.deepEqual([...shown(), pageRefresh.notice.length], [0, false, undefined, 0]);
  show({ kind: "later" });
  assert.equal(pageRefresh.slow, false, "nor does the last one's press count");
});

test("the notice leaves it to a screen that says it, and once put off comes back only for something new", () => {
  show(BEHIND);
  const gone = pageRefresh.line();
  assert.equal(pageRefresh.notice.length, 0);
  gone();
  assert.equal(pageRefresh.notice.length, 1);
  pageRefresh.putOff();
  show({ kind: "looking" }, BEHIND);
  assert.equal(pageRefresh.notice.length, 0);
  show({ kind: "behind", pages: [page("s2-a", "w1:b")] });
  assert.equal(pageRefresh.notice.length, 1, "its events changed again");
});

test("'updated' stands until the next change, and a look nobody caused is no news", () => {
  pageRefresh.now();
  assert.equal(pageRefresh.status?.kind, "looking", "a change of theirs is");
  show({ kind: "updated", pages: [page()] }, { kind: "looking" }, { kind: "nothing" });
  assert.equal(pageRefresh.status?.kind, "updated");
  world.changed();
  assert.equal(pageRefresh.status?.kind, "looking");
  assert.equal(world.asked.at(-1), "soon");
});
