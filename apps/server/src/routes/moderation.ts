/**
 * Reports, and taking things down and putting them back: the handlers behind both doors, the
 * operator's commands (`/api/ops`) and the safety desk. A door decides who may enter and who is
 * deciding; nothing else differs, so what one refuses the other refuses too.
 */

import { Hono, type Context, type Env } from "hono";
import { cleanRefs, previewTakedown, putBack, takeDown, type TakedownDeps } from "../lib/takedown/actions.js";
import { liveTakedownDeps, stillHidden } from "../lib/takedown/actions-live.js";
import { gatewayDenyHealth, gatewayExtras } from "../lib/takedown/gateway-deny.js";
import { canonicalId, listTakedowns, TAKEDOWN_KINDS, takedownsHealth, type TakedownKind } from "../lib/takedown/store.js";
import { recordNca, type NcaAnswer } from "../lib/report/nca-record.js";
import { hiddenBy, onlyByCommand, openedReport } from "../lib/report/opened.js";
import { reportQueue } from "../lib/report/queue.js";
import {
  closeReport, contentReportsHealth, FOLLOW_UPS, getReport, HANDLED_KINDS, handleReportAs, kindOf, listReports, reopenReport, REPORT_OUTCOMES, tickReport, worstRankOf,
  type ReportOutcome,
} from "../lib/report/store.js";

type Body = Record<string, unknown> | null;

function field(body: Body, name: string, max: number): string {
  const v = body?.[name];
  return typeof v === "string" ? v.trim().slice(0, max) : "";
}

/** Never shortened: a check that read the whole of it and an action that read a part would be about two things. */
const idIn = (body: Body): string => (typeof body?.id === "string" && body.id.trim().length <= 100 ? body.id.trim() : "");

/** A command says who is deciding in its body: whoever holds the master token could be anyone. */
export const namedInBody = (_c: Context, body: Body): string => field(body, "by", 100);

// Reaches Stripe, Swarm and the gateway, so tests swap it.
let takedownDeps: TakedownDeps = liveTakedownDeps;
export function _setTakedownDepsForTest(fake: TakedownDeps | null): void {
  takedownDeps = fake ?? liveTakedownDeps;
}

const takedownKind = (x: unknown): TakedownKind | undefined => TAKEDOWN_KINDS.find((k) => k === x);
/** Each is looked at while the operator waits. */
const MAX_NAMED_REFS = 50;
const REFS_TEXT = `\`refs\` is a list of at most ${MAX_NAMED_REFS} Swarm addresses`;
function namedRefs(body: Body): string[] | null {
  const refs = body?.refs ?? [];
  return Array.isArray(refs) && refs.length <= MAX_NAMED_REFS && refs.every((h) => typeof h === "string") ? cleanRefs(refs as string[]) : null;
}
const NOT_CHANGED = {
  missing: "No report with that reference", open: "It is already open", closed: "It is closed: open it again first",
  "not-saved": "Not saved to disk: nothing changed", "no-reason": "`note` is required — why is it not what it was said to be?",
} as const;
const KINDS_TEXT = `\`kind\` is one of ${TAKEDOWN_KINDS.join(", ")}`;

/** The agency's number and the day it was given, or why nothing was sent. Null: neither, or not whole. */
function ncaAnswer(body: Body, now = Date.now()): NcaAnswer | null {
  const [number, reportedOn, none] = [field(body, "ncaNumber", 100), field(body, "ncaDate", 10), field(body, "ncaNone", 1_000)];
  if (!number) return none ? { none } : null;
  const day = /^\d{4}-\d{2}-\d{2}$/.test(reportedOn) ? Date.parse(reportedOn) : NaN;
  // An hour ahead: past midnight here in summer, the day has not begun yet in UTC.
  return !none && day <= now + 60 * 60_000 ? { number, reportedOn } : null;
}

/** What a change answers with: reading a whole report is a request of its own, which the desk counts. */
const brief = (r: { id: string; state: string }) => ({ id: r.id, state: r.state });

type Who<E extends Env> = (c: Context<E>, body: Body) => string;

