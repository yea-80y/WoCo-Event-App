/**
 * Paid-session fulfilment — the code that turns a paid Stripe Checkout Session
 * into tickets (#314).
 *
 * This is a money path. The webhook has already told Stripe 200 and consumed
 * the session id before this runs, so nothing here is ever retried by Stripe:
 * whatever this function does not do, nobody does. The invariant it exists to
 * keep, and that `test/fulfilment.test.ts` drives with fakes for every step:
 *
 *   For any single collaborator that throws, the sale still ends in exactly
 *   one of — every ticket emailed, or the unfilled part refunded, or a row in
 *   the undelivered-ticket ledger (email-failures.json). Never silence.
 *
 * Everything this needs from Stripe, the chain, Swarm, the stores and the
 * mailer arrives through `FulfilmentDeps` (the `PayoutGateway` pattern from
 * payout-release.ts), so the ordering can be asserted rather than read off a
 * 400-line function inside a route file. The live wiring is
 * `fulfilment-live.ts`; the orchestration here imports nothing that touches
 * env, disk or network.
 *
 * Step order is load-bearing and the reason each step is fenced the way it is
 * sits on the step. The short version: everything BEFORE the refund decision
 * is fenced so that a throw becomes a `stoppedReason` (which drives the refund)
 * or is swallowed as an accessory; everything AFTER it is fenced so that the
 * email still goes out; and the email step itself guarantees a ledger row when
 * it cannot deliver.
 */

import { ledgerTraits } from "@woco/shared/ticket/ledger-traits";
import type { Stripe } from "stripe";
import {
  buildTicketCanonicalMessage,
  isNoticeRetentionMonths,
  type EventFeed,
  type OrderField,
  type SitePalette,
} from "@woco/shared";
import type { SealedBoxV2 } from "@woco/shared/crypto/sealed-box-shape";
import { orderCounts, unfilledShare } from "./order-counts.js";
import type { OrderResales, PaidOrder } from "../resale/match.js";
import { holdingPublicValues } from "@woco/shared/holding/derive";
import {
  recoverTicketHoldingSigner,
  ticketHoldingDigest,
  type HoldingTarget,
  type TicketHolding,
} from "@woco/shared/holding/receipt";
import type { KeepHoldingInput, SignedReceipt } from "../holding/keep.js";
import type { EventKeys } from "../keyring/event-keys.js";
import { sellableKeys } from "../keyring/sale-keys.js";
import { checkSalesWindow } from "../event/sales-window.js";
import { eventReleaseAfter } from "./payout-policy.js";
import type { PayoutLedgerEntry } from "./payout-ledger.js";
import type { GateBinding } from "../gate/store.js";
import type { CaptureConsentInput } from "../marketing/consent-capture.js";
import { marketingFromMetadata } from "../marketing/checkout-choice.js";
import type { TicketEmailOpts } from "../../routes/tickets.js";
import { contractKey, type EventContractTarget } from "../chain/event-contract.js";
import type { MintJournal } from "../chain/event-contract-ledger.js";
import type { MintEnd, OrderMint } from "./paid-orders.js";
import type { SaleContract } from "../event/onchain-registry.js";
import type { SeatedClaim, SeatedHoldSeat } from "../event/reservation-store.js";
import type { TicketSeat } from "@woco/shared/seating/ticket-seat";

// ---------------------------------------------------------------------------
// Inputs
// ---------------------------------------------------------------------------

/**
 * The slice of a Checkout Session fulfilment reads. A structural subset so a
 * test can build one without the 200-field Stripe type; the real
 * `Stripe.Checkout.Session` is assignable to it.
 */
export interface FulfilmentSession {
  id: string;
  metadata: Record<string, string> | null;
  amount_total: number | null;
  currency: string | null;
  payment_intent: string | { id: string } | null;
  customer_details?: { name?: string | null } | null;
}

/** A freshly generated bearer key for one ticket. Only the address is persisted. */
export interface Burner {
  address: string;
  signMessage(message: string): Promise<string>;
  /** The ticket receipt (woco-ops/spec-receipt-note-20261123.md section 3): signed while this key owns the slot. */
  signHolding(target: HoldingTarget, holding: TicketHolding): string;
}

/** A signed-in buyer's checkout request for a sale (`lib/holding/store.ts`), as fulfilment reads it. */
export interface HoldingRequestView {
  holders: string[];
  answerKeys: string[];
  nkCommit: string;
  pickupId: string;
  pickupPub: string;
}

/**
 * Everything fulfilment needs from the outside world, behind an interface so
 * the ordering invariant can be tested without Stripe, a chain RPC, a bee or
 * the `.data` stores. Each method's failure contract is on the method; the
 * orchestration relies on those contracts, so keep them true in the live
 * wiring.
 */
/** An order an earlier run signed a mint for (lib/ledger3-mint/finish.ts). */
export type SignedBefore =
  /** `slots` in the order of `mint.owners`, each still held by that key. */
  | { kind: "minted"; slots: number[]; mint: OrderMint }
  /** Proved at a finalised block: it can never land. */
  | { kind: "not-minted" };

export interface FulfilmentDeps {
  /** HMAC of a buyer email — the privacy-safe identifier everything stores. */
  hashEmail(email: string): string;

  /** Trusted content-feed signer for an event carried by a site (Phase B). */
  resolveSiteEventSigner(siteId: string, eventId: string): Promise<string | null>;
  getEvent(eventId: string, signerHint?: string): Promise<EventFeed | null>;
  /** The organiser's keys for the event (#186): the only source of the order key a
   *  fallback seal may use (issue 896). May throw; fenced at the call. */
  eventKeys(eventId: string): Promise<EventKeys>;

  /**
   * The registered sales end on `contract`. `null` = "could not determine"
   * (transport); the caller fails OPEN.
   */
  chainEventEndMs(onChainEventId: string, contract: EventContractTarget): Promise<number | null>;

  /**
   * The contract this server's registration record says the series lives on
   * (#563) — the mint target — provided it is on the active chain. Zero I/O.
   * Anything but `ok` refunds: nothing can name a contract, or the record is on
   * another chain than the one a live charge may mint on.
   */
  saleContractFor(eventId: string, seriesId: string): SaleContract;

  /**
   * The on-chain event THIS server registered for a series — its own
   * registration record, the #424 anchor. `null` when it has none.
   *
   * Zero I/O (an in-memory map), so it has no transient failure mode: a `null`
   * means "never registered here", never "could not check".
   */
  lookupOnChainEventId(eventId: string, seriesId: string): string | null;

  /** Payout ledger — must not throw (a failed write is a health alarm, not a claim failure). */
  recordHeldPayout(entry: Omit<PayoutLedgerEntry, "status" | "recordedAt"> & { recordedAt?: string }): void;
  /** A full refund landed: the sweep re-reads the sale and nets the fee it kept (#781). */
  flagPayoutRecheck(sessionId: string): void;
  getOrganiserByStripeAccount(stripeAccountId: string): string | undefined;

  /** Store the fallback order seal on the attendee batch (#546). May throw; the caller decides what that means. */
  storeOrderBlob(data: string, meta: { eventId: string; seriesId: string; emailHash?: string; retainMonths?: number }): Promise<string>;

  /**
   * Paid-only storage (#546). The buyer's box was HELD at checkout, not stored:
   * `claimHeldOrder` marks it paid (persisted, before the mint) and says whether
   * one is held; `storeHeldOrder` puts it on the attendee batch and drops the
   * hold (may throw - the retry worker then stores it); `isOrderStored` says
   * whether the ref is already on the attendee batch (a retried webhook).
   */
  claimHeldOrder(orderRef: string, sessionId: string, emailHash?: string, retainMonths?: number): boolean;
  storeHeldOrder(orderRef: string): Promise<string>;
  /** Drop a claimed hold when the sale issued no ticket: nothing references it. */
  releaseHeldOrder(orderRef: string): boolean;
  isOrderStored(orderRef: string): boolean;

  /**
   * The organiser's X-Wing order key, read by its ref from OUR OWN bee and verified
   * against the ref (`verifyOrderKeyChunk`, #642). Throws on any failure. This is not
   * a new failure domain for the fallback seal: the very next step, uploading the
   * sealed order, needs the same bee, and the key chunk is always stamped on the
   * WoCo batch at create (twice when the event lives on Etherna).
   */
  fetchOrderKey(ref: string): Promise<Uint8Array>;

  /** Is `orderRef` already carried by a sale other than `sessionId`? (#661) */
  orderRefInOtherSale(orderRef: string, sessionId: string): boolean;

  /** Chain. `batchClaimForOnChain` rejects on a revert; partial state is never left. */
  generateBurner(): Burner;
  /**
   * The order's keys where a lost one could not be replaced by us (`keysRemade` in `ledger-traits.ts`):
   * the same ones each time it is asked. Throws when they cannot be kept; `again` on the error = may be asked
   * again, `begun` = it had keys before. `mustExist`: never make new ones.
   */
  orderBurners(order: { id: string; contract: EventContractTarget; onChainEventId: string; quantity: number }, mustExist?: boolean): Burner[];
  batchClaimForOnChain(
    onChainEventId: string,
    burners: string[],
    orderRefBytes32: string,
    contract: EventContractTarget,
    journal?: MintJournal,
    /** Epoch ms after which nothing may be sent (`PAID_LAST_SEND_MS`). */
    sendBy?: number,
  ): Promise<number[]>;
  /** Contract batch cap — `ON_CHAIN_BATCH_MAX` in production. */
  onChainBatchMax: number;

  /**
   * Allocated seating (docs/SEATING.md). `registrationSeatingFor`: the plan this server
   * registered the series seated with, or null - zero I/O. `claimSeatedHold`: the
   * SYNCHRONOUS claim on the hold this session was made from (reservation-store.ts),
   * checked against our own minted seats. `batchClaimSeatsOnChain`: owner i in seat
   * `seats[i]`, all or nothing; rejects like `batchClaimForOnChain`. `settleSeatedHold`:
   * what became of the claimed hold.
   */
  registrationSeatingFor(eventId: string, seriesId: string): { planDigest: string } | null;
  claimSeatedHold(reservationId: string, sessionId: string, eventId: string, seriesId: string): SeatedClaim;
  batchClaimSeatsOnChain(
    onChainEventId: string,
    burners: string[],
    seats: number[],
    orderRefBytes32: string,
    contract: EventContractTarget,
    journal?: MintJournal,
    /** Epoch ms after which nothing may be sent (`PAID_LAST_SEND_MS`). */
    sendBy?: number,
  ): Promise<Array<{ slot: number; seat: number }>>;
  /**
   * What is signed for the order, on disk before it is sent (paid-orders.ts). `taken`: an earlier
   * run signed something for it, or that cannot be read.
   */
  orderTaken(sessionId: string): boolean;
  /**
   * What the chain says of an order signed for already. Null: not known yet, or not one this server
   * can finish - it is then left as it is. Must not throw; fenced anyway.
   */
  signedBefore(sessionId: string): Promise<SignedBefore | null>;
  beginPaidOrder(sessionId: string, mint: OrderMint, times: { startedAt: number; sendBy: number }): "begun" | "taken" | "not-written";
  mintJournal(sessionId: string): MintJournal;
  closePaidOrder(sessionId: string, how: MintEnd): void;
  /** Trying again (`PAID_RETRY_MS`): false once this process is stopping; whether the payment was refunded meanwhile. */
  takingSales(): boolean;
  saleRefunded(sessionId: string): boolean;
  now(): number;
  sleep(ms: number): Promise<void>;
  settleSeatedHold(reservationId: string, sessionId: string, outcome: "minted" | "unresolved" | "not-minted"): void;

