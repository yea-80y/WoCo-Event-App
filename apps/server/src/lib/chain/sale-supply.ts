/**
 * Ticket supply as the hold path and claim-status see it: ONE shared chain read
 * per on-chain event, not one per buyer.
 *
 * A hold used to make its own `getEvent` read inside the per-series lock, so one
 * ticket type sold no faster than one hold per RPC round trip (8.9 holds/s at
 * 100 ms, measured 2026-12-07), and every page view made a read of its own. Now:
 *
 *  - A value younger than REFRESH_MS is served as it is. Older, one background
 *    read starts (single flight) and the current value is still served, up to
 *    the caller's limit (STALE_LIMIT_MS for a hold). Past it, the caller waits
 *    for that one shared read; if it fails the supply is UNKNOWN and a hold is
 *    refused as "paused", never as "sold out".
 *  - A read is abandoned after READ_TIMEOUT_MS: ethers waits 300 s by default and
 *    retries a throttled RPC silently, which would hold the series lock that long.
 *    Its late answer is still kept for the next buyer (unless something newer came
 *    first), so a slow RPC slows sales rather than stopping them.
 *    After a failure no new read starts for FAILURE_BACKOFF_MS, so a queue of
 *    buyers does not become a queue of timeouts.
 *  - Our own sales are never stale: every mint this server makes records its
 *    slots (`noteMintedSlots`, from the sponsor-wallet wrappers), and seats sold
 *    are max(chain nextSlot, highest slot we minted + 1). `nextSlot` only ever
 *    rises on every contract version and slots are handed out in order, so this
 *    is exact - for hold-less sales too, and whatever the RPC replica's lag.
 *    Only changes made elsewhere (an organiser's ledger2 change through another
 *    relay, another minter) wait for the next read: at most STALE_LIMIT_MS for a
 *    hold, and create-checkout re-reads cancellation fresh (#995).
 *  - `cancelled` is one-way on chain, so once seen it stays; a failed status read
 *    keeps the last value (fail open, as before - the server's own cancellation
 *    record is the closed gate).
 *  - `invalidateSaleSupply` (our own ledger2 relay's changes) drops the value and
 *    discards any read that started before it; the slot floor survives.
 *
 * Memory only: a restart loses the floors, which is where a live read stood.
 */

import { contractKey, getOnChainEventAt, type EventContractTarget } from "./event-contract.js";
import { ledger2SaleStatus } from "../event/ledger2-sale-status.js";

/** Served as it is below this age; a background read starts above it. */
export const REFRESH_MS = 2_000;
/** A hold refuses (paused) when the newest value it can get is older than this. */
export const STALE_LIMIT_MS = 15_000;
/** A read still unanswered after this is abandoned and counts as failed. */
export const READ_TIMEOUT_MS = 3_000;
/** After a failed read, no new one starts for this long. */
export const FAILURE_BACKOFF_MS = 1_000;
/** On-chain events kept; least recently used goes first. */
const MAX_ENTRIES = 2_000;
/** Mint floors kept (a floor outlives its entry: eviction must not forget a sale). */
const MAX_FLOORS = 20_000;
/**
 * `/api/health` `saleSupply` is red while this many holds were refused (supply unknown)
 * within REFUSAL_WINDOW_MS. Holds only: a page view's failed read refuses nobody, and one
 * RPC blip on a quiet event should not page anyone.
 */
const REFUSAL_ALARM_COUNT = 3;
const REFUSAL_WINDOW_MS = 5 * 60_000;

export interface ChainSupply {
  /** Null: the contract has no such event. */
  event: { totalSupply: bigint; nextSlot: bigint } | null;
  /** Undefined: the status read failed (keep the last known value). */
  cancelled: boolean | undefined;
}
export type SupplyReader = (c: EventContractTarget, onChainEventId: string) => Promise<ChainSupply>;

export type SaleSupply =
  | { kind: "found"; totalSupply: number; sold: number; available: number; cancelled: boolean; ageMs: number }
  | { kind: "not-found" }
  /** No value young enough, and the read for one failed or timed out. */
  | { kind: "unknown" };

