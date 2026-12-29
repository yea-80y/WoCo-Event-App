/**
 * Production wiring for `fulfilPaidSession` (#314): every `FulfilmentDeps`
 * method bound to the real module. Kept apart from the orchestration so the
 * orchestration file imports nothing that reads env, disk or the network —
 * the test suite imports THAT file with fakes, and this one only from the
 * webhook route.
 *
 * Each adapter keeps the failure contract its interface method promises; see
 * the comments on `FulfilmentDeps` before changing one.
 */

import { Wallet } from "ethers";
import { getStripe } from "./client.js";
import { hashEmail } from "../event/claim-service.js";
import { getEvent } from "../event/service.js";
import { chainEventEndMsAt } from "../event/end-date-guard.js";
import { lookupOnChainEventId, registrationSeatingFor, saleContractFor } from "../event/onchain-registry.js";
import { contractKey } from "../chain/event-contract.js";
import { recordHeld, flagForRecheck } from "./payout-ledger.js";
import { getOrganiserByStripeAccount } from "./accounts.js";
import { storeAttendeePayload, storeHeldOrder } from "../attendee-batch/writer.js";
import { markHeldPaid, releaseHeldOrder } from "../attendee-batch/held-orders.js";
import { getOrderRecord, isOrderErased } from "../attendee-batch/ledger.js";
import { fetchOrderKey } from "@woco/shared";
import { BEE_URL } from "../../config/swarm.js";
import { batchClaimForOnChain, batchClaimSeatsOnChain, generateBurner, ON_CHAIN_BATCH_MAX } from "../chain/sponsor-wallet.js";
import { orderKeys } from "../ledger3-mint/keys.js";
import { signedBefore, whatBecameOf } from "../ledger3-mint/look.js";
import { bindingOf, bindTicket } from "../gate/store.js";
import { claimSeatedHold, consume as consumeReservation, holdFilled, settleSeatedHold } from "../event/reservation-store.js";
import { captureCheckoutConsent } from "../marketing/consent-capture.js";
import { recordAttendeeEmail } from "../event/attendee-index.js";
import { resolveSiteEventSigner } from "../site/service.js";
import { organiserSiteTheme } from "../ticket-hold/organiser-site.js";
import { sendTicketEmail } from "../../routes/tickets.js";
import { sealDoorEntries } from "../checkin/door-entries.js";
import { holdTickets } from "../ticket-hold/store.js";
import { recordFailure } from "../email/failure-ledger.js";
import { takingSales } from "./in-flight.js";
import { beginPaidOrder, closePaidOrder, paidOrder } from "./paid-orders.js";
import { mintJournal, orderTaken } from "./paid-orders-live.js";
import { recordPendingRefund } from "./pending-refunds.js";
import { noteFeeReturned } from "./first-sales.js";
import { getSale, mintedSeats, recordAutoRefund, recordSaleSlots, recordTicketsEmailed, orderRefInOtherSale } from "./ticket-sales.js";
import { addRefundRow, cancellationGate } from "../event/cancellations.js";
import { kickCancellationRefunds } from "./cancellation-refunds.js";
import { liveCancellationRefundDeps } from "./cancellation-refunds-live.js";
import { eventKeys } from "../keyring/event-keys.js";
import { FEATURES } from "@woco/shared";
import { newHoldingSecret } from "@woco/shared/holding/derive";
import { signTicketHolding } from "@woco/shared/holding/receipt";
import { getHolding, noteHoldingMissed } from "../holding/store.js";
import { keepHoldingReceipts } from "../holding/keep.js";
import { recordSaleReceipts } from "./ticket-sales.js";
import { trimToStock } from "../resale/trim.js";
import { claimForOrder } from "../resale/match.js";
import { liveMatchDeps } from "../resale/match-live.js";
import type { Burner, FulfilmentDeps } from "./fulfilment.js";

/**
 * A one-time ticket key. Its private key never leaves this closure: it signs the
 * ticket's QR and, with receipts on, the ticket's receipt, then goes with the burner.
 */
function burnerOf(wallet: { address: string; privateKey: string; signMessage(message: string): Promise<string> }): Burner {
  const key = () => Buffer.from(wallet.privateKey.slice(2), "hex");
  return {
    address: wallet.address,
    signMessage: (message) => wallet.signMessage(message),
    signHolding: (target, holding) => signTicketHolding(target, holding, key()),
  };
}

/**
 * The order key a held ticket is sealed to, by its ref. Content-addressed and verified
 * against the ref, so a cached copy is as good as a fresh one: one bee read per key per
 * process, not one per sale ahead of the buyer's email (`door-key.ts` does the same).
 */
const holdKeys = new Map<string, Uint8Array>();
export async function holdKey(ref: string): Promise<Uint8Array> {
  const cached = holdKeys.get(ref);
  if (cached) return cached;
  const pk = await fetchOrderKey(ref, BEE_URL);
  if (holdKeys.size >= 1000) holdKeys.delete(holdKeys.keys().next().value!);
  holdKeys.set(ref, pk);
  return pk;
}

