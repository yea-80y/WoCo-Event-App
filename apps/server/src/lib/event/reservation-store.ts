/**
 * Reservation store — server-side slot holds with TTL.
 *
 * A reservation holds N seats off the market for a single series for up to
 * RESERVATION_TTL_MS, giving a buyer time to complete checkout without
 * racing other concurrent buyers. Reservations are server-only state — no
 * Swarm writes — so they're cheap (no postage cost) and fast (file write).
 *
 * Storage: in-memory Map backed by ONE FILE PER HOLD, so state survives restarts
 * and a change writes only the holds it touched (the held-orders pattern). It was
 * one file rewritten whole, with two fsyncs, on every change: 28 ms per hold at
 * 10,000 open holds, blocking the event loop (measured 2026-12-07).
 *   .data/reservations/seated/{id}.json   money-path state: fsynced; a file that
 *     will not load is never touched and pauses seated sales (we cannot tell
 *     which seats it names).
 *   .data/reservations/general/{id}.json  fsynced only once it has a payment page
 *     (somebody may have paid on it); otherwise a power cut may leave one
 *     empty or old, and losing a 10-minute hold costs at worst one refund. A file
 *     that will not load is skipped, counted, and removed once older than any hold.
 * A hold's directory is fixed when it is made, never read from its fields.
 * `.data/reservations.json` (the old single file) is no longer read.
 * GC sweep every RESERVATION_GC_INTERVAL_MS: a general hold goes at the first
 * sweep after it ends (nothing reads a dead one: consume and checkout treat a
 * missing hold as an expired one); a seated one RESERVATION_KEEP_AFTER_MS after.
 * Files are removed in the background, off the event loop.
 *
 * Atomicity: `reserve()` is serialised per (event, series) via an in-memory
 * mutex (mirrors the per-series claim queue pattern in routes/claims.ts), so
 * concurrent /reserve calls for the same series can't both grab the last seat.
 * `consume` and `release` do NOT take it — they are wholly synchronous, so
 * run-to-completion already makes them atomic. This said all three were
 * serialised, which was never true.
 *
 * A general hold is FIRM for its first RESERVATION_TTL_MS. With a payment page it is then
 * SOFT: still counted and still payable, but the page is closed at Stripe and the ticket
 * handed over when somebody else asks for it (`reserve`). It is counted until Stripe says
 * the page ended unpaid or the sale is finished, never dropped by time alone: a payment
 * whose news is late must not have its ticket sold twice.
 *
 * Per-buyer cap: when a `clientKey` (UUID from the buyer's localStorage)
 * is supplied, `reserve()` releases all other active reservations on the
 * same series with the same clientKey before allocating a new one. This
 * prevents a single buyer from accumulating stale held seats across tab
 * close, refresh, or sessionStorage loss — those would otherwise linger
 * for the full TTL and surface as a false "Not enough tickets" UI when
 * the same buyer tries to reserve again.
 *
 * Authority: `available` reported by getClaimStatus is the physical remaining
 * (totalSupply - claimed). Active reservations are NOT subtracted there —
 * doing so would self-double-count the buyer's own hold and break the
 * dropdown / shortfall UX. Concurrency is enforced inside `reserve()`, which
 * subtracts heldFor() before validating, and returns the precise remaining
 * count if the requested quantity can't be satisfied.
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { unlink } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { writeJsonAtomic } from "../marketing/persist.js";
import { CHECKOUT_EXPIRES_MIN_S, CHECKOUT_EXPIRES_SKEW_S } from "./checkout-expiry.js";
import { RESERVATION_MAX_QTY } from "@woco/shared/event/reservation";
import { isTicketSeat, type TicketSeat } from "@woco/shared/seating/ticket-seat";

const DATA_DIR = join(process.cwd(), ".data");
const HOLDS_DIR = join(DATA_DIR, "reservations");
const LEGACY_FILE = join(DATA_DIR, "reservations.json");
type HoldKind = "general" | "seated";
const kindDir = (k: HoldKind): string => join(HOLDS_DIR, k);
/** `{id}.json` (ids are `randomUUID()`); anything else in the directory (a crashed write's `.json.tmp`) is not a hold. */
const HOLD_FILE_RE = /^[A-Za-z0-9_-]{1,64}\.json$/;

/** How long a reservation lives before auto-expiring. */
export const RESERVATION_TTL_MS = 10 * 60 * 1000; // 10 min

/** Sweep interval for expired/consumed garbage collection. */
const RESERVATION_GC_INTERVAL_MS = 60 * 1000;

/**
 * Seated holds only: kept this long after they end - `claimSeatedHold`, `seatsOffSale`
 * and the health counts read ended ones. A general hold goes at the first sweep.
 */
const RESERVATION_KEEP_AFTER_MS = 60 * 60 * 1000; // 1 hour

/** Max quantity that can be reserved in one entry (matches Stripe checkout cap). Shared with every client. */
export { RESERVATION_MAX_QTY };

/**
 * The per-IP held-seat cap is no longer a constant — it is sized per event by
 * `perIpSeatCapForEvent()` in `seat-cap.ts` and passed into `reserve()`.
 *
 * It was 30 for every event, which is 60% of a 50-seat room and 1.5% of an
 * arena — so the same number that barely inconveniences a large event let one
 * address sit on most of a small one. The cap now shrinks for small events and
 * is never raised above 30, so this only ever tightens.
 *
 * #223 also argued 30 was too TIGHT for a 40-person block booking. That half was
 * rejected: a consumed hold stops counting the moment payment lands, so such a
 * purchase already completes by paying per order. The cap bounds seats held
 * unpaid and simultaneously, never total sales.
 *
 * The justification once given for 30 — "a small office or family LAN
 * (~30 concurrent buyers × 1 ticket each)" — also pre-dated #218, which moved
 * IPv6 to /64 bucketing and made that office ONE bucket rather than thirty.
 *
 * The cap is computed at the route, not here, so the check below stays
 * synchronous. See the invariant note on the check itself. It may be passed as a
 * synchronous function, evaluated after the availability read, so a ledger2
 * supply cut that read saw sizes the cap (`seatCapForReserve`).
 */

export interface Reservation {
  id: string;
  eventId: string;
  seriesId: string;
  quantity: number;
  /** ISO timestamp when this reservation was created */
  createdAt: string;
  /** ISO timestamp when this reservation expires (createdAt + TTL) */
  expiresAt: string;
  /** Set when the reservation has been consumed by a successful claim */
  consumedAt?: string;
  /**
   * Stable per-browser identifier (UUID from localStorage). When present,
   * `reserve()` atomically releases any other active reservation on the
   * same series with the same clientKey before allocating a new one.
   * This prevents a single buyer from accumulating multiple held seats
   * across tab close/reopen, refresh, or sessionStorage loss.
   */
  clientKey?: string;
  /**
   * Source IP recorded for the per-IP held-seats cap (see `seat-cap.ts`).
   * Derived at the route layer by `clientIp()`
   * from `cf-connecting-ip` ONLY — never `x-forwarded-for`, whose first element
   * the caller writes (#179). Still never trusted for identity, only as a
   * flood-control hint.
   */
  ip?: string;
  /** Absent = the organiser's own tickets. "resale" = tickets people put up, sold on their own line: neither stock ever covers the other's holds. */
  pool?: "resale";
  /**
   * Allocated seating: the seat indices this hold names (docs/SEATING.md), ascending,
   * each once, `quantity` of them. Only a seated hold has it (`reserveSeats`).
   */
  seats?: number[];
  /** The plan the seats were checked on: the registration's pin (decision 4). */
  planDigest?: string;
  /** Per seat, aligned with `seats`: what the buyer was shown and will be charged. */
  seatInfo?: SeatedHoldSeat[];
  /** The fee settings the hold's amounts were worked out under (`holdFeeKey`): checkout refuses others. */
  feeKey?: string;
  /** The Stripe Checkout Session currently paying for this hold, one at a time. */
  checkout?: HoldCheckout;
  /** Fulfilment has claimed the hold for a paid session and is minting it. */
  fulfilling?: { sessionId: string; at: string };
  /** How a seated hold ended before its time, when it did. */
  releasedBy?: "buyer" | "replaced" | "session-expired" | "lapsed" | "reclaimed" | "not-minted" | "no-ticket";
  /** It carried a session and ran out by time, not by Stripe's expiry event (`/api/health`). */
  ttlLapsed?: true;
}

/** One seat of a seated hold, pinned when the hold is made. */
export interface SeatedHoldSeat {
  /** The plan band's id: its price comes from the event feed. */
  band: string;
  bandName: string;
  /** "Stalls, Row D, seat 7". */
  label: string;
  /** The same seat as parts, for the ticket card and link (S5). Absent on holds made before them. */
  ticketSeat?: TicketSeat;
  /** The band's price when the hold was made, minor units. Checkout refuses if the feed's differs. */
  priceMinor: number;
}

/** Which stock a hold takes from. */
export type Pool = "own" | "resale";
const poolOf = (r: Reservation): Pool => r.pool ?? "own";

export interface HoldCheckout {
  sessionId: string;
  /** The organiser's connected account the session lives on. */
  account: string;
  /** The session's own expiry (Stripe's `expires_at`). */
  expiresAt: string;
  /** Sessions this hold has had, this one included (MAX_SESSIONS_PER_HOLD). */
  sessions: number;
  /** We closed it at Stripe to open the next one: its expiry event is ours, not a lapse. */
  closed?: true;
  /** General holds: Stripe took the money. `minting`: fulfilment has it, and began at `at`. */
  paid?: { at: string; minting?: true };
}

