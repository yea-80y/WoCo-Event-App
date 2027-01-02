/**
 * Ticket-sale record (#645 part C) — which on-chain slots each paid Checkout
 * Session bought, and whether the money for them has gone back.
 *
 * Under `stripe_dashboard.type = full` an organiser can refund a buyer from their
 * own Stripe Dashboard, and a buyer can dispute the charge with their bank. Both
 * leave the minted tickets valid on chain: the contract has no per-slot void. So
 * the platform keeps its own answer to "is this ticket still paid for", and this
 * store is what it is keyed on.
 *
 * VOIDS KEY ON (onChainEventId, slot), NEVER on the orderRef (#661). The orderRef
 * is content-addressed and a buyer can supply someone else's, so a void keyed on
 * it would reach another buyer's tickets. A slot is what fulfilment itself minted
 * for this session, recorded from `batchClaimFor`'s own return value. A void
 * follows the slot, so it survives the ticket being transferred.
 *
 * Written in four steps, each by the only code that knows the fact:
 *   1. the webhook writes a STUB the moment a paid session is consumed — ours or
 *      tampered — carrying the payment intent, which is what refund and dispute
 *      events arrive keyed on;
 *   2. fulfilment appends the slots of each mint chunk as it lands, and records
 *      what it refunds itself (`autoRefunded`), so its own refund of an unfilled
 *      part is never read as the organiser's;
 *   3. the refund handlers (sale-refunds.ts) set or clear the void from Stripe's
 *      current totals — never from the event alone, so delivery order is moot;
 *   4. the dispute handlers do the same from the charge's current disputes: a
 *      chargeback (funds taken back by the bank) voids, a won one lifts it.
 *
 * MUST SURVIVE RESTARTS. Losing it fails OPEN on ticket validity: every refunded
 * ticket reads valid again at the door. The money side does not depend on it —
 * the payout sweep re-reads Stripe for every sale (payout-release.ts).
 *
 * A file that EXISTS but cannot be read is never overwritten (the #424 lesson
 * from onchain-events.json): records keep working in memory for this process,
 * nothing is persisted over the file, and /api/health alarms until an operator
 * restores it. Refunds on sales the file knows are retried by Stripe until then
 * (sale-refunds.ts). A sale made DURING that window exists in memory only: after
 * the restore and restart, a refund on it reads "our fee, no record" and stays
 * on the `stuck` alarm — it is never voided automatically.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { OrderContact } from "@woco/shared";
import type { SealedBoxV2 } from "@woco/shared/crypto/sealed-box-shape";
import { ticketsShare } from "./order-counts.js";
import { writeJsonAtomic } from "../marketing/persist.js";

const DATA_DIR = join(process.cwd(), ".data");
const STORE_FILE = join(DATA_DIR, "ticket-sales.json");

export interface SaleVoid {
  at: string;
}

export interface TicketSale {
  /** Stripe Checkout Session id — one record per sale. */
  sessionId: string;
  paymentIntentId: string;
  /** From the webhook event's `account`, never from session metadata. */
  connectedAccountId: string;
  /** Absent on a tampered session: its metadata is exactly what failed the check. */
  eventId?: string;
  seriesId?: string;
  quantity: number;
  /** Minor units — what the buyer paid. */
  amountTotal: number;
  /**
   * Minor units: the price of ONE ticket, booking fee excluded - its face value.
   * `amountTotal` cannot give it back: it includes the booking fee. Absent = not known
   * (a shop order, a tampered session, seats at several prices): never guess it.
   */
  unitPriceMinor?: number;
  currency: string;
  recordedAt: string;
  /** When the buyer paid: the webhook event's `created`, not when we consumed it. */
  paidAt?: string;
  /** Ours, altered after creation, refunded in full without fulfilment. */
  tampered?: true;
  /** Paid, and fulfilment has not reached an end (unfinished-sales.ts). */
  fulfilling?: true;
  /** The ticket email was accepted: the buyer holds working codes, whatever came after. */
  emailed?: true;
  /** An operator closed it by hand. */
  fulfilmentResolved?: { by: string; at: string; reason: string };
  /** Sales from before the paid-order record (paid-orders.ts) only: a mint was signed. */
  mintSent?: unknown;
  /** The on-chain event fulfilment minted against (lowercase) — the server's own mint target. */
  onChainEventId?: string;
  /** `contractKey` of the contract minted on (#563). */
  contract?: string;
  /** Slots minted for this sale (edition = slot + 1). */
  slots: number[];
  /**
   * Allocated seating: the seat each slot was SOLD in, aligned with `slots` - provenance,
   * never the ticket's current seat. A seat move or a resale leaves this as it was; the
   * door, the ticket page and the dashboard read the ledger's `seatOf` for where a ticket
   * sits now (docs/SEATING.md).
   */
  seats?: number[];
  /**
   * The address each slot was ISSUED to (lowercase), aligned with `slots`: which ticket
   * this sale delivered. The slot's owner now is the ledger's `slotOwner`, never this.
   */
  issuedTo?: string[];
  /** Tickets of this sale taken back while the rest stands: a resale whose seller had got in, its buyer refunded. Void at the door. */
  takenBack?: number[];
  /**
   * Slots of this sale whose ticket has since moved to another sale: slot -> that sale.
   * They stay in `slots` (this sale did mint or receive them) but are no longer this
   * buyer's tickets: a refund or chargeback here must never void them. Read `liveSlots`.
   */
  released?: Record<string, { toSession: string; at: string }>;
  /** Slots this sale got under a key issued after the mint (a resale's, or a replacement's): slot -> that address. */
  reissued?: Record<string, string>;
  /**
   * The order blob these slots carry on chain (#642). One completed sale per ref
   * (#661, lib/stripe/order-ref.ts): prepare-order and checkout refuse a ref this
   * field already names on ANOTHER sale, and fulfilment swaps one for the buyer's
   * own seal. Only minted sales carry it, so an abandoned checkout blocks nothing.
   */
  orderRef?: string;
  /**
   * Ticket receipts (woco-ops/spec-receipt-note-20261123.md): slot -> the digest of the
   * receipt signed for it at the sale, written once. What the signed void list names when
   * this sale is voided (spec section 6). Opaque hashes: no buyer value is in them.
   */
  receipts?: Record<string, string>;
  /**
   * Minor units WE refunded or tried to (fulfilment's unfilled part, or a
   * tampered session in full). Recorded before the refund call, so the refund
   * event that follows is recognised as ours whatever order things land in.
   */
  autoRefunded?: number;
  /** Refunded amount (pending + succeeded) as last read from Stripe. */
  refunded?: number;
  refundCheckedAt?: string;
  /** Why this sale's slots are void. A void of any kind voids every slot. */
  voids?: { refund?: SaleVoid; dispute?: SaleVoid };
  /**
   * The charge's dispute state as last read from Stripe. `chargeback` = funds
   * withdrawn (open or lost) — voids; `inquiry` = a warning_* inquiry, no funds
   * moved — never voids. `needsResponse` = someone must answer it in Stripe.
   */
  dispute?: { state: "chargeback" | "inquiry" | "closed"; needsResponse: boolean; checkedAt: string };
  /**
   * A refund above our own that is not a full refund — the organiser refunded
   * part of an order. Voids nothing (no per-ticket refunds, owner policy
   * 2026-09-25); flagged and alarmed until acknowledged.
   */
  partialRefund?: { amount: number; seenAt: string };
  /** The partial refund an operator has looked at. A LARGER one alarms again. */
  partialRefundAcknowledged?: { amount: number; at: string; by: string };
  /**
   * The organiser's resends of this sale's undelivered tickets (#983): when, to which
   * address (hash only), by whom, and whether the mailer took it. Durable, unlike the
   * failure ledger (90 days, 1,000 rows), so the per-sale cap outlives both.
   */
  resends?: Array<{ at: string; toHash: string; by: string; accepted: boolean }>;
  /**
   * The buyer's address as the organiser corrected it: its hash, and the address sealed to
   * the organiser (dropped when the order is erased). The address itself is on the Stripe
   * payment only (lib/ticket-hold/contact.ts).
   */
  contact?: { toHash: string; at: string; box?: SealedBoxV2; onPayment?: true };
}

