/**
 * A ticket email that failed is retried for up to two hours, with the codes it was
 * rendered with (email/retry-queue.ts). By then its tickets may have new codes, or its
 * order may be erased. Asked just before each retry, so nothing has to remember to
 * empty the queue. The failure stays on the organiser's list: only the retry is dropped.
 */

import { isOrderErased } from "../attendee-batch/ledger.js";
import type { EmailFailure } from "../email/failure-ledger.js";
import { getSale } from "../stripe/ticket-sales.js";
import { getMove, liveMoves } from "./store.js";

export function isStaleTicketEmail(row: Pick<EmailFailure, "ts" | "context">): boolean {
  const { stripeSessionId: sessionId, ticketMove, resentBy } = row.context ?? {};
  if (!sessionId) return false;
  const orderRef = getSale(sessionId)?.orderRef;
  if (orderRef && isOrderErased(orderRef)) return true;
  if (ticketMove) {
    const own = getMove(ticketMove);
    return !!own && (!!own.erased || liveMoves().some((m) => m.fromOwner === own.toOwner));
  }
  // A resend never overlaps a replacement, so its time tells which codes it carried. The
  // sale's own email can fail after a move began, and always carried the first ones.
  return liveMoves().some((m) => m.fromSession === sessionId && (!resentBy || Date.parse(m.createdAt) >= Date.parse(row.ts)));
}
