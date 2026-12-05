/**
 * What the sponsorship policy needs from a bundler + verifying paymaster (Phase 4). Vendor-neutral:
 * the policy (`policy.ts`) depends on this file only, and `pimlico.ts` is the one implementation.
 */

/** An op as a v0.7 bundler RPC takes it: every number a hex quantity, factory split from its data. */
export interface UnpackedUserOp {
  sender: string;
  nonce: string;
  factory?: string;
  factoryData?: string;
  callData: string;
  callGasLimit: string;
  verificationGasLimit: string;
  preVerificationGas: string;
  maxFeePerGas: string;
  maxPriorityFeePerGas: string;
  paymaster?: string;
  paymasterVerificationGasLimit?: string;
  paymasterPostOpGasLimit?: string;
  paymasterData?: string;
  signature: string;
}

export interface BundlerFees {
  maxFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
}

export interface BundlerSponsorship {
  verificationGasLimit: bigint;
  callGasLimit: bigint;
  preVerificationGas: bigint;
  paymaster: string;
  paymasterVerificationGasLimit: bigint;
  paymasterPostOpGasLimit: bigint;
  paymasterData: string;
}

/**
 * Why the bundler said no, for health. "balance" = the prepaid balance ran dry (Pimlico refuses at
 * $0, measured 12-03); "rejected" = it would not take this op (its simulation failed: an `AAnn` code
 * or "reverted"); "http" = it failed us (a status, or an RPC error that is no simulation result: a
 * bad key, a policy refusal, an internal error). "known" = a send of an op the bundler already holds,
 * waiting to be included: the op TAKEN, which the policy reads as accepted (one nonce, never twice).
 */
export type BundlerErrorKind = "network" | "http" | "rate-limited" | "balance" | "rejected" | "shape" | "chain" | "known";

export class BundlerError extends Error {
  constructor(
    message: string,
    readonly kind: BundlerErrorKind,
    /** The JSON-RPC error code, or the HTTP status; none for a network failure. */
    readonly code?: number,
  ) {
    super(message);
    this.name = "BundlerError";
  }
}

export interface SafeBundler {
  /**
   * Throws {@link BundlerError} kind "chain" unless the endpoint serves Base. Remembers a good
   * answer for the per-op path; `force` (the timer's check) reaches the bundler every time, so a
   * key revoked after boot is seen (Fable 5a sign-off, change 2).
   */
  checkChain(force?: boolean): Promise<void>;
  fees(): Promise<BundlerFees>;
  sponsor(op: UnpackedUserOp): Promise<BundlerSponsorship>;
  /** The bundler's userOpHash for the accepted op. */
  send(op: UnpackedUserOp): Promise<string>;
}
