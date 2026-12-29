/**
 * The ticket types as the editor holds them, before they become the series that publish
 * sends. Plain data, so an unfinished event can be kept and opened again with every choice.
 */
import { BUYER_FEE_DEFAULT_PCT, FEATURES, type ObjectGate, type ObjectGateGroup, type PaymentChainId } from "@woco/shared";
import type { PreparedTicket } from "@woco/shared/event/event-link";
import { importedSaleBound } from "./date.js";
import { ALL_CURRENCIES, type Ccy } from "./payment-settings.js";
import type { ImportTier } from "./ImportUrlPanel.svelte";

export interface WaveItem {
  id: string;
  label: string;
  /** Null = the box is empty: nobody has said how many. */
  totalSupply: number | null;
  saleStart: string;
  saleEnd: string;
  showSaleWindow: boolean;
}

export interface TierGroup {
  id: string;
  tierName: string;
  description: string;
  waves: WaveItem[];
  /** Whether this tier is a paid ticket */
  isPaid: boolean;
  /** Price as decimal string (fiat) */
  price: string;
  /** Fiat currency for pricing */
  currency: Ccy;
  /** Accept crypto payments (ETH/USDC, converted from fiat at claim time) */
  cryptoEnabled: boolean;
  /** Accepted chains for crypto */
  acceptedChains: PaymentChainId[];
  /** Accept Stripe card payments */
  stripeEnabled: boolean;
  /** Pass processing fees to the buyer (default: true) */
  feePassedToCustomer: boolean;
  /** Organiser-set buyer-pays fee % (≥ BUYER_FEE_FLOOR_PCT). Default BUYER_FEE_DEFAULT_PCT. */
  buyerFeePercent: number;
  /** "Buyer pays fees": a booking fee that covers the fees, instead of a % (only with feePassedToCustomer). */
  coverFees: boolean;
  /** Optional object-holdings gate — applies to every wave in this tier. */
  gate?: ObjectGate | ObjectGateGroup;
}

export function newWave(totalSupply: number | null = 10): WaveItem {
  return { id: crypto.randomUUID(), label: "", totalSupply, saleStart: "", saleEnd: "", showSaleWindow: false };
}

export function newTier(name = "General Admission"): TierGroup {
  return {
    id: crypto.randomUUID(),
    tierName: name,
    description: "",
    isPaid: !FEATURES.freeEventsAllowed,
    price: "",
    currency: "GBP",
    cryptoEnabled: false,
    acceptedChains: [8453] as PaymentChainId[],
    stripeEnabled: true,
    feePassedToCustomer: true,
    buyerFeePercent: BUYER_FEE_DEFAULT_PCT,
    coverFees: false,
    waves: [newWave()],
  };
}

/** A ticket type read off another ticket site's page (Skiddle/Fatsoma/Eventbrite). */
export function tierFromImport(t: ImportTier): TierGroup {
  const priceStr = (t.price ?? "").trim();
  const priceNum = parseFloat(priceStr);
  // When free events aren't allowed, importer rows with no/zero price still
  // start as paid (empty price field) so the organiser sets one before publish.
  const importedPaid = !Number.isNaN(priceNum) && priceNum > 0;
  const isPaid = !FEATURES.freeEventsAllowed || importedPaid;
  const ccy = (t.currency ?? "GBP").toUpperCase();
  return {
    ...newTier(t.name?.trim() || "General Admission"),
    isPaid,
    price: importedPaid ? priceStr : "",
    currency: ALL_CURRENCIES.find((c) => c === ccy) ?? "GBP",
    stripeEnabled: isPaid,
    waves: [{
      ...newWave(50),
      saleStart: importedSaleBound(t.saleStart, "start"),
      saleEnd: importedSaleBound(t.saleEnd, "end"),
      showSaleWindow: Boolean(t.saleStart || t.saleEnd),
    }],
  };
}

/** A ticket type from an event link. Only name, price and number: everything else is our default. */
export function tierFromLink(t: PreparedTicket, currency: Ccy): TierGroup {
  return { ...newTier(t.name), isPaid: true, price: t.price, currency, waves: [newWave(t.quantity)] };
}
