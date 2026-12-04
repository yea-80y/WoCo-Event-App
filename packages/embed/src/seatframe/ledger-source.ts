/**
 * The ledger the seat frame reads and the one endpoint it reads it through, from ONE chain:
 * the accounts' chain, where the ledger is (it moves with them in 5c/5d). The endpoint is
 * that chain's first public one (`@woco/shared/chain/public-rpc`), and the frame's CSP
 * (server `SEATMAP_FRAME_CSP`) allows exactly that endpoint's origin (a test on each side).
 */
import { ACCOUNT_CHAIN_ID } from "@woco/shared/account/stack";
import { publicCallRpcs } from "@woco/shared/chain/public-rpc";
import { ticketLedger2Address } from "@woco/shared/ticket/ledger2";

export function seatFrameLedgerSource(chainId: number = ACCOUNT_CHAIN_ID): { chainId: number; ledger: string; rpcUrl: string } | null {
  const ledger = ticketLedger2Address(chainId);
  const rpcUrl = seatFrameRpcUrl(chainId);
  return ledger && rpcUrl ? { chainId, ledger, rpcUrl } : null;
}

/** The one endpoint the frame reads `chainId` through, or null. */
export function seatFrameRpcUrl(chainId: number = ACCOUNT_CHAIN_ID): string | null {
  return publicCallRpcs(chainId)[0] ?? null;
}
