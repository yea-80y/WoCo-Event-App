/**
 * `/api/sent-sites/:id/:n` - a finished website on its way to somebody else, one sealed piece at a time.
 *
 * Sending one is for Stripe-verified organisers, like every website photo WoCo stores. Opening one
 * asks for nothing: the person it was made for may have no account yet, and whoever does not hold
 * the link's secret gets bytes they cannot read. What a piece says is checked where it is opened.
 */

import { Hono } from "hono";
import { isSentPiece, SENT_SITE_ID_RE } from "@woco/shared/site/sent-site";
import type { AppEnv } from "../types.js";
import { requireAuth } from "../middleware/auth.js";
import { jsonBodyLimit } from "../lib/http/body-limit.js";
import { clientIp } from "../lib/http/client-ip.js";
import { SlidingWindowLimiter } from "../lib/http/rate-limit.js";
import { refuseUnlessVerifiedOrganiser } from "../lib/stripe/verification.js";
import { accountVerdict } from "../lib/takedown/gate.js";
import { ASKED_FOR_HELP, PIECE_MAX_CHARS, putPiece, readPiece, removeSent, sentInfo, type PutPiece } from "../lib/sent-site/store.js";

const MINUTE = 60_000;
/** A website is 81 pieces at most. */
const WRITES = [{ limit: 300, windowMs: 60 * MINUTE }, { limit: 1_000, windowMs: 24 * 60 * MINUTE }];
const READS = [{ limit: 600, windowMs: 10 * MINUTE }];
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
export const isBox = (x: unknown): x is string => typeof x === "string" && x.length <= PIECE_MAX_CHARS && x.length % 4 === 0 && BASE64.test(x);
/** The piece a path names, or null. */
export const pieceOf = (id: string, n: string): number | null => (SENT_SITE_ID_RE.test(id) && /^\d{1,2}$/.test(n) && isSentPiece(Number(n)) ? Number(n) : null);

export const REFUSED: Record<Exclude<PutPiece, "ok">, { status: 403 | 409 | 413 | 429 | 503; error: string; code?: string }> = {
  // Sent again after an answer that never arrived: the sender's browser goes on to the next one.
  exists: { status: 409, error: "Already sent", code: "SENT_ALREADY" },
  "not-yours": { status: 403, error: "This link belongs to somebody else." },
  finished: { status: 409, error: "This website was already sent. Make a new link." },
  "too-many": { status: 429, error: "You have sent a lot of websites this month. Turn off a link you no longer need, or wait for one to run out." },
  "too-big": { status: 413, error: "This website's photos are too big to send as one link. Take some out and add them afterwards." },
  full: { status: 503, error: "WoCo can't take more websites to send right now. Please try again tomorrow." },
  "not-saved": { status: 503, error: "This website could not be stored. Please try again." },
};

export function sentSiteRoutes({ refusal = refuseUnlessVerifiedOrganiser } = {}): Hono<AppEnv> {
  const writes = new SlidingWindowLimiter(WRITES);
  const reads = new SlidingWindowLimiter(READS);
  const routes = new Hono<AppEnv>();

  routes.post("/:id/:n", jsonBodyLimit(PIECE_MAX_CHARS + 1024), requireAuth, async (c) => {
    const { id, n: asked } = c.req.param();
    const n = pieceOf(id, asked);
    if (n === null) return c.json({ ok: false, error: "Not found" }, 404);
    const owner = (c.get("parentAddress") as string).toLowerCase();
    if (!writes.allow(owner)) return c.json({ ok: false, error: "Too many at once. Please wait a few minutes." }, 429);
    const no = await refusal(owner, "Sending a website is for Stripe-verified organisers. Complete identity verification in Dashboard → Payments, then try again.");
    if (no) return c.json(no, 403);
    const box = ((await c.req.json().catch(() => null)) as { box?: unknown } | null)?.box;
    if (!isBox(box)) return c.json({ ok: false, error: "Malformed piece" }, 400);

    const put = putPiece(id, n, box, owner);
    if (put !== "ok") {
      const { status, ...said } = REFUSED[put];
      return c.json({ ok: false, ...said }, status);
    }
    return c.json({ ok: true, data: { until: sentInfo(id)?.until ?? null } });
  });

  routes.get("/:id/:n", (c) => {
    if (!reads.allow(clientIp(c))) return c.json({ ok: false, error: "Too many requests. Please wait a few minutes." }, 429);
    const { id, n: asked } = c.req.param();
    const n = pieceOf(id, asked);
    const key = c.req.query("key") ?? "";
    const sent = n === null ? null : sentInfo(id, undefined, key);
    c.header("Cache-Control", "no-store");
    // A blocked account's links stop with it, and wait while we cannot say whether it is one.
    const sender = !sent ? "removed" : sent.owner === ASKED_FOR_HELP ? "open" : accountVerdict(sent.owner);
    if (sender === "unknown") return c.json({ ok: false, error: "This website can't be opened just now. Please try again in a few minutes." }, 503);
    const stored = sender === "open" ? readPiece(id, n!, undefined, key) : null;
    if (!stored) return c.json({ ok: false, error: "This link has run out, or was turned off.", code: "SENT_GONE" }, 410);
    return c.body(`{"ok":true,"data":${stored}}`, 200, { "Content-Type": "application/json" });
  });

  routes.delete("/:id", requireAuth, (c) => {
    const id = c.req.param("id");
    const done = SENT_SITE_ID_RE.test(id) ? removeSent(id, (c.get("parentAddress") as string).toLowerCase()) : "missing";
    if (done === "not-saved") return c.json({ ok: false, error: "The link could not be turned off. Please try again." }, 503);
    // Gone already is what was asked for.
    return c.json({ ok: true });
  });

  return routes;
}
