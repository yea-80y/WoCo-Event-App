/**
 * Published pages that no longer say what their events say are published again by themselves
 * (creator/pages): which are tried, how often, and what the organiser is told. When it looks:
 * pages-refresh-when.test.ts. How a website goes out again: pages-publish-again.test.ts. What Node
 * cannot load is pinned on its source at the end.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { PageBehind, PagesBehind } from "@woco/shared";
import { onPagesChanged, pagesChanged } from "../src/lib/api/pages-changed.ts";
import { lineWords, pagesWords, reasons, screenFor, STILL_OLD } from "../src/lib/creator/pages/pages-words.ts";
import { REFRESH_WAITS_MS, refreshPages, type Published, type RefreshStatus, type Tries } from "../src/lib/creator/pages/refresh-run.ts";

const site = (id = "s2-a", wants = "w1:a"): PageBehind => ({ kind: "site", id, wants });
const event = (id = "e-1", wants = "w1:e"): PageBehind => ({ kind: "event", id, label: "party", wants });
const behind = (...pages: PageBehind[]): PagesBehind => ({ pages, unsure: false });
const unsure = (...pages: PageBehind[]): PagesBehind => ({ pages, unsure: true });
const NONE = behind();

/** Plays `answers` to the asks and `results` to the publishes (the last of each repeats); `woken` names the waits cut short. */
async function run(
  answers: (PagesBehind | null | "stop")[],
  results: Published[] | ((page: PageBehind, waits: number) => Published) = [null],
  { woken = [], tried = new Map() }: { woken?: number[]; tried?: Tries } = {},
) {
  const said: RefreshStatus[] = [];
  const published: string[] = [];
  const waits: number[] = [];
  let asks = 0;
  await refreshPages({
    ask: async () => {
      assert.ok(asks < 50, "it asks for ever");
      return answers[Math.min(asks++, answers.length - 1)]!;
    },
    publish: async (page) => {
      published.push(page.id);
      return typeof results === "function" ? results(page, waits.length) :results[Math.min(published.length - 1, results.length - 1)]!;
    },
    say: (s) => void said.push(s),
    wait: async (ms) => {
      waits.push(ms);
      return woken.includes(waits.length);
    },
  }, tried);
  // "Looking" comes before every ask and says nothing by itself.
  return { said, published, waits, asks, tried, told: said.map((s) => s.kind).filter((k) => k !== "looking"), last: said.at(-1)! };
}

test("nothing behind: asked once, nothing published", async () => {
  const r = await run([NONE]);
  assert.deepEqual([r.asks, r.published, r.waits, r.told], [1, [], [], ["nothing"]]);
});

test("a website and an event's page behind are each published once, and are done when the server no longer names them", async () => {
  const pages = [site(), event()];
  const r = await run([behind(...pages), NONE]);
  assert.deepEqual([r.published, r.asks, r.waits], [["s2-a", "e-1"], 2, []]);
  assert.deepEqual(r.told, ["updating", "updating", "updated"]);
  assert.deepEqual(r.last, { kind: "updated", pages });
});

test("a page that went out twice and still does not show is no business of its organiser's", async (t) => {
  const warned = t.mock.method(console, "warn", () => {});
  const r = await run([behind(site())]);
  assert.deepEqual(r.published, ["s2-a", "s2-a"]);
  assert.equal(r.waits[0], REFRESH_WAITS_MS[0], "given the time to show before it is published again");
  assert.ok(!r.told.includes("behind"), "they could press as often as they like: it is out");
  assert.equal(r.last.kind, "later");
  assert.match(String(warned.mock.calls[0]?.arguments[0]), /s2-a went out and does not show/);
});

test("a refused page says so, is tried once more after a wait, and is then left to the button", async () => {
  const r = await run([behind(site())], [{ error: "Not today", code: "X" }]);
  assert.deepEqual([r.published.length, r.waits], [2, REFRESH_WAITS_MS.slice(0, 1)]);
  assert.deepEqual(r.told, ["updating", "behind", "updating", "behind"]);
  assert.deepEqual(r.last, { kind: "behind", pages: [{ ...site(), why: { error: "Not today", code: "X" } }] });
  const second = await run([behind(site()), behind(site()), behind(site()), NONE], [{}, null]);
  assert.deepEqual(second.told, ["updating", "behind", "updating", "updated"], "and it ends well when the second one works");
});

