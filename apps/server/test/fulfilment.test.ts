/**
 * Paid-session fulfilment (#314).
 *
 * The webhook has told Stripe 200 and consumed the session id before this code
 * runs, so nothing here is ever retried by Stripe. The suite therefore pins ONE
 * property above all others, by making every collaborator throw in turn:
 *
 *   Every paid ticket is issued or refunded, and every issued ticket is either
 *   emailed or recorded in the undelivered ledger. The function never rejects.
 *
 * Plus the ordering that property depends on (ledger before mint, hold release
 * before refund, refund before email, void only on a full refund), and the
 * specific outcome each failure is meant to produce.
 *
 * Everything is driven through `FulfilmentDeps` — no Stripe, chain, bee or
 * `.data` is touched. The fake mirrors the one contract the orchestration
 * relies on: a mailer rejection carrying `ledgered: true` means the mailer has
 * already written the undelivered row.
 */

import { test, describe } from "node:test";
import assert from "node:assert/strict";
import type { EventFeed } from "@woco/shared";
import { deriveXWingKeypairFromSeed } from "@woco/shared/crypto/xwing";
import { openBoxJson, orderSealContext } from "@woco/shared/crypto/sealed-box";
import { Wallet } from "ethers";
import { holdingPublicValues } from "@woco/shared/holding/derive";
import { recoverTicketHoldingSigner, signTicketHolding, ticketHoldingDigest } from "@woco/shared/holding/receipt";
import {
  fulfilPaidSession,
  PAID_LAST_SEND_MS,
  PAID_RETRY_MS,
  PAID_RETRY_WAITS_MS,
  type FulfilmentDeps,
  type FulfilmentSession,
  type FulfilmentOutcome,
  type HoldingRequestView,
} from "../src/lib/stripe/fulfilment.js";
import type { KeepHoldingInput } from "../src/lib/holding/keep.js";
import { inOrder } from "./order.ts";
import { MINT_RESOLVE_BOUND_MS, MintNotSentError } from "../src/lib/chain/mint-resolve.js";
import { FULFIL_PIN_MS } from "../src/lib/event/reservation-store.js";
import { RESERVATION_MAX_QTY } from "@woco/shared/event/reservation";
import { ON_CHAIN_BATCH_MAX } from "../src/lib/chain/sponsor-wallet.js";
import { isAnEnd } from "../src/lib/stripe/unfinished-sales.js";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const EVENT_ID = "ev-000000000001";
const SERIES_ID = "sr-000000000001";
const ON_CHAIN_EVENT_ID = "0x" + "ab".repeat(32);
const MANIFEST_REF = "cd".repeat(32);
const ORDER_REF = "ef".repeat(32);
/** The organiser's real X-Wing order key, so the fallback seal genuinely seals (#642). */
const ORDER_KEY = deriveXWingKeypairFromSeed("0x" + "5e".repeat(32));
const ORDER_KEY_REF = "0b".repeat(32);
const ORGANISER = "0x" + "11".repeat(20);
const FEED_SIGNER = "0x" + "f5".repeat(20);
/** Where the default series' registration lives, as the server's record names it (#563). */
const RECORDED_CONTRACT = { chainId: 421614, address: "0x" + "c2".repeat(20), version: "v2" as const };
const RECORDED_CONTRACT_KEY = `421614:${"0x" + "c2".repeat(20)}`;
const BUYER_WALLET = "0x" + "22".repeat(20);
const ACCT = "acct_test_1";
const FUTURE = "2099-01-01T00:00:00.000Z";
const PAST = "2000-01-01T00:00:00.000Z";
/** Unix seconds, the Stripe `event.created` of the test payment. */
const PAID_AT = 1_800_000_000;

function eventFeed(over: Partial<EventFeed> = {}, series: Partial<EventFeed["series"][number]> = {}): EventFeed {
  return {
    v: 1,
    eventId: EVENT_ID,
    title: "Test Night",
    description: "",
    imageHash: "00".repeat(32),
    startDate: FUTURE,
    endDate: FUTURE,
    location: "The Venue",
    creatorAddress: ORGANISER as `0x${string}`,
    createdAt: PAST,
    series: [
      {
        seriesId: SERIES_ID,
        name: "General",
        description: "",
        totalSupply: 100,
        price: 2000,
        onChainEventId: ON_CHAIN_EVENT_ID,
        swarmManifestRef: MANIFEST_REF,
        ...series,
      },
    ],
    ...over,
  } as EventFeed;
}

interface SessionOpts {
  quantity?: number;
  email?: string | null;
  wallet?: string | null;
  orderRef?: string | null;
  reservationId?: string | null;
  siteId?: string | null;
  /** Consent mode's box as create-checkout stamps it: "1" ticked, "0" not, null = no control shown. */
  consent?: "1" | "0" | null;
  /** Marketing keys stamped verbatim, in place of `consent` (own-events mode, malformed keys). */
  marketing?: Record<string, string>;
  connectedAccountId?: string | null;
  paymentIntent?: string | null;
  amountTotal?: number;
  /**
   * The on-chain event the sale was validated against, as create-checkout now
   * stamps it (#426). `null` = a session created BEFORE that shipped, which
   * must still fulfil from the server's registration record.
   */
  onChainEventId?: string | null;
  /**
   * The contract the sale was validated against, as create-checkout stamps it
   * (#563). Absent by default: a session from before that shipped.
   */
  onChainContract?: string;
  /** Drop eventId/seriesId entirely — "not our session". */
  noEventKeys?: boolean;
  /**
   * A `holderPubKey` in the session metadata, as checkout used to stamp it. Sessions
   * created before #518 still carry one and Stripe replays them for days, so the
   * webhook must ignore it rather than resurrect the field.
   */
  legacyHolderPubKey?: string;
  /** Checkout's snapshot of the notice's period (#547). Absent by default. */
  retainMonths?: string;
}

function session(o: SessionOpts = {}): FulfilmentSession {
  const md: Record<string, string> = {};
  if (!o.noEventKeys) {
    md.eventId = EVENT_ID;
    md.seriesId = SERIES_ID;
  }
  md.claimerEmail = o.email === null ? "" : (o.email ?? "buyer@example.com");
  md.claimerAddress = o.wallet === null || o.wallet === undefined ? "" : o.wallet;
  md.quantity = String(o.quantity ?? 2);
  if (o.orderRef !== null) md.orderRef = o.orderRef ?? ORDER_REF;
  if (o.reservationId !== null) md.reservationId = o.reservationId ?? "res-1";
  if (o.siteId !== null) md.siteId = o.siteId ?? "site-1";
  if (o.marketing) Object.assign(md, o.marketing);
  else if (o.consent !== null) {
    Object.assign(md, { marketingMode: "consent", marketingTicked: o.consent ?? "1", marketingVersion: "1", marketingSurface: "order-form" });
  }
  if (o.connectedAccountId !== null) md.connectedAccountId = o.connectedAccountId ?? ACCT;
  if (o.onChainEventId !== null) md.onChainEventId = o.onChainEventId ?? ON_CHAIN_EVENT_ID;
  if (o.onChainContract) md.onChainContract = o.onChainContract;
  if (o.legacyHolderPubKey) md.holderPubKey = o.legacyHolderPubKey;
  if (o.retainMonths !== undefined) md.retainMonths = o.retainMonths;
  return {
    id: "cs_test_1",
    metadata: md,
    amount_total: o.amountTotal ?? 4400,
    currency: "gbp",
    payment_intent: o.paymentIntent === null ? null : (o.paymentIntent ?? "pi_1"),
    customer_details: { name: "  Ada Lovelace " },
  };
}

// ---------------------------------------------------------------------------
// Fake deps — records every call, and can make any one step throw
// ---------------------------------------------------------------------------

type Step =
  | "hashEmail"
  | "resolveSiteEventSigner"
  | "getEvent"
  | "eventKeys"
  | "chainEventEndMs"
  | "lookupOnChainEventId"
  | "saleContractFor"
  | "recordHeldPayout"
  | "getOrganiserByStripeAccount"
  | "storeOrderBlob"
  | "claimHeldOrder"
  | "storeHeldOrder"
  | "releaseHeldOrder"
  | "generateBurner"
  | "orderBurners"
  | "signMessage"
  | "batchClaimForOnChain"
  | "bindTicket"
  | "consumeReservation"
  | "createRefund"
  | "recordPendingRefund"
  | "flagPayoutRecheck"
  | "recordSaleSlots"
  | "orderTaken"
  | "beginPaidOrder"
  | "mintJournal"
  | "closePaidOrder"
  | "recordAutoRefund"
  | "cancellationGate"
  | "enqueueCancellationRefund"
  | "captureCheckoutConsent"
  | "recordAttendeeEmail"
  | "getSiteTheme"
  | "sendTicketEmail"
  | "sendTicketEmailLedgered"
  | "sealDoorEntries"
  | "holdTicketCopy"
  | "recordUndeliveredTicket"
  | "registrationSeatingFor"
  | "claimSeatedHold"
  | "batchClaimSeatsOnChain"
  | "settleSeatedHold"
  | "holdingRequest"
  | "newHoldingSecret"
  | "signHolding"
  | "keepHoldingReceipts"
  | "recordSaleReceipts"
  | "noteHoldingMissed";

/** The seated plan the default seated registration is pinned to. */
const SEAT_PLAN = "0x" + "5d".repeat(32);

interface FakeOpts {
  /** The step that throws. `sendTicketEmailLedgered` rejects with `ledgered: true`. */
  fail?: Step;
  /** Event feed returned by getEvent (`null` = not found). Default: registered v2 series. */
  event?: EventFeed | null;
  /** What eventKeys answers (issue 896). Default: a record whose order key is ORDER_KEY_REF. */
  keys?: Awaited<ReturnType<FulfilmentDeps["eventKeys"]>>;
  /** Value of chainEventEndMs. Default: far future. */
  chainEndMs?: number | null;
  /**
   * What the server's registration record holds for this series (#426).
   * Default: the same id the default feed carries. `null` = never registered
   * here, which is what "not registered on chain" now means — the FEED's copy
   * no longer decides.
   */
  recorded?: string | null;
  /**
   * What `saleContractFor` answers (#563). Default: ok, RECORDED_CONTRACT.
   */
  sale?: ReturnType<FulfilmentDeps["saleContractFor"]>;
  /** What the order's record answers: signed before (at the start, or only by the time it is begun); how many writes fail first. */
  taken?: "start" | "begin";
  /** What the chain says of an order signed for before. Default: not known. */
  before?: Awaited<ReturnType<FulfilmentDeps["signedBefore"]>> | Error;
  /** The order's keys cannot be made again, though it had some. */
  keysLost?: boolean;
  notWritten?: number;
  /** Contract batch cap. Default 100. */
  batchMax?: number;
  /** Chunk index (0-based) at which batchClaimFor reverts. Default: never. */
  revertAtChunk?: number;
  /** Ticket index at which signMessage throws (with fail = "signMessage"). Default 0. */
  signFailAt?: number;
  /** What bindTicket answers. Default true; false = the store already holds this edition. */
  bindReturns?: boolean;
  /** What cancellationGate answers (#644). Default "open". */
  cancellation?: "open" | "cancelled" | "unknown";
  /** Mint calls (either kind) that fail with nothing sent, and order-box stores that throw, before one works. */
  notSent?: number;
  /** Why not: the sponsor's hourly cap, which lifts this long after the start. */
  capLiftsMs?: number;
  storeThrows?: number;
  /** Times the order's ticket keys cannot be kept before they can, and whether that may be asked again. */
  keysFail?: { times: number; again: boolean };
  /** Run at each wait between tries. */
  onSleep?: (n: number) => void;
  stopping?: () => boolean;
  refunded?: () => boolean;
  /** Order refs another completed sale already carries (#661). Default none. */
  takenRefs?: string[];
  /** Whether the session's orderRef is a box HELD since checkout (#546). Default false. */
  held?: boolean;
  /** Whether a non-held orderRef is already on the attendee batch. Default true. */
  orderStored?: boolean;
  /**
   * Allocated seating: the series is registered seated (pinned to `planDigest`, default
   * SEAT_PLAN), the claim fulfilment gets (default seats 10 and 11), and how the seat
   * mint ends (default: mints each seat).
   */
  seated?: { planDigest?: string; claim?: ReturnType<FulfilmentDeps["claimSeatedHold"]>; mintThrows?: Error };
  /**
   * Ticket receipts (woco-ops/spec-receipt-note-20261123.md): the flag, a signed-in
   * buyer's checkout request, and what keeping answers (default: a box root, plus a link
   * for a guest). With `on`, burners are real keys so receipts can be checked.
   */
  holding?: {
    on?: boolean;
    request?: HoldingRequestView | null;
    keepReturns?: { boxRoot: string; keepUrl?: string } | null;
    /** Each burner signs its receipt with some OTHER key: the self-check must drop it. */
    wrongKey?: boolean;
  };
}