let store: Record<string, TicketSale> = {};
/** paymentIntentId → sessionId. */
const byPaymentIntent = new Map<string, string>();
let loaded = false;
/** Why the file exists but could not be read, or null. */
let fileUnreadable: string | null = null;

/** `${contract}|${onChainEventId}` → every seat a sale of ours minted there. */
const seatsMinted = new Map<string, Set<number>>();
const mintedKey = (onChainEventId: string, contract: string) => `${contract.toLowerCase()}|${onChainEventId.toLowerCase()}`;

function index(sale: TicketSale): void {
  byPaymentIntent.set(sale.paymentIntentId, sale.sessionId);
  if (sale.seats && sale.onChainEventId && sale.contract) {
    const key = mintedKey(sale.onChainEventId, sale.contract);
    let set = seatsMinted.get(key);
    if (!set) seatsMinted.set(key, (set = new Set()));
    for (const k of sale.seats) if (Number.isSafeInteger(k)) set.add(k);
  }
}

/**
 * Seats our own sales minted on this event (docs/SEATING.md "Selling a seat"): a hold is
 * refused for them even when a lagging chain read still shows them free. Refunded sales
 * stay in: their seats stay taken on chain until reissue.
 */
export function mintedSeats(onChainEventId: string, contract: string, exceptSession?: string): ReadonlySet<number> {
  ensureLoaded();
  const all = seatsMinted.get(mintedKey(onChainEventId, contract)) ?? new Set<number>();
  const own = exceptSession ? store[exceptSession]?.seats : undefined;
  return own?.length ? new Set([...all].filter((s) => !own.includes(s))) : all;
}

function ensureLoaded(): void {
  if (loaded) return;
  loaded = true;
  let raw: string;
  try {
    raw = readFileSync(STORE_FILE, "utf-8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
    fileUnreadable = err instanceof Error ? err.message : String(err);
    console.error(`[ticket-sales] ${STORE_FILE} exists but cannot be read — refund voids are OFF until restored:`, err);
    return;
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new Error("not a JSON object");
    }
    store = parsed as Record<string, TicketSale>;
    for (const sale of Object.values(store)) index(sale);
    console.log(`[ticket-sales] Loaded ${Object.keys(store).length} sale records`);
  } catch (err) {
    store = {};
    fileUnreadable = err instanceof Error ? err.message : String(err);
    console.error(
      `[ticket-sales] ${STORE_FILE} exists but is not readable JSON — it will NOT be overwritten; ` +
        `refund voids are OFF until it is restored:`,
      err,
    );
  }
}

