/** When resale of a ticket opens to new buyers (lib/resale/opening.ts): the organiser's own first. The rule, no I/O. */
import test from "node:test";
import assert from "node:assert/strict";
import type { EventFeed } from "@woco/shared";
import type { SaleSupply } from "../src/lib/chain/sale-supply.js";

process.env.EMAIL_HASH_SECRET ??= "0".repeat(64);
process.env.PAYMENT_QUOTE_SECRET ??= "5".repeat(64);
process.env.FEED_PRIVATE_KEY ??= "11".repeat(32);
const { openToNewBuyers, waitsFor } = await import("../src/lib/resale/opening.js");
type Deps = import("../src/lib/resale/opening.js").OpeningDeps;

const H = 3_600_000, NOW = Date.now(), iso = (h: number) => new Date(NOW + h * H).toISOString();
/** What the chain says of each: how many are left, or what went wrong. */
type Left = number | "unknown" | "throws" | "cancelled" | "not-found" | "never registered";
type Wave = { left: Left } & Partial<EventFeed["series"][number]>;
function world(waves: Record<string, Wave>, over: Record<string, unknown> = {}) {
  const w = { readable: true, settled: true, asked: [] as string[], ages: new Set<number>() };
  const event = {
    eventId: "ev", startDate: iso(99), endDate: iso(105), resale: { stopsMinutesAfterStart: -60 },
    series: Object.entries(waves).map(([seriesId, { left: _l, ...s }]) => ({ seriesId, name: seriesId.toUpperCase(), tierId: "t1", payment: { price: "10", stripeEnabled: true }, ...s })),
    ...over,
  } as unknown as EventFeed;
  const deps: Deps = {
    getEvent: async () => { if (!w.settled) throw new Error("not for certain"); return event; },
    recordsReadable: () => w.readable,
    sellsOn: (_e, id) => (waves[id]!.left === "never registered" ? null : { contract: { chainId: 1, address: "0x2", version: "ledger2" } as never, onChainEventId: id }),
    supply: async (_c, id, age): Promise<SaleSupply> => {
      w.asked.push(id);
      w.ages.add(age);
      const left = waves[id]!.left;
      if (left === "throws") throw new Error("rpc");
      if (left === "unknown" || left === "not-found") return { kind: left };
      return { kind: "found", totalSupply: 50, sold: 1, available: left === "cancelled" ? 5 : (left as number), cancelled: left === "cancelled", ageMs: 0 };
    },
  };
  return { w, event, waits: (id = "early") => waitsFor(event, id, undefined, deps, NOW), open: (id = "early") => openToNewBuyers("ev", id, undefined, deps) };
}

test("open once the organiser has none left to sell of that ticket, in any of its waves", async () => {
  const cases: Array<[string, Record<string, Wave>, string[] | null]> = [
    ["the last one went", { early: { left: 0 } }, []],
    ["one left", { early: { left: 1 } }, ["EARLY"]],
    ["the next wave is on sale", { early: { left: 0 }, standard: { left: 9 } }, ["STANDARD"]],
    ["the next wave has not begun", { early: { left: 0 }, standard: { left: 9, saleStart: iso(5) } }, ["STANDARD"]],
    ["its sales have closed, unsold", { early: { left: 7, saleEnd: iso(-1) } }, []],
    ["and so has the other's", { early: { left: 7, saleEnd: iso(-1) }, standard: { left: 9, saleEnd: iso(-1) } }, []],
    ["another ticket altogether", { early: { left: 0 }, vip: { left: 9, tierId: "t2" } }, []],
    ["both", { early: { left: 2 }, standard: { left: 9 } }, ["EARLY", "STANDARD"]],
    ["the other was cancelled on chain", { early: { left: 0 }, standard: { left: "cancelled" } }, []],
    ["or is not there at all", { early: { left: 0 }, standard: { left: "not-found" } }, []],
    ["not read", { early: { left: "unknown" } }, null],
    ["the read failed", { early: { left: 0 }, standard: { left: "throws" } }, null],
    ["not read, but another is known to have some", { early: { left: "unknown" }, standard: { left: 3 } }, ["STANDARD"]],
  ];
  for (const [what, waves, waits] of cases) {
    const { waits: ask, open } = world(waves);
    assert.deepEqual(await ask(), waits, what);
    assert.equal(await open(), waits && waits.length === 0, what);
  }
});

