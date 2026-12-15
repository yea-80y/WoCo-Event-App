/**
 * The public JSON-RPC endpoints the BROWSER reads each chain through: no key, open CORS.
 * One table for the app, the embed's seat frame and organisers' websites, so a chain is
 * added in one place. Every origin here must also be in the app's CSP `connect-src`
 * (`apps/web/vite-plugins/csp.ts`; a test holds them together). Organiser sites carry no
 * CSP; the seat frame's CSP names each endpoint of its chain (server `security-headers.ts`).
 *
 * Measured 2026-12-04/05 (CORS preflight from woco.eth.limo, `eth_chainId`, the widest
 * `eth_getLogs` range each endpoint serves, and how far back it serves logs). Base makes a
 * block every 0.2 s (100,000 blocks = 20,000 s by their timestamps):
 *   mainnet.base.org        calls only: "request limit reached" to every eth_getLogs, even one
 *                           block; 25 requests a second per IP (a burst of 40 got 15 x HTTP 429)
 *   sepolia.base.org        eth_getLogs up to 200 blocks
 *   *.publicnode.com (Base) eth_getLogs up to 50,000 blocks (~2.8 hours of Base), and only
 *                           ~13.5M blocks back (~31 days): older ranges are refused ("Archive
 *                           requests require a personal token"; Base Sepolia's "pruned history").
 *                           A scan from a deploy block older than that can never complete here.
 *   others tried and left out: drpc (100 blocks free), 1rpc (50), tenderly (1,000),
 *   blastapi (10), llamarpc (525)
 * Arbitrum's endpoint serves the 10,000,000-block window every scan has always used.
 *
 * `logWindow` is the page a log scan uses on the chain; an endpoint is used for logs only
 * when its `logRange` covers it, so no page is sent where it would be refused.
 *
 * No imports: the web build's configs load this in Node at config time (through
 * `apps/web/src/lib/chain/rpc-override.ts`), where a `.js` specifier does not reach a `.ts`
 * file. Node only strips types there, so nothing that needs compiling either (enum,
 * namespace, parameter properties). Arbitrum's window is `LOG_SCAN_WINDOW` (`log-windows.ts`), written out; a test holds them equal.
 */
const ARBITRUM_LOG_WINDOW = 10_000_000;

export interface PublicRpc {
  readonly url: string;
  /** The widest eth_getLogs range it serves; null = it serves no eth_getLogs. */
  readonly logRange: number | null;
}

export interface PublicRpcChain {
  readonly name: string;
  /** In the order to try them. */
  readonly rpcs: readonly PublicRpc[];
  readonly logWindow: number;
}

export const PUBLIC_RPCS: Readonly<Record<number, PublicRpcChain>> = {
  42161: {
    name: "Arbitrum One",
    rpcs: [{ url: "https://arb1.arbitrum.io/rpc", logRange: ARBITRUM_LOG_WINDOW }],
    logWindow: ARBITRUM_LOG_WINDOW,
  },
  421614: {
    name: "Arbitrum Sepolia",
    rpcs: [{ url: "https://sepolia-rollup.arbitrum.io/rpc", logRange: ARBITRUM_LOG_WINDOW }],
    logWindow: ARBITRUM_LOG_WINDOW,
  },
  8453: {
    name: "Base",
    rpcs: [
      { url: "https://mainnet.base.org", logRange: null },
      { url: "https://base-rpc.publicnode.com", logRange: 50_000 },
    ],
    logWindow: 50_000,
  },
  84532: {
    name: "Base Sepolia",
    rpcs: [
      { url: "https://sepolia.base.org", logRange: 200 },
      { url: "https://base-sepolia-rpc.publicnode.com", logRange: 50_000 },
    ],
    logWindow: 50_000,
  },
};

const chainOf = (chainId: number): PublicRpcChain | null =>
  Object.prototype.hasOwnProperty.call(PUBLIC_RPCS, chainId) ? PUBLIC_RPCS[chainId]! : null;

/** Endpoints for `eth_call` / `eth_blockNumber` on `chainId`, in order. Empty for a chain not in the table. */
export function publicCallRpcs(chainId: number): string[] {
  return chainOf(chainId)?.rpcs.map((r) => r.url) ?? [];
}

/** The page a log scan uses on `chainId` and the endpoints that serve it, in order; null for a chain not in the table. */
export function publicLogRpcs(chainId: number): { window: number; urls: string[] } | null {
  const c = chainOf(chainId);
  if (!c) return null;
  return { window: c.logWindow, urls: c.rpcs.filter((r) => r.logRange !== null && r.logRange >= c.logWindow).map((r) => r.url) };
}

/** The chain's name for copy ("Base"); null for a chain not in the table. */
export function chainName(chainId: number): string | null {
  return chainOf(chainId)?.name ?? null;
}

/** Every endpoint's origin, each once: what a CSP must allow. */
export function publicRpcOrigins(): string[] {
  return [...new Set(Object.values(PUBLIC_RPCS).flatMap((c) => c.rpcs.map((r) => new URL(r.url).origin)))];
}
