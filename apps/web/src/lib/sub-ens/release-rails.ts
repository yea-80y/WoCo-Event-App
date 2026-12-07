/**
 * Which rails can burn a name for THIS login, and whether to offer it at all.
 *
 * `releaseWithSignature` verifies the holder's signature through the ERC-6492
 * universal validator (`L2Registry.sol`): a signature from an address with no
 * code on the name's chain is checked by `ecrecover`, so it only ever passes
 * for a plain EOA holder. That single fact decides everything here.
 *
 * WHO HOLDS THE NAME. The server mints to the VERIFIED `parentAddress`, so the
 * holder is whatever `auth.parent` is for that login kind:
 *
 *   web3      → the user's own EOA. ecrecover passes. Relay (sponsor pays) with
 *               an own-gas `release()` behind it.
 *   web3auth  → a smart account (a ZeroDev Kernel, or a Safe on the Safe
 *               stack), not the Web3Auth EOA. `auth-store.svelte.ts` is
 *               explicit: "The Kernel address (not the EOA) becomes the
 *               parent identity". The raw key's signature recovers to the EOA,
 *               which is not the holder, so the relay reverts `Unauthorized`.
 *               ⚠️ This CONTRADICTS the step-9 design note that filed web3auth
 *               with web3 as an "EOA login" — verified 2026-09-06 by reading
 *               the login path, and treated as an AA kind here for exactly the
 *               reason passkey is.
 *   passkey   → a smart account: the Kernel, or the Safe (whose answer is
 *               ERC-1271 over a SafeMessage, ERC-6492-wrapped while undeployed).
 *   coinbase  → a Coinbase Smart Wallet. It signs for BASE whatever the
 *               typed-data domain says (its `replaySafeHash` carries the
 *               verifying chain's id), so no signature of its can verify on the
 *               names' chain and the relay can never work for it. Its holder
 *               acts by its OWN transaction (`release(node)` through
 *               `wallet_sendCalls` + an ERC-7677 paymaster — Fable sponsor-key
 *               consult §11.1), which is not built yet: unavailable until then.
 *
 * A contract holder needs ERC-1271, which needs the account to be answerable on
 * the name's chain: deployed there, or ERC-6492-wrapped by the key that creates
 * it. The gate is the comparison of the account's chain with the names' chain
 * rather than a flag, so an AA login can release only where it can answer (it
 * could not while the Kernel ran on Arbitrum Sepolia and the names on Arbitrum
 * One, #489). Both now follow the account stack (`discard-availability.ts`).
 *
 * Pure: chain ids are ARGUMENTS, so the caller owns the constants.
 */

import type { AuthKind } from "@woco/shared";

export type ReleaseRail = "relay" | "wallet" | "kernel";

export interface ReleaseRailPlan {
  /** May this login discard a name at all right now? */
  available: boolean;
  /** Rails to try, in order. Empty when unavailable. */
  rails: ReleaseRail[];
  /** Why not, as a sentence — present only when unavailable. */
  reason?: string;
}

/** Shown to a Coinbase Smart Wallet holder until its own-transaction rail exists. */
const COINBASE_PENDING =
  "Discarding a domain from a Coinbase Smart Wallet is coming soon. The domain stays yours.";

/** Shown when the holder is a smart account that does not exist on the name's chain. */
const AA_PENDING =
  "Discarding a domain from this account is coming soon. The domain stays yours.";

export function releaseRails(
  kind: AuthKind,
  accountChainId: number,
  nameChainId: number,
): ReleaseRailPlan {
  switch (kind) {
    // The only holder the registry can check by ecrecover today.
    case "web3":
      return { available: true, rails: ["relay", "wallet"] };

    case "passkey":
    case "web3auth":
      return accountChainId === nameChainId
        ? { available: true, rails: ["relay", "kernel"] }
        : { available: false, rails: [], reason: AA_PENDING };

    // Never the relay: see the header. Its own-transaction rail comes with the
    // Coinbase login itself (`coinbaseLoginAllowed`).
    case "coinbase":
      return { available: false, rails: [], reason: COINBASE_PENDING };

    case "none":
      return { available: false, rails: [], reason: "Sign in to manage your domains." };

    // Declared in AuthKind, never implemented (no ed25519 adapter). Refuse
    // rather than assume a signing shape that does not exist.
    case "zupass":
      return { available: false, rails: [], reason: "This sign-in method can't discard a domain." };
  }
}