  /**
   * Sale record (#645 part C): the slots one mint chunk produced, keyed to the
   * on-chain event minted against — what a refund or dispute later voids. True =
   * on disk. Must not throw; fenced anyway, because a missing record costs a void,
   * never a ticket.
   */
  recordSaleSlots(
    sessionId: string,
    onChainEventId: string,
    contract: string,
    slots: number[],
    orderRef?: string,
    seats?: number[],
    issuedTo?: string[],
  ): boolean;
  /**
   * What fulfilment itself refunds, recorded BEFORE the refund call so the
   * refund event that follows reads as ours, not the organiser's. Must not
   * throw; fenced anyway.
   */
  /** The ticket email was accepted. Best effort: only the unfinished-sale list reads it. */
  recordTicketsEmailed?(sessionId: string): void;
  recordAutoRefund(sessionId: string, amount: number): void;

  /**
   * Ticket receipts (woco-ops/spec-receipt-note-20261123.md). All accessories of a paid
   * sale: none may stop a mint, an email or cause a refund.
   * `holdingReceiptsOn`: `FEATURES.holdingReceiptsAllowed`, zero I/O.
   * `holdingRequest`: a signed-in buyer's checkout request, or null; throws when unreadable.
   * `newHoldingSecret`: a guest order's secret (option A), made after payment.
   * `keepHoldingReceipts`: seal, record, store; never rejects in production.
   * `recordSaleReceipts`: each slot's receipt digest on the sale record, for the void list.
   * `noteHoldingMissed`: a sale owed receipts that minted tickets got none for some of
   * them (`/api/health` `holdingReceipts`). Must not throw; fenced anyway.
   */
  holdingReceiptsOn(): boolean;
  holdingRequest(sessionId: string): HoldingRequestView | null;
  newHoldingSecret(): Uint8Array;
  keepHoldingReceipts(input: KeepHoldingInput): Promise<{ boxRoot: string; keepUrl?: string } | null>;
  recordSaleReceipts(sessionId: string, receipts: Array<{ slot: number; digest: string }>): void;
  noteHoldingMissed(sessionId: string, why: string): void;

  /** Gate binding. THROWS when it cannot persist — fenced here, correct at /redeem. */
  bindTicket(binding: Omit<GateBinding, "boundAt" | "parentAddress"> & { parentAddress: string }): boolean;

  /** Seat hold — `null` when unknown or already consumed. */
  consumeReservation(reservationId: string, sessionId: string): { quantity: number } | null;

  /**
   * Whether the event was cancelled (#644), from the server's own record. Zero
   * I/O. "unknown" (the record is unreadable) mints: the buyer has paid, and a
   * cancellation, once readable again, refunds every sale it finds.
   */
  cancellationGate(eventId: string): "open" | "cancelled" | "unknown";
  /**
   * Hand a sale paid into a cancelled event to the cancellation's refund job,
   * so it is refunded under the cancellation's fee policy like every other
   * sale of the event. THROWS when it could not be handed over — the generic
   * auto-refund then runs instead, so the buyer is refunded either way.
   */
  enqueueCancellationRefund(input: { eventId: string; sessionId: string; paymentIntentId: string; account: string }): void;

  /** The refund call. Rejects on any Stripe error; the caller records the outcome. */
  createRefund(
    params: Stripe.RefundCreateParams,
    connectedAccountId: string | undefined,
    idempotencyKey: string,
  ): Promise<{ id: string }>;
  /**
   * The refund call threw. Record it durably so the retry job replays it and
   * /api/health alarms until it lands (#367). Must not throw — fenced anyway.
   */
  recordPendingRefund(input: {
    sessionId: string;
    paymentIntentId: string;
    connectedAccountId?: string;
    amount?: number;
    reason: string;
    metadata: Record<string, string>;
    error: string;
  }): void;

  /**
   * Tickets put up for resale that this order takes, or null for none. Called before the
   * first await, so they are on record before Stripe has its answer.
   */
  claimResales?(order: PaidOrder, filled: (tickets: number) => void): OrderResales | null;
  /** This many of the hold's tickets are a seller's, or minted: they are out of the stock already, so the hold must not count them too. */
  holdFilled?(reservationId: string, tickets: number, sessionId: string): void;
  /** This order took tickets: close the payment page of anyone they no longer stretch to. Not waited for; never throws. */
  trimToStock?(eventId: string, seriesId: string): void;

  /** Art. 7(1) consent capture — must not throw; fenced anyway. */
  captureCheckoutConsent(input: CaptureConsentInput): void;

  /**
   * Record that this buyer holds a ticket for this event (#387). NOT a consent
   * — it is the contract relationship, written whatever the buyer chose about
   * marketing, and it is the only server-visible proof of attendee membership
   * that exists. Must not throw; fenced anyway.
   */
  recordAttendeeEmail(eventId: string, emailHash: string, at: string): void;

  /**
   * Seal the issued tickets' QR to the organiser's order key before their email goes
   * (#983), so a bounce can be resent as the same ticket. Must not throw - the copy is
   * the remedy for a bounce, never the sale; fenced anyway.
   */
  holdTicketCopy(input: {
    sessionId: string;
    eventId: string;
    seriesId: string;
    orderKeyRef: string;
    tickets: Array<{ edition: number; qrContent: string }>;
  }): Promise<unknown>;

  /**
   * Organiser palette and Reply-To for the ticket email - null unless the site is this
   * event's organiser's: the siteId is the pointer the buyer's checkout carried. Never
   * rejects in production; fenced anyway.
   */
  getSiteTheme(siteId: string, eventId: string): Promise<{ palette: SitePalette; contactEmail?: string } | null>;
  /**
   * Deliver the tickets. When this REJECTS with an error carrying
   * `ledgered: true`, the mailer has already written the failure to the
   * undelivered-ticket ledger (that is what `sendEmail` does after its final
   * attempt). Any other rejection means the message never reached the mailer
   * — a render or configuration failure — and fulfilment writes the row itself
   * via `recordUndeliveredTicket`, so a paid-for ticket is never undelivered
   * AND unrecorded.
   */
  sendTicketEmail(opts: TicketEmailOpts): Promise<void>;
  /**
   * Seal each issued ticket's email and card name for the event's door phones (the
   * live door attendee list). Local state only, after the email so it can delay
   * nothing. Must not throw; fenced anyway.
   */
  sealDoorEntries(
    eventId: string,
    tickets: Array<{ seriesId: string; edition: number; owner: string }>,
    who: { email?: string; buyerName?: string },
  ): Promise<unknown>;
  recordUndeliveredTicket(input: {
    to: string;
    subject: string;
    error: string;
    context: Record<string, string>;
  }): void;
}

// ---------------------------------------------------------------------------
// Outcome
// ---------------------------------------------------------------------------

export type EmailOutcome =
  /** Mailer accepted the message. */
  | "sent"
  /** Mailer rejected it, or it never reached the mailer — either way a
   *  failure-ledger row exists for it. */
  | "failed"
  /** No email in the session. Checkout refuses such an order, so this is a fault of
   *  ours, logged as an error: the buyer has no code to show. */
  | "no-address"
  /** Zero tickets issued — nothing to deliver. */
  | "nothing-issued"
  /** Every ticket was a resold one: each is emailed when it has moved (lib/ticket-move). */
  | "moved-only";

export type RefundOutcome =
  /** Every paid ticket was issued. */
  | { kind: "not-needed" }
  /** Stripe accepted the refund for the unfilled part. */
  | { kind: "created"; refundId: string; amount: number | "full" }
  /** The refund call threw. The buyer is still charged — see #367. */
  | { kind: "failed"; error: string }
  /** Stopped, but the session carries no payment intent to refund against. */
  | { kind: "no-payment-intent" }
  /** The event was cancelled: the cancellation's refund job refunds this sale (#644). */
  | { kind: "queued-cancellation" }
  /** Somebody refunded the payment in full while its tickets waited: none of ours is due. */
  | { kind: "refunded-elsewhere" }
  /** An earlier run signed a mint for this order: nothing was touched, and it is the operator's (unfinished-sales.ts). */
  | { kind: "left-open" };

export interface FulfilmentOutcome {
  sessionId: string;
  /** `skipped` = not a WoCo ticket sale we can act on; nothing was charged by
   *  us that we could identify, so nothing is refunded either. */
  kind: "skipped" | "processed";
  skipReason?: string;
  quantity: number;
  /** Tickets actually minted and handed to the email step. */
  issued: number;
  /** Tickets taken from resale listings, which end on their own records. Absent = none. */
  resold?: number;
  /** Why fulfilment stopped short of `quantity`, when it did. */
  stoppedReason: string | null;
  refund: RefundOutcome;
  email: EmailOutcome;
}

// ---------------------------------------------------------------------------
// Orchestration
// ---------------------------------------------------------------------------

/** `sendEmail` marks the error it throws after ledgering. Anything else never got that far. */
export function alreadyLedgered(err: unknown): boolean {
  return typeof err === "object" && err !== null && (err as { ledgered?: unknown }).ledgered === true;
}

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function paymentIntentId(session: FulfilmentSession): string | null {
  if (!session.payment_intent) return null;
  return typeof session.payment_intent === "string" ? session.payment_intent : session.payment_intent.id;
}

/**
 * Fulfil one paid Checkout Session. Never rejects: every failure is either a
 * refund reason, an accessory that degrades, or a ledgered email failure, and
 * the outcome says which. The caller (the webhook) has nothing to do with a
 * rejection anyway — Stripe has its 200.
 *
 * @param webhookEventCreated Stripe `event.created` (Unix seconds): the payment
 *   time, used as `claimedAt` so the dashboard shows when the buyer paid, not
 *   when we got round to it.
 * @param applicationFeeId the fee the provenance check proved the sale by,
 *   stored on the ledger entry: referral earnings read the fee from it (#12).
 */