/** A hold with a session stays this long past its session's expiry: a payment in flight, a late webhook. */
export const SEATED_HOLD_GRACE_MS = 5 * 60 * 1000;
/** Longer than Stripe takes to make a page (its library gives up at 80 s). */
const NEXT_PAGE_MS = 2 * 60 * 1000;
/** Checkouts one hold may have. Each new one closes the last at Stripe first. */
export const MAX_SESSIONS_PER_HOLD = 3;
/**
 * How long fulfilment keeps a claimed hold in force while it mints: a mint can take up to
 * MINT_RESOLVE_BOUND_MS (10 min) to resolve. Bounded so a process that died mid-sale
 * cannot keep the seats off sale for good.
 */
export const FULFIL_PIN_MS = 20 * 60 * 1000;

/** A persisted `seats` field is used only when it is exactly a seated hold's. */
function validSeats(seats: unknown, quantity: number): seats is number[] {
  if (!Array.isArray(seats) || seats.length !== quantity || seats.length > RESERVATION_MAX_QTY) return false;
  for (let i = 0; i < seats.length; i++) {
    if (!Number.isSafeInteger(seats[i]) || seats[i] < 0 || (i > 0 && seats[i] <= seats[i - 1])) return false;
  }
  return true;
}

const DIGEST_RE = /^0x[0-9a-f]{64}$/;
const isText = (v: unknown, max: number): v is string => typeof v === "string" && v.length <= max;
const isTime = (v: unknown): v is string => typeof v === "string" && !Number.isNaN(Date.parse(v));

function validSeatInfo(v: unknown, n: number): v is SeatedHoldSeat[] {
  return Array.isArray(v) && v.length === n && v.every((s) =>
    s && typeof s === "object" && isText(s.band, 64) && isText(s.bandName, 200) && isText(s.label, 200) &&
    (s.ticketSeat === undefined || isTicketSeat(s.ticketSeat)) &&
    Number.isSafeInteger(s.priceMinor) && s.priceMinor >= 0);
}

function validCheckout(v: unknown): v is HoldCheckout {
  const c = v as HoldCheckout;
  return !!c && typeof c === "object" && isText(c.sessionId, 255) && c.sessionId.startsWith("cs_") &&
    isText(c.account, 255) && c.account.startsWith("acct_") && isTime(c.expiresAt) &&
    Number.isInteger(c.sessions) && c.sessions >= 1 && c.sessions <= MAX_SESSIONS_PER_HOLD &&
    (c.closed === undefined || c.closed === true);
}

/**
 * Each optional field loads only if well formed, and a bad one is dropped alone: the hold
 * keeps counting (and its seats stay held), but checkout and fulfilment, which need the
 * pin, the prices and the session, refuse it - a refund, never a guess.
 */
function sanitise(r: Reservation): void {
  if ("seats" in r && !validSeats(r.seats, r.quantity)) delete r.seats;
  if ("planDigest" in r && !(typeof r.planDigest === "string" && DIGEST_RE.test(r.planDigest))) delete r.planDigest;
  if ("seatInfo" in r && !validSeatInfo(r.seatInfo, r.seats?.length ?? -1)) delete r.seatInfo;
  if ("feeKey" in r && !isText(r.feeKey, 512)) delete r.feeKey;
  if ("checkout" in r && !validCheckout(r.checkout)) delete r.checkout;
  if (r.checkout) {
    const { paid } = r.checkout;
    if (paid !== undefined && !(paid && isTime(paid.at))) delete r.checkout.paid;
  }
  if ("fulfilling" in r && !(r.fulfilling && isText(r.fulfilling.sessionId, 255) && isTime(r.fulfilling.at))) delete r.fulfilling;
}

const reservations = new Map<string, Reservation>();
/** Which directory each hold lives in: fixed when it is made (or by the directory it loaded from). */
const kinds = new Map<string, HoldKind>();
/**
 * Holds by browser key and by address, so a hold's same-browser and per-IP checks
 * look at that buyer's few holds, not every hold (four full passes per hold were
 * most of the cost at 10,000 open holds, measured 2026-12-07). Both fields are set
 * when a hold is made and never change, so these change only with the map:
 * `insert` and `drop`, nowhere else.
 */
const byClient = new Map<string, Set<Reservation>>();
const byIp = new Map<string, Set<Reservation>>();
const NONE: ReadonlySet<Reservation> = new Set();

function indexAdd(m: Map<string, Set<Reservation>>, k: string | undefined, r: Reservation): void {
  if (!k) return;
  let s = m.get(k);
  if (!s) m.set(k, (s = new Set()));
  s.add(r);
}
function indexDelete(m: Map<string, Set<Reservation>>, k: string | undefined, r: Reservation): void {
  if (!k) return;
  const s = m.get(k);
  if (!s) return;
  s.delete(r);
  if (s.size === 0) m.delete(k);
}
let loaded = false;
let gcTimer: NodeJS.Timeout | null = null;
/**
 * A hold directory exists but could not be listed, or null. Then nothing is written
 * or removed, general holds keep working in memory, and seated holds and checkouts
 * refuse until it is restored.
 */
let dirUnreadable: string | null = null;
/**
 * Seated hold files that would not load: never touched (seated holds are money-path
 * state: a lost one refunds a paid seat), and seated sales pause until each is
 * restored or moved out with the server stopped.
 */
const unreadableSeated = new Set<string>();
/** General hold files that would not load: name -> mtime. Skipped, removed once older than any hold. */
const unreadableGeneral = new Map<string, number>();

const isId = (v: unknown, max: number): v is string => typeof v === "string" && v.length > 0 && v.length <= max;
/** Never on a general hold. A payment page and how the hold ended can be on either (`bindCheckout`, `closeThenEnd`). */
const SEATED_FIELDS = ["seats", "planDigest", "seatInfo", "feeKey", "fulfilling", "ttlLapsed"] as const;

/** The fields every hold needs, typed as the store uses them. A record without them is unreadable. */
function wellFormed(v: unknown, id: string, kind: HoldKind): v is Reservation {
  const r = v as Reservation;
  if (!r || typeof r !== "object" || Array.isArray(r) || r.id !== id) return false;
  if (!isId(r.eventId, 256) || !isId(r.seriesId, 256)) return false;
  if (!Number.isSafeInteger(r.quantity) || r.quantity < 1 || r.quantity > RESERVATION_MAX_QTY) return false;
  if (!isTime(r.createdAt) || !isTime(r.expiresAt)) return false;
  if (r.consumedAt !== undefined && !isTime(r.consumedAt)) return false;
  if (r.clientKey !== undefined && !isId(r.clientKey, 64)) return false;
  if (r.ip !== undefined && !isId(r.ip, 128)) return false;
  // Read as the other pool it would be counted against tickets it does not take, and missing where it does.
  if (r.pool !== undefined && (r.pool !== "resale" || kind === "seated")) return false;
  // Only a seated hold may carry seat fields: one in general/ is not a hold we wrote.
  if (kind === "general" && SEATED_FIELDS.some((f) => f in r)) return false;
  return true;
}

function loadKind(kind: HoldKind): void {
  const dir = kindDir(kind);
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
    dirUnreadable = err instanceof Error ? err.message : String(err);
    console.error(`[reservations] ${dir} cannot be listed — nothing will be written or removed; seated sales are paused:`, err);
    return;
  }
  const found: Reservation[] = [];
  for (const name of names) {
    if (!HOLD_FILE_RE.test(name)) continue;
    const id = name.slice(0, -".json".length);
    const path = join(dir, name);
    try {
      const r = JSON.parse(readFileSync(path, "utf-8")) as unknown;
      if (!wellFormed(r, id, kind)) throw new Error("not a hold record");
      // A malformed seat list loses the list, never the hold (it still counts by quantity).
      sanitise(r);
      found.push(r);
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err);
      if (kind === "seated") {
        unreadableSeated.add(id);
        console.error(`[reservations] ${path} will not load (${why}) — it will NOT be touched; seated sales are paused`);
      } else {
        let mtime = Date.now();
        try { mtime = statSync(path).mtimeMs; } catch { /* removed meanwhile: the sweep finds nothing */ }
        unreadableGeneral.set(name, mtime);
        console.warn(`[reservations] ${path} will not load (${why}): skipped`);
      }
    }
  }
  // The map's order is who came first (`heldBefore`, `trimHolds`); a directory's is not.
  found.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt) || a.id.localeCompare(b.id));
  for (const r of found) insert(r, kind);
}

function ensureLoaded(): void {
  if (loaded) return;
  loaded = true;
  loadKind("seated");
  loadKind("general");
  if (reservations.size) console.log(`[reservations] Loaded ${reservations.size} holds from disk`);
  if (existsSync(LEGACY_FILE)) {
    console.warn(`[reservations] ${LEGACY_FILE} is no longer read (holds live in ${HOLDS_DIR}/); it can be removed`);
  }
  // Kick off GC on first access.
  if (!gcTimer) {
    gcTimer = setInterval(sweep, RESERVATION_GC_INTERVAL_MS);
    // Don't block process exit on the GC interval.
    gcTimer.unref?.();
  }
}

/** Why seated holds and checkouts must refuse now, or null. */
function seatedPaused(): string | null {
  if (dirUnreadable) return dirUnreadable;
  return unreadableSeated.size ? `${unreadableSeated.size} seated hold file(s) will not load` : null;
}

function insert(r: Reservation, kind: HoldKind): void {
  const prev = reservations.get(r.id);
  if (prev) unindex(prev);
  reservations.set(r.id, r);
  kinds.set(r.id, kind);
  indexAdd(byClient, r.clientKey, r);
  indexAdd(byIp, r.ip, r);
}

