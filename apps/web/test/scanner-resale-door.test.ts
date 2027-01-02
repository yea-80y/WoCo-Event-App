/**
 * A ticket that can be sold on, at a door with one phone (owner, 2026-12-30: a sold ticket never admits whoever sold it).
 * The server's half - which tickets the list says to ask about, and its answer when asked - is
 * apps/server/test/resale-door-list.test.ts and resale-door.test.ts.
 *
 * What must hold here: this phone lets nobody in by itself on a ticket its list says to ask about, whatever the signal, and
 * goes by the list the ticket was checked against. A name lets in only the person it belongs to.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { buildTicketCanonicalMessage, type CheckinPack, type CheckinRecord, type RosterEntry } from "@woco/shared";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { afterVerify, clock, db, HOUR, makePass, openTab, packFor, removeCompiledStore, resetWorld, seriesId, server, settle, storeEvent, tick, waitFor, type Scanner } from "./scanner-store-harness.js";
import { clockTime, LAST_LIST_MESSAGE, listStateOf, mustAsk, NOT_THEIRS_MESSAGE, OFFLINE_MESSAGE, WAS_FOR_SALE_MESSAGE } from "../src/lib/scanner/admission.js";
import { emptyDoorEntries, mergeDoorRoster } from "../src/lib/scanner/door-entries.js";
import { MISS_FAILED_MESSAGE, MISS_OFFLINE_MESSAGE } from "../src/lib/scanner/pack-refresh.js";
import { OTHER_CODE_REASON } from "../src/lib/scanner/verify.js";

test.after(removeCompiledStore);
test.beforeEach(resetWorld);

const EV = "event-resale", S = seriesId(EV), ONCHAIN = ("0x" + "11".repeat(32)) as `0x${string}`;
const holder = () => {
  const key = privateKeyToAccount(generatePrivateKey());
  return {
    code: key.address.toLowerCase(),
    qr: async (edition = 1) => `woco://t/${EV}/${S}/${edition}/${await key.signMessage({ message: buildTicketCanonicalMessage({ onChainEventId: ONCHAIN, seriesId: S, edition }) })}`,
  };
};
const [SELLER, BUYER] = [holder(), holder()], NEXT = "0x" + "cc".repeat(20);
const list = (owners: Array<string | null>, over: Partial<CheckinPack> = {}): Partial<CheckinPack> =>
  ({ v: 3, series: [{ seriesId: S, name: "General", totalSupply: 10, onChainEventId: ONCHAIN, slotOwners: owners }], ...over });
const at = (edition: number) => ({ seriesId: S, edition });
const serve = (pack: Partial<CheckinPack>) => server.handlers.set("/pack", () => Response.json({ ok: true, data: packFor(EV, pack) }));
type Claim = { edition: number; owner?: string; claimId: string; method: "scan" | "manual"; at: string };
const claims = () => server.requests.filter((r) => r.url.pathname.endsWith("/claim")).map((r) => JSON.parse(String(r.body)) as Claim);
const admitting = () => server.handlers.set("/claim", (_u, init) => {
  const c = JSON.parse(String(init!.body)) as Claim;
  return Response.json({ ok: true, data: { status: "admitted", record: { ...at(c.edition), at: c.at, deviceId: "x", method: c.method, claimId: c.claimId, owner: c.owner } } });
});
/** One phone with this list. No handler = no server to reach; `online` is what the phone believes. */
async function phone(t: test.TestContext, pack: Partial<CheckinPack>, online = true): Promise<Scanner> {
  await storeEvent(makePass(EV, "a".repeat(32)), pack);
  const s = await openTab(t);
  assert.equal(await s.openEvent(EV), true);
  await settle();
  s.online = online;
  return s;
}
const nothing = async (s: Scanner) => assert.deepEqual([s.checkedInCount, (await db.getAllCheckins(EV)).length, (await db.getPending(EV)).length], [0, 0, 0]);

// ── What the list says ──────────────────────────────────────────────────────

