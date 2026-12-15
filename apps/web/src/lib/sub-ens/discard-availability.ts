/**
 * The one place that names the two chains the discard gate compares.
 *
 * `releaseRails` is pure and takes them as arguments so it can be tested
 * without the auth graph; this is its single wiring point. The account's chain
 * comes from the account stack (Kernel on Arbitrum One, Safe on Base), and the
 * names follow the same stack, so a passkey or web3auth account gets its discard
 * button on either stack and loses it only if the two ever part.
 */

import { ACCOUNT_CHAIN_ID, SUB_ENS_DEFAULT_CHAIN_ID } from "@woco/shared";
import type { AuthKind } from "@woco/shared";
import { releaseRails, type ReleaseRailPlan } from "./release-rails.js";

export function discardPlanFor(kind: AuthKind): ReleaseRailPlan {
  return releaseRails(kind, ACCOUNT_CHAIN_ID, SUB_ENS_DEFAULT_CHAIN_ID);
}