function unindex(r: Reservation): void {
  indexDelete(byClient, r.clientKey, r);
  indexDelete(byIp, r.ip, r);
}

/**
 * Write these holds' files, in order (callers put holds they ended before a new one:
 * a crash in between then over-holds, never loses a hold). A general hold with no
 * payment page is written without fsync. Never writes a hold the store no longer has.
 */
function persist(...rs: Reservation[]): void {
  if (dirUnreadable) return;
  for (const r of rs) {
    const kind = kinds.get(r.id);
    if (!kind || reservations.get(r.id) !== r) continue;
    writeJsonAtomic(join(kindDir(kind), `${r.id}.json`), r, "reservations", { durable: kind === "seated" || !!r.checkout });
  }
}

/** False while seated holds cannot be trusted (a directory or a seated hold file will not load): seated holds and checkouts refuse. */
export function reservationsPersisting(): boolean {
  ensureLoaded();
  return seatedPaused() === null;
}

// Files of holds the store has dropped, removed in the background so a sweep of
// thousands never blocks the event loop. A file left by a crash reloads as an ended
// hold and is swept again.
const unlinkQueue: string[] = [];
let draining: Promise<void> | null = null;

function queueUnlink(path: string): void {
  if (dirUnreadable) return;
  unlinkQueue.push(path);
  draining ??= drainUnlinks().finally(() => { draining = null; });
}

async function drainUnlinks(): Promise<void> {
  while (unlinkQueue.length) {
    const batch = unlinkQueue.splice(0, 256);
    await Promise.all(batch.map((p) => unlink(p).catch((err: NodeJS.ErrnoException) => {
      if (err.code !== "ENOENT") console.warn(`[reservations] could not remove ${p}: ${err.message}`);
    })));
  }
}

function drop(id: string): void {
  const kind = kinds.get(id);
  const r = reservations.get(id);
  if (r) unindex(r);
  reservations.delete(id);
  kinds.delete(id);
  filled.delete(id);
  if (kind) queueUnlink(join(kindDir(kind), `${id}.json`));
}

/** Sweep ended general holds, long-ended seated ones, and dead unreadable general files. */
function sweep(): void {
  const now = Date.now();
  let removed = 0;
  const marked: Reservation[] = [];
  for (const [id, r] of reservations) {
    // Held by fulfilment past its time, or on a payment page nobody has answered for: never swept from under it.
    if (isActive(r, now)) continue;
    if (kinds.get(id) !== "seated") {
      drop(id);
      removed++;
      continue;
    }
    if (r.checkout && !r.checkout.closed && !r.consumedAt && !r.releasedBy && !r.ttlLapsed) {
      r.ttlLapsed = true;
      marked.push(r);
    }
    const ends = expiryMs(r);
    const longConsumed = r.consumedAt && Date.parse(r.consumedAt) + RESERVATION_KEEP_AFTER_MS < now;
    const longExpired = ends < now && ends + RESERVATION_KEEP_AFTER_MS < now;
    if (longConsumed || longExpired) {
      drop(id);
      removed++;
    }
  }
  persist(...marked);
  // An unreadable general hold holds nothing. One older than an ordinary hold's life is removed:
  // had it a payment page open, that order is checked again when it is paid.
  for (const [name, mtime] of unreadableGeneral) {
    if (now - mtime > RESERVATION_TTL_MS + RESERVATION_GC_INTERVAL_MS) {
      unreadableGeneral.delete(name);
      queueUnlink(join(kindDir("general"), name));
    }
  }
  if (removed > 0) console.log(`[reservations] Swept ${removed} ended holds`);
}

/**
 * `Date.parse(r.expiresAt)`, parsed once per value: `heldFor` runs it over every hold
 * of a series, per hold. Kept on the record under a non-enumerable symbol (a WeakMap
 * lookup was most of that pass at 10,000 holds): never written to disk, never copied
 * by a spread, never seen by a deep comparison.
 */
const EXPIRY = Symbol("expiryMs");
type ExpiryMemo = { iso: string; ms: number };
function expiryMs(r: Reservation): number {
  const m = (r as { [EXPIRY]?: ExpiryMemo })[EXPIRY];
  if (m !== undefined && m.iso === r.expiresAt) return m.ms;
  const ms = Date.parse(r.expiresAt);
  if (m !== undefined) {
    m.iso = r.expiresAt;
    m.ms = ms;
  } else {
    Object.defineProperty(r, EXPIRY, { value: { iso: r.expiresAt, ms }, enumerable: false });
  }
  return ms;
}

/**
 * Tickets of a paid hold already found: a seller's put to them, or minted. Each left the stock
 * there and then, so counting its seat here as well would tell the next buyer "sold out" for
 * as long as the order takes. Memory only: lost, the hold counts whole again.
 */
const filled = new Map<string, number>();

/** Fulfilment's, as it takes and gives up listed tickets, and as it mints. */
export function holdFilled(id: string, tickets: number, sessionId?: string): void {
  ensureLoaded();
  const r = reservations.get(id);
  if (!r || !paidBy(r, sessionId)) return;
  if (tickets > 0) filled.set(id, tickets);
  else filled.delete(id);
}

/** A page this hold has since replaced may still have been paid: that order never uses up the hold somebody is paying on now. */
const paidBy = (r: Reservation, sessionId: string | undefined): boolean => !sessionId || !r.checkout || r.checkout.sessionId === sessionId;

/** Seats this hold still needs from the stock. */
const seatsOf = (r: Reservation): number => Math.max(0, r.quantity - (filled.get(r.id) ?? 0));

/** Per-series mutex: serialises reserve/consume/release for a single series. */
const seriesLocks = new Map<string, Promise<void>>();
/**
 * Serialise work on one series of one event.
 *
 * The event is in the key for the same reason it is in `heldFor` (#377). Keyed
 * on seriesId alone, two events declaring the same id shared a lock — harmless
 * for correctness, but it let anyone who registered a colliding event force the
 * victim's buyers to queue behind their own reserve calls, each of which makes a
 * chain read. NUL separates the parts so no pair of ids can produce the same key
 * by concatenation.
 */
function withSeriesLock<T>(
  eventId: string,
  seriesId: string,
  fn: () => Promise<T> | T,
): Promise<T> {
  const key = `${eventId}\u0000${seriesId}`;
  const prev = seriesLocks.get(key) ?? Promise.resolve();
  const next = prev.then(() => fn());
  seriesLocks.set(key, next.then(() => {}, () => {}));
  return next as Promise<T>;
}

/**
 * Active = not consumed AND not expired - or claimed by fulfilment within FULFIL_PIN_MS:
 * a payment that lands near the end of a hold must not let the seats lapse to another
 * buyer while its mint resolves.
 */
function isActive(r: Reservation, now: number): boolean {
  if (r.consumedAt) return false;
  if (r.fulfilling && Date.parse(r.fulfilling.at) + FULFIL_PIN_MS > now) return true;
  if (hasPage(r)) {
    const paid = r.checkout!.paid;
    // Bounded, as `fulfilling` is: a process that died mid-sale cannot keep the ticket for good.
    return paid?.minting ? Date.parse(paid.at) + FULFIL_PIN_MS > now : expiryMs(r) + UNANSWERED_KEEP_MS > now;
  }
  return expiryMs(r) > now;
}

/** A general hold with a payment page that nobody has said ended unpaid. */
const hasPage = (r: Reservation): boolean => !r.seats && !!r.checkout && !r.checkout.closed && !r.consumedAt && !r.releasedBy;

/** Until then nobody else can have it (epoch ms). A seated hold's is its whole life. */
export const firmUntil = (r: Reservation): number => (r.seats ? expiryMs(r) : Date.parse(r.createdAt) + RESERVATION_TTL_MS);

/**
 * Total seats currently held by active reservations for a given series OF A
 * GIVEN EVENT. Used inside `reserve()` to enforce concurrency at reservation
 * time, and exposed informationally on SeriesClaimStatus.held.
 *
 * The event is part of the key on purpose (#377). This matched `seriesId` alone,
 * which is only sound if series ids are globally unique — true in practice
 * because both client mint sites emit `crypto.randomUUID()`, but NOT enforced:
 * `isValidSeriesId` is a shape check that happily accepts another event's id.
 * An attacker who registered their own event declaring a victim's (public)
 * seriesId could hold seats on their own event and shrink the victim's
 * availability, so the victim's tickets read sold out with nothing bought.
 * Keying by (event, series) makes the code correct regardless of how ids are
 * minted, rather than correct by coincidence.
 *
 * `pool` has no default, here and below: a count over the wrong stock sells a ticket twice or hides one.
 */
export function heldFor(eventId: string, seriesId: string, pool: Pool | "both", givenBy = Infinity): number {
  ensureLoaded();
  const now = Date.now();
  let total = 0;
  for (const r of reservations.values()) {
    if (r.eventId === eventId && r.seriesId === seriesId && (pool === "both" || poolOf(r) === pool) && isActive(r, now) && (givenBy === Infinity || Date.parse(r.createdAt) <= givenBy)) {
      total += seatsOf(r);
    }
  }
  return total;
}

/** The longest a hold and one payment page begun while it was fresh can last. */
export const HELD_ORDER_MS = RESERVATION_TTL_MS + (CHECKOUT_EXPIRES_MIN_S + CHECKOUT_EXPIRES_SKEW_S) * 1000 + SEATED_HOLD_GRACE_MS;

const ASK_AT_ONCE = 5;
/** Stripe gives up telling us of a payment after three days. */
export const UNANSWERED_KEEP_MS = 3 * 24 * 60 * 60_000;