/** False while the file exists but could not be read: nothing written now survives a restart. */
export function isPersisting(): boolean {
  ensureLoaded();
  return fileUnreadable === null;
}

/** False when nothing reached disk: the file is unreadable, or the write failed. */
function persist(): boolean {
  if (fileUnreadable) return false;
  behind = !writeJsonAtomic(STORE_FILE, store, "ticket-sales", { pretty: true });
  return !behind;
}

/** The last write failed: memory holds something a restart would forget. */
let behind = false;

/** Whether this sale would survive a restart as it now stands. */
export function isSaleOnDisk(sessionId: string): boolean {
  ensureLoaded();
  return !!store[sessionId] && fileUnreadable === null && !behind;
}

export interface SaleStubInput {
  sessionId: string;
  paymentIntentId: string;
  connectedAccountId: string;
  eventId?: string;
  seriesId?: string;
  quantity: number;
  amountTotal: number;
  unitPriceMinor?: number;
  currency: string;
  paidAt?: string;
  tampered?: boolean;
  autoRefunded?: number;
  /** A ticket sale about to be fulfilled. */
  fulfilling?: boolean;
}

/**
 * The ticket price a session of ours carries in its (tagged) metadata, or undefined when
 * it carries none. One that cannot be true - not a whole positive amount, or more than the
 * buyer paid for the order - is dropped and logged, never recorded: a wrong face value
 * would later be refunded or charged as fact.
 */
export function saleUnitPrice(raw: string | undefined, quantity: number, amountTotal: number): number | undefined {
  if (!raw) return undefined;
  const unit = /^[1-9]\d*$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isSafeInteger(unit) || unit * quantity > amountTotal) {
    console.error(`[ticket-sales] unit price "${raw.slice(0, 20)}" does not fit ${quantity} for ${amountTotal} - NOT recorded`);
    return undefined;
  }
  return unit;
}

/**
 * The record a paid session gets the moment the webhook consumes it. Idempotent
 * on sessionId: the session registry already guarantees one call per session,
 * and a second must never reset slots fulfilment has since appended.
 */
export function recordSaleStub(input: SaleStubInput): TicketSale {
  ensureLoaded();
  const existing = store[input.sessionId];
  if (existing) return existing;
  const sale: TicketSale = {
    sessionId: input.sessionId,
    paymentIntentId: input.paymentIntentId,
    connectedAccountId: input.connectedAccountId,
    ...(input.eventId ? { eventId: input.eventId } : {}),
    ...(input.seriesId ? { seriesId: input.seriesId } : {}),
    quantity: input.quantity,
    amountTotal: input.amountTotal,
    ...(input.unitPriceMinor !== undefined ? { unitPriceMinor: input.unitPriceMinor } : {}),
    currency: input.currency.toLowerCase(),
    recordedAt: new Date().toISOString(),
    ...(input.paidAt ? { paidAt: input.paidAt } : {}),
    ...(input.tampered ? { tampered: true as const } : {}),
    ...(input.fulfilling ? { fulfilling: true as const } : {}),
    slots: [],
    ...(input.autoRefunded !== undefined ? { autoRefunded: input.autoRefunded } : {}),
  };
  store[input.sessionId] = sale;
  index(sale);
  persist();
  return sale;
}

/**
 * Is `orderRef` already carried by a sale OTHER than `sessionId` that minted?
 * One sale per order ref (#661, lib/stripe/order-ref.ts): a copy of another
 * buyer's public ref must never put their sealed details against a new ticket.
 * `sessionId` null asks about every sale (a ref about to be issued).
 */
export function orderRefInOtherSale(orderRef: string, sessionId: string | null): boolean {
  ensureLoaded();
  const ref = orderRef.toLowerCase();
  for (const sale of Object.values(store)) {
    if (sale.orderRef === ref && sale.sessionId !== sessionId) return true;
  }
  return false;
}

/** orderRef -> the sale that carries it. For an operator's view only (#547 retention preview). */
export function saleSessionsByOrderRef(): Map<string, string> {
  ensureLoaded();
  const out = new Map<string, string>();
  for (const sale of Object.values(store)) if (sale.orderRef) out.set(sale.orderRef, sale.sessionId);
  return out;
}

/**
 * Append the slots one mint chunk produced. True = on disk. Every chunk of a sale mints against
 * the same on-chain event; a chunk naming another is refused rather than
 * silently re-keying the slots already recorded.
 */
