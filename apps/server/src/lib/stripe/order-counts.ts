/**
 * How many of an order's tickets are minted, and how many go back as money. One place, because
 * a ticket counted twice is paid for twice and one counted nowhere is charged for nothing.
 *
 * `resold`: tickets the order takes from somebody selling theirs. They are never minted, and
 * whether they arrive or are refunded is decided on their own record.
 */
export interface OrderCounts {
  toMint: number;
  /** Neither minted nor resold: the order's own refund. */
  unfilled: number;
  /** The order got nothing at all: the whole charge goes back. */
  empty: boolean;
}

export function orderCounts(quantity: number, resold: number, minted: number): OrderCounts {
  return { toMint: quantity - resold, unfilled: quantity - resold - minted, empty: resold + minted === 0 };
}

/**
 * What `n` tickets of an order cost, booking fee included. Rounded UP, so the parts of an
 * order never leave a penny over that a cancellation would then refund with an email.
 */
export function ticketsShare(charged: number, quantity: number, n: number): number {
  if (n <= 0 || quantity <= 0) return 0;
  return Math.min(charged, Math.ceil((charged * n) / quantity));
}

/**
 * What the ticket at `position` (from 0) of an order cost. The parts add up to the charge
 * exactly and none is below the ticket's price, so refunds of different tickets can never
 * between them ask for more than was paid, in whichever order they are made.
 */
export const positionShare = (charged: number, quantity: number, position: number): number =>
  ticketsShare(charged, quantity, position + 1) - ticketsShare(charged, quantity, position);

/**
 * The order's own refund when some of its tickets are resold ones (at `resoldAt`), each with
 * its share on its own record: the shares of the positions nobody filled.
 */
export function unfilledShare(charged: number, quantity: number, resoldAt: readonly number[], minted: number): number {
  const mine = Array.from({ length: quantity }, (_, i) => i).filter((i) => !resoldAt.includes(i));
  return mine.slice(minted).reduce((n, i) => n + positionShare(charged, quantity, i), 0);
}