/** A general hold whose payment page ran out by time, and nobody has said whether it was paid: the news may only be late. */
function unanswered(r: Reservation, now: number): boolean {
  return hasPage(r) && !r.checkout!.paid && expiryMs(r) <= now && expiryMs(r) + UNANSWERED_KEEP_MS > now;
}

/**
 * Resale holds that may still end in a sale: the seats they need, when the last can have ended
 * (epoch ms), and each by itself. `givenBy`: only those given by then.
 */
export function holdsOnReturns(eventId: string, seriesId: string, only: { givenBy?: number } = {}): { seats: number; until: number; holds: Array<{ at: number; seats: number }> } {
  ensureLoaded();
  const now = Date.now();
  const holds: Array<{ at: number; seats: number }> = [];
  let seats = 0, until = now;
  for (const r of reservations.values()) {
    if (poolOf(r) !== "resale" || r.eventId !== eventId || r.seriesId !== seriesId || seatsOf(r) === 0) continue;
    if (only.givenBy !== undefined && Date.parse(r.createdAt) > only.givenBy) continue;
    if (!isActive(r, now)) continue;
    // Its page is over: it ends when Stripe answers, or when the paid order is done.
    const late = expiryMs(r) <= now;
    seats += seatsOf(r);
    holds.push({ at: Date.parse(r.createdAt), seats: seatsOf(r) });
    until = Math.max(until, late ? now + RESERVATION_TTL_MS : expiryMs(r), Date.parse(r.createdAt) + HELD_ORDER_MS);
  }
  return { seats, until, holds };
}

/** Ask Stripe about payment pages that ran out with no word (here, or anywhere): one that was never paid lets go. */
export async function askUnanswered(ask: (c: HoldCheckout) => Promise<SessionExpiry>, only?: { eventId: string; seriesId: string }): Promise<void> {
  ensureLoaded();
  const now = Date.now();
  const late = new Map<string, Reservation[]>();
  for (const r of reservations.values()) {
    if ((only && (r.eventId !== only.eventId || r.seriesId !== only.seriesId)) || !unanswered(r, now)) continue;
    const account = r.checkout!.account;
    late.set(account, [...(late.get(account) ?? []), r]);
  }
  // A seller may be waiting: a few at a time, and no more of an account once Stripe answers none of them.
  // By account: one organiser's that Stripe refuses must not keep every other's from being asked about.
  const accounts = [...late.values()];
  const worker = async (): Promise<void> => {
    for (let mine = accounts.shift(); mine; mine = accounts.shift()) {
      for (let i = 0; i < mine.length; i += ASK_AT_ONCE) {
        const said = await Promise.all(mine.slice(i, i + ASK_AT_ONCE).map((r) => closeOnce(r, "lapsed", ask)));
        if (said.every((s) => s === "error")) break;
      }
    }
  };
  await Promise.all(Array.from({ length: ASK_AT_ONCE }, worker));
}

/** Pages that belong to no hold and could not be closed: still payable, so tried again. Memory only; each dies by itself within the hour. */
const orphans = new Map<string, HoldCheckout>();

export function noteOrphanPage(c: HoldCheckout): void {
  console.error(`[reservations] ${c.sessionId} has no hold and could not be closed: it will be tried again`);
  orphans.set(c.sessionId, c);
}

/** Every minute: pages nobody has answered for, anywhere, and pages that belong to no hold. */
export async function tidyPages(expire: (c: HoldCheckout) => Promise<SessionExpiry>): Promise<void> {
  for (const c of [...orphans.values()].slice(0, ASK_AT_ONCE)) {
    orphans.delete(c.sessionId);
    // Past its time it can no longer be paid. One that could not be closed goes to the back.
    if (Date.parse(c.expiresAt) > Date.now() && (await expire(c)) === "error") orphans.set(c.sessionId, c);
  }
  await askUnanswered(expire);
}

/** Stripe says this session is paid: its ticket stays its buyer's however late the rest is. `minting`: fulfilment has it now. Synchronous. */
export function markPaid(sessionId: string, minting = false): void {
  ensureLoaded();
  for (const r of reservations.values()) {
    if (r.checkout?.sessionId !== sessionId) continue;
    if (!hasPage(r) || (r.checkout.paid && (!minting || r.checkout.paid.minting))) return;
    r.checkout = { ...r.checkout, paid: { at: new Date().toISOString(), ...(minting ? { minting: true as const } : {}) } };
    persist(r);
    return;
  }
}

/** A paid session is over, whatever became of it: a general hold it did not use up is let go. */
export function endPaid(sessionId: string): void {
  ensureLoaded();
  for (const r of reservations.values()) {
    if (r.checkout?.sessionId !== sessionId) continue;
    if (hasPage(r)) {
      endHold(r, "not-minted");
      persist(r);
    }
    return;
  }
}

/** Whether this hold still keeps its tickets. */
export function isHeld(id: string): boolean {
  ensureLoaded();
  const r = reservations.get(id);
  return !!r && isActive(r, Date.now());
}

/** Seats of others' holds on the same stock given before this one; with none, every seat held. Who came first keeps their claim on what is left. */
export function heldBefore(eventId: string, seriesId: string, pool: Pool, holdId?: string): number {
  ensureLoaded();
  const now = Date.now(), mine = holdId ? reservations.get(holdId) : undefined;
  let total = 0;
  // In the map in the order they were given: two in one millisecond still have an order.
  for (const r of reservations.values()) {
    if (mine && r.id === mine.id) break;
    if (r.eventId === eventId && r.seriesId === seriesId && poolOf(r) === pool && isActive(r, now)) total += seatsOf(r);
  }
  return total;
}

/**
 * Seats of a seated series the server would refuse that the chain may not show yet,
 * ascending (the live holds route, docs/SEATING.md "Buyer experience"): every active
 * hold's seats, plus the seats of holds consumed (paid, minted) in the last
 * RESERVATION_TTL_MS, so a buyer's map reading a public RPC replica that has not
 * caught up with the mint still sees them taken. Seats only: never a hold's expiry,
 * id, client key or address.
 */
export function heldSeatsFor(eventId: string, seriesId: string): number[] {
  ensureLoaded();
  const now = Date.now();
  const out = new Set<number>(relayHeldSeats(eventId, seriesId, now));
  for (const r of reservations.values()) {
    if (r.eventId !== eventId || r.seriesId !== seriesId || !r.seats) continue;
    if (seatsOffSale(r, now)) for (const k of r.seats) out.add(k);
  }
  return [...out].sort((a, b) => a - b);
}

// ── Seats a relayed seat move is aiming at (S6) ─────────────────────────────

/**
 * How long the seats an organiser's move is aiming at stay off sale (S6 consult,
 * Fable 2026-11-04). A move and a buyer both reading the seat's bit clear would end
 * with the buyer paid and their mint refused (SeatTaken) - a full refund. So the relay
 * takes the target seats here, under the series lock, refused if any is already in a
 * buyer's hold or paid in the last few minutes; a hold check then refuses them. They
 * stay off sale for the whole window even after the move lands, as a paid hold's
 * seats do, so a reserve reading a replica that has not seen the move yet cannot sell
 * them. Memory only: a restart costs at most one refundable race.
 */
export const RELAY_SEAT_HOLD_MS = 3 * 60_000;
/** series key -> seat -> until (epoch ms). */
const relaySeats = new Map<string, Map<number, number>>();

function relayHeldSeats(eventId: string, seriesId: string, now: number): number[] {
  const key = `${eventId}\u0000${seriesId}`;
  const m = relaySeats.get(key);
  if (!m) return [];
  for (const [k, until] of m) if (until <= now) m.delete(k);
  if (m.size === 0) relaySeats.delete(key);
  return [...m.keys()];
}

export type RelaySeatClaim = { ok: true; release(): void } | { ok: false; conflicts: number[] };

/**
 * Take `seats` for a relayed move: refused, naming them, if any is off sale (a live
 * hold, a recent sale, another move in flight). `release` gives back only what this
 * claim still holds - call it when the move certainly did not land.
 */
export function claimRelaySeats(eventId: string, seriesId: string, seats: readonly number[]): Promise<RelaySeatClaim> {
  ensureLoaded();
  return withSeriesLock(eventId, seriesId, () => {
    const now = Date.now();
    const wanted = new Set(seats);
    const conflicts = new Set(relayHeldSeats(eventId, seriesId, now).filter((k) => wanted.has(k)));
    for (const r of reservations.values()) {
      if (r.eventId !== eventId || r.seriesId !== seriesId || !r.seats || !seatsOffSale(r, now)) continue;
      for (const k of r.seats) if (wanted.has(k)) conflicts.add(k);
    }
    if (conflicts.size) return { ok: false as const, conflicts: [...conflicts].sort((a, b) => a - b) };
    const key = `${eventId}\u0000${seriesId}`;
    const m = relaySeats.get(key) ?? new Map<number, number>();
    relaySeats.set(key, m);
    const until = now + RELAY_SEAT_HOLD_MS;
    for (const k of wanted) m.set(k, until);
    return {
      ok: true as const,
      release: () => {
        for (const k of wanted) if (m.get(k) === until) m.delete(k);
        if (m.size === 0 && relaySeats.get(key) === m) relaySeats.delete(key);
      },
    };
  });
}

/**
 * A seated hold's seats are off sale: it is live, or it was paid in the last
 * RESERVATION_TTL_MS - a mint the chain may not show yet, or one still unresolved
 * (#994), which may land. The map and the hold check share this one rule.
 */
function seatsOffSale(r: Reservation, now: number): boolean {
  return isActive(r, now) || (!!r.consumedAt && Date.parse(r.consumedAt) + RESERVATION_TTL_MS > now);
}

