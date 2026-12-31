/**
 * Published pages that no longer say what their events say are published again by themselves
 * (creator/pages): when to try, when to stop, what the organiser is told, and that a website goes
 * out again exactly as it was last published. The parts Node cannot load are pinned on their source
 * at the end.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { PagesBehind, Site } from "@woco/shared";
import { REFRESH_WAITS_MS, refreshPages, type PageRef, type Published, type RefreshStatus } from "../src/lib/creator/pages/refresh-run.ts";
import { publishSiteAgain, refusal, type SiteIO } from "../src/lib/creator/pages/publish-again.ts";
import { withPublishLock } from "../src/lib/creator/pages/publish-lock.ts";
import { pagesWords } from "../src/lib/creator/pages/pages-words.ts";
import { onPagesChanged, pagesChanged } from "../src/lib/api/pages-changed.ts";

const SITE = "s2-site";
const EVENT = "11111111-2222-4333-8444-555555555555";
const behind = (sites: string[], events: PagesBehind["events"] = [], unsure = false): PagesBehind => ({ sites, events, unsure });
const NONE = behind([]);

/** Plays `answers` to the asks and `results` to the publishes (the last of each repeats); `woken` names the waits cut short. */
async function run(answers: (PagesBehind | null | "stop")[], results: Published[] = [null], woken: number[] = []) {
  const said: RefreshStatus[] = [];
  const published: PageRef[] = [];
  const waits: number[] = [];
  let asks = 0;
  await refreshPages({
    ask: async () => answers[Math.min(asks++, answers.length - 1)]!,
    publish: async (page) => {
      published.push(page);
      return results[Math.min(published.length - 1, results.length - 1)]!;
    },
    say: (s) => void said.push(s),
    wait: async (ms) => {
      waits.push(ms);
      return woken.includes(waits.length);
    },
  });
  return { said, published, waits, asks, told: said.map((s) => s.kind) };
}

test("nothing behind: asked once, nothing published, nothing said", async () => {
  const r = await run([NONE]);
  assert.deepEqual([r.asks, r.published, r.said, r.waits], [1, [], [], []]);
});

test("a website and an event's page behind are each published once, and the server is asked again", async () => {
  const r = await run([behind([SITE], [{ eventId: EVENT, label: "party" }]), NONE]);
  const pages = [{ kind: "site", id: SITE }, { kind: "event", id: EVENT, label: "party" }];
  assert.deepEqual(r.published, pages);
  assert.equal(r.asks, 2);
  assert.deepEqual(r.told, ["updating", "updating", "done"]);
  assert.deepEqual(r.said[0]!.pages, pages);
  assert.deepEqual(r.said.at(-1)!.pages, pages);
  assert.deepEqual(r.waits, []);
});

test("a page the server still calls behind after two publishes is left to the button, not published for ever", async () => {
  const r = await run([behind([SITE])]);
  assert.equal(r.published.length, 2);
  assert.deepEqual(r.told, ["updating", "updating", "behind"]);
  assert.deepEqual(r.said.at(-1), { kind: "behind", pages: [{ kind: "site", id: SITE }] });
});

test("a publish that fails says so at once, is tried once more after a wait, and then left to the button", async () => {
  const r = await run([behind([SITE])], [{ error: "Not today" }]);
  assert.equal(r.published.length, 2);
  assert.deepEqual(r.waits, REFRESH_WAITS_MS.slice(0, 1));
  assert.deepEqual(r.told, ["updating", "behind", "updating", "behind", "behind"]);
  assert.equal(r.said.at(-1)!.error, "Not today");

  const second = await run([behind([SITE]), behind([SITE]), NONE], [{}, null]);
  assert.deepEqual(second.told, ["updating", "behind", "updating", "done"], "and it ends well when the second one works");
});

test("one page failing does not keep the others from going out", async () => {
  const r = await run([behind([SITE, "s2-other"]), behind([SITE]), behind([SITE])], [{}, null, {}]);
  assert.deepEqual(r.published.map((p) => p.id), [SITE, "s2-other", SITE]);
  assert.deepEqual(r.said.find((s) => s.kind === "behind")!.pages.map((p) => p.id), [SITE]);
});