test("what a phone must ask about, and what it tells staff with no connection", () => {
  const now = Date.now(), soon = new Date(now + HOUR).toISOString(), past = new Date(now - 1).toISOString();
  const words = (p: Parameters<typeof mustAsk>[0], t = at(1)) => mustAsk(p, t, now)?.offline;
  for (const askFor of [undefined, "all", []] as const) assert.equal(words({ doorMode: "several", askFor }), OFFLINE_MESSAGE);
  assert.equal(words({ askFor: [] }), OFFLINE_MESSAGE, "a list that names no mode is a shared door's");
  assert.equal(words({ doorMode: "single" }), undefined);
  assert.equal(words({ doorMode: "single", askFor: [] }), undefined);
  for (const [t, asks] of [[at(1), true], [at(2), false], [{ seriesId: "other", edition: 1 }, false]] as const) {
    assert.equal(words({ doorMode: "single", askFor: [at(1)] }, t), asks ? WAS_FOR_SALE_MESSAGE : undefined);
  }
  assert.match(words({ doorMode: "single", askFor: "all", finalFrom: soon })!, new RegExp(`until the final list is ready, from ${clockTime(soon, now)}$`));
  assert.equal(words({ doorMode: "single", askFor: "all", finalFrom: past }), LAST_LIST_MESSAGE);
  for (const askFor of ["all", "some", null, { edition: 1 }] as never[]) assert.ok(words({ doorMode: "single", askFor }), "a list this code does not know is every ticket");
  assert.deepEqual(
    [{}, { askFor: [] }, { askFor: "all", finalFrom: soon }, { askFor: "all", finalFrom: new Date(now).toISOString() }, { askFor: "all" }].map((p) => listStateOf(p as CheckinPack, now).kind),
    ["always", "final", "until", "due", "unknown"],
  );
});

test("a time on another day says which day", () => {
  const now = new Date(2027, 0, 20, 12).getTime(), on = (d: number) => clockTime(new Date(2027, 0, d, 19, 5).toISOString(), now);
  assert.ok(on(21).endsWith(on(20)) && on(21).length > on(20).length && on(21).includes("21"), on(21));
});

// ── The camera ──────────────────────────────────────────────────────────────

test("until resale stops: asked every time; with no connection nobody is let in and nothing is recorded", async (t) => {
  const s = await phone(t, list([SELLER.code], { askFor: "all", finalFrom: new Date(Date.now() + HOUR).toISOString() }), false);
  const off = await s.scan(await SELLER.qr());
  assert.ok(off.kind === "cant-confirm" && /until the final list is ready/.test(off.message), JSON.stringify(off));
  assert.equal((await s.manualCheckin({ ...at(1), owner: SELLER.code })).kind, "cant-confirm");
  // The phone thinks it has signal: no answer is not a yes either.
  s.online = true;
  assert.equal((await s.scan(await SELLER.qr())).kind, "cant-confirm");
  await nothing(s);

  admitting();
  assert.equal((await s.scan(await SELLER.qr())).kind, "checked-in");
  assert.deepEqual(claims().map((c) => [c.owner, c.method]), [[SELLER.code, "scan"], [SELLER.code, "scan"]]);
  s.online = false;
  assert.equal((await s.scan(await SELLER.qr())).kind, "duplicate");
  assert.equal(s.checkedInCount, 1);
});

test("the last list: lets in with no signal, all but the tickets it names", async (t) => {
  const named = holder();
  const s = await phone(t, list([SELLER.code, named.code], { askFor: [at(2)] }), false);
  assert.deepEqual([(await s.scan(await SELLER.qr())).kind, (await s.scan(await SELLER.qr())).kind], ["checked-in", "duplicate"]);
  const asked = await s.scan(await named.qr(2));
  assert.ok(asked.kind === "cant-confirm" && asked.message === WAS_FOR_SALE_MESSAGE);
  assert.deepEqual([await s.manualCheckin({ ...at(2), owner: named.code }), s.checkedInCount], [{ kind: "cant-confirm", message: WAS_FOR_SALE_MESSAGE }, 1]);
  s.online = true;
  admitting();
  assert.equal((await s.scan(await named.qr(2))).kind, "checked-in");
  assert.deepEqual(claims().map((c) => c.edition), [2]);
});