/**
 * `heldFor`, plus when the last of those holds runs out (epoch ms, null when none).
 * A ledger2 capacity cut below sold + held is refused (`lib/event/ledger2-relay.ts`),
 * and the organiser is told the time it can try again.
 */
export function holdsFor(eventId: string, seriesId: string, pool: Pool): { held: number; expiresBy: number | null } {
  ensureLoaded();
  const now = Date.now();
  let held = 0;
  let expiresBy: number | null = null;
  for (const r of reservations.values()) {
    if (r.eventId === eventId && r.seriesId === seriesId && poolOf(r) === pool && isActive(r, now)) {
      held += seatsOf(r);
      // Past its page's time it ends when Stripe answers, which is asked every minute.
      const t = Math.max(expiryMs(r), now + RESERVATION_GC_INTERVAL_MS);
      if (expiresBy === null || t > expiresBy) expiresBy = t;
    }
  }
  return { held, expiresBy };
}

/**
 * Seats currently held by one address AT ONE EVENT: `firm`, those nobody else can have,
 * and `all`, with those on a payment page past their ten minutes. The first is the
 * cap; the second bounds how many pages one address can leave behind for others to close.
 *
 * The event filter is the fix in #223. This counted every active hold for the
 * address platform-wide, so seats held at tonight's gig silently consumed the
 * allowance at an unrelated event — while the comment on the check claimed it
 * was already event-scoped. Post-#218 a venue, office or campus is a single /64
 * bucket, so that cross-event interference landed on exactly the shared
 * networks most likely to have several genuine buyers behind them.
 */
export function heldSeatsByIp(ip: string, eventId: string): { firm: number; all: number } {
  ensureLoaded();
  const now = Date.now();
  let firm = 0, all = 0;
  for (const r of byIp.get(ip) ?? NONE) {
    if (r.ip !== ip || r.eventId !== eventId || !isActive(r, now)) continue;
    all += r.quantity;
    if (r.seats || firmUntil(r) > now) firm += r.quantity;
  }
  return { firm, all };
}

/** `all` may be this many times the cap. */
const LEFT_BEHIND = 3;
const overIpCap = (ip: string | undefined, eventId: string, quantity: number, cap: number): boolean => {
  if (!ip) return false;
  const held = heldSeatsByIp(ip, eventId);
  return held.firm + quantity > cap || held.all + quantity > LEFT_BEHIND * cap;
};

export interface ReserveResult {
  ok: true;
  reservation: Reservation;
  /** True when an existing same-clientKey + same-qty hold was returned as-is
   *  (TTL preserved, no fresh allocation). */
  reused?: boolean;
}
export interface ReserveError {
  ok: false;
  /** SupplyUnknown: the supplier could not say (a chain read too old or failed) - paused, never "sold out". */
  error: "InsufficientSeats" | "InvalidQuantity" | "IpCapExceeded" | "SupplyUnknown";
  /** Effective remaining = canonical - heldByOthers. May be 0 even when
   *  `physicalAvailable` > 0 (held by other browsers). */
  available?: number;
  /** Physical remaining ignoring all holds (totalSupply - claimed). Lets
   *  the frontend distinguish "sold out" from "held by another buyer". */
  physicalAvailable?: number;
}

/**
 * Reserve N seats for a series. Atomic per-series: two concurrent /reserve
 * calls won't both succeed if only one seat remains.
 *
 * @param availableSupplier — async function that returns the current
 *   `available` count from the chain (the route passes a closure over the shared
 *   read in `lib/chain/sale-supply.ts`), or null when it cannot say: the hold is
 *   then refused as SupplyUnknown. It runs inside the series lock, so it must
 *   answer fast; that shared read does, a live RPC call per hold did not. A function is
 *   called with no await before the hold is made: for stock counted in memory.
 * @param replaceReservationId — optional ID of a prior reservation to release
 *   atomically before allocating the new one. Lets clients change quantity
 *   without racing themselves: the released seats are visible to the
 *   `heldFor()` calculation below (within the same mutex turn), so the buyer
 *   never blocks themselves out. Passing an unknown / already-released ID is
 *   a no-op.
 */
export async function reserve(
  eventId: string,
  seriesId: string,
  quantity: number,
  availableSupplier: () => Promise<number | null | (() => number)>,
  perIpSeatCap: number | (() => number),
  replaceReservationId?: string,
  clientKey?: string,
  ip?: string,
  pages?: {
    /** The stock `availableSupplier` counts, and the only holds counted against it. Without `pages`: the organiser's own. */
    pool: Pool;
    /** Closes a payment page at Stripe: a hold that has one open is never let go before it. */
    expireSession(c: HoldCheckout): Promise<SessionExpiry>;
  },
): Promise<ReserveResult | ReserveError> {
  ensureLoaded();
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > RESERVATION_MAX_QTY) {
    return { ok: false, error: "InvalidQuantity" };
  }

  const pool = pages?.pool ?? "own";
  const here = (r: Reservation): boolean => r.eventId === eventId && r.seriesId === seriesId && poolOf(r) === pool;

  // Stripe is asked OUTSIDE the lock: every other buyer of this ticket type would wait for it.
  const giveUpAt = performance.now() + RECLAIM_MS;
  for (;;) {
    const out = await withSeriesLock(eventId, seriesId, allocate);
    if ("ok" in out) return out;
    const left = giveUpAt - performance.now();
    if (!pages || left <= 0) return { ok: false, error: "SupplyUnknown" };
    const said = await Promise.all(out.close.map((r) => within(closeOnce(r, out.mine ? "replaced" : "reclaimed", pages.expireSession), left)));
    said.forEach((s, i) => { if (s === "error") noAnswer.set(out.close[i]!.checkout?.sessionId ?? "", performance.now() + ASK_AGAIN_MS); });
    if (out.mine && said.includes("error")) return { ok: false, error: "SupplyUnknown" };
  }

  /** `close`: pages to close at Stripe first, this buyer's own or others', then ask again. */
  async function allocate(): Promise<ReserveResult | ReserveError | { close: Reservation[]; mine: boolean }> {
    // Holds this call ends: written on EVERY way out, before any new hold.
    const ended: Reservation[] = [];
    // This buyer's holds with a payment page open. The same order again gets its hold back while nobody else
    // could have it; otherwise the page is closed at Stripe first. One that turns out paid stays, and the loops below pass it by.
    const own = [...(clientKey ? byClient.get(clientKey) ?? NONE : NONE), ...(replaceReservationId ? [reservations.get(replaceReservationId)] : [])];
    const paying = [...new Set(own)].filter((r): r is Reservation => !!r && here(r) && hasPage(r) && !r.checkout!.paid);
    if (paying.length) {
      const same = replaceReservationId ? undefined : paying.find((r) => r.quantity === quantity && canPayAgain(r) && firmUntil(r) > Date.now());
      return same ? { ok: true, reservation: same, reused: true } : { close: paying, mine: true };
    }
    if (replaceReservationId) {
      const prior = reservations.get(replaceReservationId);
      if (prior && here(prior) && !prior.consumedAt && !hasPage(prior)) {
        if (isActive(prior, Date.now())) prior.expiresAt = new Date().toISOString();
        ended.push(prior);
      }
    }
    // Return-existing path: when the caller is the same browser (clientKey
    // match) AND wants the same quantity AND `replaceReservationId` was NOT
    // passed, return the existing hold UNCHANGED. This preserves the TTL
    // across tab close/reopen and refresh — the timer keeps decreasing
    // instead of restarting at 10 min, so a buyer can't extend a lock by
    // closing and reopening the page. Active hold = not consumed and not
    // yet expired.
    if (clientKey && !replaceReservationId) {
      const now = Date.now();
      let existing: Reservation | undefined;
      for (const r of byClient.get(clientKey) ?? NONE) {
        if (
          here(r) &&
          r.clientKey === clientKey &&
          !r.consumedAt &&
          expiryMs(r) > now &&
          firmUntil(r) > now &&
          !hasPage(r) &&
          canPayAgain(r) &&
          r.quantity === quantity
        ) {
          if (!existing || new Date(r.createdAt).getTime() > new Date(existing.createdAt).getTime()) {
            existing = r;
          }
        }
      }
      if (existing) {
        return { ok: true, reservation: existing, reused: true };
      }
    }
    // ClientKey dedup: the canonical guard against a single buyer holding
    // multiple seats across tab close/reopen, refresh, or sessionStorage
    // loss. `replaceReservationId` only catches same-tab continuations;
    // when the client lost track of the prior id (different tab, cleared
    // sessionStorage), this loop releases all of their stale holds before
    // we allocate the new one. Inside the per-series mutex, so atomic.
    if (clientKey) {
      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      for (const r of byClient.get(clientKey) ?? NONE) {
        if (
          here(r) &&
          r.clientKey === clientKey &&
          !r.consumedAt &&
          !hasPage(r) &&
          expiryMs(r) > nowMs
        ) {
          r.expiresAt = nowIso;
          ended.push(r);
        }
      }
    }
    const supplied = await availableSupplier();
    const canonicalAvailable = typeof supplied === "function" ? supplied() : supplied;
    if (canonicalAvailable === null) {
      persist(...ended);
      return { ok: false, error: "SupplyUnknown" };
    }
    const ipCap = typeof perIpSeatCap === "function" ? perIpSeatCap() : perIpSeatCap;
    const unheld = canonicalAvailable - heldFor(eventId, seriesId, pool);
    const realAvailable = Math.max(0, unheld);
    if (quantity > realAvailable) {
      persist(...ended);
      // Tickets left on a payment page past their ten minutes, oldest first: their pages are closed only if that is enough.
      const soft = softHolds(eventId, seriesId, pool);
      if (pages && unheld + soft.reduce((n, r) => n + seatsOf(r), 0) >= quantity) {
        if (overIpCap(ip, eventId, quantity, ipCap)) return { ok: false, error: "IpCapExceeded" };
        const close: Reservation[] = [];
        let short = quantity - unheld;
        for (const r of soft) {
          if (short <= 0 || close.length === RECLAIM_AT_ONCE) break;
          if (performance.now() < (noAnswer.get(r.checkout!.sessionId) ?? 0)) continue;
          close.push(r);
          short -= seatsOf(r);
        }
        // Some may be free, and Stripe cannot say: not "sold out".
        return close.length ? { close, mine: false } : { ok: false, error: "SupplyUnknown" };
      }
      return {
        ok: false,
        error: "InsufficientSeats",
        available: realAvailable,
        physicalAvailable: canonicalAvailable,
      };
    }
    // Per-IP cap — checked AFTER the replace/clientKey-dedup loops above, so a
    // buyer changing quantity isn't double-counted (their prior hold is already
    // marked expired). Counts every series of THIS event, so a flood can't be
    // spread across tiers, and no other event, so an unrelated hold can't
    // consume this event's allowance.
    //
    // INVARIANT — DO NOT ADD AN `await` BETWEEN THIS CHECK AND THE `insert` BELOW.
    // The per-series mutex does not protect this: the count spans series, so a
    // concurrent reserve on a DIFFERENT series of the same event holds a
    // different lock. What makes the check-then-insert atomic is that it is one
    // synchronous stretch under Node's run-to-completion. `perIpSeatCap` is
    // passed in already computed, or as a SYNCHRONOUS function (the type refuses a
    // Promise), for exactly this reason — deriving it here with I/O would
    // silently reopen the race.
    if (overIpCap(ip, eventId, quantity, ipCap)) {
      persist(...ended);
      return { ok: false, error: "IpCapExceeded" };
    }
    const now = new Date();
    const expires = new Date(now.getTime() + RESERVATION_TTL_MS);
    const r: Reservation = {
      id: randomUUID(),
      eventId,
      seriesId,
      quantity,
      createdAt: now.toISOString(),
      expiresAt: expires.toISOString(),
      ...(clientKey ? { clientKey } : {}),
      ...(ip ? { ip } : {}),
      ...(pool === "resale" ? { pool } : {}),
    };
    insert(r, "general");
    persist(...ended, r);
    return { ok: true, reservation: r };
  }
}