export async function fulfilPaidSession(
  session: FulfilmentSession,
  webhookEventCreated: number,
  deps: FulfilmentDeps,
  applicationFeeId?: string,
): Promise<FulfilmentOutcome> {
  // From here, not from the mint: the hold's own time started at the payment.
  const startedAt = deps.now();
  const retryUntil = startedAt + PAID_RETRY_MS;
  const {
    eventId,
    seriesId,
    claimerEmail,
    claimerAddress,
    quantity: qtyStr,
    orderRef: metaOrderRef,
    reservationId: metaReservationId,
    siteId: metaSiteId,
    connectedAccountId: metaConnectedAccountId,
    onChainEventId: metaOnChainEventId,
    onChainContract: metaOnChainContract,
    retainMonths: metaRetainMonths,
  } = session.metadata ?? {};

  const quantity = Math.max(1, Math.min(10, parseInt(qtyStr ?? "1", 10) || 1));
  const skipped = (skipReason: string): FulfilmentOutcome => ({
    sessionId: session.id,
    kind: "skipped",
    skipReason,
    quantity,
    issued: 0,
    stoppedReason: null,
    refund: { kind: "not-needed" },
    email: "nothing-issued",
  });

  // Not a WoCo ticket sale. The connected-accounts webhook delivers EVERY
  // session on every connected account, so a session without our keys is not
  // ours to refund — skipping is the safe answer, refunding would be reaching
  // into an organiser's own sales.
  if (!eventId || !seriesId) {
    console.error("[fulfilment] Missing eventId/seriesId in session metadata");
    return skipped("missing eventId/seriesId");
  }

  // What the buyer was shown and did. Absent is NOT a decline: no control was
  // shown, so nothing is recorded, in either mode.
  const marketing = marketingFromMetadata(session.metadata);
  // Checkout's snapshot of the notice (#547). Anything but the period a notice
  // can carry is no instruction: the order is then never erased by the sweep.
  const retainMonths = isNoticeRetentionMonths(Number(metaRetainMonths)) ? Number(metaRetainMonths) : undefined;

  const claimedAt = new Date(webhookEventCreated * 1000).toISOString();

  // Identity: wallet (server-vouched address, optional email), or email only.
  if (!claimerAddress && !claimerEmail) {
    console.error("[fulfilment] No claimer identifier in session metadata");
    return skipped("no claimer identifier");
  }

  // Before anything is touched: a second mint could issue twice, and a refund, or letting its seats
  // or order box go, could take back tickets that are already on their way.
  let before: SignedBefore | null = null;
  const taken = deps.orderTaken(session.id);
  if (taken) {
    try {
      before = await deps.signedBefore(session.id);
    } catch (err) {
      // Never the message: a chain error can carry the node's address and key.
      console.error(`[fulfilment] ${session.id}: what became of its mint could not be read:`, (err as Error | null)?.name);
    }
  }
  if (taken && !before) {
    console.error(`[fulfilment] ${session.id}: a mint was signed for this order before - nothing done, see /api/ops/unfinished-sales`);
    return {
      sessionId: session.id,
      kind: "processed",
      quantity,
      issued: 0,
      stoppedReason: "A mint was signed for this order by an earlier run",
      refund: { kind: "left-open" },
      email: "nothing-issued",
    };
  }

  // The hash only feeds consent capture; it must not be able to stop the mint
  // or the email (fenced — `hashEmail` throws only when the HMAC secret is
  // unset, which index.ts refuses to start without).
  let emailHash: string | undefined;
  if (claimerEmail) {
    try {
      emailHash = deps.hashEmail(claimerEmail);
    } catch (err) {
      console.error("[fulfilment] hashEmail threw — consent capture will be skipped:", err);
    }
  }

  // claimed.v2: buyer was signed in at checkout (claimerAddress is server-
  // vouched — written only from a verified session). Applied to the FIRST
  // ticket of the order only: the buyer needs exactly one edition for their
  // own unlock; the rest stay bearer so group-buy forwarding keeps working.
  const accountClaim = claimerAddress
    ? { parentAddress: claimerAddress.toLowerCase() }
    : undefined;

  // ── 0. Allocated seating: claim the seat hold NOW, before any await ──
  // A seated sale mints exactly the seats its hold names, from this server's hold
  // record and nothing else (never metadata, never the client). The claim keeps the
  // hold in force while the mint resolves. Anything wrong with it refunds in full -
  // never a substitute seat. A registration lookup that throws reads as general
  // admission, whose mint the ledger refuses on a seated event (SeatedEvent): a refund.
  let seatingPin: { planDigest: string } | null = null;
  try {
    seatingPin = deps.registrationSeatingFor(eventId, seriesId);
  } catch (err) {
    console.error("[fulfilment] seating lookup threw — continuing as general admission:", err);
  }
  let seated: SeatedMint | null = null;
  let seatedStop: string | null = null;
  /** This sale holds the claim: it settles the hold whatever happens next. */
  let seatedClaimed = false;
  if (seatingPin) {
    let claim: SeatedClaim;
    try {
      claim = metaReservationId
        ? deps.claimSeatedHold(metaReservationId, session.id, eventId, seriesId)
        : { ok: false, reason: "the payment names no seat hold" };
    } catch (err) {
      claim = { ok: false, reason: `the seat hold could not be read (${errMessage(err)})` };
    }
    seatedClaimed = claim.ok;
    if (!claim.ok) seatedStop = `Seats not sold: ${claim.reason} — refunding`;
    else if (claim.planDigest.toLowerCase() !== seatingPin.planDigest.toLowerCase()) seatedStop = "Seats not sold: the seating plan changed — refunding";
    // The count against the payment is mintV2's check (one call, all or nothing).
    else seated = { seats: claim.seats, labels: new Map(claim.seats.map((k, i) => [k, claim.seatInfo?.[i] ?? null])) };
    if (seatedStop) console.error(`[fulfilment] ${session.id}: ${seatedStop}`);
  }

  // Attendee data: prefer the client's pre-uploaded full-form order ref (passed
  // via session metadata). Falls back to a minimal server-built seal for the
  // edge case where the browser skipped pre-upload (e.g. offline at checkout).
  //
  // ONE SALE PER REF (#661, lib/stripe/order-ref.ts). Checkout already refuses a
  // ref another completed sale carries; this is the backstop for one that became
  // taken between charge and mint. Such a ref would put ANOTHER buyer's sealed
  // details against this ticket, so it is dropped and this buyer's own minimal
  // seal is made instead — the sale still completes, never with someone else's data.
  const metaRef =
    typeof metaOrderRef === "string" && /^[0-9a-f]{64}$/i.test(metaOrderRef)
      ? metaOrderRef.toLowerCase()
      : undefined;
  let prefetchedOrderRef = metaRef;
  if (metaRef && deps.orderRefInOtherSale(metaRef, session.id)) {
    console.warn(`[fulfilment] ${session.id}: orderRef ${metaRef.slice(0, 10)}… is another sale's — sealing this buyer's own order instead`);
    prefetchedOrderRef = undefined;
  }
  // Paid-only storage (#546): the ref names a box HELD since checkout. Claim it
  // for this paid session now (persisted, so a crash before the store cannot
  // lose it); if nothing is held and nothing is stored, the ref points at no
  // data, so this buyer's minimal order is sealed instead.
  let heldOrderRef: string | undefined;
  if (prefetchedOrderRef) {
    if (deps.claimHeldOrder(prefetchedOrderRef, session.id, emailHash, retainMonths)) {
      heldOrderRef = prefetchedOrderRef;
    } else if (!deps.isOrderStored(prefetchedOrderRef)) {
      console.warn(`[fulfilment] ${session.id}: no held or stored order for ${prefetchedOrderRef.slice(0, 10)}… — sealing the minimal order`);
      prefetchedOrderRef = undefined;
    }
  }

  // Stripe gives us the buyer's name from `customer_details` (filled by the
  // user at checkout when card billing is collected). Baked into the ticket-card
  // PNG and shown on the page, and sealed for the door below.
  const buyerName = session.customer_details?.name?.trim() || undefined;

  // ── 0b. Tickets people put up for resale, before any await ──
  // Only a session checkout stamped for it, and only on the registration it was sold on:
  // everything that would stop the sale without a read is asked first.
  let resales: OrderResales | null = null;
  /** Tickets of this order out of the stock already, by where they came from. A seated hold's are its seats, counted until it settles. */
  const found = { sellers: 0, minted: 0 };
  const noteFound = (now: Partial<typeof found>): void => {
    Object.assign(found, now);
    if (metaReservationId && !seatingPin) deps.holdFilled?.(metaReservationId, found.sellers + found.minted, session.id);
  };
  /** Checkout's one stamp: only this order is given listed tickets, and it is never minted one (step 3e). */
  const isResale = session.metadata?.resale === "1";
  const resalePi = paymentIntentId(session);
  const resaleHeldAt = Date.parse(session.metadata?.resaleHeldAt ?? ""), resaleBy = Date.parse(session.metadata?.resaleBy ?? "");
  if (
    isResale && !Number.isNaN(resaleHeldAt + resaleBy) && deps.claimResales && !seatingPin && claimerEmail &&
    resalePi && metaConnectedAccountId && session.amount_total && session.currency
  ) {
    try {
      const target = deps.saleContractFor(eventId, seriesId);
      const recorded = deps.lookupOnChainEventId(eventId, seriesId);
      if (
        target.ok && recorded &&
        (!metaOnChainEventId || metaOnChainEventId.toLowerCase() === recorded.toLowerCase()) &&
        (!metaOnChainContract || metaOnChainContract.toLowerCase() === contractKey(target.contract))
      ) {
        resales = deps.claimResales({
          sessionId: session.id,
          paymentIntentId: resalePi,
          account: metaConnectedAccountId,
          eventId,
          seriesId,
          onChainEventId: recorded,
          contract: target.contract,
          quantity,
          amountTotal: session.amount_total,
          currency: session.currency,
          to: { email: claimerEmail, ...(buyerName ? { buyerName } : {}) },
          ...(accountClaim ? { buyerAccount: accountClaim.parentAddress } : {}),
          ...(metaReservationId ? { holdId: metaReservationId } : {}),
          heldAt: resaleHeldAt,
          resaleBy,
        }, (sellers) => noteFound({ sellers }));
      }
    } catch (err) {
      console.error(`[fulfilment] ${session.id}: resale lookup threw - none claimed:`, err);
    }
  }
  const trimPages = (): void => {
    try {
      deps.trimToStock?.(eventId, seriesId);
    } catch (err) {
      console.error(`[fulfilment] ${session.id}: open pages not trimmed (continuing):`, err);
    }
  };
  if (resales) trimPages();

  // ── 1. Event feed (fenced: a feed hiccup degrades the TICKET EMAIL, not the sale) ──
  //
  // It used to degrade to "no v2 path" → refund, because the mint target came
  // from here. Since #426 it does not: the feed supplies display fields, and a
  // hiccup costs a title and a series name rather than a paid buyer's tickets.
  let encryptedOrder: SealedBoxV2 | undefined;
  let eventTitle = "";
  let eventDate = "";
  /** Event END — anchors when these takings may be paid out (payout-policy.ts). */
  let eventEndDate = "";
  /** True only when the event feed was definitively read — the #300 sales
   *  re-check below must fail OPEN on a feed hiccup, never refund over one. */
  let eventLoaded = false;
  /** Fallback organiser identity for the payout ledger if the account map misses. */
  let eventCreatorAddress = "";
  let eventLocation = "";
  let seriesName = "";
  let eventImageHash = "";
  let eventImageGateway = "";
  let totalSupply = 0;
  /** The feed's own copy — used ONLY to notice a disagreement, never to mint. */
  let feedOnChainEventId = "";
  /** The questions the marketing wording names - recorded only if its hash still matches checkout's. */
  let eventOrderFields: OrderField[] | undefined;

  // The organiser's keys (issue 896): the fallback seal goes to the order key on
  // record and nowhere else - an event feed is client-signed and can name any key.
  // Null = could not be read: no fallback seal, and no refund over that alone (3c).
  let orderKeys: EventKeys | null = null;
  try {
    orderKeys = await deps.eventKeys(eventId);
  } catch (err) {
    console.warn("[fulfilment] organiser keys unreadable (non-fatal):", err);
  }

  try {
    // Phase B: thread the site carrier (from checkout metadata) so the issued
    // ticket's title/date + v2 manifest come from the authentic client-signed SOC.
    const siteSigner = metaSiteId ? await deps.resolveSiteEventSigner(metaSiteId, eventId) : null;
    const ev = await deps.getEvent(eventId, siteSigner ?? undefined);
    if (ev) {
      eventLoaded = true;
      eventTitle = ev.title;
      eventDate = ev.startDate;
      eventEndDate = ev.endDate ?? "";
      eventCreatorAddress = (ev.creatorAddress ?? "").toLowerCase();
      eventLocation = ev.location ?? "";
      eventImageHash = ev.imageHash ?? "";
      eventImageGateway = ev.gatewayUrl ?? "";
      eventOrderFields = ev.orderFields;
      const ser = ev.series.find((s) => s.seriesId === seriesId);
      if (ser) {
        seriesName = ser.name;
        totalSupply = ser.totalSupply;
        feedOnChainEventId = ser.onChainEventId ?? "";
      }
      const keyVerdict = orderKeys ? sellableKeys(orderKeys) : null;
      if (!prefetchedOrderRef && keyVerdict?.ok) {
        // Fallback minimal seal — only when no pre-uploaded ref is available, and
        // only to the organiser's AUTHORITATIVE order key, never the one the event
        // feed names: the feed is client-signed, and the device-cached content signer
        // can re-sign it to any key (issue 896). No authoritative key = no seal, and
        // the mint below stops for want of an order ref - a loud refund.
        const key = await deps.fetchOrderKey(keyVerdict.keys.orderKeyRef);
        const { sealBoxJson, orderSealContext } = await import("@woco/shared/crypto/sealed-box");
        encryptedOrder = await sealBoxJson(
          key,
          {
            seriesId,
            ...(claimerEmail ? { claimerEmail } : {}),
            ...(claimerAddress ? { claimerAddress: claimerAddress.toLowerCase() } : {}),
          },
          orderSealContext(eventId, seriesId),
        );
      }
    }
  } catch (err) {
    console.warn("[fulfilment] Could not build encrypted order (non-fatal):", err);
  }

  // ── 1b. WHICH on-chain event to mint against (#426) ──
  //
  // Server state only. This used to be `ser.onChainEventId`, re-read from the
  // event feed at mint time — and for a Phase B event that feed is the
  // CREATOR's client-signed SOC. So every check `create-checkout` performs held
  // at CHARGE time and not at mint: re-signing the SOC in between re-pointed
  // the mint, with the money already taken. `applyOnChainEventIds` heals such a
  // swap only when its record key matches the feed's own `eventId` field, which
  // is itself unvalidated inside that SOC.
  //
  // Two server-controlled values, and the feed is not consulted for either:
  //   · `validated` — stamped into the Stripe session at checkout, after the
  //     binding check passed. The webhook only reaches here for a session whose
  //     integrity tag verifies and whose application fee is ours (#645,
  //     lib/stripe/checkout-provenance.ts), so it is as trustworthy as the
  //     decision it records, whatever the organiser can do in their own account.
  //   · `recorded`  — this server's registration record, read now.
  //
  // Absent metadata means a session created before this shipped; those fall
  // back to the record. `eventId`/`seriesId` are themselves server-written
  // metadata, so the lookup key is not the buyer's or the creator's to choose.
  const validatedOnChainEventId =
    typeof metaOnChainEventId === "string" && metaOnChainEventId.length > 0
      ? metaOnChainEventId
      : null;
  // Fenced: this function's contract is that it NEVER rejects, and an unfenced
  // collaborator call here would break it. A throw is not "no record" — that
  // would silently refuse a legitimate legacy session — so it degrades to the
  // validated id, which is server-written and was already checked at checkout.
  // With no validated id either, `isV2` stays false and the sale refunds.
  let recordedOnChainEventId: string | null = null;
  try {
    recordedOnChainEventId = deps.lookupOnChainEventId(eventId, seriesId);
  } catch (err) {
    console.error("[fulfilment] registration-record lookup threw — falling back to the validated id:", err);
    recordedOnChainEventId = validatedOnChainEventId;
  }

  let isV2 = false;
  let v2OnChainEventId = "";
  /** Set when the two server-side values disagree — drives the refund below. */
  let bindingStopReason: string | null = null;

  if (validatedOnChainEventId && recordedOnChainEventId
      && validatedOnChainEventId.toLowerCase() !== recordedOnChainEventId.toLowerCase()) {
    // The registration this sale was priced against is not the one the server
    // now holds. Minting against EITHER is wrong: the record may have moved
    // under an in-flight session, and the validated id is a registration the
    // server no longer stands behind. Refund — the only outcome that cannot
    // drain the wrong event's supply. With #433's rebind refusal in place this
    // should be unreachable; it stays as the tripwire for when it is not.
    console.error(
      `[fulfilment] BLOCKED — on-chain event changed between checkout and mint ` +
      `(eventId=${eventId.slice(0, 8)} series=${seriesId.slice(0, 8)} ` +
      `validated=${validatedOnChainEventId.slice(0, 10)}… ` +
      `recorded=${recordedOnChainEventId.slice(0, 10)}…) — refunding (see #426)`,
    );
    bindingStopReason = "Ticket registration changed after payment — refunding";
  } else {
    // The order here is immaterial and deliberately so. The branch above has
    // already stopped the sale when both are present and disagree, so what
    // reaches here is either one of them null, or the two differing ONLY in hex
    // case (that comparison is case-insensitive). Case is immaterial downstream:
    // `buildTicketCanonicalMessage` lowercases, and the chain calls are
    // case-agnostic. Written validated-first because that is the decision this
    // sale was actually priced against; do not read it as a precedence rule, and
    // do not add one without a case that needs it.
    const mintTarget = validatedOnChainEventId ?? recordedOnChainEventId;
    if (mintTarget) {
      isV2 = true;
      v2OnChainEventId = mintTarget;
    }
  }

  // ── 1c. WHICH CONTRACT to mint on (#563) ──
  //
  // The registration record's, never the feed's and never today's env default:
  // a successor contract runs beside the old one, and a series stays on the
  // contract it was registered on until it sells out. create-checkout stamped
  // the contract its checks read (`onChainContract`, integrity-tagged like the
  // id); if the record now names another, neither is safe to mint into, so the
  // sale refunds — the same tripwire as the id above. A session created before
  // this shipped carries none and follows the record.
  let mintContract: EventContractTarget | undefined;
  if (isV2 && !bindingStopReason) {
    let sale: SaleContract | null = null;
    try {
      sale = deps.saleContractFor(eventId, seriesId);
    } catch (err) {
      console.error("[fulfilment] registration-contract lookup threw — refunding:", err);
    }
    if (sale?.ok) mintContract = sale.contract;
    const validatedContract =
      typeof metaOnChainContract === "string" && metaOnChainContract.length > 0 ? metaOnChainContract : null;
    if (sale && !sale.ok && sale.reason === "other-chain") {
      // A session created before a chain flip and paid after it: the charge is
      // live on the new chain, the registration is not.
      console.error(
        `[fulfilment] BLOCKED — registration is on ${contractKey(sale.contract)}, the active chain is ` +
        `${sale.activeChainId} (eventId=${eventId.slice(0, 8)} series=${seriesId.slice(0, 8)}) — refunding (see #563)`,
      );
      bindingStopReason = "Ticket registration is on another chain — refunding";
    } else if (!mintContract) {
      console.error(
        `[fulfilment] BLOCKED — no events contract to mint on ` +
        `(eventId=${eventId.slice(0, 8)} series=${seriesId.slice(0, 8)}) — refunding (see #563)`,
      );
      bindingStopReason = "No events contract to mint on — refunding";
    } else if (validatedContract && validatedContract.toLowerCase() !== contractKey(mintContract)) {
      console.error(
        `[fulfilment] BLOCKED — events contract changed between checkout and mint ` +
        `(eventId=${eventId.slice(0, 8)} series=${seriesId.slice(0, 8)} ` +
        `validated=${validatedContract} recorded=${contractKey(mintContract)}) — refunding (see #563)`,
      );
      bindingStopReason = "Ticket contract changed after payment — refunding";
    }
  }

  // A feed that disagrees with what we are about to mint is not fatal — the
  // feed is not an input here any more — but it is the signature of the #426
  // attack and of a stale SOC, and neither should pass unremarked.
  if (isV2 && feedOnChainEventId
      && feedOnChainEventId.toLowerCase() !== v2OnChainEventId.toLowerCase()) {
    console.error(
      `[fulfilment] event feed claims a DIFFERENT on-chain event than the one being ` +
      `minted — minting the server's own and ignoring the feed ` +
      `(eventId=${eventId.slice(0, 8)} series=${seriesId.slice(0, 8)} ` +
      `feed=${feedOnChainEventId.slice(0, 10)}… minting=${v2OnChainEventId.slice(0, 10)}…)`,
    );
  }
  // Minting for a series the feed could not show us is now REACHABLE, where it
  // previously fell through to a refund: the mint target no longer comes from
  // the feed, so a Swarm hiccup stops costing a paid buyer their tickets. Said
  // loudly because the ticket email degrades (empty series/event name) and
  // because a persistently unreadable feed is a real fault, just not this
  // buyer's problem.
  if (isV2 && !seriesName) {
    console.warn(
      `[fulfilment] minting without the series in view — feed unreadable or series absent ` +
      `(eventId=${eventId.slice(0, 8)} series=${seriesId.slice(0, 8)} loaded=${eventLoaded})`,
    );
  }

  // ── 2. Payout ledger (fenced: bookkeeping never fails a paid claim) ──
  // Register the sale as HELD organiser funds. The connected account is on a
  // manual payout schedule, so nothing reaches the organiser until the release
  // sweep decides it may (event end + grace, or Stripe's hold ceiling).
  //
  // Recorded BEFORE claiming, not after: if the claim fails and we refund below,
  // the entry is voided — whereas a sale we never recorded is money sitting in a
  // frozen balance with nothing scheduled to ever release it.
  const payoutAccountId = metaConnectedAccountId;
  if (payoutAccountId && session.amount_total && session.currency) {
    try {
      deps.recordHeldPayout({
        sessionId: session.id,
        stripeAccountId: payoutAccountId,
        organiserAddress:
          deps.getOrganiserByStripeAccount(payoutAccountId) ?? eventCreatorAddress ?? "",
        kind: "event",
        eventId,
        seriesId,
        currency: session.currency,
        grossAmount: session.amount_total,
        paymentIntentId: paymentIntentId(session) ?? undefined,
        ...(applicationFeeId ? { applicationFeeId } : {}),
        recordedAt: claimedAt,
        releaseAfter: eventReleaseAfter(claimedAt, eventEndDate, eventDate),
      });
    } catch (err) {
      // Never fail a paid claim over bookkeeping. A missing entry means funds sit
      // held until the ceiling sweep releases them — recoverable, and loud here.
      console.error("[fulfilment] FAILED to record payout ledger entry:", err);
    }
  } else if (session.amount_total) {
    console.error(
      `[fulfilment] Paid session ${session.id} has no connectedAccountId in metadata — ` +
        `funds are held with no release schedule. Manual payout required.`,
    );
  }

  const claimedResults: ClaimedTicket[] = [];
  let stoppedReason: string | null = bindingStopReason ?? seatedStop;
  /** Whether the signed-in buyer's first ticket landed in their account (#582). */
  let accountClaimBound = false;
  /** The seat mint's outcome is unknown (it may yet land): its hold is kept off sale. */
  let mintUnresolved = false;
  /** An earlier run's mint may land: nothing of the order is touched. */
  let leftOpen = false;

  // ── 3. Sales-window re-checks (fail OPEN on anything but a definitive "ended") ──
  // #300 rider: a payment can complete after the event's end — inside the
  // expires_at floor window, or on a session created before the clamp shipped.
  // The mint would revert SalesClosed at eventEndTs, i.e. the sponsor pays gas
  // for a doomed tx before the same refund runs. Re-check the window here and
  // go straight to the refund; the CONTRACT stays the authority — this only
  // skips a broadcast the chain would refuse. Fails OPEN unless the event feed
  // was definitively read, and only on a definitive "ended" — a feed hiccup or
  // odd dates must never turn a paid mint into a refund.
  if (isV2 && eventLoaded) {
    const windowNow = checkSalesWindow({ startDate: eventDate, endDate: eventEndDate });
    if (!windowNow.open && windowNow.reason === "ended") {
      console.warn(
        `[fulfilment] event ended before payment completed — refunding without broadcasting ` +
        `(eventId=${eventId.slice(0, 8)} end=${eventEndDate || eventDate})`,
      );
      stoppedReason = "Event ended before payment completed — sales closed";
    }
  }
  // #294: the CHAIN's own end, checked independently of the feed — an endDate
  // extended past the registered eventEndTs (the exact divergence #294 names)
  // keeps the feed check above green while every mint reverts. Memo hit in the
  // common case (create-checkout warmed it); fail-OPEN on a transport error —
  // the contract remains the authority and refuses the mint itself.
  if (isV2 && !stoppedReason && mintContract) {
    try {
      const chainEndMs = await deps.chainEventEndMs(v2OnChainEventId, mintContract);
      if (chainEndMs !== null && Date.now() >= chainEndMs) {
        console.warn(
          `[fulfilment] on-chain sales end passed before payment completed — refunding without ` +
          `broadcasting (eventId=${eventId.slice(0, 8)} chainEnd=${new Date(chainEndMs).toISOString()})`,
        );
        stoppedReason = "Event ended before payment completed — sales closed";
      }
    } catch (err) {
      console.warn("[fulfilment] chain-end read failed (continuing to mint):", err);
    }
  }

  // ── 3b. Cancelled event (#644) ──
  // The cancellation is checked last before the mint, from the server's record,
  // never the feed. A sale that reaches here after the event was cancelled is
  // refunded by the cancellation's own job (same fee policy as every other sale
  // of the event); if it cannot be handed over, the auto-refund below runs.
  let refundByCancellation = false;
  let cancelled = false;
  const stopForCancellation = (): void => {
    cancelled = true;
    stoppedReason = "Event cancelled — refunded with every other sale";
    const piForCancel = paymentIntentId(session);
    if (piForCancel && metaConnectedAccountId) {
      try {
        deps.enqueueCancellationRefund({
          eventId,
          sessionId: session.id,
          paymentIntentId: piForCancel,
          account: metaConnectedAccountId,
        });
        refundByCancellation = true;
      } catch (err) {
        console.error("[fulfilment] could not hand the sale to the cancellation — auto-refunding instead:", err);
      }
    }
    console.warn(`[fulfilment] ${session.id}: event ${eventId.slice(0, 8)} is cancelled — not minting`);
  };
  if (!stoppedReason || before) {
    let gate: "open" | "cancelled" | "unknown" = "open";
    try {
      gate = deps.cancellationGate(eventId);
    } catch (err) {
      console.error("[fulfilment] cancellation check threw — continuing to mint:", err);
    }
    if (gate === "cancelled") stopForCancellation();
  }

  // ── 3b'. Trying again ──
  // Asked after a step that left nothing behind. False = give up, and the refund below runs.
  let refundedElsewhere = false;
  let tries = 0;
  const tryAgain: TryAgain = async (what, err) => {
    if (!deps.takingSales()) return false;
    // The sponsor's hourly cap (seconds): one that lifts after the last try is not worth waiting for.
    const lifts = (err as { cause?: { retryAt?: unknown } } | null)?.cause?.retryAt;
    if (typeof lifts === "number" && lifts * 1000 >= retryUntil) return false;
    const wait = PAID_RETRY_WAITS_MS[Math.min(tries++, PAID_RETRY_WAITS_MS.length - 1)]!;
    if (deps.now() + wait >= retryUntil) return false;
    console.warn(`[fulfilment] ${session.id}: ${what} failed with nothing sent - trying again in ${wait / 1000} s: ${errMessage(err)}`);
    await deps.sleep(wait);
    if (!deps.takingSales()) return false;
    try {
      if (deps.cancellationGate(eventId) === "cancelled") {
        stopForCancellation();
        return false;
      }
    } catch (checkErr) {
      console.error("[fulfilment] cancellation check threw before another try (continuing):", checkErr);
    }
    try {
      if (deps.saleRefunded(session.id)) {
        stoppedReason = "The payment was refunded before its tickets were issued";
        refundedElsewhere = true;
        return false;
      }
    } catch (checkErr) {
      console.error("[fulfilment] refund check threw before another try (continuing):", checkErr);
    }
    return true;
  };

  // ── 3c. No order key on record (issue 896) ──
  // A readable record with no order key: the order box, if any, was sealed to the
  // key the event feed named, which the server cannot vouch for. Refunded, and a held
  // box dropped unstored (4b; an already-stored one stays). Only this definitive case:
  // `legacy` is also what an unreadable record store reads as, and unreadable keys are
  // a blip - neither refunds over the keys alone while a buyer's box was held. With no
  // held box there is nothing to seal to (never the feed's key), so the mint stops on
  // the missing orderRef and refunds. create-checkout refuses all of them up front.
  if (!stoppedReason && orderKeys?.kind === "record" && !orderKeys.orderKeyRef) {
    console.warn(`[fulfilment] ${session.id}: event ${eventId.slice(0, 8)} has no order key on record — not minting`);
    stoppedReason = "Event has no order key on record — not sold";
  }

  // ── 3d. Ticket receipts: which, if any (an accessory; a fault means none) ──
  let holdingPlan: HoldingPlan | null = null;
  let holdingPlanFailed = false;
  const holdingReceipts: SignedReceipt[] = [];
  if (!stoppedReason && isV2 && mintContract) {
    try {
      holdingPlan = planHolding(deps, session.id, quantity, !!accountClaim, claimerEmail || undefined, mintContract);
    } catch (err) {
      holdingPlanFailed = true;
      console.error(`[fulfilment] ${session.id}: no receipts for this sale (the sale stands): ${errMessage(err)}`);
    }
  }

  // ── 3e. The resold tickets ──
  // `resoldAt` is final: the order mints and refunds every other ticket, and none of these.
  let resoldAt: number[] = [];
  let earlyOrderRef: string | undefined;
  if (resales) {
    if (stoppedReason || !isV2 || !mintContract) {
      resales.giveUp();
    } else {
      earlyOrderRef = await resolveOrderRef(deps, { eventId, seriesId, prefetchedOrderRef, encryptedOrder, emailHash, retainMonths, tryAgain });
      if (!earlyOrderRef) {
        stoppedReason ??= "No orderRef available for on-chain claim";
        resales.giveUp();
      } else if ((await resales.take(earlyOrderRef)) === "cancelled") {
        stopForCancellation();
      }
    }
    resoldAt = resales.kept();
    trimPages();
    if (resoldAt.length > 0) console.log(`[fulfilment] ${session.id}: ${resoldAt.length} of ${quantity} from resale`);
  }
  const resold = resoldAt.length;
  // What no seller's ticket filled is refunded, never minted. It asks the stamp alone, so it holds with
  // resale switched off since, or its records unreadable.
  if (isResale && !stoppedReason && resold < quantity) {
    stoppedReason = "The ticket put up for resale was gone";
  }

  // An order signed for by an earlier run: only the chain says whether its tickets exist. Nothing found
  // above may turn one that does into a refund, or send one of a cancelled event.
  const minted = before?.kind === "minted" ? before : null;
  if (minted) {
    isV2 = true;
    v2OnChainEventId = minted.mint.onChainEventId;
    mintContract = minted.mint.contract;
    if (cancelled) noteMinted(deps, session.id, minted.mint, minted.slots);
    else stoppedReason = null;
  } else if (before) {
    stoppedReason ??= "Its mint never reached the chain";
    try {
      deps.closePaidOrder(session.id, "not-minted");
    } catch (err) {
      console.error(`[fulfilment] ${session.id}: its order record was not closed (the sweep will):`, err);
    }
  }

  // ── 4. Mint (the whole block is fenced: an unexpected throw becomes a
  //       stoppedReason, never an escape past the refund) ──
  if (stoppedReason) {
    // Sales re-check refused the mint — fall through to the refund + payout
    // void below with zero claims, exactly as a SalesClosed revert would have.
  } else if (resold === quantity) {
    // Every ticket is somebody's that was up for resale: nothing to mint.
  } else if (isV2 && mintContract) {
    try {
      const orderRef = minted?.mint.orderRef ?? earlyOrderRef ?? await resolveOrderRef(deps, { eventId, seriesId, prefetchedOrderRef, encryptedOrder, emailHash, retainMonths, tryAgain });
      const made = await mintV2({
        deps,
        ...(minted ? { before: minted } : {}),
        sessionId: session.id,
        eventId,
        seriesId,
        quantity,
        v2OnChainEventId,
        mintContract,
        orderRef,
        accountClaim,
        claimedResults,
        ...(seated ? { seated } : {}),
        ...(holdingPlan ? { holding: holdingPlan } : {}),
        receipts: holdingReceipts,
        onMinted: (tickets) => {
          try {
            noteFound({ minted: tickets });
          } catch (err) {
            console.error("[fulfilment] the hold's count was not updated (continuing):", err);
          }
        },
        // `tryAgain` may have said why already (the event was cancelled meanwhile).
        setStopped: (reason) => {
          stoppedReason ??= reason;
        },
        tryAgain,
        startedAt,
        sendBy: startedAt + PAID_LAST_SEND_MS,
      });
      accountClaimBound = made.accountClaimBound;
      leftOpen = made.taken === true;
      mintUnresolved = made.unresolved;
    } catch (err) {
      // Nothing inside mintV2 is meant to reach here — every known failure sets
      // stoppedReason and returns. This is the fence for the unknown one: a
      // throw between the mint and the QR build. Whatever was minted is in
      // claimedResults already and will be emailed; the rest is refunded.
      // Slots minted but not signed are lost to the organiser's supply — said
      // loudly, because it is the one outcome no refund repairs.
      const msg = errMessage(err);
      console.error(
        `[fulfilment] unexpected throw during mint (issued=${claimedResults.length}/${quantity}) — ` +
          `refunding the remainder:`,
        err,
      );
      stoppedReason = `Fulfilment failed: ${msg}`;
      // Seats may be on chain already: their hold is kept, never released to resell.
      mintUnresolved = true;
      // Where its keys can be made again it is finished later, whole: no half of it is sent or refunded now.
      leftOpen = finishedLater(deps, session.id, mintContract);
      if (leftOpen) claimedResults.length = 0;
    }
  } else {
    // No fallback rail: the contract is the only ticket ledger, and a series
    // without an on-chain registration has nothing to mint against. Setting
    // `stoppedReason` drives the full auto-refund + payout void below — the
    // same money outcome the deleted v1 path's guaranteed "No tickets
    // available" produced, without pretending to try. create-checkout now
    // refuses these sessions up front; this covers one created before that
    // gate.
    //
    // Since #426 this means the session carried no validated id AND this server
    // holds no registration record — both server-side facts. It is no longer
    // reachable by a feed that merely failed to load or was re-signed without
    // its `onChainEventId`, which used to land a paid buyer here.
    console.error(`[fulfilment] Paid session for unregistered series ${seriesId} — refunding`);
    stoppedReason = "Series is not registered on chain — no mint path";
  }

  // ── 4a. Let go of a general hold (fenced: a store hiccup must not block the refund) ──
  // At once: what was minted left the stock as it was minted (`noteMintedSlots`), so from here the hold
  // would count it twice. Until here concurrent /reserve calls saw it held through the slow mint.
  if (metaReservationId && !seatingPin) {
    try {
      const consumed = deps.consumeReservation(metaReservationId, session.id);
      if (consumed) {
        console.log(
          `[fulfilment] Consumed reservation ${metaReservationId} (qty=${consumed.quantity}, claimed=${claimedResults.length})`,
        );
      }
    } catch (err) {
      console.error("[fulfilment] consumeReservation threw (continuing):", err);
    }
  }
  // The hold may have run out long before this was paid, and its tickets been promised since.
  if (!seatingPin) trimPages();

  // ── 4b. The held order box (#546): stored only once tickets exist ──
  // Its ref is the root of the held bytes, known already, so the mint above
  // never waited on this, and a failed store never refunds a paid sale: the
  // hold stays paid, the retry worker stores it, and the organiser's view
  // serves it from the hold meanwhile. A sale that issued NO ticket is being
  // refunded: its box is dropped, never stored - that buyer did not buy.
  if (heldOrderRef && !leftOpen) {
    if (claimedResults.length + resold > 0) {
      try {
        await deps.storeHeldOrder(heldOrderRef);
      } catch (err) {
        console.warn(`[fulfilment] Held order ${heldOrderRef.slice(0, 10)}… not stored yet (retry worker will):`, err);
      }
    } else if (!deps.releaseHeldOrder(heldOrderRef)) {
      console.error(`[fulfilment] ${session.id}: refunded sale's held order ${heldOrderRef.slice(0, 10)}… could not be dropped`);
    }
  }

  // ── 5. Release the seat hold (fenced: a store hiccup must not block the refund) ──
  // A seated hold this sale claimed: minted or unknown keeps its seats taken; nothing
  // minted puts them back on sale at once. One this sale could NOT claim is another
  // session's (or gone): left alone.
  if (metaReservationId && seatedClaimed) {
    const outcome = claimedResults.length > 0 ? "minted" : mintUnresolved ? "unresolved" : "not-minted";
    if (claimedResults.length > 0 && claimedResults.length !== quantity) {
      console.error(`[fulfilment] ${session.id}: seated mint issued ${claimedResults.length}/${quantity} — INVARIANT BROKEN (one call, all or nothing)`);
    }
    try {
      deps.settleSeatedHold(metaReservationId, session.id, outcome);
    } catch (err) {
      console.error("[fulfilment] settleSeatedHold threw (continuing):", err);
    }
  }

  // ── 6. Refund the unfilled part ──
  // Partial-refund logic: if some tickets claimed but the batch couldn't
  // finish (oversold mid-flight, etc.), refund only the unfilled portion
  // pro-rata against amount_total. Refunding the whole intent here would
  // claw back £176 from a buyer who already received 7 of 8 emailed tickets.
  // If ZERO tickets claimed, refund the whole intent as before.
  const { unfilled, empty } = orderCounts(quantity, resold, claimedResults.length);
  let refund: RefundOutcome = { kind: "not-needed" };
  const piId = paymentIntentId(session);
  if (refundByCancellation) {
    refund = { kind: "queued-cancellation" };
  } else if (refundedElsewhere) {
    refund = { kind: "refunded-elsewhere" };
  } else if (leftOpen) {
    refund = { kind: "left-open" };
  } else if (stoppedReason && unfilled > 0) {
    if (!piId) {
      refund = { kind: "no-payment-intent" };
      console.error(`[fulfilment] stopped (${stoppedReason}) but session ${session.id} has no payment intent to refund`);
    } else {
      // Direct-charge sessions: refund must go through the connected account.
      // connectedAccountId is stamped into metadata at checkout-session creation.
      const connectedAccountId = metaConnectedAccountId || undefined;
      const amountTotal = session.amount_total ?? 0;
      // Pro-rata the total (which already includes any buyer-paid fee) by
      // unit. Round so we never refund more than was paid. A "cover the fees"
      // booking fee is one order-level line, so each unfilled ticket refunds
      // an even share of it - approximate by design.
      // With resold tickets, by position: their shares are refunded on their own records.
      const refundAmount = resold > 0
        ? unfilledShare(amountTotal, quantity, resoldAt, claimedResults.length)
        : amountTotal > 0 && quantity > 0
          ? Math.min(amountTotal, Math.round((amountTotal / quantity) * unfilled))
          : 0;
      const refundMetadata: Record<string, string> = {
        reason: "ticket-claim-failed",
        failureMessage: stoppedReason.slice(0, 200),
        // The retry job (#367) recognises a refund that landed while the
        // response was lost by this marker — never re-creates one.
        sessionId: session.id,
        seriesId,
        eventId,
        quantityPaid: String(quantity),
        quantityClaimed: String(claimedResults.length),
        quantityUnfilled: String(unfilled),
        ...(resold > 0 ? { quantityResold: String(resold) } : {}),
      };
      const refundParams: Stripe.RefundCreateParams = {
        payment_intent: piId,
        reason: "requested_by_customer",
        // #121. Stripe does NOT refund the application fee by default — the
        // connected account (the organiser, merchant of record on a direct
        // charge) eats it. Every refund on this path is caused by OUR side —
        // a mint that reverted, a feed or chain we could not read, a sale we
        // closed — so the platform fee goes back with it: in full on a full
        // refund, pro-rata on a partial (Stripe's semantics). Stripe's own
        // processing fee is not returnable by anyone; ORGANISER_TERMS §6
        // says so. A buyer-requested refund is a different policy and does
        // not come through here.
        refund_application_fee: true,
        metadata: refundMetadata,
      };
      // Only set `amount` for partial refunds: an order that got nothing omits it,
      // so Stripe refunds the full intent.
      // An order with a resold ticket always names one: that ticket's share is not ours to send back.
      if (resold > 0 || (!empty && refundAmount > 0)) {
        refundParams.amount = refundAmount;
      }
      // Recorded as an ATTEMPT, before Stripe is called: if the call throws, the
      // retry job (#367) lands this same refund later, and its event must still
      // read as ours.
      try {
        deps.recordAutoRefund(session.id, refundParams.amount ?? amountTotal);
      } catch (err) {
        console.error("[fulfilment] recordAutoRefund threw (continuing to refund):", err);
      }
      try {
        // Idempotent at Stripe for 24h: a retry after a lost response returns
        // the original refund instead of minting a second (partial) one.
        const created = await deps.createRefund(refundParams, connectedAccountId, `woco-autorefund-${session.id}`);
        refund = { kind: "created", refundId: created.id, amount: refundParams.amount ?? "full" };
        console.log(
          `[fulfilment] Auto-refunded ${piId} (refund=${created.id}, amount=${refundParams.amount ?? "full"}, unfilled=${unfilled}/${quantity}) — ${stoppedReason}`,
        );
        // A wholly refunded sale is not voided: Stripe keeps its processing fee,
        // so the sale nets below zero and that debt must come off the organiser's
        // next payout (#781). Flagged so the sweep reads it now rather than at the
        // event's date. Partial refunds need no flag: the sale is still due on
        // its date and the sweep reads its real balance transactions then.
        if (empty) {
          try {
            deps.flagPayoutRecheck(session.id);
          } catch (err) {
            console.error("[fulfilment] flagPayoutRecheck threw after a successful refund:", err);
          }
        }
      } catch (refundErr) {
        const error = errMessage(refundErr);
        refund = { kind: "failed", error };
        console.error("[fulfilment] Auto-refund FAILED — recording for retry:", refundErr);
        // The one branch of the invariant that had no ledger (#367). The retry
        // job replays exactly these params; /api/health alarms until it lands.
        try {
          deps.recordPendingRefund({
            sessionId: session.id,
            paymentIntentId: piId,
            connectedAccountId,
            ...(refundParams.amount !== undefined ? { amount: refundParams.amount } : {}),
            reason: stoppedReason,
            metadata: refundMetadata,
            error,
          });
        } catch (recordErr) {
          console.error("[fulfilment] could not record the pending refund either — INVARIANT BROKEN:", recordErr);
        }
      }
    }
  }

  // ── 7. Consent (fenced: a store problem must not cost the email) ──
  // Record the checkout marketing decision — only now that a ticket actually
  // landed. An abandoned or refunded-in-full purchase must not leave a marketing
  // permission behind, which is why this lives in the webhook rather than at
  // session creation. A GRANT (or a soft opt-in) goes to the consent store as
  // evidence, a REFUSAL goes to suppression so it is enforced by the existing
  // send-time check and survives a CSV re-upload.
  // The attendee index (#387) is written for EVERY email buyer, whatever they
  // chose about marketing, and independently of whether a consent decision was
  // even offered — it records that this person bought a ticket, not that they
  // agreed to anything. It is what lets the organiser prove a broadcast
  // recipient is their attendee, so without it "your event is cancelled"
  // reaches nobody. Gated on a ticket actually landing, for the same reason
  // consent is: an abandoned purchase must not create an attendee.
  if (claimedResults.length > 0 && emailHash) {
    try {
      deps.recordAttendeeEmail(eventId, emailHash, claimedAt);
    } catch (err) {
      console.error("[fulfilment] attendee index write threw (continuing):", err);
    }
  }

  // No organiser (the feed was unreadable) still goes to capture, which counts a
  // yes it cannot record rather than let it vanish.
  if (marketing && claimedResults.length + resold > 0 && emailHash) {
    try {
      deps.captureCheckoutConsent({
        emailHash,
        organiserAddress: eventCreatorAddress,
        choice: marketing.choice,
        ...(marketing.organiserName ? { organiserName: marketing.organiserName } : {}),
        ...(eventOrderFields ? { orderFields: eventOrderFields } : {}),
        ...(marketing.wordingHash ? { wordingHash: marketing.wordingHash } : {}),
        ts: claimedAt,
        eventId,
      });
    } catch (err) {
      console.error("[fulfilment] consent capture threw (continuing to email):", err);
    }
  }

  // ── 7d. Keep the receipts (accessories: fenced, never a refund, never a missed email) ──
  // Before the email, so a guest's link can name the box. Only a guest's link goes in
  // the email, and only to the purchase address the sale was made with.
  let holdingKeepUrl: string | undefined;
  // Counted, never acted on: a ticket issued without the receipt it was owed.
  let holdingMissed: string | null = holdingPlanFailed && claimedResults.length > 0 ? "the sale's receipt request could not be read" : null;
  if (holdingPlan && holdingReceipts.length < claimedResults.length) {
    holdingMissed = `${claimedResults.length - holdingReceipts.length} of ${claimedResults.length} receipts not signed`;
  }
  if (holdingPlan && holdingReceipts.length > 0) {
    const plan = holdingPlan;
    try {
      deps.recordSaleReceipts(
        session.id,
        holdingReceipts.map(({ holding }) => ({ slot: holding.slot, digest: ticketHoldingDigest(plan.target, holding) })),
      );
    } catch (err) {
      console.error(`[fulfilment] ${session.id}: receipt digests not recorded — the void list cannot name them: ${errMessage(err)}`);
    }
    try {
      const kept = await deps.keepHoldingReceipts({
        sessionId: session.id,
        eventId,
        seriesId,
        target: plan.target,
        receipts: holdingReceipts,
        pickupId: plan.pickupId,
        pickupPub: plan.pickupPub,
        ...(emailHash ? { emailHash } : {}),
        ...(plan.guest
          ? {
              guest: {
                r: plan.guest.r,
                holders: plan.holders,
                answerKeys: plan.answerKeys,
                nkCommit: plan.nkCommit,
                pickupSigner: plan.guest.pickupSigner,
              },
            }
          : {}),
      });
      if (kept?.keepUrl && claimerEmail) holdingKeepUrl = kept.keepUrl;
      if (!kept) holdingMissed = "receipts signed but not kept";
    } catch (err) {
      holdingMissed = "receipts signed but not kept";
      console.error(`[fulfilment] ${session.id}: receipts not kept (the sale stands): ${errMessage(err)}`);
    }
  }
  if (holdingMissed) {
    try {
      deps.noteHoldingMissed(session.id, holdingMissed);
    } catch (err) {
      console.error(`[fulfilment] ${session.id}: missed receipt not counted: ${errMessage(err)}`);
    }
  }

  // ── 8. Deliver ──
  let email: EmailOutcome;
  if (claimedResults.length === 0) {
    email = resold > 0 ? "moved-only" : "nothing-issued";
  } else if (!claimerEmail) {
    email = "no-address";
    // Checkout refuses an order with no email (#1156), so this is a fault of ours: a buyer
    // who paid and has no code to show at the door.
    console.error(
      `[fulfilment] ${session.id}: ${claimedResults.length} ticket(s) of event ${eventId} issued with no email to send them to`,
    );
  } else {
    // Held for the organiser BEFORE the email, so even a send that throws leaves a copy
    // to resend from (#983). Only to the authoritative key - the one sales seal to.
    const holdKeys = orderKeys ? sellableKeys(orderKeys) : null;
    if (holdKeys?.ok) {
      try {
        await deps.holdTicketCopy({
          sessionId: session.id,
          eventId,
          seriesId,
          orderKeyRef: holdKeys.keys.orderKeyRef,
          tickets: claimedResults,
        });
      } catch (err) {
        console.error("[fulfilment] ticket hold threw (continuing to email):", err);
      }
    } else {
      console.warn(`[fulfilment] ${session.id}: no order key on record - tickets emailed without a held copy`);
    }
    let siteTheme: { palette: SitePalette; contactEmail?: string } | null = null;
    if (metaSiteId) {
      try {
        siteTheme = await deps.getSiteTheme(metaSiteId, eventId);
      } catch (err) {
        // Palette is cosmetic; the default brand is the correct fallback.
        console.warn("[fulfilment] getSiteTheme threw — sending with default palette:", err);
      }
    }
    const failureContext: Record<string, string> = {
      stripeSessionId: session.id,
      eventId,
      ...(metaSiteId ? { siteId: metaSiteId } : {}),
    };
    // A paid-for ticket with a blank title would still be minted and bound;
    // skipping the email over cosmetics would break the invariant for nothing.
    const title = eventTitle || "Your tickets";
    try {
      await deps.sendTicketEmail({
        to: claimerEmail,
        eventId,
        eventTitle: title,
        eventDate,
        eventEndDate: eventEndDate || undefined,
        eventLocation,
        seriesName,
        totalSupply,
        tickets: claimedResults,
        buyerName,
        palette: siteTheme?.palette,
        imageHash: eventImageHash || undefined,
        imageGateway: eventImageGateway || undefined,
        // Attendee replies reach the organiser instead of a void. Absent for
        // events with no site, or no contact email set on it.
        replyTo: siteTheme?.contactEmail,
        // `to` here IS the verified purchase email (Stripe checkout) — the
        // only path allowed to mint Route A gate tokens. The button is for what
        // is NOT in an account yet: every ticket of an anonymous order, the
        // other tickets of a group order (per-ticket links for forwarding), and
        // a signed-in buyer's single ticket when the add above did not land
        // (#582). Only a ticket that was actually added goes without it.
        profileCta: !accountClaimBound || claimedResults.length > 1,
        ...(holdingKeepUrl ? { holdingKeepUrl } : {}),
        // The buyer has paid. If every retry and the failover both fail, this
        // is what makes the undelivered ticket findable — see
        // lib/email/failure-ledger.ts.
        failureContext,
      });
      email = "sent";
    } catch (err) {
      email = "failed";
      if (alreadyLedgered(err)) {
        // sendEmail wrote the row (and queued a transient retry) before it threw.
        console.error("[fulfilment] ticket email failed (recorded in email-failures):", err);
      } else {
        // Never reached the mailer — render, config, anything. Without this the
        // buyer has paid, the tickets exist, and nothing anywhere says they
        // were not delivered. Write the row ourselves; never throw from here.
        console.error("[fulfilment] ticket email never sent — recording in email-failures:", err);
        try {
          deps.recordUndeliveredTicket({
            to: claimerEmail,
            subject: `Your ticket — ${title}`,
            error: `ticket email never sent: ${errMessage(err)}`,
            context: failureContext,
          });
        } catch (ledgerErr) {
          console.error("[fulfilment] could not record the undelivered ticket either:", ledgerErr);
        }
      }
    }
  }

  if (email === "sent") {
    try {
      deps.recordTicketsEmailed?.(session.id);
    } catch (err) {
      console.error("[fulfilment] recordTicketsEmailed threw (continuing):", err);
    }
  }

  // A guest's secret has done its one job (the email link): drop it. Best effort - the
  // link string itself cannot be wiped in JS, and goes out of scope with this call.
  holdingPlan?.guest?.r.fill(0);

  // ── 9. Door entries (fenced: the door list is a convenience, never the sale) ──
  // After the email, so a slow seal delays nothing a buyer waits for.
  if (claimedResults.length > 0) {
    try {
      await deps.sealDoorEntries(
        eventId,
        claimedResults.map((r) => ({ seriesId, edition: r.edition, owner: r.owner })),
        { ...(claimerEmail ? { email: claimerEmail } : {}), ...(buyerName ? { buyerName } : {}) },
      );
    } catch (err) {
      console.error("[fulfilment] door entries threw (continuing):", err);
    }
  }

  return {
    sessionId: session.id,
    kind: "processed",
    quantity,
    issued: claimedResults.length,
    ...(resold > 0 ? { resold } : {}),
    stoppedReason,
    refund,
    email,
  };
}

