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
