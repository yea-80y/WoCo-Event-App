/**
 * `/api/health` sections that follow the account stack (Phase 5; Fable consult 12-03, 4d).
 *
 * A section exists only on the stack it watches. `/api/health/alarms` with no `sections` walks
 * every section, so a dark one that reads red would page; a named section that does not exist
 * answers 400 (`alarm-gate.ts`), which is loud. So `zerodevPolicy` (red the moment the env loses
 * `ZERODEV_*`), `paymaster` and `kernelDeployedStore` are Kernel-only, and `safeSponsor`,
 * `safeAccountsStore` and `accountChain` are Safe-only. The monitor's section list changes in
 * the cutover window (runbook).
 */

import type { AccountStack } from "@woco/shared/account/stack";

export interface AccountSectionSources {
  kernelDeployedStore: () => unknown;
  paymaster: () => unknown;
  zerodevPolicy: () => unknown;
  safeSponsor: () => unknown;
  safeAccountsStore: () => unknown;
  accountChain: () => unknown;
}

export const KERNEL_SECTIONS = ["kernelDeployedStore", "paymaster", "zerodevPolicy"] as const;
export const SAFE_SECTIONS = ["safeSponsor", "safeAccountsStore", "accountChain"] as const;

/** Only the stack's own sources are called. */
export function accountHealthSections(stack: AccountStack, s: AccountSectionSources): Record<string, unknown> {
  const names = stack === "safe" ? SAFE_SECTIONS : KERNEL_SECTIONS;
  return Object.fromEntries(names.map((n) => [n, s[n]()]));
}