// ---------------------------------------------------------------------------
// v2 mint
// ---------------------------------------------------------------------------

/**
 * How long a paid order goes on trying a step that left nothing behind.
 */
export const PAID_RETRY_MS = 5 * 60_000;
/**
 * No mint is sent later than this into an order, a second one after a displaced first included:
 * read for ten minutes (`MINT_RESOLVE_BOUND_MS`), it must still fit inside the twenty its hold is
 * kept (`FULFIL_PIN_MS`), after which its tickets can be sold to somebody else.
 */
export const PAID_LAST_SEND_MS = 9 * 60_000;
export const PAID_RETRY_WAITS_MS = [2_000, 4_000, 8_000, 15_000] as const;
type TryAgain = (what: string, err: unknown) => Promise<boolean>;

interface MintV2Args {
  deps: FulfilmentDeps;
  /** The sale the minted slots are recorded under (#645 part C). */
  sessionId: string;
  eventId: string;
  seriesId: string;
  quantity: number;
  v2OnChainEventId: string;
  /** From the registration record (#563) — never the feed, never today's env default. */
  mintContract: EventContractTarget;
  /** From `resolveOrderRef`; undefined = nothing to seal the order to, so no mint. */
  orderRef: string | undefined;
  accountClaim: { parentAddress: string } | undefined;
  /** Filled in place: one entry per slot actually minted AND signed. */
  claimedResults: ClaimedTicket[];
  /** Allocated seating: burner i is minted in `seats[i]`, from the claimed hold. */
  seated?: SeatedMint;
  /** Ticket receipts to sign, by order position (= burner index); absent = none. */
  holding?: HoldingPlan;
  /** Filled in place: one receipt per slot signed and checked, in slot order. */
  receipts: SignedReceipt[];
  /** Hears how many are minted so far, as each lot lands: they have left the stock. Must not throw. */
  onMinted(tickets: number): void;
  setStopped(reason: string): void;
  tryAgain: TryAgain;
  /** Epoch ms. */
  startedAt: number;
  /** Epoch ms: `PAID_LAST_SEND_MS` after the order began. */
  sendBy: number;
  /** An earlier run's mint, read back from the chain: nothing is minted, these are signed and sent. */
  before?: Extract<SignedBefore, { kind: "minted" }>;
}

