/**
 * Ticket resale, the seller's side. Rules: lib/resale/. This file only speaks HTTP.
 *
 *   POST /api/resale/ticket    { ticket }                       where a ticket stands (its code or link)
 *   POST /api/resale/request   { ticket }                       ask the purchase inbox to confirm
 *   POST /api/resale/follow    { token }                        an emailed link: put it up, or take it down
 *   GET  /api/resale/mine                                       signed in: the tickets saved to this account
 *   POST /api/resale/list      { eventId, seriesId, edition }   signed in
 *   POST /api/resale/withdraw  { eventId, seriesId, edition }   signed in
 *
 * Emailed links open a page that POSTs: a mail scanner that opens every link confirms nothing.
 */

import { FEATURES } from "@woco/shared";
import { Hono, type Context } from "hono";
import { requireAuth, requireAuthEvenIfBlocked } from "../middleware/auth.js";
import type { AppEnv } from "../types.js";
import { getBindingsForParent } from "../lib/gate/store.js";
import { clientIp } from "../lib/http/client-ip.js";
import { errorClass } from "../lib/http/error-class.js";
import { SlidingWindowLimiter } from "../lib/http/rate-limit.js";
import { accountTickets, followLink, listFromAccount, requestListing, ticketStatus, withdrawFromAccount, type ListDeps } from "../lib/resale/list.js";
import type { Refusal } from "../lib/resale/eligible.js";
import { liveListDeps } from "../lib/resale/live.js";

const MAX_MINE = 50;

function ticketIn(body: Record<string, unknown>): { eventId: string; seriesId: string; edition: number } | null {
  const { eventId, seriesId, edition } = body;
  if (typeof eventId !== "string" || typeof seriesId !== "string" || !Number.isSafeInteger(edition) || (edition as number) < 1) return null;
  return { eventId, seriesId, edition: edition as number };
}

export function resaleRoutes(
  deps: ListDeps = liveListDeps,
  on: boolean = FEATURES.resaleAllowed,
  bindingsOf: (account: string) => Array<{ eventId: string; seriesId: string; edition: number }> = getBindingsForParent,
): Hono<AppEnv> {
  const r = new Hono<AppEnv>();
  const perIp = new SlidingWindowLimiter([{ limit: 60, windowMs: 15 * 60_000 }]);

  r.use("*", async (c, next) => {
    c.header("Cache-Control", "no-store");
    if (!on) return c.json({ ok: false, error: "Resale isn't available", code: "RESALE_OFF" }, 404);
    if (!perIp.allow(clientIp(c), Date.now())) return c.json({ ok: false, error: "Too many attempts. Try again later", code: "RATE_LIMITED" }, 429);
    return next();
  });

  const answer = async (c: Context<AppEnv>, what: string, run: (body: Record<string, unknown>) => Promise<{ ok: true } | Refusal>) => {
    const body = c.req.method === "GET" ? {} : await c.req.json<Record<string, unknown>>().catch(() => null);
    if (!body || typeof body !== "object") return c.json({ ok: false, error: "Expected a JSON body", code: "BAD_BODY" }, 400);
    try {
      const v = await run(body);
      return v.ok ? c.json(v) : c.json({ ok: false, error: v.error, code: v.code }, v.status);
    } catch (err) {
      console.error(`[resale] ${what} failed:`, errorClass(err));
      return c.json({ ok: false, error: "Something went wrong. Try again shortly." }, 500);
    }
  };
  // An empty list would say no ticket is saved here.
  const unreadable: Refusal = { ok: false, status: 503, code: "UNREADABLE", error: "Can't check your tickets right now. Try again shortly." };
  const badTicket: Refusal = { ok: false, status: 400, code: "BAD_TICKET", error: "Which ticket?" };

  r.post("/ticket", (c) => answer(c, "status", (b) => ticketStatus(deps, b.ticket)));
  r.post("/request", (c) => answer(c, "request", (b) => requestListing(deps, b.ticket)));
  r.post("/follow", (c) => answer(c, "link", (b) => followLink(deps, b.token)));
  r.get("/mine", requireAuthEvenIfBlocked, (c) =>
    answer(c, "mine", async () => !deps.salesReadable() ? unreadable : ({ ok: true as const, data: await accountTickets(deps, bindingsOf(c.get("parentAddress")).slice(-MAX_MINE)) })));
  r.post("/list", requireAuth, (c) =>
    answer(c, "list", async (b) => {
      const t = ticketIn(b);
      return t ? listFromAccount(deps, c.get("parentAddress"), t) : badTicket;
    }));
  r.post("/withdraw", requireAuthEvenIfBlocked, (c) =>
    answer(c, "withdraw", async (b) => {
      const t = ticketIn(b);
      return t ? withdrawFromAccount(deps, c.get("parentAddress"), t) : badTicket;
    }));
  return r;
}
