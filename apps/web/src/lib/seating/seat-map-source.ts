/**
 * Where a buyer's seat map reads from, in the app and on organisers' websites
 * (docs/SEATING.md decision 6): our gateway for the manifest and plan (Etherna sends
 * no CORS), the ledger2 deployment on the ledger's chain through that chain's endpoints
 * (`lib/chain/read-rpc.ts`), our API for live holds.
 *
 * One load per series per page: the ticket card's thumbnail and the picker share it.
 */

import { ticketLedger2Address } from "@woco/shared/ticket/ledger2";
import type { SeatLedger } from "@woco/shared/seating/chain";
import type { SeriesSummary } from "@woco/shared";
import { LEDGER_CHAIN_ID, chainReadRpcUrls } from "../chain/read-rpc.js";
import { WOCO_GATEWAY_URL } from "../swarm/gateways.js";
import { swarmFetch } from "../swarm/own-node.js";

export interface SeatLedgerSource {
  ledger: SeatLedger;
  /** The chain's endpoints in order; the loader falls through them. */
  rpcUrls: string[];
}

/**
 * The ledger a seat read goes to and the endpoints it goes through, chosen by ONE chain (the
 * block source `seatBatch` puts first follows `ledger.chainId` too). Null when this build
 * has no ledger or no endpoint on that chain.
 */
export function seatLedgerSource(chainId: number = LEDGER_CHAIN_ID, ledgerOf: (chainId: number) => string | null = ticketLedger2Address): SeatLedgerSource | null {
  const address = ledgerOf(chainId);
  const rpcUrls = chainReadRpcUrls(chainId);
  return address && rpcUrls.length ? { ledger: { chainId, address }, rpcUrls } : null;
}

/** The series the map can be drawn for: seated, registered, with its manifest named. */
export function seatedSeriesReady(s: SeriesSummary): s is SeriesSummary & Required<Pick<SeriesSummary, "seating" | "onChainEventId" | "swarmManifestRef">> {
  return !!s.seating && !!s.onChainEventId && !!s.swarmManifestRef;
}

type Loaded = Awaited<ReturnType<typeof import("@woco/seatmap/load").loadSeatMap>>;
const loads = new Map<string, Promise<Loaded>>();

/**
 * The seat map for a series, loaded once per page (the renderer and loader are a
 * lazily loaded chunk: a general-admission page never downloads them). Never rejects:
 * a load that threw reads as "unavailable". A failed or refused load is forgotten, so
 * opening the map again tries again.
 */
export function seatMapFor(eventId: string, series: SeriesSummary, apiUrl: string, source: () => SeatLedgerSource | null = () => seatLedgerSource()): Promise<Loaded> {
  const key = `${eventId}\u0000${series.seriesId}`;
  let p = loads.get(key);
  if (!p) {
    p = (async (): Promise<Loaded> => {
      try {
        const src = source();
        if (!src || !seatedSeriesReady(series)) return { ok: false, problem: "not-seated" };
        const { loadSeatMap } = await import("@woco/seatmap/load");
        return await loadSeatMap(
          {
            eventId, seriesId: series.seriesId, onChainEventId: series.onChainEventId,
            swarmManifestRef: series.swarmManifestRef, seating: series.seating,
          },
          {
            fetch: swarmFetch, gatewayUrl: WOCO_GATEWAY_URL, rpcUrls: src.rpcUrls, apiUrl,
            chainId: src.ledger.chainId, ledger: src.ledger.address,
          },
        );
      } catch (e) {
        console.warn("[seats] the seat map could not be loaded:", e);
        return { ok: false, problem: "unavailable" };
      }
    })();
    loads.set(key, p);
    void p.then((r) => { if (!r.ok) loads.delete(key); });
  }
  return p;
}
