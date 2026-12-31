/**
 * What the desk may not do that a command may. It is opened from a phone with a sign-in that could
 * be stolen, so it holds nothing that cannot be undone, and only so much of the rest in an hour.
 */

import type { MiddlewareHandler } from "hono";
import { SlidingWindowLimiter } from "../http/rate-limit.js";
import { getRecordedFeedSigner } from "../event/feed-signer-record.js";
import { isAbout, takedownOf } from "../report/opened.js";
import { siteOwnerRefusal } from "../site/site-owner-rule.js";
import { contentReportsHealth, getReport, listReports, rankOf, worstRankOf, type StoredReport } from "../report/store.js";
import { canonicalId, getTakedown, type TakedownKind } from "../takedown/store.js";
import type { DeskEnv } from "./access.js";
import { noteChange } from "./trail.js";

const HOUR = 60 * 60_000;
export const HIDES_AN_HOUR = 20;
export const PUT_BACKS_AN_HOUR = 5;
/** Far more than one person reads. Each report can hold somebody's address. */
export const READS_AN_HOUR = 200;
const hourly = (limit: number) => new SlidingWindowLimiter([{ limit, windowMs: HOUR }], 1);
let [hides, putBacks, reads, readAlarms] = [hourly(HIDES_AN_HOUR), hourly(PUT_BACKS_AN_HOUR), hourly(READS_AN_HOUR), hourly(1)];

/** Whole things only. A single file is told apart by looking at it, which the desk never does. */
const DESK_KINDS: readonly string[] = ["event", "site", "account"] satisfies TakedownKind[];

/** A child or a private image: rank 0 and 1. */
const isWorst = (rank: number): boolean => rank < 2;

/** The report is about this, or about something this account made. By our own records, never by what its page says. */
function concerns(t: StoredReport["target"], kind: TakedownKind, id: string): boolean {
  if (isAbout(t, kind, id)) return true;
  const named = kind === "account" ? takedownOf(t) : null;
  if (named?.kind === "site") return siteOwnerRefusal(named.id, id) === null;
  return named?.kind === "event" && (getRecordedFeedSigner(named.id)?.creatorAddress === id || !!getTakedown(kind, id)?.events?.includes(named.id));
}

/** Taken down as one of the two worst, or ever reported as one. Also when a report that could say so is gone. */
export function onlyByCommand(kind: TakedownKind, id: string): boolean {
  const row = getTakedown(kind, id);
  if (!row) return false;
  const said = [{ reason: row.reason, report: row.report }, ...(row.also ?? [])];
  if (said.some((s) => isWorst(rankOf(s.reason))) || contentReportsHealth().unreadable !== 0) return true;
  const answers = said.flatMap((s) => (s.report ? [getReport(s.report)] : []));
  return answers.some((r) => !r || isWorst(worstRankOf(r))) || listReports().some((r) => isWorst(worstRankOf(r)) && concerns(r.target, kind, id));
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
  const [kind, report] = [kindIn(b)!, typeof b.report === "string" ? getReport(b.report) : null];
  const id = typeof b.id === "string" ? canonicalId(kind, b.id) : null;
  if (!id || !report || !concerns(report.target, kind, id)) {
    return c.json({ ok: false, error: "Hiding something here starts from a report about it, or about something the account made. For anything else, ask for a command." }, 400);
  }
  if (!hides.allow("all")) return c.json({ ok: false, error: `The desk hides at most ${HIDES_AN_HOUR} things an hour. For more now, ask for a command.` }, 429);
  return next();
};

export const putBackAtDesk: MiddlewareHandler<DeskEnv> = async (c, next) => {
  const b = await body(c);
  const kind = kindIn(b);
  if (!kind) return c.json({ ok: false, error: "Only an event, a website or an account can be put back here." }, 400);
  const id = typeof b.id === "string" ? canonicalId(kind, b.id) : null;
  if (!id) return c.json({ ok: false, error: `Not a valid ${kind} id` }, 400);
  if (onlyByCommand(kind, id)) {
    return c.json({ ok: false, error: "This was about a child or a private image, or the report that would say so cannot be read, so it cannot be put back from here. It needs a command." }, 403);
  }
  if (!putBacks.allow("all")) return c.json({ ok: false, error: `The desk puts back at most ${PUT_BACKS_AN_HOUR} things an hour. For more now, ask for a command.` }, 429);
  return next();
};

/** One report opened. The list itself holds no address and no words, so it is not counted. */
export const readAtDesk: MiddlewareHandler<DeskEnv> = async (c, next) => {
  if (c.req.param("id") === "queue" || reads.allow("all")) return next();
  if (readAlarms.allow("all")) noteChange(`desk:${c.get("deskPerson")}`, `${READS_AN_HOUR} reports were opened within an hour, so no more open for now`);
  return c.json({ ok: false, error: `The desk opens at most ${READS_AN_HOUR} reports an hour. Wait a little, or ask for a command.` }, 429);
};

export function _resetDeskLimitsForTest(): void {
  [hides, putBacks, reads, readAlarms] = [hourly(HIDES_AN_HOUR), hourly(PUT_BACKS_AN_HOUR), hourly(READS_AN_HOUR), hourly(1)];
}
