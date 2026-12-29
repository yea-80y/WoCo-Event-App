/**
 * Ledger2 slots for the door scanner's pack (docs/SEATING.md "Door + tickets"): one
 * Multicall3 batch reads a run of slots - `slotOwner` and, for a seated series,
 * `seatOf` - plus the L2 block, by the call the ledger's chain answers it with
 * (`blockNumberCall`), so a slot's owner and seat come from one block and the cache
 * (`slot-owners.ts`) can keep the highest. A batch with no block is dropped whole. The
 * batch also reads the event's `nextSlot` at that block; a slot at or past it is left
 * unread, so a replica behind a fresh mint cannot cache "no ticket".
 *
 * `isSeated` is fixed at registration, so it is read until one read succeeds and then
 * remembered; a lagging replica that does not know the event yet fails the call
 * (EventNotFound), which reads as unknown, never as "not seated".
 */

import {
  blockNumberCall, boolAt, multicall, staticCall, uintAt, type CallResult, type ViewCall,
} from "@woco/shared/chain/multicall";
import { NO_SEAT_INDEX } from "@woco/shared";
import { LEDGER2_NO_SEAT } from "@woco/shared/ticket/ledger2-terms";
import { getChainRpcUrl, type EventContractTarget } from "../chain/event-contract.js";
import { mapWithConcurrency } from "../util/concurrency.js";
import { cachedSlots, type SlotRead } from "./slot-owners.js";

const SEL = { slotOwner: "17e7f2ff", seatOf: "4eb29918", isSeated: "b2db691d", getEvent: "8c172fa2" } as const;
/** `getEvent` answers four words; `nextSlot` is the second. */
const GET_EVENT_BYTES = 128;

/** Slots per batch: 1,024 calls for a seated series, ~96 KB of answer. */
export const SLOTS_PER_BATCH = 512;
const BATCH_CONCURRENCY = 4;

export interface SlotStates {
  /** Per slot: lowercase owner, "" for none, null when never read. */
  owners: (string | null)[];
  /** Per slot (when seats were asked for): seat index, NO_SEAT_INDEX, or null when never read. */
  seats: (number | null)[];
  /** The ledger's `isSeated`; null when it could not be read. */
  seated: boolean | null;
}

export type MulticallFn = (chainId: number, calls: readonly ViewCall[], expect: readonly number[]) => Promise<CallResult[]>;

const liveCall: MulticallFn = (chainId, calls, expect) => multicall(getChainRpcUrl(chainId), calls, expect);

interface SlotValue {
  owner: string;
  seat: number | null;
}

/** `isSeated` by contract + event, once read. */
const seatedKnown = new Map<string, boolean>();

/** What every cache entry of one event starts with (`forgetMovedSlot`). */
export const slotCacheKey = (contract: Pick<EventContractTarget, "chainId" | "address">, onChainEventId: string) =>
  `${contract.chainId}:${contract.address.toLowerCase()}|${onChainEventId.toLowerCase()}`;

/**
 * `nextSlot` null: the event could not be read - the cache answers, null up to `supply`.
 * Throws, before any read, for a chain with no block source.
 */
export async function readSlotStates(
  contract: Pick<EventContractTarget, "chainId" | "address">,
  onChainEventId: string,
  nextSlot: number | null,
  opts: { seats: boolean; supply: number },
  call: MulticallFn = liveCall,
  now: () => number = Date.now,
): Promise<SlotStates> {
  const blockCall = blockNumberCall(contract.chainId);
  const ledger = contract.address.toLowerCase();
  const eventKey = slotCacheKey(contract, onChainEventId);
  const slots = await cachedSlots<SlotValue>(`${eventKey}|${opts.seats ? "seats" : "owners"}`, nextSlot, opts.supply, async (toRead) => {
    const chunks: number[][] = [];
    for (let i = 0; i < toRead.length; i += SLOTS_PER_BATCH) chunks.push(toRead.slice(i, i + SLOTS_PER_BATCH));
    const out = new Map<number, SlotRead<SlotValue>>();
    let next = 0;
    const worker = async () => {
      while (next < chunks.length) {
        const i = next++;
        await readBatch(call, contract.chainId, blockCall, ledger, onChainEventId, chunks[i], opts.seats, i === 0 ? eventKey : null, out);
      }
    };
    await Promise.all(Array.from({ length: Math.min(BATCH_CONCURRENCY, chunks.length) }, worker));
    return out;
  }, now);
  // Nothing to read this time and `isSeated` still unknown: ask for it alone.
  if (!seatedKnown.has(eventKey)) await readBatch(call, contract.chainId, blockCall, ledger, onChainEventId, [], false, eventKey, new Map());
  return {
    owners: slots.map((s) => (s ? s.owner : null)),
    seats: opts.seats ? slots.map((s) => (s ? s.seat : null)) : [],
    seated: seatedKnown.get(eventKey) ?? null,
  };
}

