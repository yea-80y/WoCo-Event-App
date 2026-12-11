/**
 * Sub-ENS contract addresses, per chain — the single source of truth for both
 * workspaces (#472).
 *
 * These two addresses MUST agree across the server and the client, and they
 * have no compiler relationship when each side keeps its own copy: the server
 * signs a `RegisterPermit` whose EIP-712 domain binds the registrar's own
 * address, and the client scopes a ZeroDev session key to call exactly that
 * registrar. If the copies drift, every gasless mint is refused by the
 * permission validator and silently degrades to the sponsor path. They HAD
 * drifted for months before the 2026-09-02 flip (server `0x206e…BEd3`,
 * client `0x7c0D…aAf1`), papered over by env. A test that scraped one file's
 * source as text guarded it in the meantime; this module replaces it with the
 * compiler.
 *
 * The two layers are deliberately separate:
 *  - `registry`  — L2Registry, the PERMANENT layer. It holds every name as an
 *    ERC-721 and carries the resolver records. Replacing it is a migration of
 *    every holder, every follow target and every ENS pointer, so it is treated
 *    as frozen from the mainnet deploy onward.
 *  - `registrar` — WoCoRegistrar, the REPLACEABLE policy layer: who may mint,
 *    the rate cap, the permit scheme. Swapping it costs a `addRegistrar` call.
 */

import type { Hex0x } from "../types.js";
import { ACCOUNT_CHAIN_ID } from "../account/stack.js";

export interface SubEnsDeployment {
  /** L2Registry (ERC-721 + resolver records) — EIP-1167 clone of our own impl. */
  registry: Hex0x;
  /** WoCoRegistrar — the mint door the sponsor and the permit rail both go through. */
  registrar: Hex0x;
  /**
   * Block of the registry's deploy transaction: no registry log predates it,
   * so a log scan starts here, not at genesis (#782). Read from the deploy
   * receipt, not the deployment record alone.
   */
  deployBlock: number;
}

/**
 * Arbitrum One (42161) — registry v2.2, the LAUNCH deploy of 2026-10-23 (same
 * audited source as the 2026-09-21 pair, 14 reserved labels): woco.eth's L1
 * resolver (v2 `0xD935…FfD7`) names this registry, so every real name lives here.
 * An EIP-1167 clone of OUR implementation
 * (`0x18F536ed9220642A7ADB4f55A4d1057C53bDa790`) under baseNode
 * `0x616c19dee44e200629c0e4918ca0fe2f6e85100ea0b354c4f888e11c07a9006f`, with
 * the admin seat — and so the registrar's owner, read live — on the #420 Safe
 * rather than an EOA, so a compromised deployer key cannot move names here.
 *
 * The client signs against these addresses directly: the registrar is the
 * `verifyingContract` of every holder-signed `SetContenthash`, and the
 * registry of every `Release`. A stale row here is a signature for a contract
 * that will refuse it — the server alone is saved by its env override.
 * `apps/web/test/sub-ens-mainnet-deployment.test.ts` pins both rows to digests
 * read from the live contracts.
 *
 * The pairs it replaced hold no name the platform answers for, and names were
 * not carried across (owner decisions: start fresh, 2026-09-21 and again at
 * launch): the 2026-09-21 v2.2 pair (`0x4c22…02a8` / `0x5974…fFaB`, retired
 * 2026-10-23 - registrar removed, its sponsor revoked) and the v1 pair
 * (`0x8630…A2B6` / `0xACfe…a2`).
 *
 * Deployment record: `contracts/deployments/42161-subens.json` in the
 * WoCo-Contracts repo.
 *
 * Arbitrum Sepolia (421614) — the v2.2 rehearsal pair (2026-09-19), the same
 * source as mainnet, so a testnet run exercises the contracts production
 * runs. Earlier Sepolia pairs are abandoned; names do not carry across a
 * registry.
 *
 * Deployment record: `contracts/deployments/421614-subens.json` in the
 * WoCo-Contracts repo.
 *
 * Base (8453) — registry v2.2 from the same source, deployed 2026-12-07 for the
 * Safe accounts (Base + Safe move, Phase 5c), with no names yet. Names resolve
 * through Arbitrum until the L1 resolver is pointed here (5d); this row is what
 * a Safe build signs against and reads from, so it names the chain the Safe
 * accounts live on. Deployment record: `contracts/deployments/8453-subens.json`.
 * Its registrar was replaced on 2026-12-11, before any name was minted: the
 * 5c one (`0x339B…daDc`, now removed from the registry, its sponsor revoked)
 * also wrote an ETH (coin type 60) address line at mint, which a holder-only
 * record can never take back. The current one writes Base's line only.
 */