test("each page carries its own reason, and one that went out carries none", async () => {
  const [a, b] = [site("s2-a"), site("s2-b")];
  let first = true;
  const r = await run([behind(b, a), behind(b, a), behind(b, a), behind(b)], (p) => {
    if (p.id === "s2-b") return "busy";
    if (!first) return null;
    first = false;
    return { error: "Verify first" };
  });
  assert.deepEqual(r.said.find((s) => s.kind === "behind"), { kind: "behind", pages: [{ ...a, why: { error: "Verify first" } }] }, "one still busy is not yet called stuck");
  assert.deepEqual(r.last, { kind: "behind", pages: [b] }, "and the other's reason went with it");
});

test("one page failing does not keep the others from going out", async () => {
  const [a, b] = [site("s2-a"), site("s2-b")];
  const r = await run([behind(a, b), behind(a)], (p) => (p.id === "s2-a" ? {} : null));
  assert.deepEqual(r.published, ["s2-a", "s2-b", "s2-a"]);
});

test("a page being published elsewhere costs no try: looked at again after each wait, then given up", async () => {
  const r = await run([behind(site())], ["busy"]);
  assert.equal(r.published.length, REFRESH_WAITS_MS.length + 1);
  assert.deepEqual(r.waits, REFRESH_WAITS_MS);
  assert.deepEqual(r.last, { kind: "behind", pages: [site()] });
  assert.equal(r.told.filter((k) => k === "behind").length, 1, "only once it is given up");
  const over = await run([behind(site()), NONE], ["busy"]);
  assert.deepEqual(over.told, ["updating", "nothing"], "the other one brought it up to date: nothing to claim here");
});

test("with no key open here to sign with, it is said at once and not tried again before the next look", async () => {
  const r = await run([behind(site())], ["locked"]);
  assert.deepEqual([r.published.length, r.waits, r.last], [1, [], { kind: "behind", pages: [site()] }]);
  const open = await run([behind(site()), NONE], [null], { tried: r.tried });
  assert.deepEqual([open.published.length, open.last.kind], [1, "updated"], "a key may be open by then");
});

test("a page that was refused is not tried at the next change of another, but at the next change of its own events", async () => {
  const first = await run([behind(site())], [{ error: "no" }]);
  assert.equal(first.published.length, 2);
  const other = await run([behind(site(), event()), behind(site())], [null], { tried: first.tried });
  assert.deepEqual(other.published, ["e-1"], "only the other page goes out");
  assert.deepEqual(other.last, { kind: "behind", pages: [{ ...site(), why: { error: "no" } }] }, "and it is still said to be stuck");
  const own = await run([behind(site("s2-a", "w1:b")), NONE], [null], { tried: first.tried });
  assert.deepEqual([own.published, own.last.kind], [["s2-a"], "updated"]);
});

test("an ask with no answer, or one the server is not sure of, is asked again a few times and no more", async () => {
  for (const answer of [null, unsure()]) {
    const r = await run([answer]);
    assert.deepEqual([r.asks, r.waits], [REFRESH_WAITS_MS.length + 1, REFRESH_WAITS_MS]);
    assert.ok(r.told.every((k) => k === "later"), "never 'nothing' on an answer with a gap");
  }
  const both = await run([unsure(site()), NONE]);
  assert.deepEqual([both.published.length, both.told], [1, ["updating", "updated"]], "what is known to be behind does not wait for the rest");
});

test("no answer after a publish is not taken for a page that shows", async () => {
  const r = await run([behind(site()), null, NONE]);
  assert.deepEqual(r.told, ["updating", "later", "updated"]);
});

test("signed out or refused: it stops there and says nothing more", async () => {
  assert.deepEqual((await run(["stop"])).told, []);
  const r = await run([behind(site()), "stop"], [{}]);
  assert.deepEqual([r.published.length, r.asks, r.told], [1, 2, ["updating"]]);
});

test("a change during a wait asks at once, with the short waits first, and gives no page more tries", async () => {
  const offline = await run([null], [null], { woken: [2] });
  assert.deepEqual(offline.waits, [...REFRESH_WAITS_MS.slice(0, 2), ...REFRESH_WAITS_MS]);
  const waited: number[] = [];
  const refused = await run([behind(site())], (_p, waits) => (waited.push(waits), {}), { woken: [1, 2] });
  assert.equal(refused.published.length, 2);
  assert.deepEqual(waited, [0, 3], "its second try comes after a whole wait, however often something else changes");
});

