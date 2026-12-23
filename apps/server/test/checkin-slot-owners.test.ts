/**
 * The door scanner's pack reads slot owners from chain. Scanners refresh it about
 * once a minute and again on any ticket they do not know, so every pack reading
 * every owner would be one RPC call per ticket sold, per phone, per refresh.
 *
 * Owners can move (the ledger's transferSlot), so they are remembered only for
 * OWNER_CACHE_MS after a full read. A slot the cache has not seen - a ticket sold
 * since - is always read now: that is what lets a late buyer in at the door.
 */
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { cachedSlots, clearSlotOwnerCache, forgetMovedSlot, OWNER_CACHE_MS, slotOwners, STALE_MAX_MS } from "../src/lib/checkin/slot-owners.js";

beforeEach(() => clearSlotOwnerCache());

function chain(owners: Record<number, string | null>) {
  const reads: number[] = [];
  return {
    reads,
    readSlot: async (slot: number) => {
      reads.push(slot);
      const owner = owners[slot];
      if (owner === undefined) throw new Error(`no slot ${slot}`);
      return owner;
    },
  };
}

const A = "0x" + "aa".repeat(20);
const B = "0x" + "bb".repeat(20);
const C = "0x" + "cc".repeat(20);
const D = "0x" + "dd".repeat(20);

test("a second pack inside the window reads no owner it already has", async () => {
  let t = 1_000_000;
  const c = chain({ 0: A, 1: B });
  assert.deepEqual(await slotOwners("evt", 2, c.readSlot, () => t), [A, B]);
  t += 5_000;
  assert.deepEqual(await slotOwners("evt", 2, c.readSlot, () => t), [A, B]);
  assert.deepEqual(c.reads, [0, 1]);
});

test("a ticket sold since the last pack is read at once, never hidden by the cache", async () => {
  let t = 1_000_000;
  const owners: Record<number, string | null> = { 0: A, 1: B };
  const c = chain(owners);
  await slotOwners("evt", 2, c.readSlot, () => t);
  owners[2] = C;
  owners[3] = D;
  t += 1_000;
  assert.deepEqual(await slotOwners("evt", 4, c.readSlot, () => t), [A, B, C, D]);
  assert.deepEqual(c.reads, [0, 1, 2, 3], "only the two new slots are read");
});

test("a transferred slot shows its new owner once the window has passed", async () => {
  let t = 1_000_000;
  const owners: Record<number, string | null> = { 0: A, 1: B };
  const c = chain(owners);
  await slotOwners("evt", 2, c.readSlot, () => t);
  owners[1] = D; // transferSlot
  t += OWNER_CACHE_MS - 1;
  assert.equal((await slotOwners("evt", 2, c.readSlot, () => t))[1], B, "still inside the window");
  t += 1;
  assert.equal((await slotOwners("evt", 2, c.readSlot, () => t))[1], D);
});

test("reading only new slots does not extend the window for the old ones", async () => {
  let t = 1_000_000;
  const owners: Record<number, string | null> = { 0: A };
  const c = chain(owners);
  await slotOwners("evt", 1, c.readSlot, () => t);
  for (let slot = 1; slot <= 3; slot++) {
    owners[slot] = C;
    t += 9_000;
    await slotOwners("evt", slot + 1, c.readSlot, () => t);
  }
  owners[0] = D; // transferred while new sales kept the pack busy
  t += OWNER_CACHE_MS - 27_000;
  assert.equal((await slotOwners("evt", 4, c.readSlot, () => t))[0], D,
    "30 s after the FULL read every slot is read again, however often new slots arrived");
});

test("a read that failed is read again next time, and reads as unread (null), never as no ticket", async () => {
  let t = 1_000_000;
  const owners: Record<number, string | null> = { 0: A };
  const c = chain(owners);
  assert.deepEqual(await slotOwners("evt", 3, c.readSlot, () => t), [A, null, null]);
  owners[1] = B;
  owners[2] = C;
  t += 1_000;
  assert.deepEqual(await slotOwners("evt", 3, c.readSlot, () => t), [A, B, C]);
  assert.deepEqual(c.reads, [0, 1, 2, 1, 2]);
});

test("a full re-read that fails keeps each slot's last owner, and tries every slot again next pack", async () => {
  let t = 1_000_000;
  const owners: Record<number, string | null> = { 0: A, 1: B };
  const c = chain(owners);
  await slotOwners("evt", 2, c.readSlot, () => t);
  delete owners[0];
  delete owners[1]; // the RPC is down
  t += OWNER_CACHE_MS;
  assert.deepEqual(await slotOwners("evt", 2, c.readSlot, () => t), [A, B], "the door keeps working on what it last knew");
  owners[1] = D;
  owners[0] = A;
  t += 1_000;
  assert.deepEqual(await slotOwners("evt", 2, c.readSlot, () => t), [A, D], "a failed slot is read again inside the window");
});