const liveReader: SupplyReader = async (c, id) => {
  const [event, status] = await Promise.all([
    getOnChainEventAt(c, id),
    ledger2SaleStatus(c, id).then((s) => !!s?.cancelled, () => undefined),
  ]);
  return { event: event ? { totalSupply: event.totalSupply, nextSlot: event.nextSlot } : null, cancelled: status };
};
let reader: SupplyReader = liveReader;

interface Entry {
  value: { totalSupply: bigint; nextSlot: bigint } | "not-found" | null;
  /** When the read behind `value` STARTED: anything minted after this may be missing from it. */
  readStartedAt: number;
  cancelled: boolean;
  inflight: Promise<void> | null;
  failedAt: number | null;
  /** Bumped by `invalidateSaleSupply`: a read started under an older one is discarded. */
  gen: number;
}

const entries = new Map<string, Entry>();
/** key -> one past the highest slot this server minted. */
const floors = new Map<string, number>();
let unknownAnswers = 0;
let holdRefusals = 0;
/** When the most recent hold refusals happened (newest last), at most REFUSAL_ALARM_COUNT kept. */
const recentRefusals: number[] = [];
let readFailures = 0;
let lastFailure: { at: number; kind: "timeout" | "error" } | null = null;

const keyOf = (c: EventContractTarget, onChainEventId: string): string =>
  `${contractKey(c)}:${onChainEventId.toLowerCase()}`;

function entryFor(key: string): Entry {
  let e = entries.get(key);
  if (e) {
    entries.delete(key); // re-insert: the Map's order is the eviction order
  } else {
    e = { value: null, readStartedAt: 0, cancelled: false, inflight: null, failedAt: null, gen: 0 };
    while (entries.size >= MAX_ENTRIES) entries.delete(entries.keys().next().value!);
  }
  entries.set(key, e);
  return e;
}

class ReadTimeout extends Error {}

function refresh(e: Entry, c: EventContractTarget, onChainEventId: string, now: number): Promise<void> {
  if (e.inflight) return e.inflight;
  const gen = e.gen;
  const startedAt = now;
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new ReadTimeout()), READ_TIMEOUT_MS);
    timer.unref?.();
  });
  const read = reader(c, onChainEventId);
  const fill = (r: ChainSupply): void => {
    e.value = r.event ? { totalSupply: r.event.totalSupply, nextSlot: r.event.nextSlot } : "not-found";
    e.readStartedAt = startedAt;
    if (r.cancelled === true) e.cancelled = true;
    e.failedAt = null;
  };
  const p: Promise<void> = Promise.race([read, timeout])
    .then(
      (r) => {
        if (e.gen !== gen) return;
        fill(r);
      },
      (err: unknown) => {
        readFailures++;
        lastFailure = { at: Date.now(), kind: err instanceof ReadTimeout ? "timeout" : "error" };
        if (e.gen !== gen) return;
        e.failedAt = Date.now();
        // An RPC that is slow, not down, still answers: keep that answer for the next
        // buyer (it is only seconds old), unless an invalidation or a newer read came first.
        if (err instanceof ReadTimeout) {
          read.then((r) => { if (e.gen === gen && startedAt > e.readStartedAt) fill(r); }, () => {});
        }
        // The message can carry the RPC URL (ethers puts it in `info`): log the kind only.
        console.warn(`[sale-supply] read for ${onChainEventId.slice(0, 10)}… failed (${lastFailure.kind})`);
      },
    )
    .finally(() => {
      clearTimeout(timer);
      if (e.inflight === p) e.inflight = null;
    });
  e.inflight = p;
  return p;
}

function view(e: Entry, key: string, now: number): SaleSupply {
  if (e.value === "not-found") return { kind: "not-found" };
  const v = e.value!;
  const totalSupply = Number(v.totalSupply);
  const sold = Math.max(Number(v.nextSlot), floors.get(key) ?? 0);
  return {
    kind: "found",
    totalSupply,
    sold,
    available: Math.max(0, totalSupply - sold),
    cancelled: e.cancelled,
    ageMs: now - e.readStartedAt,
  };
}

/**
 * The supply of one on-chain event, no older than `maxAgeMs` (a hold passes
 * STALE_LIMIT_MS; a display may pass Infinity to take any value it can get).
 */
