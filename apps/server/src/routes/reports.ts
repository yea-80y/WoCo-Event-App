/**
 * POST /api/reports - a report or complaint from anyone, signed in or not.
 *
 * Never refused for want of a name, an account or an email address (Online Safety Act s.20, s.21).
 * The reporter gets a reference and a time to expect only once the report is on disk; the email to
 * us follows, and is retried from disk.
 */

import { Hono } from "hono";
import { parseContentReport, reportReason, SUPPORT_EMAIL } from "@woco/shared";
import type { AppEnv } from "../types.js";
import { jsonBodyLimit } from "../lib/http/body-limit.js";
import { clientIp } from "../lib/http/client-ip.js";
import { SlidingWindowLimiter } from "../lib/http/rate-limit.js";
import { plainAddressOrNull } from "../lib/email/plain-address.js";
import { addReport } from "../lib/report/store.js";
import { notifyReport } from "../lib/report/notify.js";

const MINUTE = 60_000;
/** Someone reporting several pages of one organiser in a sitting stays under it. */
const PER_VISITOR = [{ limit: 10, windowMs: 10 * MINUTE }, { limit: 40, windowMs: 24 * 60 * MINUTE }];
/**
 * One IPv6 customer can hold a /48, which is 65,536 visitors to the limit above. There is no limit over
 * everyone together: whoever filled it would stop other people reporting. The inbox and the disk have
 * their own bounds (`notify.ts`, `store.ts`).
 */
const PER_NETWORK = [{ limit: 120, windowMs: 24 * 60 * MINUTE }];
const network = (ip: string): string | null => (ip.endsWith("::/64") ? `${ip.split(":").slice(0, 3).join(":")}::/48` : null);

const BY_EMAIL = `Please email ${SUPPORT_EMAIL} instead.`;

export function reportsRoutes({ save = addReport, notify = notifyReport } = {}): Hono<AppEnv> {
  const visitors = new SlidingWindowLimiter(PER_VISITOR);
  const networks = new SlidingWindowLimiter(PER_NETWORK);
  const reports = new Hono<AppEnv>();

  // Four bytes a character at most, twice over for JSON escapes, plus the short fields.
  reports.post("/", jsonBodyLimit(40 * 1024), async (c) => {
    const parsed = parseContentReport(await c.req.json().catch(() => null));
    if (!parsed.ok) return c.json({ ok: false, error: parsed.error }, 400);

    const { email, ...rest } = parsed.report;
    const replyTo = email ? plainAddressOrNull(email) : null;
    if (email && !replyTo) return c.json({ ok: false, error: "Check the email address, or leave it empty." }, 400);

    // After the checks, so a mistyped form does not use up the allowance.
    const ip = clientIp(c);
    const wide = network(ip);
    if (!visitors.peek(ip) || (wide && !networks.peek(wide))) {
      return c.json({ ok: false, error: `We can't take more reports from here right now. ${BY_EMAIL}` }, 429);
    }
    visitors.record(ip);
    if (wide) networks.record(wide);

    const saved = save({ ...rest, ...(replyTo ? { email: replyTo } : {}) });
    if (!saved) return c.json({ ok: false, error: `Your report could not be saved. ${BY_EMAIL}` }, 503);
    void notify(saved);

    console.log(`[content-reports] ${saved.id} received`);
    return c.json({ ok: true, data: { reference: saved.id, dueHours: reportReason(saved.reason)!.dueHours } });
  });

  return reports;
}
