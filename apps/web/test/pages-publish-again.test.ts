/**
 * A website published again by itself goes out exactly as it was last published, never as a design in
 * progress and never over a newer one (creator/pages/publish-again.ts); and one publish at a time in
 * a browser (publish-lock.ts).
 */
import test from "node:test";
import assert from "node:assert/strict";
import type { Site } from "@woco/shared";
import { publishSiteAgain, refusal, type SiteIO } from "../src/lib/creator/pages/publish-again.ts";
import { withPublishLock } from "../src/lib/creator/pages/publish-lock.ts";

const SITE = "s2-site";
const EVENT = "11111111-2222-4333-8444-555555555555";
const NAMES = { [EVENT]: "summer-party" };
const REPLACED = { ok: false, status: 409, code: "SITE_SETTINGS_CHANGED", error: "Another version was saved" };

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
    deploy: async (s, _copies, version) => {
      log.push(`deploy ${s.theme.brandName} as ${version}`);
      return { ok: true };
    },
    ...over,
  };
  return { log, again: () => publishSiteAgain(SITE, io) };
}

test("only the files go out when no address is new; the settings are not written", async () => {
  const s = site();
  assert.equal(await s.again(), null);
  assert.deepEqual(s.log, ["deploy design 4 as 4"]);
});

test("an event's first address is saved before the files that use it, which say they are built from that save", async () => {
  const s = site({}, [settings(4, { eventNames: undefined })]);
  assert.equal(await s.again(), null);
  assert.deepEqual(s.log, ["save 5 summer-party", "deploy design 4 as 5"]);
});

test("everything else in the settings goes out as it was published, events sold on other sites too", async () => {
  const kept = { pages: [{ id: "home" }], outsideEvents: [{ url: "https://tickets.example/1", title: "Elsewhere" }] } as unknown as Partial<Site>;
  const out: Site[] = [];
  const s = site({
    save: async (x) => (out.push(x), 5),
    deploy: async (x) => (out.push(x), { ok: true }),
  }, [settings(4, { ...kept, eventNames: undefined })]);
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

test("a design saved on another device meanwhile is the one that goes out, and not for ever", async () => {
  const seen: number[] = [];
  const refuse = (until: number): Partial<SiteIO> => ({ deploy: async (_s, _c, v) => (seen.push(v), v < until ? REPLACED : { ok: true }) });
  assert.equal(await site(refuse(5), [settings(4), settings(5)]).again(), null);
  assert.deepEqual(seen.splice(0), [4, 5]);
  assert.equal(await site(refuse(99), [4, 5, 6, 7].map((v) => settings(v))).again(), "busy", "somebody is at work there: looked at again later");
  assert.deepEqual(seen, [4, 5]);
});

test("a publish the server refuses is not taken for one that went out", async (t) => {
  t.mock.method(console, "warn", () => {});
  assert.deepEqual(await site({ deploy: async () => ({ ok: false, status: 403, error: "Verify first", code: "STRIPE_VERIFICATION_REQUIRED" }) }).again(), { code: "STRIPE_VERIFICATION_REQUIRED" });
  assert.equal(await site({ deploy: async () => ({ ok: false, status: 409, code: "DEPLOY_IN_PROGRESS" }) }).again(), "busy");
});

test("a refusal is passed on by its code; the server's own words go to the log", (t) => {
  const warned = t.mock.method(console, "warn", () => {});
  for (const code of ["DEPLOY_IN_PROGRESS", "STORAGE_BUSY", "SITE_SETTINGS_CHANGED"]) assert.equal(refusal({ ok: false, status: 409, code, error: "wait" }), "busy", code);
  assert.equal(warned.mock.callCount(), 0);
  assert.deepEqual(refusal({ ok: false, status: 409, error: "Malformed site collection", code: "COLLECTION_MISMATCH" }), { code: "COLLECTION_MISMATCH" });
  assert.ok(warned.mock.calls[0]!.arguments.includes("Malformed site collection"));
  assert.deepEqual(refusal({ ok: false, status: 502, error: "HTTP 502: <html>" }), {});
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
