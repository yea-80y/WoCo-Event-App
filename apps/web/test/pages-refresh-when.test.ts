/**
 * When an organiser's published pages are looked at (creator/pages/refresh-when.ts), and the rules for
 * one account: nothing is asked of anybody, and nothing goes out for an account that has left
 * (refresh-account.ts).
 */
import test from "node:test";
import assert from "node:assert/strict";
import type { ApiResponse, PageBehind, PagesBehind } from "@woco/shared";
import { NotAuthenticatedError } from "../src/lib/api/not-authenticated.ts";
import { refreshAccount, type Account } from "../src/lib/creator/pages/refresh-account.ts";
import { REFRESH_WAITS_MS, type RefreshIO, type RefreshStatus, type Tries } from "../src/lib/creator/pages/refresh-run.ts";
import { LOOK_AGAIN_MS, refreshWhen, SETTLE_MS } from "../src/lib/creator/pages/refresh-when.ts";

const PAGE: PageBehind = { kind: "site", id: "s2-a", wants: "w1:a" };
const tick = () => new Promise((r) => setImmediate(r));

type Play = (io: Pick<RefreshIO, "say" | "wait">, n: number, tried: Tries) => Promise<void>;
const nothing: Play = async (io) => {
  io.say({ kind: "looking" });
  io.say({ kind: "nothing" });
};

/** Plays each run with `play`, on a clock of its own. */
function when(play: Play = nothing) {
  let timers: { at: number; then: () => void }[] = [];
  const h = {
    account: "0x1" as string | null,
    time: 0,
    runs: [] as string[],
    shown: [] as (RefreshStatus["kind"] | null)[],
    tries: [] as Tries[],
    timers: () => timers.length,
    async pass(ms: number) {
      h.time += ms;
      const due = timers.filter((t) => t.at <= h.time);
      timers = timers.filter((t) => t.at > h.time);
      for (const t of due) t.then();
      await tick();
    },
  };
  const r = refreshWhen({
    account: () => h.account,
    run: async (account, io, tried) => {
      h.runs.push(account);
      h.tries.push(tried);
      await play(io, h.runs.length, tried);
    },
    show: (s) => void h.shown.push(s?.kind ?? null),
    timer: (ms, then) => {
      const t = { at: h.time + ms, then };
      timers.push(t);
      return () => { timers = timers.filter((x) => x !== t); };
    },
    clock: () => h.time,
  });
  return Object.assign(h, r, { soon: async () => { r.soon(); await tick(); } });
}

test("several changes in a row are one look, a moment after the last", async () => {
  const w = when();
  await w.soon();
  await w.pass(SETTLE_MS - 1);
  await w.soon();
  await w.pass(SETTLE_MS - 1);
  assert.deepEqual(w.runs, []);
  await w.pass(1);
  assert.deepEqual(w.runs, ["0x1"]);
  await w.pass(SETTLE_MS * 10);
  assert.equal(w.runs.length, 1, "and no more by itself");
  await w.now();
  await w.soon();
  assert.equal(w.runs.length, 2, "also after a Save, which did not wait");
  await w.pass(SETTLE_MS);
  assert.equal(w.runs.length, 3);
});

test("Save looks at once, also when its own change has just begun the wait, and hears how it ended", async () => {
  const w = when();
  await w.soon();
  assert.deepEqual(await w.now(), { kind: "nothing" });
  assert.deepEqual([w.runs.length, w.timers()], [1, 0], "once, and nothing left waiting");
});

test("a save during a look is answered by the look after it, never by the one that may have missed it", async () => {
  let finish!: () => void;
  const w = when(async (io, n) => {
    io.say({ kind: "looking" });
    if (n === 1) await new Promise<void>((r) => { finish = r; });
    io.say(n === 1 ? { kind: "nothing" } : { kind: "updated", pages: [PAGE] });
  });
  const first = w.now();
  await tick();
  const second = w.now();
  finish();
  assert.deepEqual(await first, { kind: "nothing" });
  assert.deepEqual(await second, { kind: "updated", pages: [PAGE] });
  assert.equal(w.runs.length, 2);
});

test("a save while a run rests is looked at in it, once", async () => {
  const w = when(async (io) => {
    do {
      io.say({ kind: "looking" });
      io.say({ kind: "later" });
    } while (await io.wait(60_000));
  });
  await w.now();
  assert.deepEqual(await w.now(), { kind: "later" });
  await w.pass(60_000);
  assert.equal(w.runs.length, 1);
});

test("a save that lands while the server is being asked is looked at next, not after the wait", async () => {
  let answered!: () => void;
  const w = when(async (io, n) => {
    for (let woken = true; woken; woken = await io.wait(60_000)) {
      io.say({ kind: "looking" });
      await new Promise<void>((r) => { answered = r; });
      io.say({ kind: "later" });
    }
    assert.equal(n, 1);
  });
  void w.now();
  await tick();
  let told: RefreshStatus | null | undefined;
  void w.now().then((s) => { told = s; });
  answered();
  await tick();
  assert.deepEqual([w.shown, told, w.timers()], [["looking", "later", "looking"], undefined, 0]);
  answered();
  await tick();
  assert.deepEqual([told, w.timers()], [{ kind: "later" }, 1], "and then it rests: nobody has asked since");
});

