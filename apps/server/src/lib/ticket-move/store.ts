/**
 * Ticket moves: the durable record of pointing one sold ticket at a new key (ledger2
 * `reissue`), so a restart anywhere in between is resumed and never forgotten.
 *
 *   .data/ticket-moves/{id}.json - one file per move, fsynced.
 *
 * A move kills the old QR and brings a new one to life. The new key signs its ticket
 * BEFORE anything is sent and is then discarded, so from the moment the chain accepts
 * the move this file holds the only copy of the new ticket. `qr`, and the address it is
 * to be sent to, are dropped once the ticket is delivered or the move is called off.
 *
 * MUST SURVIVE RESTARTS. Losing an open row can leave a ticket nobody can show: the old
 * QR dead, the new one gone. A file that will not parse is never overwritten; it blocks
 * nothing else, and `/api/health` `ticketMoves` alarms.
 */

import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { writeJsonAtomic } from "../marketing/persist.js";
import type { EventContractTarget } from "../chain/event-contract.js";

const DIR = join(process.cwd(), ".data", "ticket-moves");
const TAG = "ticket-moves";
const FILE_RE = /^[0-9a-f-]{36}\.json$/;

/** `moving`: the chain may or may not have it. `moved`: it has. Then `delivered`, or `aborted` (it never will). */
export type MoveState = "moving" | "moved" | "delivered" | "aborted";

export interface TicketMove {
  v: 1;
  id: string;
  eventId: string;
  seriesId: string;
  onChainEventId: string;
  contract: EventContractTarget;
  slot: number;
  /** Lowercase. `toOwner` is a key generated for this move alone. */
  fromOwner: string;
  toOwner: string;
  /** The sale the ticket leaves, and the one it joins. The same for a replacement. */
  fromSession: string;
  toSession: string;
  /** The new ticket as it will be sent. Absent once delivered or aborted. */
  qr?: string;
  /** Who the new ticket goes to. Dropped with `qr`. */
  to?: { email: string; buyerName?: string };
  /** The account it is saved to once it arrives: the buyer's, for one ticket of their order. Dropped with `to`. */
  account?: string;
  /** The resale it is for (resale/resales.ts). Absent = a replacement. */
  resaleId?: string;
  /** Not landed by then: called off, once nothing signed for it can execute. */
  notAfter?: string;
  /** When we saw the chain had it. The new ticket was in nobody's hands before. */
  movedAt?: string;
  /** The order was erased while this was open: finish the move, tell nobody. */
  erased?: true;
  /** Done with, but its email failed: the organiser's undelivered list has it. */
  undelivered?: true;
  /** Every transaction signed for this move, each written before it was broadcast. */
  txs: Array<{ hash: string; nonce: number; from: string; at: string }>;
  state: MoveState;
  createdAt: string;
  updatedAt: string;
  lastError?: string;
}

const rows = new Map<string, TicketMove>();
const unreadable = new Set<string>();
let dirUnreadable = false;
let loaded = false;

export const isOpen = (m: Pick<TicketMove, "state">) => m.state === "moving" || m.state === "moved";
const slotKey = (c: EventContractTarget, eventId: string, slot: number) =>
  `${c.chainId}:${c.address.toLowerCase()}|${eventId.toLowerCase()}|${slot}`;

function isMove(x: unknown, id: string): x is TicketMove {
  const m = x as Partial<TicketMove> | null;
  return (
    !!m && m.v === 1 && m.id === id && Number.isSafeInteger(m.slot) && typeof m.onChainEventId === "string" &&
    typeof m.contract?.address === "string" && typeof m.fromOwner === "string" && typeof m.toOwner === "string" &&
    typeof m.fromSession === "string" && typeof m.toSession === "string" && Array.isArray(m.txs) &&
    ["moving", "moved", "delivered", "aborted"].includes(m.state as string)
  );
}

function ensureLoaded(): void {
  if (loaded) return;
  loaded = true;
  if (!existsSync(DIR)) return;
  let names: string[];
  try {
    names = readdirSync(DIR).filter((n) => FILE_RE.test(n));
  } catch (err) {
    dirUnreadable = true;
    console.error(`[ticket-moves] ${DIR} cannot be listed - no ticket can be moved until it is restored:`, err);
    return;
  }
  for (const name of names) {
    const id = name.slice(0, -5);
    try {
      const m = JSON.parse(readFileSync(join(DIR, name), "utf-8")) as unknown;
      if (!isMove(m, id)) throw new Error("unrecognised shape");
      rows.set(id, m);
    } catch (err) {
      unreadable.add(id);
      console.error(`[ticket-moves] ${name} is unreadable and left untouched:`, err);
    }
  }
}

function save(m: TicketMove): boolean {
  return writeJsonAtomic(join(DIR, `${m.id}.json`), m, TAG);
}

export type NewMove = Pick<
  TicketMove,
  "eventId" | "seriesId" | "onChainEventId" | "contract" | "slot" | "fromOwner" | "toOwner" | "fromSession" | "toSession"
> & { qr: string } & Pick<TicketMove, "to" | "account" | "resaleId" | "notAfter">;

/**
 * Record a move before anything is sent. Null when it must not start: the slot already
 * has an open move, a file of the store cannot be read (it could be that slot's), or the
 * row did not reach disk.
 */