test("a phone with the first kind of list that never connects again lets nobody in, however late it is", async (t) => {
  const s = await phone(t, list([SELLER.code], { askFor: "all", finalFrom: new Date(Date.now() + HOUR).toISOString() }), false);
  assert.equal(s.listState?.kind, "until");
  clock.offsetMs = 3 * HOUR;
  tick(15_000);
  assert.equal(s.listState?.kind, "due", "and the screen says what to do");
  const out = await s.scan(await SELLER.qr());
  assert.ok(out.kind === "cant-confirm" && out.message === LAST_LIST_MESSAGE);
  await nothing(s);
});

test("the ticket is sold and the last list lands while its seller's code is being checked: still asked about", async (t) => {
  const s = await phone(t, list([SELLER.code], { askFor: "all" }));
  serve(list([BUYER.code], { askFor: [] }));
  server.handlers.set("/claim", () => Response.json({ ok: false, reason: "ticket-moved" }, { status: 409 }));
  afterVerify(async () => { afterVerify(undefined); assert.equal(await s.refreshPack(), true); });
  assert.equal((await s.scan(await SELLER.qr())).kind, "cant-confirm");
  assert.deepEqual([claims().length, s.listState?.kind], [1, "final"]);
  await nothing(s);
  // And the other way round: a ticket its first list knew nothing of is decided by the list that did.
  server.handlers.delete("/claim");
  assert.equal((await s.scan(await BUYER.qr())).kind, "checked-in");
});

test("a new code the phone has not heard of: one more look, then whoever has it now is in and whoever had it is not", async (t) => {
  // Sold on; and given a new code by the organiser where nothing is resold, or after the last list.
  for (const had of [{ askFor: "all" }, {}, { askFor: [] }] as Array<Partial<CheckinPack>>) {
    resetWorld();
    const s = await phone(t, list([SELLER.code], had));
    serve(list([BUYER.code], had.askFor ? { askFor: [] } : {}));
    assert.equal((await s.scan(await BUYER.qr())).kind, "checked-in", JSON.stringify(had));
    const out = await s.scan(await SELLER.qr());
    assert.ok(out.kind === "rejected" && out.reason === OTHER_CODE_REASON, JSON.stringify(out));
  }
});

test("a code that does not match, and no newer list to be had: unsure only where the ticket may have a new holder", async (t) => {
  const shared = { doorMode: "several" as const };
  for (const [pack, online, want] of [
    [{ askFor: "all" }, false, MISS_OFFLINE_MESSAGE],
    [{ askFor: [at(1)] }, false, MISS_OFFLINE_MESSAGE],
    [{ askFor: "all" }, true, MISS_FAILED_MESSAGE],
    [shared, false, MISS_OFFLINE_MESSAGE],
    [{ askFor: [] }, false, null],
    [{ askFor: [at(2)] }, true, null],
    [{}, false, null],
    [{}, true, null],
  ] as const) {
    resetWorld();
    const s = await phone(t, list([SELLER.code], pack as Partial<CheckinPack>), online);
    const out = await s.scan(await BUYER.qr());
    assert.deepEqual(out.kind === "cant-confirm" ? out.message : out.kind === "rejected" && out.reason === OTHER_CODE_REASON ? null : out, want, JSON.stringify([pack, online]));
  }
});

// ── By name ─────────────────────────────────────────────────────────────────

