/**
 * The codes the server answers a Safe account's gas and refresh requests with (Phase 5; Fable
 * consult 12-03, 4e). The contract the client (5b) builds on: one list here, so neither side can
 * drift into a free string the other never sends.
 *
 * Sponsor (`/api/safe-op/*`, `lib/safe-gas/policy.ts`) - every refusal:
 *   bad_request 400 · not_your_account 403 · locked 403 · not_payable 403 · unknown_op 404 ·
 *   stale 409 · in_flight 409 · rate_limited 429 · monthly_limit 429 · busy 429 · unavailable 503
 *   (`monthly_limit`: the account's paid changes for the month are used; its message is for the person, with the day
 *   one is free again, because the numbers live on the server only)
 *   (the server's `REFUSAL_STATUS` is the authority for each status)
 *
 * Refresh (`POST /api/auth/safe-refresh`, `routes/safe-refresh.ts`) - every refusal; its answers
 * are `{ block, owners, threshold }` or "behind":
 *   bad_request 400 · bad_min_block 400 · not_safe_owner_session 403 · not_safe 409 ·
 *   rate_limited 429 (with Retry-After) · chain_unavailable 503
 */

export const SAFE_SPONSOR_REFUSALS = [
  "bad_request",
  "not_your_account",
  "locked",
  "not_payable",
  "stale",
  "in_flight",
  "rate_limited",
  "monthly_limit",
  "busy",
  "unknown_op",
  "unavailable",
] as const;

export type SafeSponsorRefusal = (typeof SAFE_SPONSOR_REFUSALS)[number];

export const SAFE_REFRESH_REFUSALS = [
  "bad_request",
  "bad_min_block",
  "not_safe_owner_session",
  "not_safe",
  "rate_limited",
  "chain_unavailable",
] as const;

export type SafeRefreshRefusal = (typeof SAFE_REFRESH_REFUSALS)[number];

/** A refresh read the client can act on: an owner set at or above its `minBlock`, or "behind". */
export type SafeRefreshAnswer = { block: number; owners: readonly string[]; threshold: number } | "behind";
