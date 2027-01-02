/**
 * Reports and complaints people send us (`packages/shared/src/report/content-report.ts`).
 *
 *   .data/content-reports/{id}.json - one file per report, fsynced before the reporter is told it arrived.
 *
 * MUST SURVIVE RESTARTS: a lost open report is something illegal nobody looks at, and for a private
 * sexual image a legal deadline missed without anyone knowing. A file that will not parse is never
 * overwritten and `/api/health` `contentReports` alarms; it alarms too while a report waits past its
 * time or could not be emailed to us.
 *
 * It holds what a stranger wrote, about anyone, perhaps with their email address. So: owner-only
 * files, no IP address, and each closed report is deleted a year after it was closed.
 */

import { randomBytes } from "node:crypto";
import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { REPORT_REASONS, type ContentReportInput } from "@woco/shared";
import { writeJsonAtomic } from "../marketing/persist.js";

const DIR = join(process.cwd(), ".data", "content-reports");
const TAG = "content-reports";
const FILE_RE = /^[0-9A-Z]{10}\.json$/;

/** Kept after closing for a repeat report or an appeal. The privacy policy states this period. */
export const CLOSED_RETENTION_MS = 365 * 24 * 60 * 60_000;
/** An email that has not gone out by now is an alarm: nobody has been told about the report. */
export const UNSENT_ALARM_MS = 30 * 60_000;

/** Bounds the disk (about 20 KB each at most). At half of it the alarm goes off, while reports are still being taken. */
export const MAX_OPEN = 5_000;

/** What was done. `nothing-found` is a decision too, and the reporter may appeal it. */
export const REPORT_OUTCOMES = ["removed", "limited", "nothing-found", "answered", "passed-on", "duplicate"] as const;
export type ReportOutcome = (typeof REPORT_OUTCOMES)[number];

/**
 * What a report can be handled as: any kind the form offers, and one it cannot, a complaint about how
 * we handled a private sexual image. The law wants that one answered faster than other complaints.
 */
export const HANDLED_KINDS = [
  ...REPORT_REASONS,
  { id: "intimate-complaint", label: "A complaint about how we handled a private sexual image", dueHours: 24 },
] as const;
export type HandledKind = (typeof HANDLED_KINDS)[number]["id"];

/** What hiding a page does not do. Each is done by hand, and ticked on the report it answers. */
export const FOLLOW_UPS = ["cloudflare", "copies", "reporter-told", "holder-told"] as const;
export type FollowUp = (typeof FOLLOW_UPS)[number];

/** A decision that was taken back, kept for the next person who asks why. */
export interface PastDecision {
  outcome: ReportOutcome;
  note?: string;
  closedAt: string;
  closedBy: string;
  reopenedAt: string;
  reopenedBy: string;
  why: string;
}

export interface StoredReport extends ContentReportInput {
  v: 1;
  /** Also the reference the reporter is given. */
  id: string;
  createdAt: string;
  state: "open" | "closed";
  /** When the email about it left for our own inbox. */
  sentAt?: string;
  outcome?: ReportOutcome;
  note?: string;
  closedAt?: string;
  closedBy?: string;
  /** Our own reading of what it is. `reason` stays what the reporter chose. */
  handledAs?: HandledKind;
  /** Each time that reading changed, oldest first. */
  regraded?: { from: string; to: HandledKind; by: string; at: string; why?: string }[];
  /** Oldest first. */
  past?: PastDecision[];
  /** Done by hand, and when. */
  ticks?: Partial<Record<FollowUp, { by: string; at: string }>>;
}

const rows = new Map<string, StoredReport>();
const unreadable = new Set<string>();
let dirUnreadable = false;
let loaded = false;

const isDate = (x: unknown): x is string => typeof x === "string" && !Number.isNaN(Date.parse(x));

function isStored(x: unknown, id: string): x is StoredReport {
  const r = x as Partial<StoredReport> | null;
  return (
    !!r && r.v === 1 && r.id === id && isDate(r.createdAt) && typeof r.reason === "string" && typeof r.details === "string" &&
    typeof r.target?.kind === "string" && (r.state === "open" || (r.state === "closed" && isDate(r.closedAt)))
  );
}

