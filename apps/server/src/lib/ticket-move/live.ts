/**
 * Production wiring for ticket moves, kept apart from the engine so its tests import
 * nothing that reads env, disk or the network.
 */

import { isOrderErased, ledgerReadable } from "../attendee-batch/ledger.js";
import { multicall, staticCall, blockNumberCall, uintAt } from "@woco/shared/chain/multicall";
import { getChainRpcUrl, getSlotDataAt } from "../chain/event-contract.js";
import { reissueNeverLanded, reissueSlotLedger2, sponsorTxFate } from "../chain/event-contract-ledger.js";
import { generateBurner, getSponsorAddress } from "../chain/sponsor-wallet.js";
import { readCheckins } from "../checkin/store.js";
import { replaceDoorEntries } from "../checkin/door-entries.js";
import { forgetMovedSlot } from "../checkin/slot-owners.js";
import { recordFailure, resolveTicketFailure, unresolvedTicketFailures } from "../email/failure-ledger.js";
import { recordAttendeeEmail } from "../event/attendee-index.js";
import { cancellationGate } from "../event/cancellations.js";
import { hashEmail } from "../event/claim-service.js";
import { chainEventEndMsAt } from "../event/end-date-guard.js";
import { registrationContractFor } from "../event/onchain-registry.js";
import { getEvent } from "../event/service.js";
import { bindingOf, bindingsReadable, bindTicket, releaseMovedTicket } from "../gate/store.js";
import { eventKeys } from "../keyring/event-keys.js";
import { sellableKeys } from "../keyring/sale-keys.js";
import { isGloballySuppressed, suppressionStoreHealth } from "../marketing/suppression-store.js";
import { mayMove, moveMade } from "../resale/resales.js";
import { currentTicketSeats } from "../seating/ticket-seats.js";
import { alreadyLedgered } from "../stripe/fulfilment.js";
import { holdKey } from "../stripe/fulfilment-live.js";
import { getSale, liveSlots, isPersisting, isSaleVoid, issuedOwner, moveSaleSlot, recordResend, saleHolding, withdrawResend } from "../stripe/ticket-sales.js";
import { correctBuyerContact } from "../ticket-hold/contact-live.js";
import { dropDeadCopy, holdMovedTicket } from "../ticket-hold/store.js";
import { errorClass } from "../http/error-class.js";
import { sendTicketEmail } from "../../routes/tickets.js";
import { deliverMove, remediedRows, type DeliverDeps } from "./deliver.js";
import { resumeMoves, runMove, startMove, type MoveDeps } from "./engine.js";
import { liveListDeps } from "../resale/live.js";
import { offSaleFor } from "../resale/list.js";
import { allowReplacement, type ReplaceDeps } from "./replace.js";
import { hasOpenMove, movesOfSale, type TicketMove } from "./store.js";
import { settleMove, type SettleDeps } from "./settle.js";

const SLOT_OWNER = "17e7f2ff";

function sponsorKey(): string {
  const pk = process.env.WOCO_SPONSOR_PRIVATE_KEY;
  if (!pk) throw new Error("WOCO_SPONSOR_PRIVATE_KEY is not set");
  return pk;
}

const settleDeps: SettleDeps = {
  moveSaleSlot,
  releaseMovedTicket,
  dropDeadCopy,
  forgetMovedSlot,
  blockAfter: async (m) => {
    const [block, owner] = await multicall(
      getChainRpcUrl(m.contract.chainId),
      [blockNumberCall(m.contract.chainId), { target: m.contract.address, data: staticCall(SLOT_OWNER, m.onChainEventId, m.slot) }],
      [32, 32],
    );
    if (!block || !owner) throw new Error("the slot could not be read");
    if (uintAt(owner, 0) !== BigInt(m.toOwner)) throw new Error("this node has not seen the move yet");
    return uintAt(block, 0);
  },
};

const erased = (orderRef: string | undefined) => !!orderRef && isOrderErased(orderRef);

/** One row on the organiser's undelivered list, for a ticket nobody could be sent. */
function recordUndelivered(m: TicketMove, to: string, title: string, error: string, code?: string): void {
  recordFailure({
    kind: "transactional",
    recipients: [to],
    recipientHashes: [hashEmail(to)],
    subject: `Your ticket — ${title}`,
    provider: "none",
    error,
    ...(code ? { code } : {}),
    attempts: 0,
    retryable: false,
    context: { stripeSessionId: m.toSession, eventId: m.eventId, ticketMove: m.id },
  });
}