function fakeDeps(o: FakeOpts = {}) {
  const calls: string[] = [];
  const refunds: Array<{ params: Record<string, unknown>; account: string | undefined; key: string }> = [];
  const pendingRefunds: Array<Parameters<FulfilmentDeps["recordPendingRefund"]>[0]> = [];
  const emails: Array<Parameters<FulfilmentDeps["sendTicketEmail"]>[0]> = [];
  const ledgerRows: Array<Parameters<FulfilmentDeps["recordUndeliveredTicket"]>[0]> = [];
  /** Rows the MAILER wrote before rejecting with `ledgered: true`. */
  const mailerLedger: string[] = [];
  const held: Array<Record<string, unknown>> = [];
  const rechecked: string[] = [];
  const bindings: Array<Record<string, unknown>> = [];
  const consents: Array<Record<string, unknown>> = [];
  const attendees: Array<{ eventId: string; emailHash: string; at: string }> = [];
  const consumed: string[] = [], consumedBy: unknown[] = [];
  const minted: string[][] = [];
  /** Every order key the fallback seal fetched (issue 896). */
  const keyReads: string[] = [];
  const uploaded: string[] = [];
  /** What the held-order claim and the fallback store were told about the buyer (#546 lookup). */
  const buyerHashes: Array<{ via: string; emailHash: string | undefined }> = [];
  /** What the held-order claim and the fallback store were told to keep the answers for (#547). */
  const retention: Array<{ via: string; retainMonths: number | undefined }> = [];
  /** The on-chain event each batch was minted against — the #426 assertion. */
  const mintedAgainst: string[] = [];
  /** The contract each batch was minted on — the #563 assertion. */
  const mintedOn: unknown[] = [];
  /** The contract each chain-end read went to. */
  const endReadOn: unknown[] = [];
  /** Sale-record writes (#645 part C). */
  /** The order's record: what it was begun with, what was signed (with how many mints had landed by then), how it was closed. */
  const begun: Array<{ sessionId: string; mint: Parameters<FulfilmentDeps["beginPaidOrder"]>[1]; times: { startedAt: number; sendBy: number } }> = [];
  const signedFor: Array<{ sessionId: string; hash: string; minted: number }> = [];
  const closed: string[] = [];
  const mustExistAsked: Array<boolean | undefined> = [];
  let writesToFail = o.notWritten ?? 0;
  const saleSlots: Array<{ sessionId: string; onChainEventId: string; contract: string; slots: number[]; orderRef?: string; seats?: number[]; issuedTo?: string[] }> = [];
  /** Seat mints: the seats asked for, burner by burner. */
  const seatMints: number[][] = [];
  const settles: Array<{ id: string; sessionId: string; outcome: string }> = [];
  const autoRefunds: Array<{ sessionId: string; amount: number }> = [];
  /** Sales handed to a cancellation's refund job (#644). */
  const cancellationQueue: Array<{ eventId: string; sessionId: string; paymentIntentId: string; account: string }> = [];
  /** Door entries asked for (the live door attendee list). */
  const doorEntries: Array<{ eventId: string; tickets: Array<{ seriesId: string; edition: number; owner: string }>; who: { email?: string; buyerName?: string } }> = [];
  /** The (site, event) each theme read was for: the live dep checks the site is the event's organiser's. */
  const themeAsked: Array<[string, string]> = [];
  /** Held ticket copies asked for (#983). */
  const holds: Array<Parameters<FulfilmentDeps["holdTicketCopy"]>[0]> = [];
  /** Ticket receipts: what keeping was handed (the guest secret copied, as fulfilment zeroes it), digests, secrets made, burner addresses. */
  const kept: Array<{ input: KeepHoldingInput; r?: Uint8Array }> = [];
  const saleReceipts: Array<{ sessionId: string; receipts: Array<{ slot: number; digest: string }> }> = [];
  /** Sales owed receipts that got none (the health count). */
  const missed: Array<{ sessionId: string; why: string }> = [];
  const secrets: Uint8Array[] = [];
  const burnerAddresses: string[] = [];
  let nextSlot = 0;
  let chunkIdx = 0;
  let burnerSeq = 0;

  let notSent = o.notSent ?? 0, storeThrows = o.storeThrows ?? 0;
  let clock = 0;
  let keysFail = o.keysFail?.times ?? 0;
  const keyOrders: Array<Parameters<FulfilmentDeps["orderBurners"]>[0]> = [];
  const sleeps: number[] = [], burnersTried: string[][] = [];
  const mintTry = (burners: string[]) => {
    burnersTried.push(burners);
    if (notSent-- > 0) {
      throw new MintNotSentError(o.capLiftsMs === undefined ? new Error("could not reach the node") : Object.assign(new Error("the hourly cap"), { retryAt: o.capLiftsMs / 1000 }));
    }
  };

  const boom = (step: Step) => {
    calls.push(step);
    if (o.fail === step) throw new Error(`${step} exploded`);
  };

  const deps: FulfilmentDeps = {
    hashEmail: (e) => {
      boom("hashEmail");
      return `h(${e})`;
    },
    resolveSiteEventSigner: async () => {
      boom("resolveSiteEventSigner");
      return null;
    },
    getEvent: async () => {
      boom("getEvent");
      return o.event === undefined ? eventFeed() : o.event;
    },
    eventKeys: async () => {
      boom("eventKeys");
      return o.keys ?? { kind: "record", creator: ORGANISER, feedSigner: FEED_SIGNER, orderKeyRef: ORDER_KEY_REF };
    },
    chainEventEndMs: async (_id, contract) => {
      boom("chainEventEndMs");
      endReadOn.push(contract);
      return o.chainEndMs === undefined ? Date.parse(FUTURE) : o.chainEndMs;
    },
    lookupOnChainEventId: () => {
      boom("lookupOnChainEventId");
      return o.recorded === undefined ? ON_CHAIN_EVENT_ID : o.recorded;
    },
    saleContractFor: () => {
      boom("saleContractFor");
      return o.sale ?? { ok: true, contract: RECORDED_CONTRACT };
    },
    recordHeldPayout: (entry) => {
      boom("recordHeldPayout");
      held.push(entry as unknown as Record<string, unknown>);
    },
    flagPayoutRecheck: (sessionId) => {
      // Attempt recorded BEFORE the throw: the invariant checks that a full
      // refund always REACHES the flag, whether or not the store accepted it.
      rechecked.push(sessionId);
      boom("flagPayoutRecheck");
    },
    getOrganiserByStripeAccount: () => {
      boom("getOrganiserByStripeAccount");
      return ORGANISER;
    },
    takingSales: () => !(o.stopping?.() ?? false),
    saleRefunded: () => o.refunded?.() ?? false,
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
      sleeps.push(ms);
      o.onSleep?.(sleeps.length);
    },
    storeOrderBlob: async (data: string, meta: { emailHash?: string; retainMonths?: number }) => {
      boom("storeOrderBlob");
      if (storeThrows-- > 0) throw new Error("our bee is busy");
      uploaded.push(data);
      buyerHashes.push({ via: "storeOrderBlob", emailHash: meta.emailHash });
      retention.push({ via: "storeOrderBlob", retainMonths: meta.retainMonths });
      return "aa".repeat(32);
    },
    fetchOrderKey: async (ref: string) => {
      boom("fetchOrderKey");
      keyReads.push(ref);
      if (ref !== ORDER_KEY_REF) throw new Error(`unknown order key ref ${ref}`);
      return ORDER_KEY.publicKey;
    },
    orderRefInOtherSale: (ref: string) => (o.takenRefs ?? []).includes(ref),
    claimHeldOrder: (_ref: string, _sessionId: string, emailHash?: string, retainMonths?: number) => {
      boom("claimHeldOrder");
      buyerHashes.push({ via: "claimHeldOrder", emailHash });
      retention.push({ via: "claimHeldOrder", retainMonths });
      return o.held ?? false;
    },
    storeHeldOrder: async (ref: string) => {
      boom("storeHeldOrder");
      return ref;
    },
    releaseHeldOrder: () => {
      boom("releaseHeldOrder");
      return true;
    },
    isOrderStored: () => o.orderStored ?? true,
    orderBurners: (order, mustExist) => {
      boom("orderBurners");
      keyOrders.push(order);
      mustExistAsked.push(mustExist);
      if (o.keysLost) throw Object.assign(new Error("the order's ticket keys are gone"), { again: false, begun: true });
      if (keysFail > 0) {
        keysFail--;
        throw Object.assign(new Error("the order's ticket keys could not be saved"), { again: o.keysFail!.again });
      }
      return Array.from({ length: order.quantity }, (_, i) => ({ address: `0xkept${i}`, signMessage: async () => { if (o.fail === "signMessage" && i === (o.signFailAt ?? 0)) throw new Error("signMessage exploded"); return `kept${i}`; }, signHolding: () => { throw new Error("no receipt here"); } }));
    },
    generateBurner: () => {
      boom("generateBurner");
      const n = burnerSeq++;
      // With receipts on, a real key, so a receipt's signature can be checked against it.
      const wallet = o.holding?.on ? Wallet.createRandom() : null;
      const address = wallet ? wallet.address : `0xburner${n}`;
      burnerAddresses.push(address.toLowerCase());
      return {
        address,
        signMessage: async () => {
          calls.push("signMessage");
          if (o.fail === "signMessage" && n === (o.signFailAt ?? 0)) throw new Error("signMessage exploded");
          return `sig${n}`;
        },
        signHolding: (target, holding) => {
          boom("signHolding");
          if (!wallet) throw new Error("fake burner has no key");
          const signer = o.holding?.wrongKey ? Wallet.createRandom() : wallet;
          return signTicketHolding(target, holding, Buffer.from(signer.privateKey.slice(2), "hex"));
        },
      };
    },
    holdingReceiptsOn: () => o.holding?.on ?? false,
    holdingRequest: () => {
      boom("holdingRequest");
      return o.holding?.request ?? null;
    },
    newHoldingSecret: () => {
      boom("newHoldingSecret");
      const r = new Uint8Array(32).map((_, i) => i + 1 + secrets.length);
      secrets.push(r);
      return r;
    },
    keepHoldingReceipts: async (input) => {
      // Attempt recorded before the throw; the secret copied, since fulfilment zeroes it after the email.
      kept.push({ input, ...(input.guest ? { r: input.guest.r.slice() } : {}) });
      boom("keepHoldingReceipts");
      if (o.holding?.keepReturns !== undefined) return o.holding.keepReturns;
      return { boxRoot: "bb".repeat(32), ...(input.guest ? { keepUrl: `https://app.example/#/keep?k=test&b=${"bb".repeat(32)}` } : {}) };
    },
    recordSaleReceipts: (sessionId, receipts) => {
      saleReceipts.push({ sessionId, receipts });
      boom("recordSaleReceipts");
    },
    noteHoldingMissed: (sessionId, why) => {
      missed.push({ sessionId, why });
      boom("noteHoldingMissed");
    },
    orderTaken: () => {
      boom("orderTaken");
      // As the real record: what was signed in this run counts too.
      return o.taken === "start" || o.before !== undefined || signedFor.length > 0;
    },
    signedBefore: async () => {
      boom("signedBefore");
      if (o.before instanceof Error) throw o.before;
      return o.before ?? null;
    },
    beginPaidOrder: (sessionId, mint, times) => {
      boom("beginPaidOrder");
      if (o.taken === "begin") return "taken";
      if (writesToFail > 0) { writesToFail--; return "not-written"; }
      begun.push({ sessionId, mint, times });
      return "begun";
    },
    mintJournal: (sessionId) => ({
      signed: (tx) => { signedFor.push({ sessionId, hash: tx.hash, minted: minted.length }); return true; },
      dead: () => {},
      landed: () => {},
    }),
    closePaidOrder: (_id, how) => {
      closed.push(how);
      boom("closePaidOrder");
    },
    batchClaimForOnChain: async (ev, burners, _ref, contract, journal) => {
      mintTry(burners);
      journal?.signed({ hash: "0x" + "77".repeat(32), nonce: 3, from: "0x" + "05".repeat(20), fromBlock: 12, raw: "0x" });
      boom("batchClaimForOnChain");
      const idx = chunkIdx++;
      if (o.revertAtChunk === idx) throw new Error("execution reverted: Insufficient supply");
      minted.push(burners);
      mintedAgainst.push(ev);
      mintedOn.push(contract);
      const slots = burners.map(() => nextSlot++);
      return slots;
    },
    onChainBatchMax: o.batchMax ?? 100,
    registrationSeatingFor: () => {
      boom("registrationSeatingFor");
      return o.seated ? { planDigest: o.seated.planDigest ?? SEAT_PLAN } : null;
    },
    claimSeatedHold: () => {
      boom("claimSeatedHold");
      return o.seated?.claim ?? {
        ok: true,
        seats: [10, 11],
        planDigest: SEAT_PLAN,
        seatInfo: [10, 11].map((k) => ({
          band: "b1", bandName: "Stalls", label: `Stalls, Row A, seat ${k}`,
          ticketSeat: { area: "Stalls", row: "A", seat: k, ...(k === 11 ? { wheelchair: true as const } : {}) },
          priceMinor: 2200,
        })),
      };
    },
    batchClaimSeatsOnChain: async (ev, burners, seats, _ref, contract, journal) => {
      mintTry(burners);
      journal?.signed({ hash: "0x" + "77".repeat(32), nonce: 3, from: "0x" + "05".repeat(20), fromBlock: 12, raw: "0x" });
      boom("batchClaimSeatsOnChain");
      if (o.seated?.mintThrows) throw o.seated.mintThrows;
      minted.push(burners);
      mintedAgainst.push(ev);
      mintedOn.push(contract);
      seatMints.push(seats);
      return burners.map((_, i) => ({ slot: nextSlot++, seat: seats[i] }));
    },
    settleSeatedHold: (id, sessionId, outcome) => {
      boom("settleSeatedHold");
      settles.push({ id, sessionId, outcome });
    },
    recordSaleSlots: (sessionId, onChainEventId, contract, slots, orderRef, seats, issuedTo) => {
      // Attempt recorded before the throw: the invariant is that every minted
      // chunk REACHES the record, whether or not the store accepted it.
      saleSlots.push({ sessionId, onChainEventId, contract, slots, orderRef, ...(seats ? { seats } : {}), issuedTo });
      boom("recordSaleSlots");
      return true;
    },
    recordTicketsEmailed: () => {
      calls.push("recordTicketsEmailed");
    },
    recordAutoRefund: (sessionId, amount) => {
      // Attempt recorded before the throw, like flagPayoutRecheck.
      autoRefunds.push({ sessionId, amount });
      boom("recordAutoRefund");
    },
    bindTicket: (b) => {
      boom("bindTicket");
      if (o.bindReturns === false) return false;
      bindings.push(b as unknown as Record<string, unknown>);
      return true;
    },
    cancellationGate: () => {
      boom("cancellationGate");
      return o.cancellation ?? "open";
    },
    enqueueCancellationRefund: (input) => {
      boom("enqueueCancellationRefund");
      cancellationQueue.push(input);
    },
    consumeReservation: (id, by) => {
      boom("consumeReservation");
      consumed.push(id);
      consumedBy.push(by);
      return { quantity: 2 };
    },
    createRefund: async (params, account, key) => {
      boom("createRefund");
      refunds.push({ params: params as unknown as Record<string, unknown>, account, key });
      return { id: `re_${refunds.length}` };
    },
    recordPendingRefund: (input) => {
      boom("recordPendingRefund");
      pendingRefunds.push(input);
    },
    captureCheckoutConsent: (input) => {
      boom("captureCheckoutConsent");
      consents.push(input as unknown as Record<string, unknown>);
    },
    recordAttendeeEmail: (eventId, emailHash, at) => {
      boom("recordAttendeeEmail");
      attendees.push({ eventId, emailHash, at });
    },
    getSiteTheme: async (siteId, eventId) => {
      boom("getSiteTheme");
      themeAsked.push([siteId, eventId]);
      return {
        palette: { bg: "#000", text: "#fff", muted: "#888", accent: "#c7f23a", accentHover: "#b2d92f", border: "#333", cardBg: "#111" },
        contactEmail: "org@example.com",
      };
    },
    sendTicketEmail: async (opts) => {
      calls.push("sendTicketEmail");
      if (o.fail === "sendTicketEmail") throw new Error("renderTicketCardPng exploded");
      if (o.fail === "sendTicketEmailLedgered") {
        // What sendEmail does: write the row, then throw a marked error.
        mailerLedger.push(opts.to);
        const err = new Error("SES MessageRejected") as Error & { ledgered: boolean };
        err.ledgered = true;
        throw err;
      }
      emails.push(opts);
    },
    holdTicketCopy: async (input) => {
      // Attempt recorded before the throw: a hold failure must change nothing else.
      holds.push(input);
      boom("holdTicketCopy");
      return true;
    },
    sealDoorEntries: async (eventId, tickets, who) => {
      // Attempt recorded before the throw: a door list failure must change nothing else.
      doorEntries.push({ eventId, tickets, who });
      boom("sealDoorEntries");
      return tickets.length;
    },
    recordUndeliveredTicket: (input) => {
      boom("recordUndeliveredTicket");
      ledgerRows.push(input);
    },
  };

  return { deps, calls, sleeps, burnersTried, keyOrders, mustExistAsked, uploaded, keyReads, buyerHashes, retention, refunds, pendingRefunds, emails, ledgerRows, mailerLedger, held, rechecked, bindings, consents, attendees, consumed, consumedBy, minted, mintedAgainst, mintedOn, endReadOn, saleSlots, begun, signedFor, closed, autoRefunds, cancellationQueue, doorEntries, holds, themeAsked, seatMints, settles, kept, saleReceipts, missed, secrets, burnerAddresses };
}

