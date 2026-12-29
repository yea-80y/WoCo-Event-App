/**
 * Moves a sold ticket to a new key and sees it through (store.ts holds the row).
 *
 *   moving --chain says the new key owns it--> moved --settled + sent--> delivered
 *      \--the contract refuses for good, and nothing signed can still execute--> aborted
 *
 * Every step reads the truth first and is safe to repeat, so the worker runs the same
 * step after a crash as the caller ran before it. Two rules carry the safety:
 *  - the slot's OWNER decides whether a move happened, never a send's result;
 *  - `aborted` needs proof: the contract's own permanent refusal, the old owner still in
 *    place, and every transaction signed for the move unable to execute, all read at one
 *    block. One for an erased order, or past its `notAfter`, that never happened is called off too. Anything less
 *    stays open and alarms. A buyer refunded for a ticket that then moves has it for free.
 */

import { ledgerTraits } from "@woco/shared/ticket/ledger-traits";
import { buildTicketCanonicalMessage } from "@woco/shared";
import type { EventContractTarget } from "../chain/event-contract.js";
import { errorClass } from "../http/error-class.js";
import type { ReissueSend } from "../chain/event-contract-ledger.js";
import { createMove, getMove, isOpen, openMoves, updateMove, type TicketMove } from "./store.js";

/**
 * Refusals that no waiting changes for THIS slot or event. Not here on purpose:
 * MintCapExceeded (the window resets), NotAuthorised (the owner can add the sponsor
 * back), TransferToSelf (an earlier send landed: the owner read says so).
 */
const PERMANENT = new Set([
  "NotBearer", "SlotHeld", "NotSlotClaimer", "SlotUnclaimed", "BearerMintsOff", "AlreadyCancelled", "SalesClosed", "EventNotFound",
]);

/** True: sent, or nobody to tell. `undelivered`: the email failed, and the organiser's list has it. False: try again. */
export type Delivery = boolean | "undelivered";

/** A signed transaction is given this long before another is sent beside it. */
export const RESEND_AFTER_MS = 60_000;

export interface MoveDeps {
  /** The slot's owner now, lowercase. Throws when it could not be read. */
  slotOwner(c: EventContractTarget, onChainEventId: string, slot: number): Promise<string>;
  send(m: TicketMove, onSigned: (tx: { hash: string; nonce: number; from: string }) => void): Promise<ReissueSend>;
  txFate(m: TicketMove, tx: { hash: string; nonce: number }): Promise<"landed" | "gone" | "open">;
  /** At one block: `fromOwner` still holds the slot and no transaction signed for the move can execute. */
  neverLanded(m: TicketMove): Promise<boolean>;
  generateKey(): { address: string; signMessage(message: string): Promise<string> };
  /** Whether the order the ticket goes to was erased. Throws when that cannot be read: nothing is sent on a guess. */
  isOrderErased(m: TicketMove): boolean;
  /** Everything of ours that still names the old holder. Must be safe to repeat. Throws to be retried. */
  settle(m: TicketMove): Promise<void>;
  /** Send the new ticket (`m.qr`). */
  deliver(m: TicketMove): Promise<Delivery>;
  /** The move will never happen: the old ticket still works, and nobody new was told. */
  calledOff(m: TicketMove): void;
  /** Whether a resale's ticket may move at this moment. Asked with no await before the row is written. */
  mayMove(resaleId: string): boolean;
  /** Somebody is in on this ticket's present code (`owner`). Asked with no await before the row is written. Throws when it cannot be read. */
  isLetIn(t: { eventId: string; seriesId: string; edition: number; owner: string }): boolean;
  /** Its move is on disk. Never throws. */
  moveMade(resaleId: string, moveId: string): void;
  now(): number;
  sleep(ms: number): Promise<void>;
}

