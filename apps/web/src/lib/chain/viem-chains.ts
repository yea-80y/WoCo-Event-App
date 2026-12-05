/**
 * viem's chain objects (each with its Multicall3) for the chains the browser reads: the
 * public RPC table's. Named imports only - `await import("viem/chains")` pulls every chain
 * definition viem ships into the chunk (`kernel-account.ts`, `name-records.ts`). One map
 * for every reader: `read-rpc.ts` loads it lazily, the dashboard's order reader directly.
 */
import type { Chain } from "viem";
import { arbitrum, arbitrumSepolia, base, baseSepolia } from "viem/chains";

const VIEM_CHAINS: Readonly<Record<number, Chain>> = { 42161: arbitrum, 421614: arbitrumSepolia, 8453: base, 84532: baseSepolia };

/** viem's chain for `chainId`; null for a chain this build does not read. */
export function viemChainOf(chainId: number): Chain | null {
  return Object.prototype.hasOwnProperty.call(VIEM_CHAINS, chainId) ? VIEM_CHAINS[chainId]! : null;
}
