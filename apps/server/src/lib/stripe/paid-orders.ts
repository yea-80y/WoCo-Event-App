/**
 * What this server signed for each paid order, on disk BEFORE it is sent.
 *
 *   .data/paid-orders/{sessionId}.json - one file per order, fsynced with its directory.
 *
 * No record = no send: a mint that is not written down could never be told from one that was
 * never made, and its buyer would be refunded with tickets on the way. So a write that fails
 * stops that order's send, and pauses new sales until a write works again.
 *
 * Only public values and signed transactions that can mint to this order's own keys alone. No
 * key, ticket code or address of the buyer is ever in it.
 *
 * MUST SURVIVE RESTARTS. A file that will not parse is never overwritten: that order signs
 * nothing more, and `/api/health` `paidOrders` alarms. Deleted by `paid-orders-sweep.ts`.
 */

import { readdirSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { keccak256 } from "ethers";
import type { EventContractTarget } from "../chain/event-contract.js";
import type { SeenAt } from "../chain/mint-resolve.js";
import { writeJsonAtomic } from "../marketing/persist.js";

const DIR = join(process.cwd(), ".data", "paid-orders");
const TAG = "paid-orders";
const ID_RE = /^[A-Za-z0-9_-]{1,200}$/;
/** The dot keeps it out of the orders. */
const TEST_FILE = join(DIR, ".write-test.json");

export interface MintAttempt {
  hash: string;
  nonce: number;
  /** The sponsor that signed it. */
  from: string;
  /** The transaction cannot be in an earlier block. */
  fromBlock: number;
  /** The signed bytes: `hash` is their keccak256. */
  raw: string;
  at: string;
  /** Proved, at that block, that it can never run. `count`: the account's number there. */
  dead?: SeenAt & { count: number };
}

/** What the mint was given. The same for every attempt. */
export interface OrderMint {
  contract: EventContractTarget;
  onChainEventId: string;
  orderRef: string;
  /** The order's one-off addresses, in ticket order. */
  owners: string[];
  /** Allocated seating: aligned with `owners`. */
  seats?: number[];
}

/** What became of the MINT, never of the money. */
export type MintEnd = "minted" | "not-minted" | "unresolved" | "operator";

export interface PaidOrder {
  v: 1;
  id: string;
  startedAt: string;
  /** Nothing of it is sent after this. */
  sendBy: string;
  /** `landed`: each of `owners` owns a slot, in their order. By their keys, whichever attempt it was. */
  mint: OrderMint & { attempts: MintAttempt[]; landed?: Partial<SeenAt> & { slots: number[] } };
  closed?: { at: string; how: MintEnd };
}

const orders = new Map<string, PaidOrder>();
const unreadable = new Set<string>();
let dirUnreadable = false;
let loaded = false;
/** The last write failed, and none has worked since. */
let writesFail = false;

const isHex = (x: unknown, bytes: number): x is string => typeof x === "string" && x.length === 2 + bytes * 2 && /^0x[0-9a-f]+$/i.test(x);
const isTime = (x: unknown): x is string => typeof x === "string" && !Number.isNaN(Date.parse(x));
const isCount = (x: unknown): x is number => Number.isSafeInteger(x) && (x as number) >= 0;

function isOrder(x: unknown, id: string): x is PaidOrder {
  const o = x as Partial<PaidOrder> | null;
  const m = o?.mint;
  return (
    !!o && o.v === 1 && o.id === id && isTime(o.startedAt) && isTime(o.sendBy) &&
    !!m && typeof m.contract?.address === "string" && isCount(m.contract.chainId) && typeof m.contract.version === "string" &&
    isHex(m.onChainEventId, 32) && Array.isArray(m.owners) && m.owners.length > 0 && m.owners.every((a) => isHex(a, 20)) &&
    Array.isArray(m.attempts) &&
    m.attempts.every((a) => isHex(a?.hash, 32) && isCount(a.nonce) && isHex(a.from, 20) && isCount(a.fromBlock) && typeof a.raw === "string") &&
    (o.closed === undefined || (typeof o.closed?.how === "string" && isTime(o.closed.at)))
  );
}

function ensureLoaded(): void {
  if (loaded) return;
  loaded = true;
  let names: string[];
  try {
    names = readdirSync(DIR).filter((n) => n.endsWith(".json") && ID_RE.test(n.slice(0, -5)));
  } catch (err) {
    // Only "not there" is empty: any other fault would read as "nothing was signed" for every order.
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
    dirUnreadable = true;
    console.error(`[paid-orders] ${DIR} cannot be listed - sales are paused until it is restored:`, err);
    return;
  }
  for (const name of names) {
    const id = name.slice(0, -5);
    try {
      const o = JSON.parse(readFileSync(join(DIR, name), "utf-8")) as unknown;
      if (!isOrder(o, id)) throw new Error("unrecognised shape");
      orders.set(id, o);
    } catch (err) {
      unreadable.add(id);
      console.error(`[paid-orders] ${name} is unreadable and left untouched:`, err);
    }
  }
}

function write(file: string, value: unknown): boolean {
  const ok = !dirUnreadable && writeJsonAtomic(file, value, TAG, { strictDir: true });
  if (writesFail === ok) console.error(ok ? "[paid-orders] writing works again - sales resume" : "[paid-orders] a write failed - sales are paused until one works");
  writesFail = !ok;
  return ok;
}

/** Memory changes only once the disk has it. */
function save(o: PaidOrder): boolean {
  const { id } = o;
  if (!isOrder(o, id)) {
    console.error(`[paid-orders] ${id}: not written: it could not be read back`);
    return false;
  }
  if (!write(join(DIR, `${o.id}.json`), o)) return false;
  orders.set(o.id, o);
  return true;
}

/** Whether a sale may be taken: one whose record cannot be written is never sent to the chain. */
export function paidOrdersWritable(): boolean {
  ensureLoaded();
  return !dirUnreadable && !writesFail;
}

/** Asks the disk itself. Nothing is written between orders, so the flags alone would let the first paid order find the fault. */
export function testPaidOrderWrite(now = Date.now()): boolean {
  ensureLoaded();
  return write(TEST_FILE, { at: new Date(now).toISOString() });
}

/** Tried on a timer while sales are paused. */
export function tryWritingAgain(): void {
  if (!paidOrdersWritable()) testPaidOrderWrite();
}

export type OrderOnRecord = { kind: "none" } | { kind: "unreadable" } | { kind: "record"; order: PaidOrder };

export function paidOrder(id: string): OrderOnRecord {
  ensureLoaded();
  if (dirUnreadable || unreadable.has(id)) return { kind: "unreadable" };
  const o = orders.get(id);
  return o ? { kind: "record", order: structuredClone(o) } : { kind: "none" };
}

export function paidOrdersOnRecord(): PaidOrder[] {
  ensureLoaded();
  return [...orders.values()].map((o) => structuredClone(o));
}

/**
 * Before the first signature. `taken`: something was signed for this order already, by an earlier
 * run, or that cannot be read: sign nothing, refund nothing. A record with no attempt is written
 * again, because no record = no send.
 */
export function beginPaidOrder(id: string, mint: OrderMint, times: { startedAt: number; sendBy: number }): "begun" | "taken" | "not-written" {
  ensureLoaded();
  if (!ID_RE.test(id)) throw new Error("not an order id");
  if (dirUnreadable || unreadable.has(id)) return "taken";
  const old = orders.get(id);
  if (old && (old.mint.attempts.length > 0 || old.closed)) return "taken";
  return save({
    v: 1,
    id,
    startedAt: new Date(times.startedAt).toISOString(),
    sendBy: new Date(times.sendBy).toISOString(),
    mint: {
      contract: { chainId: mint.contract.chainId, address: mint.contract.address.toLowerCase(), version: mint.contract.version },
      onChainEventId: mint.onChainEventId.toLowerCase(),
      orderRef: mint.orderRef,
      owners: mint.owners.map((a) => a.toLowerCase()),
      ...(mint.seats ? { seats: [...mint.seats] } : {}),
      attempts: [],
    },
  }) ? "begun" : "not-written";
}

/** The last step before the raw send. False = not on disk: it must not be sent. */
export function recordAttempt(id: string, tx: Omit<MintAttempt, "at" | "dead">, now = Date.now()): boolean {
  ensureLoaded();
  const o = orders.get(id);
  if (!o || o.closed) return false;
  if (keccak256(tx.raw) !== tx.hash.toLowerCase()) {
    console.error(`[paid-orders] ${id}: the signed bytes are not transaction ${tx.hash}`);
    return false;
  }
  const attempt: MintAttempt = { hash: tx.hash.toLowerCase(), nonce: tx.nonce, from: tx.from.toLowerCase(), fromBlock: tx.fromBlock, raw: tx.raw, at: new Date(now).toISOString() };
  return save({ ...o, mint: { ...o.mint, attempts: [...o.mint.attempts, attempt] } });
}

/** What the chain said. Losing either write costs another look, nothing else. */
export function recordDead(id: string, hash: string, dead: NonNullable<MintAttempt["dead"]>): boolean {
  ensureLoaded();
  const o = orders.get(id);
  if (!o?.mint.attempts.some((a) => a.hash === hash.toLowerCase())) return false;
  return save({ ...o, mint: { ...o.mint, attempts: o.mint.attempts.map((a) => (a.hash === hash.toLowerCase() ? { ...a, dead } : a)) } });
}

export function recordLanded(id: string, slots: number[], at?: SeenAt): boolean {
  ensureLoaded();
  const o = orders.get(id);
  return !!o && save({ ...o, mint: { ...o.mint, landed: { slots, ...at } } });
}

export function closePaidOrder(id: string, how: MintEnd, now = Date.now()): boolean {
  ensureLoaded();
  const o = orders.get(id);
  if (!o) return false;
  return save({ ...o, closed: { at: new Date(now).toISOString(), how } });
}

/** Only the sweep: nothing of the order can land any more, or it all has and is recorded. */
export function dropPaidOrder(id: string): boolean {
  ensureLoaded();
  if (!orders.has(id)) return false;
  try {
    unlinkSync(join(DIR, `${id}.json`));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      console.error(`[paid-orders] ${id}: could not be deleted:`, err);
      return false;
    }
  }
  orders.delete(id);
  return true;
}

/** Counts only: the health endpoint is public. */
export function paidOrdersStoreHealth(now = Date.now()) {
  ensureLoaded();
  const all = [...orders.values()];
  return {
    ok: !dirUnreadable && unreadable.size === 0 && !writesFail,
    open: all.filter((o) => !o.closed).length,
    closed: all.filter((o) => o.closed).length,
    /** Healthy is about a day: older means the sweep cannot settle one. */
    oldestClosedHours: all.reduce((h, o) => (o.closed ? Math.max(h, Math.floor((now - Date.parse(o.closed.at)) / 3_600_000)) : h), 0),
    unreadable: unreadable.size,
    dirUnreadable,
    writesFail,
  };
}

/** Tests only: forget memory, as a restart would. */
export function __restartForTests(): void {
  orders.clear();
  unreadable.clear();
  dirUnreadable = loaded = writesFail = false;
}