export function createMove(input: NewMove, now = Date.now()): TicketMove | null {
  ensureLoaded();
  if (dirUnreadable || unreadable.size > 0) return null;
  const key = slotKey(input.contract, input.onChainEventId, input.slot);
  for (const m of rows.values()) {
    if (isOpen(m) && slotKey(m.contract, m.onChainEventId, m.slot) === key) return null;
  }
  const at = new Date(now).toISOString();
  const m: TicketMove = {
    v: 1,
    id: randomUUID(),
    eventId: input.eventId,
    seriesId: input.seriesId,
    onChainEventId: input.onChainEventId.toLowerCase(),
    contract: { chainId: input.contract.chainId, address: input.contract.address, version: input.contract.version },
    slot: input.slot,
    fromOwner: input.fromOwner.toLowerCase(),
    toOwner: input.toOwner.toLowerCase(),
    fromSession: input.fromSession,
    toSession: input.toSession,
    qr: input.qr,
    ...(input.to ? { to: input.to } : {}),
    ...(input.account ? { account: input.account.toLowerCase() } : {}),
    ...(input.resaleId ? { resaleId: input.resaleId } : {}),
    ...(input.notAfter ? { notAfter: input.notAfter } : {}),
    txs: [],
    state: "moving",
    createdAt: at,
    updatedAt: at,
  };
  if (!save(m)) return null;
  rows.set(m.id, m);
  return { ...m };
}

/** Change a row. Throws when it did not reach disk; memory then still says what disk says. */
export function updateMove(id: string, change: Partial<Pick<TicketMove, "state" | "movedAt" | "txs" | "qr" | "lastError" | "erased" | "undelivered">>, now = Date.now()): TicketMove {
  ensureLoaded();
  const m = rows.get(id);
  if (!m) throw new Error(`no ticket move ${id}`);
  const next: TicketMove = { ...m, ...change, updatedAt: new Date(now).toISOString() };
  if (next.qr === undefined) delete next.qr;
  if (!isOpen(next) || next.erased) {
    delete next.to;
    delete next.account;
  }
  if (next.lastError === undefined) delete next.lastError;
  if (!save(next)) throw new Error("ticket move could not be persisted");
  rows.set(id, next);
  return { ...next };
}

export function getMove(id: string): TicketMove | null {
  ensureLoaded();
  const m = rows.get(id);
  return m ? { ...m } : null;
}

export function openMoves(): TicketMove[] {
  ensureLoaded();
  return [...rows.values()].filter(isOpen).sort((a, b) => a.createdAt.localeCompare(b.createdAt)).map((m) => ({ ...m }));
}

/** The move this ticket is in the middle of, if any. */
export function openMoveOf(eventId: string, seriesId: string, slot: number): TicketMove | null {
  ensureLoaded();
  for (const m of rows.values()) {
    if (m.slot === slot && isOpen(m) && m.eventId === eventId && m.seriesId === seriesId) return { ...m };
  }
  return null;
}

/** Every move that happened or still may: all but the ones called off. */
export function liveMoves(): TicketMove[] {
  ensureLoaded();
  return [...rows.values()].filter((m) => m.state !== "aborted").map((m) => ({ ...m }));
}

/** The move made for a resale: the one that stands, else the last one called off. Throws while a row cannot be read. */
export function moveOfResale(resaleId: string): TicketMove | null {
  ensureLoaded();
  if (dirUnreadable || unreadable.size > 0) throw new Error("ticket moves cannot be read");
  const all = [...rows.values()].filter((m) => m.resaleId === resaleId);
  const m = all.find((x) => x.state !== "aborted") ?? all.sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
  return m ? { ...m } : null;
}

/** A ticket of this sale is changing hands, or codes, right now. */
export const hasOpenMove = (sessionId: string): boolean =>
  openMoves().some((m) => m.fromSession === sessionId || m.toSession === sessionId);

/** This ticket is changing hands or codes, or its whole order is being given new codes. */
export const ticketMoving = (sessionId: string, slot: number, among: TicketMove[] = openMoves()): boolean =>
  among.some((m) => (m.fromSession === sessionId || m.toSession === sessionId) && (m.slot === slot || m.fromSession === m.toSession));

/** Every move that brought a ticket to this sale, open or done. */
export function movesOfSale(sessionId: string): TicketMove[] {
  ensureLoaded();
  return [...rows.values()].filter((m) => m.toSession === sessionId).map((m) => ({ ...m }));
}

/** `movesOfSale` for every sale, in one walk. */
export function movesBySale(): Map<string, TicketMove[]> {
  ensureLoaded();
  const out = new Map<string, TicketMove[]>();
  for (const m of rows.values()) out.set(m.toSession, [...(out.get(m.toSession) ?? []), { ...m }]);
  return out;
}

/** An open move this old needs a person: somebody is waiting for a ticket. */
export const STUCK_MS = 10 * 60_000;

export function ticketMovesHealth(now = Date.now()) {
  const open = openMoves();
  const stuck = open.filter((m) => now - Date.parse(m.createdAt) >= STUCK_MS).length;
  return { ok: !dirUnreadable && unreadable.size === 0 && stuck === 0, open: open.length, stuck, unreadable: unreadable.size, dirUnreadable };
}

/** Tests only: forget memory, as a restart would. */
export function __restartForTests(): void {
  rows.clear();
  unreadable.clear();
  dirUnreadable = false;
  loaded = false;
}