export function recordSaleSlots(
  sessionId: string,
  onChainEventId: string,
  contract: string,
  slots: number[],
  orderRef?: string,
  /** Allocated seating: the seat each of `slots` was sold in, aligned with it. */
  seats?: number[],
  /** The address each of `slots` was issued to, aligned with it. */
  issuedTo?: string[],
): boolean {
  ensureLoaded();
  const sale = store[sessionId];
  if (!sale) {
    console.error(`[ticket-sales] slots for ${sessionId} with no sale record — voids cannot reach them`);
    return false;
  }
  if (seats && seats.length !== slots.length) {
    console.error(`[ticket-sales] ${sessionId}: ${seats.length} seats for ${slots.length} slots — seats NOT recorded`);
    seats = undefined;
  }
  if (issuedTo && issuedTo.length !== slots.length) {
    console.error(`[ticket-sales] ${sessionId}: ${issuedTo.length} addresses for ${slots.length} slots — addresses NOT recorded`);
    issuedTo = undefined;
  }
  const id = onChainEventId.toLowerCase();
  if (sale.onChainEventId && sale.onChainEventId !== id) {
    console.error(
      `[ticket-sales] ${sessionId}: chunk minted against ${id.slice(0, 10)}… but the sale is on ` +
        `${sale.onChainEventId.slice(0, 10)}… — slots NOT recorded`,
    );
    return false;
  }
  sale.onChainEventId = id;
  sale.contract = contract.toLowerCase();
  if (orderRef && !sale.orderRef) sale.orderRef = orderRef.toLowerCase();
  for (let i = 0; i < slots.length; i++) {
    if (sale.slots.includes(slots[i])) continue;
    // Seats and addresses stay aligned with slots: only while every slot so far has one.
    if (seats && (sale.seats?.length ?? 0) === sale.slots.length) (sale.seats ??= []).push(seats[i]);
    if (issuedTo && (sale.issuedTo?.length ?? 0) === sale.slots.length) (sale.issuedTo ??= []).push(issuedTo[i].toLowerCase());
    sale.slots.push(slots[i]);
  }
  delete sale.mintSent;
  index(sale);
  return persist();
}

/** The mailer took this sale's ticket email. */
export function recordTicketsEmailed(sessionId: string): boolean {
  ensureLoaded();
  const sale = store[sessionId];
  if (!sale) return false;
  sale.emailed = true;
  return persist();
}

/** Fulfilment reached an end. False when it was not marked, or nothing reached disk. */
export function markFulfilled(sessionId: string, resolved?: { by: string; reason: string }, now: Date = new Date()): boolean {
  ensureLoaded();
  const sale = store[sessionId];
  if (!sale?.fulfilling) return false;
  delete sale.fulfilling;
  if (resolved) sale.fulfilmentResolved = { ...resolved, at: now.toISOString() };
  if (persist()) return true;
  // Still marked on disk, so still marked here.
  sale.fulfilling = true;
  delete sale.fulfilmentResolved;
  return false;
}

export function salesBeingFulfilled(): TicketSale[] {
  ensureLoaded();
  return Object.values(store).filter((s) => s.fulfilling);
}

/**
 * The receipts fulfilment signed for this sale, by slot. Only for slots this sale minted,
 * and never overwritten: a receipt is signed once per slot. False when nothing could be
 * recorded (no sale record, or the write failed).
 */
export function recordSaleReceipts(sessionId: string, receipts: Array<{ slot: number; digest: string }>): boolean {
  ensureLoaded();
  const sale = store[sessionId];
  if (!sale) {
    console.error(`[ticket-sales] receipts for ${sessionId} with no sale record — the void list cannot name them`);
    return false;
  }
  for (const { slot, digest } of receipts) {
    if (!sale.slots.includes(slot) || !/^0x[0-9a-f]{64}$/.test(digest)) continue;
    (sale.receipts ??= {})[String(slot)] ??= digest;
  }
  return persist();
}

/** What we refunded ourselves. Only ever grows: one auto-refund per sale, replayed verbatim on retry. */
export function recordAutoRefund(sessionId: string, amount: number): void {
  ensureLoaded();
  const sale = store[sessionId];
  if (!sale) {
    console.error(`[ticket-sales] auto-refund for ${sessionId} with no sale record`);
    return;
  }
  if (sale.autoRefunded !== undefined && sale.autoRefunded >= amount) return;
  sale.autoRefunded = amount;
  persist();
}

/**
 * One organiser resend of a sale's tickets (#983), recorded BEFORE the send as not yet
 * accepted, so the attempt survives a crash mid-send. False when nothing reached disk.
 */
export function recordResend(sessionId: string, entry: NonNullable<TicketSale["resends"]>[number]): boolean {
  ensureLoaded();
  const sale = store[sessionId];
  if (!sale) return false;
  sale.resends = [...(sale.resends ?? []), entry];
  return persist();
}

/**
 * The mailer took that resend: it now counts against the sale's cap. The newest
 * attempt at `at` not yet accepted - with one resend of a sale in flight at a time,
 * that is the caller's. False when nothing reached disk.
 */
export function markResendAccepted(sessionId: string, at: string): boolean {
  ensureLoaded();
  const entry = [...(store[sessionId]?.resends ?? [])].reverse().find((r) => r.at === at && !r.accepted);
  if (!entry) return false;
  entry.accepted = true;
  return persist();
}

/** An accepted send that turned out not to begin. False when nothing reached disk: it then still counts. */
export function withdrawResend(sessionId: string, at: string): boolean {
  ensureLoaded();
  const entry = [...(store[sessionId]?.resends ?? [])].reverse().find((r) => r.at === at && r.accepted);
  if (!entry) return false;
  entry.accepted = false;
  return persist();
}

/** The buyer's address was corrected. False when nothing reached disk. */
export function setSaleContact(sessionId: string, contact: NonNullable<TicketSale["contact"]>): boolean {
  ensureLoaded();
  const sale = store[sessionId];
  if (!sale) return false;
  sale.contact = contact;
  return persist();
}

