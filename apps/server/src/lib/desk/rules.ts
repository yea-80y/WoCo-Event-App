/**
 * What the desk may not do that a command may. It is opened from a phone with a sign-in that could
 * be stolen, so it holds nothing that cannot be undone, and only so much of the rest in an hour.
 */

import type { Context, MiddlewareHandler } from "hono";
import { SlidingWindowLimiter } from "../http/rate-limit.js";
import { concerns, onlyByCommand } from "../report/opened.js";
import { getReport } from "../report/store.js";
import { canonicalId, getTakedown, type TakedownKind } from "../takedown/store.js";
import type { DeskEnv } from "./access.js";
import { noteChange } from "./trail.js";

/** An hour's worth for one person, tries included. Each report can hold somebody's address, and each page looked up an organiser's sales. */
export const AN_HOUR = { reads: 100, looks: 60, hides: 20, putBacks: 5, changes: 200 } as const;
const WHAT = { reads: "reports opened", looks: "pages looked up", hides: "things hidden", putBacks: "things put back", changes: "changes to reports" } as const;

type Counted = keyof typeof AN_HOUR;
const HOUR = 60 * 60_000;
const hourly = (limit: number) => new SlidingWindowLimiter([{ limit, windowMs: HOUR }], 1);
const fresh = () => Object.fromEntries(Object.entries(AN_HOUR).map(([k, n]) => [k, { count: hourly(n), said: hourly(1) }])) as Record<Counted, { count: SlidingWindowLimiter; said: SlidingWindowLimiter }>;
let limits = fresh();

/** A refusal when the hour is used up. The first one is also emailed: it may not be the owner who used it up. */
function tooMany(c: Context<DeskEnv>, what: Counted): Response | null {
  if (limits[what].count.allow("all")) return null;
  const text = `${AN_HOUR[what]} ${WHAT[what]}`;
  if (limits[what].said.allow("all")) noteChange(`desk:${c.get("deskPerson")}`, `the limit was reached: ${text}, or tried, within an hour`);
  return c.json({ ok: false, error: `The desk stops at ${text} an hour, tries included. Wait a little, or ask for a command.` }, 429);
}

/** Whole things only. A single file is told apart by looking at it, which the desk never does. */
const DESK_KINDS: readonly string[] = ["event", "site", "account"] satisfies TakedownKind[];

type Named = { kind: TakedownKind; id: string; body: Record<string, unknown> };

async function named(c: Context<DeskEnv>): Promise<Named | string> {
  const b = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
  if (typeof b?.kind !== "string" || !DESK_KINDS.includes(b.kind) || b.refs !== undefined) return "Only an event, a website or an account can be hidden or put back here. A single file needs a command.";
  const kind = b.kind as TakedownKind;
  const id = typeof b.id === "string" ? canonicalId(kind, b.id) : null;
  return id ? { kind, id, body: b } : `Not a valid ${kind} id`;
}

/** Looking at a page or hiding it starts from a report about it: nobody goes through the organisers one by one from here. */
const fromReport = (what: "looks" | "hides"): MiddlewareHandler<DeskEnv> => async (c, next) => {
  const n = await named(c);
  if (typeof n === "string") return c.json({ ok: false, error: n }, 400);
  const report = typeof n.body.report === "string" ? getReport(n.body.report) : null;
  if (!report || !concerns(report.target, n.kind, n.id)) {
    return c.json({ ok: false, error: "This starts from a report about it, or about something the account made. For anything else, ask for a command." }, 400);
  }
  return tooMany(c, what) ?? next();
};
export const lookAtDesk = fromReport("looks");
export const hideAtDesk = fromReport("hides");

export const putBackAtDesk: MiddlewareHandler<DeskEnv> = async (c, next) => {
  const n = await named(c);
  if (typeof n === "string") return c.json({ ok: false, error: n }, 400);
  const row = getTakedown(n.kind, n.id);
  if (row && onlyByCommand()(row)) {
    return c.json({ ok: false, error: "This was about a child or a private image, or what would say so cannot be read, so it cannot be put back from here. It needs a command." }, 403);
  }
  return tooMany(c, "putBacks") ?? next();
};

/** One report opened. The list itself holds no address and no words, so it is not counted. */
export const readAtDesk: MiddlewareHandler<DeskEnv> = async (c, next) => (c.req.param("id") === "queue" ? null : tooMany(c, "reads")) ?? next();

export const changeAtDesk: MiddlewareHandler<DeskEnv> = async (c, next) => tooMany(c, "changes") ?? next();

/** What was hidden can still be fetched elsewhere by its Swarm address, and nobody at the desk has a use for one. */
export const withoutFiles: MiddlewareHandler<DeskEnv> = async (c, next) => {
  await next();
  const kept = JSON.stringify(await c.res.json(), (k, v: unknown) => (k === "refs" || k === "feedSigner" ? undefined : typeof v === "string" ? v.replace(/[0-9a-f]{64}/gi, "(a file)") : v));
  c.res = new Response(kept, { status: c.res.status, headers: c.res.headers });
};

export function _resetDeskLimitsForTest(): void {
  limits = fresh();
}
