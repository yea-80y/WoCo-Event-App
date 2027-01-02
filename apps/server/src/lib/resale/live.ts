/** Production wiring for resale, apart from the rules so their tests import no env, disk or network. */

import { buildTicketCanonicalMessage } from "@woco/shared";
import { verifyMessage } from "ethers";
import { isOrderErased, ledgerReadable } from "../attendee-batch/ledger.js";
import { isLetIn } from "../checkin/store.js";
import { getFromAddress } from "../email/client.js";
import { sendEmail } from "../email/send.js";
import { cancellationGate } from "../event/cancellations.js";
import { hashEmail } from "../event/claim-service.js";
import { chainEventEndMsAt } from "../event/end-date-guard.js";
import { registrationContractFor } from "../event/onchain-registry.js";
import { getSettledEvent } from "../event/service.js";
import { bindingOf, bindingsReadable } from "../gate/store.js";
import { holdsOnReturns } from "../event/reservation-store.js";
import { errorClass } from "../http/error-class.js";
import { isGloballySuppressed } from "../marketing/suppression-store.js";
import { allowedAppUrls } from "../site/deploy-config.js";
import { getStripe } from "../stripe/client.js";
import { maskEmail } from "../stripe/checkout-status.js";
import { isPersisting, issuedOwner, isSaleVoid, saleHolding } from "../stripe/ticket-sales.js";
import { buyerEmailNow } from "../ticket-hold/contact-live.js";
import { movesOfSale, ticketMoving } from "../ticket-move/store.js";
import { eventVerdict } from "../takedown/gate.js";
import { closeStaleListings, type ListDeps } from "./list.js";
import { CARD_LIMIT, cardTag } from "./card-limit.js";
import { dropCardTags, fateOfListing, resalesReadable, soldForCard } from "./resales.js";
import { trimToStock } from "./trim.js";
import { resaleStopped } from "./stops.js";
import { closeListing, getListing, listingFor, listingsReadable, liveListings, newestListing, openListing, openListings, pruneListings, setWinding } from "./store.js";
import { settleWinding } from "./winding.js";

export const liveListDeps: ListDeps = {
  // An unreadable attendee ledger would call an erased order live.
  salesReadable: () => isPersisting() && ledgerReadable() && bindingsReadable(),
  saleHolding,
  issuedOwner,
  isSaleVoid,
  isOrderErased: (sale) => !!sale.orderRef && isOrderErased(sale.orderRef),
  cancellationGate,
  contentVerdict: eventVerdict,
  resaleStopped,
  getEvent: getSettledEvent,
  contractFor: registrationContractFor,
  eventEndMs: chainEventEndMsAt,
  isLetIn,
  bindingOf,
  ticketMoving,
  movesOfSale,
  ticketSigner: ({ onChainEventId, seriesId, edition, sig }) => {
    try {
      return verifyMessage(buildTicketCanonicalMessage({ onChainEventId, seriesId, edition }), sig).toLowerCase();
    } catch {
      return null;
    }
  },
  buyerEmail: buyerEmailNow,
  isUnreachable: (email) => isGloballySuppressed(hashEmail(email)),
  maskEmail,
  send: (to, mail, context) => sendEmail({ from: getFromAddress(), to: [to], ...mail }, { priority: "transactional", addressFree: true, context }),
  // In the fragment: a link that acts for the payer reaches no server log.
  linkFor: (token) => `${allowedAppUrls()[0]}/#/resale/${token}`,
  listingsReadable,
  listingFor,
  getListing,
  openListings,
  newestListing,
  pruneListings,
  openListing,
  closeListing: (id, closedFor, now) => {
    const l = getListing(id), done = closeListing(id, closedFor, now);
    if (done && l) void trimToStock(l.eventId, l.seriesId);
    return done;
  },
  setWinding,
  settleWinding,
  holdsOnReturns,
  fateOfListing,
  resalesReadable: (eventId) => resalesReadable({ eventId }),
  cardLimit: CARD_LIMIT,
  sellerCard: async (sale, eventId) => {
    const pi = await getStripe().paymentIntents.retrieve(sale.paymentIntentId, { expand: ["latest_charge"] }, { stripeAccount: sale.connectedAccountId });
    const charge = typeof pi.latest_charge === "object" ? pi.latest_charge : null;
    if (!charge) throw new Error("no charge on the payment");
    const fingerprint = charge.payment_method_details?.card?.fingerprint;
    // Without one the limit does nothing for this payment: worth knowing if it happens a lot.
    if (!fingerprint) console.warn(`[resale] ${sale.sessionId}: Stripe gave no card fingerprint, counted by payment`);
    return cardTag(eventId, fingerprint ? { fingerprint } : { paymentIntentId: sale.paymentIntentId });
  },
  liveListings,
  soldForCard,
  dropCardTags,
  now: () => Date.now(),
};

let sweeping = false;
export async function sweepResaleListings(): Promise<void> {
  if (sweeping) return;
  sweeping = true;
  try {
    await closeStaleListings(liveListDeps);
  } catch (err) {
    console.error("[resale] sweep failed:", errorClass(err));
  } finally {
    sweeping = false;
  }
}