export interface MoveRequest {
  eventId: string;
  seriesId: string;
  onChainEventId: string;
  contract: EventContractTarget;
  slot: number;
  /** The owner the ticket was issued to; a slot anyone else holds is not ours to move. */
  expectedOwner: string;
  fromSession: string;
  toSession: string;
  to?: TicketMove["to"];
  account?: string;
  resaleId?: string;
  notAfter?: string;
}

export type StartMove = { ok: true; move: TicketMove } | { ok: false; reason: "contract" | "owner-changed" | "busy" | "resale-over" | "too-late" | "checked-in" };

/** Sign the new ticket and record the move. Nothing is sent: `runMove` or the worker does that. */
export async function startMove(r: MoveRequest, deps: MoveDeps): Promise<StartMove> {
  // Moves are sent by our sponsor (`reissue`); where the organiser signs each one, not here.
  if (ledgerTraits(r.contract.version).replacedBy !== "sponsor") return { ok: false, reason: "contract" };
  const owner = await deps.slotOwner(r.contract, r.onChainEventId, r.slot);
  if (owner !== r.expectedOwner.toLowerCase()) return { ok: false, reason: "owner-changed" };
  const key = deps.generateKey();
  const edition = r.slot + 1;
  const sig = await key.signMessage(buildTicketCanonicalMessage({ onChainEventId: r.onChainEventId, seriesId: r.seriesId, edition }));
  // The reads above can outlast the order's patience: given up meanwhile, it was minted or refunded instead.
  if (r.resaleId && !deps.mayMove(r.resaleId)) return { ok: false, reason: "resale-over" };
  if (r.notAfter && !(deps.now() < Date.parse(r.notAfter))) return { ok: false, reason: "too-late" };
  // The door refuses a ticket with an open move, and nothing runs between this and the row:
  // a ticket is let in or moved, never both.
  if (deps.isLetIn({ eventId: r.eventId, seriesId: r.seriesId, edition, owner })) return { ok: false, reason: "checked-in" };
  const move = createMove({
    eventId: r.eventId,
    seriesId: r.seriesId,
    onChainEventId: r.onChainEventId,
    contract: r.contract,
    slot: r.slot,
    fromOwner: owner,
    toOwner: key.address,
    fromSession: r.fromSession,
    toSession: r.toSession,
    ...(r.to ? { to: r.to } : {}),
    ...(r.account ? { account: r.account } : {}),
    ...(r.resaleId ? { resaleId: r.resaleId } : {}),
    ...(r.notAfter ? { notAfter: r.notAfter } : {}),
    qr: `woco://t/${r.eventId}/${r.seriesId}/${edition}/${sig}`,
  }, deps.now());
  if (move && r.resaleId) deps.moveMade(r.resaleId, move.id);
  return move ? { ok: true, move } : { ok: false, reason: "busy" };
}

/** Steps running now: the caller and the worker must never both send for one move. */
const running = new Set<string>();
export const isStepping = (id: string): boolean => running.has(id);

/** One step. Returns the row as it now stands. Never throws: a failure is noted and retried. */
export async function stepMove(id: string, deps: MoveDeps): Promise<TicketMove | null> {
  let m = getMove(id);
  if (!m || !isOpen(m) || running.has(id)) return m;
  running.add(id);
  try {
    // Asked of the record, not only the row: a restored backup can hold a row from before the erasure.
    if (!m.erased && deps.isOrderErased(m)) m = updateMove(id, { erased: true }, deps.now());
    return m.state === "moving" ? await stepMoving(m, deps) : await stepMoved(m, deps);
  } catch (err) {
    return note(id, err instanceof Error ? err.message : String(err), deps);
  } finally {
    running.delete(id);
  }
}

function note(id: string, message: string, deps: MoveDeps): TicketMove | null {
  const lastError = message.slice(0, 300);
  try {
    if (getMove(id)?.lastError !== lastError) return updateMove(id, { lastError }, deps.now());
  } catch {
    // the disk is what failed: persistHealth alarms
  }
  return getMove(id);
}

