/**
 * Whether to suggest "Back up your account" — one rule for the dashboard's safety
 * panel and the member Home.
 *
 * Only passkey and email (Web3Auth) accounts can install recovery; a wallet
 * already recovers from its own seed phrase. And only an inventory read that
 * ANSWERED may produce the suggestion: an unreadable inventory is not "no
 * backups" (#166 item 4), so it stays quiet rather than nag a protected account.
 */

import { FEATURES } from "@woco/shared";
import { ACCOUNT_STACK } from "@woco/shared/account/stack";

/**
 * Account recovery as it is today (guardians, Protect, /recover) is the Kernel's. A Safe account gets
 * its own in Phase 6; until then every surface of it is dark there (5b3 D12), never "no backup yet".
 */
export const RECOVERY_RAIL = ACCOUNT_STACK === "kernel";
/** A Safe account's own way back: the recovery code (`/recovery-code`, two doors PR 4). */
export const RECOVERY_CODE_RAIL = ACCOUNT_STACK === "safe";

export function canProtectAccount(kind: string | null | undefined, rail: boolean = RECOVERY_RAIL): boolean {
  if (!rail) return false;
  if (kind === "web3auth") return FEATURES.accountBackupsAllowed;
  return kind === "passkey";
}

export function needsBackupPrompt(
  kind: string | null | undefined,
  read: { status: "known"; backups: readonly unknown[] } | { status: "unavailable" } | null,
  rail: boolean = RECOVERY_RAIL,
): boolean {
  // A passkey account adds no backup on Protect (#746 step 5): its way back is the
  // devices it links, which Your passkeys will report once it can say whether one
  // of them can recover the account. Until then it is not asked.
  if (kind === "passkey") return false;
  return canProtectAccount(kind, rail) && read?.status === "known" && read.backups.length === 0;
}

/**
 * Where "back up your account" goes. A passkey account backs up by linking another
 * device and letting it recover the account (#746 step 5): an email or wallet
 * backup would hold a copy of keys that attendee data may later be sealed to.
 */
export function backupPath(kind: string | null | undefined): "/passkeys" | "/protect" {
  return kind === "passkey" ? "/passkeys" : "/protect";
}