// ── What it says ────────────────────────────────────────────────────────────

test("a sentence names what is behind", () => {
  const [s, e] = [site(), event()];
  assert.deepEqual(pagesWords([s]), { what: "website", are: "is" });
  assert.deepEqual(pagesWords([s, s]), { what: "websites", are: "are" });
  assert.deepEqual(pagesWords([e]), { what: "event page", are: "is" });
  assert.deepEqual(pagesWords([e, e]), { what: "event pages", are: "are" });
  assert.deepEqual(pagesWords([s, e]), { what: "website and event pages", are: "are" });
});

test("the line under a saved change", () => {
  const rest = "Visitors see it soon.";
  assert.equal(lineWords({ kind: "looking" }, rest), "", "not yet known which of the two it will be");
  assert.equal(lineWords({ kind: "updating", pages: [site()] }, rest), "Updating your website…");
  assert.equal(lineWords({ kind: "updated", pages: [site()] }, rest), "Your website is updated.");
  assert.equal(lineWords({ kind: "updated", pages: [site(), event()] }, rest), "Your website and event pages are updated.");
  assert.equal(lineWords({ kind: "behind", pages: [site()] }, rest), `${STILL_OLD}.`);
  for (const s of [null, { kind: "nothing" }, { kind: "later" }] as const) assert.equal(lineWords(s, rest), rest);
  assert.equal(lineWords(null), "");
});

test("a reason names its page, and one that only the page's own screen can end leads there", () => {
  const why = { error: "Verify first", code: "STRIPE_VERIFICATION_REQUIRED" };
  assert.deepEqual(
    reasons([{ ...site(), name: "The Fox", why }, { ...event(), why: { error: "No" } }, { ...site("s2-b"), why: {} }, site("s2-c")]),
    ["The Fox: Verify first", "No"],
  );
  assert.deepEqual(reasons([{ ...site(), name: "The Fox", why }], false), ["Verify first"], "on its own card");
  assert.equal(screenFor([]), null);
  assert.equal(screenFor([{ ...site(), why: { error: "x" } }]), null);
  assert.equal(screenFor([{ ...site(), why }, site("s2-b")]), null, "the button still helps the other one");
  assert.equal(screenFor([{ ...site(), why }])?.path, "/creator/sites");
  assert.equal(screenFor([{ ...event(), why }])?.path, "/creator/events/e-1");
  assert.equal(screenFor([{ ...event(), why }, { ...site(), why }])?.path, "/creator/sites");
});

// ── What Node cannot load ───────────────────────────────────────────────────

const src = (p: string) => readFileSync(new URL(`../src/${p}`, import.meta.url), "utf-8");
const fnOf = (code: string, name: string) => {
  const at = code.indexOf(`export async function ${name}(`);
  assert.ok(at >= 0, name);
  return code.slice(at, code.indexOf("\n}", at));
};

test("a change is heard by the organiser app only", () => {
  pagesChanged(); // a website: nobody listens
  let heard = 0;
  onPagesChanged(() => { heard++; });
  pagesChanged();
  assert.equal(heard, 1);
});

test("every way an event or a website's list changes is told", () => {
  const events = src("lib/api/events.ts"), sites = src("lib/api/sites.ts");
  assert.match(fnOf(events, "signEventFeedSoc"), /const version = await writeContentFeed\([\s\S]*?\}\);\s*pagesChanged\(\);\s*return version;/, "after it is signed, never before");
  assert.match(fnOf(events, "cancelEvent"), /if \(!resp\.ok\) throw [^\n]*\n[^\n]*\n\s*pagesChanged\(\);/, "cancelled, whether or not its feed can be signed");
  for (const fn of ["addSiteEvent", "removeSiteEvent"]) assert.match(fnOf(sites, fn), /return listChanged\(await /, fn);
});

