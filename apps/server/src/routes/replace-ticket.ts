/**
 * POST /api/events/:id/tickets/replace  { seriesId, edition, to, buyerName? }
 *
 * Organiser-only: new codes for every ticket of the order that ticket belongs to, sent to
 * `to`. The rules are in `lib/ticket-move/replace.ts`; this file only speaks HTTP.
 */

import { Hono } from "hono";
import type { AppEnv } from "../types.js";
import { requireAuthEvenIfBlocked } from "../middleware/auth.js";
import { errorClass } from "../lib/http/error-class.js";
import { replaceTickets, type ReplaceDeps } from "../lib/ticket-move/replace.js";
import { liveReplaceDeps } from "../lib/ticket-move/live.js";

export function replaceTicketRoutes(deps: ReplaceDeps = liveReplaceDeps): Hono<AppEnv> {
  const r = new Hono<AppEnv>();
  r.post("/:id/tickets/replace", requireAuthEvenIfBlocked, async (c) => {
    const body = await c.req.json<Record<string, unknown>>().catch(() => null);
    if (!body || typeof body !== "object") return c.json({ ok: false, error: "Expected a JSON body", code: "BAD_BODY" }, 400);
    try {
      const v = await replaceTickets(deps, c.req.param("id"), c.get("parentAddress"), body);
      return v.ok ? c.json(v) : c.json({ ok: false, error: v.error, code: v.code }, v.status);
    } catch (err) {
      console.error("[replace-ticket] failed:", errorClass(err));
      return c.json({ ok: false, error: "Could not replace these tickets" }, 500);
    }
  });
  return r;
}