/** Units the refund covers: `full` = everything; a partial is pro-rata per unit. */
function refundedUnits(outcome: FulfilmentOutcome, s: FulfilmentSession): number {
  if (outcome.refund.kind !== "created") return 0;
  if (outcome.refund.amount === "full") return outcome.quantity;
  const perUnit = (s.amount_total ?? 0) / outcome.quantity;
  return Math.round(outcome.refund.amount / perUnit);
}

/**
 * The property. Asserted after EVERY run in this suite, including the ones
 * that check something more specific.
 */
function assertInvariant(
  outcome: FulfilmentOutcome,
  s: FulfilmentSession,
  f: ReturnType<typeof fakeDeps>,
): void {
  if (outcome.kind === "skipped") {
    // Not ours to act on: nothing minted, nothing refunded, nothing emailed.
    assert.equal(f.minted.length, 0, "skipped session must not mint");
    assert.equal(f.refunds.length, 0, "skipped session must not refund");
    assert.equal(f.emails.length, 0, "skipped session must not email");
    return;
  }
  // 1. Every paid ticket is issued or refunded (or the refund call itself
  //    failed — #367 — which the outcome names rather than hides).
  const unfilled = outcome.quantity - outcome.issued;
  if (unfilled > 0) {
    assert.ok(outcome.stoppedReason, "unfilled tickets need a stop reason");
    if (outcome.refund.kind === "created") {
      assert.equal(refundedUnits(outcome, s), unfilled, "refund covers exactly the unfilled units");
    } else if (outcome.refund.kind === "queued-cancellation") {
      // #644: the cancellation's own job refunds it — exactly one hand-over, and
      // no second refund created here under a different fee policy.
      assert.equal(f.cancellationQueue.length, 1, "handed to the cancellation exactly once");
      assert.equal(f.refunds.length, 0, "no auto-refund beside the cancellation's");
    } else if (outcome.refund.kind === "left-open") {
      assert.equal(f.refunds.length + f.pendingRefunds.length, 0, "left as it was found");
    } else if (outcome.refund.kind === "refunded-elsewhere") {
      assert.equal(f.refunds.length, 0, "no refund beside somebody else's");
    } else if (outcome.refund.kind === "failed") {
      // #367: a refund that could not be created is RECORDED for retry (the
      // attempt is made even if the store itself then throws).
      assert.ok(f.calls.includes("recordPendingRefund"), "failed refund must reach recordPendingRefund");
    } else {
      assert.equal(outcome.refund.kind, "no-payment-intent", `unfilled=${unfilled} but refund=${JSON.stringify(outcome.refund)}`);
    }
  } else {
    assert.equal(outcome.refund.kind, "not-needed");
  }
  // 2. Every issued ticket is delivered or recorded as undelivered.
  const hasEmail = !!s.metadata?.claimerEmail;
  if (outcome.issued > 0 && hasEmail) {
    const sent = f.emails.length === 1 && f.emails[0].tickets.length === outcome.issued;
    const ledgered = f.ledgerRows.length + f.mailerLedger.length === 1;
    assert.ok(sent !== ledgered, `issued=${outcome.issued}: exactly one of sent (${sent}) / ledgered (${ledgered})`);
    assert.equal(outcome.email, sent ? "sent" : "failed");
  } else if (outcome.issued > 0) {
    assert.equal(outcome.email, "no-address");
  } else {
    assert.equal(outcome.email, "nothing-issued");
    assert.equal(f.emails.length, 0);
  }
  // 3. Every refund we attempt is recorded as OURS first, at the amount we
  //    asked for, so its refund event is never read as the organiser's (#645).
  if (outcome.refund.kind === "created" || outcome.refund.kind === "failed") {
    assert.equal(f.autoRefunds.length, 1, "one auto-refund record per refund attempt");
    assert.equal(f.autoRefunds[0].sessionId, s.id);
    const asked = f.refunds[0]?.params.amount ?? f.pendingRefunds[0]?.amount ?? (s.amount_total ?? 0);
    assert.equal(f.autoRefunds[0].amount, asked, "recorded amount = the amount refunded");
    inOrder(f.calls, "recordAutoRefund", "createRefund", "recorded BEFORE the refund call");
  } else {
    assert.equal(f.autoRefunds.length, 0, "no refund, no auto-refund record");
  }
  // 4. Every minted chunk reaches the sale record, under this session, keyed
  //    to the event and contract it was minted against (#645: voids key on the
  //    slot, so a slot that never reached the record can never be voided).
  if (!f.minted.length && f.saleSlots.length) return assert.equal(f.saleSlots.length, 1, "an earlier run's mint, written once");
  assert.equal(f.saleSlots.length, f.minted.length, "one sale-record write per minted chunk");
  f.saleSlots.forEach((r, i) => {
    assert.equal(r.sessionId, s.id);
    assert.equal(r.slots.length, f.minted[i].length);
    assert.equal(r.onChainEventId, f.mintedAgainst[i]);
    const c = f.mintedOn[i] as { chainId: number; address: string };
    assert.equal(r.contract, `${c.chainId}:${c.address.toLowerCase()}`);
  });
  // 5. A full refund flags the payout entry for a recheck (#781); a partial leaves it alone; a
  //    refund that did not land leaves it alone too (the money is still there).
  if (outcome.refund.kind === "created" && outcome.issued === 0) {
    assert.deepEqual(f.rechecked, [s.id], "a full refund flags the payout entry for a recheck (#781: netted, not voided)");
  } else {
    assert.equal(f.rechecked.length, 0, "only a landed full refund flags the payout entry");
  }
}

async function run(sessionOpts: SessionOpts = {}, fakeOpts: FakeOpts = {}) {
  const s = session(sessionOpts);
  const f = fakeDeps(fakeOpts);
  const outcome = await fulfilPaidSession(s, PAID_AT, f.deps);
  assertInvariant(outcome, s, f);
  return { s, f, outcome };
}

// ---------------------------------------------------------------------------
// Happy path + ordering
// ---------------------------------------------------------------------------