/** The sale and the order's record both learn what was minted: a refund must reach these slots whatever happens next. */
function noteMinted(deps: FulfilmentDeps, sessionId: string, mint: Omit<OrderMint, "contract"> & { contract: EventContractTarget }, slots: number[], seats = mint.seats): void {
  try {
    // The record stays open until the sale has them.
    if (deps.recordSaleSlots(sessionId, mint.onChainEventId, contractKey(mint.contract), slots, mint.orderRef, seats, mint.owners)) {
      deps.closePaidOrder(sessionId, "minted");
    }
  } catch (err) {
    console.error(`[fulfilment/v2] recordSaleSlots threw — a refund will not void these slots:`, err);
  }
}

/**
 * Something was signed for this order, its keys can be made again, and nothing here proves what became
 * of it: it stays open. The sweep (lib/ledger3-mint/finish.ts) sends its tickets, or refunds it on proof.
 */
function finishedLater(deps: FulfilmentDeps, sessionId: string, contract: EventContractTarget | undefined): boolean {
  return !!contract && ledgerTraits(contract.version).keysRemade && deps.orderTaken(sessionId);
}

/**
 * The receipts a sale will carry (woco-ops/spec-receipt-note-20261123.md 5): the values
 * each ticket's receipt commits to, by order position. For a guest (option A) the order
 * secret rides along ONLY to build the email link, and is zeroed after the email.
 */