export async function readSaleSupply(
  c: EventContractTarget,
  onChainEventId: string,
  maxAgeMs: number = STALE_LIMIT_MS,
): Promise<SaleSupply> {
  const key = keyOf(c, onChainEventId);
  const e = entryFor(key);
  let now = Date.now();
  const age = e.value ? now - e.readStartedAt : Infinity;
  const backingOff = e.failedAt !== null && now - e.failedAt < FAILURE_BACKOFF_MS;
  if (age > REFRESH_MS && !backingOff) void refresh(e, c, onChainEventId, now);
  if (e.value && age <= maxAgeMs) return view(e, key, now);
  // Wait for the one shared read. Invalidated while waiting: that read is discarded, so wait for one more.
  for (let tries = 0; tries < 2 && e.inflight; tries++) {
    const gen = e.gen;
    await e.inflight;
    now = Date.now();
    if (e.value && now - e.readStartedAt <= maxAgeMs) return view(e, key, now);
    if (e.gen === gen) break;
    if (!e.inflight) void refresh(e, c, onChainEventId, now);
  }
  unknownAnswers++;
  return { kind: "unknown" };
}

/** A mint by this server landed in these slots. Never lowers anything. */
export function noteMintedSlots(c: EventContractTarget, onChainEventId: string, slots: readonly number[]): void {
  if (slots.length === 0) return;
  const key = keyOf(c, onChainEventId);
  const next = Math.max(...slots) + 1;
  if (!Number.isSafeInteger(next)) return;
  const prev = floors.get(key);
  if (prev !== undefined && prev >= next) return;
  floors.delete(key);
  floors.set(key, next);
  while (floors.size > MAX_FLOORS) floors.delete(floors.keys().next().value!);
}

/** Our own relay changed this event on chain: the next caller reads afresh. */
export function invalidateSaleSupply(c: EventContractTarget, onChainEventId: string): void {
  const e = entries.get(keyOf(c, onChainEventId));
  if (!e) return;
  e.gen++;
  e.value = null;
  e.inflight = null;
  e.failedAt = null;
}

/** A hold was refused because the supply was unknown (the route's 503 SUPPLY_UNKNOWN). */
export function noteHoldRefused(now: number = Date.now()): void {
  holdRefusals++;
  recentRefusals.push(now);
  if (recentRefusals.length > REFUSAL_ALARM_COUNT) recentRefusals.shift();
}

export interface SaleSupplyHealth {
  /** False while REFUSAL_ALARM_COUNT holds were refused within REFUSAL_WINDOW_MS. */
  ok: boolean;
  /** Holds refused as paused, since boot. */
  holdRefusals: number;
  lastHoldRefusedAt: string | null;
  /** Any answer without a supply, page views included, since boot. */
  unknownAnswers: number;
  readFailures: number;
  /** The kind only: an RPC error message can carry the RPC URL, and health is public. */
  lastFailure: { at: string; kind: "timeout" | "error" } | null;
  cachedEvents: number;
}

export function saleSupplyHealth(now: number = Date.now()): SaleSupplyHealth {
  const last = recentRefusals.at(-1);
  const alarming = recentRefusals.length >= REFUSAL_ALARM_COUNT && now - recentRefusals[0] <= REFUSAL_WINDOW_MS;
  return {
    ok: !alarming,
    holdRefusals,
    lastHoldRefusedAt: last === undefined ? null : new Date(last).toISOString(),
    unknownAnswers,
    readFailures,
    lastFailure: lastFailure ? { at: new Date(lastFailure.at).toISOString(), kind: lastFailure.kind } : null,
    cachedEvents: entries.size,
  };
}

/** Test seam: the chain. */
export function __setSaleSupplyReaderForTests(r: SupplyReader | null): void {
  reader = r ?? liveReader;
}

/** Test seam: process-lifetime state. */
export function __resetSaleSupplyForTests(): void {
  entries.clear();
  floors.clear();
  unknownAnswers = 0;
  holdRefusals = 0;
  recentRefusals.length = 0;
  readFailures = 0;
  lastFailure = null;
}