test("an event that could not be read answers from the cache, unread up to its supply", async () => {
  const t = 1_000_000;
  const c = chain({ 0: A, 1: B });
  await slotOwners("evt", 2, c.readSlot, () => t);
  assert.deepEqual(await slotOwners("evt", null, c.readSlot, () => t + OWNER_CACHE_MS * 3, 4), [A, B, null, null]);
  assert.deepEqual(c.reads, [0, 1], "nothing is read without a slot count");
  assert.deepEqual(await slotOwners("other", null, c.readSlot, () => t, 2), [null, null]);
});

test("a slot count read from a lagging replica never drops a ticket already read", async () => {
  const t = 1_000_000;
  const c = chain({ 0: A, 1: B, 2: C });
  assert.deepEqual(await slotOwners("evt", 3, c.readSlot, () => t), [A, B, C]);
  assert.deepEqual(await slotOwners("evt", 2, c.readSlot, () => t + 1_000), [A, B, C], "nextSlot never goes down on chain");
});

test("a last good read stands in for failures for STALE_MAX_MS only, then reads unread", async () => {
  let t = 1_000_000;
  const owners: Record<number, string | null> = { 0: A };
  const c = chain(owners);
  await slotOwners("evt", 1, c.readSlot, () => t);
  delete owners[0]; // a long outage
  t += STALE_MAX_MS;
  assert.deepEqual(await slotOwners("evt", 1, c.readSlot, () => t), [A], "at the bound: still the last owner");
  t += 1;
  assert.deepEqual(await slotOwners("evt", 1, c.readSlot, () => t), [null], "past it: couldn't confirm, never an old owner");
  assert.deepEqual(await slotOwners("evt", null, c.readSlot, () => t, 1), [null], "the same with no slot count");
  owners[0] = B;
  assert.deepEqual(await slotOwners("evt", 1, c.readSlot, () => t + 1), [B], "a good read restores it");
});

test("series and contracts are kept apart", async () => {
  const t = 1_000_000;
  const one = chain({ 0: A });
  const two = chain({ 0: B });
  assert.deepEqual(await slotOwners("contract-1|evt", 1, one.readSlot, () => t), [A]);
  assert.deepEqual(await slotOwners("contract-2|evt", 1, two.readSlot, () => t), [B]);
});

test("two packs at once share one read", async () => {
  const t = 1_000_000;
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const reads: number[] = [];
  const readSlot = async (slot: number) => {
    reads.push(slot);
    await gate;
    return A;
  };
  const first = slotOwners("evt", 3, readSlot, () => t);
  const second = slotOwners("evt", 3, readSlot, () => t);
  release();
  assert.deepEqual(await first, [A, A, A]);
  assert.deepEqual(await second, [A, A, A]);
  assert.deepEqual(reads, [0, 1, 2]);
});

test("a moved ticket: the old holder is forgotten at once, and a node still behind cannot bring them back", async () => {
  let block = 100n;
  let owner = A;
  let fail = false;
  const read = async (slots: readonly number[]) => {
    if (fail) throw new Error("rpc down");
    return new Map(slots.map((s) => [s, { value: s === 0 ? owner : B, block }]));
  };
  const pack = () => cachedSlots("42161:0xl|0xe|owners", 2, 2, read, () => 1_000_000);
  assert.deepEqual(await pack(), [A, B]);
  forgetMovedSlot("42161:0xl|0xe", 0, 120n);
  fail = true;
  assert.deepEqual(await pack(), [null, B], "unread, never the old holder");
  fail = false;
  block = 119n;
  assert.deepEqual(await pack(), [null, B], "a node from before the move");
  block = 120n;
  owner = C;
  assert.deepEqual(await pack(), [C, B]);
});

test("a move on one event leaves another event's cache alone", async () => {
  let reads = 0;
  const pack = () => cachedSlots("42161:0xl|0xee|owners", 1, 1, async () => { reads++; return new Map([[0, { value: A, block: 5n }]]); }, () => 1_000_000);
  await pack();
  forgetMovedSlot("42161:0xl|0xe", 0, 120n);
  assert.deepEqual(await pack(), [A]);
  assert.equal(reads, 1);
});

test("a read already on its way when the ticket moves does not restore the old holder", async () => {
  let answer: () => void = () => {};
  const wait = new Promise<void>((r) => { answer = r; });
  const slow = cachedSlots("42161:0xl|0xf|owners", 1, 1, async () => { await wait; return new Map([[0, { value: A, block: 100n }]]); }, () => 1_000_000);
  forgetMovedSlot("42161:0xl|0xf", 0, 120n);
  answer();
  assert.deepEqual(await slow, [null]);
});