test("stopped half way: whoever waits is told so, and nothing stays said to be under way", async (t) => {
  const signedOut = when(async (io) => { io.say({ kind: "looking" }); });
  assert.equal(await signedOut.now(), null);
  assert.deepEqual(signedOut.shown, ["looking", null]);

  t.mock.method(console, "warn", () => {});
  const broken = when(async (io) => { io.say({ kind: "updating", pages: [] }); throw new Error("no"); });
  assert.equal(await broken.now(), null);
  assert.equal(broken.shown.at(-1), null);
  assert.equal(await broken.now(), null);
  assert.equal(broken.runs.length, 2, "and the next one still runs");

  const nobody = when();
  nobody.account = null;
  assert.equal(await nobody.now(), null);
  assert.deepEqual(nobody.runs, []);
});

test("what was tried is kept between looks, dropped by the button, and never another account's", async () => {
  const w = when(async (io, n, tried) => {
    if (n === 1) tried.set(PAGE.id, { wants: "w", tries: 2 });
    io.say({ kind: "nothing" });
  });
  await w.now();
  await w.now();
  assert.equal(w.tries[1]!.get(PAGE.id)!.tries, 2);
  await w.again();
  assert.equal(w.tries[2]!.size, 0);
  w.account = "0x2";
  await w.now();
  assert.notEqual(w.tries[3], w.tries[2]);
});

test("a tab come back to is looked at again, but not each time", async () => {
  const w = when();
  await w.now();
  await w.pass(LOOK_AGAIN_MS - 1);
  w.cameBack();
  await w.pass(SETTLE_MS);
  assert.equal(w.runs.length, 1);
  w.cameBack();
  await w.pass(SETTLE_MS);
  assert.equal(w.runs.length, 2);
});

// ── For one account, and asking nobody for anything ─────────────────────────

const OWNER = "0xabc";
const ok = (...pages: PageBehind[]): ApiResponse<PagesBehind> => ({ ok: true, data: { pages, unsure: false } });

function account(answers: (ApiResponse<PagesBehind> | Error)[], over: Partial<Account> = {}) {
  const h = { signedIn: true, may: true, published: [] as string[], bound: 0, alive: (): boolean => false, said: [] as RefreshStatus[], asks: 0 };
  const io: Account = {
    signedIn: () => h.signedIn,
    mayAsk: () => h.signedIn && h.may,
    signer: async () => ({ address: OWNER, privKey: "k" }) as never,
    behind: async () => {
      if (h.asks > 50) h.may = false; // for ever
      const res = answers[Math.min(h.asks++, answers.length - 1)]!;
      if (res instanceof Error) throw res;
      return res;
    },
    publish: async (p) => { h.published.push(p.id); return null; },
    bind: (owner, alive) => {
      assert.equal(owner, OWNER);
      h.bound++;
      h.alive = alive;
      return () => { h.bound--; };
    },
    ...over,
  };
  const go = (lock?: Parameters<typeof refreshAccount>[3]) =>
    refreshAccount(io, { say: (s) => void h.said.push(s), wait: async () => false }, new Map(), lock);
  return Object.assign(h, { go, last: () => h.said.at(-1) });
}

test("signed with the key open here, held to this account while it goes out, and let go after", async (t) => {
  const during: unknown[] = [];
  const h = account([ok(PAGE), ok()], {
    publish: async () => {
      during.push(h.bound, h.alive());
      h.signedIn = false;
      during.push(h.alive());
      h.signedIn = true;
      return null;
    },
  });
  await h.go();
  assert.deepEqual([during, h.bound, h.last()], [[1, true, false], 0, { kind: "updated", pages: [PAGE] }]);

  t.mock.method(console, "warn", () => {});
  const fails = account([ok(PAGE)], { publish: async () => { throw new Error("no"); } });
  await fails.go();
  assert.deepEqual([fails.bound, fails.last()], [0, { kind: "behind", pages: [{ ...PAGE, why: {} }] }], "a fault has no words of its own");
});

test("no key open here, or a passkey being removed meanwhile: nothing is signed", async () => {
  const closed = account([ok(PAGE)], { signer: async () => null });
  await closed.go();
  assert.deepEqual([closed.published, closed.last()], [[], { kind: "behind", pages: [PAGE] }]);
  const removing = account([ok(PAGE)], { signer: async () => { removing.may = false; return { address: OWNER } as never; } });
  await removing.go();
  assert.deepEqual(removing.published, []);
});

test("nobody signed in, no session, refused: it stops; the server's faults and limits are asked again", async () => {
  const out = account([ok(PAGE)]);
  out.may = false;
  await out.go();
  assert.deepEqual([out.asks, out.published], [0, []]);
  const asks = async (answer: unknown) => {
    const h = account([answer as never]);
    await h.go();
    return h.asks;
  };
  for (const stop of [new NotAuthenticatedError(), { ok: false, status: 403 }, { ok: false, status: 401 }]) {
    assert.equal(await asks(stop), 1, String(JSON.stringify(stop)));
  }
  for (const later of [new TypeError("offline"), { ok: false, status: 503 }, { ok: false, status: 429 }, { ok: false }, { ok: true }]) {
    assert.equal(await asks(later), REFRESH_WAITS_MS.length + 1, String(JSON.stringify(later)));
  }
});

test("another account signed in while it asked: its answer is not acted on, and it says nothing more", async () => {
  const h = account([], { behind: async () => { h.signedIn = false; return ok(PAGE); } });
  await h.go();
  assert.deepEqual([h.published, h.said.map((s) => s.kind)], [[], ["looking"]]);
});

test("while the builder publishes, a page does not wait in line: it is busy", async () => {
  const h = account([ok(PAGE), ok()]);
  let asked: unknown;
  await h.go(async (_fn, opts) => { asked = opts; return opts!.taken!; });
  assert.deepEqual([asked, h.published, h.last()], [{ taken: "busy" }, [], { kind: "nothing" }]);
});
