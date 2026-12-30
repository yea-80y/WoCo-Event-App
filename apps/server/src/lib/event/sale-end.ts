/**
 * May a sale start, by the end and the cancellation the CHAIN holds for the registration? Asked by
 * create-checkout before the charge: past its end the ledger refuses every mint, so every sale would be
 * charged and refunded (#294).
 *
 * Where a registration's terms can move, both are read fresh, never from the memo (#995). When that read
 * fails, the answer depends on the version (`saleNeedsKnownEnd` in `ledger-traits.ts`):
 *  - older ones let the sale go on, as they always have: the feed's own end was checked, and the server's
 *    cancellation record is the closed gate;
 *  - version 3 sells only on an end read before that is well ahead. It can only have moved LATER since, so
 *    it is safe to go by; with none, the buyer is asked to try again instead of being charged on a guess.
 */

import { ledgerTraits } from "@woco/shared/ticket/ledger-traits";
import type { EventContractTarget } from "../chain/event-contract.js";
import { chainFault } from "../chain/mint-proof.js";
import { chainEventEndMsAt, lastKnownChainEndMs } from "./end-date-guard.js";
import { ledger2SaleStatus } from "./ledger2-sale-status.js";

/** Paying and minting take minutes: a sale begun closer to the end than this is likely a refund. */
export const SALE_END_MARGIN_MS = 5 * 60_000;
/** The same, on an end this server could not read just now. About as long as a payment page lasts. */
export const REMEMBERED_END_MARGIN_MS = 30 * 60_000;

export type SaleEnd =
  | { kind: "open" }
  | { kind: "cancelled" }
  | { kind: "ended"; endMs: number }
  /** Not known, and this version does not sell on a guess. */
  | { kind: "unknown" };

export interface SaleEndDeps {
  status: typeof ledger2SaleStatus;
  endMs(contract: EventContractTarget, onChainEventId: string): Promise<number | null>;
  lastKnownEndMs: typeof lastKnownChainEndMs;
  now(): number;
}

const live: SaleEndDeps = {
  status: ledger2SaleStatus,
  endMs: (contract, id) => chainEventEndMsAt(contract, id),
  lastKnownEndMs: lastKnownChainEndMs,
  now: Date.now,
};

export async function readSaleEnd(contract: EventContractTarget, onChainEventId: string, deps: SaleEndDeps = live): Promise<SaleEnd> {
  const { termsMove, saleNeedsKnownEnd } = ledgerTraits(contract.version);
  let endMs: number | null;
  try {
    if (termsMove) {
      const status = await deps.status(contract, onChainEventId);
      if (status?.cancelled) return { kind: "cancelled" };
      endMs = status?.endMs ?? null;
    } else {
      endMs = await deps.endMs(contract, onChainEventId);
    }
  } catch (err) {
    console.warn("[sale-end] chain-end read failed:", chainFault(err));
    if (!saleNeedsKnownEnd) return { kind: "open" };
    const known = deps.lastKnownEndMs(contract, onChainEventId);
    return known !== undefined && deps.now() + REMEMBERED_END_MARGIN_MS < known ? { kind: "open" } : { kind: "unknown" };
  }
  if (endMs === null) return { kind: saleNeedsKnownEnd ? "unknown" : "open" };
  return deps.now() >= endMs - (saleNeedsKnownEnd ? SALE_END_MARGIN_MS : 0) ? { kind: "ended", endMs } : { kind: "open" };
}