test("a wave this server can never sell is not waited for, and the chain is not asked about it", async () => {
  const never: Record<string, Wave> = {
    "never registered": { left: "never registered" },
    "no card payment": { left: 9, payment: { price: "10", stripeEnabled: false } as never },
    "no price": { left: 9, payment: undefined },
    "a price of nothing": { left: 9, payment: { price: "0", stripeEnabled: true } as never },
    "a date nobody can read": { left: 9, saleEnd: "soon" },
  };
  for (const [what, standard] of Object.entries(never)) {
    const { w, waits } = world({ early: { left: 0 }, standard });
    assert.deepEqual([await waits(), w.asked], [[], ["early"]], what);
  }
});

test("waves are one ticket only by a tier the editor gave both", async () => {
  for (const tierId of [undefined, "", "a b", "x".repeat(65), 7, null] as never[]) {
    assert.deepEqual(await world({ early: { left: 0, tierId }, standard: { left: 9, tierId } }).waits(), [], String(tierId));
  }
});

test("the organiser chose to start before: nothing is waited for, and nothing read", async () => {
  const { w, waits, open } = world({ early: { left: 9 } }, { resale: { stopsMinutesAfterStart: -60, beforeSoldOut: true } });
  assert.deepEqual([await waits(), await open(), w.asked], [[], true, []]);
  for (const beforeSoldOut of ["true", 1, {}]) assert.deepEqual(await world({ early: { left: 9 } }, { resale: { stopsMinutesAfterStart: -60, beforeSoldOut } }).waits(), ["EARLY"]);
});

test("anything not certain is not open", async () => {
  const a = world({ early: { left: 0 } });
  a.w.settled = false;
  const warn = console.warn;
  console.warn = () => {};
  try { assert.equal(await a.open(), null, "the event was not read for certain"); } finally { console.warn = warn; }
  const b = world({ early: { left: 0 } });
  b.w.readable = false;
  assert.deepEqual([await b.waits(), await b.open(), b.w.asked], [null, null, []], "a record of what is on sale cannot be read: none is not known to be none");
  assert.equal(await world({ early: { left: 0 } }).open("gone"), null);
  const none: Deps = { getEvent: async () => null, recordsReadable: () => true, sellsOn: () => null, supply: async () => ({ kind: "unknown" }) };
  assert.equal(await openToNewBuyers("ev", "early", undefined, none), null);
});

test("more waves than anybody sells: shut, without a chain read for each, and never \"ask again\"", async () => {
  const many = (n: number) => world(Object.fromEntries(Array.from({ length: n }, (_, i) => [`w${i}`, { left: 0 }])));
  const c = many(21), d = many(20);
  assert.deepEqual([(await c.waits("w0"))!.length, await c.open("w0"), c.w.asked], [21, false, []]);
  assert.deepEqual([await d.waits("w0"), await d.open("w0")], [[], true]);
});

test("switched off is a no, whatever is left and whether or not that can be read", async () => {
  for (const left of [0, 9, "unknown"] as const) for (const resale of [undefined, {}, { beforeSoldOut: true }]) {
    const { w, open } = world({ early: { left } }, { resale });
    assert.deepEqual([await open(), w.asked], [false, []], `${left} ${JSON.stringify(resale)}`);
  }
});

test("a count no older than a hold goes by, unless it is only shown", async () => {
  const { STALE_LIMIT_MS } = await import("../src/lib/chain/sale-supply.js");
  const { w, waits } = world({ early: { left: 0 } });
  await waits();
  assert.deepEqual([...w.ages], [STALE_LIMIT_MS]);
});