test("a page being published elsewhere costs no try: looked at again after each wait, then given up", async () => {
  const r = await run([behind([SITE])], ["busy"]);
  assert.equal(r.published.length, REFRESH_WAITS_MS.length + 1);
  assert.deepEqual(r.waits, REFRESH_WAITS_MS);
  assert.equal(r.told.at(-1), "behind");

  const over = await run([behind([SITE]), NONE], ["busy"]);
  assert.deepEqual(over.told, ["updating"], "the other one brought it up to date: nothing to claim here");
});

test("an ask with no answer, or one the server is not sure of, is asked again a few times and no more", async () => {
  const silent = await run([null]);
  assert.deepEqual([silent.asks, silent.waits, silent.said], [REFRESH_WAITS_MS.length + 1, REFRESH_WAITS_MS, []]);
  const unsure = await run([behind([], [], true)]);
  assert.deepEqual([unsure.asks, unsure.said], [REFRESH_WAITS_MS.length + 1, []]);
  const both = await run([behind([SITE], [], true), NONE]);
  assert.deepEqual([both.published.length, both.told], [1, ["updating", "done"]], "what is known to be behind does not wait for the rest");
});

test("signed out or refused: it stops there and says nothing more", async () => {
  assert.deepEqual((await run(["stop"])).said, []);
  const r = await run([behind([SITE]), "stop"], [{}]);
  assert.equal(r.published.length, 1);
  assert.equal(r.asks, 2);
});

test("a change or the button during a wait starts again with fresh tries", async () => {
  const r = await run([behind([SITE])], [{}], [1, 2]);
  assert.equal(r.published.length, 4, "two woken waits, then its own second try");
  const offline = await run([null], [], [2]);
  assert.deepEqual(offline.waits, [...REFRESH_WAITS_MS.slice(0, 2), ...REFRESH_WAITS_MS], "and with the short waits first");
});

// ── A website goes out again as it was last published ───────────────────────

const NAMES = { [EVENT]: "summer-party" };
const settings = (version: number, over: Partial<Site> = {}, read: Record<string, unknown> = {}) =>
  ({ read: { status: "found", scanClean: true, version, value: { siteId: SITE, theme: { brandName: `design ${version}` }, eventNames: NAMES, ...over }, ...read }, nextVersion: version + 1 }) as never;

function site(over: Partial<SiteIO> = {}, reads: unknown[] = [settings(4)]) {
  const log: string[] = [];
  let read = 0;
  const io: SiteIO = {
    settings: async () => reads[Math.min(read++, reads.length - 1)] as never,
    list: async () => ({ ok: true, data: { updatedAt: 1, events: [{ eventId: EVENT }] } }) as never,
    said: async () => ({ ok: true, data: { names: NAMES, copies: { at: 1, events: [] }, unread: [] } }),
    save: async (s, onto) => {
      const at = (onto.read as { version: number }).version + 1;
      log.push(`save ${at} ${Object.values(s.eventNames!).join()}`);
      return at;
    },
    deploy: async (s) => {
      log.push(`deploy ${s.theme.brandName}`);
      return { ok: true };
    },
    ...over,
  };
  return { log, again: () => publishSiteAgain(SITE, io) };
}

test("only the files go out when no address is new; the settings are not written", async () => {
  const s = site();
  assert.equal(await s.again(), null);
  assert.deepEqual(s.log, ["deploy design 4"]);
});

test("an event's first address is saved before the files that use it", async () => {
  const s = site({}, [settings(4, { eventNames: undefined }), settings(5)]);
  assert.equal(await s.again(), null);
  assert.deepEqual(s.log, ["save 5 summer-party", "deploy design 4"]);
});

test("everything else in the settings goes out as it was published, events sold on other sites too", async () => {
  const kept = { pages: [{ id: "home" }], outsideEvents: [{ url: "https://tickets.example/1", title: "Elsewhere" }] } as unknown as Partial<Site>;
  const out: Site[] = [];
  const s = site({
    save: async (x) => (out.push(x), 5),
    deploy: async (x) => (out.push(x), { ok: true }),
  }, [settings(4, { ...kept, eventNames: undefined }), settings(5)]);
  assert.equal(await s.again(), null);
  const published = { siteId: SITE, theme: { brandName: "design 4" }, ...kept, eventNames: NAMES };
  assert.deepEqual(out.map(({ updatedAt: _, ...rest }) => rest), [published, published]);
});