/** Sales whose buyer's address the organiser corrected. */
export function correctedSales(): TicketSale[] {
  ensureLoaded();
  return Object.values(store).filter((s) => s.contact);
}

/** The order was erased: the sealed address goes. Throws when that did not reach disk. */
export function dropSaleContactBox(sessionId: string): void {
  ensureLoaded();
  const sale = store[sessionId];
  if (!sale?.contact?.box) return;
  const before = sale.contact;
  const { box: _gone, ...kept } = before;
  sale.contact = kept;
  if (persist()) return;
  // Still on disk, so still here: the next try must find it to remove.
  sale.contact = before;
  throw new Error("the corrected address could not be removed from disk");
}

/** Slots whose buyer's address was corrected, sealed to the organiser (no box: not yet, or erased). Contract required, as for `voidedSlots`. */
export function slotContacts(onChainEventId: string, contract: string): Map<number, OrderContact> {
  ensureLoaded();
  const id = onChainEventId.toLowerCase();
  const key = contract.toLowerCase();
  const out = new Map<number, OrderContact>();
  for (const sale of Object.values(store)) {
    const root = sale.orderRef?.toLowerCase().replace(/^0x/, "");
    if (!sale.contact || !root || sale.onChainEventId !== id || sale.contract !== key) continue;
    for (const slot of liveSlots(sale)) out.set(slot, { root, ...(sale.contact.box ? { box: sale.contact.box } : {}) });
  }
  return out;
}

/** Sales whose tickets an organiser resent to this address (#983) - how its order is found. */
export function salesResentTo(emailHash: string): TicketSale[] {
  ensureLoaded();
  return Object.values(store).filter((s) => s.resends?.some((r) => r.accepted && r.toHash === emailHash));
}

export function getSale(sessionId: string): TicketSale | undefined {
  ensureLoaded();
  return store[sessionId];
}

/** Every sale recorded for an event (#644: the cancellation refunds them all). */
export function listSalesForEvent(eventId: string): TicketSale[] {
  ensureLoaded();
  return Object.values(store).filter((s) => s.eventId === eventId);
}

export function getSaleByPaymentIntent(paymentIntentId: string): TicketSale | undefined {
  ensureLoaded();
  const sessionId = byPaymentIntent.get(paymentIntentId);
  return sessionId ? store[sessionId] : undefined;
}

/** The slots whose tickets are this sale's NOW: everything but what has moved to another sale. */
export function liveSlots(sale: Pick<TicketSale, "slots" | "released">): number[] {
  return sale.released ? sale.slots.filter((s) => !sale.released![String(s)]) : sale.slots;
}

/** How many of this sale's tickets another buyer has now. */
export function releasedCount(sale: Pick<TicketSale, "slots" | "released">): number {
  return sale.slots.length - liveSlots(sale).length;
}

/**
 * A ticket moved to a new key (lib/ticket-move). Between two sales, the slot leaves one and
 * joins the other in a single write, so no reader ever finds it in both or in neither;
 * within one sale (a replacement) only the address changes. Safe to repeat. False when
 * either sale does not have it to give or take, or nothing reached disk.
 */
export function moveSaleSlot(
  m: { onChainEventId: string; contract: string; slot: number; fromSession: string; toSession: string; toOwner: string },
  now: Date = new Date(),
): boolean {
  ensureLoaded();
  const from = store[m.fromSession];
  const to = store[m.toSession];
  const id = m.onChainEventId.toLowerCase();
  const contract = m.contract.toLowerCase();
  const refuse = (why: string): false => {
    console.error(`[ticket-sales] slot ${m.slot} not moved ${m.fromSession} -> ${m.toSession}: ${why}`);
    return false;
  };
  if (!from || !to) return refuse("a sale is not on record");
  if (from.onChainEventId !== id || from.contract !== contract || !from.slots.includes(m.slot)) return refuse("the seller's sale does not have it");
  if (to.onChainEventId && (to.onChainEventId !== id || to.contract !== contract)) return refuse("the buyer's sale is on another event");
  if (from !== to) {
    const gone = from.released?.[String(m.slot)];
    if (gone && gone.toSession !== m.toSession) return refuse("it already moved to another sale");
    from.released = { ...from.released, [String(m.slot)]: gone ?? { toSession: m.toSession, at: now.toISOString() } };
    to.onChainEventId = id;
    to.contract = contract;
    // Coming back to a sale it once left: it is this sale's again.
    if (to.released?.[String(m.slot)]) {
      delete to.released[String(m.slot)];
      if (Object.keys(to.released).length === 0) delete to.released;
      const i = to.slots.indexOf(m.slot);
      if (to.issuedTo && i >= 0 && i < to.issuedTo.length) to.issuedTo[i] = m.toOwner.toLowerCase();
    }
    if (!to.slots.includes(m.slot)) {
      // Aligned with `slots`, as for a mint: only while every slot so far has one.
      if ((to.issuedTo?.length ?? 0) === to.slots.length) (to.issuedTo ??= []).push(m.toOwner.toLowerCase());
      to.slots.push(m.slot);
    }
  } else {
    const i = to.slots.indexOf(m.slot);
    if (to.issuedTo && i < to.issuedTo.length) to.issuedTo[i] = m.toOwner.toLowerCase();
  }
  to.reissued = { ...to.reissued, [String(m.slot)]: m.toOwner.toLowerCase() };
  return persist();
}