export const SUB_ENS_DEPLOYMENTS = {
  42161: {
    registry: "0x00d0054Ca80d97014947CE97d58402EbED0946EE",
    registrar: "0x2812A3F1Fe35C85a953248152eF41EeD5Dc9c12A",
    deployBlock: 517_616_088,
  },
  421614: {
    registry: "0xAf3124EE7360c7B9FD06311102f635392da44886",
    registrar: "0x4E28BEB33BB5E4B952F749BfAc4985bb3b97F7BB",
    deployBlock: 310_421_296,
  },
  8453: {
    registry: "0x89E32DcBA48be8dAfe3bC4578d3B8314B91F5e7e",
    registrar: "0x0fb9d25360d38Aaf8E59538D6902e9D28de28E30",
    deployBlock: 67_088_977,
  },
} as const satisfies Record<number, SubEnsDeployment>;

/** Chains this build knows sub-ENS addresses for — a compile-time union. */
export type SubEnsChainId = keyof typeof SUB_ENS_DEPLOYMENTS;

/**
 * Where the names live. The server's `SUB_ENS_CHAIN_ID`, when set, must equal
 * it (refused at boot). The client has no env of its own here: it indexes
 * {@link SUB_ENS_DEPLOYMENTS} by this {@link SubEnsChainId}, so a chain with no
 * row is a type error rather than an `undefined` address reaching a contract call.
 *
 * It is the accounts' chain, DERIVED from the account stack, never set: a
 * holder answers ERC-1271 only from the chain its account lives on, so names
 * anywhere else are names no smart-account holder can release or point (#489,
 * and again for Safe on Base). Deriving it makes the stack flip (5d) move the
 * names with the accounts, and `assertAccountChainConfig` refuses a server env
 * that disagrees. `test/kernel/chain.test.ts` checks each stack's chain has a
 * deployment row.
 */
export const SUB_ENS_DEFAULT_CHAIN_ID: SubEnsChainId = ACCOUNT_CHAIN_ID;

/**
 * Runtime lookup for the server, whose chain id arrives as a plain number from
 * env. Throws rather than returning `undefined` — a missing deployment must
 * fail loudly at the call site, not become an `undefined` in calldata.
 */
export function getSubEnsDeployment(chainId: number): SubEnsDeployment {
  const deployment = (SUB_ENS_DEPLOYMENTS as Record<number, SubEnsDeployment | undefined>)[chainId];
  if (!deployment) throw new Error(`No sub-ENS deployment for chain ${chainId}`);
  return deployment;
}

/**
 * ENS BaseRegistrarImplementation on ETHEREUM MAINNET — the L1 contract that
 * holds the registration of `woco.eth` itself, and the only place its expiry
 * exists.
 *
 * This is the ONE mainnet address in a sub-ENS world that is otherwise entirely
 * on an L2, and it is here rather than in the server because the name it
 * answers for is the parent of every L2 name in {@link SUB_ENS_DEPLOYMENTS}.
 * `nameExpires(labelhash(SUB_ENS_PARENT_LABEL))` is what the #420 renewal watch
 * reads: renewal is one manual transaction a year from the Safe, so the only
 * thing between a missed year and every `*.woco.eth` name going dark is
 * somebody being told.
 *
 * Verified on mainnet 2026-09-11: `nameExpires` = 1799929835
 * (2027-01-14T12:30:35Z), followed by a 90-day owner-only grace during which
 * records keep resolving, then release.
 */
export const ENS_BASE_REGISTRAR_MAINNET: Hex0x = "0x57f1887a8BF19b14fC0dF6Fd9B2acc9Af147eA85";

/** Days after expiry during which only the owner may renew and records still resolve. */
export const ENS_GRACE_PERIOD_DAYS = 90;
