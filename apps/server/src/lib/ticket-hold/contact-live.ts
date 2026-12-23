/** Production wiring for corrected buyer addresses, apart from `contact.ts` so its tests import no env or network. */

import { isOrderErased, ledgerReadable } from "../attendee-batch/ledger.js";
import { erasureStarted } from "../attendee-batch/order-gateway.js";
import { failuresForHash } from "../email/failure-ledger.js";
import { hashEmail } from "../event/claim-service.js";
import { eventKeys } from "../keyring/event-keys.js";
import { sellableKeys } from "../keyring/sale-keys.js";
import { getStripe } from "../stripe/client.js";
import { holdKey } from "../stripe/fulfilment-live.js";
import { correctedSales, getSale, setSaleContact, type TicketSale } from "../stripe/ticket-sales.js";
import { hasOpenMove } from "../ticket-move/store.js";
import { CONTACT_METADATA_KEY, contactsHealth, correctContact, currentBuyerEmail, repairContacts, type ContactDeps } from "./contact.js";
import { inFlight } from "./resend.js";

const deps: ContactDeps = {
  getSale,
  hashEmail,
  orderKeyRef: async (eventId) => {
    const k = sellableKeys(await eventKeys(eventId));
    return k.ok ? k.keys.orderKeyRef : null;
  },
  fetchOrderKey: holdKey,
  setSaleContact,
  // Begun is enough: an erasure that stopped half way is finished later, over this.
  mayKeep: (sale) => ledgerReadable() && !(sale.orderRef && erasureStarted(sale.orderRef)),
  // Metadata merges: the payment's other keys stay as they are. Retried by the SDK under one
  // idempotency key: nobody holds this address once the request that brought it is over.
  setPaymentContact: async (sale, email) => {
    await getStripe().paymentIntents.update(sale.paymentIntentId, { metadata: { [CONTACT_METADATA_KEY]: email } }, { stripeAccount: sale.connectedAccountId, maxNetworkRetries: 3 });
  },
  now: () => Date.now(),
};

// Declarations, not consts: this file and the ones that read them import each other.
export function correctBuyerContact(sessionId: string, email: string): Promise<void> {
  return correctContact(sessionId, email, deps);
}

async function paymentContact(sale: TicketSale): Promise<string | null> {
  const pi = await getStripe().paymentIntents.retrieve(sale.paymentIntentId, {}, { stripeAccount: sale.connectedAccountId });
  return pi.metadata?.[CONTACT_METADATA_KEY] || null;
}

function hold(sessionId: string): (() => void) | null {
  if (inFlight.has(sessionId) || hasOpenMove(sessionId)) return null;
  inFlight.add(sessionId);
  return () => void inFlight.delete(sessionId);
}

let repairing = false;
export async function repairBuyerContacts(): Promise<void> {
  if (repairing) return;
  repairing = true;
  try {
    await repairContacts({
      ...deps,
      correctedSales,
      knownAddress: (toHash) => failuresForHash(toHash).flatMap((f) => f.recipients).find((r) => r.hash === toHash && r.address)?.address ?? null,
      paymentContact,
      hold,
    });
  } finally {
    repairing = false;
  }
}

/** An operator gives back a corrected address nothing here holds any more. Only the very one recorded is taken. */
export async function restoreBuyerContact(sessionId: string, email: string): Promise<"restored" | "not-that-address" | "erased" | "busy" | "failed"> {
  const sale = getSale(sessionId);
  const contact = sale?.contact;
  if (!contact || contact.toHash !== hashEmail(email)) return "not-that-address";
  if (!deps.mayKeep(sale)) return "erased";
  const release = hold(sessionId);
  if (!release) return "busy";
  try {
    await correctContact(sessionId, email, deps);
    const now = getSale(sessionId)?.contact;
    return now?.onPayment && now.box ? "restored" : "failed";
  } finally {
    release();
  }
}

export const buyerContactsHealth = () => contactsHealth(correctedSales(), deps.mayKeep);

export function buyerEmailNow(sessionId: string, account: string): Promise<string | null> {
  return currentBuyerEmail(sessionId, account, {
    getSale,
    hashEmail,
    paymentContact,
    isErased: (sale) => ledgerReadable() && !!sale.orderRef && isOrderErased(sale.orderRef),
    // Never `metadata.claimerEmail`: that is the unverified body value, and #749 removes it.
    checkoutEmail: async (id, acct) => {
      const session = await getStripe().checkout.sessions.retrieve(id, {}, { stripeAccount: acct });
      return session.customer_details?.email || session.customer_email || null;
    },
  });
}
