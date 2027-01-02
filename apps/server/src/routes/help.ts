/**
 * `/api/help` - "Need a hand?": somebody asks us to help with their website, signed in or not.
 *
 * Their website may come first, sealed piece by piece like one sent to a friend
 * (`routes/sent-sites.ts`). Nobody can open those pieces until the request itself arrives, and then
 * only we can: otherwise this would be a way to host pictures here with no account at all.
 */

import { Hono } from "hono";
import { SUPPORT_EMAIL } from "@woco/shared";
import { parseHelpRequest } from "@woco/shared/help/help-request";
import { sentSiteKeys } from "@woco/shared/site/sent-site-keys";
import type { AppEnv } from "../types.js";
import { jsonBodyLimit } from "../lib/http/body-limit.js";
import { clientIp } from "../lib/http/client-ip.js";
import { SlidingWindowLimiter } from "../lib/http/rate-limit.js";
import { plainAddressOrNull } from "../lib/email/plain-address.js";
import { addHelpRequest, mailHelpRequest } from "../lib/help/outbox.js";
import { ASKED_FOR_HELP, isStarted, PIECE_MAX_CHARS, putPiece, takeForHelp } from "../lib/sent-site/store.js";
import { isBox, pieceOf, REFUSED } from "./sent-sites.js";

const DAY = 24 * 60 * 60_000;
/** Enough to try again, and to ask about a second website. */
const REQUESTS = [{ limit: 5, windowMs: 60 * 60_000 }, { limit: 10, windowMs: DAY }];
/** A website is 81 pieces at most. */
const PIECES = [{ limit: 200, windowMs: DAY }];
/** Everybody who asks shares one room (`lib/sent-site/store.ts`), so nobody gets much of it. */
const WEBSITES = [{ limit: 3, windowMs: DAY }];
/** One IPv6 customer can hold a /48, which is 65,536 visitors to the limits above. */
const WIDE_REQUESTS = [{ limit: 40, windowMs: DAY }];
const WIDE_PIECES = [{ limit: 400, windowMs: DAY }];
const WIDE_WEBSITES = [{ limit: 6, windowMs: DAY }];
const network = (ip: string): string | null => (ip.endsWith("::/64") ? `${ip.split(":").slice(0, 3).join(":")}::/48` : null);

function limiter(each: typeof PIECES, wide: typeof PIECES): (ip: string) => boolean {
  const visitors = new SlidingWindowLimiter(each), networks = new SlidingWindowLimiter(wide);
  return (ip) => {
    const net = network(ip);
    if (!visitors.peek(ip) || (net && !networks.peek(net))) return false;
    visitors.record(ip);
    if (net) networks.record(net);
    return true;
  };
}

const BY_EMAIL = `Please email ${SUPPORT_EMAIL} instead.`;

export function helpRoutes({ save = addHelpRequest, mail = mailHelpRequest } = {}): Hono<AppEnv> {
  const mayAsk = limiter(REQUESTS, WIDE_REQUESTS);
  const maySend = limiter(PIECES, WIDE_PIECES);
  const mayStart = limiter(WEBSITES, WIDE_WEBSITES);
  const TOO_MANY = { ok: false, error: "Too many at once. Please try again tomorrow." };
  const help = new Hono<AppEnv>();

  help.post("/website/:id/:n", async (c, next) => {
    // Before the body: these are megabytes from anybody.
    if (!maySend(clientIp(c))) return c.json(TOO_MANY, 429);
    await next();
  }, jsonBodyLimit(PIECE_MAX_CHARS + 1024), async (c) => {
    const { id, n: asked } = c.req.param();
    const n = pieceOf(id, asked);
    if (n === null) return c.json({ ok: false, error: "Not found" }, 404);
    const box = ((await c.req.json().catch(() => null)) as { box?: unknown } | null)?.box;
    if (!isBox(box)) return c.json({ ok: false, error: "Malformed piece" }, 400);
    if (!isStarted(id) && !mayStart(clientIp(c))) return c.json(TOO_MANY, 429);
    const put = putPiece(id, n, box, ASKED_FOR_HELP);
    if (put !== "ok") {
      const { status, ...said } = REFUSED[put];
      return c.json({ ok: false, ...said }, status);
    }
    return c.json({ ok: true, data: { until: null } });
  });

  // Four bytes a character at most, twice over for JSON escapes.
  help.post("/", jsonBodyLimit(40 * 1024), async (c) => {
    const parsed = parseHelpRequest(await c.req.json().catch(() => null));
    if (!parsed.ok) return c.json({ ok: false, error: parsed.error }, 400);
    const { email, ...rest } = parsed.request;
    const replyTo = email ? plainAddressOrNull(email) : null;
    if (email && !replyTo) return c.json({ ok: false, error: "Check the email address." }, 400);

    // After the checks, so a mistyped number does not use up the allowance.
    if (!mayAsk(clientIp(c))) return c.json({ ok: false, error: `We can't take more messages from here right now. ${BY_EMAIL}` }, 429);

    const key = rest.design ? takeForHelp(sentSiteKeys(rest.design).id) : null;
    const saved = save({ ...rest, ...(replyTo ? { email: replyTo } : {}) }, key);
    if (!saved) return c.json({ ok: false, error: `Your message could not be saved. ${BY_EMAIL}` }, 503);
    void mail(saved);
    return c.json({ ok: true, data: { website: key !== null } });
  });

  return help;
}