async function stepMoving(m: TicketMove, deps: MoveDeps): Promise<TicketMove | null> {
  const owner = await deps.slotOwner(m.contract, m.onChainEventId, m.slot);
  if (owner === m.toOwner) return updateMove(m.id, { state: "moved", movedAt: new Date(deps.now()).toISOString(), lastError: undefined }, deps.now());
  // A lagging replica, or a move we do not know of. Neither is an answer: keep reading, alarm.
  if (owner !== m.fromOwner) return note(m.id, `slot is owned by ${owner}, which is neither side of this move`, deps);

  // Nobody is left to send a new ticket to, so the old one must not be killed.
  // Too late to change hands: until it does, the old holder can walk in with the ticket.
  const stop = m.erased ? "the order was erased" : m.notAfter && deps.now() >= Date.parse(m.notAfter) ? "not moved in time" : undefined;
  if (stop) return (await deps.neverLanded(m)) ? abort(m, stop, deps) : note(m.id, `${stop}, but a transaction may still execute`, deps);

  const last = m.txs[m.txs.length - 1];
  if (last && deps.now() - Date.parse(last.at) < RESEND_AFTER_MS && (await deps.txFate(m, last)) !== "gone") return m;

  const sent = await deps.send(m, (tx) => {
    const cur = getMove(m.id)!;
    updateMove(m.id, { txs: [...cur.txs, { ...tx, at: new Date(deps.now()).toISOString() }] }, deps.now());
  });
  if (sent.kind === "sent") return getMove(m.id);
  if (!sent.reason || !PERMANENT.has(sent.reason)) return note(m.id, `not sent: ${sent.reason ?? sent.message}`, deps);

  if (!(await deps.neverLanded(getMove(m.id)!))) return note(m.id, `refused (${sent.reason}) but an earlier transaction landed or still may`, deps);
  return abort(m, sent.reason, deps);
}

function abort(m: TicketMove, why: string, deps: MoveDeps): TicketMove {
  const end = updateMove(m.id, { state: "aborted", qr: undefined, lastError: why }, deps.now());
  try {
    deps.calledOff(m);
  } catch (err) {
    console.error(`[ticket-move] ${m.id} was called off, and could not be reported:`, errorClass(err));
  }
  return end;
}

/** Sent, but the row could not be written: a full disk must not send the ticket again on every pass. */
const sentUnrecorded = new Map<string, Exclude<Delivery, false>>();

async function stepMoved(m: TicketMove, deps: MoveDeps): Promise<TicketMove | null> {
  await deps.settle(m);
  const sent = sentUnrecorded.get(m.id) ?? (await deps.deliver(m));
  if (!sent) return note(m.id, "the new ticket could not be sent yet", deps);
  sentUnrecorded.set(m.id, sent);
  const end = updateMove(m.id, { state: "delivered", qr: undefined, lastError: undefined, ...(sent === "undelivered" ? { undelivered: true as const } : {}) }, deps.now());
  sentUnrecorded.delete(m.id);
  return end;
}

/** Step until the move ends or `boundMs` passes; the worker takes it from there. */
export async function runMove(id: string, deps: MoveDeps, boundMs = 60_000, pollMs = 1_000): Promise<TicketMove | null> {
  const deadline = deps.now() + boundMs;
  let before: TicketMove["state"] | undefined;
  for (;;) {
    const m = await stepMove(id, deps);
    if (!m || !isOpen(m) || deps.now() >= deadline) return m;
    if (m.state === "moving") await deps.sleep(pollMs);
    // `before`: the disk may be what failed, and then the row carries no error.
    else if (m.lastError || before === "moved") return m;
    before = m.state;
  }
}

/** The worker's pass: every open move, one step each, moves that just landed carried through. */
export async function resumeMoves(deps: MoveDeps): Promise<void> {
  for (const m of openMoves()) {
    const after = await stepMove(m.id, deps);
    if (m.state === "moving" && after?.state === "moved") await stepMove(m.id, deps);
  }
}
