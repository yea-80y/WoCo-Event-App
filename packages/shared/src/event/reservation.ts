/**
 * Seat holds: what every surface that takes a hold must agree on.
 * The server's reservation store, the app, the embed and the seat map all import it.
 */

/** Most tickets one hold (and one checkout) may cover. Matches Stripe checkout's cap. */
export const RESERVATION_MAX_QTY = 10;

/**
 * A hold refused because the server cannot read the ticket supply right now (503).
 * Not "sold out": the buyer is told to try again, and a client must NOT go on to
 * pay without a hold - checkout would charge for supply nobody could count.
 */
export const SUPPLY_UNKNOWN = "SUPPLY_UNKNOWN" as const;