describe("happy path", () => {
  test("#12: the fee the provenance check proved the sale by is stored on its ledger entry", async () => {
    const s = session({ wallet: BUYER_WALLET });
    const f = fakeDeps();
    const outcome = await fulfilPaidSession(s, PAID_AT, f.deps, "fee_proved");
    assertInvariant(outcome, s, f);
    assert.equal(f.held.length, 1);
    assert.equal(f.held[0].applicationFeeId, "fee_proved");
  });

  test("two tickets: held → minted → bound → hold released → emailed, no refund", async () => {
    const { f, outcome } = await run({ wallet: BUYER_WALLET });
    assert.equal(outcome.kind, "processed");
    assert.equal(outcome.issued, 2);
    assert.equal(outcome.stoppedReason, null);
    assert.deepEqual(outcome.refund, { kind: "not-needed" });
    assert.equal(outcome.email, "sent");

    assert.equal(f.held.length, 1);
    assert.equal(f.held[0].sessionId, "cs_test_1");
    assert.equal(f.held[0].stripeAccountId, ACCT);
    assert.equal(f.held[0].grossAmount, 4400);
    assert.equal(f.held[0].paymentIntentId, "pi_1");
    assert.equal(f.held[0].recordedAt, new Date(PAID_AT * 1000).toISOString());
    assert.equal("applicationFeeId" in f.held[0], false, "no fee id given, none written");

    assert.deepEqual(f.minted, [["0xburner0", "0xburner1"]]);
    // First edition bound to the signed-in buyer; the rest stay bearer.
    assert.equal(f.bindings.length, 1);
    assert.equal(f.bindings[0].edition, 1);
    assert.equal(f.bindings[0].parentAddress, BUYER_WALLET);
    assert.deepEqual(f.consumed, ["res-1"]);
    assert.deepEqual(f.consumedBy, ["cs_test_1"], "by the page that was paid, no other");
    // The server-vouched parent is the ONLY identity on the binding (#518): the
    // self-declared ed25519 key that used to ride alongside it is gone.
    assert.deepEqual(
      Object.keys(f.bindings[0]).sort(),
      ["edition", "eventId", "owner", "paid", "parentAddress", "route", "seriesId"],
    );
    assert.equal(f.bindings[0].owner?.toLowerCase(), f.burnerAddresses[0], "the first ticket's own key");

    const mail = f.emails[0];
    assert.equal(mail.to, "buyer@example.com");
    assert.equal(mail.eventTitle, "Test Night");
    assert.equal(mail.buyerName, "Ada Lovelace");
    assert.deepEqual(
      mail.tickets.map((t) => t.edition),
      [1, 2],
    );
    assert.match(mail.tickets[0].qrContent, new RegExp(`^woco://t/${EVENT_ID}/${SERIES_ID}/1/sig0$`));
    assert.equal(mail.replyTo, "org@example.com");
    assert.equal(mail.imageHash, "00".repeat(32), "the event image reference travels to the ticket link builder");
    assert.equal(mail.profileCta, true, "multi-ticket order keeps per-ticket links");
    assert.deepEqual(mail.failureContext, { stripeSessionId: "cs_test_1", eventId: EVENT_ID, siteId: "site-1" });
    // The ticket email's calendar entry and times need the event's id and end.
    assert.equal(mail.eventId, EVENT_ID);
    assert.equal(mail.eventEndDate, FUTURE);

    // Consent: opt-in recorded against the organiser, keyed on the email hash.
    assert.equal(f.consents.length, 1);
    assert.deepEqual(f.consents[0].choice, { mode: "consent", ticked: true, version: 1, surface: "order-form" });
    assert.equal(f.consents[0].emailHash, "h(buyer@example.com)");
    assert.equal(f.consents[0].organiserAddress, ORGANISER);

    // Attendee index (#387): the only server-visible proof that this person
    // holds a ticket, and therefore the only thing that lets the organiser be
    // told they may mail them about it.
    assert.deepEqual(f.attendees, [
      { eventId: EVENT_ID, emailHash: "h(buyer@example.com)", at: new Date(PAID_AT * 1000).toISOString() },
    ]);
  });

  test("ordering: ledger before mint, hold release before refund decision, refund before email", async () => {
    const { f } = await run({}, { revertAtChunk: 0 });
    const idx = (s: string) => f.calls.indexOf(s);
    assert.ok(idx("recordHeldPayout") < idx("batchClaimForOnChain"), "held BEFORE mint");
    assert.ok(idx("consumeReservation") < idx("createRefund"), "hold released BEFORE refund");
    // And on the happy path, the refund step is skipped and email comes after the mint.
    const { f: g } = await run();
    inOrder(g.calls, "batchClaimForOnChain", "sendTicketEmail");
    inOrder(g.calls, "consumeReservation", "sendTicketEmail");
    assert.equal(g.calls.includes("createRefund"), false);
  });

  test("single ticket for a signed-in buyer: bound, and the email skips the profile CTA", async () => {
    const { f } = await run({ quantity: 1, wallet: BUYER_WALLET });
    assert.equal(f.bindings.length, 1);
    assert.equal(f.emails[0].profileCta, false);
  });

  // #582: the automatic add is an accessory that may fail; the email button is
  // its only fallback, and for this order shape it used to be left out.
  test("single ticket for a signed-in buyer whose automatic add throws: the email offers Add to WoCo", async () => {
    const { f, outcome } = await run({ quantity: 1, wallet: BUYER_WALLET }, { fail: "bindTicket" });
    assert.equal(outcome.issued, 1);
    assert.equal(outcome.refund.kind, "not-needed");
    assert.equal(outcome.email, "sent");
    assert.equal(f.bindings.length, 0);
    assert.equal(f.emails[0].profileCta, true, "nothing was added, so the email must offer to");
  });

  test("single ticket for a signed-in buyer whose automatic add is refused: the email offers Add to WoCo", async () => {
    const { f } = await run({ quantity: 1, wallet: BUYER_WALLET }, { bindReturns: false });
    assert.equal(f.bindings.length, 0);
    assert.equal(f.emails[0].profileCta, true);
  });

  test("a group order for a signed-in buyer keeps the per-ticket links whether or not the first was added", async () => {
    const { f: added } = await run({ quantity: 2, wallet: BUYER_WALLET });
    assert.equal(added.emails[0].profileCta, true);
    const { f: notAdded } = await run({ quantity: 2, wallet: BUYER_WALLET }, { fail: "bindTicket" });
    assert.equal(notAdded.emails[0].profileCta, true);
  });

  test("an in-flight session carrying a legacy holderPubKey binds WITHOUT one", async () => {
    // Stripe replays sessions created before the field was dropped. Reading it
    // back would put an unverified, client-declared key on a fresh binding —
    // #345 all over again, and this time with nothing left that wants it.
    const { f } = await run({ quantity: 1, wallet: BUYER_WALLET, legacyHolderPubKey: "a".repeat(64) });
    assert.equal(f.bindings.length, 1);
    assert.equal(
      Object.prototype.hasOwnProperty.call(f.bindings[0], "holderPubKey"),
      false,
      "metadata from an old checkout must not reach the binding",
    );
    assert.equal(f.bindings[0].parentAddress, BUYER_WALLET);
  });

  test("anonymous email buyer: no binding, profile CTA on", async () => {
    const { f } = await run({ quantity: 1 });
    assert.equal(f.bindings.length, 0);
    assert.equal(f.emails[0].profileCta, true);
  });

  test("wallet-only buyer (no email): first edition bound, nothing to email, nothing ledgered, said as an error", async (t) => {
    // Checkout refuses an order with no email, so no card sale should reach this. If one
    // does, the buyer holds nothing that scans: the outcome says so rather than pretending
    // to deliver, and the log names the sale as an error.
    const logged = t.mock.method(console, "error", () => {});
    const { s, f, outcome } = await run({ email: null, wallet: BUYER_WALLET });
    const lines = logged.mock.calls.map((c) => String(c.arguments[0])).filter((l) => l.includes("no email to send them to"));
    assert.equal(lines.length, 1);
    assert.match(lines[0]!, /^\[fulfilment\] cs_test_1: 2 ticket\(s\) /);
    assert.ok(lines[0]!.includes(s.metadata!.eventId!), "names the event");
    assert.ok(!lines[0]!.toLowerCase().includes(BUYER_WALLET.toLowerCase()), "and never the buyer");
    assert.equal(outcome.issued, 2);
    assert.equal(outcome.email, "no-address");
    assert.equal(f.bindings.length, 1);
    assert.equal(f.ledgerRows.length, 0);
    // And no consent capture without an email hash.
    assert.equal(f.consents.length, 0);
  });

  test("consent: '0' suppresses, absent records nothing", async () => {
    const { f: a } = await run({ consent: "0" });
    assert.equal(a.consents.length, 1);
    assert.deepEqual(a.consents[0].choice, { mode: "consent", ticked: false, version: 1, surface: "order-form" });
    const { f: b } = await run({ consent: null });
    assert.equal(b.consents.length, 0);
  });

  test("own-events: the mode, box, version, surface and organiser travel to capture as stamped", async () => {
    const { f } = await run({
      marketing: { marketingMode: "own-events", marketingTicked: "0", marketingVersion: "1", marketingSurface: "embed", marketingOrganiser: "Punk Pub Ltd" },
    });
    assert.equal(f.consents.length, 1);
    assert.deepEqual(f.consents[0].choice, { mode: "own-events", ticked: false, version: 1, surface: "embed" });
    assert.equal(f.consents[0].organiserName, "Punk Pub Ltd");
    assert.equal(f.consents[0].organiserAddress, ORGANISER);
  });

  test("the wording hash and the event's questions travel to capture, which rebuilds and checks the words", async () => {
    const orderFields = [{ id: "t", type: "text" as const, label: "Town", required: false }];
    const { f } = await run(
      { marketing: { marketingMode: "consent", marketingTicked: "1", marketingVersion: "2", marketingSurface: "order-form", marketingWordingHash: "ab".repeat(32) } },
      { event: eventFeed({ orderFields }) },
    );
    assert.equal(f.consents.length, 1);
    assert.equal(f.consents[0].wordingHash, "ab".repeat(32));
    assert.deepEqual(f.consents[0].orderFields, orderFields);
    // No hash stamped: capture gets none, and records nothing for a yes.
    const { f: g } = await run({ consent: "1" });
    assert.equal(g.consents[0].wordingHash, undefined);
    // A session stamped with the retired tailoring key: capture rebuilds the words without it.
    const { f: t } = await run(
      { marketing: { marketingMode: "own-events", marketingTicked: "0", marketingVersion: "2", marketingSurface: "embed", marketingOrganiser: "P", marketingTailored: "1", marketingWordingHash: "ab".repeat(32) } },
      { event: eventFeed({ orderFields }) },
    );
    assert.equal(t.consents.length, 1);
    assert.equal("tailored" in t.consents[0], false);
  });

  test("marketing keys that do not parse record nothing, in either mode - never a guess", async () => {
    for (const marketing of [
      { marketingMode: "own-events", marketingVersion: "1", marketingSurface: "embed" }, // no box state
      { marketingMode: "own-events", marketingTicked: "0", marketingVersion: "7", marketingSurface: "embed" },
      { marketingMode: "consent", marketingTicked: "yes", marketingVersion: "1", marketingSurface: "order-form" },
      { marketingMode: "soft", marketingTicked: "0", marketingVersion: "1", marketingSurface: "order-form" },
      { marketingConsent: "1" }, // the pre-2026-10-14 key alone
    ]) {
      const { f } = await run({ marketing });
      assert.equal(f.consents.length, 0, JSON.stringify(marketing));
    }
  });

  test("no prefetched orderRef: the fallback seal is uploaded and used", async () => {
    const { f } = await run({ orderRef: null }, { event: eventFeed({ encryptionKeyRef: ORDER_KEY_REF }) });
    assert.ok(f.calls.includes("fetchOrderKey"));
    assert.ok(f.calls.includes("storeOrderBlob"));
    assert.equal(f.minted.length, 1);
    // The fallback is a real v2 box, bound to this event and series, that the
    // organiser's key opens (#642).
    const box = JSON.parse(f.uploaded[0]);
    const order = await openBoxJson<{ seriesId: string }>(ORDER_KEY.secretKey, box, orderSealContext(EVENT_ID, SERIES_ID));
    assert.equal(order.seriesId, SERIES_ID);
  });

  test("#661: a prefetched ref ANOTHER sale carries is dropped — this buyer's own seal is minted instead", async () => {
    const { f, outcome } = await run(
      {},
      { event: eventFeed({ encryptionKeyRef: ORDER_KEY_REF }), takenRefs: [ORDER_REF] },
    );
    assert.equal(outcome.issued, 2, "the sale still completes");
    assert.ok(f.calls.includes("storeOrderBlob"), "a fresh seal was made");
    // The mint carries the fresh seal's ref, never the copied one.
    assert.ok(f.saleSlots.length > 0);
    assert.ok(f.saleSlots.every((r: { orderRef?: string }) => r.orderRef !== ORDER_REF));
    const box = JSON.parse(f.uploaded[0]);
    const order = await openBoxJson<{ seriesId: string }>(ORDER_KEY.secretKey, box, orderSealContext(EVENT_ID, SERIES_ID));
    assert.equal(order.seriesId, SERIES_ID);
  });

  test("#546: a held order is claimed before the mint and stored only AFTER tickets exist, under its own ref", async () => {
    const { f, outcome } = await run({}, { held: true });
    assert.equal(outcome.issued, 2);
    const claim = f.calls.indexOf("claimHeldOrder");
    const mint = f.calls.indexOf("batchClaimForOnChain");
    const store = f.calls.indexOf("storeHeldOrder");
    assert.ok(claim >= 0 && mint > claim && store > mint, `claim -> mint -> store, got ${f.calls.join(",")}`);
    assert.equal(f.calls.includes("releaseHeldOrder"), false);
    assert.ok(f.saleSlots.every((r: { orderRef?: string }) => r.orderRef === ORDER_REF));
    assert.equal(f.calls.includes("storeOrderBlob"), false, "no fallback seal");
  });

  test("#546: the buyer's email hash reaches the held-order claim and the fallback store, so a request can find the order", async () => {
    const heldRun = await run({}, { held: true });
    assert.deepEqual(heldRun.f.buyerHashes, [{ via: "claimHeldOrder", emailHash: "h(buyer@example.com)" }]);
    const fallbackRun = await run({ orderRef: null }, { event: eventFeed({ encryptionKeyRef: ORDER_KEY_REF }) });
    assert.deepEqual(fallbackRun.f.buyerHashes, [{ via: "storeOrderBlob", emailHash: "h(buyer@example.com)" }]);
  });

  test("#547: checkout's retention snapshot reaches the held-order claim and the fallback store; anything else carries none", async () => {
    const held = await run({ retainMonths: "6" }, { held: true });
    assert.deepEqual(held.f.retention, [{ via: "claimHeldOrder", retainMonths: 6 }]);
    const fallback = await run({ orderRef: null, retainMonths: "6" }, { event: eventFeed({ encryptionKeyRef: ORDER_KEY_REF }) });
    assert.deepEqual(fallback.f.retention, [{ via: "storeOrderBlob", retainMonths: 6 }]);
    for (const bad of ["3", "0", "6x", "", "12"]) {
      const r = await run({ retainMonths: bad }, { held: true });
      assert.deepEqual(r.f.retention, [{ via: "claimHeldOrder", retainMonths: undefined }], `"${bad}" is no instruction`);
    }
    const none = await run({}, { held: true });
    assert.deepEqual(none.f.retention, [{ via: "claimHeldOrder", retainMonths: undefined }], "a session from before #547");
  });

  test("#546: a held order whose store fails still mints under its ref - never a refund over it", async () => {
    const { f, outcome } = await run({}, { held: true, fail: "storeHeldOrder" });
    assert.equal(outcome.issued, 2);
    assert.deepEqual(outcome.refund, { kind: "not-needed" });
    assert.ok(f.saleSlots.every((r: { orderRef?: string }) => r.orderRef === ORDER_REF));
  });

  test("#546: a sale that issues NO ticket drops its held order - a refunded buyer's box is never stored", async () => {
    const { f, outcome } = await run({}, { held: true, revertAtChunk: 0 });
    assert.equal(outcome.issued, 0);
    assert.equal(f.calls.includes("storeHeldOrder"), false);
    assert.ok(f.calls.includes("releaseHeldOrder"));
  });

  test("#546: a ref with nothing held and nothing stored points at no data - the minimal order is sealed", async () => {
    const { f, outcome } = await run({}, { event: eventFeed({ encryptionKeyRef: ORDER_KEY_REF }), orderStored: false });
    assert.equal(outcome.issued, 2);
    assert.ok(f.calls.includes("storeOrderBlob"), "a fresh seal was made");
    assert.ok(f.saleSlots.every((r: { orderRef?: string }) => r.orderRef !== ORDER_REF));
  });

  test("the order key cannot be read: no fallback seal, so the sale stops and refunds", async () => {
    const { outcome, f } = await run(
      { orderRef: null },
      { event: eventFeed({ encryptionKeyRef: ORDER_KEY_REF }), fail: "fetchOrderKey" },
    );
    assert.equal(outcome.issued, 0);
    assert.equal(outcome.stoppedReason, "No orderRef available for on-chain claim");
    assert.equal(f.calls.includes("storeOrderBlob"), false);
  });

  test("the mint path makes NO Swarm read (#368): a prefetched orderRef means no bytes call at all", async () => {
    const { f, outcome } = await run();
    assert.equal(outcome.issued, 2);
    assert.equal(f.calls.includes("storeOrderBlob"), false);
    assert.equal(f.calls.some((c) => /download/i.test(c)), false);
  });

  test("no orderRef at all (no order key on record to seal with): stops, refunds in full", async () => {
    const { f, outcome } = await run({ orderRef: null }, { keys: { kind: "legacy" } });
    assert.equal(outcome.issued, 0);
    assert.equal(outcome.stoppedReason, "No orderRef available for on-chain claim");
    assert.equal(f.minted.length, 0);
    assert.equal(outcome.refund.kind, "created");
  });

  // Issue 896: the order key a sale seals to comes from the organiser's keys, never
  // the event feed, which is client-signed and can be re-signed to name any key.
  const FEED_NAMED_KEY = "fe".repeat(32);

  test("issue 896: the fallback seal goes to the order key on record, never the one the feed names", async () => {
    const { f, outcome } = await run({ orderRef: null }, { event: eventFeed({ encryptionKeyRef: FEED_NAMED_KEY }) });
    assert.equal(outcome.issued, 2);
    assert.deepEqual(f.keyReads, [ORDER_KEY_REF]);
    const box = JSON.parse(f.uploaded[0]);
    const order = await openBoxJson<{ seriesId: string }>(ORDER_KEY.secretKey, box, orderSealContext(EVENT_ID, SERIES_ID));
    assert.equal(order.seriesId, SERIES_ID);
  });

  test("issue 896: no authoritative key (legacy, or unreadable keys) - no seal to the feed's key; the sale refunds", async () => {
    for (const fake of [{ keys: { kind: "legacy" } as const }, { fail: "eventKeys" as const }]) {
      const { f, outcome } = await run({ orderRef: null }, { event: eventFeed({ encryptionKeyRef: ORDER_KEY_REF }), ...fake });
      assert.deepEqual(f.keyReads, [], JSON.stringify(fake));
      assert.equal(outcome.stoppedReason, "No orderRef available for on-chain claim");
      assert.equal(outcome.refund.kind, "created");
    }
  });

  test("issue 896: a record with no order key is not minted - refunded, and its held box dropped unstored", async () => {
    const keys = { kind: "record", creator: ORGANISER, feedSigner: FEED_SIGNER, orderKeyRef: null } as const;
    const { f, outcome } = await run({}, { held: true, keys, event: eventFeed({ encryptionKeyRef: FEED_NAMED_KEY }) });
    assert.equal(outcome.issued, 0);
    assert.equal(outcome.stoppedReason, "Event has no order key on record — not sold");
    assert.equal(f.calls.includes("batchClaimForOnChain"), false);
    assert.equal(f.calls.includes("storeHeldOrder"), false);
    assert.ok(f.calls.includes("releaseHeldOrder"));
    assert.equal(outcome.refund.kind, "created");
    assert.deepEqual(f.keyReads, []);
  });

  test("issue 896: neither legacy nor unreadable keys refund a sale whose order box was held at checkout", async () => {
    for (const fake of [{ keys: { kind: "legacy" } as const }, { fail: "eventKeys" as const }]) {
      const { outcome } = await run({}, { held: true, ...fake });
      assert.equal(outcome.issued, 2, JSON.stringify(fake));
      assert.deepEqual(outcome.refund, { kind: "not-needed" });
    }
  });

  test("issue 896: a cancelled event with no order key goes to the cancellation's refund, not a second one", async () => {
    const keys = { kind: "record", creator: ORGANISER, feedSigner: FEED_SIGNER, orderKeyRef: null } as const;
    const { outcome, f } = await run({}, { keys, cancellation: "cancelled" });
    assert.equal(outcome.stoppedReason, "Event cancelled — refunded with every other sale");
    assert.equal(f.cancellationQueue.length, 1);
  });
});

// ---------------------------------------------------------------------------
// Not ours / cannot act
// ---------------------------------------------------------------------------

describe("skips", () => {
  test("a paid session without eventId/seriesId is not a WoCo sale — nothing happens, including no refund", async () => {
    const { outcome, f } = await run({ noEventKeys: true });
    assert.equal(outcome.kind, "skipped");
    assert.equal(outcome.skipReason, "missing eventId/seriesId");
    assert.equal(f.calls.length, 0, "no collaborator is touched");
  });

  test("no claimer identifier: skipped before any side effect", async () => {
    const { outcome, f } = await run({ email: null, wallet: null });
    assert.equal(outcome.kind, "skipped");
    assert.equal(outcome.skipReason, "no claimer identifier");
    assert.equal(f.calls.length, 0);
  });
});

// ---------------------------------------------------------------------------
// Stop reasons → refund
// ---------------------------------------------------------------------------