/** A buyer waits this long, at most, for others' abandoned pages to be closed. */
const RECLAIM_MS = 6_000;
const RECLAIM_AT_ONCE = 10;
/** Pages Stripe gave no answer about: not asked again for a few seconds, or every buyer would wait on the same ones. */
const ASK_AGAIN_MS = 5_000;
const noAnswer = new Map<string, number>();

/** Holds with a payment page, past their ten minutes and not known to be paid, oldest first. */
function softHolds(eventId: string, seriesId: string, pool: Pool): Reservation[] {
  const now = Date.now(), t = performance.now();
  for (const [id, until] of noAnswer) if (until <= t) noAnswer.delete(id);
  return [...reservations.values()].filter((r) =>
    r.eventId === eventId && r.seriesId === seriesId && poolOf(r) === pool && hasPage(r) && !r.checkout!.paid && firmUntil(r) <= now && isActive(r, now) && seatsOf(r) > 0);
}

/** What it said by then, or "error". The closing itself carries on, and ends the hold when it lands. */
async function within(p: Promise<ClosedAs>, ms: number): Promise<ClosedAs> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<ClosedAs>((r) => (timer = setTimeout(r, ms, "error")));
  try {
    return await Promise.race([p, late]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Best-effort release. Idempotent — releasing an unknown / already-released
 * / already-consumed reservation is not an error. A hold with a payment page open
 * goes through `releasePayingHold`.
 */
export function release(reservationId: string): void {
  ensureLoaded();
  const r = reservations.get(reservationId);
  if (!r || r.consumedAt) return;
  // Mark expired by setting expiresAt to now — keeps the entry around for
  // GC sweep + audit, but heldFor() ignores it immediately.
  r.expiresAt = new Date().toISOString();
  persist(r);
}

/**
 * Consume a reservation as part of a successful claim. The webhook calls this
 * once it's confirmed the Stripe payment landed and the ticket is being
 * issued. Returns the reservation if it was consumed, null otherwise.
 *
 * Lenient: a reservation is consumed even if it's expired by a few seconds —
 * we don't want a slow webhook to block a paid claim. If the reservation is
 * truly stale (consumed already, or unknown), we return null and the caller
 * falls back to the regular availability check.
 */
export function consume(reservationId: string, sessionId?: string): Reservation | null {
  ensureLoaded();
  const r = reservations.get(reservationId);
  if (!r || r.consumedAt || !paidBy(r, sessionId)) return null;
  r.consumedAt = new Date().toISOString();
  persist(r);
  return r;
}

/** Read-only fetch — no side effects. */
export function getReservation(id: string): Reservation | null {
  ensureLoaded();
  const r = reservations.get(id);
  if (!r) return null;
  return { ...r };
}

// ---------------------------------------------------------------------------
// Allocated seating (docs/SEATING.md "Selling a seat"; Fable S4 consult)
//
// A seated hold names seats, and it is bound to at most ONE payable Stripe session at
// a time. It is never released while that session can still be paid: it is closed at
// Stripe first, or the hold stays (and a session Stripe says is complete is a sale).
// ---------------------------------------------------------------------------

/** What closing a hold's session at Stripe said. */
export type SessionExpiry = "expired" | "complete" | "error";

export type SeatVerify =
  | { ok: true; remaining: number; seats: SeatedHoldSeat[] }
  | { ok: false; status: 409 | 503; error: string; conflicts?: number[] };

export type SeatedReserveResult =
  | { ok: true; reservation: Reservation; reused?: boolean }
  | { ok: false; status: 400 | 409 | 429 | 503; error: string; conflicts?: number[]; available?: number };

export const SEAT_SALES_PAUSED = "Seat sales are paused for a moment. Please try again shortly.";
export const SEATS_GONE = "Some of these seats have just been taken. Choose others.";
export const SEATS_PAID = "These seats have been paid for. Your tickets are on the way by email.";

const sessionOpen = (r: Reservation, now: number): boolean =>
  !!r.checkout && Date.parse(r.checkout.expiresAt) > now;

const canPayAgain = (r: Reservation): boolean => (r.checkout?.sessions ?? 0) < MAX_SESSIONS_PER_HOLD;

const sameSeats = (a: readonly number[], b: readonly number[]): boolean =>
  a.length === b.length && a.every((k, i) => k === b[i]);

/** End a hold. Every caller has closed its session at Stripe, or it had none open. */
function endHold(r: Reservation, by: NonNullable<Reservation["releasedBy"]>): void {
  const now = new Date().toISOString();
  delete r.fulfilling;
  r.expiresAt = now;
  r.releasedBy = by;
  if (r.checkout?.paid) {
    const { paid: _over, ...rest } = r.checkout;
    r.checkout = rest;
  }
  if (r.checkout && Date.parse(r.checkout.expiresAt) > Date.parse(now)) r.checkout = { ...r.checkout, expiresAt: now };
}

/**
 * Close a hold's open session at Stripe, then end the hold. "kept": it is paid (Stripe
 * says complete, or fulfilment has it). "error": Stripe unreachable, or a newer session
 * was bound while we asked - either way something may still pay, so nothing is released.
 */
async function closeThenEnd(
  r: Reservation,
  by: NonNullable<Reservation["releasedBy"]>,
  expire: (c: HoldCheckout) => Promise<SessionExpiry>,
): Promise<ClosedAs> {
  if (r.consumedAt || r.fulfilling || r.checkout?.paid) return "kept";
  // A general hold's page may have been paid before it ran out, and the news be late.
  if (sessionOpen(r, Date.now()) || hasPage(r)) {
    const closing = r.checkout!;
    const verdict = await expire(closing);
    if (verdict === "error") return "error";
    if (verdict === "complete") {
      markPaid(closing.sessionId);
      return "kept";
    }
    if (r.checkout?.sessionId !== closing.sessionId) return "error";
  }
  if (r.consumedAt || r.fulfilling || r.checkout?.paid) return "kept";
  if (!r.releasedBy) {
    endHold(r, by);
    persist(r);
  }
  return "ended";
}

type ClosedAs = "ended" | "kept" | "error";
/** By session: however many are waiting for a page to be closed, Stripe is asked once. */
const closing = new Map<string, Promise<ClosedAs>>();

function closeOnce(r: Reservation, by: NonNullable<Reservation["releasedBy"]>, expire: (c: HoldCheckout) => Promise<SessionExpiry>): Promise<ClosedAs> {
  const id = r.checkout?.sessionId;
  if (!id) return closeThenEnd(r, by, expire);
  let p = closing.get(id);
  if (!p) closing.set(id, (p = closeThenEnd(r, by, expire).finally(() => closing.delete(id))));
  return p;
}

/**
 * Hold seats. Under the series lock: this browser's hold on exactly these seats comes
 * back unchanged (its clock and checkout kept) while checkout would still take it -
 * prices pinned, under its session cap, `reusable` (the feed's prices and fees still its
 * own); a buyer told to hold again gets a fresh one. Otherwise this browser's other holds on
 * the series end first (an open checkout closed at Stripe before its seats return);
 * then `verify` (the plan, the chain and our own sales, `lib/seating/seat-check.ts`),
 * then - synchronously to the insert - nobody else's live hold names a seat, the count
 * fits `remaining` less what is held, and the per-IP cap.
 */
export async function reserveSeats(a: {
  eventId: string;
  seriesId: string;
  /** Ascending, each once (`parseSeatedReserve`). */
  seats: number[];
  planDigest: string;
  perIpSeatCap: number | (() => number);
  replaceReservationId?: string;
  clientKey?: string;
  ip?: string;
  /** Recorded on the hold (`Reservation.feeKey`). */
  feeKey?: string;
  /** Whether this browser's hold on the same seats may come back as it is. */
  reusable?(r: Reservation): boolean;
  verify(): Promise<SeatVerify>;
  expireSession(c: HoldCheckout): Promise<SessionExpiry>;
}): Promise<SeatedReserveResult> {
  ensureLoaded();
  if (seatedPaused()) return { ok: false, status: 503, error: SEAT_SALES_PAUSED };
  if (a.seats.length < 1 || !validSeats(a.seats, a.seats.length) || !DIGEST_RE.test(a.planDigest)) {
    return { ok: false, status: 400, error: "Invalid seats" };
  }
  const { eventId, seriesId } = a;
  const here = (r: Reservation) => r.eventId === eventId && r.seriesId === seriesId;

  return withSeriesLock(eventId, seriesId, async () => {
    const now = Date.now();
    if (a.clientKey && !a.replaceReservationId) {
      for (const r of reservations.values()) {
        if (here(r) && r.clientKey === a.clientKey && r.seats && r.planDigest === a.planDigest && !r.fulfilling &&
            sameSeats(r.seats, a.seats) && isActive(r, now) && r.seatInfo &&
            (r.checkout?.sessions ?? 0) < MAX_SESSIONS_PER_HOLD && (a.reusable?.(r) ?? true)) {
          return { ok: true, reservation: { ...r }, reused: true };
        }
      }
    }

    const own = [...reservations.values()].filter((r) => here(r) && isActive(r, now) && !r.fulfilling &&
      (r.id === a.replaceReservationId || (!!a.clientKey && r.clientKey === a.clientKey)));
    let paidForThese = false;
    for (const r of own) {
      // A paid one ("kept") stands as its own order, its seats with it.
      const out = await closeThenEnd(r, "replaced", a.expireSession);
      if (out === "error") {
        persist(...own);
        return { ok: false, status: 503, error: "We couldn't let go of your other seats just now. Try again in a moment." };
      }
      if (out === "kept" && r.seats && sameSeats(r.seats, a.seats)) paidForThese = true;
    }
    persist(...own);
    // This browser just paid for exactly these (another tab): say so, not "taken".
    if (paidForThese) return { ok: false, status: 409, error: SEATS_PAID };

    const v = await a.verify();
    if (!v.ok) return v;
    if (v.seats.length !== a.seats.length) return { ok: false, status: 503, error: SEAT_SALES_PAUSED };

    // INVARIANT: synchronous from here to the insert (see the per-IP note in `reserve`).
    const t = Date.now();
    const wanted = new Set(a.seats);
    const conflicts = new Set<number>(relayHeldSeats(eventId, seriesId, t).filter((k) => wanted.has(k)));
    for (const r of reservations.values()) {
      if (!here(r) || !r.seats || !seatsOffSale(r, t)) continue;
      for (const k of r.seats) if (wanted.has(k)) conflicts.add(k);
    }
    if (conflicts.size) return { ok: false, status: 409, error: SEATS_GONE, conflicts: [...conflicts].sort((x, y) => x - y) };
    const available = Math.max(0, v.remaining - heldFor(eventId, seriesId, "own"));
    if (a.seats.length > available) {
      return { ok: false, status: 409, error: available === 0 ? "Sold out" : `Only ${available} seats can be sold now`, available };
    }
    const ipCap = typeof a.perIpSeatCap === "function" ? a.perIpSeatCap() : a.perIpSeatCap;
    if (overIpCap(a.ip, eventId, a.seats.length, ipCap)) {
      return {
        ok: false,
        status: 429,
        error: "Too many seats are already being held from your network. Complete a pending purchase, or try again in a few minutes.",
      };
    }
    const created = new Date(t);
    const r: Reservation = {
      id: randomUUID(),
      eventId,
      seriesId,
      quantity: a.seats.length,
      createdAt: created.toISOString(),
      expiresAt: new Date(t + RESERVATION_TTL_MS).toISOString(),
      ...(a.clientKey ? { clientKey: a.clientKey } : {}),
      ...(a.ip ? { ip: a.ip } : {}),
      seats: [...a.seats],
      planDigest: a.planDigest,
      seatInfo: v.seats.map((s) => ({ ...s })),
      ...(a.feeKey ? { feeKey: a.feeKey } : {}),
    };
    insert(r, "seated");
    persist(r);
    return { ok: true, reservation: { ...r } };
  });
}

/** Whether any resale hold here has its payment page open: only those can be trimmed. */
export function anyPaying(eventId: string, seriesId: string): boolean {
  ensureLoaded();
  const now = Date.now();
  for (const r of reservations.values()) if (r.eventId === eventId && r.seriesId === seriesId && poolOf(r) === "resale" && isActive(r, now) && sessionOpen(r, now)) return true;
  return false;
}

/**
 * Fewer tickets up for resale than resale holds: the newest that no longer fit end, their payment page closed at
 * Stripe first. One without a page open is left: checkout looks at the stock again (lib/resale/checkout.ts).
 * One that turns out paid keeps its ticket, so the next newest goes instead. Returns how many were ended.
 *
 * NOT under the series lock: every other buyer would wait for Stripe. Who goes is worked out in one
 * synchronous step, and `closeThenEnd` looks at the hold again after Stripe answers.
 */
export async function trimHolds(eventId: string, seriesId: string, stock: () => number, expireSession: (c: HoldCheckout) => Promise<SessionExpiry>): Promise<number> {
  ensureLoaded();
  // By page, not by hold: one may get a new page while its old one is being closed.
  const asked = new Set<string>(), paid = new Set<string>();
  let ended = 0;
  for (;;) {
    const now = Date.now();
    let over = heldFor(eventId, seriesId, "resale") - stock();
    const go: Reservation[] = [];
    const newestFirst = [...reservations.values()].filter((r) => r.eventId === eventId && r.seriesId === seriesId && poolOf(r) === "resale" && isActive(r, now) && seatsOf(r) > 0).reverse();
    for (const r of newestFirst) {
      if (over <= 0) break;
      // Its ticket stays its buyer's: somebody else has to go.
      if (paid.has(r.id) || r.checkout?.paid) continue;
      over -= seatsOf(r);
      if (sessionOpen(r, now) && !asked.has(r.checkout!.sessionId)) go.push(r);
    }
    if (go.length === 0) return ended;
    await Promise.all(go.map(async (r) => {
      asked.add(r.checkout!.sessionId);
      const out = await closeOnce(r, "no-ticket", expireSession);
      if (out === "kept") paid.add(r.id);
      if (out === "ended") ended++;
    }));
  }
}

/** `paid`: what is left is paid for. `silent`: Stripe gave no answer. `unknown`: the stock cannot be read. */
export type Freed = "fits" | "paid" | "silent" | "unknown";

/**
 * A seller is at the door with a ticket that resale holds need: end holds until the rest fit in `stock`, those
 * nobody has paid on. First those with no payment page (or anybody could keep a seller out for nothing, ten
 * minutes at a time), then pages past their ten minutes, then the others, the newest first in each. Where even
 * all of them would not do, none is ended: somebody has paid.
 */
export async function freeForDoor(eventId: string, seriesId: string, stock: () => number | null, expireSession: (c: HoldCheckout) => Promise<SessionExpiry>): Promise<Freed> {
  ensureLoaded();
  const paid = new Set<string>(), silent = new Set<string>();
  const seats = (rs: Reservation[]): number => rs.reduce((n, r) => n + seatsOf(r), 0);
  for (;;) {
    const have = stock();
    if (have === null) return "unknown";
    const now = Date.now();
    const held = [...reservations.values()].filter((r) => r.eventId === eventId && r.seriesId === seriesId && poolOf(r) === "resale" && isActive(r, now) && seatsOf(r) > 0);
    let over = seats(held) - have;
    if (over <= 0) return "fits";
    const may = held.filter((r) => !r.checkout?.paid && !paid.has(r.id) && !silent.has(r.id));
    if (seats(may) < over) return silent.size > 0 ? "silent" : "paid";
    const rank = (r: Reservation): number => (!hasPage(r) ? 0 : firmUntil(r) <= now ? 1 : 2);
    const close: Reservation[] = [];
    for (const r of may.reverse().sort((a, b) => rank(a) - rank(b))) {
      if (over <= 0) break;
      over -= seatsOf(r);
      if (hasPage(r)) close.push(r);
      else {
        endHold(r, "no-ticket");
        persist(r);
      }
    }
    const said = await Promise.all(close.map(async (r) => {
      const as = await closeOnce(r, "no-ticket", expireSession);
      if (as === "kept") paid.add(r.id);
      if (as === "error") silent.add(r.id);
      return as;
    }));
    // Not on to the next page: that buyer would lose theirs only because Stripe did not answer for another's.
    if (said.length > 0 && said.every((s) => s === "error")) return "silent";
  }
}

/**
 * Bind a new Stripe session to a hold, in one synchronous step: only while the
 * hold is live, unpaid, and still bound to `prevSessionId` (the session the caller closed
 * at Stripe, or null for the first). Its clock then runs to the session's expiry plus
 * SEATED_HOLD_GRACE_MS. False: the caller closes the new session at Stripe.
 */
export function bindCheckout(
  id: string,
  prevSessionId: string | null,
  s: { sessionId: string; account: string; expiresAtMs: number },
): boolean {
  ensureLoaded();
  const r = reservations.get(id);
  const now = Date.now();
  if (!r || r.consumedAt || r.fulfilling || r.releasedBy || r.checkout?.paid || !isActive(r, now)) return false;
  if ((r.checkout?.sessionId ?? null) !== prevSessionId) return false;
  const sessions = (r.checkout?.sessions ?? 0) + 1;
  if (sessions > MAX_SESSIONS_PER_HOLD) return false;
  r.checkout = { sessionId: s.sessionId, account: s.account, expiresAt: new Date(s.expiresAtMs).toISOString(), sessions };
  r.expiresAt = new Date(Math.max(Date.parse(r.expiresAt), s.expiresAtMs + SEATED_HOLD_GRACE_MS)).toISOString();
  persist(r);
  return true;
}

export type SeatedClaim =
  | { ok: true; seats: number[]; planDigest: string; seatInfo?: SeatedHoldSeat[] }
  | { ok: false; reason: string };

/**
 * Fulfilment's claim on a seated hold for a paid session, synchronous (call it before
 * the first await). Only the hold this session was made from: same event and series,
 * seats and pin present, unpaid, and bound to THIS session - a session replaced by a
 * newer one refunds even if it was paid. A hold whose time ran out is still this
 * buyer's while nobody else holds or bought any of its seats (first paid wins; the
 * chain's SeatTaken stays the backstop). Claimed, it stays in force while it mints.
 */
export function claimSeatedHold(
  id: string,
  sessionId: string,
  eventId: string,
  seriesId: string,
  minted: ReadonlySet<number>,
): SeatedClaim {
  ensureLoaded();
  const r = reservations.get(id);
  if (!r) return { ok: false, reason: "the seat hold is gone" };
  if (r.eventId !== eventId || r.seriesId !== seriesId) return { ok: false, reason: "the seat hold is for another ticket type" };
  if (!r.seats || !r.planDigest) return { ok: false, reason: "the hold names no seats" };
  if (r.consumedAt) {
    // By this very payment, whose first run stopped or never learned what became of its mint: what it bought.
    return r.fulfilling?.sessionId === sessionId
      ? { ok: true, seats: [...r.seats], planDigest: r.planDigest, ...(r.seatInfo ? { seatInfo: r.seatInfo.map((s) => ({ ...s })) } : {}) }
      : { ok: false, reason: "the seat hold was already used" };
  }
  if (r.checkout?.sessionId !== sessionId) return { ok: false, reason: "the hold is not this payment's" };
  if (r.fulfilling && r.fulfilling.sessionId !== sessionId) return { ok: false, reason: "the hold is another payment's" };
  const now = Date.now();
  if (!isActive(r, now)) {
    const mine = new Set(r.seats);
    for (const o of reservations.values()) {
      if (o.id === r.id || o.eventId !== eventId || o.seriesId !== seriesId || !o.seats) continue;
      if ((isActive(o, now) || o.consumedAt) && o.seats.some((k) => mine.has(k))) {
        return { ok: false, reason: "the seats went to another buyer after the hold ran out" };
      }
    }
    if (r.seats.some((k) => minted.has(k))) return { ok: false, reason: "the seats were sold after the hold ran out" };
  }
  r.fulfilling = { sessionId, at: new Date(now).toISOString() };
  persist(r);
  return { ok: true, seats: [...r.seats], planDigest: r.planDigest, ...(r.seatInfo ? { seatInfo: r.seatInfo.map((s) => ({ ...s })) } : {}) };
}

/**
 * How fulfilment left a claimed hold. Minted, or unresolved (it may yet land: kept off
 * sale), consumes it; definitively not minted ends it, so the seats return at once.
 */
export function settleSeatedHold(id: string, sessionId: string, outcome: "minted" | "unresolved" | "not-minted"): void {
  ensureLoaded();
  const r = reservations.get(id);
  if (!r || r.consumedAt || r.fulfilling?.sessionId !== sessionId) return;
  if (outcome === "not-minted") endHold(r, "not-minted");
  else r.consumedAt = new Date().toISOString();
  persist(r);
}

/**
 * Checkout closed this hold's session at Stripe to open the next one. Stripe's expiry
 * event for it must not end the hold the buyer is paying with now; and until the next
 * session is bound the hold has none payable, so it runs a fresh hold's time at most - a
 * general one what is left of its ten minutes, or long enough for the next page to be made.
 */
export function markCheckoutClosed(id: string, sessionId: string): void {
  ensureLoaded();
  const r = reservations.get(id);
  // Ended while Stripe was asked: its tickets may be somebody else's by now, so it never comes back.
  if (!r?.checkout || r.checkout.sessionId !== sessionId || r.consumedAt || r.fulfilling || r.checkout.paid || r.releasedBy) return;
  const now = Date.now();
  r.checkout = { ...r.checkout, expiresAt: new Date(Math.min(Date.parse(r.checkout.expiresAt), now)).toISOString(), closed: true };
  r.expiresAt = new Date(r.seats ? Math.min(Date.parse(r.expiresAt), now + RESERVATION_TTL_MS) : Math.max(firmUntil(r), now + NEXT_PAGE_MS)).toISOString();
  persist(r);
}

/** `checkout.session.expired`: end the hold bound to that session, if it is still waiting on it. */
export function releaseForExpiredSession(sessionId: string): boolean {
  ensureLoaded();
  for (const r of reservations.values()) {
    if (r.checkout?.sessionId !== sessionId) continue;
    if (r.consumedAt || r.fulfilling || r.releasedBy || r.checkout.closed || r.checkout.paid) return false;
    // No page runs out inside the ten minutes: we closed this one, for the buyer's next. The ticket is still theirs.
    if (!r.seats && firmUntil(r) > Date.now()) {
      markCheckoutClosed(r.id, sessionId);
      return false;
    }
    endHold(r, "session-expired");
    persist(r);
    return true;
  }
  return false;
}

/** The buyer lets go of a hold that can have a payment page open: its open session closed at Stripe first. Idempotent. */
export async function releasePayingHold(
  id: string,
  expireSession: (c: HoldCheckout) => Promise<SessionExpiry>,
): Promise<"released" | "paid" | "error"> {
  ensureLoaded();
  const r = reservations.get(id);
  if (!r) return "released";
  const out = await closeOnce(r, "buyer", expireSession);
  return out === "ended" ? "released" : out === "kept" ? "paid" : "error";
}

export interface ReservationsHealth {
  ok: boolean;
  /** A hold directory or a seated hold file will not load: seated sales are paused. The reason is in the log only (health is public). */
  unreadable?: true;
  /** Hold files skipped at load. A general one only counts here (it is removed once older than any hold). */
  unreadableFiles: { seated: number; general: number };
  /** Holds in memory (general ones until the sweep after they end; seated ones an hour longer). */
  holds: number;
  /**
   * Seated holds in the last hour that carried a Stripe session and ran out by time,
   * against those Stripe's `checkout.session.expired` ended. Lapses with no expiry event
   * at all = the webhook endpoint is not sent that event (a dashboard setting).
   */
  seated: { lapsedWithSession: number; endedBySessionExpiry: number };
  /**
   * General holds nobody has answered for: `unanswered`, a page that ran out over ten minutes ago and
   * Stripe has not said how it ended; `paidWaiting`, Stripe says paid half an hour ago and no sale has begun.
   * Each keeps a ticket off sale.
   */
  general: { unanswered: number; paidWaiting: number };
}

const UNANSWERED_ALARM_MS = 10 * 60_000, PAID_WAITING_ALARM_MS = 30 * 60_000;

export function reservationsHealth(): ReservationsHealth {
  ensureLoaded();
  let lapsedWithSession = 0;
  let endedBySessionExpiry = 0;
  const general = { unanswered: 0, paidWaiting: 0 }, now = Date.now();
  for (const r of reservations.values()) {
    if (unanswered(r, now) && expiryMs(r) + UNANSWERED_ALARM_MS < now) general.unanswered++;
    const paid = hasPage(r) ? r.checkout!.paid : undefined;
    if (paid && !paid.minting && Date.parse(paid.at) + PAID_WAITING_ALARM_MS < now) general.paidWaiting++;
    if (r.ttlLapsed) lapsedWithSession++;
    if (r.releasedBy === "session-expired") endedBySessionExpiry++;
  }
  const paused = seatedPaused() !== null;
  return {
    ok: !paused && !(lapsedWithSession > 0 && endedBySessionExpiry === 0) && general.unanswered + general.paidWaiting === 0,
    ...(paused ? { unreadable: true as const } : {}),
    unreadableFiles: { seated: unreadableSeated.size, general: unreadableGeneral.size },
    holds: reservations.size,
    seated: { lapsedWithSession, endedBySessionExpiry },
    general,
  };
}

/** Test seam: the GC sweep runs on a timer. Resolves once the files it dropped are gone. */
export async function __sweepForTests(): Promise<void> {
  ensureLoaded();
  sweep();
  await draining;
}

/** Test seam: the store is process-lifetime state. */
export function __resetReservationsForTests(): void {
  reservations.clear();
  kinds.clear();
  filled.clear();
  byClient.clear();
  byIp.clear();
  relaySeats.clear();
  orphans.clear();
  noAnswer.clear();
  closing.clear();
  unreadableSeated.clear();
  unreadableGeneral.clear();
  unlinkQueue.length = 0;
  loaded = false;
  dirUnreadable = null;
}
