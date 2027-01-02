/** What a checkout may count on from tickets put up for resale (lib/resale/checkout.ts): the rules, no I/O. */
import test from "node:test";
import assert from "node:assert/strict";
import { planCheckout, type CheckoutAsk, type CheckoutDeps } from "../src/lib/resale/checkout.js";
import type { Wanted } from "../src/lib/resale/fits.js";
import type { ResaleListing } from "../src/lib/resale/store.js";

const wanted = { eventId: "e", seriesId: "s", onChainEventId: "0x1", contract: { chainId: 1, address: "0x2", version: "ledger2" }, account: "acct_1", unitPriceMinor: 1000, currency: "gbp", newBuyers: true } as Wanted & { newBuyers: boolean };
const listing = (slot: number) => ({ id: `l${slot}`, slot, owner: `0xA${slot}`, createdAt: slot === 9 ? new Date().toISOString() : "2026-01-01T00:00:00Z" }) as unknown as ResaleListing;
type Sort = "good" | "over" | "refused" | "busy" | "end-unknown" | "moved" | "owner-unread" | "throws" | "hangs";

function world(sorts: Sort[]) {
  const down: string[] = [];
  let looked = 0;
  const deps: CheckoutDeps = {
    openToNewBuyers: async () => { throw new Error("never asked for a buyer who has a hold, or once resale is over"); },
    returnsFor: () => sorts.map((_, i) => listing(i)),
    sellable: async (l) => {
      looked++;
      const s = sorts[l.slot]!;
      if (s === "throws") throw new Error("x");
      if (s === "hangs") return new Promise(() => {});
      if (s === "over") return { ok: false, status: 409, code: "RESALE_CLOSED", error: "" };
      if (s === "refused") return { ok: false, status: 409, code: "CHECKED_IN", error: "" };
      if (s === "busy") return { ok: false, status: 503, code: "TRY_AGAIN", error: "" };
      return { ok: true, endKnown: s !== "end-unknown" } as never;
    },
    slotOwner: async (_c, _e, slot) => {
      if (sorts[slot] === "owner-unread") throw new Error("rpc");
      return sorts[slot] === "moved" ? "0xother" : `0xa${slot}`;
    },
    takeDown: (l, code) => void down.push(`${l.id}:${code}`),
    checkMs: 40,
  };
  return { deps, down, looked: () => looked };
}
const ask = (over: Partial<CheckoutAsk> = {}): CheckoutAsk => ({ wanted, quantity: 1, heldBefore: 0, heldBy: () => 0, heldAt: 0, ...over });
const plan = (a: Partial<CheckoutAsk>, sorts: Sort[]) => planCheckout(ask(a), world(sorts).deps);

test("one is listed and it is its seller's to sell: ok; none, or resale not on for it: sold out", async () => {
  assert.deepEqual(await plan({}, ["good"]), { kind: "ok" });
  assert.deepEqual(await plan({}, []), { kind: "sold-out" });
  assert.deepEqual(await plan({ quantity: 2 }, ["good"]), { kind: "sold-out" }, "never part of an order");
  assert.deepEqual(await plan({ wanted: null }, ["good"]), { kind: "sold-out" }, "switched off meanwhile");
});

test("those who came first keep what is left", async () => {
  assert.deepEqual(await plan({ heldBefore: 1 }, ["good"]), { kind: "sold-out" });
  assert.deepEqual(await plan({ heldBefore: 1 }, ["good", "good"]), { kind: "ok" });
});

test("coming down, or resale stopped: a hold given in time may pay, one too old for another page is told resale has closed", async () => {
  const at = Date.parse("2026-02-01T00:00:00Z"), w = world(["good"]);
  const winding = { ...w.deps, openToNewBuyers: async () => true, returnsFor: () => [{ ...listing(0), winding: { why: "WITHDRAWN", at: new Date(at).toISOString() } } as ResaleListing] };
  const ends = (heldAt: number | null, deps: CheckoutDeps, newBuyers = true) => planCheckout(ask({ heldAt, wanted: { ...wanted, newBuyers } }), deps);
  assert.deepEqual(await ends(at - 1, winding), { kind: "ok" });
  assert.deepEqual(await ends(at + 1, winding), { kind: "sold-out" }, "came after it began to come down");
  assert.deepEqual(await ends(null, winding), { kind: "sold-out", over: true });
  assert.deepEqual(await ends(at, w.deps, false), { kind: "ok" });
  assert.deepEqual(await ends(null, w.deps, false), { kind: "sold-out", over: true });
  const open = (answer: boolean | null): CheckoutDeps => ({ ...w.deps, openToNewBuyers: async (e, s) => { assert.deepEqual([e, s], ["e", "s"]); return answer; } });
  assert.deepEqual(await ends(null, open(true)), { kind: "ok" }, "still on sale to anybody");
  assert.deepEqual(await ends(null, open(false)), { kind: "sold-out", over: true }, "the organiser has tickets of their own again");
  assert.deepEqual(await ends(null, open(null)), { kind: "unknown" }, "not known is not sold out");
});