/** The sale a ticket belongs to now. By event as well: a series id is the organiser's own text, not unique across events. */
export function saleHolding(eventId: string, seriesId: string, slot: number): TicketSale | undefined {
  ensureLoaded();
  return Object.values(store).find((s) => s.eventId === eventId && s.seriesId === seriesId && liveSlots(s).includes(slot));
}

/** The address of a ticket whose code has changed since it was minted; undefined for every other ticket. */
export function reissuedOwner(eventId: string, seriesId: string, slot: number): string | undefined {
  return saleHolding(eventId, seriesId, slot)?.reissued?.[String(slot)];
}

/** Every ticket of the event whose code has changed, by series and edition: one walk of the sales, for a whole set of check-ins. */
export function reissuedOwners(eventId: string, key: (t: { seriesId: string; edition: number }) => string): Map<string, string> {
  ensureLoaded();
  const out = new Map<string, string>();
  for (const s of Object.values(store)) {
    if (s.eventId !== eventId || !s.seriesId || !s.reissued) continue;
    const live = new Set(liveSlots(s));
    for (const [slot, owner] of Object.entries(s.reissued)) {
      if (live.has(Number(slot))) out.set(key({ seriesId: s.seriesId, edition: Number(slot) + 1 }), owner);
    }
  }
  return out;
}

/** The address a ticket was last issued to, by the sale it belongs to now; undefined when not on record. */
export function issuedOwner(eventId: string, seriesId: string, slot: number): string | undefined {
  return ownerIn(saleHolding(eventId, seriesId, slot), slot);
}

/** The address of a ticket this sale holds. */
export const ownerIn = (sale: TicketSale | undefined, slot: number): string | undefined =>
  sale?.reissued?.[String(slot)] ?? sale?.issuedTo?.[sale.slots.indexOf(slot)];

export function isSaleVoid(sale: TicketSale): boolean {
  return !!(sale.voids?.refund || sale.voids?.dispute);
}

export const isTicketVoid = (sale: TicketSale, slot: number): boolean => isSaleVoid(sale) || !!sale.takenBack?.includes(slot);

/** This ticket lets nobody in any more; the rest of the sale is untouched. Safe to repeat. False unless it is on disk. */
export function takeBackTicket(sessionId: string, slot: number): boolean {
  ensureLoaded();
  const sale = store[sessionId];
  if (!sale || !liveSlots(sale).includes(slot)) return false;
  if (!sale.takenBack?.includes(slot)) sale.takenBack = [...(sale.takenBack ?? []), slot];
  return persist();
}

/** The state the refund handler moved a sale to. */
export interface RefundStateChange {
  voided: boolean;
  /** A refund void was lifted (the full refund failed or was cancelled). */
  unvoided: boolean;
  /** A partial refund above our own that no operator has acknowledged. */
  partialAlarm: boolean;
  /** Whether the new state reached disk. False = applied in memory only; the caller must retry. */
  persisted: boolean;
}

/**
 * Apply Stripe's CURRENT refund total for a sale's charge. Idempotent and
 * order-free: the same totals always produce the same state, so a replayed or
 * out-of-order event cannot move a sale anywhere a fresh read would not.
 *
 *   refunded >= charged            -> every slot void (covers cancellation)
 *   ours < refunded < charged      -> partial: void nothing, flag + alarm
 *                                     (ticket sales only — a sale with an eventId)
 *   refunded <= ours               -> our own refund only: nothing to do
 *
 * RESALE. `resale.seller` is the part of `refunded` paid for tickets that moved to another
 * buyer, `resale.unwind` the part for resold tickets this buyer never got (refund-mark.ts).
 * Neither is the organiser refunding this order. Once a ticket was sold on, "full" means
 * everything paid for the tickets still here: the booking fee of one sold on is never
 * returned, so the charge itself would never be reached and the rest never voided.
 */
export function applyRefundState(
  sessionId: string,
  refunded: number,
  charged: number,
  resale: { seller: number; unwind: number } = { seller: 0, unwind: 0 },
  now: Date = new Date(),
): RefundStateChange | null {
  ensureLoaded();
  const sale = store[sessionId];
  if (!sale) return null;
  const at = now.toISOString();
  const wasVoid = !!sale.voids?.refund;
  const released = releasedCount(sale);
  /** Refunded for the tickets that are, or should have been, this buyer's. */
  const forThisOrder = refunded - resale.seller;
  const full =
    charged > 0 &&
    (refunded >= charged ||
      (released > 0 && liveSlots(sale).length > 0 && forThisOrder >= charged - ticketsShare(charged, sale.quantity, released)));

  sale.refunded = refunded;
  sale.refundCheckedAt = at;

  if (full && !wasVoid) {
    sale.voids = { ...sale.voids, refund: { at } };
  } else if (!full && wasVoid) {
    delete sale.voids!.refund;
    if (Object.keys(sale.voids!).length === 0) delete sale.voids;
  }

  // Only a ticket sale can be partly refunded in a way the door cares about; a
  // shop order or a tampered session (no eventId) never raises the flag.
  const ours = (sale.autoRefunded ?? 0) + resale.unwind;
  if (!full && forThisOrder > ours && sale.eventId) {
    if (sale.partialRefund?.amount !== forThisOrder) sale.partialRefund = { amount: forThisOrder, seenAt: at };
  } else {
    delete sale.partialRefund;
  }

  const persisted = persist();
  return {
    voided: full && !wasVoid,
    unvoided: !full && wasVoid,
    partialAlarm: partialAlarmed(sale),
    persisted,
  };
}

