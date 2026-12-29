/**
 * A website link opens a design in the builder and nothing more. The route is tested by running
 * it; the builder by SOURCE SCAN, because it declares `$state`, which Node cannot load.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { SITE_LINK_EXAMPLE } from "@woco/shared/ai/instructions";
import { SITE_LINK_ROUTE } from "@woco/shared/site/site-link";

const WEB = new URL("../", import.meta.url).pathname;
const code = (p: string) => readFileSync(WEB + p, "utf-8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/<!--[\s\S]*?-->/g, "").replace(/(^|[^:])\/\/[^\n]*/g, "$1");
const builder = code("src/lib/creator/builder/MultiSiteBuilder.svelte");
const body = (name: string) => {
  const at = builder.search(new RegExp(`(async )?function ${name}\\(`));
  assert.ok(at > 0, name);
  return builder.slice(at, builder.indexOf("\n  }\n", at));
};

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

test("a website link opens the builder with its fields untouched", () => {
  assert.ok(SITE_LINK_EXAMPLE.startsWith(`https://woco.eth.limo/#${SITE_LINK_ROUTE}?`));
  const query = SITE_LINK_EXAMPLE.slice(SITE_LINK_EXAMPLE.indexOf("?") + 1);
  assert.deepEqual(at(SITE_LINK_EXAMPLE.slice(SITE_LINK_EXAMPLE.indexOf("#"))), { route: "build", params: { link: query }, surface: "creator" });
  for (const bare of [`#${SITE_LINK_ROUTE}`, `#${SITE_LINK_ROUTE}?`, "#/creator/sites"]) assert.deepEqual(at(bare), { route: "build", params: {}, surface: "creator" }, bare);
  assert.match(code("src/CreatorApp.svelte"), /<MultiSiteBuilder link=\{router\.params\.link\} \/>/);
});

test("opening a link signs, sends and publishes nothing", () => {
  for (const name of ["openLink", "openDesign", "clearPublished", "show", "makeAnother", "takeOwnCopy"]) {
    assert.doesNotMatch(body(name), /ensure[A-Z]|authPost|publishSite|deploySite|fetch\(|handlePublish|saveDraft\(|await /, name);
  }
  assert.match(builder, /if \(untrack\(\(\) => !link \|\| auth\.hasSession\)\) void untrack\(\(\) => loadMySites\(addr\)\);/, "the list, which may ask for a signature, waits");
});

test("the person's own copy of a link wins over the link", () => {
  const open = body("openLink");
  const kept = open.indexOf("if (kept) return openDesign(kept.site");
  assert.ok(kept > 0 && kept < open.indexOf("if (made)") && open.indexOf("if (made)") < open.indexOf("siteFromLink("));
  const asks = open.indexOf("if (screen === 'builder' && draftUnsaved && !confirm(");
  assert.ok(asks > 0 && asks < open.indexOf("readSiteLink("), "work nothing else holds is asked about first");
  assert.ok(builder.indexOf("if (asked) openLink(asked);") > builder.indexOf("claimDeviceDrafts(addr)"), "the account's step, which clears the screen, comes first");
});

test("addresses that came with a link stop Publish until they are agreed to", () => {
  const publish = body("handlePublish");
  const gate = publish.indexOf("if (outsideToCheck.length > 0) {");
  assert.ok(gate > 0 && !publish.slice(0, gate).includes("await "), "before anything else happens");
  assert.match(builder, /const outsideToCheck = \$derived\(linksToAgree\(site, fromLink\)\);/);
  const again = publish.indexOf("if (site.siteId !== pressedSite || outsideToCheck.length > 0) return;");
  const begins = publish.indexOf("publishState = 'publishing';");
  assert.ok(again > publish.lastIndexOf("await ", begins) && again < begins, "and once more when nothing is left to wait for");
  assert.match(builder, /\{#if fromLink && \(!fromLink\.hidden \|\| outsideToCheck\.length > 0\)\}/);
  assert.match(builder, /onagree=\{\(\) => \{ if \(fromLink\) fromLink\.outside = \[\]; \}\}/);
  assert.match(code("src/lib/creator/builder/LinkSiteNote.svelte"), /\{#if outside\.length === 0\}<button type="button" class="hide"/, "the list cannot be put away with them open");
});

test("no other design takes the screen while one is being published", () => {
  assert.match(body("pressPublish"), /if \(publishPressed\) return;\s*publishPressed = true;\s*try \{\s*await handlePublish\(\);\s*\} finally \{\s*publishPressed = false;/);
  assert.equal(builder.split("handlePublish").length, 3, "every button goes through the press");
  for (const name of ["goToMySites", "resetWithTemplate", "openMadeSite"]) {
    const src = body(name);
    const stop = src.indexOf("if (publishPressed) return;");
    assert.ok(stop > 0 && src.slice(src.indexOf("{") + 1, stop).trim() === "", name);
  }
  assert.match(builder, /if \(!auth\.ready \|\| publishPressed\) return;\s*void _prevAddr;/, "a link waits too");
});

test("the account's list is read before a published website is added to it", () => {
  const publish = body("handlePublish");
  const read = publish.indexOf("if (auth.parent) void loadMySites(auth.parent.toLowerCase());");
  assert.ok(read > publish.indexOf("await auth.ensureSession()") && read < publish.indexOf("publishState = 'publishing';"));
  const load = body("loadMySites");
  assert.match(load, /if \(!ok && listFor === addr\) listFor = '';/, "a declined signature is not an empty list");
  assert.ok(!load.slice(load.indexOf("// A list") + 1, load.indexOf("mySites = swr.cached")).replace(/^[\s\S]*?if \(!ok \|\| _prevAddr !== addr\) return;/, "").includes("await "), "what this device holds is there at once");
});

test("both paste boxes read a link through the shared reader and follow it as an address", () => {
  for (const f of ["src/lib/creator/builder/SiteLinkBox.svelte", "src/lib/creator/events/ImportUrlPanel.svelte"]) {
    assert.match(code(f), /const link = preparedLinkIn\(text\);[\s\S]{0,420}navigate\(link\.to\);/, f);
    assert.match(code(f), /link\.broken/, `${f} says why a broken one is not opened`);
  }
});
