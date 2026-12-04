/**
 * The public JSON-RPC endpoints the BROWSER reads each chain through: no key, open CORS.
 * One table for the app, the embed's seat frame and organisers' websites, so a chain is
 * added in one place. Every origin here must also be in the app's CSP `connect-src`
 * (`apps/web/vite-plugins/csp.ts`; a test holds them together). Organiser sites carry no
 * CSP; the seat frame's CSP names the one endpoint it uses (server `security-headers.ts`).
 *
 * Measured 2026-12-04 (CORS preflight from woco.eth.limo, `eth_chainId`, and the widest
 * `eth_getLogs` range each endpoint serves):
 *   mainnet.base.org        calls only: "request limit reached" to every eth_getLogs, even one block
 *   sepolia.base.org        eth_getLogs up to 200 blocks
 *   *.publicnode.com (Base) eth_getLogs up to 50,000 blocks (~28 hours of Base)
 *   others tried and left out: drpc (100 blocks free), 1rpc (50), tenderly (1,000),
 *   blastapi (10), llamarpc (525)
 * Arbitrum's endpoint serves the 10,000,000-block window every scan has always used.
 *
 * `logWindow` is the page a log scan uses on the chain; an endpoint is used for logs only
 * when its `logRange` covers it, so no page is sent where it would be refused.
 */
import { LOG_SCAN_WINDOW } from "./log-windows.js";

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
    rpcs: [{ url: "https://arb1.arbitrum.io/rpc", logRange: LOG_SCAN_WINDOW }],
    logWindow: LOG_SCAN_WINDOW,
  },
  421614: {
    name: "Arbitrum Sepolia",
    rpcs: [{ url: "https://sepolia-rollup.arbitrum.io/rpc", logRange: LOG_SCAN_WINDOW }],
    logWindow: LOG_SCAN_WINDOW,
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
