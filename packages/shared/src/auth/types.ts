import type { AuthErrorCode } from "../types.js";
import type { SessionRank } from "./device-grant.js";

export type AuthKind = "web3" | "passkey" | "web3auth" | "coinbase" | "zupass" | "none";

/** Callback that signs EIP-712 typed data — used by session delegation + identity seed */
export type EIP712Signer = (
  domain: Record<string, unknown>,
  types: Record<string, Array<{ name: string; type: string }>>,
  value: Record<string, unknown>,
) => Promise<string>;

/** Info shown to users before signing (local account confirmation dialog) */
export interface SigningRequestInfo {
  action: string;
  domainName: string;
  fields: Array<{ label: string; value: string }>;
}

/** EIP-712 session delegation message (signed by primary wallet) */
export interface SessionDelegationMessage {
  host: string;
  parent: string;
  session: string;
  purpose: string;
  nonce: string;
  issuedAt: string;
  expiresAt: string;
  sessionProof: string;
  clientCodeHash: string;
  statement: string;
}

/** Session delegation bundle: message + parent's EIP-712 signature */
export interface SessionDelegation {
  message: SessionDelegationMessage;
  parentSig: string;
}

/** EIP-712 identity seed derivation message (deterministic, fixed nonce) */
export interface IdentitySeedMessage {
  purpose: string;
  address: string;
  nonce: string;
}

/** Encrypted JSON blob (AES-GCM) */
export interface EncryptedBlob {
  iv: string;
  ct: string;
}

/** Result of verifying a session delegation on the backend */
export interface VerifyDelegationResult {
  valid: boolean;
  parentAddress?: string;
  sessionAddress?: string;
  /** Set on success: "device" when a key the owner granted signed the delegation (#746). */
  rank?: SessionRank;
  /**
   * Set on success: what the parent IS, as the signature proved it. "eoa" = a plain
   * wallet signed for itself; "kernel" = a key that owns (or was granted by the
   * owner of) a WoCo smart account - passkey and email logins alike, which the
   * server cannot tell apart; "safe" = an OWNER of a WoCo Safe account (Phase 5: every
   * passkey is an owner, a device record never admits); "smart-wallet" = ERC-1271/6492.
   */
  parentKind?: "eoa" | "kernel" | "safe" | "smart-wallet";
  /**
   * Set on success when a key signed the delegation itself (lowercase): the parent for "eoa",
   * the owner, co-owner or granted key for "kernel". Absent for "smart-wallet". The Safe
   * sponsorship pays only when this key is an owner in its own read (Phase 4 rule 4).
   */
  delegationSigner?: string;
  error?: string;
  /** Machine-readable classification for the caller's response envelope.
   *  Defaults to SESSION_INVALID at the middleware; set explicitly only where a
   *  rejection is NOT fixable by minting a fresh delegation. */
  code?: AuthErrorCode;
}
