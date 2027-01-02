/**
 * Any evening at a door with one phone, for one ticket that can be sold on: whatever order things happen in, no seller gets in
 * on a ticket that is sold or being sold, and nobody gets in twice - except on a ticket the organiser replaced, whose old code a
 * phone with no signal still takes (counted here, `replDouble`). The server here does what routes/checkin.ts,
 * lib/resale/door.ts, door-list.ts and checkin/store.ts do: it refuses a buyer while the ticket changes hands, a sale can fall
 * through or happen twice, a replacement gives the same person a new code, a request or its answer can be lost, and the chain
 * can be ahead of our record or behind it.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { buildTicketCanonicalMessage, type CheckinPack, type CheckinRecord } from "@woco/shared";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { afterVerify, makePass, openTab, packFor, removeCompiledStore, resetWorld, seriesId, server, settle, storeEvent, type Scanner } from "./scanner-store-harness.js";

test.after(removeCompiledStore);

const EV = "event-evenings", S = seriesId(EV), ONCHAIN = ("0x" + "22".repeat(32)) as `0x${string}`;
const T = { seriesId: S, edition: 1 };
const KEYS = await Promise.all(Array.from({ length: 5 }, async () => {
  const key = privateKeyToAccount(generatePrivateKey());
  return { code: key.address.toLowerCase(), qr: `woco://t/${EV}/${S}/1/${await key.signMessage({ message: buildTicketCanonicalMessage({ onChainEventId: ONCHAIN, seriesId: S, edition: 1 }) })}` };
}));
const list = (owner: string | null, over: Partial<CheckinPack> = {}): Partial<CheckinPack> =>
  ({ v: 3, series: [{ seriesId: S, name: "General", totalSupply: 10, onChainEventId: ONCHAIN, slotOwners: [owner] }], ...over });

type Claim = { edition: number; owner?: string; claimId: string; method: "scan" | "manual"; at: string };

function world(rnd: () => number) {
  const w = {
    /** Index into KEYS: the code our sale record has. */
    record: 0,
    /** The ticket ever got a new code on our record (`reissued`). */
    reissued: false,
    /** What a chain read gives. */
    chain: 0,
    lag: false,
    /** Which person has each key: a replacement keeps the person. */
    person: [0] as number[],
    nextKey: 1,
    listing: null as null | "open" | "matched",
    row: false,
    move: null as null | { to: number; kind: "resale" | "replace"; landed: boolean },
    stopped: false,
    in: [] as CheckinRecord[],
    /** Codes a resale took the ticket from, or is taking it from. */
    soldFrom: new Set<string>(),
    sales: 0,
    replaced: 0,
    log: [] as string[],
  };
  const code = (i: number) => KEYS[i]!.code;
  const codeNow = (): string | undefined => (w.move ? code(w.move.to) : w.reissued ? code(w.record) : undefined);
  const letInUnder = (r: CheckinRecord, now: string | undefined) => !r.owner || !now || r.owner === now;
  const isLetIn = (c: string) => w.in.some((r) => letInUnder(r, c));
  const counted = () => w.in.filter((r) => letInUnder(r, w.reissued ? code(w.record) : undefined));
  const chainRead = () => code(w.lag ? w.chain : w.move?.landed ? w.move.to : w.record);

  const pack = (): Partial<CheckinPack> => {
    const owner = chainRead();
    if (!w.stopped) return list(owner, { askFor: "all", checkins: counted() });
    const named = w.listing !== null || w.row || w.move !== null || (w.reissued && code(w.record) !== owner);
    return list(owner, { askFor: named ? [T] : [], checkins: counted() });
  };
  server.handlers.set("/pack", () => Response.json({ ok: true, data: packFor(EV, pack()) }));
  server.handlers.set("/claim", (_u, init) => {
    if (rnd() < 0.1) throw new TypeError("the request was lost");
    const c = JSON.parse(String(init!.body)) as Claim;
    const device = (init!.headers as Record<string, string>)["X-Scanner-Device"]!;
    const now = codeNow();
    if (now !== undefined && c.owner?.toLowerCase() !== now) return Response.json({ ok: false, reason: "ticket-moved" }, { status: 409 });
    if (w.row) return Response.json({ ok: false, error: "being sold" }, { status: 409 });
    // claimCheckin
    const holder = w.in.find((r) => letInUnder(r, now));
    let data: { status: string; record: CheckinRecord };
    if (holder) data = { status: holder.claimId === c.claimId && holder.deviceId === device ? "admitted" : "already-in", record: holder };
    else {
      const record: CheckinRecord = { ...T, at: c.at, deviceId: device, method: c.method, claimId: c.claimId, ...(c.owner ? { owner: c.owner.toLowerCase() } : {}) };
      w.in.push(record);
      data = { status: "admitted", record };
      if (w.listing === "open") w.listing = null; // CHECKED_IN
    }
    if (rnd() < 0.15) throw new TypeError("the answer was lost");
    return Response.json({ ok: true, data });
  });
  server.handlers.set("/sync", (_u, init) => {
    const device = (init!.headers as Record<string, string>)["X-Scanner-Device"]!;
    for (const r of (JSON.parse(String(init!.body)) as { checkins: CheckinRecord[] }).checkins) {
      const same = w.in.findIndex((x) => x.deviceId === (r.deviceId ?? device) && (x.owner ?? "") === (r.owner ?? ""));
      if (same === -1) w.in.push(r);
      else if (r.at < w.in[same]!.at) w.in[same] = r;
    }
    if (rnd() < 0.1) throw new TypeError("the answer was lost");
    return Response.json({ ok: true, data: { checkins: counted(), conflicts: [] } });
  });
  server.handlers.set("/entries", () => Response.json({ ok: false }, { status: 503 }));

  const steps = {
    putUp() { if (!w.stopped && !w.listing && !w.move && !w.row && !isLetIn(code(w.record))) w.listing = "open"; },
    takeDown() { if (w.listing === "open") w.listing = null; },
    pay() {
      if (w.listing !== "open" || isLetIn(code(w.record))) return;
      w.listing = "matched"; w.row = true; w.soldFrom.add(code(w.record));
    },
    startMove() {
      if (!w.row || w.move || w.nextKey >= KEYS.length) return;
      if (isLetIn(code(w.record))) return steps.fallThrough();
      w.move = { to: w.nextKey++, kind: "resale", landed: false };
      w.person[w.move.to] = Math.max(...w.person) + 1;
    },
    land() { if (w.move && !w.move.landed) { w.move.landed = true; w.lag = rnd() < 0.3; if (w.lag) w.chain = w.record; } },
    deliver() {
      if (!w.move?.landed) return;
      if (w.move.kind === "resale") { w.row = false; w.listing = null; w.sales++; } else w.replaced++;
      w.record = w.move.to; w.reissued = true; w.move = null;
    },
    fallThrough() {
      if (!w.row || w.move?.landed) return;
      if (w.move) w.move = null;
      w.row = false; w.soldFrom.delete(code(w.record));
      w.listing = rnd() < 0.5 ? "open" : null;
    },
    replace() {
      if (w.listing || w.row || w.move || w.nextKey >= KEYS.length || isLetIn(code(w.record))) return;
      w.move = { to: w.nextKey++, kind: "replace", landed: false };
      w.person[w.move.to] = w.person[w.record]!;
    },
    chainCatchesUp() { w.lag = false; },
    stop() { w.stopped = true; },
  };
  return { w, steps, code };
}