interface HoldingPlan {
  target: HoldingTarget;
  holders: string[];
  answerKeys: string[];
  nkCommit: string;
  pickupId: string;
  pickupPub: string;
  guest?: { r: Uint8Array; pickupSigner: string };
}

/**
 * Which receipts, if any. Only on ledger2, the contract card sales mint on. A signed-in
 * buyer's own request wins; with none (an older client), a buyer with an email address
 * gets a guest's receipt, its link in that email. Throws only on a store fault: no
 * receipt then.
 */
function planHolding(
  deps: FulfilmentDeps,
  sessionId: string,
  quantity: number,
  signedIn: boolean,
  claimerEmail: string | undefined,
  contract: EventContractTarget,
): HoldingPlan | null {
  if (!deps.holdingReceiptsOn() || !ledgerTraits(contract.version).receiptsBesideMint) return null;
  const target: HoldingTarget = { chainId: contract.chainId, ledger: contract.address.toLowerCase() };
  if (signedIn) {
    const q = deps.holdingRequest(sessionId);
    if (q && q.holders.length === quantity && q.answerKeys.length === quantity) {
      return { target, holders: q.holders, answerKeys: q.answerKeys, nkCommit: q.nkCommit, pickupId: q.pickupId, pickupPub: q.pickupPub };
    }
  }
  if (!claimerEmail) return null;
  const r = deps.newHoldingSecret();
  const pv = holdingPublicValues(r, quantity);
  return {
    target,
    holders: pv.holders,
    answerKeys: pv.answerKeys,
    nkCommit: pv.nkCommit,
    pickupId: pv.pickupId,
    pickupPub: Buffer.from(pv.pickupPub).toString("hex"),
    guest: { r, pickupSigner: pv.pickupSigner },
  };
}