/** Only for a command. The desk has no use for them, and one stolen look there must not show every reporter's address. */
export function commandOnlyRoutes<E extends Env>(who: Who<E>): Hono<E> {
  const routes = new Hono<E>();

  /** GET /content-reports[?state=open|closed] - reports and complaints, newest first. Holds reporters' addresses. */
  routes.get("/content-reports", (c) => {
    const state = c.req.query("state");
    if (state !== undefined && state !== "open" && state !== "closed") return c.json({ ok: false, error: "`state` is open or closed" }, 400);
    return c.json({ ok: true, data: { health: contentReportsHealth(), reports: listReports(state) } });
  });

  /** POST /takedowns/gateway-release   { by, ref } - let the gateway serve a file nothing here denies. */
  routes.post("/takedowns/gateway-release", async (c) => {
    const body = (await c.req.json().catch(() => null)) as Body;
    const by = who(c, body);
    const ref = canonicalId("ref", field(body, "ref", 80));
    if (!by) return c.json({ ok: false, error: "`by` is required — who decided this?" }, 400);
    if (!ref) return c.json({ ok: false, error: "`ref` is a 64-character Swarm address" }, 400);
    const released = await takedownDeps.releaseFromGateway([ref]);
    if (released.length === 0) return c.json({ ok: false, error: "Not released: a takedown still needs it, or the gateway did not answer" }, 409);
    console.warn(`[moderation] gateway serves ${ref} again, by ${by}`);
    return c.json({ ok: true, data: { ref } });
  });

  return routes;
}

/**
 * `who`: the person deciding, or "" when nobody is named. The caller has already let them in.
 * `did`: told of every change once it is made, in ids and our own words: nothing a stranger or the person typed.
 */