/** One batch into `out`; `seatedFor` set = also ask `isSeated` while it is unknown. `blockCall`: the chain's block call. */
async function readBatch(
  call: MulticallFn,
  chainId: number,
  blockCall: ViewCall,
  ledger: string,
  eventId: string,
  slots: readonly number[],
  seats: boolean,
  seatedFor: string | null,
  out: Map<number, SlotRead<SlotValue>>,
): Promise<void> {
  const askSeated = seatedFor !== null && !seatedKnown.has(seatedFor);
  const calls: ViewCall[] = [blockCall];
  const expect: number[] = [32];
  const ask = (data: string, len = 32) => {
    calls.push({ target: ledger, data });
    expect.push(len);
  };
  if (askSeated) ask(staticCall(SEL.isSeated, eventId));
  // The event's own count at THIS block (S5 sign-off F3): the caller's `nextSlot` came
  // from another read, maybe a replica ahead of this one, where a ticket bought a second
  // ago reads "nobody" - which the cache would keep for its whole window.
  if (slots.length > 0) ask(staticCall(SEL.getEvent, eventId), GET_EVENT_BYTES);
  for (const slot of slots) {
    ask(staticCall(SEL.slotOwner, eventId, slot));
    if (seats) ask(staticCall(SEL.seatOf, eventId, slot));
  }
  let results: CallResult[];
  try {
    results = await call(chainId, calls, expect);
  } catch {
    return;
  }
  let i = 0;
  const take = () => results[i++] ?? null;
  const b = take();
  if (!b) return; // no block, no ordering: the batch is dropped rather than risk a stale read
  const block = uintAt(b, 0);
  if (askSeated) {
    const r = take();
    const v = r ? boolAt(r, 0) : null;
    if (v !== null) seatedKnown.set(seatedFor!, v); // anything but 0 or 1 is no answer
  }
  if (slots.length === 0) return;
  const ev = take();
  if (!ev) return; // no count at this block: nothing in the batch can be told from "not minted yet"
  const minted = uintAt(ev, 1);
  for (const slot of slots) {
    const o = take();
    const s = seats ? take() : null;
    // A slot at or past this block's count is not minted HERE yet: unread, asked again.
    if (BigInt(slot) >= minted) continue;
    if (o && (!seats || s)) out.set(slot, { value: { owner: ownerOf(o), seat: s ? seatIndexOf(uintAt(s, 0)) : null }, block });
  }
}

/**
 * The seat of each of `slots` now (seat index or NO_SEAT_INDEX), one batch per
 * SLOTS_PER_BATCH. Throws unless every one was read: callers would otherwise show a
 * buyer a seat that is not theirs.
 */
export async function readSeatIndexes(
  contract: Pick<EventContractTarget, "chainId" | "address">,
  onChainEventId: string,
  slots: readonly number[],
  call: MulticallFn = liveCall,
): Promise<Map<number, number>> {
  const out = new Map<number, number>();
  for (let i = 0; i < slots.length; i += SLOTS_PER_BATCH) {
    const chunk = slots.slice(i, i + SLOTS_PER_BATCH);
    const calls = chunk.map((slot) => ({ target: contract.address, data: staticCall(SEL.seatOf, onChainEventId, slot) }));
    const results = await call(contract.chainId, calls, calls.map(() => 32));
    chunk.forEach((slot, j) => {
      const r = results[j];
      if (!r) throw new Error(`seat of slot ${slot} could not be read`);
      out.set(slot, seatIndexOf(uintAt(r, 0)));
    });
  }
  return out;
}

/**
 * The owner (lowercase, "" for none) of each of the first `count` slots, read now and never
 * from the door's cache: for a caller that grants something on the answer. Throws unless
 * every one was read.
 */
export async function readSlotOwners(
  contract: Pick<EventContractTarget, "chainId" | "address">,
  onChainEventId: string,
  count: number,
  call: MulticallFn = liveCall,
): Promise<string[]> {
  const chunks = Array.from({ length: Math.ceil(count / SLOTS_PER_BATCH) }, (_, i) => i * SLOTS_PER_BATCH);
  const read = await mapWithConcurrency(chunks, BATCH_CONCURRENCY, async (from) => {
    const slots = Array.from({ length: Math.min(SLOTS_PER_BATCH, count - from) }, (_, i) => from + i);
    const calls = slots.map((slot) => ({ target: contract.address, data: staticCall(SEL.slotOwner, onChainEventId, slot) }));
    const results = await call(contract.chainId, calls, calls.map(() => 32));
    return slots.map((slot, i) => {
      const r = results[i];
      if (!r) throw new Error(`owner of slot ${slot} could not be read`);
      return ownerOf(r);
    });
  });
  return read.flat();
}

function ownerOf(word: CallResult): string {
  const hex = Array.from(word!.slice(12, 32), (x) => x.toString(16).padStart(2, "0")).join("");
  return /^0+$/.test(hex) ? "" : `0x${hex}`;
}

/** NO_SEAT, and anything no plan could hold, reads as no seat: the door refuses it. */
function seatIndexOf(v: bigint): number {
  return v === LEDGER2_NO_SEAT || v > BigInt(Number.MAX_SAFE_INTEGER) ? NO_SEAT_INDEX : Number(v);
}

/** Tests only. */
export function clearSeatedMemo(): void {
  seatedKnown.clear();
}
