/**
 * An event link opens the form, and nothing more: what it fills in cannot be published before the
 * organiser confirms the list. The route is tested by running it; the screens by SOURCE SCAN,
 * because they declare `$state`, which Node cannot load.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { AI_TXT, EVENT_LINK_EXAMPLE } from "@woco/shared/ai/instructions";
import { EVENT_LINK_ROUTE } from "@woco/shared/event/event-link";
import { escapeLink } from "../src/lib/browser/in-app-escape.js";
import { aiTxt } from "../vite-plugins/ai-txt.js";

const WEB = new URL("../", import.meta.url).pathname;
const read = (p: string) => readFileSync(WEB + p, "utf-8");
const code = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/<!--[\s\S]*?-->/g, "").replace(/(^|[^:])\/\/[^\n]*/g, "$1");

const g = globalThis as Record<string, any>;
g.$state = <T>(v: T) => v;
let changed = () => {};
g.window = {
  location: new URL("https://woco.eth.limo/"),
  history: { state: null, replaceState() {} },
  addEventListener: (name: string, f: () => void) => { if (name === "hashchange") changed = f; },
};
const { router } = await import("../src/lib/router/router.svelte.js");
const at = (hash: string) => { g.window.location.hash = hash; changed(); return { route: router.route, params: router.params, surface: router.surface }; };

test("an event link opens the form with its fields untouched", () => {
  const query = EVENT_LINK_EXAMPLE.slice(EVENT_LINK_EXAMPLE.indexOf("?") + 1);
  assert.ok(EVENT_LINK_EXAMPLE.startsWith(`https://woco.eth.limo/#${EVENT_LINK_ROUTE}?`));
  assert.deepEqual(at(EVENT_LINK_EXAMPLE.slice(EVENT_LINK_EXAMPLE.indexOf("#"))), { route: "site-builder", params: { link: query }, surface: "creator" });
});

test("the bare address is still the plain new-event page", () => {
  assert.deepEqual(at(`#${EVENT_LINK_ROUTE}`), { route: "create", params: {}, surface: "creator" });
  assert.equal(at(`#${EVENT_LINK_ROUTE}?`).route, "create");
});

test("a started event is opened by its id, and only by that field", () => {
  assert.deepEqual(at("#/site-builder?draft=abc-1").params, { draft: "abc-1" });
  assert.deepEqual(at("#/site-builder?advanced=1&draft=abc-1").params, { advanced: "1", draft: "abc-1" });
  assert.deepEqual(at("#/site-builder").params, {});
});

test("an event's details never reach a server from inside a chat app", () => {
  const android = escapeLink({ app: "instagram", os: "android" } as never, new URL(EVENT_LINK_EXAMPLE));
  assert.equal(android, null, "an Android hand-off would put them in the address the host logs");
  const iphone = escapeLink({ app: "instagram", os: "ios" } as never, new URL(EVENT_LINK_EXAMPLE));
  assert.ok(iphone!.href.includes(encodeURIComponent(new URL(EVENT_LINK_EXAMPLE).href)), "an iPhone one carries the link whole");
});

test("an event from a link is published only once the list is confirmed", () => {
  const src = code(read("src/lib/creator/SiteBuilder.svelte"));
  const button = src.slice(src.indexOf("<PublishButton"), src.indexOf("/>", src.indexOf("<PublishButton")));
  assert.match(button, /disabled=\{[^}]*\|\| \(!!linkOrigin && !confirmed\)\}/);
  assert.match(button, /series=\{seriesToPublish\}/, "publish sends the same tickets the list shows");
  assert.match(src, /const facts = \$derived\(eventFacts\(\{[\s\S]*?series: seriesToPublish,/);
  assert.match(src, /const confirmed = \$derived\(factsComplete\(facts\) && confirmedFacts === JSON\.stringify\(facts\)\);/);
  assert.equal(src.split("<PublishButton").length, 2, "one publish button, the gated one");
});

test("the form waits for the sign-in, and another link is another form", () => {
  const src = code(read("src/CreatorApp.svelte"));
  assert.match(src, /route === "site-builder"\}\s*\{#if auth\.ready\}\s*\{#key `\$\{router\.params\.link \?\? ""\}\|\$\{router\.params\.draft \?\? ""\}`\}\s*<SiteBuilder \/>/);
  // It would take the imported details meant for the form the redirect is on its way to.
  assert.match(src, /route === "create"\}\s*\{#if IN_APP_CREATOR\}<EventForm \/>\{\/if\}/);
});

test("ai.txt is written by the app's own build, from the code that reads the links", () => {
  const emitted: { fileName?: string; source?: unknown }[] = [];
  (aiTxt().generateBundle as Function).call({ emitFile: (f: object) => emitted.push(f) });
  assert.deepEqual(emitted, [{ type: "asset", fileName: "ai.txt", source: AI_TXT }]);
  assert.match(code(read("vite.config.ts")), /\baiTxt\(\)/);
  // `public/` is copied into every website and event page as well, and those builds are organisers' own.
  assert.equal(existsSync(`${WEB}public/ai.txt`), false);
  for (const config of ["vite.multisite.config.ts", "vite.site.config.ts", "vite.scanner.config.ts"]) {
    assert.ok(existsSync(WEB + config), config);
    assert.ok(!read(config).includes("ai-txt"), config);
  }
});