function partialAlarmed(sale: TicketSale): boolean {
  if (!sale.partialRefund) return false;
  return sale.partialRefund.amount > (sale.partialRefundAcknowledged?.amount ?? 0);
}

/** The dispute view of one charge, reduced from Stripe's list (sale-refunds.ts). */
export interface DisputeReading {
  /** Any dispute whose funds are withdrawn and not given back: open chargeback, or lost. */
  chargeback: boolean;
  /** Any warning_* inquiry still open. */
  inquiry: boolean;
  /** Any dispute or inquiry waiting for evidence (needs_response / warning_needs_response). */
  needsResponse: boolean;
  /** Any dispute at all, open or closed. */
  any: boolean;
}

export interface DisputeStateChange {
  voided: boolean;
  /** A dispute void was lifted: the dispute was won (or withdrawn). */
  unvoided: boolean;
  /** Whether the new state reached disk. False = applied in memory only; the caller must retry. */
  persisted: boolean;
}

/**
 * Apply the charge's CURRENT disputes. Idempotent and order-free, like
 * `applyRefundState`. A chargeback voids every slot: the buyer's bank took the
 * money back, whatever the organiser does in Stripe. An inquiry voids nothing
 * (no funds move unless it escalates, which arrives as a status change).
 */
export function applyDisputeState(
  sessionId: string,
  reading: DisputeReading,
  now: Date = new Date(),
): DisputeStateChange | null {
  ensureLoaded();
  const sale = store[sessionId];
  if (!sale) return null;
  const at = now.toISOString();
  const wasVoid = !!sale.voids?.dispute;

  if (reading.chargeback && !wasVoid) {
    sale.voids = { ...sale.voids, dispute: { at } };
  } else if (!reading.chargeback && wasVoid) {
    delete sale.voids!.dispute;
    if (Object.keys(sale.voids!).length === 0) delete sale.voids;
  }

  if (reading.any) {
    sale.dispute = {
      state: reading.chargeback ? "chargeback" : reading.inquiry ? "inquiry" : "closed",
      needsResponse: reading.needsResponse,
      checkedAt: at,
    };
  } else {
    delete sale.dispute;
  }

  const persisted = persist();
  return { voided: reading.chargeback && !wasVoid, unvoided: !reading.chargeback && wasVoid, persisted };
}

/**
 * An operator has looked at a partial refund. Clears the alarm for THIS amount
 * only; a later, larger partial refund alarms again. `by` is required for the
 * same reason as the other ops acknowledgements: an alarm cleared by nobody is
 * an alarm nobody owns.
 */
export function acknowledgePartialRefund(
  sessionId: string,
  by: string,
  now: Date = new Date(),
): "acknowledged" | "none" | "not-persisted" {
  ensureLoaded();
  const sale = store[sessionId];
  if (!sale?.partialRefund) return "none";
  sale.partialRefundAcknowledged = { amount: sale.partialRefund.amount, at: now.toISOString(), by };
  // An operator request: reporting "acknowledged" for a write that did not land
  // is worse than failing loudly (persist.ts).
  return persist() ? "acknowledged" : "not-persisted";
}

/**
 * Void slots of one on-chain event on one contract (`contractKey`), sorted.
 * The contract is required: a v2 event id is keccak(sponsor, nonce), so a
 * successor contract with the same sponsor can reuse it (#563). While the file
 * is unreadable this answers from what this process recorded since boot — fail
 * OPEN, with the health alarm up.
 */
export function voidedSlots(onChainEventId: string, contract: string): number[] {
  ensureLoaded();
  const id = onChainEventId.toLowerCase();
  const key = contract.toLowerCase();
  const out = new Set<number>();
  for (const sale of Object.values(store)) {
    if (sale.onChainEventId !== id || sale.contract !== key) continue;
    for (const slot of liveSlots(sale)) if (isTicketVoid(sale, slot)) out.add(slot);
  }
  return [...out].sort((a, b) => a - b);
}

export type SlotRefundState = "refunded" | "disputed" | "partial";

/**
 * Refund state per slot of one on-chain event on one contract, for the
 * organiser's orders view. `partial` marks every ticket of a partly refunded
 * order: the refund is on the order, not on a ticket, so which ticket it was
 * for is not known here. Contract required, as for `voidedSlots`.
 */
export function slotRefundStates(onChainEventId: string, contract: string): Map<number, SlotRefundState> {
  ensureLoaded();
  const id = onChainEventId.toLowerCase();
  const key = contract.toLowerCase();
  const out = new Map<number, SlotRefundState>();
  for (const sale of Object.values(store)) {
    if (sale.onChainEventId !== id || sale.contract !== key) continue;
    const state: SlotRefundState | null = sale.voids?.refund
      ? "refunded"
      : sale.voids?.dispute
        ? "disputed"
        : sale.partialRefund
          ? "partial"
          : null;
    if (state) for (const slot of liveSlots(sale)) out.set(slot, state);
  }
  return out;
}

