/**
 * The sales end a registration sends (`eventEndTs`, Unix seconds).
 *
 * Until ledger v3 an end that had passed was raised to an hour from now, so that a past-dated
 * test event still registered. On v3 the end decides more (nothing can be cancelled after it,
 * and moves reopen after it), so the organiser's own end is sent as it is or not at all.
 *
 * Judged on the CHAIN's clock, which the ledger compares it with. Never clamped: an end past
 * the ledger's own extension limit is refused, because v3's registration takes any future
 * value - a date in milliseconds would register, and no later change could bring it back.
 */

import { MAX_REGISTRATION_END_SECS, ledgerTraits, type LedgerVersion } from "@woco/shared/ticket/ledger-traits";
import { chainTimeMs } from "../chain/event-contract.js";

export type RegistrationEnd =
  | { ok: true; endTs: number }
  | { ok: false; reason: "invalid" | "over" | "too_far" | "unavailable" };

export async function registrationEnd(
  contract: { version: LedgerVersion; chainId: number },
  endDate: string,
  deps: { chainTimeMs(chainId: number): Promise<number>; now(): number } = { chainTimeMs, now: Date.now },
): Promise<RegistrationEnd> {
  const endTs = Math.floor(new Date(endDate).getTime() / 1000);
  if (ledgerTraits(contract.version).registrationEnd === "raised") {
    return { ok: true, endTs: Math.max(Number.isFinite(endTs) ? endTs : 0, Math.floor(deps.now() / 1000) + 3600) };
  }
  if (!Number.isSafeInteger(endTs)) return { ok: false, reason: "invalid" };
  let nowTs: number;
  try {
    nowTs = Math.floor((await deps.chainTimeMs(contract.chainId)) / 1000);
  } catch {
    return { ok: false, reason: "unavailable" };
  }
  if (!Number.isSafeInteger(nowTs) || nowTs <= 0) return { ok: false, reason: "unavailable" };
  if (endTs <= nowTs) return { ok: false, reason: "over" };
  if (endTs > nowTs + MAX_REGISTRATION_END_SECS) return { ok: false, reason: "too_far" };
  return { ok: true, endTs };
}
