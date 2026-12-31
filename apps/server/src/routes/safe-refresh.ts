/**
 * `POST /api/auth/safe-refresh` (Phase 5; Phase 3 rule 10/14, Fable consult 12-03 answer 3).
 *
 * After a change to its owner set (a passkey added or removed, the email-to-passkey swap) the
 * client asks for a FRESH read of its Safe account, at or above the block its op landed in
 * (`minBlock`), and only then drops device records and says "done" (`refreshUntilSeen`).
 *
 *   200 { block, owners, threshold }   a deployed read at or above minBlock
 *   200 "behind"                       below minBlock, or no code on this read: retry
 *   400 bad_request | bad_min_block    and no read is made
 *   403 not_safe_owner_session         only an owner's session of a Safe account
 *   409 not_safe                       code at the address that is not a Safe we accept
 *   429 + Retry-After                  10/min per account, 30/min per IP, charged before the read
 *   503 chain_unavailable              the read is unknown: retry
 *
 * A read with no code is never answered with owners: an empty owner list lists none of the removed keys,
 * so the client would read it as "removal seen". Mounted only under the Safe stack.
 */

import { Hono, type Context, type MiddlewareHandler } from "hono";
import type { SafeRefreshRefusal } from "@woco/shared/safe/op-codes";
import type { AppEnv } from "../types.js";
import { requireAuthEvenIfBlocked } from "../middleware/auth.js";
import { jsonBodyLimit } from "../lib/http/body-limit.js";
import { clientIp } from "../lib/http/client-ip.js";
import { SlidingWindowLimiter } from "../lib/http/rate-limit.js";
import { takeOwnerReadBudget } from "../lib/auth/owner-read-budget.js";
import { refreshSafeAccount } from "../lib/auth/safe-signer.js";

const PER_ACCOUNT = new SlidingWindowLimiter([{ limit: 10, windowMs: 60_000 }]);
const PER_IP = new SlidingWindowLimiter([{ limit: 30, windowMs: 60_000 }]);

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Every refusal carries one of the shared codes (`@woco/shared/safe/op-codes`). */
function refuse(c: Context<AppEnv>, status: 400 | 403 | 409 | 429 | 503, code: SafeRefreshRefusal, error: string) {
  return c.json({ ok: false, error, code }, status);
}

export function safeRefreshRoutes(auth: MiddlewareHandler<AppEnv> = requireAuthEvenIfBlocked): Hono<AppEnv> {
  const r = new Hono<AppEnv>();

  r.post("/", jsonBodyLimit(1024), auth, async (c) => {
    const key = c.get("delegationSigner");
    // Every Safe session is an owner's (the sign-in rule); the rank check is a tripwire.
    if (c.get("parentKind") !== "safe" || !key || c.get("sessionRank") !== "owner") {
      return refuse(c, 403, "not_safe_owner_session", "Only a Safe account's owner can refresh it");
    }
    const body = c.get("body");
    if (!isPlainObject(body)) return refuse(c, 400, "bad_request", "Body must be a JSON object");
    // JSON has no `undefined`: absent is exactly "no such key". Never coerced - a malformed value
    // is not "the read is unknown, retry", which is what the signer's own refusal would say.
    let minBlock: number | undefined;
    if (Object.prototype.hasOwnProperty.call(body, "minBlock")) {
      const v = body.minBlock;
      if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0) {
        return refuse(c, 400, "bad_min_block", "minBlock must be a block number");
      }
      minBlock = v;
    }

    const account = c.get("parentAddress").toLowerCase();
    const ip = clientIp(c);
    const ik = `ip:${ip}`;
    if (!PER_ACCOUNT.peek(account) || !PER_IP.peek(ik)) {
      c.header("Retry-After", "60");
      return refuse(c, 429, "rate_limited", "Too many requests - wait a minute and try again.");
    }
    PER_ACCOUNT.record(account);
    PER_IP.record(ik);

    const read = await refreshSafeAccount(account, key, { minBlock, chainReadAllowed: () => takeOwnerReadBudget(ip) });
    if (read === "error") {
      return refuse(c, 503, "chain_unavailable", "Couldn't read your account from the network - try again.");
    }
    if (read === "not-safe") return refuse(c, 409, "not_safe", "This address is not an account this server reads");
    if (read === "behind" || !read.deployed) return c.json({ ok: true, data: "behind" });
    return c.json({ ok: true, data: { block: read.block, owners: [...read.owners], threshold: read.threshold } });
  });

  return r;
}