test("sold on: the seller's name is gone, and a tap on it lets nobody in", async (t) => {
  const named = (name: string, edition: number, owner?: string, source?: "sale"): RosterEntry => ({ ...at(edition), seriesName: "General", name, ...(owner ? { owner } : {}), ...(source ? { source } : {}) });
  const roster = [named("Sam", 1, SELLER.code), named("Nobody's code", 2), named("Ada", 3, "0xaa")];
  const state = { ...emptyDoorEntries(), entries: new Map([[`${S} 1`, named("Bo", 1, BUYER.code, "sale")], [`${S} 4`, named("Cy", 4, "0xcc", "sale")]]) };
  const names = (codes: Record<number, string>) => mergeDoorRoster(roster, state, (x) => codes[x.edition]).map((r) => r.name);
  assert.deepEqual(names({ 1: SELLER.code, 2: "0x02", 3: "0xaa", 4: "0xcc" }), ["Sam", "Nobody's code", "Ada", "Cy"]);
  assert.deepEqual(names({ 1: BUYER.code, 3: "0xaa", 4: "0xdd" }), ["Nobody's code", "Ada", "Bo"]);
  assert.deepEqual(names({ 1: "0x03" }), ["Nobody's code", "Ada", "Cy"], "sold on twice, and the last buyer's name has not come");
  // The organiser's list was made while the ticket was on its way: no name, and the buyer's code.
  const blank = (owner: string) => mergeDoorRoster([{ ...at(1), seriesName: "General", owner }], state, () => BUYER.code).map((r) => r.name);
  assert.deepEqual([blank(BUYER.code), blank(SELLER.code)], [["Bo"], ["Bo"]]);
  assert.equal(mergeDoorRoster([{ ...at(1), seriesName: "General", owner: NEXT }], state, () => NEXT).length, 1, "a ticket with no name from either is still listed");

  for (const pack of [{ askFor: [] }, { askFor: "all" }, { doorMode: "several" }] as Array<Partial<CheckinPack>>) {
    resetWorld();
    admitting();
    const s = await phone(t, list([BUYER.code, null], pack));
    assert.deepEqual(await s.manualCheckin({ ...at(1), owner: SELLER.code }), { kind: "cant-confirm", message: NOT_THEIRS_MESSAGE });
    if (!pack.doorMode) for (const who of [at(1), at(2), { ...at(2), owner: SELLER.code }]) assert.deepEqual(await s.manualCheckin(who), { kind: "cant-confirm", message: NOT_THEIRS_MESSAGE }, "nothing to compare");
    assert.deepEqual([claims().length, s.checkedInCount], [0, 0]);
    assert.equal((await s.manualCheckin({ ...at(1), owner: BUYER.code })).kind, "checked-in");
  }
  // A shared door's list can be behind: the server is told whose name it was, never whose ticket it is now.
  resetWorld();
  admitting();
  const s = await phone(t, list([null, null, BUYER.code], { doorMode: "several" }));
  await s.manualCheckin({ ...at(1), owner: SELLER.code });
  await s.manualCheckin(at(2));
  await s.manualCheckin(at(3));
  assert.deepEqual(claims().map((c) => c.owner), [SELLER.code, undefined, undefined]);
  // However the list writes a code.
  resetWorld();
  const q = await phone(t, list([`0x${BUYER.code.slice(2).toUpperCase()}`], { askFor: [] }), false);
  q.roster = [named("Bo", 1, BUYER.code)];
  assert.deepEqual(q.attendees.map((r) => r.name), ["Bo"]);
  assert.equal((await q.manualCheckin(q.attendees[0]!)).kind, "checked-in");
});

// ── A lost answer ───────────────────────────────────────────────────────────