export const deliverDeps: DeliverDeps = {
  orderKeyRef: async (eventId) => {
    const k = sellableKeys(await eventKeys(eventId));
    return k.ok ? k.keys.orderKeyRef : null;
  },
  holdMovedTicket: (input) => holdMovedTicket(input, holdKey),
  getEvent: (eventId) => getEvent(eventId),
  currentSeats: (a) => currentTicketSeats(a),
  sendTicketEmail,
  alreadyLedgered,
  recordUndelivered: (m, to, title, err) => recordUndelivered(m, to, title, `ticket email never sent: ${errorClass(err)}`),
  resolveFailures: (m, to) => {
    const sale = getSale(m.toSession);
    if (!sale) return;
    const rows = unresolvedTicketFailures(m.eventId, m.toSession);
    for (const id of remediedRows(m, rows, movesOfSale(m.toSession), liveSlots(sale))) {
      resolveTicketFailure(id, "ticket replaced", { hash: hashEmail(to), address: to });
    }
  },
  replaceDoorEntries: (eventId, tickets, who) => replaceDoorEntries(eventId, tickets, who),
  saveToAccount: (m) => {
    const at = [m.eventId, m.seriesId, m.slot + 1] as const;
    try {
      bindTicket({ eventId: at[0], seriesId: at[1], edition: at[2], parentAddress: m.account!, paid: true, route: "claim", owner: m.toOwner });
      return bindingOf(...at)?.parentAddress === m.account;
    } catch (err) {
      console.error(`[ticket-move] ${m.id}: not saved to the buyer's account, the email offers it:`, errorClass(err));
      return false;
    }
  },
  recordAttendeeEmail: (eventId, email) => {
    recordAttendeeEmail(eventId, hashEmail(email), new Date().toISOString());
  },
  correctContact: correctBuyerContact,
  now: () => Date.now(),
};

export const liveMoveDeps: MoveDeps = {
  slotOwner: async (c, onChainEventId, slot) => (await getSlotDataAt(c, onChainEventId, slot)).owner.toLowerCase(),
  send: (m, onSigned) => reissueSlotLedger2(m.onChainEventId, m.slot, m.toOwner, m.contract.address, sponsorKey(), m.contract.chainId, onSigned),
  txFate: (m, tx) => sponsorTxFate(tx.hash, tx.nonce, getSponsorAddress(), m.contract.chainId),
  neverLanded: (m) =>
    reissueNeverLanded({ onChainEventId: m.onChainEventId, slot: m.slot, owner: m.fromOwner, contract: m.contract.address, chainId: m.contract.chainId, txs: m.txs }),
  // A replacement: the organiser can send the old ticket, which still works, from that list.
  calledOff: (m) => {
    if (m.to && m.fromSession === m.toSession) recordUndelivered(m, m.to.email, "replacement", "the ticket could not be given a new code", "NotReplaced");
  },
  generateKey: generateBurner,
  isOrderErased: (m) => {
    const sale = getSale(m.toSession);
    if (!sale || !isPersisting() || !ledgerReadable()) throw new Error("whether the order was erased could not be read");
    return erased(sale.orderRef);
  },
  settle: (m) => settleMove(m, settleDeps),
  deliver: (m) => deliverMove(m, deliverDeps),
  mayMove,
  moveMade,
  now: () => Date.now(),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
};

/** How long one request waits for each ticket; the worker finishes what is left. */
const REQUEST_WAIT_MS = 20_000;

export const liveReplaceDeps: ReplaceDeps = {
  offSale: (at) => offSaleFor(liveListDeps, at, "REPLACED"),
  eventKeys,
  // An unreadable attendee ledger would call an erased order live. Unreadable bindings would
  // stop the move half way: the old holder's account could not let go of the ticket.
  salesReadable: () => isPersisting() && ledgerReadable() && bindingsReadable(),
  saleHolding,
  issuedOwner,
  isSaleVoid,
  cancellationGate,
  contractFor: registrationContractFor,
  eventEndMs: chainEventEndMsAt,
  checkedIn: (eventId, seriesId) => new Set(readCheckins(eventId).filter((r) => r.seriesId === seriesId).map((r) => r.edition)),
  hashEmail,
  suppressionUnreadable: () => suppressionStoreHealth().unreadable,
  isGloballySuppressed,
  isOrderErased: (sale) => erased(sale.orderRef),
  allowReplacement,
  hasOpenMove,
  recordResend,
  withdrawResend,
  start: (r) => startMove(r, liveMoveDeps),
  run: (id) => runMove(id, liveMoveDeps, REQUEST_WAIT_MS),
  now: () => Date.now(),
};

/** Every open move, one pass at a time: a slow chain must not stack passes. */
let resuming = false;
export async function resumeTicketMoves(): Promise<void> {
  if (resuming) return;
  resuming = true;
  try {
    await resumeMoves(liveMoveDeps);
  } catch (err) {
    console.error("[ticket-move] pass failed:", errorClass(err));
  } finally {
    resuming = false;
  }
}