test("a definite no comes off sale there and then; what was not read says nothing about the ticket", async () => {
  const w = world(["refused"]);
  assert.deepEqual(await planCheckout(ask(), w.deps), { kind: "sold-out" });
  assert.deepEqual(w.down, ["l0:CHECKED_IN"]);
  for (const s of ["busy", "end-unknown", "owner-unread", "throws", "hangs"] as Sort[]) {
    const v = world([s]);
    assert.deepEqual(await planCheckout(ask(), v.deps), { kind: "unknown" }, s);
    assert.deepEqual(v.down, [], s);
  }
  const m = world(["moved"]);
  assert.deepEqual([await planCheckout(ask(), m.deps), m.down], [{ kind: "sold-out" }, ["l0:TICKET_CHANGED"]], "another holder on chain");
});

test("resale is over: not sold here, and left up for those who held one in time", async () => {
  const w = world(["over"]);
  assert.deepEqual([await planCheckout(ask(), w.deps), w.down], [{ kind: "sold-out" }, []]);
});

test("one that hangs costs the others nothing", async () => {
  assert.deepEqual(await plan({}, ["hangs", "good"]), { kind: "ok" });
});

test("it looks at a few more than it needs, and never says sold out with some unlooked at", async () => {
  const w = world(Array(9).fill("refused"));
  assert.deepEqual(await planCheckout(ask({ quantity: 2 }), w.deps), { kind: "unknown" });
  assert.equal(w.looked(), 5);
});

test("those who came first need listed tickets too: enough are looked at for them and for this order", async () => {
  const w = world(Array(6).fill("good"));
  assert.deepEqual(await planCheckout(ask({ heldBefore: 4 }), w.deps), { kind: "ok" });
  assert.deepEqual(await plan({ heldBefore: 6 }, Array(6).fill("good")), { kind: "sold-out" });
});

test("a listing just made may be ahead of the node asked: not sold, and not taken down", async () => {
  const w = world(Array(10).fill("moved"));
  await planCheckout(ask({ quantity: 10 }), w.deps);
  assert.equal(w.down.length, 9);
  assert.equal(w.down.some((d) => d.startsWith("l9:")), false);
});

test("records that cannot be read: try again, never sold out", async () => {
  assert.deepEqual(await planCheckout(ask(), { ...world([]).deps, returnsFor: () => null }), { kind: "unknown" });
});

test("what only those who came first may have serves them first, if it is still its seller's to sell", async () => {
  const T = Date.parse("2026-02-01T00:00:00Z");
  /** Slots 0.. are coming down, each from its own time; the rest are for anybody. `holds`: when each earlier seat was held. */
  const plan = (down: number[], sorts: Sort[], holds: number[], over: Partial<CheckoutAsk> = {}) => {
    const w = world(sorts);
    const all = sorts.map((_, i) => ({ ...listing(i), ...(i < down.length ? { winding: { why: "WITHDRAWN", at: new Date(T + down[i]!).toISOString() } } : {}) }) as ResaleListing);
    return planCheckout(ask({ heldAt: T + 100, heldBefore: holds.length, heldBy: (at) => holds.filter((h) => T + h <= at).length, ...over }), { ...w.deps, returnsFor: () => all, openToNewBuyers: async () => true });
  };
  assert.deepEqual(await plan([10], ["good", "good"], [0]), { kind: "ok" }, "the earlier buyer has theirs");
  assert.deepEqual(await plan([10], ["good", "good"], [20]), { kind: "sold-out" }, "they came too late for it as well");
  assert.deepEqual(await plan([10, 11], ["good", "good", "good"], [0, 20]), { kind: "sold-out" }, "two only the first may have serve one");
  assert.deepEqual(await plan([30, 10], ["good", "good", "good"], [0, 20]), { kind: "ok" }, "each to one who may have it");
  assert.deepEqual(await plan([200, 201], ["good", "good", "good"], [0], { heldAt: null, heldBy: () => 2 }), { kind: "ok" });
  assert.deepEqual(await plan([200, 201], ["good", "good", "good"], [0], { heldAt: null, heldBy: () => 2, quantity: 2 }), { kind: "sold-out", over: true }, "this buyer's own hold is served by none of them");
  assert.deepEqual(await plan([10], ["refused", "good"], [0]), { kind: "sold-out" }, "gone: they need the other");
  assert.deepEqual(await plan([10], ["busy", "good"], [0]), { kind: "unknown" });
  assert.deepEqual(await plan([200], ["good", "good"], [0], { heldAt: null }), { kind: "ok" }, "a hold too old to count on it");
  assert.deepEqual(await plan([10], ["good"], []), { kind: "sold-out" }, "nobody came first: it serves nobody");
});
