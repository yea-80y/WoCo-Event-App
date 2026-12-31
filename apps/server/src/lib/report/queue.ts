/**
 * The open reports as the person at the desk should meet them: one line for each page reported,
 * the most serious first. It carries no reporter's address and nothing anybody typed, so that a
 * look at the list gives away as little as it can.
 */

import type { ReportTarget } from "@woco/shared";
import { byUrgency, dueAt, kindOf, worstRankOf, type StoredReport } from "./store.js";

export interface QueueLine {
  target: ReportTarget;
  /** Its most serious report decides these three. */
  kind: string;
  dueAt: string;
  overdue: boolean;
  /** Every kind reported about it, the most serious first. A line never hides one behind another. */
  kinds: { kind: string; count: number }[];
  /** Most serious first. */
  reports: string[];
  firstAt: string;
  lastAt: string;
  /** One decision may close them all: they are the same complaint, and not of a kind each looked at alone. */
  closeTogether: boolean;
  /** Already taken down. What was reported still has to be answered in time. */
  hidden: boolean;
}

export interface Queue {
  lines: QueueLine[];
  open: number;
  overdue: number;
  /** Nobody has been emailed about these: the desk is the only place they show. */
  unsent: number;
  kinds: { kind: string; count: number }[];
}

/** A report that names no page says where only in the reporter's words, so it is never taken for another. */
const pageOf = (r: StoredReport): string => (r.target.kind === "other" || !r.target.id ? `report:${r.id}` : `${r.target.kind}:${r.target.id}`);

/** `sorted`: most serious first, and the counts keep that order. */
function countKinds(sorted: StoredReport[]): { kind: string; count: number }[] {
  const n = new Map<string, number>();
  for (const r of sorted) n.set(kindOf(r), (n.get(kindOf(r)) ?? 0) + 1);
  return [...n].map(([kind, count]) => ({ kind, count }));
}

export function reportQueue(reports: StoredReport[], hiddenBy: (t: ReportTarget) => unknown, now = Date.now()): Queue {
  const open = reports.filter((r) => r.state === "open").sort(byUrgency);
  const pages = new Map<string, StoredReport[]>();
  for (const r of open) pages.set(pageOf(r), [...(pages.get(pageOf(r)) ?? []), r]);
  // A map keeps the order its keys arrived in, so each page already stands where its worst report does.
  const lines = [...pages.values()].map((rs): QueueLine => {
    const worst = rs[0]!, at = rs.map((r) => r.createdAt).sort(), kinds = countKinds(rs);
    return {
      target: worst.target, kind: kindOf(worst), dueAt: new Date(dueAt(worst)).toISOString(), overdue: rs.some((r) => now >= dueAt(r)),
      kinds, reports: rs.map((r) => r.id), firstAt: at[0]!, lastAt: at.at(-1)!,
      closeTogether: rs.length > 1 && kinds.length === 1 && rs.every((r) => worstRankOf(r) >= 2),
      hidden: hiddenBy(worst.target) !== null,
    };
  });
  return {
    lines, open: open.length, overdue: open.filter((r) => now >= dueAt(r)).length, unsent: open.filter((r) => !r.sentAt).length,
    kinds: countKinds(open),
  };
}
