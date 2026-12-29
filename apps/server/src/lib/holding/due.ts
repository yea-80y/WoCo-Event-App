/**
 * The chain reads behind each receipt record's own clock (`sweepHoldingsDue`, spec
 * 13a item 4). The end is read for the record's OWN chain, ledger and on-chain event:
 * what its receipts are signed over. The registration record only supplies the
 * contract version; when it is missing or names another contract (a lost or re-pointed
 * `onchain-events.json` entry), the shared table names it, else it is ledger2, the only
 * one receipts have been issued on (`planHolding`) - so such a record is still deleted on
 * time, never kept for good.
 */

import { ticketLedger2Deployment } from "@woco/shared/ticket/ledger2";
import { chainTimeMs, contractKey } from "../chain/event-contract.js";
import { chainEventEndMsAt } from "../event/end-date-guard.js";
import { registrationContractFor } from "../event/onchain-registry.js";
import { sweepHoldingsDue, type HoldingDueDeps } from "./store.js";

export const liveHoldingDueDeps: HoldingDueDeps = {
  chainEnd: async (r) => {
    const own = { chainId: r.issued.chainId, address: r.issued.ledger.toLowerCase() };
    const reg = registrationContractFor(r.eventId, r.seriesId);
    const shared = ticketLedger2Deployment(own.chainId);
    const version = reg && contractKey(reg) === contractKey({ ...own, version: reg.version })
      ? reg.version
      : shared?.address === own.address ? shared.version : "ledger2";
    return chainEventEndMsAt({ ...own, version }, r.issued.onChainEventId);
  },
  chainNow: chainTimeMs,
  now: () => Date.now(),
};

export function runHoldingDueSweep(): Promise<{ removed: number; endUnknown: number }> {
  return sweepHoldingsDue(liveHoldingDueDeps);
}