describe("stop reasons", () => {
  test("mint reverts: zero issued, FULL refund through the connected account, payout flagged for a recheck, no email", async () => {
    const { f, outcome } = await run({}, { revertAtChunk: 0 });
    assert.equal(outcome.issued, 0);
    assert.match(outcome.stoppedReason!, /Insufficient supply/);
    assert.equal(outcome.refund.kind, "created");
    assert.equal(f.refunds.length, 1);
    assert.equal(f.refunds[0].account, ACCT);
    assert.equal(f.refunds[0].params.amount, undefined, "full refund omits amount");
    assert.equal(f.refunds[0].params.payment_intent, "pi_1");
    // #121: an infrastructure-caused refund returns our fee to the organiser.
    assert.equal(f.refunds[0].params.refund_application_fee, true);
    const md = f.refunds[0].params.metadata as Record<string, string>;
    assert.equal(md.reason, "ticket-claim-failed");
    assert.equal(md.quantityUnfilled, "2");
    assert.equal(md.sessionId, "cs_test_1", "the retry job recognises a landed refund by this (#367)");
    assert.equal(f.refunds[0].key, "woco-autorefund-cs_test_1", "idempotent at Stripe (#367)");
    assert.equal(f.pendingRefunds.length, 0);
    assert.deepEqual(f.rechecked, ["cs_test_1"]);
    assert.equal(f.emails.length, 0);
    assert.equal(outcome.email, "nothing-issued");
    // No ticket landed → no marketing permission left behind.
    assert.equal(f.consents.length, 0);
  });

  test("series not registered on chain: refunded in full without touching the chain", async () => {
    // Since #426 this is a property of SERVER state, not of the feed. Genuinely
    // unregistered means BOTH are absent: no id carried on the session and no
    // registration record. (A session that carries a validated id survives the
    // loss of the record — see the test below; that is deliberate.)
    const { f, outcome } = await run(
      { onChainEventId: null },
      { event: eventFeed({}, { onChainEventId: undefined, swarmManifestRef: undefined }), recorded: null },
    );
    assert.equal(outcome.stoppedReason, "Series is not registered on chain — no mint path");
    assert.equal(f.calls.includes("batchClaimForOnChain"), false);
    assert.equal(outcome.refund.kind, "created");
    assert.deepEqual(f.rechecked, ["cs_test_1"]);
  });

  // ── #426: the mint binds to the id validated at CHARGE time ──────────────
  //
  // For a Phase B event the feed is the CREATOR's client-signed SOC. Fulfilment
  // used to re-read `onChainEventId` from it at mint time, so every check
  // create-checkout performs held at charge time and not at mint: re-signing the
  // SOC in between re-pointed the mint, with the money already taken. The mint
  // target is now server state only.

  test("ANCHOR: a feed re-signed to another event after checkout does NOT move the mint", async () => {
    // The attack, exactly: the sale was validated against ON_CHAIN_EVENT_ID, and
    // by the time the webhook runs the creator's SOC names someone else's event.
    const VICTIM = `0x${"ee".repeat(32)}`;
    const { f, outcome } = await run(
      {},
      { event: eventFeed({}, { onChainEventId: VICTIM }) },
    );
    assert.equal(outcome.issued, 2);
    assert.deepEqual(
      f.minted[0].length, 2,
      "minted the validated event, not the feed's",
    );
    assert.equal(
      f.mintedAgainst[0], ON_CHAIN_EVENT_ID,
      "the re-signed feed moved the mint — this is #426",
    );
  });

  test("validated id and the server's record disagree: refund, mint nothing", async () => {
    // Should be unreachable once #433's rebind refusal is in place; kept as the
    // tripwire for when it is not. Minting against EITHER value would be wrong.
    const OTHER = `0x${"dd".repeat(32)}`;
    const { f, outcome } = await run({}, { recorded: OTHER });
    assert.equal(outcome.issued, 0);
    assert.equal(outcome.stoppedReason, "Ticket registration changed after payment — refunding");
    assert.equal(f.calls.includes("batchClaimForOnChain"), false, "nothing was minted");
    assert.equal(outcome.refund.kind, "created");
    assert.deepEqual(f.rechecked, ["cs_test_1"]);
  });

  test("a session created before #426 shipped falls back to the server's record", async () => {
    const { f, outcome } = await run({ onChainEventId: null }, {});
    assert.equal(outcome.issued, 2);
    assert.equal(f.mintedAgainst[0], ON_CHAIN_EVENT_ID);
  });

  test("the registration record is lost, but an in-flight session carries its validated id", async () => {
    // `onchain-events.json` is no longer a pure cache and losing it stops new
    // sales. Sessions already validated should still fulfil rather than refund.
    const { f, outcome } = await run({}, { recorded: null });
    assert.equal(outcome.issued, 2);
    assert.equal(f.mintedAgainst[0], ON_CHAIN_EVENT_ID);
  });

  test("the record lookup throwing degrades to the validated id, and never rejects", async () => {
    const { f, outcome } = await run({}, { fail: "lookupOnChainEventId" });
    assert.equal(outcome.issued, 2);
    assert.equal(f.mintedAgainst[0], ON_CHAIN_EVENT_ID);
  });

  // ── #563: the mint goes to the contract the registration LIVES on ────────

  test("mints on the contract the registration record names, and reads its end there", async () => {
    const { f, outcome } = await run({}, {});
    assert.equal(outcome.issued, 2);
    assert.deepEqual(f.mintedOn, [RECORDED_CONTRACT]);
    assert.deepEqual(f.endReadOn, [RECORDED_CONTRACT]);
  });

  test("a session validated against the recorded contract mints", async () => {
    const { f, outcome } = await run({ onChainContract: RECORDED_CONTRACT_KEY }, {});
    assert.equal(outcome.issued, 2);
    assert.deepEqual(f.mintedOn, [RECORDED_CONTRACT]);
  });

  test("the record names a DIFFERENT contract than checkout validated: refund, mint nothing", async () => {
    const { f, outcome } = await run({ onChainContract: `421614:0x${"99".repeat(20)}` }, {});
    assert.equal(outcome.issued, 0);
    assert.equal(outcome.stoppedReason, "Ticket contract changed after payment — refunding");
    assert.equal(f.calls.includes("batchClaimForOnChain"), false);
    assert.equal(outcome.refund.kind, "created");
  });

  test("no contract can be named: refund, never a guessed mint", async () => {
    const { f, outcome } = await run({}, { sale: { ok: false, reason: "no-contract" } });
    assert.equal(outcome.stoppedReason, "No events contract to mint on — refunding");
    assert.equal(f.calls.includes("batchClaimForOnChain"), false);
    assert.equal(outcome.refund.kind, "created");
  });

  test("a registration on another chain than the active one refunds — a live charge never mints there", async () => {
    // A session created before a chain flip and paid after it.
    const { f, outcome } = await run(
      { onChainContract: RECORDED_CONTRACT_KEY },
      { sale: { ok: false, reason: "other-chain", contract: RECORDED_CONTRACT, activeChainId: 42161 } },
    );
    assert.equal(outcome.issued, 0);
    assert.equal(outcome.stoppedReason, "Ticket registration is on another chain — refunding");
    assert.equal(f.calls.includes("batchClaimForOnChain"), false);
    assert.equal(f.calls.includes("chainEventEndMs"), false, "the other chain is not even read");
    assert.equal(outcome.refund.kind, "created");
  });

  test("the contract lookup throwing refunds, and never rejects", async () => {
    const { f, outcome } = await run({}, { fail: "saleContractFor" });
    assert.equal(outcome.issued, 0);
    assert.equal(f.calls.includes("batchClaimForOnChain"), false);
    assert.equal(outcome.refund.kind, "created");
  });

  test("event feed says the event has ended: refund without broadcasting", async () => {
    const { f, outcome } = await run({}, { event: eventFeed({ startDate: PAST, endDate: PAST }) });
    assert.equal(outcome.stoppedReason, "Event ended before payment completed — sales closed");
    assert.equal(f.calls.includes("batchClaimForOnChain"), false);
    assert.equal(f.calls.includes("chainEventEndMs"), false, "the ended verdict is enough; chain not asked");
    assert.equal(outcome.refund.kind, "created");
  });

  test("chain says sales ended (feed still open): refund without broadcasting", async () => {
    const { f, outcome } = await run({}, { chainEndMs: Date.parse(PAST) });
    assert.equal(outcome.stoppedReason, "Event ended before payment completed — sales closed");
    assert.equal(f.calls.includes("batchClaimForOnChain"), false);
    assert.equal(outcome.refund.kind, "created");
  });

  test("chain end unknown (null): fails OPEN and mints", async () => {
    const { outcome } = await run({}, { chainEndMs: null });
    assert.equal(outcome.issued, 2);
  });

  test("event feed unreadable: the buyer still gets tickets — the mint no longer needs the feed (#426)", async () => {
    // BEHAVIOUR CHANGE, deliberate. This used to refund, on the reasoning that
    // an unreadable feed left "no v2 path known" — true when the mint target
    // WAS the feed's `onChainEventId`. It now comes from the server's own
    // registration record, so a Swarm blip no longer costs a paid buyer their
    // tickets. What still bounds the mint is the CONTRACT: supply and
    // `eventEndTs` are checked on chain, and the chain-end guard below runs.
    const { f, outcome } = await run({}, { event: null });
    assert.equal(outcome.issued, 2, "a feed hiccup must not refund a paid buyer");
    assert.equal(outcome.refund.kind, "not-needed");
    assert.deepEqual(f.minted.length, 1, "minted against the record, with no feed in hand");
    assert.equal(f.calls.includes("chainEventEndMs"), true, "the chain end guard still applies");
    // The buyer's yes still reaches capture, with no organiser, so it is counted rather than lost.
    assert.equal(f.consents.length, 1);
    assert.equal(f.consents[0].organiserAddress, "");
  });

  test("stopped with no payment intent on the session: outcome says so, nothing else breaks", async () => {
    const { outcome } = await run({ paymentIntent: null }, { revertAtChunk: 0 });
    assert.deepEqual(outcome.refund, { kind: "no-payment-intent" });
  });
});

// ---------------------------------------------------------------------------
// THE TABLE — every collaborator throws, the property still holds
// ---------------------------------------------------------------------------

describe("every collaborator throws", () => {
  // (step, what the sale must look like afterwards)
  const TABLE: Array<{
    step: Step;
    issued: number;
    refund: FulfilmentOutcome["refund"]["kind"];
    email: FulfilmentOutcome["email"];
    note: string;
  }> = [
    { step: "hashEmail", issued: 2, refund: "not-needed", email: "sent", note: "consent hash is an accessory" },
    { step: "resolveSiteEventSigner", issued: 2, refund: "not-needed", email: "sent", note: "feed unread, but the mint target is the server's record (#426)" },
    { step: "getEvent", issued: 2, refund: "not-needed", email: "sent", note: "same" },
    { step: "eventKeys", issued: 2, refund: "not-needed", email: "sent", note: "keys unread: no fallback seal, never a refund over it (issue 896)" },
    { step: "chainEventEndMs", issued: 2, refund: "not-needed", email: "sent", note: "fail OPEN" },
    { step: "recordHeldPayout", issued: 2, refund: "not-needed", email: "sent", note: "bookkeeping never fails a paid claim" },
    { step: "getOrganiserByStripeAccount", issued: 2, refund: "not-needed", email: "sent", note: "inside the ledger fence" },
    { step: "generateBurner", issued: 0, refund: "created", email: "nothing-issued", note: "unknown throw before the mint" },
    { step: "batchClaimForOnChain", issued: 0, refund: "created", email: "nothing-issued", note: "revert" },
    { step: "bindTicket", issued: 2, refund: "not-needed", email: "sent", note: "the #313 hole — accessory" },
    { step: "recordSaleSlots", issued: 2, refund: "not-needed", email: "sent", note: "a missing record costs a void, never a ticket (#645)" },
    { step: "consumeReservation", issued: 2, refund: "not-needed", email: "sent", note: "store hiccup" },
    { step: "captureCheckoutConsent", issued: 2, refund: "not-needed", email: "sent", note: "store hiccup" },
    { step: "getSiteTheme", issued: 2, refund: "not-needed", email: "sent", note: "default palette" },
    { step: "sendTicketEmail", issued: 2, refund: "not-needed", email: "failed", note: "never reached the mailer → WE ledger it" },
    { step: "sendTicketEmailLedgered", issued: 2, refund: "not-needed", email: "failed", note: "mailer ledgered it → no second row" },
  ];

  for (const row of TABLE) {
    test(`${row.step} throws — ${row.note}`, async () => {
      const { outcome, f } = await run({ wallet: BUYER_WALLET }, { fail: row.step });
      assert.equal(outcome.kind, "processed");
      assert.equal(outcome.issued, row.issued, "issued");
      assert.equal(outcome.refund.kind, row.refund, "refund");
      assert.equal(outcome.email, row.email, "email");
      if (row.step === "sendTicketEmail") {
        assert.equal(f.ledgerRows.length, 1);
        assert.equal(f.ledgerRows[0].to, "buyer@example.com");
        assert.match(f.ledgerRows[0].error, /never sent: renderTicketCardPng exploded/);
        assert.equal(f.ledgerRows[0].context.stripeSessionId, "cs_test_1");
      }
      if (row.step === "sendTicketEmailLedgered") {
        assert.equal(f.ledgerRows.length, 0, "no duplicate row");
        assert.equal(f.mailerLedger.length, 1);
      }
    });
  }

  test("signMessage throws mid-batch: the signed tickets are emailed, the unsigned remainder refunded", async () => {
    // The chain minted both; the second key was lost before it signed. The
    // buyer gets ticket 1 and their money back for ticket 2. (The second slot
    // is dead supply — unrecoverable, and logged.)
    const { outcome, f } = await run({}, { fail: "signMessage", signFailAt: 1 });
    assert.equal(outcome.issued, 1);
    assert.match(outcome.stoppedReason!, /Fulfilment failed: signMessage exploded/);
    assert.equal(outcome.refund.kind, "created");
    assert.equal(f.refunds[0].params.amount, 2200);
    assert.equal(f.emails[0].tickets.length, 1);
    assert.equal(f.rechecked.length, 0);
  });

  test("createRefund throws: recorded for retry with the exact params, payout NOT flagged (#367)", async () => {
    const { outcome, f } = await run({}, { fail: "createRefund", revertAtChunk: 0 });
    assert.equal(outcome.issued, 0);
    assert.deepEqual(outcome.refund, { kind: "failed", error: "createRefund exploded" });
    assert.equal(f.rechecked.length, 0, "payout entry must NOT be flagged when no refund landed");
    assert.equal(f.emails.length, 0);
    assert.equal(f.pendingRefunds.length, 1);
    const p = f.pendingRefunds[0];
    assert.equal(p.sessionId, "cs_test_1");
    assert.equal(p.paymentIntentId, "pi_1");
    assert.equal(p.connectedAccountId, ACCT);
    assert.equal(p.amount, undefined, "full refund → no amount");
    assert.match(p.reason, /Insufficient supply/);
    assert.equal(p.metadata.sessionId, "cs_test_1");
    assert.equal(p.error, "createRefund exploded");
  });

  test("cancelled event (#644): nothing minted, the sale is handed to the cancellation, no second refund", async () => {
    const { outcome, f } = await run({}, { cancellation: "cancelled" });
    assert.equal(outcome.issued, 0);
    assert.equal(f.minted.length, 0);
    assert.deepEqual(outcome.refund, { kind: "queued-cancellation" });
    assert.deepEqual(f.cancellationQueue, [{ eventId: EVENT_ID, sessionId: "cs_test_1", paymentIntentId: "pi_1", account: ACCT }]);
    assert.equal(f.autoRefunds.length, 0);
    assert.match(outcome.stoppedReason!, /cancelled/);
  });

  test("cancelled event, hand-over throws: the generic auto-refund runs instead — the buyer is refunded either way", async () => {
    const { outcome, f } = await run({}, { cancellation: "cancelled", fail: "enqueueCancellationRefund" });
    assert.equal(outcome.refund.kind, "created");
    assert.equal(f.refunds.length, 1);
    assert.equal(f.minted.length, 0);
  });

  test("cancellation record unreadable: the paid buyer is minted (a restored cancellation refunds them)", async () => {
    const { outcome } = await run({}, { cancellation: "unknown" });
    assert.equal(outcome.issued, 2);
  });

  test("the cancellation check throwing never costs a paid buyer their tickets", async () => {
    const { outcome } = await run({}, { fail: "cancellationGate" });
    assert.equal(outcome.issued, 2);
  });

  test("recordAutoRefund throws: the refund still goes out", async () => {
    const { outcome, f } = await run({}, { fail: "recordAutoRefund", revertAtChunk: 0 });
    assert.equal(outcome.refund.kind, "created");
    assert.equal(f.refunds.length, 1);
  });

  test("createRefund AND recordPendingRefund throw: still resolves, outcome still honest", async () => {
    const f = fakeDeps({ fail: "createRefund", revertAtChunk: 0 });
    f.deps.recordPendingRefund = () => {
      throw new Error("disk full");
    };
    const outcome = await fulfilPaidSession(session(), PAID_AT, f.deps);
    assert.equal(outcome.refund.kind, "failed");
  });

  test("flagPayoutRecheck throws after a successful refund: the refund stands", async () => {
    const { outcome } = await run({}, { fail: "flagPayoutRecheck", revertAtChunk: 0 });
    assert.equal(outcome.refund.kind, "created");
  });

  test("recordUndeliveredTicket throws too: still resolves, email outcome is failed", async () => {
    // Double fault on the last line of the error path. Nothing left to do but
    // not reject — the outcome is still honest.
    const f = fakeDeps({ fail: "sendTicketEmail" });
    f.deps.recordUndeliveredTicket = () => {
      throw new Error("ledger disk full");
    };
    const outcome = await fulfilPaidSession(session(), PAID_AT, f.deps);
    assert.equal(outcome.email, "failed");
    assert.equal(outcome.issued, 2);
    assert.ok(!f.calls.includes("recordTicketsEmailed"), "an email that failed is never on record as sent");
  });

  test("storeOrderBlob throws on the fallback seal: stops before the mint, refunds", async () => {
    const { outcome, f } = await run(
      { orderRef: null },
      { event: eventFeed({ encryptionKeyRef: ORDER_KEY_REF }), fail: "storeOrderBlob" },
    );
    assert.equal(outcome.issued, 0);
    assert.equal(outcome.stoppedReason, "No orderRef available for on-chain claim");
    assert.equal(f.minted.length, 0);
    assert.equal(outcome.refund.kind, "created");
  });
});

