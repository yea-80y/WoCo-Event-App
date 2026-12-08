/**
 * What every screen that shows an account address says about its chain (owner decision 2026-12-08).
 *
 * The address is copyable, and the same address exists on every chain while the account lives on one. Pasted into
 * a wallet on another chain it pays an address nothing is deployed at, which whoever deploys there takes with the
 * account's FIRST owner key. So the chain is named beside the address, never only on hover. It follows the account
 * stack: Arbitrum One until the Base flip, Base after.
 */

import { ACCOUNT_CHAIN_ID } from "@woco/shared/account/stack";
import { chainName } from "@woco/shared/chain/public-rpc";

const CHAIN = chainName(ACCOUNT_CHAIN_ID);
if (!CHAIN) throw new Error(`no name for the account chain ${ACCOUNT_CHAIN_ID}`);

/** Shown beside the address. */
export const ADDRESS_CHAIN = `on ${CHAIN}`;

/** The hover text: the full address, and where funds may be sent. */
export function addressTitle(address: string): string {
  return `${address} - send funds on ${CHAIN} only`;
}