function ensureLoaded(): void {
  if (loaded) return;
  loaded = true;
  if (!existsSync(DIR)) return;
  let names: string[];
  try {
    names = readdirSync(DIR).filter((n) => FILE_RE.test(n));
  } catch (err) {
    dirUnreadable = true;
    console.error(`[content-reports] ${DIR} cannot be listed - open reports are not being watched until it is restored:`, err);
    return;
  }
  for (const name of names) {
    const id = name.slice(0, -5);
    try {
      const r = JSON.parse(readFileSync(join(DIR, name), "utf-8")) as unknown;
      if (!isStored(r, id)) throw new Error("unrecognised shape");
      rows.set(id, r);
    } catch (err) {
      unreadable.add(id);
      console.error(`[content-reports] ${name} is unreadable and left untouched:`, err instanceof Error ? err.message : err);
    }
  }
}

function save(r: StoredReport): boolean {
  if (!writeJsonAtomic(join(DIR, `${r.id}.json`), r, TAG)) return false;
  rows.set(r.id, r);
  return true;
}

/** Read out over a phone or typed from a screenshot, so no letters that look like digits. */
const REF_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";

function newId(): string {
  for (;;) {
    const id = Array.from(randomBytes(10), (b) => REF_ALPHABET[b % 32]).join("");
    if (!rows.has(id) && !unreadable.has(id)) return id;
  }
}

const openCount = (): number => {
  let n = 0;
  for (const r of rows.values()) if (r.state === "open") n++;
  return n;
};

/** Null when it could not be put on disk: the reporter must then be told, not thanked. */
export function addReport(input: ContentReportInput, now = Date.now()): StoredReport | null {
  ensureLoaded();
  if (dirUnreadable || openCount() >= MAX_OPEN) return null;
  const r: StoredReport = { v: 1, id: newId(), createdAt: new Date(now).toISOString(), state: "open", ...input };
  return save(r) ? { ...r } : null;
}

export function getReport(id: string): StoredReport | null {
  ensureLoaded();
  const r = rows.get(id);
  return r ? { ...r } : null;
}

/** Newest first. */
export function listReports(state?: "open" | "closed"): StoredReport[] {
  ensureLoaded();
  return [...rows.values()]
    .filter((r) => !state || r.state === state)
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
    .map((r) => ({ ...r }));
}

export function markSent(id: string, now = Date.now()): boolean {
  ensureLoaded();
  const r = rows.get(id);
  return !!r && (r.sentAt ? true : save({ ...r, sentAt: new Date(now).toISOString() }));
}

/** Reports whose email has not gone out, most serious first: only so many go in an hour, and a flood must not hold back the worst. */
export function unsentReports(): StoredReport[] {
  return listReports("open").filter((r) => !r.sentAt).sort(byUrgency);
}

export type CloseResult = { ok: true; report: StoredReport } | { ok: false; why: "missing" | "closed" | "not-saved" };

export function closeReport(id: string, by: string, outcome: ReportOutcome, note = "", now = Date.now()): CloseResult {
  ensureLoaded();
  const r = rows.get(id);
  if (!r) return { ok: false, why: "missing" };
  if (r.state === "closed") return { ok: false, why: "closed" };
  const closed: StoredReport = {
    ...r,
    state: "closed",
    outcome,
    closedAt: new Date(now).toISOString(),
    closedBy: by,
    ...(note ? { note } : {}),
  };
  return save(closed) ? { ok: true, report: { ...closed } } : { ok: false, why: "not-saved" };
}

export type ChangeResult = { ok: true; report: StoredReport } | { ok: false; why: "missing" | "open" | "closed" | "not-saved" | "no-reason" };

/** Closing is one press, so it can be taken back. What was decided stays on the report. */
export function reopenReport(id: string, by: string, why: string, now = Date.now()): ChangeResult {
  ensureLoaded();
  const r = rows.get(id);
  if (!r) return { ok: false, why: "missing" };
  if (r.state === "open") return { ok: false, why: "open" };
  const { outcome, note, closedAt, closedBy, ...rest } = r;
  const past: PastDecision = {
    outcome: outcome!, ...(note ? { note } : {}), closedAt: closedAt!, closedBy: closedBy ?? "",
    reopenedAt: new Date(now).toISOString(), reopenedBy: by, why,
  };
  const open: StoredReport = { ...rest, state: "open", past: [...(r.past ?? []), past] };
  return save(open) ? { ok: true, report: { ...open } } : { ok: false, why: "not-saved" };
}

/**
 * A reporter picks the kind in a hurry, and the kind decides how long it may wait. Making one of the
 * two worst into something less needs a sentence.
 */
