/**
 * The live reads behind `browser-orders.ts` (#965): the ticket ledger through a
 * public RPC, in multicall batches, and sealed orders from our gateway.
 *
 * Sealed orders are fetched with `cache: "no-store"`: the gateway sends them with
 * no Cache-Control and an ETag, so a browser would otherwise keep a copy on disk
 * that outlives an erasure (#546). The ledger is read on the chain the server names
 * for it, through that chain's endpoint (`lib/chain/read-rpc.ts`).
 */
import type { Chain } from "viem";
import { arbitrum, arbitrumSepolia, base, baseSepolia } from "viem/chains";
import { chainReadRpcUrls } from "../../chain/read-rpc.js";
import type { OrdersSeriesLedger, OrdersStatus } from "@woco/shared";
import { startModuleWorker } from "@woco/shared/web/module-worker";
import { authPost } from "../../api/client.js";
import { buildEnv } from "../../build-env.js";
import { WOCO_GATEWAY_URL } from "../../swarm/gateways.js";
import type { BrowserOrdersDeps, SlotRead } from "./browser-orders.js";
import { BundleVerifier, type VerifierPort } from "./bundle-verifier.js";
import bundleVerifyWorkerUrl from "./bundle-verify.worker.ts?worker&url";
import type { DetailQueueDeps, FetchResult } from "./detail-queue.js";
import { gatewayOrderFetcher, readBudget, retryAfterMs } from "./gateway-fetcher.js";
import { MAX_BOX_BYTES, boxFromBytes } from "./order-box.js";
import type { OpenerPort } from "./order-opener.js";
// The URL only: the worker's code (and the X-Wing code it loads) stays in its own bundle.
import orderOpenerWorkerUrl from "./order-opener.worker.ts?worker&url";

const VIEM_CHAINS: Record<number, Chain> = { 42161: arbitrum, 421614: arbitrumSepolia, 8453: base, 84532: baseSepolia };

/** The ledger's chain and the endpoint it is read through; null when this build has either missing. */
export function ledgerChain(chainId: number): { chain: Chain; rpc: string } | null {
  const chain = Object.prototype.hasOwnProperty.call(VIEM_CHAINS, chainId) ? VIEM_CHAINS[chainId]! : null;
  const rpc = chainReadRpcUrls(chainId)[0];
  return chain && rpc ? { chain, rpc } : null;
}

/** The ticket ledger (both versions share these reads), on a chain we have an RPC for. */
export function canReadLedger(ledger: OrdersSeriesLedger): boolean {
  return (ledger.version === "ledger" || ledger.version === "ledger2") && ledgerChain(ledger.chainId) !== null;
}

const LEDGER_ABI = [
  {
    type: "function",
    name: "getEvent",
    stateMutability: "view",
    inputs: [{ name: "eventId", type: "bytes32" }],
    outputs: [
      { name: "totalSupply", type: "uint64" },
      { name: "nextSlot", type: "uint64" },
      { name: "organiser", type: "address" },
      { name: "manifestRef", type: "bytes32" },
    ],
  },
  {
    type: "function",
    name: "getSlotData",
    stateMutability: "view",
    inputs: [
      { name: "eventId", type: "bytes32" },
      { name: "slot", type: "uint256" },
    ],
    outputs: [
      { name: "holder", type: "address" },
      { name: "claimer", type: "address" },
      { name: "orderRef", type: "bytes32" },
    ],
  },
] as const;

/**
 * Slot reads per eth_call: ~4 calls for 1,000 tickets. Every multicall passes
 * `batchSize: 0`: viem otherwise splits at 1,024 bytes (~6 slot reads), which
 * would be ~160 calls against a rate-limited public RPC.
 */
const MULTICALL_CHUNK = 250;

const clients = new Map<number, Promise<import("viem").PublicClient>>();
function clientFor(chainId: number): Promise<import("viem").PublicClient> {
  let c = clients.get(chainId);
  if (!c) {
    const conf = ledgerChain(chainId);
    if (!conf) throw new Error(`no RPC for chain ${chainId}`);
    c = import("viem").then(({ createPublicClient, http }) =>
      createPublicClient({ chain: conf.chain, transport: http(conf.rpc, { timeout: 20_000 }) }) as import("viem").PublicClient,
    );
    clients.set(chainId, c);
  }
  return c;
}

async function nextSlots(ledgers: OrdersSeriesLedger[]): Promise<number[]> {
  const out = new Array<number>(ledgers.length);
  for (const chainId of new Set(ledgers.map((l) => l.chainId))) {
    const idx = ledgers.flatMap((l, i) => (l.chainId === chainId ? [i] : []));
    const client = await clientFor(chainId);
    // allowFailure false: a count we cannot read throws, never reads as zero sales.
    const results = await client.multicall({
      batchSize: 0,
      allowFailure: false,
      contracts: idx.map((i) => ({
        address: ledgers[i].contract as `0x${string}`,
        abi: LEDGER_ABI,
        functionName: "getEvent" as const,
        args: [ledgers[i].onChainEventId as `0x${string}`],
      })),
    });
    idx.forEach((i, k) => (out[i] = Number((results[k] as readonly [bigint, bigint, string, string])[1])));
  }
  return out;
}

