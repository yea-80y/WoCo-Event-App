/**
 * The ticket types as the editor holds them, before they become the series that publish
 * sends. Plain data, so an unfinished event can be kept and opened again with every choice.
 */
import { BUYER_FEE_DEFAULT_PCT, FEATURES, isTicketPrice, type Hex0x, type ObjectGate, type ObjectGateGroup, type PaymentChainId, type PaymentConfig } from "@woco/shared";
import type { PreparedTicket, PreparedWave } from "@woco/shared/event/event-link";
import { importedSaleBound } from "./date.js";
import { ALL_CURRENCIES, feeSettings, type Ccy } from "./payment-settings.js";
import type { ImportTier } from "./ImportUrlPanel.svelte";

export interface WaveItem {
  id: string;
  label: string;
  /** Decimal string (fiat), "" while the box is empty. Each stage of one ticket sells at its own price. */
  price: string;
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

export function newWave(totalSupply: number | null = 10, price = ""): WaveItem {
  return { id: crypto.randomUUID(), label: "", price, totalSupply, saleStart: "", saleEnd: "", showSaleWindow: false };
}

export function newTier(name = "General Admission"): TierGroup {
  return {
    id: crypto.randomUUID(),
    tierName: name,
    description: "",
    isPaid: !FEATURES.freeEventsAllowed,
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
    currency: ALL_CURRENCIES.find((c) => c === ccy) ?? "GBP",
    stripeEnabled: isPaid,
    waves: [{
      ...newWave(50, importedPaid ? priceStr : ""),
      saleStart: importedSaleBound(t.saleStart, "start"),
      saleEnd: importedSaleBound(t.saleEnd, "end"),
      showSaleWindow: Boolean(t.saleStart || t.saleEnd),
    }],
  };
}

/** A ticket type from an event link, its sale times already on this device's clock. The rest is our default. */
export function tierFromLink(t: PreparedTicket, currency: Ccy): TierGroup {
  const wave = (w: PreparedWave): WaveItem => ({
    ...newWave(w.quantity, w.price), label: w.name, saleStart: w.saleStart, saleEnd: w.saleEnd, showSaleWindow: !!(w.saleStart || w.saleEnd),
  });
  return { ...newTier(t.name), description: t.includes, isPaid: true, currency, waves: t.waves.map(wave) };
}

/** One ticket type as publish sends it: every wave is a ticket type of its own. */
export interface TicketSeries {
  seriesId: string;
  name: string;
  description: string;
  totalSupply: number;
  wave?: string;
  tierId?: string;
  saleStart?: string;
  saleEnd?: string;
  payment?: PaymentConfig;
  gate?: ObjectGate | ObjectGateGroup;
}

/** A price that can be charged has been typed. */
export const hasPrice = (wave: WaveItem): boolean => isTicketPrice(wave.price) && Number(wave.price) > 0;

/** Two stages with one label would go on sale under one name, at two prices. */
export function wavesAlike(tier: TierGroup): boolean {
  return new Set(tier.waves.map((w) => w.label.trim().toLowerCase())).size < tier.waves.length;
}

/** `recipient`: where crypto sales are paid, null while no wallet is connected. */
export function seriesFromTiers(tiers: readonly TierGroup[], recipient: string | null): TicketSeries[] {
  return tiers.flatMap((tier) => tier.waves.map((wave): TicketSeries => {
    // The only wave of a ticket is that ticket: its label is not on screen, so it is not used.
    const label = tier.waves.length > 1 ? wave.label.trim() : "";
    const name = tier.tierName.trim();
    return {
      seriesId: wave.id,
      // Still nameless when only its waves are named: publish waits for the ticket's own name.
      name: name && label ? `${name} — ${label}` : name,
      description: tier.description.trim(),
      totalSupply: wave.totalSupply ?? 0,
      ...(label ? { wave: label } : {}),
      // Resale of a sold-out wave waits for the others.
      tierId: tier.id,
      ...(wave.saleStart ? { saleStart: wave.saleStart } : {}),
      ...(wave.saleEnd ? { saleEnd: wave.saleEnd } : {}),
      ...(tier.gate ? { gate: tier.gate } : {}),
      ...(tier.isPaid && hasPrice(wave) ? {
        payment: {
          price: wave.price.trim(),
          currency: tier.currency,
          // Never used for a card sale. Publish is held while crypto is on with no wallet connected.
          recipientAddress: (recipient ?? "0x0") as Hex0x,
          acceptedChains: tier.cryptoEnabled ? tier.acceptedChains : [],
          escrow: tier.cryptoEnabled,
          cryptoEnabled: tier.cryptoEnabled,
          stripeEnabled: tier.stripeEnabled,
          ...feeSettings(tier),
        },
      } : {}),
    };
  }));
}
