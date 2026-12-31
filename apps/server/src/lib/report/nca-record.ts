/**
 * What was done about each report of child sexual abuse: the number the National Crime Agency gave
 * ours, or why none was sent.
 *
 *   .data/nca-reports/{report reference}.json
 *
 * MUST SURVIVE RESTARTS. The law has the number kept five years, long after the report it came from
 * is deleted, so it has a file of its own. It holds no reporter and nothing anybody wrote to us.
 */

import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { ReportTarget } from "@woco/shared";
import { writeJsonAtomic } from "../marketing/persist.js";

const DIR = join(process.cwd(), ".data", "nca-reports");
const TAG = "nca-reports";
const FILE_RE = /^[0-9A-Z]{10}\.json$/;
export const NCA_RETENTION_MS = 5 * 366 * 24 * 60 * 60_000;

export type NcaAnswer = { number: string; reportedOn: string } | { none: string };
type Entry = NcaAnswer & { at: string; by: string };
export interface NcaRecord { v: 1; reportId: string; target: ReportTarget; entries: Entry[] }

const fileOf = (id: string): string => join(DIR, `${id}.json`);

function read(id: string): NcaRecord | null | "unreadable" {
  if (!existsSync(fileOf(id))) return null;
  try {
    const r = JSON.parse(readFileSync(fileOf(id), "utf-8")) as NcaRecord;
    return r.v === 1 && r.reportId === id && typeof r.target?.kind === "string" && Array.isArray(r.entries) && r.entries.every((e) => !Number.isNaN(Date.parse(e.at))) ? r : "unreadable";
  } catch {
    return "unreadable";
  }
}

/** False when it is not on disk: the report must then stay open. A record that cannot be read is left as it is. */
export function recordNca(reportId: string, target: ReportTarget, by: string, answer: NcaAnswer, now = Date.now()): boolean {
  const r = read(reportId);
  if (r === "unreadable") return false;
  const same = (e: Entry): boolean => ("none" in answer ? "none" in e && e.none === answer.none : "number" in e && e.number === answer.number && e.reportedOn === answer.reportedOn);
  if (r?.entries.some(same)) return true;
  return writeJsonAtomic(fileOf(reportId), { v: 1, reportId, target, entries: [...(r?.entries ?? []), { ...answer, at: new Date(now).toISOString(), by }] } satisfies NcaRecord, TAG);
}

export function ncaRecord(reportId: string): NcaRecord | null {
  const r = read(reportId);
  return r === "unreadable" ? null : r;
}

/** Every one kept, for a question about a page whose reports are long gone. Null: they cannot all be read. */
export function allNcaRecords(): NcaRecord[] | null {
  try {
    const all = names().map((n) => read(n.slice(0, -5)));
    return all.includes("unreadable") ? null : all.filter((r): r is NcaRecord => r !== null && r !== "unreadable");
  } catch {
    return null;
  }
}

const names = (): string[] => (existsSync(DIR) ? readdirSync(DIR).filter((n) => FILE_RE.test(n)) : []);

export function sweepNcaRecords(now = Date.now()): number {
  let gone = 0;
  for (const n of names()) {
    const r = read(n.slice(0, -5));
    const last = r && r !== "unreadable" ? r.entries.at(-1) : undefined;
    if (!last || now - Date.parse(last.at) < NCA_RETENTION_MS) continue;
    try {
      rmSync(join(DIR, n), { force: true });
      gone++;
    } catch (err) {
      console.error(`[nca-reports] ${n} is past its period but could not be deleted:`, err);
    }
  }
  return gone;
}

/** No count of how many there are: health is public. */
export function ncaRecordsHealth() {
  try {
    const unreadable = names().filter((n) => read(n.slice(0, -5)) === "unreadable").length;
    return { ok: unreadable === 0, unreadable };
  } catch {
    return { ok: false, unreadable: "all" as const };
  }
}
