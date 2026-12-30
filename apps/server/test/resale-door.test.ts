/**
 * What the door does while it waits or cannot find out (lib/resale/door.ts). The decision itself, over the
 * real holds, listings and orders: resale-winding.test.ts.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { letInAtDoor, type DoorDeps } from "../src/lib/resale/door.js";
import type { ResaleListing } from "../src/lib/resale/store.js";

let n = 0;
function world(over: Partial<DoorDeps> = {}) {
  const id = `l${++n}`, w = { log: [] as string[], held: 1, left: 0 as number | null, freed: 0 };
  const listing = { id, eventId: "e", seriesId: "s", slot: 1, owner: "0xaa", state: "open" } as ResaleListing;
  const deps: DoorDeps = {
    on: () => true, listingFor: () => listing, isBeingBought: () => false, codeNow: () => undefined, held: () => w.held, readable: () => true,
    readSale: async () => ({}) as never, stockWithout: () => w.left, noteAtDoor: () => void w.log.push("off for new buyers"),
    free: async () => { w.freed++; w.held = 0; return "fits"; },
    closeListing: (_id, why) => { w.log.push(`closed ${why}`); return true; }, waitMs: 40, ...over,
  };
  const scan = (refused: () => string | null = () => null) =>
    letInAtDoor<string>({ eventId: "e", seriesId: "s", slot: 1 }, refused, () => { w.log.push("in"); return "in"; }, deps);
  return { w, listing, deps, scan };
}
const never = () => new Promise<never>(() => {});
const quiet = (t: { after(f: () => void): void }) => { const was = console.error; console.error = () => {}; t.after(() => { console.error = was; }); };

test("needed, freed, in: new buyers are stopped first, and it comes off sale after the check-in", async () => {
  const { w, scan } = world();
  assert.deepEqual(await scan(), { kind: "done", value: "in" });
  assert.deepEqual(w.log, ["off for new buyers", "in", "closed CHECKED_IN"]);
});

test("no answer in time, or none to be had: nobody is let in and nothing comes off sale", async (t) => {
  quiet(t);
  const cases: Array<[string, Partial<DoorDeps>, string]> = [
    ["the event is not read in time", { readSale: never }, "unsure"],
    ["the event cannot be read", { readSale: async () => null }, "unsure"],
    ["reading it throws", { readSale: async () => { throw new Error("x"); } }, "unsure"],
    ["the stock is not known", { stockWithout: () => null }, "unsure"],
    ["the records cannot be read", { readable: () => false }, "unsure"],
    ["Stripe hangs", { free: never }, "unsure"],
    ["Stripe is silent", { free: async () => "silent" }, "unsure"],
    ["ending the holds throws", { free: async () => { throw new Error("x"); } }, "unsure"],
    ["they have paid", { free: async () => "paid" }, "selling"],
    ["an order has it", { isBeingBought: () => true }, "selling"],
    ["new holds keep coming", { free: async () => { await new Promise((r) => setTimeout(r, 5)); return "fits"; } }, "unsure"],
  ];
  for (const [name, over, kind] of cases) {
    const { w, scan } = world(over);
    assert.deepEqual(await scan(), { kind }, name);
    assert.ok(!w.log.some((x) => x === "in" || x.startsWith("closed")), name);
  }
});

test("two phones, and one scanning again while Stripe is slow: the holds are ended once", async () => {
  let done = () => {};
  const { w, scan } = world({ free: () => new Promise((r) => { w.freed++; done = () => { w.held = 0; r("fits"); }; }) });
  assert.deepEqual((await Promise.all([scan(), scan()])).map((a) => a.kind), ["unsure", "unsure"]);
  const third = scan();
  await new Promise((r) => setTimeout(r, 5));
  done();
  assert.deepEqual([(await third).kind, w.freed], ["done", 1]);
});

test("the ticket changed hands while the door waited: refused, not recorded", async () => {
  let moved = false;
  const { w, scan } = world({ free: async () => { moved = true; w.held = 0; return "fits"; } });
  assert.deepEqual(await scan(() => (moved ? "new code" : null)), { kind: "done", value: "new code" });
  assert.deepEqual(w.log, ["off for new buyers"]);
});

test("bought while the door waited: the buyer's", async () => {
  let bought = false;
  const { w, scan } = world({ isBeingBought: () => bought, free: async () => { bought = true; w.held = 0; return "fits"; } });
  assert.deepEqual([(await scan()).kind, w.log.includes("in")], ["selling", false]);
});

test("nothing to decide: in at once, with no read and no hold ended", async () => {
  const no = { readSale: () => assert.fail("read"), free: () => assert.fail("freed") } as unknown as Partial<DoorDeps>;
  for (const [name, over, closed] of [
    ["resale is off", { on: () => false }, false],
    ["not up for sale", { listingFor: () => null }, false],
    ["not up for sale, records unreadable", { listingFor: () => null, readable: () => false }, false],
    ["its code has changed since it was put up", { codeNow: () => "0xbb" }, false],
    ["no holds", { held: () => 0 }, true],
    ["no holds, put up under the code it has now", { held: () => 0, codeNow: () => "0xaa" }, true],
  ] as Array<[string, Partial<DoorDeps>, boolean]>) {
    const { w, deps } = world({ ...no, ...over });
    const a = await letInAtDoor({ eventId: "e", seriesId: "s", slot: 1 }, () => null, () => "in", deps);
    assert.deepEqual([a, w.log], [{ kind: "done", value: "in" }, closed ? ["closed CHECKED_IN"] : []], name);
  }
  const { w, listing, scan } = world(no);
  listing.state = "matched";
  assert.deepEqual([(await scan()).kind, w.log], ["done", ["in"]], "an order gave it up: theirs, and not ours to close");
});

test("the check-in could not be written: the listing stays up", async () => {
  const { w, deps } = world({ held: () => 0 });
  await assert.rejects(letInAtDoor({ eventId: "e", seriesId: "s", slot: 1 }, () => null, () => { throw new Error("disk"); }, deps));
  assert.deepEqual(w.log, []);
});

test("the holds are gone, says one count, and not the other: an answer at once, and the server is not held up", async () => {
  const { w, scan } = world({ waitMs: 3_000, free: async () => { w.freed++; return "fits"; } });
  const began = performance.now();
  assert.deepEqual(await scan(), { kind: "unsure" });
  assert.ok(performance.now() - began < 1_000 && w.freed <= 5, `${w.freed} rounds`);
});

test("somebody held it again while the holds were being ended: ended again, then in", async () => {
  const { w, scan } = world({ free: async () => { if (++w.freed === 2) w.held = 0; return "fits"; } });
  assert.deepEqual([(await scan()).kind, w.freed], ["done", 2]);
});
