/**
 * An event link opens the form, and nothing more: what it fills in cannot be published before the
 * organiser confirms the list. The route is tested by running it; the screens by SOURCE SCAN,
 * because they declare `$state`, which Node cannot load.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { EMAIL_TXT } from "@woco/shared/ai/email-instructions";
import { AI_TXT, APP_URL, EMAIL_HELP_URL, EVENT_LINK_EXAMPLE, PASSKEY_HELP_URL } from "@woco/shared/ai/instructions";
import { PASSKEY_HELP_TXT } from "@woco/shared/ai/passkey-help";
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

test("an event handed over by the website builder shows before sign-in, like one from a link", () => {
  const src = code(read("src/lib/creator/SiteBuilder.svelte"));
  assert.match(src, /applyImport\(JSON\.parse\(raw\) as ImportPreview\);\s*hasEvent = true;/);
});

test("the bare address becomes the form in its own place in the history, so Back leaves it", () => {
  assert.match(code(read("src/CreatorApp.svelte")), /router\.route === "create" && !IN_APP_CREATOR\) replaceRoute\("\/site-builder"\);/);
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

test("what is sent is what was there at the press", () => {
  const src = code(read("src/lib/creator/events/PublishButton.svelte"));
  const publish = src.slice(src.indexOf("async function handlePublish()"), src.indexOf("async function registerAndFinalise()"));
  const at = (what: string) => { const i = publish.indexOf(what); assert.ok(i > 0, what); return i; };
  assert.ok(at("const pressed = asItStands();") < at("await "), "taken before anything waits");
  const guard = at("if (asItStands() !== pressed || auth.parent !== account || !canPublish || disabled) {");
  const send = at("await createEventStreaming(");
  assert.ok(guard < send && !publish.slice(guard, send).includes("await"), "nothing waits between the check and the sending");
  // Time passes without the form changing: a sale can end after the page last judged it.
  assert.match(src, /const dateError = \$derived\(findDateError\(\)\);/);
  assert.ok(at("const ended = findDateError();") < at("const pressed = asItStands();"), "asked again at the press");
  assert.match(publish, /if \(ended\) \{ error = ended; return; \}/);
  const again = at("const endedMeanwhile = findDateError();");
  assert.ok(guard < again && again < send, "and once more before it is sent");
  assert.match(publish.slice(again, send), /if \(endedMeanwhile\) \{\s*error = endedMeanwhile;\s*return;/);
  // Every prop that reaches the request is compared.
  const compared = /const asItStands = \(\) => JSON\.stringify\(\[([^\]]*)\]\);/.exec(src)![1]!.split(",").map((s) => s.trim()).filter(Boolean);
  const all = ["title", "tagline", "description", "startDate", "endDate", "location", "geo", "tags", "series", "orderFields", "claimMode", "imageDataUrl"];
  assert.deepEqual(compared, all);
  const props = /let \{([\s\S]*?)\}: Props = \$props\(\);/.exec(src)![1]!.split(",").map((s) => /\w+/.exec(s)?.[0] ?? "").filter(Boolean);
  const settings = ["disabled", "disabledReason", "apiUrl", "skipAutoList", "label", "gatewayUrl", "onpublished"];
  assert.deepEqual(props.filter((p) => !all.includes(p)).sort(), settings.sort(), "a new prop is either part of the event or a setting of the button");
});

test("the list says whose words are whose, and the tick covers the questions", () => {
  const list = read("src/lib/creator/events/PreparedEventCheck.svelte");
  assert.match(list, /\{#if t\.includes\}<span class="aside">Includes: \{t\.includes\}<\/span>\{\/if\}/);
  assert.match(list, /refunds\{facts\.questions\.length > 0 \? " and what buyers are asked" : ""\}, and they are right\./);
  const fields = code(read("src/lib/creator/events/OrderFieldsEditor.svelte"));
  assert.match(fields, /orderFieldKind\(f\.label, f\.type === "select" \? f\.options : \[\]\)/);
  assert.match(fields, /options: text\.split[\s\S]*?guessFlags\(index\);\s*\}\s*function getOptionsText/, "a choice added later is read as well");
});

test("the form says what was not kept, whose Stripe it asked about, and what another tab published", () => {
  const form = code(read("src/lib/creator/SiteBuilder.svelte"));
  assert.match(form, /keepDraftPhoto\(key, photo\)\.catch\(\(\) => \{ if \(photoKey === key\) photoUnsaved = true; \}\);/);
  assert.match(form, /\{#if draftUnsaved \|\| photoUnsaved\}/);
  assert.match(form, /\{#key account\}<StripeVerifyGate bind:verified=\{stripeVerified\} \/>\{\/key\}/);
  assert.match(form, /<svelte:window onstorage=\{onOtherTab\} \/>/);
  assert.match(form, /if \(e\.newValue === eventPublishedFrom\(draftOwner, draftId\)\) publishedBefore = e\.newValue;/);
  const gate = code(read("src/lib/creator/events/StripeVerifyGate.svelte"));
  assert.match(gate, /const s = await getStripeAccountStatus\(\);\s*if \(auth\.parent !== asked\) return;/);
  assert.match(gate, /if \(auth\.parent === asked\) verified = false;/);
});

test("a link's venue is looked up only when the organiser asks", () => {
  assert.match(code(read("src/lib/creator/SiteBuilder.svelte")), /linkPlace=\{linkOrigin \?\? undefined\}/);
  assert.match(code(read("src/lib/creator/events/EventEditor.svelte")), /<LocationPicker bind:geo bind:location \{linkPlace\} \/>/);
  assert.match(code(read("src/lib/creator/events/LocationPicker.svelte")), /waitToBeAsked=\{!!linkPlace && seed === linkPlace\.place\}/);
  assert.match(code(read("src/lib/creator/events/PlaceSearch.svelte")), /if \(!waitToBeAsked\) void runSearch\(s\);/);
});

test("an AI sent to the front page finds the instructions, written out in full", () => {
  const page = code(read("index.html"));
  // What a page reader keeps: neither the head nor a noscript reaches the assistant.
  const kept = page.slice(page.indexOf("<body>")).replace(/<noscript>[\s\S]*?<\/noscript>/g, "");
  // People only say "woco.eth.limo": this page is what takes an assistant to the right instructions.
  const sent = [...kept.matchAll(/<p>To ([^<:]*): <a href="([^"]*)" tabindex="-1">([^<]*)<\/a><\/p>/g)].map(([, job, to, shown]) => [job, to, shown]);
  assert.deepEqual(sent, [
    ["make an event or a website for someone", `${APP_URL}/ai.txt`],
    ["write an email to their customers", EMAIL_HELP_URL],
    ["help someone stuck signing in or making a passkey", PASSKEY_HELP_URL],
  ].map(([job, to]) => [job, to, to]), "the address itself, not a word linking to it");
  const ask = read("src/lib/creator/AskYourAi.svelte");
  assert.match(ask, /`Use the WoCo app, woco\.eth\.limo, to \$\{job\.ask\}\. Ask me what you need first\.`/);
  assert.doesNotMatch(ask, /\.txt/, "nobody has to know a file's name");
  assert.match(kept, /WoCo World Computer \(WoCo\)/, "the name people give their assistant");
  assert.doesNotMatch(kept, /display: none|\bhidden\b(?!;)|aria-hidden/, "some readers drop what is marked as not shown");
  const main = code(read("src/main.ts"));
  assert.ok(main.indexOf("target.replaceChildren()") > 0 && main.indexOf("target.replaceChildren()") < main.indexOf("mount(App, { target })"), "gone once the app runs");
  assert.match(read("../../README.md"), /WoCo World Computer[\s\S]*https:\/\/woco\.eth\.limo\/ai\.txt/, "where a search for the name ends up");
  assert.match(page.slice(0, page.indexOf("</head>")), /<link rel="alternate" type="text\/plain"[^>]*href="https:\/\/woco\.eth\.limo\/ai\.txt"/);
});

test("the form waits for the sign-in, and another link is another form", () => {
  const src = code(read("src/CreatorApp.svelte"));
  assert.match(src, /route === "site-builder"\}\s*\{#if auth\.ready\}\s*\{#key `\$\{router\.params\.link \?\? ""\}\|\$\{router\.params\.draft \?\? ""\}\|\$\{router\.params\.draft \? \(auth\.parent \?\? ""\) : ""\}`\}\s*<SiteBuilder \/>/);
  // It would take the imported details meant for the form the redirect is on its way to.
  assert.match(src, /route === "create"\}\s*\{#if IN_APP_CREATOR\}<EventForm \/>\{\/if\}/);
});

test("ai.txt is written by the app's own build, from the code that reads the links", () => {
  const emitted: { fileName?: string; source?: unknown }[] = [];
  (aiTxt().generateBundle as Function).call({ emitFile: (f: object) => emitted.push(f) });
  assert.deepEqual(emitted, [["ai.txt", AI_TXT], ["llms.txt", AI_TXT], ["passkey.txt", PASSKEY_HELP_TXT], ["email.txt", EMAIL_TXT]].map(([fileName, source]) => ({ type: "asset", fileName, source })));
  assert.match(code(read("vite.config.ts")), /\baiTxt\(\)/);
  // `public/` is copied into every website and event page as well, and those builds are organisers' own.
  for (const f of ["ai.txt", "llms.txt", "passkey.txt", "email.txt"]) assert.equal(existsSync(`${WEB}public/${f}`), false);
  for (const config of ["vite.multisite.config.ts", "vite.site.config.ts", "vite.scanner.config.ts"]) {
    assert.ok(existsSync(WEB + config), config);
    assert.ok(!read(config).includes("ai-txt"), config);
  }
});
