/**
 * How many tickets are left, read by the page from the chain itself, where they are sold and
 * counted: one call to a public endpoint, no server of ours. For showing only. Our server still
 * answers beside it, because only it knows of an event cancelled a moment ago and of tickets put
 * up for resale, and it alone decides what can be held and sold.
 */
import type { EventPageLedger, SeriesClaimStatus } from "@woco/shared";
import { multicall, staticCall, uintAt } from "@woco/shared/chain/multicall";
import { chainReadRpcUrls } from "../../chain/read-rpc.js";

/** `getEvent(bytes32)`: totalSupply, nextSlot, organiser, manifestRef, on every WoCoTicketLedger. */
const GET_EVENT = "0x8c172fa2";
const GET_EVENT_BYTES = 4 * 32;
const TIMEOUT_MS = 4_000;

/** Tickets left by ticket type. One that could not be read is not in it: unknown is never "sold out". */
export async function leftOnChain(
  series: readonly { seriesId: string; ledger: EventPageLedger }[],
  read: typeof multicall = multicall,
  urlsOf: (chainId: number) => string[] = (chainId) => chainReadRpcUrls(chainId),
): Promise<Record<string, number>> {
  const left: Record<string, number> = {};
  await Promise.all([...new Set(series.map((s) => s.ledger.chainId))].map(async (chainId) => {
    const here = series.filter((s) => s.ledger.chainId === chainId);
    const calls = here.map(({ ledger }) => ({ target: ledger.contract, data: staticCall(GET_EVENT, ledger.onChainEventId) }));
    for (const url of urlsOf(chainId)) {
      try {
        const answers = await read(url, calls, calls.map(() => GET_EVENT_BYTES), fetch, AbortSignal.timeout(TIMEOUT_MS));
        here.forEach(({ seriesId }, i) => {
          const a = answers[i];
          // No such event reads as all zeros.
          if (!a || uintAt(a, 0) === 0n) return;
          const n = uintAt(a, 0) - uintAt(a, 1);
          left[seriesId] = n > 0n ? Number(n) : 0;
        });
        return;
      } catch { /* the next endpoint */ }
    }
  }));
  return left;
}

/**
 * The smaller of the two answers; null while neither has come. `askedOf` is the onchain event the
 * page's own copy names: where the server counted on another, tickets sell there now, so its answer stands.
 */
export function ticketsLeft(status: SeriesClaimStatus | null, onChain: number | undefined, askedOf?: string): number | null {
  if (!status) return onChain ?? null;
  const moved = !!askedOf && !!status.onChainEventId && status.onChainEventId !== askedOf;
  return onChain === undefined || moved ? status.available : Math.min(status.available, onChain);
}