// ---------------------------------------------------------------------------
// Door entries (live door attendee list)
// ---------------------------------------------------------------------------

test("door entries: one per issued ticket, after the email, with the email and the card name", async () => {
  const f = fakeDeps();
  const outcome = await fulfilPaidSession(session(), PAID_AT, f.deps);
  assertInvariant(outcome, session(), f);
  assert.equal(f.doorEntries.length, 1);
  assert.equal(f.doorEntries[0]!.eventId, EVENT_ID);
  assert.deepEqual(f.doorEntries[0]!.tickets.map((t) => ({ ...t, owner: t.owner.toLowerCase() })), [1, 2].map((edition) => ({ seriesId: SERIES_ID, edition, owner: f.burnerAddresses[edition - 1] })));
  assert.deepEqual(f.doorEntries[0]!.who, { email: "buyer@example.com", buyerName: "Ada Lovelace" });
  inOrder(f.calls, "sendTicketEmail", "sealDoorEntries", "never before the email");
  inOrder(f.calls, "sendTicketEmail", "recordTicketsEmailed", "only once it was accepted");
  inOrder(f.calls, "recordTicketsEmailed", "sealDoorEntries", "before anything slow that could be cut short");
});

test("door entries: nothing when no ticket was issued", async () => {
  const f = fakeDeps({ revertAtChunk: 0 });
  const outcome = await fulfilPaidSession(session(), PAID_AT, f.deps);
  assert.equal(outcome.issued, 0);
  assert.equal(f.doorEntries.length, 0);
});

test("door entries: a failure there changes no outcome, and the email still went", async () => {
  const ok = await fulfilPaidSession(session(), PAID_AT, fakeDeps().deps);
  const f = fakeDeps({ fail: "sealDoorEntries" });
  const outcome = await fulfilPaidSession(session(), PAID_AT, f.deps);
  assertInvariant(outcome, session(), f);
  assert.deepEqual(outcome, ok);
  assert.equal(f.emails.length, 1);
});

// ---------------------------------------------------------------------------
// Held tickets (#983): the copy a bounced ticket is resent from
// ---------------------------------------------------------------------------

test("held tickets: every issued ticket, to the organiser's key on record, BEFORE the email", async () => {
  const f = fakeDeps();
  const outcome = await fulfilPaidSession(session(), PAID_AT, f.deps);
  assertInvariant(outcome, session(), f);
  assert.equal(f.holds.length, 1);
  const h = f.holds[0]!;
  assert.equal(h.sessionId, session().id);
  assert.equal(h.eventId, EVENT_ID);
  assert.equal(h.seriesId, SERIES_ID);
  assert.equal(h.orderKeyRef, ORDER_KEY_REF, "the authoritative key, never the feed's");
  assert.deepEqual(h.tickets.map((t) => t.edition), [1, 2]);
  assert.deepEqual(h.tickets.map((t) => t.qrContent), f.emails[0]!.tickets.map((t) => t.qrContent), "exactly what was emailed");
  inOrder(f.calls, "holdTicketCopy", "sendTicketEmail", "a send that throws still leaves a copy");
});

test("held tickets: a feed naming another key changes nothing - the copy follows the record", async () => {
  const f = fakeDeps({ event: eventFeed({ encryptionKeyRef: "99".repeat(32) }) });
  await fulfilPaidSession(session(), PAID_AT, f.deps);
  assert.equal(f.holds[0]?.orderKeyRef, ORDER_KEY_REF);
});

test("held tickets: none with no key on record, no email to bounce, or nothing issued", async () => {
  for (const [name, s, o] of [
    ["legacy keys", session(), { keys: { kind: "legacy" } as const }],
    ["keys unreadable", session(), { fail: "eventKeys" as const }],
    ["wallet only", session({ email: null, wallet: BUYER_WALLET }), {}],
    ["nothing issued", session(), { revertAtChunk: 0 }],
  ] as const) {
    const f = fakeDeps(o);
    await fulfilPaidSession(s, PAID_AT, f.deps);
    assert.equal(f.holds.length, 0, name);
  }
});

test("held tickets: a failure there changes no outcome, and the email still went", async () => {
  const ok = await fulfilPaidSession(session(), PAID_AT, fakeDeps().deps);
  const f = fakeDeps({ fail: "holdTicketCopy" });
  const outcome = await fulfilPaidSession(session(), PAID_AT, f.deps);
  assertInvariant(outcome, session(), f);
  assert.deepEqual(outcome, ok);
  assert.equal(f.emails.length, 1);
});

// ---------------------------------------------------------------------------
// Never rejects
// ---------------------------------------------------------------------------

test("never rejects, whichever step throws", async () => {
  const steps: Step[] = [
    "hashEmail", "resolveSiteEventSigner", "getEvent", "eventKeys", "chainEventEndMs", "lookupOnChainEventId",
    "saleContractFor", "recordHeldPayout",
    "getOrganiserByStripeAccount", "storeOrderBlob", "generateBurner",
    "signMessage", "batchClaimForOnChain", "bindTicket", "consumeReservation", "createRefund",
    "flagPayoutRecheck", "captureCheckoutConsent", "recordAttendeeEmail", "getSiteTheme", "sendTicketEmail",
    "sendTicketEmailLedgered", "recordUndeliveredTicket", "sealDoorEntries", "holdTicketCopy",
  ];
  for (const step of steps) {
    const f = fakeDeps({ fail: step, revertAtChunk: step === "createRefund" || step === "flagPayoutRecheck" ? 0 : undefined });
    await assert.doesNotReject(() => fulfilPaidSession(session({ wallet: BUYER_WALLET }), PAID_AT, f.deps), step);
  }
});

test("the order is on record before anything is signed, with all it takes to find its tickets again", async () => {
  const { f } = await run({});
  assert.equal(f.begun.length, 1);
  const { sessionId, mint, times } = f.begun[0]!;
  assert.equal(sessionId, "cs_test_1");
  assert.deepEqual(mint, { contract: RECORDED_CONTRACT, onChainEventId: ON_CHAIN_EVENT_ID, orderRef: ORDER_REF, owners: f.minted[0] });
  assert.equal(times.sendBy - times.startedAt, PAID_LAST_SEND_MS);
  assert.deepEqual(f.signedFor.map((s) => [s.sessionId, s.minted]), [["cs_test_1", 0]]);
  assert.deepEqual(f.closed, ["minted"]);
  const seated = await run({}, { seated: {} });
  assert.deepEqual(seated.f.begun[0]?.mint.seats, [10, 11]);
});

test("a mint was signed for the order before: nothing is signed, refunded, let go or closed, and it stays the operator's", async () => {
  for (const taken of ["start", "begin"] as const) {
    for (const seated of [undefined, {}]) {
      const { f, outcome } = await run({}, { taken, held: true, ...(seated ? { seated } : {}) });
      assert.equal(outcome.refund.kind, "left-open", taken);
      assert.equal(isAnEnd(outcome, false), false);
      assert.deepEqual([f.signedFor.length, f.minted.length, f.refunds.length, f.pendingRefunds.length, f.emails.length, f.closed.length], [0, 0, 0, 0, 0, 0], taken);
      assert.ok(!f.calls.includes("releaseHeldOrder"), "the buyer's answers are kept");
      assert.ok(f.settles.every((s) => s.outcome === "unresolved"), "its seats stay off sale");
      if (taken === "start") assert.ok(!f.calls.includes("consumeReservation"));
    }
  }
});

test("a record that cannot be written is tried again; if it never can be, nothing was signed and the buyer is refunded", async () => {
  const soon = await run({}, { notWritten: 2 });
  assert.deepEqual([soon.outcome.issued, soon.f.refunds.length, soon.f.begun.length], [2, 0, 1]);
  const never = await run({}, { notWritten: Infinity, seated: {} });
  assert.deepEqual([never.outcome.issued, never.f.signedFor.length, never.outcome.refund.kind], [0, 0, "created"]);
  assert.deepEqual(never.f.settles.map((s) => s.outcome), ["not-minted"]);
});

test("the record says what became of the mint, and stays open while the sale has not got its slots", async () => {
  assert.deepEqual((await run({}, { revertAtChunk: 0 })).f.closed, ["not-minted"]);
  const lost = Object.assign(new Error("unresolved"), { name: "MintUnresolvedError" });
  assert.deepEqual((await run({}, { seated: { mintThrows: lost } })).f.closed, ["unresolved"]);
  const f = fakeDeps();
  const record = f.deps.recordSaleSlots;
  f.deps.recordSaleSlots = (...a) => { record(...a); return false; };
  assert.equal((await fulfilPaidSession(session(), PAID_AT, f.deps)).issued, 2);
  assert.deepEqual(f.closed, []);
});

test("an order is one mint: what does not fit is refunded unsigned, and every order we take fits", async () => {
  const { f, outcome } = await run({ quantity: 3 }, { batchMax: 2 });
  assert.deepEqual([outcome.refund.kind, f.begun.length], ["created", 0]);
  assert.ok(RESERVATION_MAX_QTY <= ON_CHAIN_BATCH_MAX);
});

test("the ticket email's palette and Reply-To are asked for with the event, so another organiser's site is refused", async () => {
  const f = fakeDeps();
  await fulfilPaidSession(session(), PAID_AT, f.deps);
  assert.deepEqual(f.themeAsked, [["site-1", EVENT_ID]]);
  const none = fakeDeps();
  await fulfilPaidSession(session({ siteId: null }), PAID_AT, none.deps);
  assert.deepEqual(none.themeAsked, [], "no site, no read");
});

test("the live wiring checks the site's owner against the event's creator", async () => {
  const { readFileSync } = await import("node:fs");
  const live = readFileSync(new URL("../src/lib/stripe/fulfilment-live.ts", import.meta.url), "utf8");
  assert.match(live, /getSiteTheme: \(siteId, eventId\) => organiserSiteTheme\(siteId, eventId\),/);
  assert.doesNotMatch(live, /import \{[^}]*\bgetSiteTheme\b[^}]*\} from "\.\.\/site\/service\.js"/, "never the unchecked read");
});