export const liveFulfilmentDeps: FulfilmentDeps = {
  hashEmail,
  resolveSiteEventSigner,
  getEvent,
  eventKeys,
  chainEventEndMs: (onChainEventId, contract) => chainEventEndMsAt(contract, onChainEventId),
  lookupOnChainEventId,
  saleContractFor,
  recordHeldPayout: (entry) => {
    recordHeld(entry);
  },
  flagPayoutRecheck: (sessionId) => {
    flagForRecheck(sessionId);
  },
  getOrganiserByStripeAccount,
  storeOrderBlob: (data, meta) => storeAttendeePayload(data, { kind: "fallback", ...meta }),
  claimHeldOrder: (ref, sessionId, emailHash, retainMonths) => markHeldPaid(ref, sessionId, Date.now(), { emailHash, retainMonths }),
  storeHeldOrder: (ref) => storeHeldOrder(ref),
  releaseHeldOrder: (ref) => releaseHeldOrder(ref),
  isOrderStored: (ref) => !!getOrderRecord(ref) && !isOrderErased(ref),
  fetchOrderKey: (ref) => fetchOrderKey(ref, BEE_URL),
  orderRefInOtherSale,
  generateBurner: () => burnerOf(generateBurner()),
  orderBurners: (order, mustExist) => orderKeys(order, mustExist).map((key) => burnerOf(new Wallet("0x" + Buffer.from(key).toString("hex")))),
  holdingReceiptsOn: () => FEATURES.holdingReceiptsAllowed,
  holdingRequest: (sessionId) => {
    const r = getHolding(sessionId);
    return r && r.keep === "account" && !r.issued ? r : null;
  },
  newHoldingSecret,
  keepHoldingReceipts: (input) => keepHoldingReceipts(input),
  recordSaleReceipts: (sessionId, receipts) => {
    recordSaleReceipts(sessionId, receipts);
  },
  noteHoldingMissed: (sessionId, why) => noteHoldingMissed(sessionId, why),
  batchClaimForOnChain,
  onChainBatchMax: ON_CHAIN_BATCH_MAX,
  registrationSeatingFor,
  // Our own sales' seats on the contract the record names: a lapsed hold whose seats were
  // sold meanwhile refunds rather than broadcast a mint the ledger would refuse. Its own are
  // no rival's: an order run again to be finished may have them on its sale already.
  claimSeatedHold: (reservationId, sessionId, eventId, seriesId) => {
    const id = lookupOnChainEventId(eventId, seriesId);
    const sale = saleContractFor(eventId, seriesId);
    const minted = id && sale.ok ? mintedSeats(id, contractKey(sale.contract), sessionId) : new Set<number>();
    return claimSeatedHold(reservationId, sessionId, eventId, seriesId, minted);
  },
  batchClaimSeatsOnChain,
  orderTaken,
  signedBefore: (sessionId) => signedBefore(paidOrder(sessionId), (o) => whatBecameOf(o, getSale(sessionId)?.slots ?? [])),
  beginPaidOrder,
  mintJournal,
  closePaidOrder: (sessionId, how) => void closePaidOrder(sessionId, how),
  takingSales,
  saleRefunded: (sessionId) => !!getSale(sessionId)?.voids?.refund,
  now: () => Date.now(),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  settleSeatedHold,
  recordSaleSlots,
  recordTicketsEmailed: (sessionId) => {
    recordTicketsEmailed(sessionId);
  },
  recordAutoRefund,
  // Bound by an earlier run of this order is bound.
  bindTicket: (b) => {
    if (bindTicket(b)) return true;
    const had = bindingOf(b.eventId, b.seriesId, b.edition);
    return had?.parentAddress === b.parentAddress.toLowerCase() && had.owner === b.owner?.toLowerCase();
  },
  consumeReservation,
  cancellationGate,
  enqueueCancellationRefund: ({ eventId, sessionId, paymentIntentId, account }) => {
    if (!addRefundRow(eventId, { sessionId, paymentIntentId, account })) {
      throw new Error(`event ${eventId} has no cancellation record`);
    }
    void kickCancellationRefunds(liveCancellationRefundDeps).catch(() => undefined);
  },
  createRefund: async (params, connectedAccountId, idempotencyKey) => {
    // Direct-charge sessions: the refund must go through the connected account.
    const refund = await getStripe().refunds.create(params, {
      ...(connectedAccountId ? { stripeAccount: connectedAccountId } : {}),
      idempotencyKey,
    });
    // No amount = the whole charge, so our fee goes back in full (first-sales.ts).
    if (params.refund_application_fee && params.amount === undefined) noteFeeReturned();
    return { id: refund.id };
  },
  recordPendingRefund: (input) => {
    recordPendingRefund(input);
  },
  holdFilled,
  trimToStock: (eventId, seriesId) => void trimToStock(eventId, seriesId),
  claimResales: (order, filled) => claimForOrder(order, liveMatchDeps, filled),
  captureCheckoutConsent,
  recordAttendeeEmail,
  holdTicketCopy: (input) => holdTickets(input, holdKey),
  getSiteTheme: (siteId, eventId) => organiserSiteTheme(siteId, eventId),
  sendTicketEmail,
  sealDoorEntries: (eventId, tickets, who) => sealDoorEntries(eventId, tickets, who),
  recordUndeliveredTicket: ({ to, subject, error, context }) => {
    // The mailer never saw this message (render/config failure), so nothing
    // else will write it. `attempts: 0` says exactly that to the ops view, and
    // `retryable: false` keeps it out of the drain worker, which has no message
    // body to re-send — an operator re-issues from the session id in `context`.
    recordFailure({
      kind: "transactional",
      recipients: [to],
      recipientHashes: [hashEmail(to)],
      subject,
      provider: "none",
      error,
      attempts: 0,
      retryable: false,
      context,
    });
  },
};