test("nothing goes out on settings, a list or events that could not be read for certain", async () => {
  const unread: [string, ReturnType<typeof site>][] = [
    ["no answer", site({}, [{ read: { status: "unavailable", reason: "x" }, nextVersion: null }])],
    ["never published", site({}, [{ read: { status: "absent" }, nextVersion: 0 }])],
    ["perhaps not the last one", site({}, [settings(4, {}, { scanClean: false })])],
    ["another site's", site({}, [settings(4, { siteId: "s2-other" })])],
    ["list refused", site({ list: async () => ({ ok: false }) as never })],
    ["list missed", site({ list: async () => ({ ok: true, data: { updatedAt: 0, events: [] } }) as never })],
    ["one event unread", site({ said: async () => ({ ok: false, error: "no", status: 503, data: { names: {}, copies: { at: 1, events: [] }, unread: [EVENT] } }) })],
  ];
  for (const [why, s] of unread) {
    assert.deepEqual(await s.again(), {}, why);
    assert.deepEqual(s.log, [], why);
  }
});

test("a design published from another device meanwhile goes out over this one", async () => {
  const s = site({}, [settings(4), settings(5), settings(5)]);
  assert.equal(await s.again(), null);
  assert.deepEqual(s.log, ["deploy design 4", "deploy design 5"]);

  const racing = site({}, [4, 5, 6, 7, 8].map((v) => settings(v)));
  assert.equal(await racing.again(), "busy");
  assert.equal(racing.log.length, 3, "not for ever");
});

test("a publish the server refuses is not taken for one that went out", async () => {
  assert.deepEqual(await site({ deploy: async () => ({ ok: false, status: 403, error: "Verify first" }) }).again(), { error: "Verify first" });
  assert.equal(await site({ deploy: async () => ({ ok: false, status: 409, code: "DEPLOY_IN_PROGRESS" }) }).again(), "busy");
});

test("its own save is not taken for somebody else's", async () => {
  const s = site({}, [settings(4, { eventNames: {} }), settings(5)]);
  assert.equal(await s.again(), null);
  assert.equal(s.log.filter((l) => l.startsWith("deploy")).length, 1);
});

test("the server's own words are passed on, its faults are not", () => {
  assert.equal(refusal({ ok: false, status: 409, code: "DEPLOY_IN_PROGRESS", error: "wait" }), "busy");
  assert.deepEqual(refusal({ ok: false, status: 403, error: "Verify first" }), { error: "Verify first" });
  assert.deepEqual(refusal({ ok: false, status: 502, error: "HTTP 502: <html>" }), {});
  assert.deepEqual(refusal({ ok: false, error: "no status" }), {});
});

// ── One publish at a time ───────────────────────────────────────────────────

/** `navigator.locks` for one name: enough of it for this. */
function locks() {
  let held: Promise<unknown> = Promise.resolve();
  let busy = 0;
  return {
    request: async (_: string, opts: LockOptions, fn: (l: unknown) => Promise<unknown>) => {
      if (opts.ifAvailable && busy > 0) return fn(null);
      busy++;
      const mine = held.then(() => fn({}));
      held = mine.catch(() => {});
      return mine.finally(() => { busy--; });
    },
  } as unknown as Pick<LockManager, "request">;
}

test("the builder waits its turn; the refresh does not, and says it is busy", async () => {
  const shared = locks();
  const log: string[] = [];
  let finish!: () => void;
  const first = withPublishLock(async () => { log.push("first"); await new Promise<void>((r) => { finish = r; }); log.push("first done"); }, { locks: shared });
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(await withPublishLock<string | null>(async () => { log.push("refresh"); return null; }, { taken: "busy", locks: shared }), "busy");
  const second = withPublishLock(async () => { log.push("second"); }, { locks: shared });
  finish();
  await Promise.all([first, second]);
  assert.deepEqual(log, ["first", "first done", "second"]);
});

test("a failed publish is passed on once and gives the lock back; with no locks it still runs", async () => {
  const shared = locks();
  let ran = 0;
  const fail = async () => { ran++; throw new Error("no"); };
  await assert.rejects(withPublishLock(fail, { locks: shared }), /no/);
  assert.equal(ran, 1, "never published a second time for its own error");
  assert.equal(await withPublishLock(async () => "ok", { taken: "busy", locks: shared }), "ok");
  const refusing = { request: () => Promise.reject(new DOMException("no locks here", "SecurityError")) } as unknown as Pick<LockManager, "request">;
  assert.equal(await withPublishLock(async () => "ok", { locks: refusing }), "ok");
  assert.equal(await withPublishLock(async () => "ok", { locks: undefined }), "ok");
});

// ── What it is told, and says ───────────────────────────────────────────────