test("save, cancel and delete look at once, and say it where they were pressed", () => {
  const panel = src("lib/creator/events/EditEventPanel.svelte"), dashboard = src("lib/creator/dashboard/Dashboard.svelte");
  assert.match(panel, /saved = true;\s*void pageRefresh\.now\(\);/);
  assert.match(panel, /<PagesLine said="Changes saved\."/);
  assert.match(panel, /await deleteEvent\([^\n]*\n\s*deleted = true;\s*ondeleted\(\);\s*const pages = \(await pageRefresh\.now\(\)\)\?\.kind;/);
  assert.match(panel, /<PagesLine said="Event deleted\." \/>/);
  assert.match(dashboard, /oncancelled=\{[\s\S]{0,120}cancelledJustNow = true;\s*void pageRefresh\.now\(\);/);
  assert.match(src("lib/creator/dashboard/CancellationStatus.svelte"), /\{#if justNow\}<PagesLine /);
});

test("a publish nobody pressed for never asks anybody to sign in", () => {
  const live = src("lib/creator/pages/refresh-live.ts"), sites = src("lib/api/sites.ts");
  assert.doesNotMatch(live + src("lib/creator/pages/page-refresh.svelte.ts"), /ensure(Session|OrganiserUnlock|IdentitySeed|AccountSetup)|getContentFeedSigner\(\)/);
  assert.equal(live.match(/auth(Get|Post)</g)?.length, live.match(/undefined, QUIET\)/g)?.length, "every call of its own");
  assert.match(live, /postSignedSoc\(body, QUIET\)/);
  assert.equal(live.match(/background: true/g)?.length, 2, "both kinds of page");
  for (const fn of ["deploySite", "deployEventPage"]) {
    const body = fnOf(sites, fn);
    const calls = body.match(/auth(Get|Post)</g)!.length + body.match(/signAndUploadSoc\(/g)!.length;
    assert.equal(body.match(/establish: !background|\bsession\b(?=[,)])/g)?.length, calls, `${fn}: each call and each signature`);
    assert.match(body, /background \? once\(\w+\) : retryOnceIfStorageBusy\(/, `${fn}: refused as busy, it comes back later instead`);
  }
  assert.match(fnOf(sites, "deployEventPage"), /opts\.background \? "&sure=1" : ""/, "built only on an event read for certain");
});

test("the live wiring: this account's session, and a save that never lands on another design", () => {
  const live = src("lib/creator/pages/refresh-live.ts");
  assert.match(live, /mayAsk: \(\) => signedIn\(\) && auth\.hasSession && canOrganise\(auth\.doors\) && !auth\.removalProgress && !auth\.pendingRemoval,/);
  assert.match(live, /signer: \(\) => auth\.getContentFeedSignerIfPresent\(\)/);
  assert.match(live, /bind: bindWritesTo,/);
  assert.match(live, /if \(now !== onto\.read\) throw /);
});

test("the button, and only the button, unlocks first", () => {
  assert.match(src("lib/creator/pages/UpdatePages.svelte"), /await auth\.ensureOrganiserUnlock\(\);\s*if \(!\(await auth\.ensureSession\(\)\)\) return;[\s\S]*?if \(!\(await auth\.getContentFeedSigner\(\)\)\) return;\s*const outcome = await pageRefresh\.again\(\);/);
});

test("a publish says which settings it was built from", () => {
  assert.match(fnOf(src("lib/api/sites.ts"), "publishSite"), /const settingsVersion = await writeContentFeed\([\s\S]*?return \{ \.\.\.\(await publishSitePointer\([^\n]*\)\), settingsVersion \};/);
  assert.match(src("lib/creator/builder/MultiSiteBuilder.svelte"), /deploySite\([^\n]*settingsVersion: feedRes\.settingsVersion/);
  assert.match(src("lib/creator/pages/refresh-live.ts"), /deploySite\([^\n]*settingsVersion,[^\n]*background: true/);
});

test("a website carries none of it", () => {
  for (const p of ["lib/api/events.ts", "lib/api/sites.ts", "lib/api/pages-changed.ts"]) assert.doesNotMatch(src(p), /import[^;]*creator\/pages/);
  assert.match(src("lib/creator/pages/page-refresh.svelte.ts"), /import\("\.\/refresh-live\.js"\)/, "what publishes is loaded when needed");
  assert.match(src("lib/layouts/CreatorShell.svelte"), /\{#if pagesNoticed\}\s*\{#await import\("\.\.\/creator\/pages\/PagesNotice\.svelte"\)/);
});