/**
 * When each slot of one on-chain event on one contract was paid for, for the
 * organiser's orders view (the chain and the sealed order carry no time). A
 * record without `paidAt` gives the time it was recorded, which is the same
 * moment unless the webhook arrived late. Contract required, as for `voidedSlots`.
 */
export function slotPaidTimes(onChainEventId: string, contract: string): Map<number, string> {
  ensureLoaded();
  const id = onChainEventId.toLowerCase();
  const key = contract.toLowerCase();
  const out = new Map<number, string>();
  for (const sale of Object.values(store)) {
    if (sale.onChainEventId !== id || sale.contract !== key) continue;
    for (const slot of liveSlots(sale)) out.set(slot, sale.paidAt ?? sale.recordedAt);
  }
  return out;
}

/**
 * Slots whose ticket moved to another sale, with the order and address it has now. The
 * ledger's own orderRef stays the first buyer's, so every reader of orders by slot needs
 * this. `owner` "" = not on record: no address matches it, so nobody's order is shown.
 */
export function movedSlots(onChainEventId: string, contract: string): Map<number, { owner: string; root: string | null }> {
  ensureLoaded();
  const id = onChainEventId.toLowerCase();
  const key = contract.toLowerCase();
  const sales = Object.values(store).filter((s) => s.onChainEventId === id && s.contract === key);
  const left = new Set(sales.flatMap((s) => Object.keys(s.released ?? {}).map(Number)));
  const out = new Map<number, { owner: string; root: string | null }>();
  if (left.size === 0) return out;
  for (const sale of sales) {
    for (const slot of liveSlots(sale)) {
      if (left.has(slot)) out.set(slot, { owner: sale.reissued?.[String(slot)] ?? "", root: sale.orderRef ?? null });
    }
  }
  return out;
}

/** The same for every ticket of the event, with the address our record has: for when nobody can say which are being moved. */
export function issuedSlots(onChainEventId: string, contract: string): Map<number, { owner: string; root: string | null }> {
  ensureLoaded();
  const id = onChainEventId.toLowerCase(), key = contract.toLowerCase(), out = new Map<number, { owner: string; root: string | null }>();
  for (const sale of Object.values(store)) {
    if (sale.onChainEventId !== id || sale.contract !== key) continue;
    for (const slot of liveSlots(sale)) out.set(slot, { owner: ownerIn(sale, slot) ?? "", root: sale.orderRef ?? null });
  }
  return out;
}

/** How many times a ticket of this event has changed sale: goes up on every resale, even of one ticket twice. */
export function moveCount(onChainEventId: string, contract: string): number {
  ensureLoaded();
  const id = onChainEventId.toLowerCase();
  const key = contract.toLowerCase();
  let n = 0;
  for (const s of Object.values(store)) if (s.onChainEventId === id && s.contract === key) n += Object.keys(s.released ?? {}).length;
  return n;
}

/** Ops view: sales carrying a void, a partial refund or a dispute, newest first. */
export function listFlaggedSales(): TicketSale[] {
  ensureLoaded();
  return Object.values(store)
    .filter((s) => (isSaleVoid(s) && liveSlots(s).length > 0) || s.partialRefund || (s.dispute && s.dispute.state !== "closed"))
    .sort((a, b) => b.recordedAt.localeCompare(a.recordedAt));
}

// ---------------------------------------------------------------------------
// Health
// ---------------------------------------------------------------------------

export interface TicketSalesHealth {
  ok: boolean;
  records: number;
  /** Sales with tickets whose slots are void. */
  voidedSales: number;
  /** Partial refunds above our own that no operator has acknowledged — the alarm. */
  partialRefunds: number;
  /** Disputes or inquiries waiting for evidence in Stripe — the alarm (a deadline runs). */
  disputesNeedingResponse: number;
  /** Chargebacks open or lost (tickets void). */
  chargebacks: number;
  /** Inquiries open (tickets still valid). */
  inquiries: number;
  /** The file exists but could not be read: voids are off and nothing is persisted. */
  fileUnreadable: boolean;
}

/** Counts only: this endpoint is public. The ops route has the records. */
export function ticketSalesHealth(): TicketSalesHealth {
  ensureLoaded();
  let voidedSales = 0;
  let partialRefunds = 0;
  let disputesNeedingResponse = 0;
  let chargebacks = 0;
  let inquiries = 0;
  for (const sale of Object.values(store)) {
    // A slotless sale (a shop order, a sale that minted nothing) voids no ticket.
    if (isSaleVoid(sale) && liveSlots(sale).length > 0) voidedSales++;
    if (partialAlarmed(sale)) partialRefunds++;
    if (sale.dispute?.needsResponse) disputesNeedingResponse++;
    if (sale.dispute?.state === "chargeback") chargebacks++;
    if (sale.dispute?.state === "inquiry") inquiries++;
  }
  return {
    ok: partialRefunds === 0 && disputesNeedingResponse === 0 && !fileUnreadable,
    records: Object.keys(store).length,
    voidedSales,
    partialRefunds,
    disputesNeedingResponse,
    chargebacks,
    inquiries,
    fileUnreadable: fileUnreadable !== null,
  };
}

/** Tests only — forget in-memory state so the next call reads the file afresh. */
export function __resetForTests(): void {
  store = {};
  byPaymentIntent.clear();
  seatsMinted.clear();
  loaded = false;
  fileUnreadable = null;
}