/** A seated sale's seats, and each one as the hold pinned it (label and parts). */
interface SeatedMint {
  seats: number[];
  labels: Map<number, SeatedHoldSeat | null>;
}

/** One minted ticket, as the ticket email gets it. `seat`: the seat it was issued in. */
type ClaimedTicket = { edition: number; owner: string; qrContent: string; seatLabel?: string; seat?: TicketSeat };

/**
 * The one order box every ticket of the order names: the buyer's own, or the minimal one made
 * here (same buyer, same form). Undefined when neither exists.
 */
async function resolveOrderRef(
  deps: FulfilmentDeps,
  a: {
    eventId: string;
    seriesId: string;
    prefetchedOrderRef: string | undefined;
    encryptedOrder: SealedBoxV2 | undefined;
    /** The buyer's email HMAC, recorded with the fallback order so it can be found (#546). */
    emailHash: string | undefined;
    /** Checkout's snapshot of the notice's period (#547), recorded with the fallback order. */
    retainMonths: number | undefined;
    tryAgain: TryAgain;
  },
): Promise<string | undefined> {
  if (a.prefetchedOrderRef || !a.encryptedOrder) return a.prefetchedOrderRef;
  // Storing it again is safe: the store keeps one record per box.
  for (;;) try {
    const ref = await deps.storeOrderBlob(JSON.stringify(a.encryptedOrder), {
      eventId: a.eventId,
      seriesId: a.seriesId,
      ...(a.emailHash ? { emailHash: a.emailHash } : {}),
      ...(a.retainMonths !== undefined ? { retainMonths: a.retainMonths } : {}),
    });
    console.log(`[fulfilment/v2] Fallback order uploaded: ${ref}`);
    return ref;
  } catch (err) {
    if (await a.tryAgain("storing the order", err)) continue;
    console.warn("[fulfilment/v2] Fallback order upload failed:", err);
    return undefined;
  }
}