const ENOUGH = 40;
for (const seed0 of [7, 1234, 31337]) {
  test(`any evening, seed ${seed0}`, async (t) => {
    let seed = seed0;
    const rnd = () => ((seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648) / 2_147_483_648);
    const seen = { runs: 0, green: 0, alone: 0, sales: 0, replaced: 0, soldThenScanned: 0, replacedOldIn: 0, replDouble: 0, buyerIn: 0 };
    // The time only bounds the evenings past the first 40: a busy machine plays fewer, never too few.
    const until = performance.now() + 15_000;
    for (let run = 0; run < 150 && (run < ENOUGH || performance.now() < until); run++) {
      resetWorld();
      const { w, steps, code } = world(rnd);
      await storeEvent(makePass(EV, "a".repeat(32)), list(code(0), { askFor: "all" }));
      const s: Scanner = await openTab(t);
      assert.equal(await s.openEvent(EV), true);
      await settle();
      const greens: Array<{ person: number; code: string; alone: boolean }> = [];
      const names = Object.keys(steps) as Array<keyof typeof steps>;
      const phone = { refresh: () => s.refreshPack(), sync: () => s.sync(), signal: () => { s.online = !s.online; } };
      const fail = (why: string) => assert.fail(`seed ${seed0} run ${run}: ${why}\n${w.log.join("\n")}`);
      const onPay = () => { if (greens.some((g) => g.person === w.person[w.record])) fail("paid for after its seller got in"); };
      const doStep = async (name: keyof typeof steps | keyof typeof phone) => {
        w.log.push(name);
        if (name === "pay") { const before = w.row; steps.pay(); if (!before && w.row) onPay(); return; }
        if (name in steps) return steps[name as keyof typeof steps]();
        await phone[name as keyof typeof phone]();
      };
      // Two in three: a sale under way or done before anybody turns up; in half of those resale has stopped and the phone may have its final list.
      if (run % 3) {
        const pre = ["putUp", "pay", "startMove", "land", "deliver", "putUp", "pay", "startMove", "land", "deliver"].slice(0, 1 + Math.floor(rnd() * 10)) as Array<keyof typeof steps>;
        const stopAt = rnd() < 0.5 ? Math.floor(rnd() * (pre.length + 1)) : -1;
        for (let i = 0; i <= pre.length; i++) {
          if (i === stopAt) { await doStep("stop"); if (rnd() < 0.6) await doStep("refresh"); }
          if (i < pre.length) await doStep(pre[i]!);
        }
        if (rnd() < 0.5) await doStep("refresh");
        if (rnd() < 0.5) await doStep("signal");
      }
      for (let i = 0; i < 40; i++) {
        if (rnd() < 0.6) {
          const sale = ["putUp", "pay", "startMove", "land", "deliver"] as const;
          const all = [...names, ...sale, ...sale, ...sale, "stop", "refresh", "sync", "signal", "signal"] as Array<keyof typeof steps | keyof typeof phone>;
          await doStep(all[Math.floor(rnd() * all.length)]!);
          continue;
        }
        const k = rnd() < 0.08 ? Math.min(w.nextKey, KEYS.length - 1) : Math.floor(rnd() * w.nextKey), byName = rnd() < 0.25, offline = !s.online;
        const during = rnd() < 0.35 ? names[Math.floor(rnd() * names.length)]! : null;
        if (during && !byName) afterVerify(async () => { afterVerify(undefined); await doStep(during); if (rnd() < 0.5) await s.refreshPack(); });
        const out = byName ? await s.manualCheckin({ ...T, owner: code(k) }) : await s.scan(KEYS[k]!.qr);
        afterVerify(undefined);
        w.log.push(`key ${k}${byName ? " by name" : ""}${offline ? " (offline)" : ""}: ${out.kind}${"message" in out ? ` - ${out.message}` : ""}   [record ${w.record} chain ${w.chain} lag ${w.lag} listing ${w.listing} row ${w.row} move ${JSON.stringify(w.move)} stopped ${w.stopped}]`);
        if (w.soldFrom.has(code(k))) seen.soldThenScanned++;
        if (out.kind !== "checked-in") continue;
        const person = w.person[k];
        if (person === undefined) fail("a code nobody was ever given got in");
        if (w.soldFrom.has(code(k))) fail("a seller got in on a ticket that is sold or being sold");
        if (greens.some((g) => g.code === code(k))) fail("one code twice");
        if (greens.some((g) => g.person === person)) { if (!w.replaced && w.move?.kind !== "replace") fail("one person twice, no replacement"); seen.replDouble++; }
        // A replaced code that still gets in with no signal is the known, older gap: counted, not failed.
        if (k !== w.record && !(w.move && k === w.move.to)) { if (!w.replaced && !(w.move?.kind === "replace")) fail("a code the ticket does not have got in"); seen.replacedOldIn++; }
        if (w.person[k]! > 0) seen.buyerIn++;
        greens.push({ person: person!, code: code(k), alone: offline });
        seen.green++;
        if (offline) seen.alone++;
      }
      seen.sales += w.sales; seen.replaced += w.replaced; seen.runs++;
      await settle(3);
      s.reprovision();
    }
    t.diagnostic(JSON.stringify(seen));
    // Enough of each happened for the evenings to mean anything.
    assert.ok(seen.runs >= ENOUGH && seen.sales >= seen.runs / 3 && seen.soldThenScanned >= seen.runs && seen.buyerIn >= seen.runs / 10 && seen.green >= seen.runs / 2, JSON.stringify(seen));
  });
}
