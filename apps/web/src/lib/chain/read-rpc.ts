/**
 * Where the browser reads a chain. The chain decides the endpoint and nothing else does:
 * the build's own RPC for it first (`VITE_CHAIN_RPC`, `rpc-override.ts`), then the public
 * ones (`@woco/shared/chain/public-rpc`). Every read of the ticket ledger, the seat map
 * and the name registry picks its chain first and its endpoint from here, so a read can
 * never go to one chain's RPC for another chain's contract.
 */
import { KERNEL_CHAIN_ID } from "@woco/shared/kernel/chain";
import { LOG_SCAN_WINDOW } from "@woco/shared/chain/log-windows";
import { publicCallRpcs, publicLogRpcs } from "@woco/shared/chain/public-rpc";
import type { Chain } from "viem";
import { buildEnv } from "../build-env.js";
import { parseChainRpcOverride } from "./rpc-override.js";

export { LEDGER_CHAIN_ID } from "@woco/shared/ticket/ledger2";

function buildOverrides(): Map<number, string> {
  try {
    return parseChainRpcOverride(buildEnv(() => import.meta.env.VITE_CHAIN_RPC as string | undefined));
  } catch {
    // Every build config parses the value and stops on a malformed one (app, websites, event
    // pages); a dev server and the test runner do not stop, so a bad value reads as none here.
    return new Map();
  }
}

/** Endpoints for calls on `chainId`, in order; empty when this build has none for it. */
export function chainReadRpcUrls(chainId: number, overrides: ReadonlyMap<number, string> = buildOverrides()): string[] {
  const own = overrides.get(chainId);
  return [...new Set([...(own ? [own] : []), ...publicCallRpcs(chainId)])];
}

/**
 * The page a log scan uses on `chainId` and the endpoints for it, in order; null for a chain
 * not in the table. The override is asked for the same page: one that refuses it falls
 * through to the public endpoints, page by page.
 */
export function chainLogRpcs(chainId: number, overrides: ReadonlyMap<number, string> = buildOverrides()): { window: number; urls: string[] } | null {
  const pub = publicLogRpcs(chainId);
  if (!pub) return null;
  const own = overrides.get(chainId);
  return { window: pub.window, urls: [...new Set([...(own ? [own] : []), ...pub.urls])] };
}

/**
 * The endpoints an organiser's own reads use (their events, seat moves, terms). On the
 * Kernel's chain these are the owner scan's (the Kernel RPC first) at the window they always
 * used; elsewhere the chain's. The Kernel branch goes with the Kernel (5e).
 */
export async function organiserChainRpcs(
  chainId: number,
  kernelUrls: () => Promise<string[]> = async () => (await import("../auth/owned-accounts-scan.js")).ownerScanRpcUrls(),
): Promise<{ call: string[]; logs: { window: number; urls: string[] } | null }> {
  if (chainId === KERNEL_CHAIN_ID) {
    const urls = await kernelUrls();
    return { call: urls, logs: { window: LOG_SCAN_WINDOW, urls } };
  }
  return { call: chainReadRpcUrls(chainId), logs: chainLogRpcs(chainId) };
}

/** viem's chain object for `chainId` (its Multicall3 included); refused for a chain the table lacks. */
export async function viemChain(chainId: number): Promise<Chain> {
  const c = (await import("./viem-chains.js")).viemChainOf(chainId);
  if (!c) throw new Error(`no chain ${chainId} in this build`);
  return c;
}