/** Multicalls in flight at once: 20,000 slots = 80 calls, ~17 s one after another (measured ~217 ms each). */
const MULTICALL_PARALLEL = 3;

async function slots(ledger: OrdersSeriesLedger, from: number, to: number): Promise<Array<SlotRead | null>> {
  const client = await clientFor(ledger.chainId);
  const starts: number[] = [];
  for (let start = from; start < to; start += MULTICALL_CHUNK) starts.push(start);
  const chunks = new Array<Array<SlotRead | null>>(starts.length);
  let next = 0;
  const readChunk = async (start: number): Promise<Array<SlotRead | null>> => {
    const end = Math.min(to, start + MULTICALL_CHUNK);
    // A failed call is null (read again next time); a failed batch throws.
    const results = await client.multicall({
      batchSize: 0,
      allowFailure: true,
      contracts: Array.from({ length: end - start }, (_, k) => ({
        address: ledger.contract as `0x${string}`,
        abi: LEDGER_ABI,
        functionName: "getSlotData" as const,
        args: [ledger.onChainEventId as `0x${string}`, BigInt(start + k)] as const,
      })),
    });
    return results.map((r) => {
      if (r.status !== "success") return null;
      const [holder, , orderRef] = r.result as readonly [string, string, string];
      return { owner: holder.toLowerCase(), orderRef };
    });
  };
  await Promise.all(
    Array.from({ length: Math.min(MULTICALL_PARALLEL, starts.length) }, async () => {
      while (next < starts.length) {
        const i = next++;
        chunks[i] = await readChunk(starts[i]);
      }
    }),
  );
  return chunks.flat();
}

/**
 * One sealed order from our gateway, and why not when it is not there. A 403 is
 * retried, never final: the erasure answer already said this root is not erased,
 * so a refusal is the gateway's list lagging the store, which the server's
 * reconcile repairs (order-gateway.ts).
 */
export async function fetchOrderBox(root: string, gateway: string = gatewayBase()): Promise<FetchResult> {
  let resp: Response;
  try {
    resp = await fetch(`${gateway}/bytes/${root}`, { cache: "no-store", signal: AbortSignal.timeout(20_000) });
  } catch {
    return { kind: "unavailable" };
  }
  const budget = readBudget(resp.headers);
  if (resp.status === 429) {
    const wait = retryAfterMs(resp.headers, Date.now()) ?? budget?.resetMs;
    return { kind: "limited", ...(wait !== undefined ? { retryAfterMs: wait } : {}), budget };
  }
  if (resp.status === 404) return { kind: "missing", budget };
  if (!resp.ok) return { kind: "unavailable", budget };
  if (Number(resp.headers.get("content-length")) > MAX_BOX_BYTES) return { kind: "unreadable", budget };
  let bytes: Uint8Array;
  try {
    bytes = new Uint8Array(await resp.arrayBuffer());
  } catch {
    return { kind: "unavailable", budget };
  }
  // The exact bytes must hash to the root they were asked for (order-box.ts).
  return { ...boxFromBytes(root, bytes), budget };
}

function gatewayBase(): string {
  return buildEnv(() => import.meta.env.VITE_GATEWAY_URL as string | undefined) || WOCO_GATEWAY_URL;
}

/**
 * Bundles are checked in a key-free worker (bundle-verifier.ts), or on the page where
 * there are no workers. One per dashboard; `dispose()` it when the page goes.
 * Workers start through `startModuleWorker`, so they run on woco.eth.limo too (#1087).
 */
export function liveBundleVerifier(): BundleVerifier {
  return new BundleVerifier(() => {
    if (typeof Worker === "undefined") throw new Error("no workers");
    return startModuleWorker(bundleVerifyWorkerUrl) as unknown as VerifierPort;
  });
}

/** One order-opening worker (order-opener.ts): the dashboard's pool and the audience sync's. */
export function liveOrderOpenerWorker(): OpenerPort {
  return startModuleWorker(orderOpenerWorkerUrl) as unknown as OpenerPort;
}

/**
 * The queue's reads from our gateway: bundles where it has them, one at a time where
 * not (gateway-fetcher.ts). A single read is checked on the page: it is the rare path,
 * ~1 ms per box (Fable consult 2026-11-03 Q4).
 */
export function liveGatewayFetcher(verifier: BundleVerifier): Pick<DetailQueueDeps, "fetchBatch" | "maxBatch"> {
  const gateway = gatewayBase();
  return gatewayOrderFetcher({
    gateway,
    fetchImpl: (input, init) => fetch(input, init),
    fetchOne: (root) => fetchOrderBox(root, gateway),
    parse: (roots, body) => verifier.parse(roots, body),
  });
}

export function liveBrowserOrdersDeps(eventId: string): BrowserOrdersDeps {
  return {
    async status(roots, opts) {
      const resp = await authPost<OrdersStatus>(`/api/events/${eventId}/orders/status`, { roots }, undefined, opts);
      if (!resp.ok || !resp.data) throw new Error(resp.error || "Could not read the orders' status");
      return resp.data;
    },
    nextSlots,
    slots,
  };
}
