/** Production wiring for corrected buyer addresses, apart from `contact.ts` so its tests import no env or network. */

import { hashEmail } from "../event/claim-service.js";
import { eventKeys } from "../keyring/event-keys.js";
import { sellableKeys } from "../keyring/sale-keys.js";
import { getStripe } from "../stripe/client.js";
import { holdKey } from "../stripe/fulfilment-live.js";
import { getSale, setSaleContact } from "../stripe/ticket-sales.js";
import { CONTACT_METADATA_KEY, correctContact, currentBuyerEmail, type ContactDeps } from "./contact.js";

const deps: ContactDeps = {
  getSale,
  hashEmail,
  orderKeyRef: async (eventId) => {
    const k = sellableKeys(await eventKeys(eventId));
    return k.ok ? k.keys.orderKeyRef : null;
  },
  fetchOrderKey: holdKey,
  setSaleContact,
  // Metadata merges: the payment's other keys stay as they are.
  setPaymentContact: async (sale, email) => {
    await getStripe().paymentIntents.update(sale.paymentIntentId, { metadata: { [CONTACT_METADATA_KEY]: email } }, { stripeAccount: sale.connectedAccountId });
  },
  now: () => Date.now(),
};

// Declarations, not consts: this file and the ones that read them import each other.
export function correctBuyerContact(sessionId: string, email: string): Promise<void> {
  return correctContact(sessionId, email, deps);
}

export function buyerEmailNow(sessionId: string, account: string): Promise<string | null> {
  return currentBuyerEmail(sessionId, account, {
    getSale,
    hashEmail,
    paymentContact: async (sale) => {
      const pi = await getStripe().paymentIntents.retrieve(sale.paymentIntentId, {}, { stripeAccount: sale.connectedAccountId });
      return pi.metadata?.[CONTACT_METADATA_KEY] || null;
    },
    // Never `metadata.claimerEmail`: that is the unverified body value, and #749 removes it.
    checkoutEmail: async (id, acct) => {
      const session = await getStripe().checkout.sessions.retrieve(id, {}, { stripeAccount: acct });
      return session.customer_details?.email || session.customer_email || null;
    },
  });
}