describe("allocated seating (docs/SEATING.md S4)", () => {
  const unresolved = () => Object.assign(new Error("mint unresolved"), { name: "MintUnresolvedError" });

  test("mints exactly the held seats, claimed before any await; seats reach the sale record and the email", async () => {
    const { f, outcome } = await run({}, { seated: {} });
    assert.equal(outcome.issued, 2);
    assert.deepEqual(outcome.refund, { kind: "not-needed" });
    inOrder(f.calls, "claimSeatedHold", "eventKeys", "claimed before the first await");
    assert.deepEqual(f.seatMints, [[10, 11]]);
    assert.equal(f.calls.includes("batchClaimForOnChain"), false, "never the general-admission mint");
    assert.deepEqual(f.saleSlots[0].seats, [10, 11]);
    assert.deepEqual(f.emails[0].tickets.map((t) => t.seatLabel), ["Stalls, Row A, seat 10", "Stalls, Row A, seat 11"]);
    // S5: each ticket carries its seat as parts for the card and the ticket page, seat i with burner i.
    assert.deepEqual(f.emails[0].tickets.map((t) => t.seat), [
      { area: "Stalls", row: "A", seat: 10 }, { area: "Stalls", row: "A", seat: 11, wheelchair: true },
    ]);
    assert.deepEqual(f.settles, [{ id: "res-1", sessionId: "cs_test_1", outcome: "minted" }]);
    assert.deepEqual(f.consumed, [], "a seated hold is settled, not consumed by count");
  });

  test("a hold that is not this payment's refunds in full and is left alone", async () => {
    const { f, outcome } = await run({}, { seated: { claim: { ok: false, reason: "the hold is not this payment's" } } });
    assert.equal(outcome.issued, 0);
    assert.equal(outcome.refund.kind, "created");
    assert.match(outcome.stoppedReason ?? "", /not this payment's/);
    assert.equal(f.minted.length, 0);
    assert.deepEqual(f.settles, [], "another session's hold is not ours to end");
    assert.deepEqual(f.consumed, []);
  });

  test("no hold named, a plan other than the pin, or a count that disagrees: refund, no mint", async () => {
    // A hold this sale claimed is settled whatever stops it, so its seats go back at once.
    const cases: Array<[string, SessionOpts, FakeOpts, string[]]> = [
      ["no reservation", { reservationId: null }, { seated: {} }, []],
      ["plan changed", {}, { seated: { planDigest: "0x" + "99".repeat(32) } }, ["not-minted"]],
      ["count", { quantity: 3, amountTotal: 6600 }, { seated: {} }, ["not-minted"]],
    ];
    for (const [why, so, fo, settled] of cases) {
      const { f, outcome } = await run(so, fo);
      assert.equal(outcome.issued, 0, why);
      assert.equal(outcome.refund.kind, "created", why);
      assert.equal(f.minted.length, 0, why);
      assert.deepEqual(f.settles.map((s) => s.outcome), settled, why);
    }
  });

  test("the ledger refuses a seat (SeatTaken): full refund, never a substitute, seats back on sale", async () => {
    const { f, outcome } = await run({}, { seated: { mintThrows: new Error("events contract refused the mint: SeatTaken") } });
    assert.equal(outcome.issued, 0);
    assert.deepEqual(outcome.refund, { kind: "created", refundId: "re_1", amount: "full" });
    assert.match(outcome.stoppedReason ?? "", /SeatTaken/);
    assert.deepEqual(f.settles.map((s) => s.outcome), ["not-minted"]);
  });

  test("a mint that may yet land keeps its seats off sale while the buyer is refunded", async () => {
    const { f, outcome } = await run({}, { seated: { mintThrows: unresolved() } });
    assert.equal(outcome.refund.kind, "created");
    assert.deepEqual(f.settles.map((s) => s.outcome), ["unresolved"]);
  });

  test("an unexpected throw after the seat mint keeps the seats off sale (they may be on chain)", async () => {
    const { f, outcome } = await run({}, { seated: {}, fail: "signMessage" });
    assert.equal(f.seatMints.length, 1);
    assert.equal(outcome.refund.kind, "created");
    assert.deepEqual(f.settles.map((s) => s.outcome), ["unresolved"]);
  });

  test("a stop before the mint (sales closed) returns the seats at once", async () => {
    const { f, outcome } = await run({}, { seated: {}, chainEndMs: Date.parse(PAST) });
    assert.equal(outcome.issued, 0);
    assert.deepEqual(f.settles.map((s) => s.outcome), ["not-minted"]);
  });

  test("a seating lookup that throws reads as general admission (the ledger refuses that mint on a seated event)", async () => {
    const { f } = await run({}, { seated: {}, fail: "registrationSeatingFor" });
    assert.equal(f.calls.includes("claimSeatedHold"), false);
    assert.equal(f.calls.includes("batchClaimForOnChain"), true);
  });

  test("a claim that throws refunds; a settle that throws changes nothing else", async () => {
    const claimThrows = await run({}, { seated: {}, fail: "claimSeatedHold" });
    assert.equal(claimThrows.outcome.issued, 0);
    assert.equal(claimThrows.outcome.refund.kind, "created");
    const settleThrows = await run({}, { seated: {}, fail: "settleSeatedHold" });
    assert.equal(settleThrows.outcome.issued, 2);
    assert.equal(settleThrows.outcome.email, "sent");
  });
});

test("#12: the webhook hands fulfilment the fee its provenance check proved the sale by, and so does a finished order", async () => {
  const { readFileSync } = await import("node:fs");
  const src = (f: string) => readFileSync(new URL(`../src/${f}`, import.meta.url), "utf8");
  assert.match(src("routes/stripe.ts"), /runFulfilment\(session, event\.created, verdict\.feeId\)/);
  assert.match(src("lib/ledger3-mint/finish-live.ts"), /runFulfilment\(session, [^\n]+, verdict\.feeId\)/);
  assert.match(src("lib/stripe/run-fulfilment.ts"), /fulfilPaidSession\(session, paidAtSecs, liveFulfilmentDeps, feeId\)/);
});

// ---------------------------------------------------------------------------
// Ticket receipts (woco-ops/spec-receipt-note-20261123.md) - accessories of the sale
// ---------------------------------------------------------------------------

describe("ticket receipts", () => {
  const LEDGER2 = { chainId: 42161, address: "0x" + "c3".repeat(20), version: "ledger2" as const };
  const sale = { ok: true as const, contract: LEDGER2 };
  const target = { chainId: LEDGER2.chainId, ledger: LEDGER2.address };
  const ON = { on: true };
  const RECEIPT_STEPS = ["holdingRequest", "newHoldingSecret", "signHolding", "keepHoldingReceipts", "recordSaleReceipts"];

  function requestFor(seed: number, n: number): HoldingRequestView {
    const pv = holdingPublicValues(new Uint8Array(32).fill(seed), n);
    return { holders: pv.holders, answerKeys: pv.answerKeys, nkCommit: pv.nkCommit, pickupId: pv.pickupId, pickupPub: Buffer.from(pv.pickupPub).toString("hex") };
  }

  test("off: nothing about receipts is asked, signed or emailed", async () => {
    const { f } = await run({}, { sale });
    for (const step of RECEIPT_STEPS) assert.ok(!f.calls.includes(step), step);
    assert.equal(f.kept.length, 0);
    assert.equal(f.emails[0]!.holdingKeepUrl, undefined);
  });

  test("not ledger2: no receipt, even with the flag on", async () => {
    const { f, outcome } = await run({}, { holding: ON });
    assert.equal(outcome.issued, 2);
    for (const step of RECEIPT_STEPS) assert.ok(!f.calls.includes(step), step);
  });

  test("guest: one receipt per ticket, by that ticket's key, over the secret's values; link emailed; secret zeroed", async () => {
    const { f, outcome } = await run({}, { sale, holding: ON });
    assert.equal(outcome.issued, 2);
    assert.equal(f.secrets.length, 1);
    const pv = holdingPublicValues(f.kept[0]!.r!, 2);
    const receipts = f.kept[0]!.input.receipts;
    assert.equal(receipts.length, 2);
    receipts.forEach(({ holding, sig }, i) => {
      assert.equal(holding.slot, i);
      assert.equal(holding.eventId, ON_CHAIN_EVENT_ID);
      assert.equal(holding.holder, pv.holders[i]);
      assert.equal(holding.answerKey, pv.answerKeys[i]);
      assert.equal(holding.nkCommit, pv.nkCommit);
      assert.equal(recoverTicketHoldingSigner(target, holding, sig), f.burnerAddresses[i]);
    });
    assert.deepEqual(f.kept[0]!.input.target, target);
    assert.equal(f.kept[0]!.input.pickupId, pv.pickupId);
    assert.equal(f.kept[0]!.input.pickupPub, Buffer.from(pv.pickupPub).toString("hex"));
    assert.equal(f.kept[0]!.input.guest?.pickupSigner, pv.pickupSigner);
    assert.equal(f.kept[0]!.input.emailHash, "h(buyer@example.com)");
    assert.deepEqual(f.saleReceipts[0]!.receipts, receipts.map(({ holding }) => ({ slot: holding.slot, digest: ticketHoldingDigest(target, holding) })));
    assert.match(f.emails[0]!.holdingKeepUrl ?? "", /#\/keep\?k=/);
    assert.ok(f.secrets[0]!.every((b) => b === 0), "the secret is zeroed after the email");
  });

  test("signed in with a request: the buyer's own values, no secret made, no link emailed", async () => {
    const request = requestFor(7, 2);
    const { f } = await run({ wallet: BUYER_WALLET }, { sale, holding: { on: true, request } });
    assert.equal(f.secrets.length, 0);
    assert.equal(f.kept[0]!.input.guest, undefined);
    assert.deepEqual(f.kept[0]!.input.receipts.map((x) => x.holding.holder), request.holders);
    assert.deepEqual(f.kept[0]!.input.receipts.map((x) => x.holding.answerKey), request.answerKeys);
    assert.equal(f.kept[0]!.input.pickupId, request.pickupId);
    assert.equal(f.emails[0]!.holdingKeepUrl, undefined);
  });

  test("signed in without a usable request, with an email: a guest's receipt instead", async () => {
    for (const request of [null, requestFor(7, 1)]) {
      const { f } = await run({ wallet: BUYER_WALLET }, { sale, holding: { on: true, request } });
      assert.equal(f.secrets.length, 1);
      assert.ok(f.kept[0]!.input.guest);
      assert.match(f.emails[0]!.holdingKeepUrl ?? "", /#\/keep\?k=/);
    }
  });

  test("a sale stopped before the mint: no secret made, nothing asked", async () => {
    const { f, outcome } = await run({}, { sale, holding: ON, cancellation: "cancelled" });
    assert.equal(outcome.issued, 0);
    for (const step of RECEIPT_STEPS) assert.ok(!f.calls.includes(step), step);
    assert.equal(f.secrets.length, 0);
  });

  test("no request and no email: no receipt, the sale untouched", async () => {
    const { f, outcome } = await run({ wallet: BUYER_WALLET, email: null }, { sale, holding: ON });
    assert.equal(outcome.issued, 2);
    assert.equal(f.secrets.length, 0);
    assert.equal(f.kept.length, 0);
  });

  test("a receipt that does not recover to its key is dropped; the tickets stand", async () => {
    const { f, outcome } = await run({}, { sale, holding: { on: true, wrongKey: true } });
    assert.equal(outcome.issued, 2);
    assert.equal(f.kept.length, 0);
    assert.equal(f.saleReceipts.length, 0);
    assert.equal(f.emails[0]!.holdingKeepUrl, undefined);
  });

  test("keeping returns nothing: no link in the email", async () => {
    const { f } = await run({}, { sale, holding: { on: true, keepReturns: null } });
    assert.equal(f.kept.length, 1);
    assert.equal(f.emails[0]!.holdingKeepUrl, undefined);
  });

  test("a mid-batch signing failure: receipts only for the tickets issued", async () => {
    const { f, outcome } = await run({}, { sale, holding: ON, fail: "signMessage", signFailAt: 1 });
    assert.equal(outcome.issued, 1);
    assert.equal(f.kept[0]!.input.receipts.length, 1);
    assert.equal(f.kept[0]!.input.receipts[0]!.holding.slot, 0);
  });

  // ── The health count of sales owed receipts that got none (spec 13a item 3) ──

  test("receipts kept for every ticket, or none owed: nothing counted as missed", async () => {
    for (const [buyer, opts] of [
      [{}, { sale, holding: ON }],
      [{ wallet: BUYER_WALLET }, { sale, holding: { on: true, request: requestFor(7, 2) } }],
      [{}, { sale }],
      [{}, { holding: ON }],
      [{ wallet: BUYER_WALLET, email: null }, { sale, holding: ON }],
      [{}, { sale, holding: ON, cancellation: "cancelled" as const }],
      [{}, { sale, holding: ON, fail: "signMessage" as Step, signFailAt: 1 }],
      // A request that could not be read, on a sale that then minted nothing: no ticket is short of a receipt.
      [{ wallet: BUYER_WALLET }, { sale, holding: ON, fail: "holdingRequest" as Step, revertAtChunk: 0 }],
    ] as const) {
      const { f } = await run(buyer as never, opts as never);
      assert.deepEqual(f.missed, [], JSON.stringify(opts));
    }
  });

  test("a ticket whose receipt was not signed is counted", async () => {
    const { f } = await run({}, { sale, holding: { on: true, wrongKey: true } });
    assert.equal(f.missed.length, 1);
    assert.match(f.missed[0]!.why, /2 of 2 receipts not signed/);
  });

  test("receipts signed but not kept are counted", async () => {
    for (const opts of [{ sale, holding: { on: true, keepReturns: null } }, { sale, holding: ON, fail: "keepHoldingReceipts" as Step }]) {
      const { f } = await run({}, opts);
      assert.equal(f.missed.length, 1);
      assert.match(f.missed[0]!.why, /not kept/);
    }
  });

  test("a request that cannot be read is counted once tickets are issued", async () => {
    const { f, outcome } = await run({ wallet: BUYER_WALLET }, { sale, holding: ON, fail: "holdingRequest" });
    assert.equal(outcome.issued, 2);
    assert.equal(f.missed.length, 1);
    assert.match(f.missed[0]!.why, /could not be read/);
  });

  test("the count failing changes nothing about the sale", async () => {
    const { f, outcome } = await run({}, { sale, holding: { on: true, wrongKey: true }, fail: "noteHoldingMissed" });
    assert.ok(f.calls.includes("noteHoldingMissed"));
    assert.equal(outcome.issued, 2);
    assert.equal(outcome.refund.kind, "not-needed");
    assert.equal(outcome.email, "sent");
  });

  for (const step of RECEIPT_STEPS) {
    test(`${step} throws: every ticket still issued and emailed, nothing refunded`, async () => {
      const wallet = step === "holdingRequest" ? BUYER_WALLET : undefined;
      const { f, outcome } = await run({ ...(wallet ? { wallet } : {}) }, { sale, holding: ON, fail: step as Step });
      assert.equal(outcome.issued, 2);
      assert.equal(outcome.refund.kind, "not-needed");
      assert.equal(outcome.email, "sent");
      if (step === "keepHoldingReceipts" || step === "signHolding" || step === "newHoldingSecret") {
        assert.equal(f.emails[0]!.holdingKeepUrl, undefined, "no link to a box nobody kept");
      }
    });
  }
});

// ---------------------------------------------------------------------------
// Trying again: a paid order is not refunded over a step that left nothing behind
// ---------------------------------------------------------------------------

describe("trying again", () => {
  const bare = { event: eventFeed({ encryptionKeyRef: ORDER_KEY_REF }) };

  for (const kind of ["general", "seated"] as const) {
    test(`${kind}: a mint that was never sent is tried again, for the same tickets, and nothing is refunded`, async () => {
      const { f, outcome } = await run({}, { notSent: 3, ...(kind === "seated" ? { seated: {} } : {}) });
      assert.equal(outcome.issued, 2);
      assert.equal(outcome.stoppedReason, null);
      assert.equal(f.refunds.length, 0);
      assert.deepEqual(f.sleeps, PAID_RETRY_WAITS_MS.slice(0, 3));
      assert.equal(f.burnersTried.length, 4);
      for (const b of f.burnersTried) assert.deepEqual(b, f.burnersTried[0]);
      assert.equal(f.minted.length, 1);
      if (kind === "seated") assert.deepEqual(f.settles.map((s) => s.outcome), ["minted"]);
    });
  }

  test("it gives up inside the bound, refunds once, and a seated hold is let go", async () => {
    const { f, outcome } = await run({}, { notSent: Infinity, seated: {} });
    assert.equal(outcome.issued, 0);
    assert.equal(outcome.stoppedReason, "could not reach the node");
    assert.equal(f.refunds.length, 1);
    const waited = f.sleeps.reduce((a, b) => a + b, 0);
    assert.ok(waited < PAID_RETRY_MS && waited > PAID_RETRY_MS - 60_000, `waited ${waited}`);
    assert.deepEqual(f.settles.map((s) => s.outcome), ["not-minted"]);
  });

  // Version 3: a lost key could not be replaced by us, so the order's keys are ones that can be made again.
  const V3 = { ...RECORDED_CONTRACT, chainId: 8453, version: "ledger3" as const };
  const onV3 = { sale: { ok: true as const, contract: V3 } };

  test("version 3 mints and signs with the order's kept keys, asked for once with all that names the mint", async () => {
    for (const seated of [undefined, {}]) {
      const { f, outcome } = await run({}, { ...onV3, ...(seated ? { seated } : {}) });
      assert.equal(outcome.issued, 2);
      assert.deepEqual(f.keyOrders, [{ id: "cs_test_1", contract: V3, onChainEventId: ON_CHAIN_EVENT_ID, quantity: 2 }]);
      assert.deepEqual(f.minted, [["0xkept0", "0xkept1"]]);
      assert.deepEqual(f.emails[0]!.tickets.map((t) => t.qrContent.split("/").pop()), ["kept0", "kept1"]);
      assert.ok(!f.calls.includes("generateBurner"));
      assert.ok(f.calls.indexOf("orderBurners") < f.calls.indexOf("beginPaidOrder") && f.calls.includes("beginPaidOrder"));
    }
    for (const version of ["v2", "ledger", "ledger2"] as const) {
      const { f } = await run({}, { sale: { ok: true, contract: { ...V3, version } } });
      assert.ok(!f.calls.includes("orderBurners"), version);
    }
  });

  test("version 3: keys that cannot be kept yet are asked for again, and nothing is sent before", async () => {
    const { f, outcome } = await run({}, { ...onV3, keysFail: { times: 2, again: true } });
    assert.equal(outcome.issued, 2);
    assert.deepEqual(f.sleeps, PAID_RETRY_WAITS_MS.slice(0, 2));
    assert.equal(f.signedFor.length, 1);
    assert.equal(f.refunds.length, 0);
  });

  test("version 3: no keys, no mint - refunded once, at once where waiting cannot help", async () => {
    for (const again of [true, false]) {
      const { f, outcome } = await run({}, { ...onV3, seated: {}, keysFail: { times: Infinity, again } });
      assert.equal(outcome.issued, 0);
      assert.equal(outcome.stoppedReason, "the order's ticket keys could not be saved");
      assert.equal(f.burnersTried.length, 0);
      assert.equal(f.refunds.length, 1);
      assert.equal(f.sleeps.length > 0, again);
      assert.deepEqual(f.settles.map((s) => s.outcome), ["not-minted"]);
    }
  });

  // ── finishing an order an earlier run signed for (lib/ledger3-mint/finish.ts) ──
  const OLD_REF = "0d".repeat(32);
  const MINT = { contract: V3, onChainEventId: ON_CHAIN_EVENT_ID, orderRef: OLD_REF, owners: ["0xkept0", "0xkept1"] };
  const MINTED = { kind: "minted" as const, slots: [41, 44], mint: MINT };

  test("version 3, stopped after its mint: the same tickets are signed and sent, nothing is minted, whatever would stop a new sale", async () => {
    const noKey = { kind: "record", creator: ORGANISER, feedSigner: FEED_SIGNER, orderKeyRef: null } as const;
    const stops: Array<[string, FakeOpts]> = [
      ["nothing in the way", {}],
      ["the event has ended", { chainEndMs: Date.parse(PAST) }],
      ["no order key on record", { keys: noKey }],
      ["registered elsewhere since", { sale: { ok: true, contract: { ...V3, address: "0x" + "99".repeat(20) } } }],
      ["another event on record", { recorded: "0x" + "98".repeat(32) }],
      ["no contract to sell on", { sale: { ok: false, reason: "unavailable" } as never }],
      ["its box cannot be stored", { storeThrows: Infinity }],
      ["more than one mint takes", { batchMax: 1 }],
      ["the server is stopping", { stopping: () => true }],
    ];
    for (const [what, opts] of stops) {
      const { f, outcome } = await run({}, { ...onV3, before: MINTED, ...opts });
      assert.deepEqual([outcome.issued, outcome.refund.kind, outcome.email, outcome.stoppedReason], [2, "not-needed", "sent", null], what);
      assert.deepEqual(f.emails[0]!.tickets.map((t) => [t.edition, t.qrContent.split("/").pop()]), [[42, "kept0"], [45, "kept1"]], what);
      assert.equal(f.minted.length + f.signedFor.length + f.begun.length, 0, what);
      assert.deepEqual(f.saleSlots, [{ sessionId: "cs_test_1", onChainEventId: ON_CHAIN_EVENT_ID, contract: `8453:${V3.address.toLowerCase()}`, slots: [41, 44], orderRef: OLD_REF, issuedTo: MINT.owners }], what);
      assert.deepEqual([f.closed, f.mustExistAsked], [["minted"], [true]], what);
      assert.deepEqual(f.doorEntries[0]!.tickets.map((t) => t.edition), [42, 45], what);
    }
  });

  test("version 3, minted: the order box it was minted with is the one it keeps, and no other is stored", async () => {
    for (const opts of [{}, { storeThrows: Infinity }] satisfies FakeOpts[]) {
      const { f, outcome } = await run({ orderRef: null }, { ...onV3, before: MINTED, event: eventFeed({ encryptionKeyRef: ORDER_KEY_REF }), ...opts });
      assert.deepEqual([outcome.issued, outcome.refund.kind, outcome.stoppedReason], [2, "not-needed", null]);
      assert.equal(f.calls.filter((c: string) => c === "storeOrderBlob").length, 0);
      assert.equal(f.saleSlots[0]!.orderRef, OLD_REF);
    }
  });

  test("version 3, seats: finished with the seats on its record, and their names while the hold still has them", async () => {
    const before = { ...MINTED, mint: { ...MINT, seats: [11, 10] } };
    const { f, outcome } = await run({}, { ...onV3, seated: {}, before });
    assert.equal(outcome.issued, 2);
    assert.deepEqual(f.emails[0]!.tickets.map((t) => t.seat?.seat), [11, 10]);
    assert.deepEqual([f.saleSlots[0]!.seats, f.settles.map((s) => s.outcome)], [[11, 10], ["minted"]]);
    const gone = await run({}, { ...onV3, seated: { claim: { ok: false, reason: "the hold is gone" } }, before });
    assert.deepEqual([gone.outcome.issued, gone.outcome.refund.kind, gone.f.settles.length], [2, "not-needed", 0]);
  });

  test("version 3, minted, and its event cancelled since: its slots are on record, no ticket is sent, the cancellation refunds it", async () => {
    for (const also of [{}, { chainEndMs: Date.parse(PAST) }, { seated: { claim: { ok: false as const, reason: "gone" } } }]) {
      const { f, outcome } = await run({}, { ...onV3, before: MINTED, cancellation: "cancelled", ...also });
      assert.deepEqual([outcome.issued, outcome.refund.kind, f.emails.length], [0, "queued-cancellation", 0]);
      assert.deepEqual([f.saleSlots.map((s) => s.slots), f.closed], [[[41, 44]], ["minted"]]);
    }
  });

  test("version 3, proved never minted: refunded once, its record closed, its hold let go", async () => {
    const { f, outcome } = await run({}, { ...onV3, seated: {}, before: { kind: "not-minted" } });
    assert.deepEqual([outcome.issued, outcome.refund.kind, outcome.stoppedReason], [0, "created", "Its mint never reached the chain"]);
    assert.deepEqual([f.refunds.length, f.minted.length, f.keyOrders.length, f.closed], [1, 0, 0, ["not-minted"]]);
    assert.deepEqual(f.settles.map((s) => s.outcome), ["not-minted"]);
    const cancelled = await run({}, { ...onV3, before: { kind: "not-minted" }, cancellation: "cancelled" });
    assert.deepEqual([cancelled.outcome.refund.kind, cancelled.f.saleSlots.length], ["queued-cancellation", 0]);
  });

  test("signed before and not known, or not readable: nothing at all is touched", async () => {
    for (const before of [undefined, new Error("rpc")]) {
      const { f, outcome } = await run({}, { ...onV3, taken: "start", ...(before ? { before } : {}) });
      assert.deepEqual([outcome.refund.kind, outcome.issued], ["left-open", 0]);
      assert.deepEqual(f.calls, ["orderTaken", "signedBefore"]);
    }
  });

  test("version 3, minted, but the keys made now are not the ones it was minted to: nothing sent, nothing refunded", async () => {
    for (const opts of [
      { before: { ...MINTED, mint: { ...MINT, owners: ["0xkept1", "0xkept0"] } } },
      { before: { ...MINTED, slots: [41], mint: { ...MINT, owners: ["0xkept0"] } } },
      { before: MINTED, keysLost: true },
    ] satisfies FakeOpts[]) {
      const { f, outcome } = await run({}, { ...onV3, ...opts });
      assert.deepEqual([outcome.refund.kind, outcome.issued, f.emails.length, f.saleSlots.length, f.closed.length], ["left-open", 0, 0, 0, 0]);
    }
  });

  test("version 3, keys lost before anything was found signed: left open, never refunded, its seats kept", async () => {
    const { f, outcome } = await run({}, { ...onV3, seated: {}, keysLost: true });
    assert.deepEqual([outcome.refund.kind, f.settles.map((s) => s.outcome), f.minted.length], ["left-open", ["unresolved"], 0]);
  });

  test("version 3: once signed, a mint that fails is left for the finish; on every other version it ends now", async () => {
    const lost = Object.assign(new Error("no answer"), { name: "MintUnresolvedError" });
    for (const opts of [{ revertAtChunk: 0 }, { seated: { mintThrows: lost } }, { seated: { mintThrows: new Error("execution reverted") } }] satisfies FakeOpts[]) {
      const { f, outcome } = await run({}, { ...onV3, ...opts });
      assert.deepEqual([outcome.refund.kind, outcome.issued, f.closed.length], ["left-open", 0, 0]);
      if ("seated" in opts) assert.deepEqual(f.settles.map((s) => s.outcome), ["unresolved"]);
      const old = await run({}, opts);
      assert.deepEqual([old.outcome.refund.kind, old.f.closed.length], ["created", 1]);
    }
    // Refused before anything was signed is a certain no.
    const { outcome } = await run({}, { ...onV3, notSent: Infinity });
    assert.equal(outcome.refund.kind, "created");
  });

  test("version 3: a fault between the mint and the codes sends no half order; the finish sends it whole", async () => {
    const { f, outcome } = await run({}, { ...onV3, fail: "signMessage", signFailAt: 1 });
    assert.deepEqual([outcome.refund.kind, outcome.issued, f.emails.length, f.saleSlots.length], ["left-open", 0, 0, 1]);
    const again = await run({}, { ...onV3, before: { ...MINTED, slots: f.saleSlots[0]!.slots } });
    assert.equal(again.outcome.issued, 2);
  });

  test("the tries and the reading of a sent mint both fit in the time its hold is kept", () => {
    assert.ok(PAID_RETRY_MS <= PAID_LAST_SEND_MS);
    assert.ok(PAID_LAST_SEND_MS + MINT_RESOLVE_BOUND_MS < FULFIL_PIN_MS);
  });

  test("every mint of an order gets one deadline, counted from its start", async () => {
    for (const opts of [{}, { seated: {} }]) {
      const s = session();
      const f = fakeDeps({ ...opts, notSent: 1 });
      let clock = 1_000;
      const by: unknown[] = [];
      f.deps.now = () => clock;
      const { getEvent, batchClaimForOnChain, batchClaimSeatsOnChain } = f.deps;
      f.deps.getEvent = async (...a) => { clock += 40_000; return getEvent(...a); };
      f.deps.batchClaimForOnChain = async (...a) => { by.push(a[5]); return batchClaimForOnChain(...a); };
      f.deps.batchClaimSeatsOnChain = async (...a) => { by.push(a[6]); return batchClaimSeatsOnChain(...a); };
      await fulfilPaidSession(s, PAID_AT, f.deps);
      assert.deepEqual(by, [1_000 + PAID_LAST_SEND_MS, 1_000 + PAID_LAST_SEND_MS]);
    }
  });

  test("any other failure is never tried again: a second mint could give one payment two sets", async () => {
    const unresolved = Object.assign(new Error("unresolved"), { name: "MintUnresolvedError" });
    for (const err of [unresolved, new Error("events contract refused the mint: SalesClosed"), new Error("nonce too low"), Object.assign(new Error("hourly cap"), { name: "MintCapExceededError" })]) {
      const { f, outcome } = await run({}, { seated: { mintThrows: err } });
      assert.equal(f.burnersTried.length, 1, err.message);
      assert.deepEqual(f.sleeps, []);
      assert.equal(outcome.refund.kind, "created");
    }
  });

  test("the event is cancelled while it waits: not minted, and the cancellation refunds it", async () => {
    const o: FakeOpts = { notSent: 1, onSleep: () => { o.cancellation = "cancelled"; } };
    const { f, outcome } = await run({}, o);
    assert.equal(f.burnersTried.length, 1);
    assert.equal(outcome.refund.kind, "queued-cancellation");
    assert.match(outcome.stoppedReason!, /cancelled/);
  });

  test("the payment is refunded while it waits: no ticket is issued", async () => {
    let refunded = false;
    const { f, outcome } = await run({}, { notSent: 1, onSleep: () => { refunded = true; }, refunded: () => refunded });
    assert.equal(f.burnersTried.length, 1);
    assert.equal(f.minted.length, 0);
    assert.match(outcome.stoppedReason!, /refunded before/);
    assert.equal(outcome.refund.kind, "refunded-elsewhere");
    assert.equal(f.calls.includes("createRefund"), false, "nothing is asked of Stripe");
    assert.deepEqual([f.pendingRefunds.length, f.autoRefunds.length], [0, 0], "and none is recorded as ours");
  });

  test("refunded while it waits, seated: its seats are let go", async () => {
    let refunded = false;
    const { f, outcome } = await run({}, { seated: {}, notSent: 1, onSleep: () => { refunded = true; }, refunded: () => refunded });
    assert.equal(outcome.refund.kind, "refunded-elsewhere");
    assert.deepEqual(f.settles.map((s) => s.outcome), ["not-minted"]);
  });

  test("a cancellation read that throws does not hide a refund", async () => {
    let waiting = false;
    const s = session();
    const f = fakeDeps({ notSent: 1, onSleep: () => { waiting = true; }, refunded: () => waiting });
    f.deps.cancellationGate = () => { if (waiting) throw new Error("store"); return "open"; };
    const outcome = await fulfilPaidSession(s, PAID_AT, f.deps);
    assertInvariant(outcome, s, f);
    assert.equal(f.minted.length, 0);
    assert.equal(outcome.refund.kind, "refunded-elsewhere");
  });

  test("the hourly cap: waited for when it lifts before the last try, refunded at once when it does not", async () => {
    const soon = await run({}, { notSent: 3, capLiftsMs: PAID_RETRY_MS - 1_000 });
    assert.deepEqual([soon.outcome.issued, soon.f.sleeps.length], [2, 3]);
    const late = await run({}, { notSent: 3, capLiftsMs: PAID_RETRY_MS });
    assert.deepEqual([late.outcome.stoppedReason, late.outcome.refund.kind, late.f.sleeps.length], ["the hourly cap", "created", 0]);
  });

  test("the time spent before the mint, and inside a try, counts against the bound", async () => {
    const s = session();
    const f = fakeDeps({ notSent: Infinity });
    let clock = 0;
    f.deps.now = () => clock;
    const { getEvent, batchClaimForOnChain, sleep } = f.deps;
    f.deps.getEvent = async (...a) => { clock += PAID_RETRY_MS - 60_000; return getEvent(...a); };
    f.deps.batchClaimForOnChain = async (...a) => { clock += 25_000; return batchClaimForOnChain(...a); };
    f.deps.sleep = async (ms) => { clock += ms; return sleep(ms); };
    const outcome = await fulfilPaidSession(s, PAID_AT, f.deps);
    assertInvariant(outcome, s, f);
    assert.equal(f.burnersTried.length, 3);
    assert.equal(outcome.refund.kind, "created");
  });

  test("a server that is stopping waits no longer, and starts no new try", async () => {
    const at = await run({}, { notSent: Infinity, stopping: () => true });
    assert.deepEqual(at.f.sleeps, []);
    let stopping = false;
    const during = await run({}, { notSent: Infinity, onSleep: () => { stopping = true; }, stopping: () => stopping });
    assert.equal(during.f.burnersTried.length, 1);
    assert.equal(during.f.sleeps.length, 1);
    assert.equal(during.outcome.refund.kind, "created");
  });

  test("a check that throws does not cost the buyer the ticket", async () => {
    const { outcome } = await run({}, { notSent: 1, refunded: () => { throw new Error("store"); } });
    assert.equal(outcome.issued, 2);
  });

  test("an order box that cannot be stored is stored again, then the tickets are minted", async () => {
    const { f, outcome } = await run({ orderRef: null }, { ...bare, storeThrows: 2 });
    assert.equal(outcome.issued, 2);
    assert.equal(f.refunds.length, 0);
    assert.equal(f.uploaded.length, 1);
    assert.equal(f.sleeps.length, 2);
  });

  test("the order box and the mint share one bound", async () => {
    const { f, outcome } = await run({ orderRef: null }, { ...bare, storeThrows: 5, notSent: Infinity });
    assert.equal(outcome.issued, 0);
    assert.ok(f.sleeps.reduce((a, b) => a + b, 0) < PAID_RETRY_MS);
  });
});