test("let in by the server, but the answer never came: the next scan lets them in, and only that one", async (t) => {
  const s = await phone(t, list([SELLER.code], { askFor: "all" }));
  let kept: CheckinRecord | undefined;
  const device = (init?: RequestInit) => (init!.headers as Record<string, string>)["X-Scanner-Device"]!;
  server.handlers.set("/claim", (_u, init) => {
    const c = JSON.parse(String(init!.body)) as Claim;
    kept = { ...at(c.edition), at: c.at, deviceId: device(init), method: c.method, claimId: c.claimId, owner: c.owner };
    throw new TypeError("the signal went");
  });
  assert.equal((await s.scan(await SELLER.qr())).kind, "cant-confirm");
  serve(list([SELLER.code], { askFor: [], checkins: [kept!] }));
  await s.refreshPack();
  assert.equal(s.checkedInCount, 1);
  s.online = false;
  assert.deepEqual([(await s.scan(await SELLER.qr())).kind, (await s.scan(await SELLER.qr())).kind], ["checked-in", "duplicate"]);

  // Let in by the phone itself before the server's record of the lost claim comes back.
  resetWorld();
  const q = await phone(t, list([SELLER.code], { askFor: "all" }));
  server.handlers.set("/claim", (_u, init) => {
    const c = JSON.parse(String(init!.body)) as Claim;
    kept = { ...at(1), at: c.at, deviceId: device(init), method: "scan", claimId: c.claimId, owner: c.owner };
    throw new TypeError("the signal went");
  });
  await q.scan(await SELLER.qr());
  serve(list([SELLER.code], { askFor: [] }));
  await q.refreshPack();
  assert.equal((await q.scan(await SELLER.qr())).kind, "checked-in");
  serve(list([SELLER.code], { askFor: [], checkins: [kept!] }));
  await q.refreshPack();
  assert.equal((await q.scan(await SELLER.qr())).kind, "duplicate");

  // Another phone's check-in, or one this phone was told about, is a check-in.
  for (const [over, told] of [[{ deviceId: "another" }, false], [{}, true]] as const) {
    resetWorld();
    const p = await phone(t, list([SELLER.code], { askFor: "all" }));
    server.handlers.set("/claim", (_u, init) => {
      const c = JSON.parse(String(init!.body)) as Claim;
      kept = { ...at(1), at: c.at, deviceId: device(init), method: "scan", claimId: c.claimId, owner: c.owner, ...over };
      return told ? Response.json({ ok: true, data: { status: "admitted", record: kept } }) : Response.json({ ok: false }, { status: 503 });
    });
    assert.equal((await p.scan(await SELLER.qr())).kind, told ? "checked-in" : "cant-confirm");
    // As if the clearing had failed.
    await db.setPendingClaimId(EV, S, 1, kept!.claimId!);
    serve(list([SELLER.code], { askFor: [], checkins: [kept!] }));
    await p.refreshPack();
    assert.equal((await p.scan(await SELLER.qr())).kind, "duplicate");
  }
  // Nor is a claim still waiting for its answer, when it is not the one that let them in.
  resetWorld();
  const r = await phone(t, list([SELLER.code], { askFor: [] }));
  serve(list([SELLER.code], { askFor: [], checkins: [{ ...at(1), at: new Date().toISOString(), deviceId: (r as unknown as { deviceId: string }).deviceId, method: "scan", claimId: "one", owner: SELLER.code }] }));
  await r.refreshPack();
  await db.setPendingClaimId(EV, S, 1, "two");
  assert.equal((await r.scan(await SELLER.qr())).kind, "duplicate");
  assert.equal(await db.getPendingClaimId(EV, S, 1), "two");
});

// ── Evenings ────────────────────────────────────────────────────────────────

/** What the server does for one ticket, as its own tests pin it: routes/checkin.ts, lib/resale/door.ts and door-list.ts. */
function evening(rnd: () => number) {
  const e = { code: SELLER.code, moving: false, up: false, stopped: false, in: [] as CheckinRecord[], sold: false, lag: false };
  const letIn = (c: string) => e.in.some((r) => !r.owner || r.owner === c);
  const pack = (): Partial<CheckinPack> => {
    const askFor = !e.stopped ? "all" as const : e.up || e.moving || e.lag ? [at(1)] : [];
    return list([e.lag || e.moving ? SELLER.code : e.code], { askFor, checkins: e.in.filter((r) => !r.owner || r.owner === e.code) });
  };
  server.handlers.set("/pack", () => Response.json({ ok: true, data: packFor(EV, pack()) }));
  server.handlers.set("/claim", (_u, init) => {
    const c = JSON.parse(String(init!.body)) as Claim & { deviceId?: string };
    const now = e.moving ? BUYER.code : e.code;
    if (c.owner !== now) return Response.json({ ok: false, reason: "ticket-moved" }, { status: 409 });
    const had = e.in.find((r) => !r.owner || r.owner === now);
    const device = (init!.headers as Record<string, string>)["X-Scanner-Device"]!;
    const record = had ?? { ...at(1), at: c.at, deviceId: device, method: c.method, claimId: c.claimId, owner: c.owner };
    if (!had) e.in.push(record);
    e.up = false;
    if (rnd() < 0.2) throw new TypeError("the answer was lost");
    return Response.json({ ok: true, data: { status: had && had.claimId !== c.claimId ? "already-in" : "admitted", record } });
  });
  server.handlers.set("/sync", (_u, init) => {
    for (const r of (JSON.parse(String(init!.body)) as { checkins: CheckinRecord[] }).checkins) if (!e.in.some((x) => x.owner === r.owner)) e.in.push(r);
    return Response.json({ ok: true, data: { checkins: e.in.filter((r) => !r.owner || r.owner === e.code), conflicts: [] } });
  });
  return {
    e,
    steps: {
      putUp: () => { if (!e.stopped && !e.sold && !letIn(SELLER.code)) e.up = true; },
      pay: () => { if (e.up && !letIn(SELLER.code)) { e.up = false; e.moving = true; e.sold = true; } },
      moved: () => { if (e.moving) { e.moving = false; e.code = BUYER.code; e.lag = rnd() < 0.3; } },
      chainCatchesUp: () => { e.lag = false; },
      stop: () => { e.stopped = true; },
    },
  };
}