export function handleReportAs(id: string, by: string, kind: HandledKind, why = "", now = Date.now()): ChangeResult {
  ensureLoaded();
  const r = rows.get(id);
  if (!r) return { ok: false, why: "missing" };
  if (r.state === "closed") return { ok: false, why: "closed" };
  const from = kindOf(r);
  if (from === kind) return { ok: true, report: { ...r } };
  if (!why && rankOf(from) < 2 && rankOf(kind) > rankOf(from)) return { ok: false, why: "no-reason" };
  const step = { from, to: kind, by, at: new Date(now).toISOString(), ...(why ? { why } : {}) };
  const next: StoredReport = { ...r, handledAs: kind, regraded: [...(r.regraded ?? []), step] };
  return save(next) ? { ok: true, report: { ...next } } : { ok: false, why: "not-saved" };
}

/** Also on a closed report: telling people often comes after the decision. The first tick of a step stands. */
export function tickReport(id: string, step: FollowUp, done: boolean, by: string, now = Date.now()): ChangeResult {
  ensureLoaded();
  const r = rows.get(id);
  if (!r) return { ok: false, why: "missing" };
  if (!!r.ticks?.[step] === done) return { ok: true, report: { ...r } };
  const { [step]: _was, ...others } = r.ticks ?? {};
  const next: StoredReport = { ...r, ticks: { ...others, ...(done ? { [step]: { by, at: new Date(now).toISOString() } } : {}) } };
  return save(next) ? { ok: true, report: { ...next } } : { ok: false, why: "not-saved" };
}

/** Deletes closed reports past their period, each only once `mayGo` says so. Returns how many went. */
export function sweepClosedReports(mayGo: (r: StoredReport) => boolean, now = Date.now()): number {
  ensureLoaded();
  let gone = 0;
  for (const [id, r] of rows) {
    if (r.state !== "closed" || now - Date.parse(r.closedAt!) < CLOSED_RETENTION_MS) continue;
    try {
      if (!mayGo(r)) {
        console.error(`[content-reports] ${id} is past its period but is kept: what it says could not be noted on what is hidden`);
        continue;
      }
      rmSync(join(DIR, `${id}.json`), { force: true });
      rows.delete(id);
      gone++;
    } catch (err) {
      console.error(`[content-reports] ${id} is past its period but could not be deleted:`, err);
    }
  }
  return gone;
}

export const kindOf = (r: StoredReport): string => r.handledAs ?? r.reason;

/** The worst it was ever said to be, by the reporter or by us: what has to be answered before it may close. */
export const worstKindOf = (r: StoredReport): string =>
  [r.reason, kindOf(r), ...(r.regraded ?? []).flatMap((s) => [s.from, s.to])].reduce((a, b) => (rankOf(b) < rankOf(a) ? b : a));
export const worstRankOf = (r: StoredReport): number => rankOf(worstKindOf(r));

/** An id a later build retired is treated as urgent rather than as nothing. */
const hoursFor = (kind: string): number => HANDLED_KINDS.find((k) => k.id === kind)?.dueHours ?? 24;

/** Reopening gives a day to look again, and never more time than a report still had. */
const REOPENED_MS = 24 * 60 * 60_000;

export function dueAt(r: StoredReport): number {
  const first = Date.parse(r.createdAt) + hoursFor(kindOf(r)) * 60 * 60_000;
  const again = r.past?.at(-1)?.reopenedAt;
  return again && Date.parse(again) > first ? Date.parse(again) + REOPENED_MS : first;
}

/**
 * Lower is worse. Time alone cannot order them: most kinds share the same day, so one about a child
 * would wait behind every report of a scam sent a minute before it.
 */
export function rankOf(kind: string): number {
  if (kind === "child-abuse") return 0;
  if (kind === "intimate") return 1;
  return hoursFor(kind) <= 24 ? 2 : 3;
}

export const byUrgency = (a: StoredReport, b: StoredReport): number => rankOf(kindOf(a)) - rankOf(kindOf(b)) || dueAt(a) - dueAt(b);

/** Public, so counts only, and never how many are open or what they are about. */
export function contentReportsHealth(now = Date.now()) {
  ensureLoaded();
  const open = [...rows.values()].filter((r) => r.state === "open");
  const overdue = open.filter((r) => now >= dueAt(r)).length;
  const unsent = open.filter((r) => !r.sentAt && now - Date.parse(r.createdAt) >= UNSENT_ALARM_MS).length;
  return {
    ok: !dirUnreadable && unreadable.size === 0 && overdue === 0 && unsent === 0 && open.length < MAX_OPEN / 2,
    filling: open.length >= MAX_OPEN / 2,
    overdue,
    unsent,
    unreadable: dirUnreadable ? "all" : unreadable.size,
  };
}

/** Tests only: read the directory again as a restart would. */
export function _reloadForTest(): void {
  rows.clear();
  unreadable.clear();
  dirUnreadable = false;
  loaded = false;
}
