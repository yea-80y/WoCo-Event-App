/**
 * How many changes to one account's ways in WoCo has paid for in the last 30 days (owner 12-30): adds and removals
 * counted apart, so someone who used up their adds can still take a lost key off. The numbers are in
 * `SAFE_SPONSOR_LIMITS`. Rolling: each change stops counting 30 days after it was paid for.
 *
 * ON DISK, unlike the hourly and daily limits beside it: a limit that long would be reset by every deploy.
 *
 * It rations gas and guards nothing else, so it never locks a person out: a file that will not load is left as it is
 * and counting starts from nothing in memory (the hourly and daily limits still hold), and a failed write keeps its
 * count in memory and is tried again. Both are red on health.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { writeJsonAtomic } from "../marketing/persist.js";

export type ChangeKind = "add" | "removal";

/** Server ms of each paid change still counting, oldest first. */
type Row = Record<ChangeKind, number[]>;
export type MonthlyRows = Record<string, Row>;

export interface MonthlyFile {
  /** Every account's rows; "unreadable" when the file is there but cannot be used. */
  load(): MonthlyRows | "unreadable";
  save(rows: MonthlyRows): boolean;
}

/** Resolved on use, so a test can run in its own directory. */
const storeFile = (): string => join(process.cwd(), ".data", "safe-gas-months.json");

const isTimes = (v: unknown): v is number[] => Array.isArray(v) && v.every((t) => Number.isSafeInteger(t) && (t as number) > 0);

export const liveMonthlyFile: MonthlyFile = {
  load() {
    let raw: string;
    try {
      raw = readFileSync(storeFile(), "utf-8");
    } catch (e) {
      return (e as NodeJS.ErrnoException | null)?.code === "ENOENT" ? {} : "unreadable";
    }
    try {
      const v = JSON.parse(raw) as { version?: unknown; accounts?: unknown };
      if (v?.version !== 1 || !v.accounts || typeof v.accounts !== "object" || Array.isArray(v.accounts)) return "unreadable";
      const rows: MonthlyRows = {};
      for (const [account, row] of Object.entries(v.accounts as Record<string, Partial<Row> | null>)) {
        if (!/^0x[0-9a-f]{40}$/.test(account) || !isTimes(row?.add) || !isTimes(row?.removal)) return "unreadable";
        rows[account] = { add: [...row.add], removal: [...row.removal] };
      }
      return rows;
    } catch {
      return "unreadable";
    }
  },
  save: (rows) => writeJsonAtomic(storeFile(), { version: 1, accounts: rows }, "safe-gas-months"),
};

export class MonthlyChanges {
  private rows: Map<string, Row> | null = null;
  private unreadable = false;
  private unsaved = false;

  constructor(
    private readonly limits: Readonly<Record<ChangeKind, number>>,
    private readonly windowMs: number,
    private readonly file: MonthlyFile = liveMonthlyFile,
  ) {}

  private all(): Map<string, Row> {
    if (this.rows) return this.rows;
    const loaded = this.file.load();
    this.unreadable = loaded === "unreadable";
    if (this.unreadable) {
      console.error("[safe-gas] CRITICAL: safe-gas-months.json cannot be read - left as it is; the monthly limits count from now, in memory");
    }
    this.rows = new Map(loaded === "unreadable" ? [] : Object.entries(loaded));
    return this.rows;
  }

  private counting(account: string, kind: ChangeKind, now: number): number[] {
    return (this.all().get(account.toLowerCase())?.[kind] ?? []).filter((t) => t > now - this.windowMs);
  }

  /** Null = there is room. Otherwise the server ms when there next is. */
  fullUntil(account: string, kind: ChangeKind, now: number): number | null {
    const times = this.counting(account, kind, now);
    const limit = this.limits[kind];
    // The change whose lapse makes room: past the limit (it was lowered since), more than one must lapse.
    return times.length < limit ? null : (times[times.length - limit] ?? now) + this.windowMs;
  }

  record(account: string, kind: ChangeKind, now: number): void {
    const a = account.toLowerCase();
    const row: Row = { add: this.counting(a, "add", now), removal: this.counting(a, "removal", now) };
    row[kind].push(now);
    this.all().set(a, row);
    this.save(now);
  }

  /** The change recorded at `at` never reached the chain, so it cost nothing: it stops counting now. */
  giveBack(account: string, kind: ChangeKind, at: number, now: number): void {
    const times = this.all().get(account.toLowerCase())?.[kind];
    const i = times ? times.indexOf(at) : -1;
    if (i < 0) return;
    times!.splice(i, 1);
    this.save(now);
  }

  /** On the sponsor's timer: a write that failed is tried again. */
  retryUnsaved(now: number): void {
    if (this.unsaved) this.save(now);
  }

  private save(now: number): void {
    const rows = this.all();
    // Only accounts with a change still counting are kept, so the file does not grow with every account there ever was.
    for (const [a, row] of rows) {
      if (![...row.add, ...row.removal].some((t) => t > now - this.windowMs)) rows.delete(a);
    }
    if (this.unreadable) return;
    this.unsaved = !this.file.save(Object.fromEntries(rows));
  }

  health(): { ok: boolean; accounts: number; unreadable: boolean; unsaved: boolean } {
    const accounts = this.all().size;
    return { ok: !this.unreadable && !this.unsaved, accounts, unreadable: this.unreadable, unsaved: this.unsaved };
  }
}
