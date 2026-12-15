/**
 * The RPC every browser-side read of the name registry goes through.
 *
 * NEVER `VITE_ZERODEV_RPC`: that is the Kernel's bundler RPC on the Kernel's
 * chain, and pointing a registry read at it answers "nobody owns this" for names
 * that plainly exist. The endpoint is the names' chain's, from the one client
 * table (`lib/chain/read-rpc.ts`: the build's `VITE_CHAIN_RPC` for that chain
 * first, then the public ones); a chain with none throws here rather than
 * reading another chain's registry.
 *
 * The chain is the sub-ENS constant's, not the Kernel's. They were apart for a
 * release cycle, and reading from the Kernel's chain then queried a registry
 * where the holder owns nothing. The constant is now derived from the account
 * stack (Arbitrum One for the Kernel, Base for the Safe), checked in
 * `packages/shared/test/kernel/chain.test.ts`.
 */

import { SUB_ENS_DEFAULT_CHAIN_ID, type SubEnsChainId } from "@woco/shared";
import { chainReadRpcUrls } from "../chain/read-rpc.js";

export const SUB_ENS_CHAIN_ID: SubEnsChainId = SUB_ENS_DEFAULT_CHAIN_ID;

export function subEnsRpcUrl(chainId: number = SUB_ENS_CHAIN_ID): string {
  const url = chainReadRpcUrls(chainId)[0];
  if (!url) throw new Error(`No sub-ENS RPC for chain ${chainId}`);
  return url;
}
