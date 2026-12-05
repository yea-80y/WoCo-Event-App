/**
 * The ledger the seat frame reads and the endpoints it reads it through, from ONE chain:
 * the ledger's chain (`LEDGER_CHAIN_ID`, which moves with the accounts in 5c/5d). The
 * endpoints are that chain's public ones in order (`@woco/shared/chain/public-rpc`); the
 * loader falls through them, and the frame's CSP (server `SEATMAP_FRAME_CSP`) names each
 * one's origin (a test on each side).
 */
import { publicCallRpcs } from "@woco/shared/chain/public-rpc";
import { LEDGER_CHAIN_ID, ticketLedger2Address } from "@woco/shared/ticket/ledger2";

export function seatFrameLedgerSource(chainId: number = LEDGER_CHAIN_ID): { chainId: number; ledger: string; rpcUrls: string[] } | null {
  const ledger = ticketLedger2Address(chainId);
  const rpcUrls = seatFrameRpcUrls(chainId);
  return ledger && rpcUrls.length ? { chainId, ledger, rpcUrls } : null;
}

/** The endpoints the frame reads `chainId` through, in order; empty for a chain the table lacks. */
export function seatFrameRpcUrls(chainId: number = LEDGER_CHAIN_ID): string[] {
  return publicCallRpcs(chainId);
}
