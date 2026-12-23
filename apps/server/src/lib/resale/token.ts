/**
 * The links in resale emails. Each goes only to the order's inbox, as the organiser last
 * corrected it, so following one is taken as the payer's word:
 *   - `list`: put this ticket up, once. 15 minutes; names the ticket's address and the
 *     correction it was sent under, so one sent before the ticket changed hands or codes,
 *     or before the inbox was corrected, confirms nothing.
 *   - `withdraw`: take this listing down. Lives as long as the listing.
 *
 * `rs1.{base64url(JSON)}.{hmac-sha256 hex}`, keyed from EMAIL_HASH_SECRET under its own label.
 */

import { createHmac, timingSafeEqual } from "node:crypto";

export const LIST_TTL_MS = 15 * 60_000;

export type ResaleToken =
  | { act: "list"; eventId: string; seriesId: string; slot: number; owner: string; inbox: string; exp: number }
  | { act: "withdraw"; listingId: string };

function sign(b64: string): string {
  const secret = process.env.EMAIL_HASH_SECRET;
  if (!secret) throw new Error("EMAIL_HASH_SECRET is not set");
  const key = createHmac("sha256", secret).update("woco-resale-token-v1").digest();
  return createHmac("sha256", key).update(b64).digest("hex");
}

export function mintResaleToken(t: ResaleToken): string {
  const b64 = Buffer.from(JSON.stringify(t)).toString("base64url");
  return `rs1.${b64}.${sign(b64)}`;
}

/** null = not one of ours. "expired" = it was, and its time is up. */
export function readResaleToken(raw: unknown, now: number): ResaleToken | "expired" | null {
  if (typeof raw !== "string" || raw.length > 2_000) return null;
  const [v, b64, sig, ...rest] = raw.trim().split(".");
  if (v !== "rs1" || !b64 || !sig || rest.length > 0) return null;
  const want = Buffer.from(sign(b64), "hex");
  const got = Buffer.from(sig, "hex");
  if (got.length !== want.length || !timingSafeEqual(got, want)) return null;
  let t: Partial<Omit<Extract<ResaleToken, { act: "list" }>, "act">> & { listingId?: unknown; act?: unknown };
  try {
    t = JSON.parse(Buffer.from(b64, "base64url").toString("utf-8"));
  } catch {
    return null;
  }
  if (t.act === "withdraw") return typeof t.listingId === "string" ? { act: "withdraw", listingId: t.listingId } : null;
  if (
    t.act !== "list" || typeof t.eventId !== "string" || typeof t.seriesId !== "string" ||
    !Number.isSafeInteger(t.slot) || typeof t.owner !== "string" || typeof t.inbox !== "string" || typeof t.exp !== "number"
  ) return null;
  return now > t.exp ? "expired" : { act: "list", eventId: t.eventId, seriesId: t.seriesId, slot: t.slot!, owner: t.owner, inbox: t.inbox, exp: t.exp };
}
