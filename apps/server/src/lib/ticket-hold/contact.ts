/**
 * A buyer's address the organiser has corrected (#983: tickets resent, or replaced, to
 * another address than the one typed at checkout). Every later message about the order
 * must go there: the sealed order and Stripe's checkout both keep the typed one for good.
 *
 * Two copies, for two readers:
 *   - sealed to the organiser's order key on the sale record, for their order list,
 *     their messages to attendees and the door list they make;
 *   - on the Stripe payment (`metadata.woco_contact`), beside the address Stripe already
 *     holds, for WoCo's own service emails. This server keeps only its hash, and uses the
 *     Stripe copy only while it matches: anyone with that Stripe account can edit it. When
 *     it does not match, nothing is sent: the typed address is known to be the wrong one.
 *
 * The hash is recorded the moment the tickets have gone to the address, before either copy
 * is tried, so a copy that fails leaves "nobody" and never "the typed address". A missing
 * copy is made again by `repairContacts`; one that stays missing alarms on `/api/health`.
 */

import type { SealedBoxV2 } from "@woco/shared/crypto/sealed-box-shape";
import type { TicketSale } from "../stripe/ticket-sales.js";
import { errorClass } from "../http/error-class.js";

export const CONTACT_METADATA_KEY = "woco_contact";

export interface ContactDeps {
  getSale(sessionId: string): TicketSale | undefined;
  hashEmail(email: string): string;
  /** The order key this organiser's sales seal to now; null when there is none on record. */
  orderKeyRef(eventId: string): Promise<string | null>;
  fetchOrderKey(ref: string): Promise<Uint8Array>;
  setSaleContact(sessionId: string, contact: NonNullable<TicketSale["contact"]>): boolean;
  setPaymentContact(sale: TicketSale, email: string): Promise<void>;
  /** False once the order is erased, or when that cannot be read: no new copy of the address is made anywhere. */
  mayKeep(sale: TicketSale): boolean;
  now(): number;
}

/**
 * Record the corrected address: its hash before this returns to its caller, the copies after.
 * Never throws: the tickets have gone to it already, and each copy is made even when the
 * other fails. The caller holds the sale's place against an erasure (`inFlight`, or the
 * move's own step).
 */
export async function correctContact(sessionId: string, email: string, deps: ContactDeps): Promise<void> {
  const sale = deps.getSale(sessionId);
  if (!sale?.eventId || !sale.seriesId) return;
  const toHash = deps.hashEmail(email);
  if (sale.contact?.toHash === toHash && sale.contact.box && sale.contact.onPayment) return;

  // A copy already made for this address is kept: only the missing one is tried again.
  const had = sale.contact?.toHash === toHash ? sale.contact : undefined;
  let box: SealedBoxV2 | undefined = had?.box;
  let onPayment = had?.onPayment === true;
  const at = had?.at ?? new Date(deps.now()).toISOString();
  if (!had && !deps.setSaleContact(sessionId, { toHash, at })) console.error(`[ticket-hold] ${sessionId}: the corrected address could not be recorded`);
  if (!deps.mayKeep(sale)) return;
  if (!box) try {
    const root = sale.orderRef?.toLowerCase().replace(/^0x/, "");
    const ref = await deps.orderKeyRef(sale.eventId);
    if (!root || !ref) throw new Error("no order or no order key to seal to");
    const { sealBoxJson, orderContactSealContext } = await import("@woco/shared/crypto/sealed-box");
    box = await sealBoxJson(await deps.fetchOrderKey(ref), { v: 1, email }, orderContactSealContext(sale.eventId, sale.seriesId, root));
  } catch (err) {
    console.error(`[ticket-hold] ${sessionId}: the corrected address could not be sealed for the organiser:`, errorClass(err));
  }
  if (!onPayment) try {
    await deps.setPaymentContact(sale, email);
    onPayment = true;
  } catch (err) {
    console.error(`[ticket-hold] ${sessionId}: the corrected address is not on the Stripe payment:`, errorClass(err));
  }
  if (!deps.setSaleContact(sessionId, { toHash, at, ...(box ? { box } : {}), ...(onPayment ? { onPayment: true as const } : {}) })) {
    console.error(`[ticket-hold] ${sessionId}: the corrected address could not be recorded`);
  }
}