/**
 * The on-chain rail. Every KNOWN failure sets a stop reason and returns — the
 * caller turns that into a refund. Only an unknown throw escapes, and the
 * caller fences that too.
 *
 * Returns whether the buyer's account claim was actually bound, so the email
 * can offer Add to WoCo exactly when there is something left to add (#582).
 */
async function mintV2(a: MintV2Args): Promise<{ accountClaimBound: boolean; unresolved: boolean; taken?: true }> {
  const { deps, eventId, seriesId, quantity, claimedResults } = a;
  let unresolved = false;

  const batchOrderRef = a.orderRef;

  // No manifest read here, on purpose (#368): the series manifest blob used to
  // be fetched for the object-body refs the QR once carried. The QR is a ticket
  // signature now, the contract holds `manifestRef` from registration, and
  // door verification is ecrecover vs `slotOwner` — so the only thing a
  // Swarm read could still do on this path is refund a paid buyer over a blip.

  if (!batchOrderRef) {
    a.setStopped("No orderRef available for on-chain claim");
    return { accountClaimBound: false, unresolved };
  }
  // An order is ONE mint, all or nothing, and one record.
  if (!a.before && (quantity > deps.onChainBatchMax || (a.seated && a.seated.seats.length !== quantity))) {
    a.setStopped("The order does not fit one mint — refunding");
    return { accountClaimBound: false, unresolved };
  }

  const orderRefBytes32 = "0x" + batchOrderRef;

  // Generate ALL burners up front. Keys live in memory only for as long
  // as it takes to sign their canonical message; the array is discarded
  // when this scope exits. Nothing about the burner is persisted apart
  // from its address (recorded on-chain as slotOwner) - except on a version
  // where a lost key could not be replaced by us: there they can be made again
  // until the tickets are delivered, and nothing is sent unless they can.
  let burners: Burner[];
  if (ledgerTraits(a.mintContract.version).keysRemade) {
    for (;;) try {
      burners = deps.orderBurners({ id: a.sessionId, contract: a.mintContract, onChainEventId: a.v2OnChainEventId, quantity }, !!a.before);
      break;
    } catch (err) {
      // It had keys before, and these cannot be made: tickets may exist under them.
      if (a.before || (err as { begun?: unknown } | null)?.begun === true) {
        console.error(`[fulfilment/v2] ${a.sessionId}: signed for before, and its ticket keys cannot be made again:`, errMessage(err));
        a.setStopped(errMessage(err));
        return { accountClaimBound: false, unresolved: true, taken: true };
      }
      if ((err as { again?: unknown } | null)?.again === true && (await a.tryAgain("keeping the ticket keys", err))) continue;
      console.error(`[fulfilment/v2] ${a.sessionId}: no ticket keys:`, errMessage(err));
      a.setStopped(errMessage(err));
      return { accountClaimBound: false, unresolved };
    }
  } else {
    burners = Array.from({ length: quantity }, () => deps.generateBurner());
  }

  const owners = burners.map((w) => w.address);
  if (a.before && a.before.mint.owners.join() !== owners.join().toLowerCase()) {
    console.error(`[fulfilment/v2] ${a.sessionId}: its tickets were minted to other keys than these - nothing sent`);
    a.setStopped("Its tickets were minted to other keys");
    return { accountClaimBound: false, unresolved: true, taken: true };
  }
  while (!a.before) {
    const r = deps.beginPaidOrder(a.sessionId, {
      contract: a.mintContract,
      onChainEventId: a.v2OnChainEventId,
      orderRef: batchOrderRef,
      owners,
      ...(a.seated ? { seats: a.seated.seats } : {}),
    }, { startedAt: a.startedAt, sendBy: a.sendBy });
    if (r === "begun") break;
    // Another run got there since the first look: its mint may land, so its seats and money stay as they are.
    if (r === "taken") {
      a.setStopped("A mint was signed for this order by another run");
      return { accountClaimBound: false, unresolved: true, taken: true };
    }
    const err = new Error("The order could not be written down");
    if (await a.tryAgain("writing the order down", err)) continue;
    a.setStopped(err.message);
    return { accountClaimBound: false, unresolved };
  }

  const slotsForBurners: number[] = [];
  /** Seated only: the seat each of `slotsForBurners` was minted in. */
  const seatsForBurners: number[] = [];
  if (a.before) {
    slotsForBurners.push(...a.before.slots);
    seatsForBurners.push(...(a.before.mint.seats ?? []));
    noteMinted(deps, a.sessionId, a.before.mint, a.before.slots);
    console.log(`[fulfilment/v2] ${a.sessionId}: finishing a mint sent earlier, slots=${slotsForBurners.join(",")}`);
  }
  const journal = deps.mintJournal(a.sessionId);
  while (!a.before) {
    try {
      let seats: number[] | undefined;
      if (a.seated) {
        const minted = await deps.batchClaimSeatsOnChain(a.v2OnChainEventId, owners, a.seated.seats, orderRefBytes32, a.mintContract, journal, a.sendBy);
        slotsForBurners.push(...minted.map((m) => m.slot));
        seatsForBurners.push(...(seats = minted.map((m) => m.seat)));
      } else {
        slotsForBurners.push(...(await deps.batchClaimForOnChain(a.v2OnChainEventId, owners, orderRefBytes32, a.mintContract, journal, a.sendBy)));
      }
      a.onMinted(slotsForBurners.length);
      noteMinted(deps, a.sessionId, { contract: a.mintContract, onChainEventId: a.v2OnChainEventId, orderRef: batchOrderRef, owners }, slotsForBurners, seats);
      console.log(`[fulfilment/v2] minted slots=${slotsForBurners[0]}..${slotsForBurners[slotsForBurners.length - 1]}`);
      break;
    } catch (err) {
      const name = (err as { name?: unknown } | null)?.name;
      // Only this one: after a send, a second mint can give one payment two sets of tickets.
      if (name === "MintNotSentError" && (await a.tryAgain("the mint", err))) continue;
      const msg = errMessage(err);
      console.error("[fulfilment/v2] the mint failed:", msg);
      a.setStopped(msg);
      if (finishedLater(deps, a.sessionId, a.mintContract)) return { accountClaimBound: false, unresolved: true, taken: true };
      // #994: it may yet land - a seated hold is then kept, never resold.
      unresolved = name === "MintUnresolvedError";
      deps.closePaidOrder(a.sessionId, unresolved ? "unresolved" : "not-minted");
      break;
    }
  }

  // Sign + build QR for every slot we actually got. Signing is purely
  // local crypto; ~0.2ms per sig, no chain round-trip.
  for (let i = 0; i < slotsForBurners.length; i++) {
    const slot = slotsForBurners[i];
    const edition = slot + 1;
    const canonical = buildTicketCanonicalMessage({
      onChainEventId: a.v2OnChainEventId,
      seriesId,
      edition,
    });
    const ticketSig = await burners[i].signMessage(canonical);

    // QR carries the per-ticket signature. Door verifies by:
    //   recovered = ecrecover(personalHash(canonical), ticketSig)
    //   require(recovered == slotOwner[onChainEventId][edition - 1])
    const qrContent = `woco://t/${eventId}/${seriesId}/${edition}/${ticketSig}`;
    const pinned = a.seated?.labels.get(seatsForBurners[i]) ?? null;
    claimedResults.push({
      edition,
      owner: burners[i].address,
      qrContent,
      ...(pinned?.label ? { seatLabel: pinned.label } : {}),
      ...(pinned?.ticketSeat ? { seat: pinned.ticketSeat } : {}),
    });

    // The receipt, while this key still owns the slot. An accessory: a failure costs
    // this ticket its receipt, never the ticket. Checked against the key before kept.
    const plan = a.holding;
    if (plan) {
      try {
        if (i >= plan.holders.length) throw new Error("no receipt values for this ticket");
        const holding: TicketHolding = {
          eventId: a.v2OnChainEventId.toLowerCase(),
          slot,
          holder: plan.holders[i]!,
          answerKey: plan.answerKeys[i]!,
          nkCommit: plan.nkCommit,
        };
        const sig = burners[i].signHolding(plan.target, holding);
        if (recoverTicketHoldingSigner(plan.target, holding, sig) === burners[i].address.toLowerCase()) {
          a.receipts.push({ holding, sig });
        } else {
          console.error(`[fulfilment/v2] receipt for slot ${slot} does not recover to its key — not kept`);
        }
      } catch (err) {
        console.error(`[fulfilment/v2] receipt for slot ${slot} not signed (the ticket stands): ${errMessage(err)}`);
      }
    }
  }
  // burners[] goes out of scope here — private keys are unreferenced
  // and eligible for garbage collection.

  // claimed.v2 on the on-chain rail: there is no ClaimedTicket object to
  // stamp (the contract is the ledger), but the buyer's account still
  // gets its gate binding at purchase — first edition only, same
  // group-buy reasoning as before.
  let accountClaimBound = false;
  if (a.accountClaim && slotsForBurners.length > 0) {
    const firstEdition = slotsForBurners[0] + 1;
    // `bindTicket` throws when the binding cannot be persisted — correct at
    // /redeem, wrong here. The tickets are already minted and this sits ABOVE
    // the refund decision and the ticket email, so an escaping throw would
    // leave the buyer charged, the QR contents discarded, no email, no refund,
    // and nothing in the undelivered-ticket ledger. The binding is an
    // accessory at purchase, so it degrades on its own rather than taking
    // fulfilment with it — and the outcome is REPORTED, because the email's
    // Add to WoCo button is the bind-later path and it used to be omitted for
    // exactly this order shape (#582).
    try {
      accountClaimBound = deps.bindTicket({
        seriesId,
        edition: firstEdition,
        eventId,
        parentAddress: a.accountClaim.parentAddress,
        paid: true,
        route: "claim",
        owner: burners[0].address,
      });
      if (accountClaimBound) {
        console.log(`[gate] bound ${seriesId}#${firstEdition} → ${a.accountClaim.parentAddress} (claim, on-chain)`);
      } else {
        console.error(
          `[gate] ${seriesId}#${firstEdition} already bound — not added to ${a.accountClaim.parentAddress}; ` +
            `the ticket email will offer Add to WoCo`,
        );
      }
    } catch (err) {
      console.error(
        `[gate] could not bind ${seriesId}#${firstEdition} for ${a.accountClaim.parentAddress} — ` +
          `fulfilment continues, the ticket email will offer Add to WoCo:`,
        err,
      );
    }
  }
  return { accountClaimBound, unresolved };
}
