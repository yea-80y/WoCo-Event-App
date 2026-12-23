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
  now(): number;
}

/**
 * Record the corrected address. Never throws: the tickets have gone to it already, and each
 * copy is made even when the other fails. The caller holds the sale's place against an
 * erasure (`inFlight`, or the move's own step).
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
  if (!deps.setSaleContact(sessionId, { toHash, at: new Date(deps.now()).toISOString(), ...(box ? { box } : {}), ...(onPayment ? { onPayment: true as const } : {}) })) {
    console.error(`[ticket-hold] ${sessionId}: the corrected address could not be recorded`);
  }
}

export interface BuyerEmailReads {
  getSale(sessionId: string): TicketSale | undefined;
  hashEmail(email: string): string;
  /** `metadata.woco_contact` of the sale's payment. */
  paymentContact(sale: TicketSale): Promise<string | null>;
  /** The address the buyer paid with. */
  checkoutEmail(sessionId: string, account: string): Promise<string | null>;
}

/**
 * Where to write to this sale's buyer now, read from Stripe each time. Null = nowhere,
 * including a corrected address whose copy is missing or changed. Throws on transport.
 */
export async function currentBuyerEmail(sessionId: string, account: string, reads: BuyerEmailReads): Promise<string | null> {
  const sale = reads.getSale(sessionId);
  if (sale?.contact) {
    const corrected = await reads.paymentContact(sale);
    if (corrected && reads.hashEmail(corrected) === sale.contact.toHash) return corrected;
    console.error(`[ticket-hold] ${sessionId}: the corrected address on the payment is missing or changed: not writing to the old one`);
    return null;
  }
  return reads.checkoutEmail(sessionId, account);
}