test("a sentence names what is behind", () => {
  const s: PageRef = { kind: "site", id: "a" }, e: PageRef = { kind: "event", id: "b" };
  assert.deepEqual(pagesWords([s]), { what: "website", are: "is" });
  assert.deepEqual(pagesWords([s, s]), { what: "websites", are: "are" });
  assert.deepEqual(pagesWords([e]), { what: "event page", are: "is" });
  assert.deepEqual(pagesWords([e, e]), { what: "event pages", are: "are" });
  assert.deepEqual(pagesWords([s, e]), { what: "website and event pages", are: "are" });
});

test("a change is heard by the organiser app only", () => {
  pagesChanged(); // a website: nobody listens
  let heard = 0;
  onPagesChanged(() => { heard++; });
  pagesChanged();
  assert.equal(heard, 1);
});

const src = (p: string) => readFileSync(new URL(`../src/${p}`, import.meta.url), "utf-8");
const fnOf = (code: string, name: string) => {
  const at = code.indexOf(`export async function ${name}(`);
  assert.ok(at >= 0, name);
  return code.slice(at, code.indexOf("\n}", at));
};

test("every way an event or a website's list changes is told", () => {
  const events = src("lib/api/events.ts"), sites = src("lib/api/sites.ts");
  assert.match(fnOf(events, "signEventFeedSoc"), /const version = await writeContentFeed\([\s\S]*?\}\);\s*pagesChanged\(\);\s*return version;/, "after it is signed, never before");
  assert.match(fnOf(events, "cancelEvent"), /if \(!resp\.ok\) throw [^\n]*\n[^\n]*\n\s*pagesChanged\(\);/, "cancelled, whether or not its feed can be signed");
  for (const fn of ["addSiteEvent", "removeSiteEvent"]) assert.match(fnOf(sites, fn), /return listChanged\(await /, fn);
});

test("a publish nobody pressed for never asks anybody to sign in", () => {
  const live = src("lib/creator/pages/refresh-live.ts"), sites = src("lib/api/sites.ts");
  assert.doesNotMatch(live, /ensure(Session|OrganiserUnlock|IdentitySeed|AccountSetup)|getContentFeedSigner\(\)/);
  assert.equal(live.match(/auth(Get|Post)</g)?.length, live.match(/undefined, QUIET\)/g)?.length, "every call of its own");
  assert.match(live, /postSignedSoc\(body, QUIET\)/);
  assert.equal(live.match(/background: true/g)?.length, 2, "both kinds of page");
  for (const fn of ["deploySite", "deployEventPage"]) {
    const body = fnOf(sites, fn);
    const calls = body.match(/auth(Get|Post)</g)!.length + body.match(/signAndUploadSoc\(/g)!.length;
    assert.equal(body.match(/establish: !background|\bsession\b(?=[,)])/g)?.length, calls, `${fn}: each call and each signature`);
  }
  assert.match(fnOf(sites, "deployEventPage"), /opts\.background \? "&sure=1" : ""/, "built only on an event read for certain");
});

test("it is bound to the account it began for, under the publish lock", () => {
  const live = src("lib/creator/pages/refresh-live.ts");
  assert.match(live, /const mayAsk = \(\) => signedIn\(\) && auth\.hasSession && canOrganise\(auth\.doors\) && !auth\.removalProgress && !auth\.pendingRemoval;/);
  assert.match(live, /withPublishLock<Published>\(async \(\) => \{\s*const signer = await auth\.getContentFeedSignerIfPresent\(\);[^\n]*\s*[^\n]*\s*if \(!signer \|\| !mayAsk\(\)\) return \{\};\s*const unbind = bindWritesTo\(signer\.address, signedIn\);/);
  assert.match(live, /if \(now !== onto\.read\) throw /, "a save never lands on another design");
});

test("a website carries none of it", () => {
  for (const p of ["lib/api/events.ts", "lib/api/sites.ts", "lib/api/pages-changed.ts"]) assert.doesNotMatch(src(p), /import[^;]*creator\/pages/);
  assert.match(src("lib/creator/pages/page-refresh.svelte.ts"), /import\("\.\/refresh-live\.js"\)/, "what publishes is loaded when needed");
  assert.match(src("lib/layouts/CreatorShell.svelte"), /\{#if pageRefresh\.status\}\s*\{#await import\("\.\.\/creator\/pages\/PagesStatus\.svelte"\)/);
});