export interface RepairDeps extends ContactDeps {
  correctedSales(): TicketSale[];
  /** The address with this hash, where a ticket's failed email already keeps it; null when nowhere. */
  knownAddress(toHash: string): string | null;
  paymentContact(sale: TicketSale): Promise<string | null>;
  /** Take the sale's place against a resend, a replacement or an erasure; null when one of them has it. */
  hold(sessionId: string): (() => void) | null;
}

/** Make the copies that are missing, where the address is still to be had. */
export async function repairContacts(deps: RepairDeps): Promise<void> {
  for (const sale of deps.correctedSales()) {
    const { sessionId, contact } = sale;
    if (!contact || (contact.onPayment && contact.box) || !deps.mayKeep(sale)) continue;
    const release = deps.hold(sessionId);
    if (!release) continue;
    try {
      const email = deps.knownAddress(contact.toHash) ?? (await deps.paymentContact(sale)); // written, perhaps, with the answer lost
      if (email && deps.hashEmail(email) === contact.toHash) await correctContact(sessionId, email, deps);
    } catch (err) {
      console.error(`[ticket-hold] ${sessionId}: the corrected address could not be repaired:`, errorClass(err));
    } finally {
      release();
    }
  }
}

/** A copy missing this long: its buyer hears nothing (payment), or its organiser cannot see the address (seal). */
export const CONTACT_ALARM_MS = 30 * 60_000;

export function contactsHealth(corrected: TicketSale[], mayKeep: ContactDeps["mayKeep"], now = Date.now()): { ok: boolean; notOnPayment: number; notSealed: number } {
  const missing = corrected.filter((s) => s.contact && !(s.contact.onPayment && s.contact.box) && mayKeep(s));
  return {
    ok: !missing.some((s) => now - Date.parse(s.contact!.at) >= CONTACT_ALARM_MS),
    notOnPayment: missing.filter((s) => !s.contact!.onPayment).length,
    notSealed: missing.filter((s) => !s.contact!.box).length,
  };
}

/** The buyer's address was corrected and the new one cannot be had now. Not "no address": it may be back later. */
export class CorrectedAddressMissing extends Error {
  constructor() {
    super("the corrected address is missing from the payment, or was changed there");
    this.name = "CorrectedAddressMissing";
  }
}

export interface BuyerEmailReads {
  getSale(sessionId: string): TicketSale | undefined;
  hashEmail(email: string): string;
  /** `metadata.woco_contact` of the sale's payment. */
  paymentContact(sale: TicketSale): Promise<string | null>;
  /** The address the buyer paid with. */
  checkoutEmail(sessionId: string, account: string): Promise<string | null>;
  /** Known to be erased: no copy will ever be made again. */
  isErased(sale: TicketSale): boolean;
}

/**
 * Where to write to this sale's buyer now, read from Stripe each time. Null = the sale has no
 * address, or was erased before its corrected one was kept. Throws on transport, and `CorrectedAddressMissing`: callers try again later, and
 * never write to the typed address instead.
 */
export async function currentBuyerEmail(sessionId: string, account: string, reads: BuyerEmailReads): Promise<string | null> {
  const sale = reads.getSale(sessionId);
  if (sale?.contact) {
    const corrected = await reads.paymentContact(sale);
    if (corrected && reads.hashEmail(corrected) === sale.contact.toHash) return corrected;
    // Resent to the address they paid with: that copy is the same address.
    const typed = await reads.checkoutEmail(sessionId, account);
    if (typed && reads.hashEmail(typed) === sale.contact.toHash) return typed;
    if (reads.isErased(sale)) return null;
    throw new CorrectedAddressMissing();
  }
  return reads.checkoutEmail(sessionId, account);
}
