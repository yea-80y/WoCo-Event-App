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
const ask = (over: Partial<CheckoutAsk> = {}): CheckoutAsk => ({ wanted, quantity: 1, unsold: 0, heldBefore: 0, hasHold: true, hold: { at: 0, onReturns: true }, holdCountedReturns: true, ...over });
const plan = (a: Partial<CheckoutAsk>, sorts: Sort[]) => planCheckout(ask(a), world(sorts).deps);

test("nothing listed and the hold counted none: the checkout there always was, whatever the stock", async () => {
  for (const unsold of [null, 0, 5]) assert.deepEqual(await plan({ unsold, holdCountedReturns: false }, []), { kind: "ordinary" });
  assert.deepEqual(await plan({ wanted: null, holdCountedReturns: false }, ["good"]), { kind: "ordinary" });
});

test("the only return went away after the hold: sold out before a card is charged", async () => {
  assert.deepEqual(await plan({}, []), { kind: "sold-out" });
  assert.deepEqual(await plan({ wanted: null }, []), { kind: "sold-out" }, "switched off meanwhile");
  assert.deepEqual(await plan({ unsold: 1 }, []), { kind: "checked", resale: false, short: false }, "the organiser's own ticket covers it");
});

test("a return covers what the organiser's own tickets do not", async () => {
  assert.deepEqual(await plan({}, ["good"]), { kind: "checked", resale: true, short: true });
  assert.deepEqual(await plan({ unsold: 1, quantity: 2 }, ["good"]), { kind: "checked", resale: true, short: true });
  assert.deepEqual(await plan({ unsold: 5 }, ["good"]), { kind: "checked", resale: true, short: false });
});

test("those who came first keep what is left", async () => {
  assert.deepEqual(await plan({ heldBefore: 1 }, ["good"]), { kind: "sold-out" });
  assert.deepEqual(await plan({ heldBefore: 1 }, ["good", "good"]), { kind: "checked", resale: true, short: true });
  assert.deepEqual(await plan({ unsold: 1, heldBefore: 1 }, ["good"]), { kind: "checked", resale: true, short: true });
});

test("without a hold only the organiser's own tickets can be bought", async () => {
  assert.deepEqual(await plan({ hasHold: false, holdCountedReturns: false }, ["good"]), { kind: "needs-hold" });
  assert.deepEqual(await plan({ hasHold: false, holdCountedReturns: false, unsold: 1 }, ["good"]), { kind: "checked", resale: true, short: false });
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
  assert.deepEqual(await plan({}, ["hangs", "good"]), { kind: "checked", resale: true, short: true });
});

test("it looks at a few more than it needs, and never says sold out with some unlooked at", async () => {
  const w = world(Array(9).fill("refused"));
  assert.deepEqual(await planCheckout(ask({ quantity: 2 }), w.deps), { kind: "unknown" });
  assert.equal(w.looked(), 5);
});

test("unreadable stock stops no sale", async () => {
  assert.deepEqual(await plan({ unsold: null }, ["good"]), { kind: "checked", resale: true, short: true });
  assert.deepEqual(await plan({ unsold: null }, ["busy"]), { kind: "checked", resale: false, short: true });
});

test("those who came first need listed tickets too: enough are looked at for them and for this order", async () => {
  const w = world(Array(6).fill("good"));
  assert.deepEqual(await planCheckout(ask({ heldBefore: 4 }), w.deps), { kind: "checked", resale: true, short: true });
  assert.deepEqual(await plan({ heldBefore: 6 }, Array(6).fill("good")), { kind: "sold-out" });
  const many = world(Array(20).fill("good"));
  await planCheckout(ask({ unsold: 10, heldBefore: 12, quantity: 2 }), many.deps);
  assert.equal(many.looked(), 7, "own tickets go to them first");
});

test("a listing just made may be ahead of the node asked: not sold, and not taken down", async () => {
  const w = world(Array(10).fill("moved"));
  await planCheckout(ask({ quantity: 10 }), w.deps);
  assert.equal(w.down.length, 9);
  assert.equal(w.down.some((d) => d.startsWith("l9:")), false);
});

test("records that cannot be read: try again, never sold out, and no effect where the organiser's own cover it", async () => {
  const broken = { ...world([]).deps, returnsFor: () => null };
  const plan = (o: Partial<CheckoutAsk>) => planCheckout(ask(o), broken).then((p) => p.kind);
  assert.equal(await plan({ unsold: 0, hasHold: true, holdCountedReturns: true }), "unknown");
  assert.equal(await plan({ unsold: 5, hasHold: true, holdCountedReturns: true }), "checked");
  assert.equal(await plan({ unsold: 0, holdCountedReturns: false }), "ordinary");
});
