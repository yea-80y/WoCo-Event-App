/**
 * What the desk may not do that a command may. It is opened from a phone with a sign-in that could
 * be stolen, so it holds nothing that cannot be undone, and only so much of the rest in an hour.
 */

import type { MiddlewareHandler } from "hono";
import { SlidingWindowLimiter } from "../http/rate-limit.js";
import { isAbout } from "../report/opened.js";
import { getReport, listReports, rankOf, worstRankOf } from "../report/store.js";
import { canonicalId, getTakedown, type TakedownKind } from "../takedown/store.js";
import type { DeskEnv } from "./access.js";

const HOUR = 60 * 60_000;
export const HIDES_AN_HOUR = 20;
export const PUT_BACKS_AN_HOUR = 5;
let hides = new SlidingWindowLimiter([{ limit: HIDES_AN_HOUR, windowMs: HOUR }], 1);
let putBacks = new SlidingWindowLimiter([{ limit: PUT_BACKS_AN_HOUR, windowMs: HOUR }], 1);

/** Whole things only. A single file is told apart by looking at it, which the desk never does. */
const DESK_KINDS: readonly string[] = ["event", "site", "account"] satisfies TakedownKind[];

/** A child or a private image: rank 0 and 1. */
const isWorst = (rank: number): boolean => rank < 2;

/** Taken down as one of the two worst, or ever reported as one, whichever report it answers. */
export function onlyByCommand(kind: TakedownKind, rawId: string): boolean {
  const id = canonicalId(kind, rawId);
  const row = id ? getTakedown(kind, id) : null;
  if (!id || !row) return false;
  const answers = row.report ? getReport(row.report) : null;
  return isWorst(rankOf(row.reason)) || (!!answers && isWorst(worstRankOf(answers))) || listReports().some((r) => isAbout(r.target, kind, id) && isWorst(worstRankOf(r)));
}

const body = async (c: { req: { json(): Promise<unknown> } }): Promise<Record<string, unknown>> => {
  const b = await c.req.json().catch(() => null);
  return b && typeof b === "object" ? (b as Record<string, unknown>) : {};
};
const kindIn = (b: Record<string, unknown>): TakedownKind | null => (typeof b.kind === "string" && DESK_KINDS.includes(b.kind) ? (b.kind as TakedownKind) : null);
const NOT_HERE = "Only an event, a website or an account can be hidden here. A single file needs a command.";

export const lookAtDesk: MiddlewareHandler<DeskEnv> = async (c, next) => {
  const b = await body(c);
  if (!kindIn(b) || b.refs !== undefined) return c.json({ ok: false, error: NOT_HERE }, 400);
  return next();
};

export const hideAtDesk: MiddlewareHandler<DeskEnv> = async (c, next) => {
  const b = await body(c);
  if (!kindIn(b) || b.refs !== undefined) return c.json({ ok: false, error: NOT_HERE }, 400);
  if (typeof b.report !== "string" || !b.report) return c.json({ ok: false, error: "Hiding something here starts from a report about it." }, 400);
  if (!hides.allow("all")) return c.json({ ok: false, error: `The desk hides at most ${HIDES_AN_HOUR} things an hour. For more now, ask for a command.` }, 429);
  return next();
};

export const putBackAtDesk: MiddlewareHandler<DeskEnv> = async (c, next) => {
  const b = await body(c);
  const kind = kindIn(b);
  if (!kind) return c.json({ ok: false, error: "Only an event, a website or an account can be put back here." }, 400);
  if (onlyByCommand(kind, typeof b.id === "string" ? b.id : "")) {
    return c.json({ ok: false, error: "This was about a child or a private image, so it cannot be put back from here. It needs a command." }, 403);
  }
  if (!putBacks.allow("all")) return c.json({ ok: false, error: `The desk puts back at most ${PUT_BACKS_AN_HOUR} things an hour. For more now, ask for a command.` }, 429);
  return next();
};

export function _resetDeskLimitsForTest(): void {
  hides = new SlidingWindowLimiter([{ limit: HIDES_AN_HOUR, windowMs: HOUR }], 1);
  putBacks = new SlidingWindowLimiter([{ limit: PUT_BACKS_AN_HOUR, windowMs: HOUR }], 1);
}