test("any evening: once somebody has bought the ticket its seller is never let in, and nobody is let in twice", async (t) => {
  let seed = 7;
  const rnd = () => ((seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648) / 2_147_483_648);
  const qr = { seller: await SELLER.qr(), buyer: await BUYER.qr() };
  const seen = { seller: 0, buyer: 0, sold: 0, alone: 0 };
  const until = performance.now() + 25_000;
  let run = 0;
  for (; run < 400 && performance.now() < until; run++) {
    resetWorld();
    const { e, steps } = evening(rnd);
    const s = await phone(t, list([SELLER.code], { askFor: "all" }), true);
    const got: string[] = [], log: string[] = [];
    // Two in three: sold before its seller turns up, at some point of the move.
    if (run % 3) for (const step of ["putUp", "pay", "moved", "chainCatchesUp"].slice(0, 2 + Math.floor(rnd() * 3)) as Array<keyof typeof steps>) { steps[step](); log.push(step); }
    const todo = { ...steps, refresh: () => s.refreshPack(), sync: () => s.sync(), signal: () => { s.online = !s.online; } };
    for (let i = 0; i < 24; i++) {
      const pick = rnd();
      if (pick < 0.55) {
        const name = (Object.keys(todo) as Array<keyof typeof todo>)[Math.floor(rnd() * Object.keys(todo).length)]!;
        log.push(name);
        await todo[name]();
        continue;
      }
      const who = rnd() < 0.5 ? "seller" : "buyer", byName = rnd() < 0.3, sold = e.sold, offline = !s.online;
      if (who === "buyer" && !sold) continue;
      // Something else may happen while the code is being checked.
      const during = rnd() < 0.3 ? (Object.keys(steps) as Array<keyof typeof steps>)[Math.floor(rnd() * 5)]! : null;
      if (during && !byName) afterVerify(async () => { afterVerify(undefined); steps[during](); if (rnd() < 0.5) await s.refreshPack(); });
      const out = byName ? await s.manualCheckin({ ...at(1), owner: who === "seller" ? SELLER.code : BUYER.code }) : await s.scan(qr[who]);
      afterVerify(undefined);
      log.push(`${who}${byName ? " by name" : ""}${during ? ` +${during}` : ""}: ${out.kind}`);
      if (out.kind !== "checked-in") continue;
      assert.ok(who === "buyer" || !e.sold, `run ${run}: ${log.join(", ")}`);
      got.push(who);
      seen[who]++;
      if (offline) seen.alone++;
    }
    if (e.sold) seen.sold++;
    assert.ok(got.length <= 1, `run ${run}: ${log.join(", ")}`);
    await settle(3);
    s.reprovision();
  }
  assert.ok(run >= 100 && seen.seller >= run / 10 && seen.buyer >= run / 10 && seen.sold >= run / 2 && seen.alone >= run / 50, JSON.stringify({ run, ...seen }));
  t.diagnostic(JSON.stringify({ run, ...seen }));
});
