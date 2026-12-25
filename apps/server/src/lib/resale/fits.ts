/** Whether a ticket put up for resale is one an order asks for. One test for the stock shown (stock.ts) and the order's claim (match.ts). */

import { contractKey, type EventContractTarget } from "../chain/event-contract.js";
import type { TicketSale } from "../stripe/ticket-sales.js";
import type { ResaleListing } from "./store.js";

/** The ticket an order is for, and how it is paid. */
export interface Wanted {
  eventId: string;
  seriesId: string;
  onChainEventId: string;
  contract: EventContractTarget;
  /** The Stripe account paid. */
  account: string;
  unitPriceMinor: number;
  currency: string;
}

/** One sale record holds the tickets of one onchain event, and pays from one Stripe account. */
export function fits(l: ResaleListing, w: Wanted, theirs: TicketSale | undefined): boolean {
  return (
    l.eventId === w.eventId && l.seriesId === w.seriesId &&
    l.unitPriceMinor === w.unitPriceMinor && l.currency.toLowerCase() === w.currency.toLowerCase() &&
    !!theirs && theirs.onChainEventId === w.onChainEventId.toLowerCase() && theirs.contract === contractKey(w.contract) && theirs.connectedAccountId === w.account
  );
}

/** A buyer's hold: when it was given, and whether it counted on tickets put up for resale. */
export interface Hold {
  at: number;
  onReturns: boolean;
}

/** One coming down is only for those who held before it began to. */
export const heldBeforeWinding = (l: ResaleListing, at: number): boolean => !l.winding || at <= Date.parse(l.winding.at);

/** Those this hold may count on: once resale is over, only if it counted on them while it was not. */
export const forHold = (w: { newBuyers: boolean }, listed: ResaleListing[], h: Hold): ResaleListing[] =>
  w.newBuyers || h.onReturns ? listed.filter((l) => heldBeforeWinding(l, h.at)) : [];

/** Those a buyer who holds nothing yet may count on. */
export const forNewBuyers = (w: { newBuyers: boolean }, listed: ResaleListing[]): ResaleListing[] => (w.newBuyers ? listed.filter((l) => !l.winding) : []);