export function moderationRoutes<E extends Env>(who: Who<E>, did: (by: string, what: string) => void = () => {}): Hono<E> {
  const routes = new Hono<E>();

  /** GET /content-reports/queue - the open ones, a line for each page, most serious first. No addresses, nothing anybody typed. */
  routes.get("/content-reports/queue", (c) => c.json({ ok: true, data: { ...reportQueue(listReports("open"), hiddenBy()), health: contentReportsHealth() } }));

  /** GET /content-reports/:id - one report whole, with what is known about the page it names. Logged by its reference. */
  routes.get("/content-reports/:id", (c) => {
    const opened = openedReport(c.req.param("id"));
    if (!opened) return c.json({ ok: false, error: NOT_CHANGED.missing }, 404);
    console.log(`[moderation] content report ${opened.report.id} read by ${who(c, null) || "a command"}`);
    return c.json({ ok: true, data: opened });
  });

  /** POST /content-reports/:id/tick   { by, step, done } - something done by hand after hiding, or not done after all. */
  routes.post("/content-reports/:id/tick", async (c) => {
    const body = (await c.req.json().catch(() => null)) as Body;
    const by = who(c, body);
    const step = FOLLOW_UPS.find((s) => s === body?.step);
    if (!by) return c.json({ ok: false, error: "`by` is required — who did this?" }, 400);
    if (!step || typeof body?.done !== "boolean") return c.json({ ok: false, error: `\`step\` is one of ${FOLLOW_UPS.join(", ")}, and \`done\` is true or false` }, 400);
    const already = !!getReport(c.req.param("id"))?.ticks?.[step] === body.done;
    const ticked = tickReport(c.req.param("id"), step, body.done, by);
    if (!ticked.ok) return c.json({ ok: false, error: NOT_CHANGED[ticked.why] }, ticked.why === "missing" ? 404 : 503);
    if (!already) did(by, `report ${ticked.report.id}: "${step}" ${body.done ? "ticked" : "unticked"}`);
    return c.json({ ok: true, data: { report: brief(ticked.report) } });
  });

  /**
   * POST /content-reports/:id/handle-as   { by, kind, note? } - our own reading of what it is. The reporter's choice
   * stays beside it. `note` is asked for when it was about a child or a private image and is said not to be.
   */
  routes.post("/content-reports/:id/handle-as", async (c) => {
    const body = (await c.req.json().catch(() => null)) as Body;
    const by = who(c, body);
    if (!by) return c.json({ ok: false, error: "`by` is required — who decided this?" }, 400);
    const kind = HANDLED_KINDS.find((k) => k.id === body?.kind)?.id;
    if (!kind) return c.json({ ok: false, error: `\`kind\` is one of ${HANDLED_KINDS.map((k) => k.id).join(", ")}` }, 400);
    const was = getReport(c.req.param("id"));
    const done = handleReportAs(c.req.param("id"), by, kind, field(body, "note", 2_000));
    if (!done.ok && done.why === "no-reason") return c.json({ ok: false, error: NOT_CHANGED[done.why] }, 400);
    if (!done.ok) return c.json({ ok: false, error: NOT_CHANGED[done.why] }, done.why === "missing" ? 404 : done.why === "not-saved" ? 503 : 409);
    console.log(`[moderation] content report ${done.report.id} handled as ${kind} by ${by}`);
    if (was && kindOf(was) !== kind) did(by, `report ${done.report.id} is now handled as ${kind}`);
    return c.json({ ok: true, data: { report: brief(done.report), health: contentReportsHealth() } });
  });

  /** POST /content-reports/:id/reopen   { by, note } - the decision was wrong, or has to be looked at again. */
  routes.post("/content-reports/:id/reopen", async (c) => {
    const body = (await c.req.json().catch(() => null)) as Body;
    const [by, note] = [who(c, body), field(body, "note", 2_000)];
    if (!by || !note) return c.json({ ok: false, error: "`by` and `note` are required — who decided this, and why?" }, 400);
    const done = reopenReport(c.req.param("id"), by, note);
    if (!done.ok) return c.json({ ok: false, error: NOT_CHANGED[done.why] }, done.why === "missing" ? 404 : done.why === "not-saved" ? 503 : 409);
    console.log(`[moderation] content report ${done.report.id} opened again by ${by}`);
    did(by, `report ${done.report.id} opened again`);
    return c.json({ ok: true, data: { report: brief(done.report), health: contentReportsHealth() } });
  });

  /**
   * POST /content-reports/:id/close   { by, outcome, note?, ncaNumber? + ncaDate?, ncaNone? }
   *
   * Records the decision; it removes nothing by itself. `note` says why, for an appeal, and is asked
   * for with a private image. One about a child closes only with the National Crime Agency's number
   * and its date, or a sentence on why nothing was sent. Both also when it was only once said to be one.
   */
  routes.post("/content-reports/:id/close", async (c) => {
    const body = (await c.req.json().catch(() => null)) as Body;
    const by = who(c, body);
    if (!by) return c.json({ ok: false, error: "`by` is required — who decided this?" }, 400);
    const outcome = REPORT_OUTCOMES.find((o) => o === body?.outcome) as ReportOutcome | undefined;
    if (!outcome) return c.json({ ok: false, error: `\`outcome\` is one of ${REPORT_OUTCOMES.join(", ")}` }, 400);
    const note = field(body, "note", 2_000);
    const report = getReport(c.req.param("id"));
    if (report?.state === "open" && worstRankOf(report) === 0) {
      const answer = ncaAnswer(body);
      if (!answer) return c.json({ ok: false, error: "Say what the National Crime Agency was told: `ncaNumber` and `ncaDate` (YYYY-MM-DD, not in the future), or `ncaNone`, why nothing was sent" }, 400);
      if (!recordNca(report.id, report.target, by, answer)) return c.json({ ok: false, error: "The National Crime Agency record was not saved: the report is still open" }, 503);
    } else if (report?.state === "open" && worstRankOf(report) === 1 && !note) {
      return c.json({ ok: false, error: "`note` is required for a private image — what was done, and when?" }, 400);
    }
    const closed = closeReport(c.req.param("id"), by, outcome, note);
    if (!closed.ok) {
      if (closed.why === "not-saved") return c.json({ ok: false, error: "Not saved to disk: the report is still open" }, 503);
      return c.json({ ok: false, error: closed.why === "missing" ? "No report with that reference" : "Already closed" }, closed.why === "missing" ? 404 : 409);
    }
    console.log(`[moderation] content report ${closed.report.id} closed by ${by}: ${outcome}`);
    did(by, `report ${closed.report.id} closed: ${outcome}`);
    return c.json({ ok: true, data: { report: brief(closed.report), health: contentReportsHealth() } });
  });

  /** GET /takedowns - what is down now, and any file the gateway refuses that nothing here denies. */
  routes.get("/takedowns", (c) => {
    const asks = onlyByCommand();
    const takedowns = listTakedowns().map((t) => ({ ...t, onlyByCommand: asks(t) }));
    return c.json({ ok: true, data: { health: { ...takedownsHealth(), gateway: gatewayDenyHealth() }, takedowns, gatewayExtras: gatewayExtras() } });
  });

  /**
   * POST /takedowns/preview   { kind: event|site|account|ref, id, refs? }
   *
   * What it is, whose, what it has sold and what money is still held; its pictures, and any other files
   * named in `refs`, each with what to know about it first. Changes nothing. Its `confirm` goes into the
   * takedown: a takedown is always of something somebody has just looked at.
   */
  routes.post("/takedowns/preview", async (c) => {
    const body = (await c.req.json().catch(() => null)) as Body;
    const kind = takedownKind(body?.kind);
    if (!kind) return c.json({ ok: false, error: KINDS_TEXT }, 400);
    const refs = namedRefs(body);
    if (!refs) return c.json({ ok: false, error: REFS_TEXT }, 400);
    const p = await previewTakedown(kind, typeof body?.id === "string" ? body.id : "", takedownDeps, refs);
    return p ? c.json({ ok: true, data: p }) : c.json({ ok: false, error: `Not a valid ${kind} id` }, 400);
  });

  /**
   * POST /takedowns   { kind, id, by, reason, confirm, picture: "down"|"leave", report?, note?, refs? }
   *
   * Down at once and until put back. It cancels and refunds nothing: for a scam, cancel the event in
   * the same sitting (`/events/:id/cancel`). `picture` is asked for when the preview lists any; `refs` adds
   * other files to refuse on our gateway, the same ones as in the preview.
   */
  routes.post("/takedowns", async (c) => {
    const body = (await c.req.json().catch(() => null)) as Body;
    const kind = takedownKind(body?.kind);
    const [id, reason, confirm, report] = [idIn(body), field(body, "reason", 40), field(body, "confirm", 20), field(body, "report", 20)];
    const by = who(c, body);
    if (!kind) return c.json({ ok: false, error: KINDS_TEXT }, 400);
    if (!by) return c.json({ ok: false, error: "`by` is required — who decided this?" }, 400);
    if (report && !getReport(report)) return c.json({ ok: false, error: "No report with that reference" }, 404);
    const refs = namedRefs(body);
    if (!refs) return c.json({ ok: false, error: REFS_TEXT }, 400);
    const done = await takeDown({ kind, id, by, reason, confirm, note: field(body, "note", 2_000), picture: field(body, "picture", 10), refs, ...(report ? { report } : {}) }, takedownDeps);
    if (!done.ok) return c.json({ ok: false, error: done.error }, done.status);
    did(by, `${kind} ${done.row.id} hidden: ${reason}${report ? `, report ${report}` : ""}`);
    return c.json({ ok: true, data: { created: done.created, takedown: done.row, gatewayTold: done.gatewayTold, picturesLeft: done.picturesLeft, notes: done.notes } });
  });

  /** POST /takedowns/restore   { kind, id, by, note } - put it back, and say why. */
  routes.post("/takedowns/restore", async (c) => {
    const body = (await c.req.json().catch(() => null)) as Body;
    const kind = takedownKind(body?.kind);
    const [by, note] = [who(c, body), field(body, "note", 2_000)];
    if (!kind) return c.json({ ok: false, error: KINDS_TEXT }, 400);
    if (!by || !note) return c.json({ ok: false, error: "`by` and `note` are required — who decided this, and why?" }, 400);
    const done = await putBack(kind, idIn(body), by, note, takedownDeps, stillHidden);
    if (!done.ok) return c.json({ ok: false, error: done.error }, done.status);
    did(by, `${kind} ${canonicalId(kind, idIn(body))} put back`);
    return c.json({ ok: true, data: { stillRefused: done.stillRefused, stillHidden: done.stillHidden } });
  });

  return routes;
}
